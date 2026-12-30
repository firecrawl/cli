/**
 * Batch scrape command implementation
 */

import { readFileSync } from 'fs';
import type {
  BatchScrapeCommandOptions,
  BatchScrapeResult,
} from '../types/batch-scrape';
import { getClient } from '../utils/client';
import { buildDryRunPreview, emitDryRunPreview } from '../utils/dry-run';
import {
  parseFormats,
  validateNetworkUrls,
  validateParseRules,
} from '../utils/options';
import { writeOutput } from '../utils/output';
import { createProgressLine } from '../utils/spinner';
import {
  mergeAndNormalizeUrls,
  parseUrlLines,
  readUrlsFromStream,
} from '../utils/stdin';
import { normalizeUrl } from '../utils/url';

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];

/**
 * Collect URLs from positional arguments and an optional file with one URL
 * per line. Blank lines and lines starting with # are ignored.
 */
export function collectBatchScrapeUrls(
  positional: string[],
  urlsFile?: string
): string[] {
  let fromFile: string[] = [];
  if (urlsFile) {
    let content: string;
    try {
      content = readFileSync(urlsFile, 'utf-8');
    } catch {
      throw new Error(`Could not read --urls-file: ${urlsFile}`);
    }
    fromFile = parseUrlLines(content);
  }

  return [...new Set([...positional, ...fromFile].map(normalizeUrl))];
}

/**
 * Collect URLs from positional arguments, an optional file (or "-" for stdin),
 * and/or explicit --stdin. Blank lines and lines starting with # are ignored.
 */
export async function collectBatchScrapeUrlsAsync(
  positional: string[],
  options: {
    urlsFile?: string;
    stdin?: boolean;
    stdinStream?: NodeJS.ReadableStream;
  } = {}
): Promise<string[]> {
  const { urlsFile, stdin, stdinStream } = options;
  let fromFile: string[] = [];
  const wantsStdin = Boolean(stdin) || urlsFile === '-';

  if (urlsFile && urlsFile !== '-') {
    let content: string;
    try {
      content = readFileSync(urlsFile, 'utf-8');
    } catch {
      throw new Error(`Could not read --urls-file: ${urlsFile}`);
    }
    fromFile = parseUrlLines(content);
  }

  const fromStdin = wantsStdin ? await readUrlsFromStream(stdinStream) : [];

  return mergeAndNormalizeUrls([positional, fromFile, fromStdin]);
}

function upsertFormatObject(
  formats: unknown[],
  typeName: string,
  replacement: Record<string, unknown>
): unknown[] {
  const matches = (format: unknown) =>
    format === typeName ||
    (typeof format === 'object' &&
      format !== null &&
      (format as { type?: unknown }).type === typeName);
  const index = formats.findIndex(matches);
  const merged = formats.filter((format) => !matches(format));
  merged.splice(index === -1 ? merged.length : index, 0, replacement);
  return merged;
}

/**
 * Build the scrape options applied to every URL. Explicit flags override
 * --scrape-options; --schema/--prompt, --network-urls, --parse-rules, and
 * --links-include-text add or configure their corresponding formats.
 */
export function buildBatchScrapeOptions(
  options: BatchScrapeCommandOptions
): Record<string, unknown> {
  const { schema, prompt, networkUrls, parseRules, linksIncludeText } = options;
  const wantsJson = schema !== undefined || prompt !== undefined;
  const wantsNetwork = networkUrls !== undefined;
  const wantsParse = parseRules !== undefined;
  const wantsLinksWithText = Boolean(linksIncludeText);
  const wantsStructuredFormat =
    wantsJson || wantsNetwork || wantsParse || wantsLinksWithText;
  const scrapeOptions: Record<string, unknown> = { ...options.scrapeOptions };

  const baseFormats: unknown[] | undefined = options.format
    ? parseFormats(options.format)
    : Array.isArray(scrapeOptions.formats)
      ? scrapeOptions.formats
      : undefined;
  const formats = baseFormats ?? (wantsStructuredFormat ? [] : undefined);
  if (formats) {
    if (formats.includes('json') && !wantsJson) {
      throw new Error(
        'The json format requires --schema, --schema-file, or --prompt'
      );
    }
    if (formats.includes('network') && !wantsNetwork) {
      throw new Error('The network format requires --network-urls <urls>');
    }
    if (formats.includes('parse') && !wantsParse) {
      throw new Error(
        'The parse format requires --parse-rules <json> or --parse-rules-file <path>'
      );
    }

    let merged = [...formats];
    if (wantsJson) {
      merged = upsertFormatObject(merged, 'json', {
        type: 'json',
        ...(schema !== undefined ? { schema } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      });
    }
    if (wantsNetwork) {
      validateNetworkUrls(networkUrls);
      merged = upsertFormatObject(merged, 'network', {
        type: 'network',
        urls: networkUrls,
      });
    }
    if (wantsParse) {
      validateParseRules(parseRules);
      merged = upsertFormatObject(merged, 'parse', {
        type: 'parse',
        rules: parseRules,
      });
    }
    if (wantsLinksWithText) {
      merged = upsertFormatObject(merged, 'links', {
        type: 'links',
        includeText: true,
      });
    }

    scrapeOptions.formats = merged;
  }

  if (options.onlyMainContent !== undefined) {
    scrapeOptions.onlyMainContent = options.onlyMainContent;
  }
  if (options.waitFor !== undefined) {
    scrapeOptions.waitFor = options.waitFor;
  }
  if (options.maxAge !== undefined) {
    scrapeOptions.maxAge = options.maxAge;
  }

  return scrapeOptions;
}

const MISSING_URLS_ERROR =
  'At least one URL is required. Pass URLs as arguments, use --urls-file, or pipe via --stdin.';

type BatchScrapePlan =
  | { kind: 'cancel'; jobId: string }
  | { kind: 'status'; jobId: string }
  | {
      kind: 'start';
      urls: string[];
      batchOptions: Record<string, unknown>;
      dryRunBody: Record<string, unknown>;
    };

function resolveBatchScrapePlan(
  options: BatchScrapeCommandOptions
): BatchScrapePlan {
  const { jobId, urls = [] } = options;

  if ((options.cancel || options.status) && !jobId) {
    throw new Error(
      `${options.cancel ? 'Cancel' : 'Status'} mode requires a job ID`
    );
  }

  if (options.cancel && jobId) {
    return { kind: 'cancel', jobId };
  }

  if (jobId) {
    return { kind: 'status', jobId };
  }

  if (urls.length === 0) {
    throw new Error(MISSING_URLS_ERROR);
  }

  const scrapeOptions = buildBatchScrapeOptions(options);
  const batchOptions: Record<string, unknown> = {
    options: scrapeOptions,
    integration: 'cli',
  };
  const dryRunBody: Record<string, unknown> = {
    urls,
    ...scrapeOptions,
    integration: 'cli',
  };

  if (options.webhook) {
    batchOptions.webhook = options.webhook;
    dryRunBody.webhook = options.webhook;
  }
  if (options.maxConcurrency !== undefined) {
    batchOptions.maxConcurrency = options.maxConcurrency;
    dryRunBody.maxConcurrency = options.maxConcurrency;
  }
  if (options.ignoreInvalidUrls) {
    batchOptions.ignoreInvalidURLs = true;
    dryRunBody.ignoreInvalidURLs = true;
  }

  return { kind: 'start', urls, batchOptions, dryRunBody };
}

/**
 * Execute batch scrape command
 */
export async function executeBatchScrape(
  options: BatchScrapeCommandOptions
): Promise<BatchScrapeResult> {
  try {
    const app = getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
    const { timeout } = options;
    const plan = resolveBatchScrapePlan(options);

    if (plan.kind === 'cancel') {
      const cancelled = await app.cancelBatchScrape(plan.jobId);
      if (!cancelled) {
        return {
          success: false,
          error: `Failed to cancel batch scrape job ${plan.jobId}`,
        };
      }
      return { success: true, data: { id: plan.jobId, status: 'cancelled' } };
    }

    if (plan.kind === 'status') {
      return {
        success: true,
        data: await app.getBatchScrapeStatus(plan.jobId),
      };
    }

    const { urls, batchOptions } = plan;

    if (!options.wait) {
      const response = await app.startBatchScrape(urls, batchOptions as any);
      return {
        success: true,
        data: {
          jobId: response.id,
          url: response.url,
          status: 'processing',
          ...(response.invalidURLs?.length
            ? { invalidURLs: response.invalidURLs }
            : {}),
        },
      };
    }

    const pollInterval = options.pollInterval ?? 2;

    if (!options.progress) {
      const job = await app.batchScrape(urls, {
        ...batchOptions,
        pollInterval,
        ...(timeout !== undefined ? { timeout } : {}),
      });
      return { success: true, data: job };
    }

    const response = await app.startBatchScrape(urls, batchOptions);
    process.stderr.write(`Batch scraping ${urls.length} URLs...\n`);
    process.stderr.write(`Job ID: ${response.id}\n`);

    const startTime = Date.now();
    const progress = createProgressLine();
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, pollInterval * 1000));

      const status = await app.getBatchScrapeStatus(response.id, {
        autoPaginate: false,
      });
      progress.update(
        `Progress: ${status.completed}/${status.total} pages (${status.status})`
      );

      if (TERMINAL_STATUSES.includes(status.status)) {
        progress.end();
        return {
          success: true,
          data: await app.getBatchScrapeStatus(response.id),
        };
      }

      if (timeout !== undefined && Date.now() - startTime > timeout * 1000) {
        progress.end();
        return {
          success: false,
          error: `Timeout after ${timeout} seconds. Batch scrape still in progress; check it with: firecrawl batch-scrape ${response.id}`,
        };
      }
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * Handle batch scrape command output
 */
export async function handleBatchScrapeCommand(
  options: BatchScrapeCommandOptions
): Promise<void> {
  if (options.dryRun) {
    const ctx = {
      apiKey: options.apiKey,
      apiUrl: options.apiUrl,
    };

    let plan: BatchScrapePlan;
    try {
      plan = resolveBatchScrapePlan(options);
    } catch (error) {
      console.error(
        'Error:',
        error instanceof Error ? error.message : 'Unknown error occurred'
      );
      process.exit(1);
      return;
    }

    if (plan.kind === 'cancel') {
      const preview = buildDryRunPreview(
        'DELETE',
        `/v2/batch/scrape/${encodeURIComponent(plan.jobId)}`,
        ctx
      );
      emitDryRunPreview(preview, options);
      return;
    }

    if (plan.kind === 'status') {
      const preview = buildDryRunPreview(
        'GET',
        `/v2/batch/scrape/${encodeURIComponent(plan.jobId)}`,
        ctx
      );
      emitDryRunPreview(preview, options);
      return;
    }

    const preview = buildDryRunPreview(
      'POST',
      '/v2/batch/scrape',
      ctx,
      plan.dryRunBody
    );
    emitDryRunPreview(preview, options);
    return;
  }

  const result = await executeBatchScrape(options);

  if (!result.success) {
    console.error('Error:', result.error);
    process.exit(1);
  }

  const started = result.data && 'jobId' in result.data;
  const payload = started ? { success: true, data: result.data } : result.data;
  const outputContent = options.pretty
    ? JSON.stringify(payload, null, 2)
    : JSON.stringify(payload);

  writeOutput(outputContent, options.output, !!options.output);

  if (started) {
    process.stderr.write(
      `Check status: firecrawl batch-scrape ${result.data.jobId}\n`
    );
  }

  const finalStatus = !started && result.data ? result.data.status : undefined;
  if (
    options.wait &&
    !options.jobId &&
    (finalStatus === 'failed' || finalStatus === 'cancelled')
  ) {
    console.error(`Error: Batch scrape ${finalStatus}.`);
    process.exitCode = 1;
  }
}
