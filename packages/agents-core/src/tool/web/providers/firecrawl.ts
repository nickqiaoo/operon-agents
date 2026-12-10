import {
  WebToolError,
  type UrlFetchOptions,
  type UrlFetchProvider,
  type UrlFetchResult,
  type WebSearchOptions,
  type WebSearchProvider,
  type WebSearchRecency,
  type WebSearchResult,
  type WebSearchSupports,
} from "../types.ts";

export interface FirecrawlProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  /** Firecrawl's search `location`: where the search is run from (e.g. "Germany"). */
  readonly location?: string;
}

/** Firecrawl's `tbs` time filter for each recency window. */
const TBS: Record<WebSearchRecency, string> = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };

interface FirecrawlSearchItem {
  readonly title?: string;
  readonly url?: string;
  readonly description?: string;
  readonly markdown?: string;
}
interface FirecrawlScrapeData {
  readonly markdown?: string;
  readonly metadata?: { readonly title?: string };
}

export class FirecrawlProvider implements WebSearchProvider, UrlFetchProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly location: string | undefined;
  readonly supports: WebSearchSupports = { domains: true, recency: true };

  constructor(options: FirecrawlProviderOptions) {
    if (!options.apiKey) throw new WebToolError("Firecrawl provider requires an apiKey.");
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.firecrawl.dev").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.location = options.location;
  }

  async search(query: string, options?: WebSearchOptions): Promise<readonly WebSearchResult[]> {
    // Firecrawl has no domain parameter; its search takes `site:` operators in the query.
    const sites = options?.domains?.map((d) => `site:${d}`) ?? [];
    const scoped = sites.length === 0 ? query : `${query} ${sites.length === 1 ? sites[0] : `(${sites.join(" OR ")})`}`;
    // v2 raised the default limit from 5 to 10; keep 5 so result counts don't change under callers.
    const body: Record<string, unknown> = { query: scoped, limit: options?.limit ?? 5 };
    if (options?.recency !== undefined) body.tbs = TBS[options.recency];
    if (this.location !== undefined) body.location = this.location;
    if (options?.includeContent === true) body.scrapeOptions = { formats: ["markdown"] };
    // v2 groups results by source; we only request web results (the default source).
    const json = await this.post<{ data?: { web?: FirecrawlSearchItem[] } }>("/v2/search", body, options?.signal);
    return (json.data?.web ?? []).map((item) => ({
      title: item.title ?? item.url ?? "(untitled)",
      url: item.url ?? "",
      snippet: item.description ?? "",
      ...(item.markdown !== undefined ? { content: item.markdown } : {}),
    }));
  }

  async fetch(url: string, options?: UrlFetchOptions): Promise<UrlFetchResult> {
    const json = await this.post<{ data?: FirecrawlScrapeData }>("/v2/scrape", { url, formats: ["markdown"] }, options?.signal);
    const markdown = json.data?.markdown;
    if (markdown === undefined || markdown.length === 0) {
      throw new WebToolError(`Firecrawl returned no content for ${url}.`);
    }
    return {
      url,
      content: markdown,
      kind: "markdown",
      ...(json.data?.metadata?.title !== undefined ? { title: json.data.metadata.title } : {}),
    };
  }

  private async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new WebToolError(`Firecrawl request failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!res.ok) {
      throw new WebToolError(`Firecrawl returned HTTP ${res.status} ${res.statusText}.`);
    }
    return (await res.json()) as T;
  }
}
