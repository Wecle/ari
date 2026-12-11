import type { ToolDef } from '@wecle/ari-kernel';
import { z } from 'zod';
import type { WebToolsContext } from './web-fetch';

export type SearchProviderId = 'tavily' | 'brave' | 'exa';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string;
}

export interface CreateWebSearchToolOptions {
  preferredSearchProvider?: SearchProviderId;
  exposure?: 'always' | 'deferred';
  timeoutMs?: number;
  /** Injectable `fetch` for tests. */
  searchFetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;

async function lookupEnv(ctx: WebToolsContext, name: string): Promise<string | undefined> {
  const val = ctx.resolveEnv ? await ctx.resolveEnv(name) : process.env[name];
  const trimmed = val?.trim();
  return trimmed ? trimmed : undefined;
}

async function resolveSearchProvider(
  ctx: WebToolsContext,
  preferred?: SearchProviderId,
): Promise<{ provider: SearchProviderId; apiKey: string } | null> {
  const envPref = (await lookupEnv(ctx, 'ARI_SEARCH_PROVIDER'))?.toLowerCase();
  const explicit: SearchProviderId | undefined =
    preferred ??
    (envPref === 'tavily' || envPref === 'brave' || envPref === 'exa' ? envPref : undefined);

  const order: SearchProviderId[] = explicit
    ? [explicit, ...(['tavily', 'brave', 'exa'] as const).filter((p) => p !== explicit)]
    : ['tavily', 'brave', 'exa'];

  const envByProvider: Record<SearchProviderId, string> = {
    tavily: 'TAVILY_API_KEY',
    brave: 'BRAVE_API_KEY',
    exa: 'EXA_API_KEY',
  };

  for (const provider of order) {
    const apiKey = await lookupEnv(ctx, envByProvider[provider]);
    if (apiKey) return { provider, apiKey };
  }
  return null;
}

async function searchTavily(
  query: string,
  maxResults: number,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const res = await fetchImpl('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      query,
      max_results: maxResults,
      search_depth: 'basic',
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Tavily search failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    results?: { title?: string; url?: string; content?: string; published_date?: string }[];
  };
  return (data.results ?? [])
    .filter((r) => typeof r.url === 'string' && r.url)
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title?.trim() || r.url || 'Untitled',
      url: r.url as string,
      snippet: (r.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
      ...(r.published_date ? { publishedDate: r.published_date } : {}),
    }));
}

async function searchBrave(
  query: string,
  maxResults: number,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(maxResults));
  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'X-Subscription-Token': apiKey,
    },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Brave search failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    web?: {
      results?: { title?: string; url?: string; description?: string; age?: string }[];
    };
  };
  return (data.web?.results ?? [])
    .filter((r) => typeof r.url === 'string' && r.url)
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title?.trim() || r.url || 'Untitled',
      url: r.url as string,
      snippet: (r.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
      ...(r.age ? { publishedDate: r.age } : {}),
    }));
}

async function searchExa(
  query: string,
  maxResults: number,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<SearchHit[]> {
  const res = await fetchImpl('https://api.exa.ai/search', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify({
      query,
      numResults: maxResults,
      contents: { text: { maxCharacters: 400 } },
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Exa search failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    results?: { title?: string; url?: string; text?: string; publishedDate?: string }[];
  };
  return (data.results ?? [])
    .filter((r) => typeof r.url === 'string' && r.url)
    .slice(0, maxResults)
    .map((r) => ({
      title: r.title?.trim() || r.url || 'Untitled',
      url: r.url as string,
      snippet: (r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
      ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
    }));
}

function safeDomain(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return undefined;
  }
}

export function createWebSearchTool<TCtx extends WebToolsContext = WebToolsContext>(
  options: CreateWebSearchToolOptions = {},
): ToolDef<TCtx> {
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const fetchImpl = options.searchFetch ?? fetch;

  return {
    name: 'web_search',
    description:
      'Search the live web using Tavily, Brave Search, or Exa (automatically detects TAVILY_API_KEY, BRAVE_API_KEY, or EXA_API_KEY). Returns ranked titles, URLs, and snippets.',
    inputSchema: z.object({
      query: z.string().min(1).max(500).describe('Search query string.'),
      maxResults: z.number().int().min(1).max(10).default(5).describe('Maximum results (1-10).'),
    }),
    exposure: options.exposure ?? 'always',
    concurrency: 'parallel',
    timeoutMs: timeoutMs + 2_000,
    async execute(raw, { ctx, signal }) {
      const { query, maxResults } = raw as { query: string; maxResults: number };
      const chosen = await resolveSearchProvider(ctx, options.preferredSearchProvider);
      if (!chosen) {
        return {
          content:
            'web_search unavailable: no search API key configured. Set TAVILY_API_KEY, BRAVE_API_KEY, or EXA_API_KEY in your environment or ~/.ari/.env.',
          isError: true,
        };
      }

      const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      try {
        const hits =
          chosen.provider === 'tavily'
            ? await searchTavily(query, maxResults, chosen.apiKey, combinedSignal, fetchImpl)
            : chosen.provider === 'brave'
              ? await searchBrave(query, maxResults, chosen.apiKey, combinedSignal, fetchImpl)
              : await searchExa(query, maxResults, chosen.apiKey, combinedSignal, fetchImpl);

        if (hits.length === 0) {
          return { content: `No web search results found via ${chosen.provider} for "${query}".` };
        }

        const formatted = hits
          .map(
            (h, idx) =>
              `${idx + 1}. **${h.title}**\n   URL: ${h.url}${h.publishedDate ? ` (${h.publishedDate})` : ''}\n   ${h.snippet}`,
          )
          .join('\n\n');

        return {
          content: `Web search results (${chosen.provider}, ${hits.length} hit${hits.length === 1 ? '' : 's'}):\n\n${formatted}`,
          sources: hits
            .slice(0, 10)
            .map((h) => ({
              title: h.title,
              url: h.url,
              domain: safeDomain(h.url) ?? '',
            }))
            .filter((s) => s.domain.length > 0),
          details: {
            kind: 'web_search',
            provider: chosen.provider,
            count: hits.length,
          },
        };
      } catch (error) {
        return {
          content: `web_search error (${chosen.provider}): ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
}

export const webSearchTool: ToolDef<WebToolsContext> = createWebSearchTool();
