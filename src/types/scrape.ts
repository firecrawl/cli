/**
 * Types and interfaces for the scrape command
 */

export type ScrapeFormat =
  | 'markdown'
  | 'html'
  | 'rawHtml'
  | 'links'
  | 'images'
  | 'emails'
  | 'phoneNumbers'
  | 'screenshot'
  | 'summary'
  | 'changeTracking'
  | 'json'
  | 'attributes'
  | 'branding'
  | 'network'
  | 'parse';

export interface ScrapeLocation {
  /** ISO 3166-1 alpha-2 country code (e.g., 'US', 'DE', 'BR') */
  country?: string;
  /** List of language codes (e.g., ['en', 'es']) */
  languages?: string[];
}

export interface ScrapeOptions {
  domainTools?: boolean;
  toolDetail?: 'compact' | 'summary' | 'full';
  /** URL to scrape */
  url: string;
  /** Output format(s) - single format or array of formats */
  formats?: ScrapeFormat[];
  /** Include only main content */
  onlyMainContent?: boolean;
  /** Wait time before scraping (ms) */
  waitFor?: number;
  /** Take screenshot */
  screenshot?: boolean;
  /** Take full page screenshot */
  fullPageScreenshot?: boolean;
  /** Include tags */
  includeTags?: string[];
  /** Exclude tags */
  excludeTags?: string[];
  /** API key for Firecrawl */
  apiKey?: string;
  /** API URL for Firecrawl */
  apiUrl?: string;
  /** Output file path */
  output?: string;
  /** Pretty print JSON output */
  pretty?: boolean;
  /** Force JSON output */
  json?: boolean;
  /** Output one compact JSON record per line (NDJSON) */
  jsonl?: boolean;
  /** Read newline-separated URLs from stdin */
  stdin?: boolean;
  /** Dot-path fields to project from JSON/JSONL output */
  select?: string[];
  /** Truncate text content to at most this many characters */
  maxChars?: number;
  /** Force keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY */
  keyless?: boolean;
  /** Preview the API request locally without sending it */
  dryRun?: boolean;
  /** Internal: skip writing the shared interact session file during multi-URL runs */
  skipInteractSession?: boolean;
  /** Show request timing and other useful information */
  timing?: boolean;
  /** Maximum age of cached content in milliseconds (API-level caching) */
  maxAge?: number;
  /** Maximum number of PDF pages to parse */
  maxPages?: number;
  /** Location settings for geo-targeted scraping */
  location?: ScrapeLocation;
  /** Question to ask about the page content (query format) */
  query?: string;
  /** JSON schema for json format */
  schema?: Record<string, unknown>;
  /** URL glob patterns for the network format */
  networkUrls?: string[];
  /** CSS parse rules object for the parse format */
  parseRules?: Record<string, unknown>;
  /** Include anchor text with links (linksWithText) */
  linksIncludeText?: boolean;
  /** Actions to run during scrape */
  actions?: Record<string, unknown>[];
  /** Proxy mode */
  proxy?: string;
  /** Persistent browser profile for maintaining state across scrapes */
  profile?: {
    name: string;
    saveChanges?: boolean;
  };
  /** Enable lockdown mode for the scrape */
  lockdown?: boolean;
  /** Redact personally identifiable information from returned content */
  redactPII?: boolean;
}

export interface ScrapeResult {
  success: boolean;
  data?: any;
  error?: string;
}
