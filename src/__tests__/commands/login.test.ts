/**
 * Tests for the login command flag resolution, headless detection,
 * RFC 8628 device flow persistence, and fallback handling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleLoginCommand, resolveLoginMethod } from '../../commands/login';
import * as auth from '../../utils/auth';
import * as credentials from '../../utils/credentials';
import * as config from '../../utils/config';
import {
  DeviceAuthAbortedError,
  DeviceFlowUnavailableError,
} from '../../utils/device-auth';

vi.mock('../../utils/credentials', () => ({
  loadCredentials: vi.fn(),
  saveCredentials: vi.fn(),
  getConfigDirectoryPath: vi.fn().mockReturnValue('/mock/config/path'),
}));

const WEB_HOST = 'https://auth-test.example';
const SECRET_DEVICE_CODE = 'dev_secret_code_9876543210fedcba98765432';
const SECRET_API_KEY = 'fc-fedcba9876543210fedcba9876543210';
const SECRET_ACCESS_TOKEN = 'fco_fedcba9876543210fedcba9876543210';
const SECRET_REFRESH_TOKEN = 'fcr_fedcba9876543210fedcba9876543210';
const TOKEN_BODY = {
  access_token: SECRET_ACCESS_TOKEN,
  token_type: 'bearer',
  expires_in: 3600,
  refresh_token: SECRET_REFRESH_TOKEN,
  scope: 'firecrawl:global offline_access',
};

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): () => Promise<Response> {
  return async () =>
    new Response(JSON.stringify(body), {
      status: init.status ?? 200,
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
}

describe('resolveLoginMethod', () => {
  it('selects device flow explicitly for --device and --method device', () => {
    expect(
      resolveLoginMethod({ device: true }, { platform: 'darwin', env: {} })
    ).toEqual({
      method: 'device',
      explicit: true,
      noBrowser: false,
    });

    expect(
      resolveLoginMethod({ method: 'device' }, { platform: 'win32', env: {} })
    ).toEqual({
      method: 'device',
      explicit: true,
      noBrowser: false,
    });

    expect(
      resolveLoginMethod(
        { device: true, noBrowser: true },
        { platform: 'darwin', env: {} }
      )
    ).toEqual({
      method: 'device',
      explicit: true,
      noBrowser: true,
    });
  });

  it('selects browser flow explicitly even on headless environments', () => {
    expect(
      resolveLoginMethod(
        { method: 'browser' },
        { platform: 'linux', env: { SSH_CONNECTION: '1 2 3 4' } }
      )
    ).toEqual({
      method: 'browser',
      explicit: true,
      noBrowser: false,
    });

    expect(
      resolveLoginMethod({ browser: true }, { platform: 'linux', env: {} })
    ).toEqual({
      method: 'browser',
      explicit: true,
      noBrowser: false,
    });
  });

  it('auto-selects device flow on headless Linux and SSH sessions', () => {
    expect(resolveLoginMethod({}, { platform: 'linux', env: {} })).toEqual({
      method: 'device',
      explicit: false,
      noBrowser: true,
    });

    expect(
      resolveLoginMethod(
        {},
        {
          platform: 'darwin',
          env: { SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22' },
        }
      )
    ).toEqual({
      method: 'device',
      explicit: false,
      noBrowser: true,
    });

    expect(
      resolveLoginMethod({ noBrowser: true }, { platform: 'darwin', env: {} })
    ).toEqual({
      method: 'device',
      explicit: false,
      noBrowser: true,
    });
  });

  it('keeps interactive login as default on desktop GUI sessions', () => {
    expect(resolveLoginMethod({}, { platform: 'darwin', env: {} })).toEqual({
      method: 'interactive',
      explicit: false,
      noBrowser: false,
    });

    expect(resolveLoginMethod({}, { platform: 'win32', env: {} })).toEqual({
      method: 'interactive',
      explicit: false,
      noBrowser: false,
    });

    expect(
      resolveLoginMethod({}, { platform: 'linux', env: { DISPLAY: ':0' } })
    ).toEqual({
      method: 'interactive',
      explicit: false,
      noBrowser: false,
    });
  });

  it('rejects invalid methods and conflicting flags', () => {
    expect(() => resolveLoginMethod({ method: 'oauth' })).toThrow(
      /Invalid login method/
    );
    expect(() => resolveLoginMethod({ device: true, browser: true })).toThrow(
      /Cannot combine --device and --browser/
    );
    expect(() =>
      resolveLoginMethod({ device: true, method: 'browser' })
    ).toThrow(/Cannot combine --device with --method browser/);
    expect(() =>
      resolveLoginMethod({ browser: true, method: 'manual' })
    ).toThrow(/Cannot combine --browser with --method manual/);
  });
});

describe('handleLoginCommand', () => {
  const originalEnv = process.env;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.FIRECRAWL_API_URL;
    delete process.env.FIRECRAWL_WEB_URL;
    config.resetConfig();
    vi.clearAllMocks();
    vi.mocked(credentials.loadCredentials).mockReturnValue(null);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('runs device login end-to-end with --device, saves credentials, and never logs secrets', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock
      .mockImplementationOnce(
        jsonResponse({
          device_code: SECRET_DEVICE_CODE,
          user_code: 'WDJBMPFT',
          verification_uri: `${WEB_HOST}/cli-auth/device`,
          verification_uri_complete: `${WEB_HOST}/cli-auth/device?user_code=WDJBMPFT`,
          expires_in: 900,
          interval: 5,
        })
      )
      .mockImplementationOnce(
        jsonResponse({ error: 'authorization_pending' }, { status: 400 })
      )
      .mockImplementationOnce(jsonResponse(TOKEN_BODY));

    const run = handleLoginCommand({
      device: true,
      noBrowser: true,
      webUrl: WEB_HOST,
    });

    await vi.advanceTimersByTimeAsync(10_000);
    await run;

    expect(fetchMock.mock.calls[2][0]).toBe(`${WEB_HOST}/api/oauth/token`);
    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiKey: undefined,
      oauth: {
        accessToken: SECRET_ACCESS_TOKEN,
        refreshToken: SECRET_REFRESH_TOKEN,
        expiresAt: expect.any(Number),
        webUrl: WEB_HOST,
        loginId: expect.any(String),
      },
      apiUrl: 'https://api.firecrawl.dev',
    });
    expect(config.getConfig()).toMatchObject({
      apiKey: SECRET_ACCESS_TOKEN,
      apiUrl: 'https://api.firecrawl.dev',
    });

    const allOutput = [
      ...logSpy.mock.calls.flat().map(String),
      ...errorSpy.mock.calls.flat().map(String),
      ...stdoutSpy.mock.calls.flat().map(String),
      ...stderrSpy.mock.calls.flat().map(String),
    ].join('\n');
    expect(allOutput).toContain('WDJB-MPFT');
    expect(allOutput).not.toContain(SECRET_DEVICE_CODE);
    expect(allOutput).not.toContain(SECRET_ACCESS_TOKEN);
    expect(allOutput).not.toContain(SECRET_REFRESH_TOKEN);
  });

  it('falls back to browser login on 503/404 during automatic headless login', async () => {
    vi.useFakeTimers();
    process.env.SSH_CONNECTION = '10.0.0.1 51234 10.0.0.2 22';
    process.env.FIRECRAWL_WEB_URL = WEB_HOST;

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock
      .mockImplementationOnce(
        jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 })
      )
      .mockImplementationOnce(
        jsonResponse({
          status: 'complete',
          apiKey: 'fc-browser-fallback-key',
          apiUrl: 'https://api.firecrawl.dev',
          teamName: 'Browser Team',
        })
      );

    const run = handleLoginCommand({});
    await vi.advanceTimersByTimeAsync(5000);
    await run;

    // First call tried /api/auth/device/code, second polled legacy /api/auth/cli/status
    expect(fetchMock.mock.calls[0][0]).toBe(`${WEB_HOST}/api/auth/device/code`);
    expect(fetchMock.mock.calls[1][0]).toBe(`${WEB_HOST}/api/auth/cli/status`);
    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiKey: 'fc-browser-fallback-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  it('prints a clear fallback message and exits non-zero when forced --device hits 503 or 404', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 })
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      handleLoginCommand({ device: true, noBrowser: true, webUrl: WEB_HOST })
    ).rejects.toThrow('process.exit(1)');

    expect(errorSpy).toHaveBeenCalledWith(
      '\nError:',
      expect.stringContaining('firecrawl login --method browser')
    );
    expect(credentials.saveCredentials).not.toHaveBeenCalled();
  });

  it('exits 130 cleanly when device login is interrupted by SIGINT', async () => {
    vi.spyOn(auth, 'deviceLogin').mockRejectedValueOnce(
      new DeviceAuthAbortedError(true)
    );

    await expect(
      handleLoginCommand({ device: true, webUrl: WEB_HOST })
    ).rejects.toThrow('process.exit(130)');

    expect(errorSpy).toHaveBeenCalledWith('\nLogin cancelled.');
    expect(credentials.saveCredentials).not.toHaveBeenCalled();
  });

  it('keeps --api-key login behavior unchanged', async () => {
    await handleLoginCommand({ apiKey: 'fc-direct-api-key' });

    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiKey: 'fc-direct-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  it('uses device login on headless hosts for an equivalent Cloud URL', async () => {
    process.env.SSH_CONNECTION = '10.0.0.1 51234 10.0.0.2 22';
    const deviceSpy = vi.spyOn(auth, 'deviceLogin').mockResolvedValue({
      apiKey: 'fc-fallback-key',
      apiUrl: 'https://api.firecrawl.dev',
    });

    await handleLoginCommand({
      apiUrl: 'https://API.FIRECRAWL.DEV:443/',
      webUrl: WEB_HOST,
    });

    expect(deviceSpy).toHaveBeenCalledWith(WEB_HOST, {
      noBrowser: true,
      fallbackToBrowser: true,
    });
  });

  it('keeps custom --api-url persistence unchanged even on headless hosts', async () => {
    process.env.SSH_CONNECTION = '10.0.0.1 51234 10.0.0.2 22';
    vi.mocked(credentials.loadCredentials).mockReturnValue({
      apiKey: 'fc-existing-key',
    });
    const deviceSpy = vi.spyOn(auth, 'deviceLogin');

    await handleLoginCommand({ apiUrl: 'https://selfhosted.example.com/' });

    expect(deviceSpy).not.toHaveBeenCalled();
    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiKey: 'fc-existing-key',
      apiUrl: 'https://selfhosted.example.com',
    });
  });

  it('keeps already-logged-in short circuit on headless unless --device is passed', async () => {
    process.env.SSH_CONNECTION = '10.0.0.1 51234 10.0.0.2 22';
    vi.mocked(credentials.loadCredentials).mockReturnValue({
      apiKey: 'fc-existing-key',
    });
    const deviceSpy = vi.spyOn(auth, 'deviceLogin').mockResolvedValue({
      apiKey: 'fc-reauthed-key',
      apiUrl: 'https://api.firecrawl.dev',
    });

    await handleLoginCommand({});
    expect(deviceSpy).not.toHaveBeenCalled();

    await handleLoginCommand({ device: true, webUrl: WEB_HOST });
    expect(deviceSpy).toHaveBeenCalledTimes(1);
    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiKey: 'fc-reauthed-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  it('falls back to browser login on 404 during automatic headless login', async () => {
    vi.useFakeTimers();
    process.env.SSH_CONNECTION = '10.0.0.1 51234 10.0.0.2 22';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock
      .mockImplementationOnce(
        jsonResponse({ error: 'Not Found' }, { status: 404 })
      )
      .mockImplementationOnce(
        jsonResponse({
          status: 'complete',
          apiKey: 'fc-404-fallback-key',
          apiUrl: 'https://api.firecrawl.dev',
        })
      );

    const run = handleLoginCommand({ webUrl: WEB_HOST });
    await vi.advanceTimersByTimeAsync(5000);
    await run;

    expect(fetchMock.mock.calls[0][0]).toBe(`${WEB_HOST}/api/auth/device/code`);
    expect(fetchMock.mock.calls[1][0]).toBe(`${WEB_HOST}/api/auth/cli/status`);
    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiKey: 'fc-404-fallback-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  it('respects FIRECRAWL_NO_TELEMETRY when building device metadata', () => {
    delete process.env.FIRECRAWL_NO_TELEMETRY;
    const enabled = auth.getDeviceCliMetadata();
    expect(enabled).not.toBeNull();
    expect(enabled).toMatchObject({
      os_platform: `${process.platform}-${process.arch}`,
      node_version: process.version,
    });
    expect(
      enabled?.source === 'cli' || enabled?.source === 'coding-agent'
    ).toBe(true);

    process.env.FIRECRAWL_NO_TELEMETRY = '1';
    expect(auth.getDeviceCliMetadata()).toBeNull();
  });

  it('propagates DeviceFlowUnavailableError message clearly for 404 on forced --method device', async () => {
    vi.spyOn(auth, 'deviceLogin').mockRejectedValueOnce(
      new DeviceFlowUnavailableError('legacy.example', 404)
    );

    await expect(
      handleLoginCommand({ method: 'device', webUrl: 'https://legacy.example' })
    ).rejects.toThrow('process.exit(1)');

    expect(errorSpy).toHaveBeenCalledWith(
      '\nError:',
      expect.stringContaining('Device login is not available on legacy.example')
    );
  });

  it('rejects invalid web URLs before constructing or printing a login URL', async () => {
    await expect(
      handleLoginCommand({
        method: 'browser',
        noBrowser: true,
        webUrl: 'javascript:alert(1)',
      })
    ).rejects.toThrow('process.exit(1)');

    const printed = logSpy.mock.calls.flat().map(String).join('\n');
    expect(printed).not.toContain('javascript:');
    expect(errorSpy).toHaveBeenCalledWith(
      '\nError:',
      expect.stringContaining('Unsupported authentication URL protocol')
    );
  });

  it('rejects --api-key when combined with conflicting or invalid login method flags', async () => {
    await expect(
      handleLoginCommand({ apiKey: 'fc-direct', method: 'invalid' })
    ).rejects.toThrow('process.exit(1)');
    expect(credentials.saveCredentials).not.toHaveBeenCalled();

    await expect(
      handleLoginCommand({ apiKey: 'fc-direct', device: true })
    ).rejects.toThrow('process.exit(1)');
    expect(errorSpy).toHaveBeenCalledWith(
      '\nError:',
      expect.stringContaining('Cannot combine --api-key')
    );
    expect(credentials.saveCredentials).not.toHaveBeenCalled();

    await expect(
      handleLoginCommand({ apiKey: 'fc-direct', browser: true })
    ).rejects.toThrow('process.exit(1)');
    expect(credentials.saveCredentials).not.toHaveBeenCalled();
  });

  it('does not store FIRECRAWL_API_KEY over a device login when only --api-url changes', async () => {
    vi.stubEnv('FIRECRAWL_API_KEY', 'fc-env-key');
    vi.mocked(credentials.loadCredentials).mockReturnValue({
      oauth: {
        accessToken: SECRET_ACCESS_TOKEN,
        refreshToken: SECRET_REFRESH_TOKEN,
        expiresAt: Date.now() + 3600_000,
        webUrl: WEB_HOST,
      },
    });
    config.initializeConfig();

    try {
      await handleLoginCommand({ apiUrl: 'http://localhost:3002' });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiUrl: 'http://localhost:3002',
    });
  });

  it('drops a stored API key beside a device login when only --api-url changes', async () => {
    const oauth = {
      accessToken: SECRET_ACCESS_TOKEN,
      refreshToken: SECRET_REFRESH_TOKEN,
      expiresAt: Date.now() + 3600_000,
      webUrl: WEB_HOST,
    };
    let stored: credentials.StoredCredentials = {
      apiKey: 'fc-stale-key',
      oauth,
    };
    vi.mocked(credentials.loadCredentials).mockImplementation(() =>
      structuredClone(stored)
    );
    vi.mocked(credentials.saveCredentials).mockImplementation((next) => {
      stored = JSON.parse(JSON.stringify({ ...stored, ...next }));
    });

    try {
      await handleLoginCommand({ apiUrl: 'http://localhost:3002' });
    } finally {
      vi.mocked(credentials.saveCredentials).mockReset();
    }

    expect(stored).toEqual({ oauth, apiUrl: 'http://localhost:3002' });
  });

  it('keeps a device login when only --api-url changes', async () => {
    vi.mocked(credentials.loadCredentials).mockReturnValue({
      oauth: {
        accessToken: SECRET_ACCESS_TOKEN,
        refreshToken: SECRET_REFRESH_TOKEN,
        expiresAt: Date.now() + 3600_000,
        webUrl: WEB_HOST,
      },
    });
    config.initializeConfig();

    await handleLoginCommand({ apiUrl: 'http://localhost:3002' });

    expect(credentials.saveCredentials).toHaveBeenCalledWith({
      apiUrl: 'http://localhost:3002',
    });
    expect(config.getConfig()).toMatchObject({
      apiKey: SECRET_ACCESS_TOKEN,
      apiUrl: 'http://localhost:3002',
      oauthLogin: true,
    });
    expect(config.isUsingOAuthLogin()).toBe(true);
  });

  it('applies FIRECRAWL_WEB_URL when browserLogin or deviceLogin is called without a URL', async () => {
    vi.useFakeTimers();
    process.env.FIRECRAWL_WEB_URL = WEB_HOST;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock
      .mockImplementationOnce(
        jsonResponse({
          device_code: SECRET_DEVICE_CODE,
          user_code: 'WDJBMPFT',
          verification_uri: `${WEB_HOST}/cli-auth/device`,
          expires_in: 900,
          interval: 5,
        })
      )
      .mockImplementationOnce(jsonResponse(TOKEN_BODY));

    const deviceRun = auth.deviceLogin(undefined, { noBrowser: true });
    await vi.advanceTimersByTimeAsync(5000);
    await deviceRun;
    expect(fetchMock.mock.calls[0][0]).toBe(`${WEB_HOST}/api/auth/device/code`);

    fetchMock.mockReset();
    fetchMock.mockImplementationOnce(
      jsonResponse({
        status: 'complete',
        apiKey: SECRET_API_KEY,
        apiUrl: 'https://api.firecrawl.dev',
      })
    );
    await auth.browserLogin(undefined, { openBrowser: false });
    expect(fetchMock.mock.calls[0][0]).toBe(`${WEB_HOST}/api/auth/cli/status`);
  });
});
