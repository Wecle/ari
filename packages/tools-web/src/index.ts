import type { ToolDef } from '@wecle/ari-kernel';
import {
  type CreateWebFetchToolOptions,
  createWebFetchTool,
  type WebToolsContext,
  webFetchTool,
} from './web-fetch';
import {
  type CreateWebSearchToolOptions,
  createWebSearchTool,
  type SearchHit,
  type SearchProviderId,
  webSearchTool,
} from './web-search';

export {
  decodeHtmlEntities,
  type HtmlToMarkdownResult,
  htmlToMarkdown,
} from './html-to-markdown';
export {
  assertSafeUrlSyntax,
  isBlockedIpAddress,
  type SafeHttpFetchOptions,
  type SafeHttpResponse,
  safeHttpGet,
} from './ssrf';
export {
  type CreateWebFetchToolOptions,
  type CreateWebSearchToolOptions,
  createWebFetchTool,
  createWebSearchTool,
  type SearchHit,
  type SearchProviderId,
  type WebToolsContext,
  webFetchTool,
  webSearchTool,
};

export interface CreateWebToolsOptions {
  preferredSearchProvider?: SearchProviderId;
  exposure?: 'always' | 'deferred';
  fetchExposure?: 'always' | 'deferred';
  searchExposure?: 'always' | 'deferred';
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxChars?: number;
  searchFetch?: typeof fetch;
}

/** Creates the standard opt-in web tools (`web_fetch`, `web_search`) for `@wecle/ari-kernel`. */
export function createWebTools<TCtx extends WebToolsContext = WebToolsContext>(
  options: CreateWebToolsOptions = {},
): ToolDef<TCtx>[] {
  return [
    createWebFetchTool<TCtx>({
      exposure: options.fetchExposure ?? options.exposure ?? 'always',
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
      ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    }),
    createWebSearchTool<TCtx>({
      exposure: options.searchExposure ?? options.exposure ?? 'always',
      ...(options.preferredSearchProvider
        ? { preferredSearchProvider: options.preferredSearchProvider }
        : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.searchFetch ? { searchFetch: options.searchFetch } : {}),
    }),
  ];
}
