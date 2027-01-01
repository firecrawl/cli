/**
 * Search command implementation
 */

import type {
  SearchOptions,
  SearchResult,
  SearchResultData,
  WebSearchResult,
  ImageSearchResult,
  NewsSearchResult,
  PaperSearchResult,
  DeveloperSearchResult,
  SearchSource,
} from '../types/search';
import {
  getClient,
  isKeylessMode,
  keylessRequest,
  validateKeylessOverride,
} from '../utils/client';
import { getApiKey, isCustomApiUrl } from '../utils/config';
import { buildDryRunPreview, emitDryRunPreview } from '../utils/dry-run';
import { writeOutput } from '../utils/output';
import { selectFields, truncateChars } from '../utils/transform';
import { withoutToolPrice } from '../utils/alexandria-prices';
import { apiFailure, requireAlexandriaKey } from './alexandria';

const DEFAULT_SEARCH_LIMIT = 5;

export const VALID_SEARCH_SOURCES: readonly SearchSource[] = [
  'web',
  'images',
  'news',
  'papers',
  'alexandria',
];

const DISCOVERY_REFUSALS = [
  'Provider discovery requires access and does not support zero data retention.',
  'This endpoint is not enabled for this team.',
  'Exchange is not enabled for this team.',
];

/**
 * Matches backend `searchDomainSchema`: valid lowercase hostname without protocol or path.
 */
const SEARCH_DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * Validate an ISO calendar date string (YYYY-MM-DD), rejecting impossible dates like 2026-02-30
 * or years before 1000 (matching backend `isValidIsoCalendarDate`).
 */
export function validateIsoDate(value: string, flagName: string): string {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `${flagName} must be a valid YYYY-MM-DD date (got "${value}")`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    year < 1000 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`${flagName} is not a valid calendar date: "${value}"`);
  }
  return trimmed;
}

function normalizeAndValidateDomain(domain: string, flagName: string): string {
  const normalized = domain.trim().toLowerCase();
  if (!SEARCH_DOMAIN_RE.test(normalized)) {
    throw new Error(
      `${flagName} contains invalid domain "${domain}": must be a valid hostname without protocol or path`
    );
  }
  return normalized;
}

/**
 * Normalize and validate domain filters against the backend hostname schema,
 * and reject exact overlaps between includeDomains and excludeDomains.
 */
export function validateDomainFilters(
  includeDomains?: string[],
  excludeDomains?: string[]
): {
  includeDomains?: string[];
  excludeDomains?: string[];
} {
  const normalizedInclude = includeDomains?.length
    ? includeDomains.map((d) =>
        normalizeAndValidateDomain(d, '--include-domains')
      )
    : undefined;
  const normalizedExclude = excludeDomains?.length
    ? excludeDomains.map((d) =>
        normalizeAndValidateDomain(d, '--exclude-domains')
      )
    : undefined;

  if (normalizedInclude && normalizedExclude) {
    const included = new Set(normalizedInclude);
    const overlaps: string[] = [];
    for (const domain of normalizedExclude) {
      if (included.has(domain) && !overlaps.includes(domain)) {
        overlaps.push(domain);
      }
    }

    if (overlaps.length > 0) {
      throw new Error(
        `--include-domains and --exclude-domains cannot overlap: ${overlaps.join(', ')}`
      );
    }
  }

  return {
    includeDomains: normalizedInclude,
    excludeDomains: normalizedExclude,
  };
}

/**
 * Validate local CLI and API search options before executing or previewing.
 */
export function validateSearchOptions(options: SearchOptions): void {
  validateKeylessOverride(options);

  if (
    options.keyless &&
    (options.domainTools || options.sources?.includes('alexandria'))
  ) {
    throw new Error(
      '--keyless cannot be combined with Alexandria tools or --domain-tools'
    );
  }

  if (options.urls && (options.json || options.jsonl)) {
    throw new Error('--urls cannot be combined with --json or --jsonl');
  }
  if (options.urls && options.pretty) {
    throw new Error('--urls cannot be combined with --pretty');
  }
  if (options.urls && options.select && options.select.length > 0) {
    throw new Error('--urls cannot be combined with --select');
  }
  if (options.json && options.jsonl) {
    throw new Error('Use either --json or --jsonl, not both');
  }
  if (options.jsonl && options.pretty) {
    throw new Error('--jsonl cannot be combined with --pretty');
  }

  if (
    options.maxChars !== undefined &&
    (!Number.isSafeInteger(options.maxChars) || options.maxChars < 1)
  ) {
    throw new Error('--max-chars must be a positive integer (>= 1)');
  }

  if (options.sources) {
    for (const source of options.sources) {
      if (!VALID_SEARCH_SOURCES.includes(source)) {
        throw new Error(
          `Invalid source "${source}". Valid sources: ${VALID_SEARCH_SOURCES.join(', ')}`
        );
      }
    }
  }

  if (
    options.lane !== undefined &&
    !['instant', 'ultra'].includes(options.lane)
  ) {
    throw new Error(
      `Invalid --lane "${options.lane}". Valid lanes: instant, ultra`
    );
  }

  if (options.lane === 'instant' && options.enrichment === true) {
    throw new Error('--lane instant cannot be combined with --enrichment');
  }
  if (options.lane === 'ultra' && options.enrichment === false) {
    throw new Error('--lane ultra cannot be combined with --no-enrichment');
  }

  if (options.tbs && (options.from || options.to)) {
    throw new Error('--from/--to cannot be combined with --tbs');
  }

  const from = options.from
    ? validateIsoDate(options.from, '--from')
    : undefined;
  const to = options.to ? validateIsoDate(options.to, '--to') : undefined;
  if (from && to && from > to) {
    throw new Error(`--from (${from}) must be on or before --to (${to})`);
  }

  validateDomainFilters(options.includeDomains, options.excludeDomains);
}

/**
 * Build the /v2/search request body from validated SearchOptions.
 */
export function buildSearchRequestBody(options: SearchOptions): {
  searchBody: Record<string, any>;
  requestedSources: SearchSource[];
  addsAlexandria: boolean;
  keyless: boolean;
} {
  validateSearchOptions(options);
  const { includeDomains, excludeDomains } = validateDomainFilters(
    options.includeDomains,
    options.excludeDomains
  );

  const keyless = isKeylessMode(
    options.apiKey,
    options.apiUrl,
    options.keyless
  );

  // Build search options for the SDK / HTTP request
  const searchParams: Record<string, any> = {
    limit: options.limit ?? DEFAULT_SEARCH_LIMIT,
    integration: 'cli',
  };
  searchParams.toolDetail = options.toolDetail ?? 'compact';

  // Authenticated searches always include Alexandria, keeping the requested sources.
  // Forced keyless mode bypasses stored credentials and never adds Alexandria.
  const requestedSources: SearchSource[] = options.sources?.length
    ? [...new Set(options.sources)]
    : ['web'];
  const addsAlexandria =
    !keyless &&
    !!getApiKey(options.apiKey) &&
    !requestedSources.includes('alexandria');
  const sources: SearchSource[] = addsAlexandria
    ? [...requestedSources, 'alexandria']
    : requestedSources;
  searchParams.sources = sources.map((source) => ({ type: source }));
  searchParams.domainTools =
    options.domainTools ??
    (sources.includes('alexandria') &&
      sources.some((source) => source !== 'alexandria'));

  if (options.highlights !== undefined) {
    searchParams.highlights = options.highlights;
  }

  if (options.enrichment !== undefined) {
    searchParams.enrichment = options.enrichment;
  }

  if (options.lane !== undefined) {
    searchParams.lane = options.lane;
  }

  if (includeDomains && includeDomains.length > 0) {
    searchParams.includeDomains = includeDomains;
  }

  if (excludeDomains && excludeDomains.length > 0) {
    searchParams.excludeDomains = excludeDomains;
  }

  if (options.from || options.to) {
    const dateRange: { from?: string; to?: string } = {};
    if (options.from) {
      dateRange.from = validateIsoDate(options.from, '--from');
    }
    if (options.to) {
      dateRange.to = validateIsoDate(options.to, '--to');
    }
    searchParams.date = dateRange;
  }

  // Add categories if specified
  if (options.categories && options.categories.length > 0) {
    searchParams.categories = options.categories.map((category) => ({
      type: category,
    }));
  }

  // Add time-based search parameter
  if (options.tbs) {
    searchParams.tbs = options.tbs;
  }

  // Add location parameter
  if (options.location) {
    searchParams.location = options.location;
  }

  // Add country parameter
  if (options.country) {
    searchParams.country = options.country;
  }

  // Add timeout parameter
  if (options.timeout !== undefined) {
    searchParams.timeout = options.timeout;
  }

  // Add ignoreInvalidURLs parameter
  if (options.ignoreInvalidUrls !== undefined) {
    searchParams.ignoreInvalidURLs = options.ignoreInvalidUrls;
  }

  // Add scrape options if scraping is enabled
  if (options.scrape) {
    const scrapeOptions: Record<string, any> = {};

    // Add formats
    if (options.scrapeFormats && options.scrapeFormats.length > 0) {
      scrapeOptions.formats = options.scrapeFormats.map((format) => ({
        type: format,
      }));
    } else {
      // Default to markdown if scraping is enabled but no formats specified
      scrapeOptions.formats = [{ type: 'markdown' }];
    }

    // Add onlyMainContent if specified
    if (options.onlyMainContent !== undefined) {
      scrapeOptions.onlyMainContent = options.onlyMainContent;
    }

    searchParams.scrapeOptions = scrapeOptions;
  }

  const searchBody = {
    query: options.query,
    ...searchParams,
  };

  return { searchBody, requestedSources, addsAlexandria, keyless };
}

/**
 * Execute search command
 */
export async function executeSearch(
  options: SearchOptions
): Promise<SearchResult> {
  try {
    const { searchBody, requestedSources, addsAlexandria, keyless } =
      buildSearchRequestBody(options);

    if (options.domainTools || options.sources?.includes('alexandria')) {
      requireAlexandriaKey(options.apiKey);
    }

    // Call /v2/search through the SDK's HTTP layer (auth + retries) instead
    // of `app.search()` so we keep the full response envelope. The high-level
    // `search()` helper drops `id` and `creditsUsed`, which breaks the
    // `firecrawl search-feedback <id>` workflow that consumers rely on.
    let envelope: Record<string, any>;
    if (keyless) {
      // Keyless free tier: header-less request. The API identifies the CLI via
      // the `integration: 'cli'` field already in searchParams.
      envelope = (await (options.keyless && isCustomApiUrl()
        ? keylessRequest('/v2/search', searchBody, { forceCloudUrl: true })
        : keylessRequest('/v2/search', searchBody))) as Record<string, any>;
    } else {
      const app = getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
      const post = (body: Record<string, unknown>) =>
        (app as any).http.post('/v2/search', body);
      const httpResponse = await post(searchBody).catch((error: any) => {
        const response = error?.response;
        const refused =
          response?.status === 403 &&
          DISCOVERY_REFUSALS.includes(response?.data?.error);
        if (!addsAlexandria || options.domainTools === true || !refused)
          throw error;
        return post({
          ...searchBody,
          sources: requestedSources.map((source) => ({ type: source })),
          domainTools: false,
        });
      });
      envelope = (httpResponse?.data ?? {}) as Record<string, any>;
    }
    const payload = (envelope.data ?? {}) as Record<string, any>;

    const data: SearchResultData = {};
    if (payload.tools) data.tools = payload.tools.map(withoutToolPrice);
    if (payload.web) data.web = payload.web as WebSearchResult[];
    if (payload.images) data.images = payload.images as ImageSearchResult[];
    if (payload.news) data.news = payload.news as NewsSearchResult[];
    if (payload.papers) data.papers = payload.papers as PaperSearchResult[];
    // The `developer` category is an extra arm rather than a filter on the web
    // results, so the API returns its hits in their own group.
    if (payload.developer)
      data.developer = payload.developer as DeveloperSearchResult[];
    if (Array.isArray(payload.additionalResults))
      data.additionalResults = payload.additionalResults;

    return {
      success: true,
      data,
      warning: envelope.warning,
      id: envelope.id,
      creditsUsed: envelope.creditsUsed,
    };
  } catch (error) {
    return {
      success: false,
      error:
        !options.keyless &&
        (options.domainTools || options.sources?.includes('alexandria'))
          ? JSON.stringify(apiFailure(error))
          : apiErrorMessage(error),
    };
  }
}

/** The API's own error text, which a raw HTTP error keeps only in its response body. */
function apiErrorMessage(error: unknown): string {
  const body = (error as { response?: { data?: { error?: unknown } } })
    ?.response?.data;
  if (typeof body?.error === 'string' && body.error) return body.error;
  return error instanceof Error ? error.message : 'Unknown error occurred';
}

/**
 * Collect deduplicated result URLs across web, developer, news, images, and papers.
 */
export function collectSearchUrls(data: SearchResultData): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (url: string | undefined) => {
    if (typeof url === 'string' && url.trim().length > 0 && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };

  for (const item of data.web ?? []) push(item.url);
  for (const item of data.developer ?? []) push(item.url);
  for (const item of data.news ?? []) push(item.url);
  for (const item of data.images ?? []) push(item.url || item.imageUrl);
  for (const item of data.papers ?? []) push(item.url);

  return urls;
}

/**
 * Flatten search results into source-tagged records for --jsonl output.
 */
export function collectSearchJsonlRecords(
  data: SearchResultData,
  options: { select?: string[]; maxChars?: number } = {}
): unknown[] {
  const records: Record<string, unknown>[] = [];

  for (const item of data.web ?? []) records.push({ source: 'web', ...item });
  for (const item of data.developer ?? [])
    records.push({ source: 'developer', ...item });
  for (const item of data.news ?? []) records.push({ source: 'news', ...item });
  for (const item of data.images ?? [])
    records.push({ source: 'images', ...item });
  for (const item of data.papers ?? [])
    records.push({ source: 'papers', ...item });
  for (const item of data.tools ?? [])
    records.push({ source: 'alexandria', ...item });
  for (const item of data.additionalResults ?? [])
    records.push({ source: 'additionalResults', ...item });

  return records.map((record) => {
    let shaped: unknown = record;
    if (options.select && options.select.length > 0) {
      shaped = selectFields(shaped, options.select);
    }
    if (options.maxChars !== undefined) {
      shaped = truncateChars(shaped, options.maxChars).value;
    }
    return shaped;
  });
}

function shapeSearchData(
  data: SearchResultData,
  options: { select?: string[]; maxChars?: number }
): Record<string, unknown> {
  const shaped: Record<string, unknown> = { ...data };

  if (options.select && options.select.length > 0) {
    for (const key of [
      'web',
      'developer',
      'news',
      'images',
      'papers',
      'tools',
      'additionalResults',
    ] as const) {
      const group = data[key];
      if (Array.isArray(group)) {
        shaped[key] = selectFields(group, options.select);
      }
    }
  }

  if (options.maxChars !== undefined) {
    return truncateChars(shaped, options.maxChars).value as Record<
      string,
      unknown
    >;
  }

  return shaped;
}

/**
 * Shorten a matched passage for the human-readable output. A developer passage
 * runs to several KB, which floods a terminal. `--json` keeps the full text.
 */
function clipPassage(passage: string): string {
  const collapsed = passage.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= 500) {
    return collapsed;
  }
  return `${collapsed.slice(0, 500)}… (truncated, use --json for the full passage)`;
}

/**
 * Format search data in human-readable way
 */
function formatSearchReadable(
  data: SearchResultData,
  options: SearchOptions
): string {
  const lines: string[] = [];

  // Format web results
  if (data.web && data.web.length > 0) {
    // Label the web group whenever another group follows it, so the reader can
    // tell the groups apart.
    const hasDeveloperResults = !!data.developer && data.developer.length > 0;
    const hasPaperResults = !!data.papers && data.papers.length > 0;
    if (
      (options.sources && options.sources.length > 1) ||
      hasDeveloperResults ||
      hasPaperResults ||
      !!data.tools?.length ||
      !!data.additionalResults?.length
    ) {
      lines.push('=== Web Results ===');
      lines.push('');
    }

    for (const result of data.web) {
      lines.push(`${result.title || 'Untitled'}`);
      lines.push(`  URL: ${result.url}`);
      if (result.description) {
        lines.push(`  ${result.description}`);
      }
      if (result.category) {
        lines.push(`  Category: ${result.category}`);
      }
      if (result.markdown) {
        lines.push('');
        lines.push('  --- Content ---');
        // Indent markdown content
        const indentedMarkdown = result.markdown
          .split('\n')
          .map((line) => `  ${line}`)
          .join('\n');
        lines.push(indentedMarkdown);
        lines.push('  --- End Content ---');
      }
      lines.push('');
    }
  }

  // Format developer results
  if (data.developer && data.developer.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('=== Developer Results ===');
    lines.push('');

    for (const result of data.developer) {
      lines.push(`${result.title || 'Untitled'}`);
      lines.push(`  URL: ${result.url}`);
      if (result.description) {
        lines.push(`  ${clipPassage(result.description)}`);
      }
      lines.push('');
    }
  }

  // Format image results
  if (data.images && data.images.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('=== Image Results ===');
    lines.push('');

    for (const result of data.images) {
      lines.push(`${result.title || 'Untitled'}`);
      lines.push(`  Image URL: ${result.imageUrl}`);
      lines.push(`  Source: ${result.url}`);
      if (result.imageWidth && result.imageHeight) {
        lines.push(`  Size: ${result.imageWidth}x${result.imageHeight}`);
      }
      lines.push('');
    }
  }

  // Format news results
  if (data.news && data.news.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('=== News Results ===');
    lines.push('');

    for (const result of data.news) {
      lines.push(`${result.title || 'Untitled'}`);
      lines.push(`  URL: ${result.url}`);
      if (result.date) {
        lines.push(`  Date: ${result.date}`);
      }
      if (result.snippet) {
        lines.push(`  ${result.snippet}`);
      }
      if (result.markdown) {
        lines.push('');
        lines.push('  --- Content ---');
        const indentedMarkdown = result.markdown
          .split('\n')
          .map((line) => `  ${line}`)
          .join('\n');
        lines.push(indentedMarkdown);
        lines.push('  --- End Content ---');
      }
      lines.push('');
    }
  }

  // Format paper results
  if (data.papers && data.papers.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('=== Paper Results ===');
    lines.push('');

    for (const result of data.papers) {
      lines.push(`${result.title || 'Untitled'}`);
      if (result.url) {
        lines.push(`  URL: ${result.url}`);
      }
      const paperId = result.primaryId || result.paperId;
      if (paperId) {
        lines.push(`  ID: ${paperId}`);
      }
      if (Array.isArray(result.authors) && result.authors.length > 0) {
        lines.push(`  Authors: ${result.authors.join(', ')}`);
      } else if (
        typeof result.authors === 'string' &&
        result.authors.trim().length > 0
      ) {
        lines.push(`  Authors: ${result.authors.trim()}`);
      }
      const published =
        result.createdDate ||
        result.updateDate ||
        result.publishedAt ||
        result.date;
      if (published) {
        lines.push(`  Date: ${published}`);
      } else if (result.year !== undefined) {
        lines.push(`  Year: ${result.year}`);
      }
      const summary = result.abstract || result.snippet || result.description;
      if (summary) {
        lines.push(`  ${clipPassage(summary)}`);
      }
      lines.push('');
    }
  }

  if (data.additionalResults && data.additionalResults.length > 0) {
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push('=== Additional Results ===');
    lines.push('');

    for (const item of data.additionalResults) {
      const heading = item.title
        ? `[${item.type}] ${item.title}`
        : `[${item.type}]`;
      lines.push(heading);
      if (item.url) {
        lines.push(`  URL: ${item.url}`);
      }
      if (item.summary) {
        lines.push(`  ${clipPassage(item.summary)}`);
      }
      if (item.asOf) {
        lines.push(`  As of: ${item.asOf}`);
      }
      if (item.attribution) {
        lines.push(`  Attribution: ${item.attribution}`);
      }
      if (item.data && Object.keys(item.data).length > 0) {
        lines.push(`  Data: ${clipPassage(JSON.stringify(item.data))}`);
      }
      lines.push('');
    }
  }

  if (data.tools?.length) {
    lines.push('=== Alexandria Tools ===', '');
    for (const tool of data.tools) {
      const address =
        typeof tool.provider === 'string' && typeof tool.capability === 'string'
          ? `${tool.provider}/${tool.capability}`
          : undefined;
      if ((options.toolDetail ?? 'compact') === 'compact') {
        lines.push(`  ${address ?? tool.id ?? 'Tool'}`);
        if (typeof tool.description === 'string')
          lines.push(`    ${clipPassage(tool.description)}`);
        lines.push('');
        continue;
      }
      const title = tool.label ?? tool.name ?? address ?? tool.id ?? 'Tool';
      lines.push(String(title));
      if (address) {
        lines.push(`  Tool: ${address}`);
        lines.push(
          `  Inspect: npx firecrawl-cli@alexandria list ${address} --json`
        );
      }
      if (typeof tool.description === 'string')
        lines.push(`  ${clipPassage(tool.description)}`);
      if (Array.isArray(tool.matchedUrls) && tool.matchedUrls.length)
        lines.push(`  Matches: ${tool.matchedUrls.join(', ')}`);
      lines.push('');
    }
    lines.push(
      (options.toolDetail ?? 'compact') === 'compact'
        ? 'Inspect: firecrawl list <provider> <capability> --pretty'
        : 'Discovery only. Inspect inputs, coverage and access in --json output.',
      'Use find-tools for tool sets or missing contracts; execute selected tools with scrape --alexandria <provider/capability> --options <json>.',
      ''
    );
  }

  return lines.join('\n');
}

/**
 * Handle search command output
 */
export async function handleSearchCommand(
  options: SearchOptions
): Promise<void> {
  if (options.dryRun) {
    let searchBody: Record<string, any>;
    try {
      searchBody = buildSearchRequestBody(options).searchBody;
    } catch (error) {
      console.error(
        'Error:',
        error instanceof Error ? error.message : 'Unknown error occurred'
      );
      process.exit(1);
    }

    const preview = buildDryRunPreview(
      'POST',
      '/v2/search',
      {
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        keyless: options.keyless,
        keylessCapable: !(
          options.domainTools || options.sources?.includes('alexandria')
        ),
      },
      searchBody
    );
    emitDryRunPreview(preview, options);
    return;
  }

  try {
    validateSearchOptions(options);
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
  }

  const result = await executeSearch(options);

  if (!result.success) {
    console.error('Error:', result.error);
    process.exit(1);
  }

  if (!result.data) {
    return;
  }

  // --urls mode: emit one deduplicated URL per line for Unix piping
  if (options.urls) {
    const urls = collectSearchUrls(result.data);
    const content = urls.length > 0 ? `${urls.join('\n')}\n` : '';
    writeOutput(content, options.output, !!options.output);
    return;
  }

  // --jsonl mode: emit one compact JSON record per line
  if (options.jsonl) {
    const records = collectSearchJsonlRecords(result.data, {
      select: options.select,
      maxChars: options.maxChars,
    });
    const content =
      records.length > 0
        ? `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
        : '';
    writeOutput(content, options.output, !!options.output);
    return;
  }

  // Check if there are any results
  const hasResults =
    (result.data.tools && result.data.tools.length > 0) ||
    (result.data.web && result.data.web.length > 0) ||
    (result.data.images && result.data.images.length > 0) ||
    (result.data.news && result.data.news.length > 0) ||
    (result.data.papers && result.data.papers.length > 0) ||
    (result.data.developer && result.data.developer.length > 0) ||
    (result.data.additionalResults && result.data.additionalResults.length > 0);

  const wantsJson =
    options.json ||
    options.pretty ||
    Boolean(options.select && options.select.length > 0);

  const noGovResultsWarning =
    options.categories?.includes('gov') && !result.data.web?.length
      ? result.warning
      : undefined;

  if (!hasResults && !wantsJson) {
    console.log('No results found.');
    if (noGovResultsWarning) {
      console.log(`\nWarning: ${noGovResultsWarning}`);
    }
    return;
  }

  let outputContent: string;

  // Use JSON format if --json, --pretty, or --select flag is set
  if (wantsJson) {
    const shapedData = shapeSearchData(result.data, {
      select: options.select,
      maxChars: options.maxChars,
    });
    const jsonOutput: Record<string, any> = {
      success: true,
      data: shapedData,
    };

    if (result.warning) {
      jsonOutput.warning = result.warning;
    }
    if (result.id) {
      jsonOutput.id = result.id;
    }
    if (result.creditsUsed !== undefined) {
      jsonOutput.creditsUsed = result.creditsUsed;
    }

    outputContent = options.pretty
      ? JSON.stringify(jsonOutput, null, 2)
      : JSON.stringify(jsonOutput);
  } else {
    // Default to human-readable format
    const readableData =
      options.maxChars !== undefined
        ? (truncateChars(result.data, options.maxChars)
            .value as SearchResultData)
        : result.data;
    outputContent = formatSearchReadable(readableData, options);
    if (noGovResultsWarning) {
      outputContent += `\nWarning: ${noGovResultsWarning}\n`;
    }
  }

  writeOutput(outputContent, options.output, !!options.output);
}
