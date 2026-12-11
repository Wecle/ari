import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export interface SafeHttpFetchOptions {
  url: string;
  signal: AbortSignal;
  /** Total wall-time budget across redirects, connect, and body read. Default `15_000`. */
  timeoutMs?: number;
  /** Maximum manual redirect hops. Default `5`. */
  maxRedirects?: number;
  /** Hard byte cap on BOTH raw wire payload AND decompressed payload. Default `2 MiB`. */
  maxResponseBytes?: number;
  headers?: Record<string, string>;
  /** Optional host callback invoked before connecting to each redirect target URL. */
  onRedirectCheck?: (targetUrl: URL) => Promise<{ allowed: boolean; reason?: string }>;
  /** Injectable DNS resolver for deterministic testing. */
  lookupFn?: (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>;
  /** Test-only override to permit loopback/private connections after exercising DNS pinning. */
  allowPrivateForTest?: boolean;
}

export interface SafeHttpResponse {
  status: number;
  contentType: string;
  finalUrl: string;
  redirectHops: number;
  body: Buffer;
  truncatedBytes: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number];
}

function isBlockedIpv4Bytes(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT & cloud metadata 100.100.100.200)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & AWS/GCP/Azure metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved & broadcast
  return false;
}

/**
 * Expands any valid IPv6 textual address (including `%zone` and trailing dotted IPv4 like `::ffff:127.0.0.1`)
 * into 8 16-bit unsigned integers. Returns `null` if malformed.
 */
function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0]?.trim().toLowerCase() ?? '';
  if (!withoutZone) return null;

  // Handle embedded dotted-quad IPv4 suffix (e.g., `::ffff:169.254.169.254`)
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  const left = parsePart(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Returns `true` if `ip` belongs to any non-global, private, loopback, link-local,
 * CGNAT, cloud-metadata, multicast, reserved, or tunneled private IPv4/IPv6 range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const version = isIP(ip.split('%')[0] ?? ip);
  if (version === 4) {
    const v4 = parseIpv4(ip);
    return v4 ? isBlockedIpv4Bytes(v4[0], v4[1], v4[2], v4[3]) : true;
  }
  if (version === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;

    const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    // Unspecified `::` or loopback `::1`
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0 &&
      g6 === 0 &&
      (g7 === 0 || g7 === 1)
    ) {
      return true;
    }

    // IPv4-mapped `::ffff:0:0/96` -> recursively inspect embedded IPv4
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isBlockedIpv4Bytes((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
    }

    // IPv4-compatible `::/96`
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedIpv4Bytes((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
    }

    // 6to4 `2002::/16` -> embedded IPv4 in groups 1..2
    if (g0 === 0x2002) {
      return isBlockedIpv4Bytes((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff);
    }

    // NAT64 well-known `64:ff9b::/96` and local-use `64:ff9b:1::/48`
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 0x0001) return true;
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return isBlockedIpv4Bytes((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
      }
    }

    // Unique Local Addresses `fc00::/7` (includes AWS IPv6 metadata `fd00:ec2::254`)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // Link-local `fe80::/10`
    if ((g0 & 0xffc0) === 0xfe80) return true;
    // Site-local deprecated `fec0::/10`
    if ((g0 & 0xffc0) === 0xfec0) return true;
    // Multicast `ff00::/8`
    if ((g0 & 0xff00) === 0xff00) return true;
    // Discard-only `100::/64`
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // Teredo `2001::/32`
    if (g0 === 0x2001 && g1 === 0) return true;
    // Documentation `2001:db8::/32`
    if (g0 === 0x2001 && g1 === 0x0db8) return true;

    return false;
  }

  // Unparseable IP strings fail closed.
  return true;
}

/** Validates URL syntax, scheme (`http:` / `https:`), absence of credentials, and forbidden hostnames. */
export function assertSafeUrlSyntax(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL scheme "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    throw new Error('URL must contain a valid hostname.');
  }
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked internal/local hostname: "${host}"`);
  }
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (isIP(bareHost) !== 0 && isBlockedIpAddress(bareHost)) {
    throw new Error(`Blocked private or non-global IP address: "${bareHost}"`);
  }
  return parsed;
}

async function resolveAndValidateHost(
  hostname: string,
  lookupFn: NonNullable<SafeHttpFetchOptions['lookupFn']>,
  allowPrivateForTest: boolean,
): Promise<{ address: string; family: 4 | 6 }> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const directIpVer = isIP(bare);
  if (directIpVer === 4 || directIpVer === 6) {
    if (!allowPrivateForTest && isBlockedIpAddress(bare)) {
      throw new Error(`SSRF blocked: "${bare}" is a non-global IP address.`);
    }
    return { address: bare, family: directIpVer };
  }

  const records = await lookupFn(bare);
  if (records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${bare}".`);
  }
  for (const rec of records) {
    if (!allowPrivateForTest && isBlockedIpAddress(rec.address)) {
      throw new Error(`SSRF blocked: "${bare}" resolved to non-global IP ${rec.address}.`);
    }
  }
  return records[0] as { address: string; family: 4 | 6 };
}

async function defaultDnsLookup(
  hostname: string,
): Promise<readonly { address: string; family: 4 | 6 }[]> {
  const rows = await dnsLookup(hostname, { all: true, verbatim: true });
  return rows
    .filter((r) => r.family === 4 || r.family === 6)
    .map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
}

interface SingleHopResult {
  status: number;
  location?: string;
  contentType: string;
  body: Buffer;
  truncatedBytes: boolean;
}

function createByteLimiter(maxBytes: number, onLimit: () => void): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (seen >= maxBytes) {
        onLimit();
        cb();
        return;
      }
      const remaining = maxBytes - seen;
      if (chunk.length > remaining) {
        seen = maxBytes;
        this.push(chunk.subarray(0, remaining));
        onLimit();
        cb();
        return;
      }
      seen += chunk.length;
      this.push(chunk);
      cb();
    },
  });
}

function executePinnedHttpGet(
  url: URL,
  pinned: { address: string; family: 4 | 6 },
  options: {
    signal: AbortSignal;
    timeoutMs: number;
    maxResponseBytes: number;
    headers?: Record<string, string>;
    allowPrivateForTest: boolean;
  },
): Promise<SingleHopResult> {
  return new Promise<SingleHopResult>((resolveHop, rejectHop) => {
    let settled = false;
    const finish = (err: Error | null, value?: SingleHopResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      if (err) rejectHop(err);
      else resolveHop(value as SingleHopResult);
    };

    const isHttps = url.protocol === 'https:';
    const requestFn = isHttps ? httpsRequest : httpRequest;

    // Pinned lookup prevents DNS Rebinding (TOCTOU) between pre-check and TCP connect.
    const pinnedLookup = (
      _host: string,
      optsOrCb: unknown,
      maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
    ) => {
      const cb =
        typeof optsOrCb === 'function' ? (optsOrCb as NonNullable<typeof maybeCb>) : maybeCb;
      const all =
        typeof optsOrCb === 'object' &&
        optsOrCb !== null &&
        (optsOrCb as { all?: boolean }).all === true;
      if (!cb) return;
      if (all) {
        cb(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        cb(null, pinned.address, pinned.family);
      }
    };

    const req = requestFn(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'user-agent': 'Ari-Agent/0.1 (+https://github.com/Wecle/ari)',
          accept: 'text/markdown, text/html, text/plain, application/json;q=0.9, */*;q=0.1',
          'accept-encoding': 'gzip, deflate, br',
          ...options.headers,
          host: url.host,
        },
        lookup: pinnedLookup as never,
        ...(isHttps ? { servername: url.hostname } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '');
        const location =
          typeof res.headers.location === 'string' ? res.headers.location : undefined;

        if (REDIRECT_STATUSES.has(status) && location) {
          res.destroy();
          finish(null, {
            status,
            location,
            contentType,
            body: Buffer.alloc(0),
            truncatedBytes: false,
          });
          return;
        }

        const chunks: Buffer[] = [];
        let truncatedBytes = false;
        let wireBytes = 0;
        let decodedBytes = 0;

        const encoding = String(res.headers['content-encoding'] ?? '')
          .toLowerCase()
          .trim();
        let decoder: Transform | null = null;
        if (encoding === 'gzip') decoder = createGunzip();
        else if (encoding === 'deflate') decoder = createInflate();
        else if (encoding === 'br') decoder = createBrotliDecompress();

        const stopEarly = () => {
          truncatedBytes = true;
          res.destroy();
          decoder?.destroy();
          finish(null, {
            status,
            contentType,
            body: Buffer.concat(chunks),
            truncatedBytes: true,
          });
        };

        res.on('data', (rawChunk: Buffer) => {
          wireBytes += rawChunk.length;
          if (wireBytes > options.maxResponseBytes && !decoder) {
            // Handled below in non-decoded branch
          } else if (wireBytes > options.maxResponseBytes && decoder) {
            stopEarly();
          }
        });

        if (decoder) {
          const limiter = createByteLimiter(options.maxResponseBytes, () => {
            stopEarly();
          });
          res.pipe(decoder).pipe(limiter);
          limiter.on('data', (chunk: Buffer) => {
            decodedBytes += chunk.length;
            chunks.push(chunk);
          });
          limiter.on('end', () => {
            finish(null, {
              status,
              contentType,
              body: Buffer.concat(chunks, decodedBytes),
              truncatedBytes,
            });
          });
          decoder.on('error', (err) => {
            if (!settled) finish(err instanceof Error ? err : new Error(String(err)));
          });
          limiter.on('error', (err) => {
            if (!settled) finish(err instanceof Error ? err : new Error(String(err)));
          });
        } else {
          res.on('data', (chunk: Buffer) => {
            const remaining = options.maxResponseBytes - decodedBytes;
            if (remaining <= 0) {
              stopEarly();
              return;
            }
            if (chunk.length > remaining) {
              chunks.push(chunk.subarray(0, remaining));
              decodedBytes += remaining;
              stopEarly();
              return;
            }
            chunks.push(chunk);
            decodedBytes += chunk.length;
          });
          res.on('end', () => {
            finish(null, {
              status,
              contentType,
              body: Buffer.concat(chunks, decodedBytes),
              truncatedBytes,
            });
          });
        }

        res.on('error', (err) => {
          if (!settled) finish(err instanceof Error ? err : new Error(String(err)));
        });
      },
    );

    req.on('socket', (socket) => {
      socket.on('connect', () => {
        if (
          !options.allowPrivateForTest &&
          socket.remoteAddress &&
          isBlockedIpAddress(socket.remoteAddress)
        ) {
          req.destroy(
            new Error(`SSRF blocked: connected socket IP ${socket.remoteAddress} is non-global.`),
          );
        }
      });
    });

    req.on('error', (err) => {
      if (!settled) finish(err instanceof Error ? err : new Error(String(err)));
    });

    const onAbort = () => {
      req.destroy(new Error('Request aborted'));
      finish(new Error('Request aborted'));
    };
    if (options.signal.aborted) {
      onAbort();
      return;
    }
    options.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`));
      finish(new Error(`Request timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    timer.unref?.();

    req.end();
  });
}

/**
 * Performs an SSRF-hardened HTTP(S) GET request with:
 * - Scheme/hostname validation
 * - Full DNS resolution check against IPv4/IPv6/tunnel private & metadata ranges
 * - Socket-level pinned IP connection (defeats DNS Rebinding) with TLS SNI preserved
 * - Manual redirect loop re-validating every hop + host permission hook
 * - Dual wire & decompressed byte caps (defeats Zip Bombs)
 */
export async function safeHttpGet(options: SafeHttpFetchOptions): Promise<SafeHttpResponse> {
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS);
  const maxResponseBytes = Math.max(1_024, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  const lookupFn = options.lookupFn ?? defaultDnsLookup;
  const allowPrivateForTest = options.allowPrivateForTest === true;
  const deadline = Date.now() + timeoutMs;

  let currentUrl = allowPrivateForTest ? new URL(options.url) : assertSafeUrlSyntax(options.url);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }

    const pinned = await resolveAndValidateHost(currentUrl.hostname, lookupFn, allowPrivateForTest);
    const res = await executePinnedHttpGet(currentUrl, pinned, {
      signal: options.signal,
      timeoutMs: remainingMs,
      maxResponseBytes,
      headers: options.headers,
      allowPrivateForTest,
    });

    if (REDIRECT_STATUSES.has(res.status) && res.location) {
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (exceeded limit of ${maxRedirects}).`);
      }
      const nextRaw = new URL(res.location, currentUrl).toString();
      const nextUrl = allowPrivateForTest ? new URL(nextRaw) : assertSafeUrlSyntax(nextRaw);
      if (options.onRedirectCheck) {
        const verdict = await options.onRedirectCheck(nextUrl);
        if (!verdict.allowed) {
          throw new Error(
            verdict.reason ?? `Redirect to "${nextUrl.toString()}" denied by permission policy.`,
          );
        }
      }
      currentUrl = nextUrl;
      continue;
    }

    return {
      status: res.status,
      contentType: res.contentType,
      finalUrl: currentUrl.toString(),
      redirectHops: hop,
      body: res.body,
      truncatedBytes: res.truncatedBytes,
    };
  }

  throw new Error(`Too many redirects (exceeded limit of ${maxRedirects}).`);
}
