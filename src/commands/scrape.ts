/**
 * Scrape command implementation
 */

import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { FormatOption } from 'firecrawl';
import type {
  ScrapeOptions,
  ScrapeResult,
  ScrapeFormat,
  ScrapeLocation,
} from '../types/scrape';
import {
  getClient,
  isKeylessMode,
  keylessRequest,
  validateKeylessOverride,
} from '../utils/client';
import { isCustomApiUrl } from '../utils/config';
import { buildDryRunPreview, emitDryRunPreview } from '../utils/dry-run';
import { validateNetworkUrls, validateParseRules } from '../utils/options';
import { handleScrapeOutput, writeOutput } from '../utils/output';
import { selectFields, truncateChars } from '../utils/transform';
import {
  saveInteractSession,
  clearInteractSession,
} from '../utils/interact-session';
import { getOrigin } from '../utils/url';
import { executeMap } from './map';
import { getStatus } from './status';
import { requireAlexandriaKey } from './alexandria';
import { withoutToolPrice } from '../utils/alexandria-prices';
import {
  lookupSiteProviders,
  releaseSiteProviderLookup,
  settleSiteProviderHint,
} from '../utils/alexandria-hint';

const HINT_WAIT_MS = 500;

/**
 * Output timing information if requested
 */
function outputTiming(
  options: ScrapeOptions,
  requestStartTime: number,
  requestEndTime: number,
  error?: Error | unknown
): void {
  if (!options.timing) return;

  const requestDuration = requestEndTime - requestStartTime;
  const timingInfo: {
    url: string;
    requestTime: string;
    duration: string;
    status: 'success' | 'error';
    error?: string;
  } = {
    url: options.url,
    requestTime: new Date(requestStartTime).toISOString(),
    duration: `${requestDuration}ms`,
    status: error ? 'error' : 'success',
  };

  if (error) {
    timingInfo.error = error instanceof Error ? error.message : 'Unknown error';
  }

  console.error('Timing:', JSON.stringify(timingInfo, null, 2));
}

/**
 * Resolve and validate scrape formats for both the API request and CLI output formatting.
 */
export function resolveScrapeFormats(options: ScrapeOptions): {
  requestFormats: FormatOption[];
  effectiveFormats: ScrapeFormat[];
} {
  const inputFormats: ScrapeFormat[] = options.formats
    ? [...new Set(options.formats)]
    : [];

  const { networkUrls, parseRules } = options;

  const hasNetworkFormat = inputFormats.includes('network');
  if (hasNetworkFormat && networkUrls === undefined) {
    throw new Error('The network format requires --network-urls <urls>');
  }
  if (networkUrls !== undefined) {
    validateNetworkUrls(networkUrls);
  }

  const hasParseFormat = inputFormats.includes('parse');
  if (hasParseFormat && parseRules === undefined) {
    throw new Error(
      'The parse format requires --parse-rules <json> or --parse-rules-file <path>'
    );
  }
  if (parseRules !== undefined) {
    validateParseRules(parseRules);
  }

  const requestFormats: FormatOption[] = [];
  const effectiveFormats: ScrapeFormat[] = [];
  const addEffective = (format: ScrapeFormat) => {
    if (!effectiveFormats.includes(format)) {
      effectiveFormats.push(format);
    }
  };

  for (const format of inputFormats) {
    if (format === 'json' && options.schema) {
      requestFormats.push({ type: 'json', schema: options.schema });
      addEffective('json');
    } else if (format === 'network' && networkUrls !== undefined) {
      requestFormats.push({ type: 'network', urls: networkUrls });
      addEffective('network');
    } else if (format === 'parse' && parseRules !== undefined) {
      requestFormats.push({ type: 'parse', rules: parseRules });
      addEffective('parse');
    } else if (format === 'network' || format === 'parse') {
      // Unreachable: the checks above reject these formats without their options.
      throw new Error(`The ${format} format is missing its required options`);
    } else if (format === 'links' && options.linksIncludeText) {
      requestFormats.push({ type: 'links', includeText: true });
      addEffective('links');
    } else {
      requestFormats.push(format);
      addEffective(format);
    }
  }

  if (networkUrls !== undefined && !hasNetworkFormat) {
    requestFormats.push({ type: 'network', urls: networkUrls });
    addEffective('network');
  }

  if (parseRules !== undefined && !hasParseFormat) {
    requestFormats.push({ type: 'parse', rules: parseRules });
    addEffective('parse');
  }

  if (options.linksIncludeText && !inputFormats.includes('links')) {
    requestFormats.push({ type: 'links', includeText: true });
    addEffective('links');
  }

  // Add screenshot format if requested and not already included
  if (options.fullPageScreenshot) {
    requestFormats.push({ type: 'screenshot', fullPage: true });
    addEffective('screenshot');
  } else if (options.screenshot && !inputFormats.includes('screenshot')) {
    requestFormats.push('screenshot');
    addEffective('screenshot');
  }

  // Inject query format if --query was provided
  if (options.query) {
    requestFormats.push({ type: 'query', prompt: options.query });
  }

  // If no formats specified, default to markdown
  if (requestFormats.length === 0) {
    requestFormats.push('markdown');
    addEffective('markdown');
  }

  return { requestFormats, effectiveFormats };
}

/**
 * Validate local scrape options before executing or previewing.
 */
export function validateScrapeOptions(options: ScrapeOptions): void {
  validateKeylessOverride(options);

  if (options.keyless && options.domainTools) {
    throw new Error('--keyless cannot be combined with --domain-tools');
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
}

/**
 * Build validated /v2/scrape parameters (excluding `url`).
 */
export function buildScrapeParams(
  options: ScrapeOptions
): Record<string, unknown> {
  validateScrapeOptions(options);
  const resolvedFormats = resolveScrapeFormats(options).requestFormats;

  const scrapeParams: Record<string, unknown> = {
    formats: resolvedFormats,
    integration: 'cli',
  };

  if (options.onlyMainContent !== undefined) {
    scrapeParams.onlyMainContent = options.onlyMainContent;
  }

  if (options.waitFor !== undefined) {
    scrapeParams.waitFor = options.waitFor;
  }

  if (options.includeTags && options.includeTags.length > 0) {
    scrapeParams.includeTags = options.includeTags;
  }

  if (options.excludeTags && options.excludeTags.length > 0) {
    scrapeParams.excludeTags = options.excludeTags;
  }

  if (options.maxAge !== undefined) {
    scrapeParams.maxAge = options.maxAge;
  }

  if (options.maxPages !== undefined) {
    scrapeParams.parsers = [{ type: 'pdf', maxPages: options.maxPages }];
  }

  if (options.location) {
    scrapeParams.location = options.location;
  }

  if (options.profile) {
    scrapeParams.profile = options.profile;
  }

  if (options.actions) {
    scrapeParams.actions = options.actions;
  }

  if (options.proxy) {
    scrapeParams.proxy = options.proxy;
  }

  if (options.lockdown) {
    scrapeParams.lockdown = true;
  }

  if (options.redactPII) {
    scrapeParams.redactPII = true;
  }

  if (options.toolDetail !== undefined) {
    scrapeParams.toolDetail = options.toolDetail;
  }

  if (options.domainTools) {
    scrapeParams.domainTools = true;
  }

  return scrapeParams;
}

/**
 * Execute the scrape command
 */
export async function executeScrape(
  options: ScrapeOptions
): Promise<ScrapeResult> {
  // Build and validate scrape options and formats
  let scrapeParams: Record<string, unknown>;
  try {
    scrapeParams = buildScrapeParams(options);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }

  // Execute scrape with timing - only wrap the scrape call in try-catch
  const requestStartTime = Date.now();
  const keyless = isKeylessMode(
    options.apiKey,
    options.apiUrl,
    options.keyless
  );
  const siteLookup =
    options.domainTools || options.lockdown || keyless
      ? undefined
      : lookupSiteProviders(options.url, options);

  try {
    if (options.domainTools) {
      requireAlexandriaKey(options.apiKey);
    }
    let result: any;
    if (keyless) {
      // Keyless free tier: header-less request. The API identifies the CLI via
      // the `integration: 'cli'` field already in scrapeParams.
      const json =
        options.keyless && isCustomApiUrl()
          ? await keylessRequest(
              '/v2/scrape',
              {
                url: options.url,
                ...scrapeParams,
              },
              { forceCloudUrl: true }
            )
          : await keylessRequest('/v2/scrape', {
              url: options.url,
              ...scrapeParams,
            });
      result = json?.data ?? json;
    } else {
      const app = getClient({
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
      });
      result = await app.scrape(options.url, scrapeParams);
    }
    const requestEndTime = Date.now();
    outputTiming(options, requestStartTime, requestEndTime);

    const scrapeId = result?.metadata?.scrapeId;
    if (scrapeId && !options.skipInteractSession) {
      process.stderr.write(`Scrape ID: ${scrapeId}\n`);
      try {
        saveInteractSession({
          scrapeId,
          url: options.url,
          createdAt: new Date().toISOString(),
        });
      } catch {
        process.stderr.write(
          `Warning: Could not save scrape session. ` +
            `Use --scrape-id ${scrapeId} with interact.\n`
        );
      }
    }

    const hint =
      siteLookup && (await settleSiteProviderHint(siteLookup, HINT_WAIT_MS));
    if (hint) process.stderr.write(`${hint}\n`);

    return {
      success: true,
      data: Array.isArray(result?.tools)
        ? { ...result, tools: result.tools.map(withoutToolPrice) }
        : result,
    };
  } catch (error) {
    if (siteLookup) releaseSiteProviderLookup(siteLookup);
    const requestEndTime = Date.now();
    outputTiming(options, requestStartTime, requestEndTime, error);

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * Handle scrape command output
 */
export async function handleScrapeCommand(
  options: ScrapeOptions
): Promise<void> {
  if (options.dryRun) {
    let scrapeParams: Record<string, unknown>;
    try {
      scrapeParams = buildScrapeParams(options);
    } catch (error) {
      console.error(
        'Error:',
        error instanceof Error ? error.message : 'Unknown error occurred'
      );
      process.exit(1);
      return;
    }
    const preview = buildDryRunPreview(
      'POST',
      '/v2/scrape',
      {
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        keyless: options.keyless,
        keylessCapable: true,
      },
      { url: options.url, ...scrapeParams }
    );
    emitDryRunPreview(preview, options);
    return;
  }

  try {
    validateScrapeOptions(options);
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
    return;
  }

  const result = await executeScrape(options);

  // Query mode: output answer directly unless JSON/JSONL/select is requested
  const forceStructured =
    options.json ||
    options.jsonl ||
    Boolean(options.select && options.select.length > 0);
  if (
    options.query &&
    !forceStructured &&
    result.success &&
    result.data?.answer
  ) {
    const answer =
      options.maxChars !== undefined
        ? (truncateChars(result.data.answer, options.maxChars).value as string)
        : result.data.answer;
    writeOutput(answer, options.output, !!options.output);
    return;
  }

  // Determine effective formats for output handling
  const effectiveFormats: ScrapeFormat[] = result.success
    ? resolveScrapeFormats(options).effectiveFormats
    : ['markdown'];

  handleScrapeOutput(
    result,
    effectiveFormats.length > 0 ? effectiveFormats : ['markdown'],
    options.output,
    options.pretty,
    options.json,
    {
      jsonl: options.jsonl,
      select: options.select,
      maxChars: options.maxChars,
    }
  );
}

/**
 * Generate a filename from a URL for saving to .firecrawl/
 */
function urlToFilename(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');
    const pathPart = parsed.pathname
      .replace(/^\/|\/$/g, '')
      .replace(/\//g, '-');
    if (!pathPart) return `${host}.md`;
    return `${host}-${pathPart}.md`;
  } catch {
    return url.replace(/[^a-zA-Z0-9.-]/g, '_') + '.md';
  }
}

const MULTI_SCRAPE_CONCURRENCY = 5;

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

/**
 * Handle scrape for multiple URLs (or JSONL streaming).
 * With --jsonl, emits one compact JSON record per URL to stdout (or -o file).
 * Otherwise, each result is saved as a separate file in .firecrawl/.
 */
export async function handleMultiScrapeCommand(
  urls: string[],
  options: ScrapeOptions
): Promise<void> {
  let scrapeParams: Record<string, unknown>;
  try {
    scrapeParams = buildScrapeParams(options);
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
    return;
  }

  if (options.dryRun) {
    const ctx = {
      apiKey: options.apiKey,
      apiUrl: options.apiUrl,
      keyless: options.keyless,
      keylessCapable: true,
    };
    if (options.jsonl) {
      const lines = urls.map((url) =>
        JSON.stringify(
          buildDryRunPreview('POST', '/v2/scrape', ctx, {
            url,
            ...scrapeParams,
          })
        )
      );
      const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
      writeOutput(content, options.output, !!options.output);
      return;
    }
    if (urls.length === 1) {
      const preview = buildDryRunPreview('POST', '/v2/scrape', ctx, {
        url: urls[0],
        ...scrapeParams,
      });
      emitDryRunPreview(preview, options);
      return;
    }
    const requests = urls.map((url) => {
      const { dryRun: _dryRun, ...req } = buildDryRunPreview(
        'POST',
        '/v2/scrape',
        ctx,
        { url, ...scrapeParams }
      );
      return req;
    });
    emitDryRunPreview({ dryRun: true, requests }, options);
    return;
  }

  if (options.jsonl) {
    let completedCount = 0;
    let errorCount = 0;
    const total = urls.length;
    let outputStream: WriteStream | undefined;
    let streamError: Error | undefined;

    if (options.output) {
      const dir = dirname(options.output);
      if (dir && dir !== '.') {
        mkdirSync(dir, { recursive: true });
      }
      outputStream = createWriteStream(options.output, { encoding: 'utf-8' });
      outputStream.on('error', (err) => {
        streamError = err;
      });
    }

    const writeJsonlLine = async (line: string): Promise<void> => {
      if (!outputStream) {
        process.stdout.write(`${line}\n`);
        return;
      }
      if (streamError) {
        throw streamError;
      }
      if (!outputStream.write(`${line}\n`)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            outputStream!.off('error', onError);
            resolve();
          };
          const onError = (err: Error) => {
            outputStream!.off('drain', onDrain);
            reject(err);
          };
          outputStream!.once('drain', onDrain);
          outputStream!.once('error', onError);
        });
      }
    };

    const closeOutputStream = async (): Promise<void> => {
      if (!outputStream) return;
      if (streamError) {
        outputStream.destroy();
        throw streamError;
      }
      await new Promise<void>((resolve, reject) => {
        outputStream!.once('finish', resolve);
        outputStream!.once('error', reject);
        outputStream!.end();
      });
    };

    process.stderr.write(`Scraping ${total} URL${total === 1 ? '' : 's'}...\n`);

    try {
      await runWithConcurrency(urls, MULTI_SCRAPE_CONCURRENCY, async (url) => {
        const scrapeOptions: ScrapeOptions = {
          ...options,
          url,
          skipInteractSession: total > 1,
        };
        const result = await executeScrape(scrapeOptions);
        const currentCount = ++completedCount;

        let record: Record<string, unknown>;
        if (!result.success) {
          errorCount++;
          process.stderr.write(
            `[${currentCount}/${total}] Error: ${url} - ${result.error}\n`
          );
          record = {
            url,
            success: false,
            error: result.error,
          };
        } else {
          let shaped: unknown = result.data;
          let truncated = false;
          if (options.select && options.select.length > 0) {
            shaped = selectFields(shaped, options.select);
          }
          if (options.maxChars !== undefined) {
            const truncatedRes = truncateChars(shaped, options.maxChars);
            shaped = truncatedRes.value;
            truncated = truncatedRes.truncated;
          }
          record = {
            url,
            success: true,
            data: shaped,
            ...(truncated ? { truncated: true } : {}),
          };
          process.stderr.write(`[${currentCount}/${total}] Scraped: ${url}\n`);
        }

        await writeJsonlLine(JSON.stringify(record));
      });
    } finally {
      await closeOutputStream();
    }

    if (total > 1) {
      clearInteractSession();
    }
    process.stderr.write(
      `\nCompleted: ${completedCount - errorCount}/${total} succeeded`
    );
    if (errorCount > 0) {
      process.stderr.write(`, ${errorCount} failed`);
    }
    process.stderr.write('\n');

    if (errorCount === total) {
      process.exit(1);
    }
    return;
  }

  const fs = await import('fs');
  const path = await import('path');

  const dir = '.firecrawl';
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let completedCount = 0;
  let errorCount = 0;
  const total = urls.length;

  process.stderr.write(`Scraping ${total} URLs...\n`);

  await runWithConcurrency(urls, MULTI_SCRAPE_CONCURRENCY, async (url) => {
    const scrapeOptions: ScrapeOptions = {
      ...options,
      url,
      skipInteractSession: total > 1,
    };
    const result = await executeScrape(scrapeOptions);

    const currentCount = ++completedCount;

    if (!result.success) {
      errorCount++;
      process.stderr.write(
        `[${currentCount}/${total}] Error: ${url} - ${result.error}\n`
      );
      return;
    }

    let dataToSave = result.data;
    if (options.select && options.select.length > 0) {
      dataToSave = selectFields(dataToSave, options.select);
    }
    if (options.maxChars !== undefined) {
      dataToSave = truncateChars(dataToSave, options.maxChars).value;
    }

    const filename = urlToFilename(url);
    const filepath = path.join(dir, filename);
    const content =
      options.select?.length || options.json
        ? JSON.stringify(dataToSave, null, options.pretty ? 2 : 0)
        : dataToSave?.markdown || JSON.stringify(dataToSave);
    fs.writeFileSync(filepath, content, 'utf-8');

    process.stderr.write(`[${currentCount}/${total}] Saved: ${filepath}\n`);
  });

  clearInteractSession();
  process.stderr.write(
    `\nCompleted: ${completedCount - errorCount}/${total} succeeded`
  );
  if (errorCount > 0) {
    process.stderr.write(`, ${errorCount} failed`);
  }
  process.stderr.write(
    '\nTip: Use --scrape-id <id> with interact to target a specific scrape.\n'
  );

  if (errorCount === total) {
    process.exit(1);
  }
}

/**
 * Convert a URL path into a nested directory path with index.md.
 * e.g. https://docs.example.com/features/scrape → docs.example.com/features/scrape/index.md
 *      https://docs.example.com/ → docs.example.com/index.md
 */
function urlToNestedPath(url: string, filename: string = 'index.md'): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');
    const pathPart = parsed.pathname.replace(/^\/|\/$/g, '');
    if (!pathPart) return `${host}/${filename}`;
    return `${host}/${pathPart}/${filename}`;
  } catch {
    return url.replace(/[^a-zA-Z0-9.-]/g, '_') + `/${filename}`;
  }
}

/**
 * Map an entire site and scrape all discovered URLs.
 * Organizes results into nested directories based on URL paths.
 */
interface AllScrapeOptions {
  limit?: number;
  yes?: boolean;
  search?: string;
  includePaths?: string[];
  excludePaths?: string[];
  allowSubdomains?: boolean;
}

/**
 * Ask a question and return the trimmed answer.
 */
async function ask(question: string): Promise<string> {
  const readline = await import('readline');
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const answer = await new Promise<string>((resolve) => {
    rl.question(question, resolve);
  });
  rl.close();
  return answer.trim();
}

/**
 * Extract top-level path segments from URLs and return them with counts, sorted by frequency.
 */
function getTopPaths(urls: string[]): { path: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const url of urls) {
    try {
      const parts = new URL(url).pathname.replace(/^\//, '').split('/');
      if (parts[0]) {
        const segment = '/' + parts[0];
        counts.set(segment, (counts.get(segment) || 0) + 1);
      }
    } catch {
      // skip
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([p, count]) => ({ path: p, count }));
}

/**
 * Run the interactive wizard when no flags are passed.
 */
async function runWizard(
  urls: string[],
  options: ScrapeOptions,
  allOptions: AllScrapeOptions
): Promise<{
  options: ScrapeOptions;
  allOptions: AllScrapeOptions;
  urls: string[];
}> {
  const { checkbox, confirm } = await import('@inquirer/prompts');

  // 1. Formats (spacebar multi-select)
  const formatChoices = await checkbox<string>({
    message: 'Which formats? (space to select, enter to confirm)',
    choices: [
      { name: 'markdown', value: 'markdown', checked: true },
      { name: 'html', value: 'html' },
      { name: 'links', value: 'links' },
      { name: 'images', value: 'images' },
      { name: 'summary', value: 'summary' },
      { name: 'screenshot', value: 'screenshot' },
      { name: 'full page screenshot', value: 'fullPageScreenshot' },
    ],
  });

  const formats: ScrapeFormat[] = [];
  for (const choice of formatChoices) {
    if (choice === 'fullPageScreenshot') {
      options = { ...options, fullPageScreenshot: true };
    } else if (choice === 'screenshot') {
      options = { ...options, screenshot: true };
    } else {
      formats.push(choice as ScrapeFormat);
    }
  }
  if (
    formats.length === 0 &&
    !options.screenshot &&
    !options.fullPageScreenshot
  ) {
    formats.push('markdown');
  }
  if (formats.length > 0) {
    options = { ...options, formats };
  }

  // 2. Main content only
  const mainContent = await confirm({
    message: 'Only main content?',
    default: true,
  });
  options = { ...options, onlyMainContent: mainContent };

  // 3. Filter by paths (spacebar multi-select from discovered paths)
  const topPaths = getTopPaths(urls);
  if (topPaths.length > 1) {
    const pathChoices = await checkbox<string>({
      message: 'Filter to specific paths? (space to select, enter to skip)',
      choices: topPaths.map((p) => ({
        name: `${p.path} (${p.count} pages)`,
        value: p.path,
      })),
    });

    if (pathChoices.length > 0) {
      allOptions = { ...allOptions, includePaths: pathChoices };
      urls = urls.filter((url) => {
        try {
          const pathname = new URL(url).pathname;
          return pathChoices.some((p) => pathname.startsWith(p));
        } catch {
          return false;
        }
      });
    }
  }

  return { options, allOptions, urls };
}

export async function handleAllScrapeCommand(
  siteUrl: string,
  options: ScrapeOptions,
  allOptions: AllScrapeOptions = {}
): Promise<void> {
  try {
    resolveScrapeFormats(options);
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
    return;
  }

  let { limit, yes, search, includePaths, excludePaths, allowSubdomains } =
    allOptions;
  const fs = await import('fs');
  const path = await import('path');

  // Map from origin so non-root URLs (e.g. pasted subpage) work reliably
  const mapUrl = getOrigin(siteUrl);
  process.stderr.write(`Mapping ${mapUrl}...\n`);

  const mapResult = await executeMap({
    urlOrJobId: mapUrl,
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    search,
    includeSubdomains: allowSubdomains,
  });

  if (!mapResult.success || !mapResult.data) {
    console.error('Error mapping site:', mapResult.error);
    process.exit(1);
  }

  const totalFound = mapResult.data.links.length;
  let urls = mapResult.data.links.map((link) => link.url);

  if (urls.length === 0) {
    console.error('No URLs found on site.');
    process.exit(1);
  }

  process.stderr.write(`Found ${totalFound} pages on ${mapUrl}\n`);

  // Detect if user passed any explicit flags (non-interactive mode)
  const hasExplicitFlags =
    yes ||
    limit !== undefined ||
    includePaths !== undefined ||
    excludePaths !== undefined ||
    (options.formats &&
      options.formats.length > 0 &&
      options.formats[0] !== 'markdown') ||
    options.screenshot ||
    options.fullPageScreenshot ||
    options.networkUrls !== undefined ||
    options.parseRules !== undefined ||
    options.linksIncludeText ||
    options.onlyMainContent !== undefined;

  if (!hasExplicitFlags && process.stdin.isTTY) {
    const result = await runWizard(urls, options, allOptions);
    options = result.options;
    allOptions = result.allOptions;
    urls = result.urls;
    includePaths = allOptions.includePaths;
    excludePaths = allOptions.excludePaths;
  } else {
    // Apply filters from flags
    if (includePaths && includePaths.length > 0) {
      urls = urls.filter((url) => {
        try {
          const pathname = new URL(url).pathname;
          return includePaths!.some((p) => pathname.startsWith(p));
        } catch {
          return false;
        }
      });
    }

    if (excludePaths && excludePaths.length > 0) {
      urls = urls.filter((url) => {
        try {
          const pathname = new URL(url).pathname;
          return !excludePaths!.some((p) => pathname.startsWith(p));
        } catch {
          return true;
        }
      });
    }
  }

  if (urls.length === 0) {
    console.error('No URLs matched after filtering.');
    process.exit(1);
  }

  if (limit && limit > 0) {
    urls = urls.slice(0, limit);
  }

  // Preflight: check credits and concurrency
  const status = await getStatus();
  const maxConcurrency = status.concurrency?.max || urls.length;

  if (status.credits) {
    const creditsNeeded = urls.length;
    const remaining = status.credits.remaining;

    if (creditsNeeded > remaining) {
      console.error(
        `Error: Not enough credits. Need ${creditsNeeded}, have ${remaining}.`
      );
      process.exit(1);
    }
  }

  if (!yes) {
    const creditsMsg = status.credits
      ? `, ${urls.length} credits (${status.credits.remaining.toLocaleString()} remaining)`
      : '';
    process.stderr.write(
      `\nScrape ${urls.length} pages${creditsMsg}, ${maxConcurrency} at a time.\n`
    );

    const answer = await ask('Continue? (y/N or enter a number to set limit) ');
    const asNumber = parseInt(answer, 10);

    if (!isNaN(asNumber) && asNumber > 0) {
      urls = urls.slice(0, asNumber);
      process.stderr.write(`Limiting to ${urls.length} pages.\n`);
    } else if (answer.toLowerCase() !== 'y') {
      process.stderr.write('Aborted.\n');
      process.exit(0);
    }
  }

  process.stderr.write(
    `Scraping ${urls.length}${limit ? ` of ${mapResult.data.links.length}` : ''} pages (${maxConcurrency} at a time)...\n`
  );

  const baseDir = '.firecrawl';
  let completedCount = 0;
  let errorCount = 0;
  const total = urls.length;

  let urlIndex = 0;

  const processUrl = async (url: string): Promise<void> => {
    const scrapeOptions: ScrapeOptions = { ...options, url };
    const result = await executeScrape(scrapeOptions);

    const currentCount = ++completedCount;

    if (!result.success) {
      errorCount++;
      process.stderr.write(
        `[${currentCount}/${total}] Error: ${url} - ${result.error}\n`
      );
      return;
    }

    // Save each format as its own file
    const resolvedEffective = resolveScrapeFormats(options).effectiveFormats;
    const formats: ScrapeFormat[] =
      resolvedEffective.length > 0 ? resolvedEffective : ['markdown'];

    // Ensure output directory exists
    const dirPath = urlToNestedPath(url, '').replace(/\/$/, '');
    const dir = path.join(baseDir, dirPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const savedFiles: string[] = [];

    for (const fmt of formats) {
      if (fmt === 'screenshot') {
        if (result.data?.screenshot) {
          try {
            const response = await fetch(result.data.screenshot);
            if (response.ok) {
              const buffer = Buffer.from(await response.arrayBuffer());
              const filepath = path.join(dir, 'screenshot.png');
              fs.writeFileSync(filepath, buffer);
              savedFiles.push(filepath);
            }
          } catch {
            // Silently skip failed screenshot downloads
          }
        }
      } else if (fmt === 'markdown') {
        if (result.data?.markdown) {
          const filepath = path.join(dir, 'index.md');
          fs.writeFileSync(filepath, result.data.markdown, 'utf-8');
          savedFiles.push(filepath);
        }
      } else if (fmt === 'html' || fmt === 'rawHtml') {
        const html = result.data?.html || result.data?.rawHtml;
        if (html) {
          const filepath = path.join(dir, 'index.html');
          fs.writeFileSync(filepath, html, 'utf-8');
          savedFiles.push(filepath);
        }
      } else if (fmt === 'links') {
        if (Array.isArray(result.data?.links)) {
          const filepath = path.join(dir, 'links.txt');
          fs.writeFileSync(filepath, result.data.links.join('\n'), 'utf-8');
          savedFiles.push(filepath);
        }
        if (Array.isArray(result.data?.linksWithText)) {
          const filepath = path.join(dir, 'links-with-text.json');
          fs.writeFileSync(
            filepath,
            JSON.stringify(result.data.linksWithText, null, 2),
            'utf-8'
          );
          savedFiles.push(filepath);
        }
      } else if (fmt === 'images') {
        if (Array.isArray(result.data?.images)) {
          const filepath = path.join(dir, 'images.txt');
          fs.writeFileSync(filepath, result.data.images.join('\n'), 'utf-8');
          savedFiles.push(filepath);
        }
      } else if (fmt === 'emails') {
        if (Array.isArray(result.data?.emails)) {
          const filepath = path.join(dir, 'emails.txt');
          fs.writeFileSync(filepath, result.data.emails.join('\n'), 'utf-8');
          savedFiles.push(filepath);
        }
      } else if (fmt === 'phoneNumbers') {
        if (Array.isArray(result.data?.phoneNumbers)) {
          const filepath = path.join(dir, 'phone-numbers.txt');
          fs.writeFileSync(
            filepath,
            result.data.phoneNumbers.join('\n'),
            'utf-8'
          );
          savedFiles.push(filepath);
        }
      } else if (fmt === 'parse') {
        if (result.data?.parsed !== undefined) {
          const filepath = path.join(dir, 'parsed.json');
          fs.writeFileSync(
            filepath,
            JSON.stringify(result.data.parsed, null, 2),
            'utf-8'
          );
          savedFiles.push(filepath);
        }
      } else if (fmt === 'network') {
        if (result.data?.network !== undefined) {
          const filepath = path.join(dir, 'network.json');
          fs.writeFileSync(
            filepath,
            JSON.stringify(result.data.network, null, 2),
            'utf-8'
          );
          savedFiles.push(filepath);
        }
      } else if (fmt === 'summary') {
        if (result.data?.summary) {
          const filepath = path.join(dir, 'summary.md');
          fs.writeFileSync(filepath, result.data.summary, 'utf-8');
          savedFiles.push(filepath);
        }
      } else if (fmt === 'json') {
        const filepath = path.join(dir, 'index.json');
        fs.writeFileSync(
          filepath,
          JSON.stringify(result.data, null, 2),
          'utf-8'
        );
        savedFiles.push(filepath);
      } else {
        const filepath = path.join(dir, 'index.json');
        fs.writeFileSync(
          filepath,
          JSON.stringify(result.data, null, 2),
          'utf-8'
        );
        savedFiles.push(filepath);
      }
    }

    process.stderr.write(
      `[${currentCount}/${total}] Saved: ${dir}/ (${savedFiles.length} files)\n`
    );
  };

  const runWorker = async (): Promise<void> => {
    while (urlIndex < urls.length) {
      const currentUrl = urls[urlIndex++];
      await processUrl(currentUrl);
    }
  };

  const workers = Array.from(
    { length: Math.min(maxConcurrency, urls.length) },
    () => runWorker()
  );

  await Promise.all(workers);

  process.stderr.write(
    `\nCompleted: ${completedCount - errorCount}/${total} succeeded`
  );
  if (errorCount > 0) {
    process.stderr.write(`, ${errorCount} failed`);
  }
  process.stderr.write('\n');

  if (errorCount === total) {
    process.exit(1);
  }
}
