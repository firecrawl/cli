/**
 * Types for search command
 */

import type { ScrapeFormat } from './scrape';

export type SearchSource = 'web' | 'images' | 'news' | 'papers' | 'alexandria';
/** Scrape formats usable with search; network and parse need scrape-only options. */
export type SearchScrapeFormat = Exclude<ScrapeFormat, 'network' | 'parse'>;
export type SearchCategory = 'research' | 'pdf' | 'developer' | 'gov';
export type SearchLane = 'instant' | 'ultra';

export interface SearchOptions {
  domainTools?: boolean;
  toolDetail?: 'compact' | 'summary' | 'full';
  /** Search query (required) */
  query: string;
  /** API key for Firecrawl */
  apiKey?: string;
  /** API URL for Firecrawl */
  apiUrl?: string;
  /** Force keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY */
  keyless?: boolean;
  /** Preview the API request locally without sending it */
  dryRun?: boolean;
  /** Maximum number of results (default: 5, max: 100) */
  limit?: number;
  /** Sources to search: web, images, news, papers, alexandria (default: web; alexandria is added when an API key is set) */
  sources?: SearchSource[];
  /** Categories to filter results: research, pdf, developer, gov */
  categories?: SearchCategory[];
  /** Restrict search results to these domains */
  includeDomains?: string[];
  /** Exclude search results from these domains */
  excludeDomains?: string[];
  /** Inclusive lower date bound (YYYY-MM-DD) */
  from?: string;
  /** Inclusive upper date bound (YYYY-MM-DD) */
  to?: string;
  /** Search lane: instant or ultra */
  lane?: SearchLane;
  /** Time-based search parameter (e.g., qdr:h, qdr:d, qdr:w, qdr:m, qdr:y) */
  tbs?: string;
  /** Location for geo-targeting (e.g., "Germany", "San Francisco,California,United States") */
  location?: string;
  /** ISO country code for geo-targeting (default: US) */
  country?: string;
  /** Timeout in milliseconds (default: 60000) */
  timeout?: number;
  /** Exclude URLs invalid for other Firecrawl endpoints */
  ignoreInvalidUrls?: boolean;
  /** Return query-relevant highlights instead of the original search snippets */
  highlights?: boolean;
  /** Enable or disable automatic supplemental structured enrichment (`data.additionalResults`) */
  enrichment?: boolean;
  /** Output file path */
  output?: string;
  /** Output as JSON format */
  json?: boolean;
  /** Output one compact JSON record per line (NDJSON) */
  jsonl?: boolean;
  /** Output one deduplicated result URL per line */
  urls?: boolean;
  /** Dot-path fields to project from JSON/JSONL records */
  select?: string[];
  /** Truncate text content fields to at most this many characters */
  maxChars?: number;
  /** Pretty print JSON output */
  pretty?: boolean;
  /** Enable scraping of search results */
  scrape?: boolean;
  /** Scrape formats when scraping is enabled */
  scrapeFormats?: SearchScrapeFormat[];
  /** Only main content when scraping */
  onlyMainContent?: boolean;
}

export interface WebSearchResult {
  url: string;
  title?: string;
  description?: string;
  position?: number;
  category?: string;
  /** Included when scraping is enabled */
  markdown?: string;
  html?: string;
  rawHtml?: string;
  links?: string[];
  screenshot?: string;
  metadata?: {
    title?: string;
    description?: string;
    sourceURL?: string;
    statusCode?: number;
    error?: string | null;
  };
}

export interface ImageSearchResult {
  title?: string;
  imageUrl: string;
  imageWidth?: number;
  imageHeight?: number;
  url: string;
  position?: number;
}

export interface NewsSearchResult {
  title?: string;
  snippet?: string;
  url: string;
  date?: string;
  imageUrl?: string;
  position?: number;
  /** Included when scraping is enabled */
  markdown?: string;
  html?: string;
  rawHtml?: string;
  links?: string[];
  screenshot?: string;
  metadata?: {
    title?: string;
    description?: string;
    sourceURL?: string;
    statusCode?: number;
    error?: string | null;
  };
}

export interface PaperSearchResult {
  paperId?: string;
  primaryId?: string;
  ids?: Record<string, string[]>;
  title?: string;
  abstract?: string;
  authors?: string[];
  createdDate?: string;
  updateDate?: string;
  score?: number;
  signals?: Record<string, unknown>;
  url?: string;
  snippet?: string;
  description?: string;
  publishedAt?: string;
  date?: string;
  year?: number;
  position?: number;
}

/**
 * One hit from the `developer` category. The index covers public repositories,
 * GitHub issues, merged pull requests, repository READMEs, and curated
 * documentation sites.
 * `description` holds the matched passage, which runs to several KB.
 */
export interface DeveloperSearchResult {
  url: string;
  title?: string;
  description?: string;
  position?: number;
  category?: string;
}

export interface SearchAdditionalResult {
  type: 'person' | 'company' | 'stock' | 'jobs' | 'paper' | 'vertical';
  url?: string;
  title?: string;
  summary?: string;
  attribution?: string | null;
  asOf?: string | null;
  data: Record<string, unknown>;
}

export interface SearchResultData {
  tools?: Record<string, unknown>[];
  web?: WebSearchResult[];
  images?: ImageSearchResult[];
  news?: NewsSearchResult[];
  papers?: PaperSearchResult[];
  /** Present when the `developer` category is requested. */
  developer?: DeveloperSearchResult[];
  /** Supplemental structured enrichment records attached alongside web results. */
  additionalResults?: SearchAdditionalResult[];
}

export interface SearchResult {
  success: boolean;
  data?: SearchResultData;
  warning?: string;
  id?: string;
  creditsUsed?: number;
  error?: string;
}
