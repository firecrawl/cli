/**
 * Global configuration system
 */

import { loadCredentials } from './credentials';

export interface GlobalConfig {
  apiKey?: string;
  apiUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  backoffFactor?: number;
  /** True when apiKey is an access token of the stored device login. */
  oauthLogin?: boolean;
}

/**
 * Global configuration instance
 */
let globalConfig: GlobalConfig = {};

/** Access tokens this process has used for the stored device login. */
const oauthTokens = new Set<string>();

/**
 * Initialize global configuration
 * Loads from: provided config > environment variables > OS credential storage
 * @param config Configuration options
 */
export function initializeConfig(config: Partial<GlobalConfig> = {}): void {
  // Priority: provided config > env vars > stored credentials
  const storedCredentials = loadCredentials();

  const apiKey =
    config.apiKey || process.env.FIRECRAWL_API_KEY || storedCredentials?.apiKey;
  const oauthToken = apiKey ? undefined : storedCredentials?.oauth?.accessToken;
  if (oauthToken) oauthTokens.add(oauthToken);

  globalConfig = {
    apiKey: apiKey || oauthToken,
    oauthLogin: oauthToken ? true : undefined,
    apiUrl:
      config.apiUrl ||
      process.env.FIRECRAWL_API_URL ||
      storedCredentials?.apiUrl,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    backoffFactor: config.backoffFactor,
  };
}

/**
 * Get the current global configuration
 */
export function getConfig(): GlobalConfig {
  return { ...globalConfig };
}

/**
 * Update global configuration (merges with existing)
 */
export function updateConfig(config: Partial<GlobalConfig>): void {
  globalConfig = {
    ...globalConfig,
    ...config,
  };
  if ('apiKey' in config && config.oauthLogin === undefined) {
    globalConfig.oauthLogin = undefined;
  }
  if (globalConfig.oauthLogin && globalConfig.apiKey) {
    oauthTokens.add(globalConfig.apiKey);
  }
}

/**
 * Get API key from global config or provided value
 * Priority: provided key > global config > env var > stored credentials
 */
export function getApiKey(providedKey?: string): string | undefined {
  if (providedKey) return providedKey;
  if (globalConfig.apiKey) return globalConfig.apiKey;
  if (process.env.FIRECRAWL_API_KEY) return process.env.FIRECRAWL_API_KEY;

  // Fallback to stored credentials if not already loaded
  const storedCredentials = loadCredentials();
  return storedCredentials?.apiKey || storedCredentials?.oauth?.accessToken;
}

/**
 * True when the credential in use (or providedKey, when given) is an access
 * token of the stored device login, so requests must go through token refresh.
 */
export function isUsingOAuthLogin(providedKey?: string): boolean {
  if (!globalConfig.apiKey) {
    if (process.env.FIRECRAWL_API_KEY) return false;
    const stored = loadCredentials();
    const token = stored?.apiKey ? undefined : stored?.oauth?.accessToken;
    return !!token && (providedKey === undefined || providedKey === token);
  }
  if (!globalConfig.oauthLogin) return false;
  return providedKey === undefined || oauthTokens.has(providedKey);
}

/**
 * Stable identity of the credential in use: the API key, or the device login,
 * whose access tokens rotate.
 */
export function getCredentialIdentity(
  providedKey?: string
): string | undefined {
  if (isUsingOAuthLogin(providedKey)) {
    const oauth = loadCredentials()?.oauth;
    return `device-login:${oauth?.loginId ?? oauth?.webUrl ?? ''}`;
  }
  return getApiKey(providedKey);
}

/**
 * The API key to hand to other tools (MCP configs, .env files, launched
 * agents). Short-lived OAuth access tokens are never handed out.
 */
export function getPortableApiKey(): string | undefined {
  return isUsingOAuthLogin() ? undefined : getApiKey();
}

const DEFAULT_API_URL = 'https://api.firecrawl.dev';

/**
 * What to do when a command needs an account and none is configured. Browser
 * login leads because it asks nothing on stdin, so an agent or script can run
 * it; the person only has to open the printed URL.
 */
export const LOGIN_GUIDANCE =
  'Run "firecrawl login --browser" to sign in: it needs no terminal input, prints a sign-in URL for the user to open, and waits up to 5 minutes for approval. Or set FIRECRAWL_API_KEY, or pass --api-key.';

/**
 * Check if using a custom (non-cloud) API URL
 */
export function isCustomApiUrl(apiUrl?: string): boolean {
  const url = (apiUrl || globalConfig.apiUrl)?.trim().replace(/\/+$/, '');
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.origin !== DEFAULT_API_URL ||
      parsed.pathname !== '/' ||
      !!parsed.search ||
      !!parsed.hash ||
      !!parsed.username ||
      !!parsed.password
    );
  } catch {
    return true;
  }
}

/**
 * Validate that required configuration is present
 * API key is only required for the cloud API, not for local/custom APIs
 */
export function validateConfig(apiKey?: string): void {
  // Skip API key validation for custom API URLs (e.g., local development)
  if (isCustomApiUrl()) {
    return;
  }

  const key = getApiKey(apiKey);
  if (!key) {
    throw new Error(`Not authenticated. ${LOGIN_GUIDANCE}`);
  }
}

/**
 * Reset global configuration (useful for testing)
 */
export function resetConfig(): void {
  globalConfig = {};
  oauthTokens.clear();
}
