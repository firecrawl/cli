/**
 * Activity command implementation (`firecrawl activity` / `firecrawl logs`)
 * Lists recent team API activity from GET /v2/team/activity
 */

import { InvalidArgumentError } from 'commander';
import { getConfig, validateConfig } from '../utils/config';
import { getClient } from '../utils/client';
import { integrationHeaders } from '../utils/integration';
import { apiFetch, LoginExpiredError } from '../utils/oauth';
import { writeOutput } from '../utils/output';
import { dim, reset } from '../utils/terminal';

export const ACTIVITY_ENDPOINTS = [
  'scrape',
  'crawl',
  'batch_scrape',
  'search',
  'map',
  'agent',
  'browser',
  'interact',
  'alexandria',
  'extract',
  'llmstxt',
  'deep_research',
] as const;

export type ActivityEndpoint = (typeof ACTIVITY_ENDPOINTS)[number];

const ACTIVITY_ENDPOINT_SET = new Set<string>(ACTIVITY_ENDPOINTS);
const DEFAULT_POLL_INTERVAL_SECONDS = 10;
const MIN_POLL_INTERVAL_SECONDS = 1;
const MAX_POLL_INTERVAL_SECONDS = 300;
const MAX_SEEN_IDS = 10_000;
const MAX_FOLLOW_POLL_PAGES = 50;

export interface ActivityItem {
  id: string;
  endpoint: string;
  api_version: string;
  created_at: string;
  target: string | null;
}

export interface ActivityResult {
  success: boolean;
  data?: ActivityItem[];
  cursor?: string | null;
  has_more?: boolean;
  error?: string;
  isAuthError?: boolean;
}

export interface ActivityOptions {
  /** Filter by endpoint type */
  endpoint?: string;
  /** Maximum number of items to return (1-100) */
  limit?: number;
  /** Pagination cursor returned by a previous response */
  cursor?: string;
  /** Poll continuously for new activity items */
  follow?: boolean;
  /** Poll interval in seconds for --follow (1-300, default: 10) */
  interval?: number;
  /** Output raw API response JSON */
  json?: boolean;
  /** Output one compact JSON object per activity item per line */
  jsonl?: boolean;
  /** Pretty print JSON output (with --json) */
  pretty?: boolean;
  /** Output file path */
  output?: string;
  /** API key for Firecrawl */
  apiKey?: string;
  /** API URL for Firecrawl */
  apiUrl?: string;
  /** Optional AbortSignal to stop --follow cleanly (primarily for tests) */
  signal?: AbortSignal;
  /** Optional custom sleep function for --follow (primarily for tests) */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Parse and normalize --endpoint argument
 */
export function parseActivityEndpoint(value: string): ActivityEndpoint {
  const normalized = value.trim().toLowerCase();
  if (!ACTIVITY_ENDPOINT_SET.has(normalized)) {
    throw new InvalidArgumentError(
      `Invalid endpoint "${value}". Valid endpoints: ${ACTIVITY_ENDPOINTS.join(', ')}`
    );
  }
  return normalized as ActivityEndpoint;
}

/**
 * Parse and validate --limit argument (integer 1-100)
 */
export function parseActivityLimit(value: string): number {
  const parsed = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > 100
  ) {
    throw new InvalidArgumentError('must be an integer between 1 and 100');
  }
  return parsed;
}

/**
 * Parse and validate --interval argument (integer 1-300 seconds)
 */
export function parseActivityInterval(value: string): number {
  const parsed = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isInteger(parsed) ||
    parsed < MIN_POLL_INTERVAL_SECONDS ||
    parsed > MAX_POLL_INTERVAL_SECONDS
  ) {
    throw new InvalidArgumentError(
      `must be an integer between ${MIN_POLL_INTERVAL_SECONDS} and ${MAX_POLL_INTERVAL_SECONDS} seconds`
    );
  }
  return parsed;
}

const NAIVE_UTC_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/**
 * Parse a timestamp string as UTC. ClickHouse DateTime64 values arrive without
 * a timezone suffix ("YYYY-MM-DD HH:MM:SS.mmm") and are UTC; parsing them
 * directly with `new Date(...)` would interpret them in local time.
 */
export function parseUtcTimestamp(raw: string): Date {
  const trimmed = raw.trim();
  if (!trimmed) return new Date(NaN);
  if (NAIVE_UTC_TIMESTAMP_RE.test(trimmed)) {
    return new Date(`${trimmed.replace(' ', 'T')}Z`);
  }
  return new Date(trimmed);
}

/**
 * Format a timestamp in UTC as `YYYY-MM-DD HH:MM:SS UTC`
 */
export function formatUtcTimestamp(iso: string): string {
  if (!iso) return '-';
  const date = parseUtcTimestamp(iso);
  if (Number.isNaN(date.getTime())) return iso;

  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  const seconds = String(date.getUTCSeconds()).padStart(2, '0');

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} UTC`;
}

/**
 * Order items chronologically (oldest first), falling back to reversed server
 * order when timestamps match or cannot be parsed.
 */
function orderChronologically(items: ActivityItem[]): ActivityItem[] {
  const reversed = [...items].reverse();
  return reversed.sort((a, b) => {
    const ta = parseUtcTimestamp(a.created_at).getTime();
    const tb = parseUtcTimestamp(b.created_at).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
    return ta - tb;
  });
}

/**
 * Bounded FIFO set of seen activity IDs to prevent unbounded memory growth
 * during long-running `--follow` sessions.
 */
class BoundedSeenSet {
  private readonly ids = new Set<string>();
  private readonly maxSize: number;

  constructor(maxSize: number = MAX_SEEN_IDS) {
    this.maxSize = maxSize;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    if (this.ids.has(id)) return;
    this.ids.add(id);
    while (this.ids.size > this.maxSize) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }
}

/**
 * Format activity items as an aligned UTC table.
 */
export function formatActivityTable(items: ActivityItem[]): string {
  if (items.length === 0) {
    return 'No activity in the last 24 hours.';
  }

  const rows = items.map((item) => ({
    timestamp: formatUtcTimestamp(item.created_at),
    endpoint: item.endpoint || '-',
    id: item.id || '-',
    target: item.target || '-',
  }));

  const tsWidth = Math.max(
    'TIMESTAMP'.length,
    ...rows.map((r) => r.timestamp.length)
  );
  const epWidth = Math.max(
    'ENDPOINT'.length,
    ...rows.map((r) => r.endpoint.length)
  );
  const idWidth = Math.max('ID'.length, ...rows.map((r) => r.id.length));

  const header = `${'TIMESTAMP'.padEnd(tsWidth)}  ${'ENDPOINT'.padEnd(epWidth)}  ${'ID'.padEnd(idWidth)}  TARGET`;
  const lines = rows.map(
    (r) =>
      `${r.timestamp.padEnd(tsWidth)}  ${r.endpoint.padEnd(epWidth)}  ${r.id.padEnd(idWidth)}  ${r.target}`
  );

  return [header, ...lines].join('\n');
}

const STREAM_TS_WIDTH = 23; // YYYY-MM-DD HH:MM:SS UTC
const STREAM_EP_WIDTH = 13; // deep_research
const STREAM_ID_WIDTH = 36; // UUID

function formatStreamHeader(): string {
  return `${'TIMESTAMP'.padEnd(STREAM_TS_WIDTH)}  ${'ENDPOINT'.padEnd(STREAM_EP_WIDTH)}  ${'ID'.padEnd(STREAM_ID_WIDTH)}  TARGET`;
}

function formatStreamRow(item: ActivityItem): string {
  const ts = formatUtcTimestamp(item.created_at);
  const ep = item.endpoint || '-';
  const id = item.id || '-';
  const target = item.target || '-';
  return `${ts.padEnd(STREAM_TS_WIDTH)}  ${ep.padEnd(STREAM_EP_WIDTH)}  ${id.padEnd(STREAM_ID_WIDTH)}  ${target}`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Execute one GET /v2/team/activity request.
 */
export async function executeActivity(
  options: ActivityOptions = {}
): Promise<ActivityResult> {
  try {
    let normalizedEndpoint: ActivityEndpoint | undefined;
    if (options.endpoint !== undefined) {
      normalizedEndpoint = parseActivityEndpoint(options.endpoint);
    }

    if (
      options.limit !== undefined &&
      (!Number.isInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > 100)
    ) {
      throw new Error('Limit must be an integer between 1 and 100');
    }

    const normalizedApiUrl =
      options.apiUrl?.trim().replace(/\/+$/, '') || undefined;
    if (options.apiKey || normalizedApiUrl) {
      getClient({ apiKey: options.apiKey, apiUrl: normalizedApiUrl });
    }

    const config = getConfig();
    const apiKey = options.apiKey || config.apiKey;
    validateConfig(apiKey);

    const apiUrl = (
      normalizedApiUrl ||
      config.apiUrl ||
      'https://api.firecrawl.dev'
    )
      .trim()
      .replace(/\/+$/, '');

    const params = new URLSearchParams();
    if (normalizedEndpoint) {
      params.set('endpoint', normalizedEndpoint);
    }
    if (options.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    if (options.cursor) {
      params.set('cursor', options.cursor);
    }

    const queryString = params.toString();
    const url = `${apiUrl}/v2/team/activity${queryString ? `?${queryString}` : ''}`;

    const response = await apiFetch(url, {
      method: 'GET',
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        'Content-Type': 'application/json',
        'X-Origin': 'cli',
        ...integrationHeaders(),
      },
      signal: options.signal,
    });

    if (!response.ok) {
      const errorData = (await response.json().catch(() => null)) as Record<
        string,
        any
      > | null;
      const message =
        errorData?.error || `HTTP ${response.status}: ${response.statusText}`;
      return {
        success: false,
        error: message,
        isAuthError: response.status === 401 || response.status === 403,
      };
    }

    const payload = (await response.json().catch(() => null)) as Record<
      string,
      any
    > | null;

    if (!payload || payload.success === false) {
      return {
        success: false,
        error: payload?.error || 'Invalid response from server',
      };
    }

    const data: ActivityItem[] = Array.isArray(payload.data)
      ? payload.data
      : [];
    const cursor = typeof payload.cursor === 'string' ? payload.cursor : null;
    const has_more = Boolean(payload.has_more);

    return {
      success: true,
      data,
      cursor,
      has_more,
    };
  } catch (error: any) {
    if (error instanceof LoginExpiredError) {
      return {
        success: false,
        error: error.message,
        isAuthError: true,
      };
    }
    const errorMessage =
      error?.message || error?.toString() || 'Unknown error occurred';
    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Handle activity command output and optional --follow polling loop.
 */
export async function handleActivityCommand(
  options: ActivityOptions = {}
): Promise<void> {
  if (options.json && options.jsonl) {
    console.error('Error: Cannot combine --json and --jsonl.');
    process.exit(1);
    return;
  }

  if (options.follow) {
    if (options.cursor) {
      console.error('Error: --follow cannot be combined with --cursor.');
      process.exit(1);
      return;
    }
    if (options.output) {
      console.error('Error: --follow cannot be combined with --output.');
      process.exit(1);
      return;
    }
    if (options.json) {
      console.error(
        'Error: --follow cannot be combined with --json. Use --jsonl to stream JSON output.'
      );
      process.exit(1);
      return;
    }
  }

  const intervalSeconds = options.interval ?? DEFAULT_POLL_INTERVAL_SECONDS;
  if (
    !Number.isInteger(intervalSeconds) ||
    intervalSeconds < MIN_POLL_INTERVAL_SECONDS ||
    intervalSeconds > MAX_POLL_INTERVAL_SECONDS
  ) {
    console.error(
      `Error: --interval must be an integer between ${MIN_POLL_INTERVAL_SECONDS} and ${MAX_POLL_INTERVAL_SECONDS} seconds.`
    );
    process.exit(1);
    return;
  }

  if (options.follow) {
    await runFollowLoop(options, intervalSeconds);
    return;
  }

  const result = await executeActivity(options);

  if (!result.success) {
    console.error('Error:', result.error);
    process.exit(1);
    return;
  }

  const items = result.data ?? [];

  if (options.json) {
    const payload = {
      success: true,
      data: items,
      cursor: result.cursor ?? null,
      has_more: Boolean(result.has_more),
    };
    const content = options.pretty
      ? JSON.stringify(payload, null, 2)
      : JSON.stringify(payload);
    writeOutput(content, options.output, false);
    return;
  }

  if (options.jsonl) {
    const content = items.map((item) => JSON.stringify(item)).join('\n');
    writeOutput(content, options.output, false);
  } else {
    const table = formatActivityTable(items);
    writeOutput(table, options.output, false);
  }

  if (result.has_more && result.cursor) {
    const hintParts = ['firecrawl activity'];
    if (options.endpoint) {
      hintParts.push(`--endpoint ${parseActivityEndpoint(options.endpoint)}`);
    }
    if (options.limit !== undefined) {
      hintParts.push(`--limit ${options.limit}`);
    }
    if (options.jsonl) {
      hintParts.push('--jsonl');
    }
    hintParts.push(`--cursor ${result.cursor}`);
    process.stderr.write(
      `${dim}More results available. Next page: ${hintParts.join(' ')}${reset}\n`
    );
  }
}

async function runFollowLoop(
  options: ActivityOptions,
  intervalSeconds: number
): Promise<void> {
  const controller = new AbortController();
  const sleepFn = options.sleep ?? defaultSleep;

  const onSignal = () => {
    controller.abort();
  };
  const onExternalAbort = () => {
    controller.abort();
  };

  if (options.signal?.aborted) {
    controller.abort();
  } else {
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const seen = new BoundedSeenSet(MAX_SEEN_IDS);
  let headerPrinted = false;

  const emitItems = (items: ActivityItem[]) => {
    if (items.length === 0) return;
    if (options.jsonl) {
      for (const item of items) {
        process.stdout.write(JSON.stringify(item) + '\n');
      }
      return;
    }
    if (!headerPrinted) {
      process.stdout.write(formatStreamHeader() + '\n');
      headerPrinted = true;
    }
    for (const item of items) {
      process.stdout.write(formatStreamRow(item) + '\n');
    }
  };

  try {
    if (controller.signal.aborted) return;

    const initial = await executeActivity({
      endpoint: options.endpoint,
      limit: options.limit,
      apiKey: options.apiKey,
      apiUrl: options.apiUrl,
      signal: controller.signal,
    });

    if (controller.signal.aborted) return;

    if (!initial.success) {
      console.error('Error:', initial.error);
      process.exit(1);
      return;
    }

    const initialOrdered = orderChronologically(initial.data ?? []);
    for (const item of initialOrdered) {
      seen.add(item.id);
    }
    emitItems(initialOrdered);

    while (!controller.signal.aborted) {
      await sleepFn(intervalSeconds * 1000, controller.signal);
      if (controller.signal.aborted) break;

      const fresh: ActivityItem[] = [];
      const batchIds = new Set<string>();
      const usedCursors = new Set<string>();
      let cursor: string | undefined;
      let pollFailed = false;

      for (let page = 0; page < MAX_FOLLOW_POLL_PAGES; page++) {
        const poll = await executeActivity({
          endpoint: options.endpoint,
          limit: 100,
          cursor,
          apiKey: options.apiKey,
          apiUrl: options.apiUrl,
          signal: controller.signal,
        });

        if (controller.signal.aborted) break;

        if (!poll.success) {
          if (poll.isAuthError) {
            console.error('Error:', poll.error);
            process.exit(1);
            return;
          }
          console.error('Warning:', poll.error);
          pollFailed = true;
          break;
        }

        const pageItems = poll.data ?? [];
        let hitSeen = false;
        for (const item of pageItems) {
          if (seen.has(item.id)) {
            hitSeen = true;
            continue;
          }
          if (!batchIds.has(item.id)) {
            batchIds.add(item.id);
            fresh.push(item);
          }
        }

        if (
          hitSeen ||
          !poll.has_more ||
          !poll.cursor ||
          usedCursors.has(poll.cursor)
        ) {
          break;
        }

        usedCursors.add(poll.cursor);
        cursor = poll.cursor;
      }

      if (controller.signal.aborted) break;
      if (pollFailed) continue;

      if (fresh.length > 0) {
        const ordered = orderChronologically(fresh);
        for (const item of ordered) {
          seen.add(item.id);
        }
        emitItems(ordered);
      }
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
