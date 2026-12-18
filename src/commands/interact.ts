/**
 * Interact command implementation
 * Execute AI prompts or code against a scraped page in a live browser session
 */

import {
  getClient,
  isKeylessMode,
  KEYLESS_CLI_HEADERS,
  validateKeylessOverride,
} from '../utils/client';
import { getCliOrigin } from '../utils/agent-origin';
import { getConfig, validateConfig } from '../utils/config';
import {
  getScrapeId,
  loadInteractSession,
  clearInteractSession,
} from '../utils/interact-session';
import { writeOutput } from '../utils/output';
import { integrationHeaders } from '../utils/integration';
import { apiFetch, LoginExpiredError } from '../utils/oauth';
import { formatUtcTimestamp } from './activity';

export interface InteractExecuteOptions {
  scrapeId?: string;
  prompt?: string;
  code?: string;
  language?: 'python' | 'node' | 'bash';
  timeout?: number;
  apiKey?: string;
  apiUrl?: string;
  keyless?: boolean;
  output?: string;
  json?: boolean;
}

export interface InteractStopOptions {
  scrapeId?: string;
  apiKey?: string;
  apiUrl?: string;
  keyless?: boolean;
  output?: string;
  json?: boolean;
}

function resolveApiConfig(options: {
  apiKey?: string;
  apiUrl?: string;
  keyless?: boolean;
}) {
  validateKeylessOverride(options);
  const keyless = isKeylessMode(
    options.apiKey,
    options.apiUrl,
    options.keyless
  );
  if (!keyless && (options.apiKey || options.apiUrl)) {
    getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
  }
  const config = getConfig();
  const apiKey = keyless ? undefined : options.apiKey || config.apiKey;
  // Keyless free tier: interact works without an API key against the cloud
  // (rate-limited per IP). The API only grants this when NO Authorization
  // header is sent, so skip validation and omit the header below.
  if (!keyless) {
    validateConfig(apiKey);
  }
  const apiUrl = keyless
    ? 'https://api.firecrawl.dev'
    : options.apiUrl || config.apiUrl || 'https://api.firecrawl.dev';
  return { apiKey, apiUrl: apiUrl.replace(/\/$/, ''), keyless };
}

/**
 * Build request headers, attaching the Bearer token only when not keyless.
 */
function buildHeaders(apiKey: string | undefined, keyless: boolean) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (!keyless && apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (keyless) Object.assign(headers, KEYLESS_CLI_HEADERS);
  return { ...headers, ...integrationHeaders() };
}

/**
 * Execute a prompt or code in an interactive browser session bound to a scrape
 */
export async function handleInteractExecute(
  options: InteractExecuteOptions
): Promise<void> {
  try {
    const scrapeId = getScrapeId(options.scrapeId);
    const { apiKey, apiUrl, keyless } = resolveApiConfig(options);

    const stored = loadInteractSession();
    const storedUrl =
      stored?.url && stored.scrapeId === scrapeId ? stored.url : undefined;
    process.stderr.write(
      `Using scrape ${scrapeId}` + (storedUrl ? ` (${storedUrl})` : '') + '\n'
    );

    const body: Record<string, unknown> = {
      origin: getCliOrigin(),
      integration: 'cli',
    };

    if (options.code) {
      body.code = options.code;
      body.language = options.language || 'node';
    } else if (options.prompt) {
      body.prompt = options.prompt;
    }

    if (options.timeout !== undefined) body.timeout = options.timeout;

    const url = `${apiUrl}/v2/scrape/${scrapeId}/interact`;
    const response = await apiFetch(url, {
      method: 'POST',
      headers: buildHeaders(apiKey, keyless),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(
        (errorData as any).error ||
          `HTTP ${response.status}: ${response.statusText}`
      );
    }

    const data = (await response.json()) as Record<string, any>;

    if (!data.success) {
      console.error('Error:', data.error || 'Unknown error');
      process.exit(1);
    }

    if (options.json) {
      const output = JSON.stringify(data, null, 2);
      writeOutput(output, options.output, !!options.output);
      return;
    }

    if (data.liveViewUrl) {
      process.stderr.write(`Live View: ${data.liveViewUrl}\n`);
    }
    if (data.interactiveLiveViewUrl) {
      process.stderr.write(
        `Interactive Live View: ${data.interactiveLiveViewUrl}\n`
      );
    }

    if (options.prompt && data.output) {
      writeOutput(data.output, options.output, !!options.output);
    } else {
      const result = data.stdout || data.result || '';
      if (result) {
        writeOutput(result.trimEnd(), options.output, !!options.output);
      }
    }

    if (data.stderr) {
      process.stderr.write(data.stderr);
    }
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
  }
}

/**
 * Stop an interactive browser session bound to a scrape
 */
export async function handleInteractStop(
  options: InteractStopOptions
): Promise<void> {
  try {
    const scrapeId = getScrapeId(options.scrapeId);
    const { apiKey, apiUrl, keyless } = resolveApiConfig(options);

    const url = `${apiUrl}/v2/scrape/${scrapeId}/interact`;
    const response = await apiFetch(url, {
      method: 'DELETE',
      headers: buildHeaders(apiKey, keyless),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(
        (errorData as any).error ||
          `HTTP ${response.status}: ${response.statusText}`
      );
    }

    const data = (await response.json()) as Record<string, any>;

    if (!data.success) {
      console.error('Error:', data.error || 'Unknown error');
      process.exit(1);
    }

    // Clear the stored session
    const stored = loadInteractSession();
    if (stored && stored.scrapeId === scrapeId) {
      clearInteractSession();
    }

    if (options.json) {
      const output = JSON.stringify(data, null, 2);
      writeOutput(output, options.output, !!options.output);
    } else {
      const lines: string[] = [`Session stopped (${scrapeId})`];
      if (data.sessionDurationMs !== undefined) {
        const seconds = (data.sessionDurationMs / 1000).toFixed(1);
        lines.push(`Duration: ${seconds}s`);
      }
      if (data.creditsBilled !== undefined) {
        lines.push(`Credits billed: ${data.creditsBilled}`);
      }
      writeOutput(lines.join('\n'), options.output, !!options.output);
    }
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
  }
}

export interface InteractProfile {
  name: string;
  createdAt: string;
  savedAt: string;
  sizeBytes?: number;
}

export interface InteractProfilesListOptions {
  apiKey?: string;
  apiUrl?: string;
  output?: string;
  json?: boolean;
  jsonl?: boolean;
  pretty?: boolean;
}

export interface InteractProfilesDeleteOptions {
  apiKey?: string;
  apiUrl?: string;
  output?: string;
  json?: boolean;
  pretty?: boolean;
}

const MAX_PROFILE_NAME_BYTES = 128;

/**
 * Resolve API configuration for authenticated-only interact endpoints
 * (profile management is not available on the keyless free tier).
 */
function resolveAuthenticatedApiConfig(options: {
  apiKey?: string;
  apiUrl?: string;
}) {
  const normalizedApiUrl =
    options.apiUrl?.trim().replace(/\/+$/, '') || undefined;
  if (options.apiKey || normalizedApiUrl) {
    getClient({ apiKey: options.apiKey, apiUrl: normalizedApiUrl });
  }
  const config = getConfig();
  const apiKey = options.apiKey || config.apiKey;
  const apiUrl = (
    normalizedApiUrl ||
    config.apiUrl ||
    'https://api.firecrawl.dev'
  )
    .trim()
    .replace(/\/+$/, '');
  validateConfig(apiKey);
  return { apiKey, apiUrl };
}

function buildAuthenticatedHeaders(apiKey?: string): Record<string, string> {
  return {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    'Content-Type': 'application/json',
    'X-Origin': 'cli',
    ...integrationHeaders(),
  };
}

/**
 * Validate a browser profile name locally (non-empty, 1..128 UTF-8 bytes,
 * and not "." or ".." which URL normalization collapses out of the path).
 */
export function validateProfileName(name: string): void {
  if (!name || name.trim().length === 0) {
    throw new Error('Profile name cannot be empty.');
  }
  if (name === '.' || name === '..') {
    throw new Error('Profile name cannot be "." or "..".');
  }
  const byteLength = Buffer.byteLength(name, 'utf8');
  if (byteLength > MAX_PROFILE_NAME_BYTES) {
    throw new Error(
      `Profile name must be at most ${MAX_PROFILE_NAME_BYTES} UTF-8 bytes (got ${byteLength}).`
    );
  }
}

/**
 * Format profile size in bytes as a human-readable string.
 */
export function formatProfileSize(sizeBytes?: number): string {
  if (
    sizeBytes === undefined ||
    sizeBytes === null ||
    typeof sizeBytes !== 'number' ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes < 0
  ) {
    return '-';
  }
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }
  const kb = sizeBytes / 1024;
  if (Number(kb.toFixed(1)) < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  if (Number(mb.toFixed(1)) < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

/**
 * Format browser profiles as an aligned UTC table.
 */
export function formatProfilesTable(profiles: InteractProfile[]): string {
  if (profiles.length === 0) {
    return 'No saved browser profiles.';
  }

  const rows = profiles.map((p) => ({
    name: p.name || '-',
    created: formatUtcTimestamp(p.createdAt),
    saved: formatUtcTimestamp(p.savedAt),
    size: formatProfileSize(p.sizeBytes),
  }));

  const nameWidth = Math.max('NAME'.length, ...rows.map((r) => r.name.length));
  const createdWidth = Math.max(
    'CREATED'.length,
    ...rows.map((r) => r.created.length)
  );
  const savedWidth = Math.max(
    'LAST SAVED'.length,
    ...rows.map((r) => r.saved.length)
  );

  const header = `${'NAME'.padEnd(nameWidth)}  ${'CREATED'.padEnd(createdWidth)}  ${'LAST SAVED'.padEnd(savedWidth)}  SIZE`;
  const lines = rows.map(
    (r) =>
      `${r.name.padEnd(nameWidth)}  ${r.created.padEnd(createdWidth)}  ${r.saved.padEnd(savedWidth)}  ${r.size}`
  );

  return [header, ...lines].join('\n');
}

/**
 * List saved browser profiles via GET /v2/interact/profiles
 */
export async function handleInteractProfilesList(
  options: InteractProfilesListOptions = {}
): Promise<void> {
  if (options.json && options.jsonl) {
    console.error('Error: Cannot combine --json and --jsonl.');
    process.exit(1);
    return;
  }

  try {
    const { apiKey, apiUrl } = resolveAuthenticatedApiConfig(options);
    const url = `${apiUrl}/v2/interact/profiles`;

    const response = await apiFetch(url, {
      method: 'GET',
      headers: buildAuthenticatedHeaders(apiKey),
    });

    if (!response.ok) {
      const errorData = (await response.json().catch(() => null)) as Record<
        string,
        any
      > | null;
      throw new Error(
        errorData?.error || `HTTP ${response.status}: ${response.statusText}`
      );
    }

    const data = (await response.json().catch(() => null)) as Record<
      string,
      any
    > | null;

    if (!data || data.success === false) {
      console.error('Error:', data?.error || 'Unknown error');
      process.exit(1);
      return;
    }

    if (!Array.isArray(data.profiles)) {
      throw new Error('Unexpected response: profiles is not an array.');
    }
    const profiles: InteractProfile[] = data.profiles;

    if (options.json) {
      const payload = { success: true, profiles };
      const output = options.pretty
        ? JSON.stringify(payload, null, 2)
        : JSON.stringify(payload);
      writeOutput(output, options.output, !!options.output);
      return;
    }

    if (options.jsonl) {
      const output = profiles.map((p) => JSON.stringify(p)).join('\n');
      writeOutput(output, options.output, !!options.output);
      return;
    }

    writeOutput(
      formatProfilesTable(profiles),
      options.output,
      !!options.output
    );
  } catch (error) {
    const message =
      error instanceof LoginExpiredError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'Unknown error occurred';
    console.error('Error:', message);
    process.exit(1);
  }
}

/**
 * Delete a saved browser profile via DELETE /v2/interact/profiles/:name
 */
export async function handleInteractProfilesDelete(
  name: string,
  options: InteractProfilesDeleteOptions = {}
): Promise<void> {
  try {
    validateProfileName(name);
    const { apiKey, apiUrl } = resolveAuthenticatedApiConfig(options);
    const url = `${apiUrl}/v2/interact/profiles/${encodeURIComponent(name)}`;

    const response = await apiFetch(url, {
      method: 'DELETE',
      headers: buildAuthenticatedHeaders(apiKey),
    });

    if (!response.ok) {
      const errorData = (await response.json().catch(() => null)) as Record<
        string,
        any
      > | null;
      throw new Error(
        errorData?.error || `HTTP ${response.status}: ${response.statusText}`
      );
    }

    const data = (await response.json().catch(() => null)) as Record<
      string,
      any
    > | null;

    if (!data || data.success === false) {
      console.error('Error:', data?.error || 'Unknown error');
      process.exit(1);
      return;
    }

    if (options.json) {
      const payload = { success: true, name };
      const output = options.pretty
        ? JSON.stringify(payload, null, 2)
        : JSON.stringify(payload);
      writeOutput(output, options.output, !!options.output);
      return;
    }

    writeOutput(`Profile deleted: ${name}`, options.output, !!options.output);
  } catch (error) {
    const message =
      error instanceof LoginExpiredError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'Unknown error occurred';
    console.error('Error:', message);
    process.exit(1);
  }
}
