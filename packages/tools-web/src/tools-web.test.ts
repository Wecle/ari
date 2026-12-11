import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { ToolCallCtx } from '@wecle/ari-kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeUrlSyntax,
  createWebFetchTool,
  createWebSearchTool,
  decodeHtmlEntities,
  htmlToMarkdown,
  isBlockedIpAddress,
  safeHttpGet,
  type WebToolsContext,
} from './index';

let activeServer: Server | undefined;

afterEach(async () => {
  if (activeServer) {
    const s = activeServer;
    activeServer = undefined;
    await new Promise<void>((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
  }
});

const webCtx = (overrides: Partial<WebToolsContext> = {}): ToolCallCtx<WebToolsContext> => ({
  ctx: overrides,
  signal: new AbortController().signal,
  toolCallId: 'tc-web-1',
  report() {},
});

describe('@wecle/ari-tools-web', () => {
  it('blocks all non-global IPv4, IPv6, metadata, CGNAT, NAT64, 6to4, and IPv4-mapped IPv6 addresses', () => {
    const blocked = [
      '127.0.0.1',
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.100.100.200',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fe80::1%en0',
      '64:ff9b::127.0.0.1',
      '2002:7f00:0001::1',
      '2001:db8::1',
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'];
    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }

    expect(() => assertSafeUrlSyntax('file:///etc/passwd')).toThrow(/Unsupported URL scheme/);
    expect(() => assertSafeUrlSyntax('http://user:pass@example.com')).toThrow(/credentials/);
    expect(() => assertSafeUrlSyntax('http://localhost:8080')).toThrow(/Blocked/);
    expect(() => assertSafeUrlSyntax('http://metadata.google.internal/')).toThrow(/Blocked/);
    expect(() => assertSafeUrlSyntax('http://169.254.169.254/latest/meta-data/')).toThrow(
      /Blocked/,
    );
  });

  it('pins validated IP against DNS rebinding, blocks unsafe redirects, caps hops, and guards gzip bombs', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>Ari Docs</title></head><body><h1>Hello</h1><p>World</p></body></html>',
        );
        return;
      }
      if (req.url === '/redirect-meta') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-evil') {
        res.writeHead(302, { location: 'http://evil.example/steal' });
        res.end();
        return;
      }
      if (req.url === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
        return;
      }
      if (req.url === '/gzip-bomb') {
        const big = Buffer.alloc(64 * 1024, 'A');
        const compressed = gzipSync(big);
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
        res.end(compressed);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    activeServer = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    // 1. DNS rebinding resistance: lookupFn is called ONCE and pinned IP is used on socket connect
    let lookupCalls = 0;
    const pinnedRes = await safeHttpGet({
      url: `http://docs.example.test:${port}/page`,
      signal: new AbortController().signal,
      allowPrivateForTest: true,
      lookupFn: async () => {
        lookupCalls += 1;
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    expect(lookupCalls).toBe(1);
    expect(pinnedRes.status).toBe(200);
    expect(pinnedRes.body.toString('utf8')).toContain('Ari Docs');

    // 2. DNS returning any private IP fails immediately when allowPrivateForTest is false
    await expect(
      safeHttpGet({
        url: 'https://rebind.example.test/',
        signal: new AbortController().signal,
        lookupFn: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    ).rejects.toThrow(/SSRF blocked/);

    // 3. Redirect to unauthorized domain rejected by onRedirectCheck
    await expect(
      safeHttpGet({
        url: `http://docs.example.test:${port}/redirect-evil`,
        signal: new AbortController().signal,
        allowPrivateForTest: true,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        onRedirectCheck: async (u) => ({
          allowed: u.hostname === 'docs.example.test',
          reason: `Domain ${u.hostname} not allowed`,
        }),
      }),
    ).rejects.toThrow(/evil\.example not allowed/);

    // 4. Redirect to AWS metadata IP blocked even when allowPrivateForTest is false on target syntax
    await expect(
      safeHttpGet({
        url: `http://docs.example.test:${port}/redirect-meta`,
        signal: new AbortController().signal,
        allowPrivateForTest: true,
        lookupFn: async (host) => {
          if (host === '169.254.169.254') throw new Error('should be blocked');
          return [{ address: '127.0.0.1', family: 4 }];
        },
        onRedirectCheck: async (u) => ({
          allowed: !isBlockedIpAddress(u.hostname),
          reason: 'SSRF blocked on redirect',
        }),
      }),
    ).rejects.toThrow(/SSRF blocked on redirect/);

    // 5. Redirect loop stops at maxRedirects
    await expect(
      safeHttpGet({
        url: `http://docs.example.test:${port}/loop`,
        signal: new AbortController().signal,
        allowPrivateForTest: true,
        maxRedirects: 2,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(/Too many redirects/);

    // 6. Gzip bomb capped at maxResponseBytes (decompressed size)
    const bombRes = await safeHttpGet({
      url: `http://docs.example.test:${port}/gzip-bomb`,
      signal: new AbortController().signal,
      allowPrivateForTest: true,
      maxResponseBytes: 4096,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    expect(bombRes.truncatedBytes).toBe(true);
    expect(bombRes.body.length).toBeLessThanOrEqual(4096);

    // 7. End-to-end webFetchTool returns clean Markdown & sources
    const fetchTool = createWebFetchTool({
      allowPrivateForTest: true,
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const res = await fetchTool.execute?.(
      { url: `http://docs.example.test:${port}/page` },
      webCtx(),
    );
    expect(res?.isError).toBeFalsy();
    expect(res?.content).toContain('# Hello');
    expect(res?.sources?.[0]).toMatchObject({ title: 'Ari Docs', domain: 'docs.example.test' });
  });

  it('converts HTML to Markdown safely (strips scripts/styles/svg, sanitizes javascript: links, handles tables and surrogate entities)', () => {
    const html = `
      <!doctype html>
      <html>
        <head><title>Guide &amp; Spec</title><style>body { color: red; }</style></head>
        <body>
          <script>alert("xss")</script>
          <svg><path d="M0 0"/></svg>
          <h1>Overview</h1>
          <p>Read <a href="/docs/api">API Docs</a> and <a href="javascript:alert(1)">Bad Link</a>.</p>
          <pre><code>const x = 1 &lt; 2;</code></pre>
          <table>
            <tr><th>Name</th><th>Value</th></tr>
            <tr><td>A</td><td>1</td></tr>
          </table>
        </body>
      </html>
    `;
    const converted = htmlToMarkdown(html, { baseUrl: 'https://ari.dev/start' });
    expect(converted.title).toBe('Guide & Spec');
    expect(converted.markdown).not.toContain('alert("xss")');
    expect(converted.markdown).not.toContain('color: red');
    expect(converted.markdown).not.toContain('javascript:');
    expect(converted.markdown).toContain('# Overview');
    expect(converted.markdown).toContain('[API Docs](https://ari.dev/docs/api)');
    expect(converted.markdown).toContain('Bad Link');
    expect(converted.markdown).toContain('const x = 1 < 2;');
    expect(converted.markdown).toContain('| Name | Value |');
    expect(converted.markdown).toContain('| A | 1 |');

    // Lone surrogate & out-of-range numeric entities must NOT produce invalid UTF-16
    expect(decodeHtmlEntities('ok &#xD800; &#x110000; &#65;')).toBe('ok   A');
  });

  it('supports Tavily, Brave, and Exa web_search adapters and gives clear setup guidance when unconfigured', async () => {
    const missingTool = createWebSearchTool();
    const missing = await missingTool.execute?.(
      { query: 'ari kernel', maxResults: 3 },
      webCtx({ resolveEnv: () => undefined }),
    );
    expect(missing?.isError).toBe(true);
    expect(missing?.content).toContain('TAVILY_API_KEY');

    // Tavily
    const tavilyTool = createWebSearchTool({
      searchFetch: async (url, init) => {
        expect(String(url)).toBe('https://api.tavily.com/search');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tvly-key');
        return new Response(
          JSON.stringify({
            results: [
              { title: 'Tavily Hit', url: 'https://example.com/t', content: 'Fast answer' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const tRes = await tavilyTool.execute?.(
      { query: 'test', maxResults: 2 },
      webCtx({ resolveEnv: (k) => (k === 'TAVILY_API_KEY' ? 'tvly-key' : undefined) }),
    );
    expect(tRes?.isError).toBeFalsy();
    expect(tRes?.content).toContain('Tavily Hit');
    expect(tRes?.sources?.[0]?.url).toBe('https://example.com/t');

    // Brave
    const braveTool = createWebSearchTool({
      searchFetch: async (url, init) => {
        expect(String(url)).toContain('api.search.brave.com');
        expect(new Headers(init?.headers).get('X-Subscription-Token')).toBe('brave-key');
        return new Response(
          JSON.stringify({
            web: {
              results: [
                { title: 'Brave Hit', url: 'https://example.com/b', description: 'Brave desc' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const bRes = await braveTool.execute?.(
      { query: 'test', maxResults: 2 },
      webCtx({ resolveEnv: (k) => (k === 'BRAVE_API_KEY' ? 'brave-key' : undefined) }),
    );
    expect(bRes?.content).toContain('Brave Hit');

    // Exa
    const exaTool = createWebSearchTool({
      searchFetch: async (url, init) => {
        expect(String(url)).toBe('https://api.exa.ai/search');
        expect(new Headers(init?.headers).get('x-api-key')).toBe('exa-key');
        return new Response(
          JSON.stringify({
            results: [{ title: 'Exa Hit', url: 'https://example.com/e', text: 'Exa snippet' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const eRes = await exaTool.execute?.(
      { query: 'test', maxResults: 2 },
      webCtx({ resolveEnv: (k) => (k === 'EXA_API_KEY' ? 'exa-key' : undefined) }),
    );
    expect(eRes?.content).toContain('Exa Hit');
  });
});
