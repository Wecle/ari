import type { ToolDef } from '@wecle/ari-kernel';
import { z } from 'zod';
import { htmlToMarkdown } from './html-to-markdown';
import { safeHttpGet } from './ssrf';

export interface WebToolsContext {
  /** Optional env lookup seam (bridges `AuthContext.env` in TUI/Web so `.env` works without mutating `process.env`). */
  resolveEnv?: (name: string) => Promise<string | undefined> | string | undefined;
  /** Optional redirect permission hook invoked on every HTTP redirect hop. */
  checkUrlPermission?: (url: URL) => Promise<{ allowed: boolean; reason?: string }>;
}

export interface CreateWebFetchToolOptions {
  exposure?: 'always' | 'deferred';
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxChars?: number;
  /** Optional custom DNS resolver (for tests). */
  lookupFn?: (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>;
  allowPrivateForTest?: boolean;
}

const BINARY_PROBE_BYTES = 8 * 1024;
const DEFAULT_MAX_CHARS = 32_768;

function isBinaryContent(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isTextLikeContentType(contentType: string): 'html' | 'json' | 'text' | 'binary' {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime || mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (mime === 'application/json' || mime.endsWith('+json')) return 'json';
  if (
    mime.startsWith('text/') ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/typescript'
  ) {
    return 'text';
  }
  return 'binary';
}

export function createWebFetchTool<TCtx extends WebToolsContext = WebToolsContext>(
  options: CreateWebFetchToolOptions = {},
): ToolDef<TCtx> {
  const defaultMaxChars = Math.max(512, options.maxChars ?? DEFAULT_MAX_CHARS);

  return {
    name: 'web_fetch',
    description:
      'Fetch a public HTTP/HTTPS web page or documentation URL and convert HTML to clean Markdown. Enforces strict SSRF protection against private, loopback, and cloud metadata addresses.',
    inputSchema: z.object({
      url: z.string().min(1).max(2_048).describe('Public http:// or https:// URL to fetch.'),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(64_000)
        .optional()
        .describe('Optional max characters of extracted text (default 32768).'),
    }),
    exposure: options.exposure ?? 'always',
    concurrency: 'parallel',
    timeoutMs: (options.timeoutMs ?? 15_000) + 2_000,
    async execute(raw, { ctx, signal }) {
      const { url, maxChars } = raw as { url: string; maxChars?: number };
      const cap = Math.min(64_000, maxChars ?? defaultMaxChars);

      try {
        const res = await safeHttpGet({
          url,
          signal,
          timeoutMs: options.timeoutMs,
          maxResponseBytes: options.maxResponseBytes,
          ...(ctx.checkUrlPermission ? { onRedirectCheck: ctx.checkUrlPermission } : {}),
          ...(options.lookupFn ? { lookupFn: options.lookupFn } : {}),
          ...(options.allowPrivateForTest ? { allowPrivateForTest: true } : {}),
        });

        if (res.status < 200 || res.status >= 400) {
          return {
            content: `web_fetch failed: HTTP ${res.status} for ${res.finalUrl}`,
            isError: true,
          };
        }

        const kind = isTextLikeContentType(res.contentType);
        if (kind === 'binary' || isBinaryContent(res.body)) {
          return {
            content: `web_fetch skipped binary response (${res.contentType || 'unknown content-type'}, ${res.body.length} bytes) from ${res.finalUrl}.`,
            isError: true,
          };
        }

        const rawText = res.body.toString('utf8');
        let title: string | undefined;
        let extracted: string;
        let truncated = res.truncatedBytes;

        if (kind === 'html') {
          const converted = htmlToMarkdown(rawText, { baseUrl: res.finalUrl, maxChars: cap });
          title = converted.title;
          extracted = converted.markdown;
          truncated = truncated || converted.truncated;
        } else if (kind === 'json') {
          let formatted = rawText;
          try {
            formatted = JSON.stringify(JSON.parse(rawText), null, 2);
          } catch {
            // keep raw json
          }
          if (formatted.length > cap) {
            extracted = `${formatted.slice(0, cap)}\n[... truncated ...]`;
            truncated = true;
          } else {
            extracted = formatted;
          }
        } else {
          if (rawText.length > cap) {
            extracted = `${rawText.slice(0, cap)}\n[... truncated ...]`;
            truncated = true;
          } else {
            extracted = rawText;
          }
        }

        const finalParsed = new URL(res.finalUrl);
        const header = [
          `URL: ${res.finalUrl}`,
          ...(title ? [`Title: ${title}`] : []),
          ...(truncated ? ['Note: Response content was truncated to fit context budget.'] : []),
        ].join('\n');

        return {
          content: `${header}\n\n${extracted}`,
          sources: [
            {
              title: title ?? finalParsed.hostname,
              url: res.finalUrl,
              domain: finalParsed.hostname,
            },
          ],
          details: {
            kind: 'web_fetch',
            finalUrl: res.finalUrl,
            status: res.status,
            redirectHops: res.redirectHops,
            truncated,
          },
        };
      } catch (error) {
        return {
          content: `web_fetch error: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
}

export const webFetchTool: ToolDef<WebToolsContext> = createWebFetchTool();
