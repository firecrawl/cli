/**
 * Tests for the device login token lifecycle: refresh, 401 retry, revoke,
 * logout, and credential precedence.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  StoredCredentials,
  StoredOAuthLogin,
} from '../../utils/credentials';
import * as credentials from '../../utils/credentials';
import {
  getConfig,
  getCredentialIdentity,
  getPortableApiKey,
  initializeConfig,
  isUsingOAuthLogin,
  resetConfig,
  updateConfig,
} from '../../utils/config';
import { getClient, keyedGet, resetClient } from '../../utils/client';
import {
  LoginExpiredError,
  REFRESH_SKEW_MS,
  apiFetch,
  getFreshAccessToken,
  revokeLogin,
} from '../../utils/oauth';
import { handleLogoutCommand } from '../../commands/logout';
import { handleEnvPullCommand } from '../../commands/env';
import { persistLogin } from '../../utils/auth';
import { handleInitCommand, stepAuth } from '../../commands/init';

let store: StoredCredentials | null = null;

vi.mock('../../utils/credentials', () => ({
  loadCredentials: vi.fn(() => (store ? structuredClone(store) : null)),
  saveCredentials: vi.fn((next: StoredCredentials) => {
    store = JSON.parse(JSON.stringify({ ...store, ...next }));
  }),
  writeCredentials: vi.fn((next: StoredCredentials) => {
    store = JSON.parse(JSON.stringify(next));
  }),
  withCredentialsLock: vi.fn((run: () => Promise<unknown>) => run()),
  deleteCredentials: vi.fn(() => {
    store = null;
  }),
  getConfigDirectoryPath: vi.fn(() => '/mock/config/path'),
}));

const WEB_HOST = 'https://auth-test.example';
const TOKEN_URL = `${WEB_HOST}/api/oauth/token`;
const REVOKE_URL = `${WEB_HOST}/api/oauth/revoke`;
const API_URL = 'https://api.firecrawl.dev';

function login(overrides: Partial<StoredOAuthLogin> = {}): StoredOAuthLogin {
  return {
    accessToken: 'fco_old',
    refreshToken: 'fcr_old',
    expiresAt: Date.now() + 3600_000,
    webUrl: WEB_HOST,
    loginId: 'login-1',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function tokenResponse(n: number): Response {
  return jsonResponse({
    access_token: `fco_new${n}`,
    token_type: 'bearer',
    expires_in: 3600,
    refresh_token: `fcr_new${n}`,
    scope: 'firecrawl:global offline_access',
  });
}

function formBody(init: RequestInit): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(init.body as string));
}

function authHeader(init: RequestInit): string | null {
  return new Headers(init.headers).get('Authorization');
}

describe('device login tokens', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.FIRECRAWL_API_URL;
    store = { apiUrl: API_URL, oauth: login() };
    resetConfig();
    resetClient();
    initializeConfig();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('precedence', () => {
    it('uses the stored access token when nothing else is set', () => {
      expect(getConfig().apiKey).toBe('fco_old');
      expect(isUsingOAuthLogin()).toBe(true);
      expect(getPortableApiKey()).toBeUndefined();
    });

    it('prefers FIRECRAWL_API_KEY and --api-key over a stored login', () => {
      process.env.FIRECRAWL_API_KEY = 'fc-env';
      initializeConfig();
      expect(getConfig().apiKey).toBe('fc-env');
      expect(isUsingOAuthLogin()).toBe(false);
      expect(getPortableApiKey()).toBe('fc-env');

      initializeConfig({ apiKey: 'fc-flag' });
      expect(getConfig().apiKey).toBe('fc-flag');
      expect(isUsingOAuthLogin()).toBe(false);
    });

    it('keeps a legacy stored API key working', () => {
      store = { apiKey: 'fc-legacy', apiUrl: API_URL };
      initializeConfig();
      expect(getConfig().apiKey).toBe('fc-legacy');
      expect(isUsingOAuthLogin()).toBe(false);
      expect(getPortableApiKey()).toBe('fc-legacy');
    });

    it('leaves a command-level --api-key request untouched while a login is stored', async () => {
      updateConfig({ apiKey: 'fc-flag' });
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 401));

      const init = { headers: { Authorization: 'Bearer fc-flag' } };
      await apiFetch(`${API_URL}/v2/team/credit-usage`, init);

      expect(isUsingOAuthLogin()).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]).toBe(init);
    });

    it('refuses to write a device login into .env', async () => {
      await expect(handleEnvPullCommand({})).rejects.toThrow(
        /device login, which has no API key/
      );
    });

    it('leaves requests made with an API key untouched', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-env';
      initializeConfig();
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 401));

      const init = { headers: { Authorization: 'Bearer fc-env' } };
      const response = await apiFetch(`${API_URL}/v2/team/credit-usage`, init);

      expect(response.status).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]).toBe(init);
    });
  });

  describe('refresh', () => {
    it('returns the stored token without a request while it is fresh', async () => {
      await expect(getFreshAccessToken()).resolves.toBe('fco_old');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refreshes a token that expires within 60 seconds and stores the rotated tokens', async () => {
      store!.oauth!.expiresAt = Date.now() + REFRESH_SKEW_MS - 1000;
      fetchMock.mockResolvedValueOnce(tokenResponse(1));

      await expect(getFreshAccessToken()).resolves.toBe('fco_new1');

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(TOKEN_URL);
      expect(new Headers(init.headers).get('Content-Type')).toBe(
        'application/x-www-form-urlencoded'
      );
      expect(formBody(init)).toEqual({
        grant_type: 'refresh_token',
        refresh_token: 'fcr_old',
        client_id: 'firecrawl-cli',
      });
      expect(store!.oauth).toMatchObject({
        accessToken: 'fco_new1',
        refreshToken: 'fcr_new1',
        webUrl: WEB_HOST,
      });
      expect(store!.oauth!.expiresAt).toBeGreaterThan(
        Date.now() + 3600_000 - 5000
      );
      expect(getConfig().apiKey).toBe('fco_new1');
    });

    it('serializes concurrent refreshes into one request', async () => {
      store!.oauth!.expiresAt = Date.now() - 1;
      let release!: (r: Response) => void;
      fetchMock.mockImplementationOnce(
        () => new Promise<Response>((resolve) => (release = resolve))
      );

      const pending = Promise.all([
        getFreshAccessToken(),
        getFreshAccessToken(),
        getFreshAccessToken({ rejectedToken: 'fco_old' }),
      ]);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      release(tokenResponse(1));

      await expect(pending).resolves.toEqual([
        'fco_new1',
        'fco_new1',
        'fco_new1',
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('clears the stored login and asks to log in again on invalid_grant', async () => {
      store!.oauth!.expiresAt = Date.now() - 1;
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'invalid_grant' }, 400)
      );

      const error = await getFreshAccessToken().catch((e) => e);
      expect(error).toBeInstanceOf(LoginExpiredError);
      expect(error.message).toMatch(/Run "firecrawl login"/);
      expect(store!.oauth).toBeUndefined();
      expect(store!.apiUrl).toBe(API_URL);
      expect(getConfig().apiKey).toBeUndefined();
    });

    it('adopts tokens another process rotated instead of clearing on invalid_grant', async () => {
      store!.oauth!.expiresAt = Date.now() - 1;
      fetchMock.mockImplementationOnce(async () => {
        store!.oauth = login({
          accessToken: 'fco_other',
          refreshToken: 'fcr_other',
        });
        return jsonResponse({ error: 'invalid_grant' }, 400);
      });

      await expect(getFreshAccessToken()).resolves.toBe('fco_other');
      expect(store!.oauth!.refreshToken).toBe('fcr_other');
    });

    it('keeps a new login that replaced this one during the refresh and revokes the rotated tokens', async () => {
      store!.oauth!.expiresAt = Date.now() - 1;
      fetchMock
        .mockImplementationOnce(async () => {
          store!.oauth = login({
            accessToken: 'fco_other',
            refreshToken: 'fcr_other',
            loginId: 'login-2',
          });
          return tokenResponse(1);
        })
        .mockResolvedValueOnce(new Response('', { status: 200 }));

      await expect(getFreshAccessToken()).resolves.toBe('fco_other');
      expect(store!.oauth).toMatchObject({
        accessToken: 'fco_other',
        refreshToken: 'fcr_other',
        loginId: 'login-2',
      });
      expect(fetchMock.mock.calls[1][0]).toBe(REVOKE_URL);
      expect(formBody(fetchMock.mock.calls[1][1]).token).toBe('fcr_new1');
    });

    it.each([
      ['an API key login', () => ({ apiKey: 'fc-new', apiUrl: API_URL })],
      ['a logout', () => null],
    ])(
      'respects %s during the refresh and revokes the rotated tokens',
      async (_, replacement) => {
        store!.oauth!.expiresAt = Date.now() - 1;
        fetchMock
          .mockImplementationOnce(async () => {
            store = replacement();
            return tokenResponse(1);
          })
          .mockResolvedValueOnce(new Response('', { status: 200 }));

        const error = await getFreshAccessToken().catch((e) => e);

        expect(error).toBeInstanceOf(LoginExpiredError);
        expect(store).toEqual(replacement());
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][0]).toBe(REVOKE_URL);
        expect(formBody(fetchMock.mock.calls[1][1]).token).toBe('fcr_new1');
      }
    );

    it('keeps the login on a transient refresh failure', async () => {
      store!.oauth!.expiresAt = Date.now() - 1;
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: 'server_error' }, 500)
      );

      await expect(getFreshAccessToken()).rejects.toThrow(
        /Could not refresh your Firecrawl login \(HTTP 500: server_error\)/
      );
      expect(store!.oauth!.refreshToken).toBe('fcr_old');
    });
  });

  describe('apiFetch', () => {
    it('uses tokens another process rotated while this one still holds the old token', async () => {
      store!.oauth = login({
        accessToken: 'fco_other',
        refreshToken: 'fcr_other',
      });
      fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }));

      await apiFetch(`${API_URL}/v2/team/credit-usage`, {
        headers: { Authorization: 'Bearer fco_old' },
      });

      expect(authHeader(fetchMock.mock.calls[0][1])).toBe('Bearer fco_other');
      expect(isUsingOAuthLogin('fco_old')).toBe(true);
      expect(getPortableApiKey()).toBeUndefined();
    });

    it('keeps the credential identity stable across refreshes', async () => {
      const before = getCredentialIdentity();
      store!.oauth!.expiresAt = Date.now() - 1;
      fetchMock.mockResolvedValueOnce(tokenResponse(1));
      await getFreshAccessToken();

      expect(getConfig().apiKey).toBe('fco_new1');
      expect(getCredentialIdentity()).toBe(before);
      expect(before).not.toContain('fco_');
    });

    it('sends the access token, refreshes once on 401, and retries once', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
        .mockResolvedValueOnce(tokenResponse(1))
        .mockResolvedValueOnce(jsonResponse({ success: true }));

      const response = await apiFetch(`${API_URL}/v2/team/credit-usage`, {
        headers: { Authorization: `Bearer ${getConfig().apiKey}` },
      });

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(authHeader(fetchMock.mock.calls[0][1])).toBe('Bearer fco_old');
      expect(fetchMock.mock.calls[1][0]).toBe(TOKEN_URL);
      expect(authHeader(fetchMock.mock.calls[2][1])).toBe('Bearer fco_new1');
    });

    it('refreshes before the request when the token is about to expire', async () => {
      store!.oauth!.expiresAt = Date.now() + 30_000;
      fetchMock
        .mockResolvedValueOnce(tokenResponse(1))
        .mockResolvedValueOnce(jsonResponse({ success: true }));

      await apiFetch(`${API_URL}/v2/team/credit-usage`, {
        headers: { Authorization: 'Bearer fco_old' },
      });

      expect(fetchMock.mock.calls[0][0]).toBe(TOKEN_URL);
      expect(authHeader(fetchMock.mock.calls[1][1])).toBe('Bearer fco_new1');
    });

    it('returns the second 401 without another refresh', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
        .mockResolvedValueOnce(tokenResponse(1))
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));

      const response = await apiFetch(`${API_URL}/v2/team/credit-usage`, {
        headers: { Authorization: 'Bearer fco_old' },
      });

      expect(response.status).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('surfaces the log in again message when the device was revoked', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
        .mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }, 400));

      await expect(
        apiFetch(`${API_URL}/v2/team/credit-usage`, {
          headers: { Authorization: 'Bearer fco_old' },
        })
      ).rejects.toBeInstanceOf(LoginExpiredError);
      expect(store!.oauth).toBeUndefined();
    });
  });

  describe('SDK client', () => {
    let server: http.Server;
    let seen: string[];

    beforeEach(async () => {
      seen = [];
      server = http.createServer((req, res) => {
        seen.push(req.headers.authorization ?? '');
        const ok = req.headers.authorization === 'Bearer fco_new1';
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(ok ? { success: true } : { error: 'Unauthorized' })
        );
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      const { port } = server.address() as AddressInfo;
      store!.apiUrl = `http://127.0.0.1:${port}`;
      initializeConfig();
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('refreshes and retries an SDK request once after a 401', async () => {
      fetchMock.mockResolvedValueOnce(tokenResponse(1));

      const data = await keyedGet(getClient(), '/v2/team/credit-usage');

      expect(data).toEqual({ success: true });
      expect(seen).toEqual(['Bearer fco_old', 'Bearer fco_new1']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(TOKEN_URL);
    });

    it('does not add refresh handling to an API key client', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-env';
      initializeConfig();
      resetClient();

      await expect(
        keyedGet(getClient(), '/v2/team/credit-usage')
      ).rejects.toThrow();
      expect(seen).toEqual(['Bearer fc-env']);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('persistLogin', () => {
    it('makes a new device login the active, refreshable credential and revokes the old one', async () => {
      process.env.FIRECRAWL_API_KEY = '';
      store = { apiKey: 'fc-legacy' };
      initializeConfig();
      expect(isUsingOAuthLogin()).toBe(false);

      await persistLogin({ oauth: login({ accessToken: 'fco_a' }) }, API_URL);
      const first = getCredentialIdentity();

      expect(store!.apiKey).toBeUndefined();
      expect(getConfig().apiKey).toBe('fco_a');
      expect(isUsingOAuthLogin()).toBe(true);
      expect(getPortableApiKey()).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();

      fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));
      await persistLogin(
        { oauth: login({ accessToken: 'fco_b', refreshToken: 'fcr_b' }) },
        API_URL
      );

      expect(fetchMock.mock.calls[0][0]).toBe(REVOKE_URL);
      expect(formBody(fetchMock.mock.calls[0][1]).token).toBe('fcr_old');
      expect(getCredentialIdentity()).not.toBe(first);
    });

    it('replaces and revokes a device login with the API key of a browser login', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));

      await persistLogin(
        { apiKey: 'fc-browser', apiUrl: API_URL, teamName: 'Team' },
        API_URL
      );

      expect(store).toEqual({ apiKey: 'fc-browser', apiUrl: API_URL });
      expect(fetchMock.mock.calls[0][0]).toBe(REVOKE_URL);
      expect(formBody(fetchMock.mock.calls[0][1]).token).toBe('fcr_old');
      expect(getConfig().apiKey).toBe('fc-browser');
      expect(isUsingOAuthLogin()).toBe(false);
    });
  });

  describe('init --api-key', () => {
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));
    });

    afterEach(() => {
      process.exitCode = 0;
    });

    it.each([
      [
        'non-interactive',
        () =>
          handleInitCommand({
            yes: true,
            skipInstall: true,
            skipSkills: true,
            apiKey: 'fc-init',
          }),
      ],
      ['interactive', () => stepAuth({ apiKey: 'fc-init' })],
    ])('replaces and revokes a stored device login (%s)', async (_, run) => {
      await run();

      expect(store).toEqual({ apiKey: 'fc-init', apiUrl: API_URL });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(REVOKE_URL);
      expect(formBody(fetchMock.mock.calls[0][1]).token).toBe('fcr_old');
      expect(getConfig().apiKey).toBe('fc-init');
      expect(isUsingOAuthLogin()).toBe(false);
      expect(getPortableApiKey()).toBe('fc-init');
    });

    it('keeps the stored API URL instead of FIRECRAWL_API_URL', async () => {
      store!.apiUrl = 'https://firecrawl.internal.example';
      process.env.FIRECRAWL_API_URL = 'http://localhost:3002';
      resetConfig();
      initializeConfig();

      await stepAuth({ apiKey: 'fc-init' });

      expect(store).toEqual({
        apiKey: 'fc-init',
        apiUrl: 'https://firecrawl.internal.example',
      });
    });
  });

  describe('revoke and logout', () => {
    it('revokes the refresh token with a form request', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));

      await expect(revokeLogin(login())).resolves.toBe(true);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(REVOKE_URL);
      expect(formBody(init)).toEqual({
        token: 'fcr_old',
        token_type_hint: 'refresh_token',
        client_id: 'firecrawl-cli',
      });
    });

    it('logout revokes and then clears the stored login', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));

      await handleLogoutCommand();

      expect(fetchMock.mock.calls[0][0]).toBe(REVOKE_URL);
      expect(credentials.deleteCredentials).toHaveBeenCalled();
      expect(store).toBeNull();
    });

    it('logout still clears the login when revoke fails', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

      await handleLogoutCommand();

      expect(store).toBeNull();
      expect(logSpy.mock.calls.flat().join('\n')).toMatch(
        /Could not revoke the login session/
      );
    });

    it('logout of an API key login makes no network request', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      store = { apiKey: 'fc-legacy' };

      await handleLogoutCommand();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(store).toBeNull();
    });
  });
});
