/**
 * OAuth token lifecycle for a device login: refresh, revoke, and API requests
 * that carry a fresh access token.
 */

import type { Firecrawl } from 'firecrawl';
import {
  loadCredentials,
  saveCredentials,
  withCredentialsLock,
  writeCredentials,
  type StoredOAuthLogin,
} from './credentials';
import { getConfig, isUsingOAuthLogin, updateConfig } from './config';

export const OAUTH_CLIENT_ID = 'firecrawl-cli';
export const OAUTH_SCOPE = 'firecrawl:global offline_access';
export const REFRESH_SKEW_MS = 60_000;
export const TOKEN_REQUEST_TIMEOUT_MS = 10_000;
export const REVOKE_TIMEOUT_MS = 5_000;
// A refresh holds the lock for at most one token request.
const REFRESH_LOCK = {
  staleMs: TOKEN_REQUEST_TIMEOUT_MS + 10_000,
  waitMs: TOKEN_REQUEST_TIMEOUT_MS + 20_000,
};
const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;

export const DEVICE_LOGIN_KEYLESS_NOTICE =
  'Device logins have no API key to share, so Firecrawl MCP is set up keyless. Set FIRECRAWL_API_KEY to use your account.';

export const LOGIN_EXPIRED_MESSAGE =
  'Your Firecrawl login has expired or was revoked. Run "firecrawl login" to sign in again.';

/** The stored login can no longer be refreshed and has been cleared. */
export class LoginExpiredError extends Error {
  constructor() {
    super(LOGIN_EXPIRED_MESSAGE);
    this.name = 'LoginExpiredError';
  }
}

export interface ParsedTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export function tokenEndpoint(webUrl: string): string {
  return `${webUrl}/api/oauth/token`;
}

function readString(
  body: Record<string, unknown> | null,
  key: string
): string | undefined {
  const value = body?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Read an RFC 6749 token response. Returns null without an access token.
 */
export function parseTokenResponse(
  body: Record<string, unknown> | null,
  nowMs: number
): ParsedTokenResponse | null {
  const accessToken = readString(body, 'access_token');
  if (!accessToken) return null;
  const expiresIn = body?.expires_in;
  const ttlSeconds =
    typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
      ? expiresIn
      : DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  return {
    accessToken,
    refreshToken: readString(body, 'refresh_token'),
    expiresAt: nowMs + ttlSeconds * 1000,
  };
}

async function postForm(
  url: string,
  params: Record<string, string>,
  timeoutMs: number
): Promise<{ response: Response; body: Record<string, unknown> | null }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text().catch(() => '');
  let body: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object') {
      body = value as Record<string, unknown>;
    }
  } catch {
    body = null;
  }
  return { response, body };
}

/**
 * The device login in the credential store, or null when there is none.
 */
export function getStoredLogin(): StoredOAuthLogin | null {
  const oauth = loadCredentials()?.oauth;
  if (
    !oauth ||
    typeof oauth.accessToken !== 'string' ||
    typeof oauth.refreshToken !== 'string' ||
    typeof oauth.webUrl !== 'string' ||
    typeof oauth.expiresAt !== 'number'
  ) {
    return null;
  }
  return oauth;
}

/**
 * Refresh the stored login. Runs under the credentials lock, so the login is
 * read again first: another process may have refreshed it meanwhile.
 */
async function refreshLogin(
  started: StoredOAuthLogin,
  rejectedToken: string | undefined,
  now: () => number
): Promise<string> {
  const login = getStoredLogin();
  if (!login) throw new LoginExpiredError();
  if (
    login.accessToken !== rejectedToken &&
    (login.refreshToken !== started.refreshToken ||
      login.expiresAt - now() > REFRESH_SKEW_MS)
  ) {
    return login.accessToken;
  }

  let response: Response;
  let body: Record<string, unknown> | null;
  try {
    ({ response, body } = await postForm(
      tokenEndpoint(login.webUrl),
      {
        grant_type: 'refresh_token',
        refresh_token: login.refreshToken,
        client_id: OAUTH_CLIENT_ID,
      },
      TOKEN_REQUEST_TIMEOUT_MS
    ));
  } catch (error) {
    throw new Error(
      `Could not refresh your Firecrawl login: ${error instanceof Error ? error.message : String(error)}. Check your network connection and try again.`
    );
  }

  const parsed = response.ok ? parseTokenResponse(body, now()) : null;
  if (parsed) {
    const stored = loadCredentials();
    if (stored?.oauth?.refreshToken !== login.refreshToken) {
      await revokeLogin({
        ...login,
        refreshToken: parsed.refreshToken ?? login.refreshToken,
      });
      if (stored?.oauth?.accessToken) return stored.oauth.accessToken;
      if (getConfig().oauthLogin) {
        updateConfig({ apiKey: undefined });
      }
      throw new LoginExpiredError();
    }
    const next: StoredOAuthLogin = {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken ?? login.refreshToken,
      expiresAt: parsed.expiresAt,
      webUrl: login.webUrl,
      loginId: login.loginId,
    };
    saveCredentials({ oauth: next });
    if (getConfig().oauthLogin) {
      updateConfig({ apiKey: next.accessToken, oauthLogin: true });
    }
    return next.accessToken;
  }

  const code = readString(body, 'error');
  if (code === 'invalid_grant') {
    const stored = loadCredentials();
    if (stored?.oauth?.refreshToken === login.refreshToken) {
      writeCredentials({ ...stored, oauth: undefined });
    } else if (stored?.oauth?.accessToken) {
      // A new login, which does not take the lock, replaced it meanwhile.
      return stored.oauth.accessToken;
    }
    if (getConfig().oauthLogin) {
      updateConfig({ apiKey: undefined });
    }
    throw new LoginExpiredError();
  }

  throw new Error(
    `Could not refresh your Firecrawl login (HTTP ${response.status}${code ? `: ${code}` : ''}). Try again, or run "firecrawl login".`
  );
}

let inflightRefresh: Promise<string> | null = null;

/**
 * Current access token of the stored login, refreshed first when it expires
 * within a minute or is the token the API just rejected. Concurrent callers
 * share one refresh, and other CLI processes wait for it through a lock.
 */
export async function getFreshAccessToken(
  options: { rejectedToken?: string; now?: () => number } = {}
): Promise<string> {
  if (inflightRefresh) return inflightRefresh;
  const now = options.now ?? Date.now;
  const login = getStoredLogin();
  if (!login) throw new LoginExpiredError();

  if (
    login.accessToken !== options.rejectedToken &&
    login.expiresAt - now() > REFRESH_SKEW_MS
  ) {
    return login.accessToken;
  }

  inflightRefresh = withCredentialsLock(
    () => refreshLogin(login, options.rejectedToken, now),
    REFRESH_LOCK
  ).finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

/**
 * Revoke the login's refresh token, and with it its access tokens. Best
 * effort: resolves false on any failure.
 */
export async function revokeLogin(
  login: StoredOAuthLogin,
  timeoutMs: number = REVOKE_TIMEOUT_MS
): Promise<boolean> {
  try {
    const { response } = await postForm(
      `${login.webUrl}/api/oauth/revoke`,
      {
        token: login.refreshToken,
        token_type_hint: 'refresh_token',
        client_id: OAUTH_CLIENT_ID,
      },
      timeoutMs
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * fetch for Firecrawl API requests. A request carrying a device login access
 * token is sent with a fresh one and retried once after a 401.
 */
export async function apiFetch(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const bearer = new Headers(init.headers)
    .get('Authorization')
    ?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!bearer || !isUsingOAuthLogin(bearer)) {
    return fetch(url, init);
  }
  const send = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  };

  const token = await getFreshAccessToken();
  const response = await send(token);
  if (response.status !== 401) return response;
  return send(await getFreshAccessToken({ rejectedToken: token }));
}

interface OAuthRequestConfig {
  headers: { set(name: string, value: string): unknown };
  firecrawlOAuthToken?: string;
  firecrawlOAuthRetried?: boolean;
}

interface OAuthHttpInstance {
  interceptors: {
    request: {
      use(
        onFulfilled: (config: OAuthRequestConfig) => Promise<OAuthRequestConfig>
      ): unknown;
    };
    response: {
      use(
        onFulfilled: null,
        onRejected: (error: unknown) => Promise<unknown>
      ): unknown;
    };
  };
  request(config: OAuthRequestConfig): Promise<unknown>;
}

/**
 * Make an SDK client send the device login's current access token on every
 * request and retry once after a 401.
 */
export function withOAuthRefresh<T extends Firecrawl>(client: T): T {
  const instance = (
    client as unknown as { http?: { instance?: OAuthHttpInstance } }
  ).http?.instance;
  if (!instance) return client;

  instance.interceptors.request.use(async (config) => {
    const token = await getFreshAccessToken();
    config.firecrawlOAuthToken = token;
    config.headers.set('Authorization', `Bearer ${token}`);
    return config;
  });

  instance.interceptors.response.use(null, async (error) => {
    const failure = error as {
      config?: OAuthRequestConfig;
      response?: { status?: number };
    };
    const config = failure.config;
    if (
      failure.response?.status !== 401 ||
      !config ||
      config.firecrawlOAuthRetried
    ) {
      throw error;
    }
    config.firecrawlOAuthRetried = true;
    await getFreshAccessToken({ rejectedToken: config.firecrawlOAuthToken });
    return instance.request(config);
  });

  return client;
}
