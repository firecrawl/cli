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
  withCredentialsLock,
} from '../../utils/credentials';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => state.home };
});

/** Runs once right after the file system call on that path. */
const fsHooks = vi.hoisted(() => ({
  afterStat: new Map<string, () => void>(),
  afterRename: new Map<string, () => void>(),
  created: [] as string[],
  removed: [] as Array<{ file: string; content: string | null }>,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const runHook = (hooks: Map<string, () => void>, file: fs.PathLike) => {
    const hook = hooks.get(String(file));
    hooks.delete(String(file));
    hook?.();
  };
  const overrides = {
    statSync: ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stats = actual.statSync(file, options);
      runHook(fsHooks.afterStat, file);
      return stats;
    }) as typeof actual.statSync,
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      actual.renameSync(from, to);
      runHook(fsHooks.afterRename, to);
    },
    writeFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      fsHooks.created.push(String(file));
      return (actual.writeFileSync as (...args: unknown[]) => void)(
        file,
        ...rest
      );
    }) as typeof actual.writeFileSync,
    rmSync: (file: fs.PathLike, options?: fs.RmOptions) => {
      let content: string | null = null;
      try {
        content = actual.readFileSync(file, 'utf-8');
      } catch {
        // Missing or a directory.
      }
      fsHooks.removed.push({ file: String(file), content });
      actual.rmSync(file, options);
    },
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const WEB_HOST = 'https://auth-test.example';
const TOKEN_URL = `${WEB_HOST}/api/oauth/token`;
const API_URL = 'https://api.firecrawl.dev';

const credentialsFile = () =>
  path.join(getConfigDirectoryPath(), 'credentials.json');
const lockFile = () => `${credentialsFile()}.lock`;
const guardFile = () => `${lockFile()}.takeover`;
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
    fsHooks.afterStat.clear();
    fsHooks.afterRename.clear();
    fsHooks.created.length = 0;
    fsHooks.removed.length = 0;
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

  describe('lock takeover guard', () => {
    const LOCK = { staleMs: 1000, waitMs: 300 };
    const longAgo = () => new Date(Date.now() - 60_000);

    function writeLock(createdAt: number): void {
      fs.mkdirSync(getConfigDirectoryPath(), { recursive: true });
      fs.writeFileSync(
        lockFile(),
        JSON.stringify({ pid: process.pid + 1, createdAt })
      );
    }

    function writeStaleGuard(owner: string): void {
      fs.writeFileSync(guardFile(), owner);
      fs.utimesSync(guardFile(), longAgo(), longAgo());
    }

    const removedGuards = () =>
      fsHooks.removed
        .filter(({ file }) => file === guardFile())
        .map(({ content }) => content);

    const leftovers = () =>
      fs
        .readdirSync(getConfigDirectoryPath())
        .filter((name) => /\.(takeover|stale)/.test(name));

    it('never creates the guard while the lock is healthy', async () => {
      writeLock(Date.now());

      await expect(
        withCredentialsLock(async () => 'ran', LOCK)
      ).rejects.toThrow(/Timed out/);
      expect(fsHooks.created).not.toContain(guardFile());
    });

    it('reclaims a stale guard and takes over the lock', async () => {
      writeLock(Date.now() - 60_000);
      writeStaleGuard('crashed-owner');

      await expect(
        withCredentialsLock(async () => 'ran', { ...LOCK, waitMs: 2000 })
      ).resolves.toBe('ran');
      expect(removedGuards()).not.toContain('crashed-owner');
      expect(leftovers()).toEqual([]);
      expect(fs.existsSync(lockFile())).toBe(false);
    });

    it('never removes a fresh guard another process created after the staleness check', async () => {
      writeLock(Date.now() - 60_000);
      writeStaleGuard('crashed-owner');
      fsHooks.afterStat.set(guardFile(), () =>
        fs.writeFileSync(guardFile(), 'live-owner')
      );

      await expect(
        withCredentialsLock(async () => 'ran', LOCK)
      ).rejects.toThrow(/Timed out/);
      expect(fs.readFileSync(guardFile(), 'utf-8')).toBe('live-owner');
      expect(removedGuards()).not.toContain('live-owner');
      expect(leftovers()).toEqual(['credentials.json.lock.takeover']);
    });

    it('leaves a guard that holds another token when the takeover ends', async () => {
      writeLock(Date.now() - 60_000);
      fsHooks.afterRename.set(lockFile(), () =>
        fs.writeFileSync(guardFile(), 'live-owner')
      );

      await expect(withCredentialsLock(async () => 'ran', LOCK)).resolves.toBe(
        'ran'
      );
      expect(fs.readFileSync(guardFile(), 'utf-8')).toBe('live-owner');
    });

    it.skipIf(process.platform === 'win32')(
      'creates the guard with owner-only permissions',
      async () => {
        writeLock(Date.now() - 60_000);
        let mode: number | undefined;
        fsHooks.afterRename.set(lockFile(), () => {
          mode = fs.statSync(guardFile()).mode & 0o777;
        });

        await expect(
          withCredentialsLock(async () => 'ran', LOCK)
        ).resolves.toBe('ran');
        expect(mode).toBe(0o600);
      }
    );
  });
});
