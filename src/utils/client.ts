/**
 * Firecrawl client utility
 * Provides a singleton client instance initialized with global configuration
 */

import { Firecrawl } from 'firecrawl';
import type { FirecrawlClientOptions } from 'firecrawl';
import {
  getConfig,
  getApiKey,
  isCustomApiUrl,
  isUsingOAuthLogin,
  validateConfig,
  updateConfig,
  type GlobalConfig,
} from './config';
import { getCliOrigin } from './agent-origin';
import { integrationHeaders, withIntegrationHeader } from './integration';
import { withOAuthRefresh } from './oauth';

// SDK versions without an origin option ignore it, so the request origin
// reaches the API only once the SDK supports it.
type ClientOptionsWithOrigin = FirecrawlClientOptions & { origin?: string };

let clientInstance: Firecrawl | null = null;

const DEFAULT_API_URL = 'https://api.firecrawl.dev';

/**
 * Validate explicit --keyless / --anonymous override against conflicting flags.
 */
export function validateKeylessOverride(options: {
  keyless?: boolean;
  apiKey?: string;
  apiUrl?: string;
}): void {
  if (!options.keyless) return;
  if (options.apiKey) {
    throw new Error('--keyless cannot be combined with --api-key');
  }
  const normalizedUrl = options.apiUrl?.trim().replace(/\/+$/, '');
  if (normalizedUrl && normalizedUrl !== DEFAULT_API_URL) {
    throw new Error(
      `--keyless cannot be combined with a custom --api-url (keyless mode only applies to ${DEFAULT_API_URL})`
    );
  }
}

/**
 * Keyless free tier: scrape and search work without an API key against the
 * Firecrawl cloud (rate-limited per IP). The cloud only grants this when NO
 * Authorization header is sent, so these requests bypass the SDK — which always
 * attaches a Bearer header — and post directly.
 *
 * When `forceKeyless` is false/omitted, keyless mode only applies when no API
 * key is available and the target is the cloud default URL; a custom/self-hosted
 * URL keeps its existing optional-auth path. Passing `forceKeyless: true`
 * bypasses both the credential check and custom-URL check, so callers must
 * validate against custom URLs (e.g. via `validateKeylessOverride`) and route
 * requests to the cloud URL themselves.
 */
export function isKeylessMode(
  apiKey?: string,
  apiUrl?: string,
  forceKeyless?: boolean
): boolean {
  if (forceKeyless) return true;
  return !getApiKey(apiKey) && !isCustomApiUrl(apiUrl);
}

/**
 * Headers for keyless requests. The API reads X-Origin to attribute keyless
 * use, and a keyless prompt's signup link, to the CLI; requests without a body
 * (GET research and developer lookups, interact stop) carry only this and
 * X-Integration.
 * Keyless error messages are printed as the API sends them: their
 * firecrawl.dev/k/<id> link already resolves to CLI attribution.
 */
export const KEYLESS_CLI_HEADERS: Readonly<Record<string, string>> = {
  'X-Origin': 'cli',
};

export async function keylessRequest(
  path: string,
  body: Record<string, unknown>,
  options?: { forceCloudUrl?: boolean }
): Promise<any> {
  const apiUrl = (
    options?.forceCloudUrl
      ? DEFAULT_API_URL
      : getConfig().apiUrl || DEFAULT_API_URL
  ).replace(/\/$/, '');
  const response = await fetch(`${apiUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...KEYLESS_CLI_HEADERS,
      ...integrationHeaders(),
    },
    body: JSON.stringify({ origin: getCliOrigin(), ...body }),
  });
  const json: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      json?.error || `Firecrawl request failed (HTTP ${response.status})`
    );
  }
  return json;
}

export async function keylessGet(path: string): Promise<any> {
  const apiUrl = (getConfig().apiUrl || DEFAULT_API_URL).replace(/\/$/, '');
  const response = await fetch(`${apiUrl}${path}`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...KEYLESS_CLI_HEADERS,
      ...integrationHeaders(),
    },
  });
  const json: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      json?.error || `Firecrawl request failed (HTTP ${response.status})`
    );
  }
  return json;
}

export async function keyedGet(app: Firecrawl, path: string): Promise<any> {
  try {
    const response = await (app as any).http.get(path);
    return response?.data ?? {};
  } catch (error: any) {
    const message = error?.response?.data?.error;
    throw typeof message === 'string' ? new Error(message) : error;
  }
}

function withAuth(client: Firecrawl, apiKey: string | undefined): Firecrawl {
  return apiKey && isUsingOAuthLogin(apiKey)
    ? withOAuthRefresh(client)
    : client;
}

/**
 * Get or create the Firecrawl client instance
 * Uses global configuration if available, otherwise creates with provided options
 */
export function getClient(
  options?: Partial<FirecrawlClientOptions>
): Firecrawl {
  // Helper to convert null to undefined and ensure we have a string or undefined
  const normalizeApiKey = (
    value: string | null | undefined
  ): string | undefined =>
    value === null || value === undefined ? undefined : value;

  // If options provided, update global config and create a new instance
  if (options) {
    // Update global config with provided options (for future calls)
    // Only include properties that are explicitly provided (not undefined)
    const configUpdate: Partial<GlobalConfig> = {};
    if (options.apiKey !== undefined) {
      configUpdate.apiKey = normalizeApiKey(options.apiKey);
    }
    if (options.apiUrl !== undefined) {
      configUpdate.apiUrl = normalizeApiKey(options.apiUrl);
    }
    if (options.timeoutMs !== undefined) {
      configUpdate.timeoutMs = options.timeoutMs;
    }
    if (options.maxRetries !== undefined) {
      configUpdate.maxRetries = options.maxRetries;
    }
    if (options.backoffFactor !== undefined) {
      configUpdate.backoffFactor = options.backoffFactor;
    }

    if (Object.keys(configUpdate).length > 0) {
      updateConfig(configUpdate);
    }

    const config = getConfig();
    const apiKey = normalizeApiKey(options.apiKey) ?? config.apiKey;
    const apiUrl = normalizeApiKey(options.apiUrl) ?? config.apiUrl;

    // Normalize apiKey for validation (convert null to undefined)
    const normalizedApiKey = apiKey === null ? undefined : apiKey;
    validateConfig(normalizedApiKey);

    const clientOptions: ClientOptionsWithOrigin = {
      apiKey: normalizedApiKey || undefined,
      apiUrl: apiUrl === null ? undefined : apiUrl,
      timeoutMs: options.timeoutMs ?? config.timeoutMs,
      maxRetries: options.maxRetries ?? config.maxRetries,
      backoffFactor: options.backoffFactor ?? config.backoffFactor,
      origin: getCliOrigin(),
    };

    return withAuth(
      withIntegrationHeader(new Firecrawl(clientOptions)),
      normalizedApiKey
    );
  }

  // Return singleton instance or create one
  if (!clientInstance) {
    const config = getConfig();
    validateConfig(config.apiKey);

    const clientOptions: ClientOptionsWithOrigin = {
      apiKey: config.apiKey || undefined,
      apiUrl: config.apiUrl || undefined,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      backoffFactor: config.backoffFactor,
      origin: getCliOrigin(),
    };

    clientInstance = withAuth(
      withIntegrationHeader(new Firecrawl(clientOptions)),
      config.apiKey
    );
  }

  return clientInstance;
}

/**
 * Initialize the client with configuration
 * This should be called early in the application lifecycle
 */
export function initializeClient(config?: Partial<GlobalConfig>): Firecrawl {
  if (config) {
    const { initializeConfig } = require('./config');
    initializeConfig(config);
  }

  // Reset instance to force recreation with new config
  clientInstance = null;
  return getClient();
}

/**
 * Reset the client instance (useful for testing)
 */
export function resetClient(): void {
  clientInstance = null;
}
