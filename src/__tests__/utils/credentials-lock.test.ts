/**
 * Tests for the credentials file on disk: atomic writes, and the lock that
 * keeps separate CLI processes from refreshing one device login at once.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StoredCredentials,
  StoredOAuthLogin,
} from '../../utils/credentials';
import {
  getConfigDirectoryPath,
  loadCredentials,
  saveCredentials,
} from '../../utils/credentials';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => state.home };
});

const WEB_HOST = 'https://auth-test.example';
const TOKEN_URL = `${WEB_HOST}/api/oauth/token`;
const API_URL = 'https://api.firecrawl.dev';

const credentialsFile = () =>
  path.join(getConfigDirectoryPath(), 'credentials.json');
const lockFile = () => `${credentialsFile()}.lock`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function login(overrides: Partial<StoredOAuthLogin> = {}): StoredOAuthLogin {
  return {
    accessToken: 'fco_old',
    refreshToken: 'fcr_old',
    expiresAt: Date.now() - 1,
    webUrl: WEB_HOST,
    loginId: 'login-1',
    ...overrides,
  };
}

function writeStore(credentials: StoredCredentials): void {
  fs.mkdirSync(getConfigDirectoryPath(), { recursive: true });
  fs.writeFileSync(credentialsFile(), JSON.stringify(credentials));
}

function readStore(): StoredCredentials {
  return JSON.parse(fs.readFileSync(credentialsFile(), 'utf-8'));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * A token endpoint that rotates each refresh token once and rejects its reuse
 * with invalid_grant. The rotation is committed before the response is sent.
 */
function tokenEndpoint(responseSent: Promise<void> = Promise.resolve()) {
  let current = 'fcr_old';
  let issued = 0;
  return vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(TOKEN_URL);
    const form = new URLSearchParams(init.body as string);
    if (form.get('refresh_token') !== current) {
      return jsonResponse({ error: 'invalid_grant' }, 400);
    }
    issued++;
    current = `fcr_new${issued}`;
    await responseSent;
    return jsonResponse({
      access_token: `fco_new${issued}`,
      refresh_token: current,
      token_type: 'bearer',
      expires_in: 3600,
    });
  });
}

/** Fresh copies of the CLI modules, standing in for a separate CLI process. */
async function startProcess() {
  vi.resetModules();
  const config = await import('../../utils/config');
  config.initializeConfig();
  const oauth = await import('../../utils/oauth');
  return { ...oauth, config };
}

describe('credentials on disk', () => {
  let fetchMock: ReturnType<typeof tokenEndpoint>;

  beforeEach(() => {
    state.home = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-credentials-'));
    vi.stubEnv('FIRECRAWL_API_KEY', '');
    vi.stubEnv('FIRECRAWL_API_URL', '');
    fetchMock = tokenEndpoint();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(state.home, { recursive: true, force: true });
  });

  describe('writes', () => {
    it('replaces the file through a rename with owner-only permissions', () => {
      saveCredentials({ apiKey: 'fc-one', apiUrl: API_URL });
      const previous = path.join(state.home, 'previous.json');
      fs.linkSync(credentialsFile(), previous);

      saveCredentials({ apiKey: 'fc-two' });

      // The old file was never rewritten in place, so no reader saw it half written.
      expect(JSON.parse(fs.readFileSync(previous, 'utf-8'))).toEqual({
        apiKey: 'fc-one',
        apiUrl: API_URL,
      });
      expect(loadCredentials()).toEqual({ apiKey: 'fc-two', apiUrl: API_URL });
      expect(fs.readdirSync(getConfigDirectoryPath())).toEqual([
        'credentials.json',
      ]);
      if (process.platform !== 'win32') {
        expect(fs.statSync(credentialsFile()).mode & 0o777).toBe(0o600);
      }
    });

    it('removes the temporary file when the write fails', () => {
      fs.mkdirSync(credentialsFile(), { recursive: true });

      expect(() => saveCredentials({ apiKey: 'fc-one' })).toThrow(
        /Failed to save credentials/
      );
      expect(fs.readdirSync(getConfigDirectoryPath())).toEqual([
        'credentials.json',
      ]);
    });
  });

  describe('refresh across processes', () => {
    it('makes one token request when two processes refresh the same login at once', async () => {
      writeStore({ apiUrl: API_URL, oauth: login() });
      let sendResponse!: () => void;
      fetchMock = tokenEndpoint(
        new Promise<void>((resolve) => (sendResponse = resolve))
      );
      vi.stubGlobal('fetch', fetchMock);
      const first = await startProcess();
      const second = await startProcess();

      const tokens = Promise.all([
        first.getFreshAccessToken(),
        second.getFreshAccessToken(),
      ]);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await sleep(200);
      sendResponse();

      await expect(tokens).resolves.toEqual(['fco_new1', 'fco_new1']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readStore().oauth).toMatchObject({
        accessToken: 'fco_new1',
        refreshToken: 'fcr_new1',
      });
      expect(fs.existsSync(lockFile())).toBe(false);
    });

    it('uses tokens another process stored while it waited for the lock', async () => {
      writeStore({ apiUrl: API_URL, oauth: login() });
      fs.writeFileSync(
        lockFile(),
        JSON.stringify({ pid: process.pid + 1, createdAt: Date.now() })
      );
      const cli = await startProcess();

      const token = cli.getFreshAccessToken();
      await sleep(200);
      writeStore({
        apiUrl: API_URL,
        oauth: login({
          accessToken: 'fco_other',
          refreshToken: 'fcr_other',
          expiresAt: Date.now() + 3600_000,
        }),
      });
      fs.rmSync(lockFile());

      await expect(token).resolves.toBe('fco_other');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readStore().oauth?.refreshToken).toBe('fcr_other');
    });

    it('still clears a revoked login and asks to log in again', async () => {
      writeStore({
        apiUrl: API_URL,
        oauth: login({ refreshToken: 'fcr_revoked' }),
      });
      const cli = await startProcess();

      await expect(cli.getFreshAccessToken()).rejects.toBeInstanceOf(
        cli.LoginExpiredError
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readStore()).toEqual({ apiUrl: API_URL });
      expect(cli.config.getConfig().apiKey).toBeUndefined();
      expect(fs.existsSync(lockFile())).toBe(false);
    });

    it.each([
      [
        'an old timestamp',
        (file: string) =>
          fs.writeFileSync(
            file,
            JSON.stringify({ pid: 1, createdAt: Date.now() - 60_000 })
          ),
      ],
      [
        'no content',
        (file: string) => {
          fs.writeFileSync(file, '');
          const old = new Date(Date.now() - 60_000);
          fs.utimesSync(file, old, old);
        },
      ],
    ])('takes over an abandoned lock with %s', async (_, abandon) => {
      writeStore({ apiUrl: API_URL, oauth: login() });
      abandon(lockFile());
      const cli = await startProcess();

      await expect(cli.getFreshAccessToken()).resolves.toBe('fco_new1');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(getConfigDirectoryPath())).toEqual([
        'credentials.json',
      ]);
    });
  });
});
