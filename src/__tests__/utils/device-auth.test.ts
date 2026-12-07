/**
 * Tests for RFC 8628 device authorization utilities and polling state machine.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DEVICE_CLIENT_ID,
  DEVICE_GRANT_TYPE,
  DeviceAuthAbortedError,
  DeviceAuthProtocolError,
  DeviceFlowUnavailableError,
  deviceLogin,
  formatUserCode,
  isHeadlessEnvironment,
  parseRetryAfterSeconds,
  pollDeviceToken,
  requestDeviceCode,
  validateAuthUrl,
  waitForDeviceAuth,
  type DeviceCodeResponse,
} from '../../utils/device-auth';

const WEB_HOST = 'https://auth-test.example';
const CODE_URL = `${WEB_HOST}/api/auth/device/code`;
const TOKEN_URL = `${WEB_HOST}/api/oauth/token`;
const SECRET_DEVICE_CODE = 'dev_secret_code_0123456789abcdef01234567';
const SECRET_ACCESS_TOKEN = 'fco_0123456789abcdef0123456789abcdef';
const SECRET_REFRESH_TOKEN = 'fcr_0123456789abcdef0123456789abcdef';
const TOKEN_BODY = {
  access_token: SECRET_ACCESS_TOKEN,
  token_type: 'bearer',
  expires_in: 3600,
  refresh_token: SECRET_REFRESH_TOKEN,
  scope: 'firecrawl:global offline_access',
};

function jsonResponse(
  body: unknown,
  init: {
    status?: number;
    statusText?: string;
    headers?: Record<string, string>;
  } = {}
): () => Promise<Response> {
  return async () =>
    new Response(JSON.stringify(body), {
      status: init.status ?? 200,
      statusText: init.statusText ?? '',
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
}

function transportFailure(code: string, reason: string): TypeError {
  const cause = new Error(reason) as Error & { code?: string };
  cause.code = code;
  return new TypeError('fetch failed', { cause });
}

function makeDeviceCodeResponse(
  overrides: Partial<DeviceCodeResponse> = {}
): DeviceCodeResponse {
  return {
    device_code: SECRET_DEVICE_CODE,
    user_code: 'WDJBMPFT',
    verification_uri: `${WEB_HOST}/cli-auth/device`,
    verification_uri_complete: `${WEB_HOST}/cli-auth/device?user_code=WDJBMPFT`,
    expires_in: 900,
    interval: 5,
    ...overrides,
  };
}

describe('formatUserCode', () => {
  it('formats an 8-character code as XXXX-XXXX', () => {
    expect(formatUserCode('WDJBMPFT')).toBe('WDJB-MPFT');
  });

  it('normalizes lowercase and existing hyphens for 8-character codes', () => {
    expect(formatUserCode('wdjbmpft')).toBe('WDJB-MPFT');
    expect(formatUserCode('  wdjb-mpft  ')).toBe('WDJB-MPFT');
  });

  it('preserves non-8-character codes in uppercase', () => {
    expect(formatUserCode('abc123')).toBe('ABC123');
    expect(formatUserCode('abcd-efgh-ijkl')).toBe('ABCD-EFGH-IJKL');
  });
});

describe('parseRetryAfterSeconds', () => {
  it('parses integer delta-seconds', () => {
    expect(parseRetryAfterSeconds('12')).toBe(12);
    expect(parseRetryAfterSeconds(' 0 ')).toBe(0);
  });

  it('parses HTTP-date values relative to now', () => {
    const now = Date.UTC(2026, 9, 21, 7, 28, 0);
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2026 07:28:15 GMT', now)).toBe(
      15
    );
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2026 07:27:50 GMT', now)).toBe(
      0
    );
  });

  it('returns null for missing or non-compliant values', () => {
    expect(parseRetryAfterSeconds(null)).toBeNull();
    expect(parseRetryAfterSeconds('')).toBeNull();
    expect(parseRetryAfterSeconds('-5')).toBeNull();
    expect(parseRetryAfterSeconds('12.5')).toBeNull();
    expect(parseRetryAfterSeconds('not-a-date')).toBeNull();
  });
});

describe('validateAuthUrl', () => {
  it('accepts http and https URLs', () => {
    expect(validateAuthUrl('https://firecrawl.dev/cli-auth/device')).toBe(
      'https://firecrawl.dev/cli-auth/device'
    );
    expect(validateAuthUrl('http://localhost:3000/cli-auth/device')).toBe(
      'http://localhost:3000/cli-auth/device'
    );
  });

  it('rejects non-http protocols and control characters', () => {
    expect(() => validateAuthUrl('javascript:alert(1)')).toThrow(/protocol/i);
    expect(() => validateAuthUrl('file:///etc/passwd')).toThrow(/protocol/i);
    expect(() => validateAuthUrl('https://firecrawl.dev/a\nb')).toThrow(
      /Invalid/
    );
  });
});

describe('isHeadlessEnvironment', () => {
  it('detects SSH sessions across all platforms', () => {
    expect(
      isHeadlessEnvironment({
        platform: 'darwin',
        env: { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22' },
      })
    ).toBe(true);
    expect(
      isHeadlessEnvironment({
        platform: 'win32',
        env: { SSH_CLIENT: '10.0.0.1 50000 22' },
      })
    ).toBe(true);
    expect(
      isHeadlessEnvironment({
        platform: 'linux',
        env: { DISPLAY: ':0', SSH_TTY: '/dev/pts/0' },
      })
    ).toBe(true);
  });

  it('detects Linux without DISPLAY or WAYLAND_DISPLAY as headless', () => {
    expect(isHeadlessEnvironment({ platform: 'linux', env: {} })).toBe(true);
    expect(
      isHeadlessEnvironment({ platform: 'linux', env: { DISPLAY: ':0' } })
    ).toBe(false);
    expect(
      isHeadlessEnvironment({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
      })
    ).toBe(false);
  });

  it('treats macOS and Windows desktop sessions as GUI by default', () => {
    expect(isHeadlessEnvironment({ platform: 'darwin', env: {} })).toBe(false);
    expect(isHeadlessEnvironment({ platform: 'win32', env: {} })).toBe(false);
  });

  it('treats explicit browser-disable flags and CI as headless', () => {
    expect(
      isHeadlessEnvironment({ platform: 'darwin', env: {}, noBrowser: true })
    ).toBe(true);
    expect(
      isHeadlessEnvironment({ platform: 'darwin', env: { BROWSER: 'none' } })
    ).toBe(true);
    expect(
      isHeadlessEnvironment({
        platform: 'win32',
        env: { FIRECRAWL_NO_BROWSER: '1' },
      })
    ).toBe(true);
    expect(
      isHeadlessEnvironment({ platform: 'darwin', env: { CI: 'true' } })
    ).toBe(true);
  });
});

describe('requestDeviceCode', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts client_id and optional metadata without user_id or scope', async () => {
    fetchMock.mockImplementationOnce(jsonResponse(makeDeviceCodeResponse()));

    const result = await requestDeviceCode(`${WEB_HOST}/`, {
      metadata: {
        cli_version: '1.30.0',
        os_platform: 'darwin-arm64',
        node_version: 'v22.12.0',
        hostname: 'dev-macbook',
        detected_agents: 'claude-code,cursor',
        source: 'coding-agent',
      },
    });

    expect(result.device_code).toBe(SECRET_DEVICE_CODE);
    expect(result.user_code).toBe('WDJBMPFT');
    expect(result.interval).toBe(5);
    expect(result.expires_in).toBe(900);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(CODE_URL);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      client_id: DEVICE_CLIENT_ID,
      scope: 'firecrawl:global offline_access',
      cli_version: '1.30.0',
      os_platform: 'darwin-arm64',
      node_version: 'v22.12.0',
      hostname: 'dev-macbook',
      detected_agents: 'claude-code,cursor',
      source: 'coding-agent',
    });
    expect(body).not.toHaveProperty('user_id');
  });

  it('sends only client_id and scope when metadata is null', async () => {
    fetchMock.mockImplementationOnce(jsonResponse(makeDeviceCodeResponse()));

    await requestDeviceCode(WEB_HOST, { metadata: null });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({
      client_id: DEVICE_CLIENT_ID,
      scope: 'firecrawl:global offline_access',
    });
  });

  it('ignores cross-origin verification_uri_complete', async () => {
    fetchMock.mockImplementationOnce(
      jsonResponse(
        makeDeviceCodeResponse({
          verification_uri_complete: 'https://evil.example/cli-auth/device',
        })
      )
    );

    const result = await requestDeviceCode(WEB_HOST);
    expect(result.verification_uri).toBe(`${WEB_HOST}/cli-auth/device`);
    expect(result.verification_uri_complete).toBeUndefined();
  });

  it.each([
    ['an escape sequence', 'WDJB\u001b[2JMPFT'],
    ['a line break', 'WDJB\nVisit https://evil.example'],
  ])('rejects a user_code with %s', async (_, userCode) => {
    fetchMock.mockImplementationOnce(
      jsonResponse(makeDeviceCodeResponse({ user_code: userCode }))
    );

    await expect(requestDeviceCode(WEB_HOST)).rejects.toThrow(
      /invalid device login code/
    );
  });

  it('throws DeviceFlowUnavailableError on 503 temporarily_unavailable and 404', async () => {
    fetchMock.mockImplementationOnce(
      jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 })
    );
    await expect(requestDeviceCode(WEB_HOST)).rejects.toBeInstanceOf(
      DeviceFlowUnavailableError
    );

    fetchMock.mockImplementationOnce(
      jsonResponse({ error: 'Not Found' }, { status: 404 })
    );
    await expect(requestDeviceCode(WEB_HOST)).rejects.toBeInstanceOf(
      DeviceFlowUnavailableError
    );
  });

  it('throws DeviceAuthProtocolError on 400 invalid_client', async () => {
    fetchMock.mockImplementationOnce(
      jsonResponse(
        { error: 'invalid_client', error_description: 'Unknown client' },
        { status: 400 }
      )
    );
    await expect(requestDeviceCode(WEB_HOST)).rejects.toBeInstanceOf(
      DeviceAuthProtocolError
    );
  });

  it('surfaces rate limit wait hints on 429', async () => {
    fetchMock.mockImplementationOnce(
      jsonResponse(
        { error: 'rate_limit_exceeded' },
        { status: 429, headers: { 'Retry-After': '45' } }
      )
    );
    await expect(requestDeviceCode(WEB_HOST)).rejects.toThrow(
      /Too many device login requests.*45 seconds/
    );
  });
});

describe('pollDeviceToken', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends a form-encoded device_code grant and returns the OAuth tokens', async () => {
    fetchMock.mockImplementationOnce(
      jsonResponse({ ...TOKEN_BODY, unknown_member: 'ignored' })
    );

    const result = await pollDeviceToken(WEB_HOST, SECRET_DEVICE_CODE, {
      now: () => 1_000_000,
    });

    expect(result).toEqual({
      status: 'complete',
      login: {
        accessToken: SECRET_ACCESS_TOKEN,
        refreshToken: SECRET_REFRESH_TOKEN,
        expiresAt: 1_000_000 + 3600 * 1000,
        webUrl: WEB_HOST,
      },
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(TOKEN_URL);
    expect(init.headers['Content-Type']).toBe(
      'application/x-www-form-urlencoded'
    );
    expect(
      Object.fromEntries(new URLSearchParams(init.body as string))
    ).toEqual({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: SECRET_DEVICE_CODE,
      client_id: DEVICE_CLIENT_ID,
    });
  });

  it('fails without retrying on a 200 that lacks either token', async () => {
    fetchMock.mockImplementationOnce(
      jsonResponse({ access_token: SECRET_ACCESS_TOKEN, expires_in: 3600 })
    );

    const result = await pollDeviceToken(WEB_HOST, SECRET_DEVICE_CODE);
    expect(result).toMatchObject({
      status: 'protocol_error',
      errorCode: 'invalid_token_response',
    });
  });

  it('classifies RFC 8628 error states accurately', async () => {
    const cases: Array<[number, Record<string, unknown>, string]> = [
      [400, { error: 'authorization_pending' }, 'authorization_pending'],
      [400, { error: 'slow_down' }, 'slow_down'],
      [400, { error: 'access_denied' }, 'access_denied'],
      [400, { error: 'expired_token' }, 'expired_token'],
      [400, { error: 'invalid_grant' }, 'invalid_grant'],
      [400, { error: 'invalid_client' }, 'protocol_error'],
      [400, { error: 'invalid_request' }, 'protocol_error'],
      [400, { error: 'unsupported_grant_type' }, 'protocol_error'],
      [503, { error: 'temporarily_unavailable' }, 'unavailable'],
      [503, {}, 'transient_error'],
      [500, { error: 'server_error' }, 'transient_error'],
    ];

    for (const [status, body, expectedStatus] of cases) {
      fetchMock.mockImplementationOnce(jsonResponse(body, { status }));
      const result = await pollDeviceToken(WEB_HOST, SECRET_DEVICE_CODE);
      expect(result.status).toBe(expectedStatus);
    }
  });

  it('classifies an empty or non-JSON 503 token response as transient', async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response('Service Unavailable', {
          status: 503,
          headers: { 'Content-Type': 'text/plain' },
        })
    );
    const result = await pollDeviceToken(WEB_HOST, SECRET_DEVICE_CODE);
    expect(result).toMatchObject({ status: 'transient_error' });
  });

  it('enforces timeout and abort cancellation while reading a stalled response body', async () => {
    vi.useFakeTimers();
    try {
      const stalledResponse = () =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          text: () => new Promise<string>(() => {}),
          body: { cancel: vi.fn().mockResolvedValue(undefined) },
        } as unknown as Response);

      fetchMock.mockImplementationOnce(stalledResponse);
      const timedOutPoll = pollDeviceToken(WEB_HOST, SECRET_DEVICE_CODE, {
        timeoutMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(timedOutPoll).resolves.toMatchObject({
        status: 'transient_error',
        detail: 'Request timed out after 1000ms',
      });

      const controller = new AbortController();
      fetchMock.mockImplementationOnce(stalledResponse);
      const abortedPoll = pollDeviceToken(WEB_HOST, SECRET_DEVICE_CODE, {
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await expect(abortedPoll).rejects.toBeInstanceOf(DeviceAuthAbortedError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('waitForDeviceAuth polling state machine', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'));
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.FIRECRAWL_DEBUG;
  });

  it('waits interval seconds before the first poll, handles authorization_pending, and never logs secrets', async () => {
    process.env.FIRECRAWL_DEBUG = '1';
    const pollTimes: number[] = [];
    const start = Date.now();

    fetchMock
      .mockImplementationOnce(async () => {
        pollTimes.push(Date.now() - start);
        return jsonResponse(
          { error: 'authorization_pending' },
          { status: 400 }
        )();
      })
      .mockImplementationOnce(async () => {
        pollTimes.push(Date.now() - start);
        return jsonResponse(TOKEN_BODY)();
      });

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());

    // Must not poll before the initial 5s interval elapses.
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    const session = await pending;

    expect(session).toMatchObject({
      accessToken: SECRET_ACCESS_TOKEN,
      refreshToken: SECRET_REFRESH_TOKEN,
      webUrl: WEB_HOST,
    });
    expect(pollTimes).toEqual([5000, 10000]);

    const allOutput = [
      ...logSpy.mock.calls.flat().map(String),
      ...errSpy.mock.calls.flat().map(String),
      ...stdoutSpy.mock.calls.flat().map(String),
      ...stderrSpy.mock.calls.flat().map(String),
    ].join('\n');
    expect(allOutput).not.toContain(SECRET_DEVICE_CODE);
    expect(allOutput).not.toContain(SECRET_ACCESS_TOKEN);
    expect(allOutput).not.toContain(SECRET_REFRESH_TOKEN);
  });

  it('permanently adds +5s to interval on slow_down (RFC 8628 Section 3.5)', async () => {
    const pollTimes: number[] = [];
    const start = Date.now();

    const responses = [
      jsonResponse({ error: 'slow_down' }, { status: 400 }),
      jsonResponse({ error: 'authorization_pending' }, { status: 400 }),
      jsonResponse({ error: 'slow_down' }, { status: 400 }),
      jsonResponse(TOKEN_BODY),
    ];
    let idx = 0;
    fetchMock.mockImplementation(async () => {
      pollTimes.push(Date.now() - start);
      return responses[idx++]();
    });

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toMatchObject({
      accessToken: SECRET_ACCESS_TOKEN,
    });

    // Initial 5s -> slow_down (+5s => 10s) -> pending (still 10s) -> slow_down (+5s => 15s) -> success
    expect(pollTimes).toEqual([5000, 15000, 25000, 40000]);
  });

  it('honors numeric Retry-After on 429 (at least interval) and adds +5s when absent', async () => {
    const pollTimes: number[] = [];
    const start = Date.now();

    const responses = [
      jsonResponse(
        { error: 'slow_down' },
        { status: 429, headers: { 'Retry-After': '12' } }
      ),
      jsonResponse(
        { error: 'slow_down' },
        { status: 429, headers: { 'Retry-After': '2' } }
      ),
      jsonResponse({ error: 'slow_down' }, { status: 429 }),
      jsonResponse({ error: 'authorization_pending' }, { status: 400 }),
      jsonResponse(TOKEN_BODY),
    ];
    let idx = 0;
    fetchMock.mockImplementation(async () => {
      pollTimes.push(Date.now() - start);
      return responses[idx++]();
    });

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toMatchObject({
      accessToken: SECRET_ACCESS_TOKEN,
    });

    // t=5s (429 Retry-After:12 -> +12s => 17s)
    // t=17s (429 Retry-After:2 -> min interval 5s => 22s)
    // t=22s (429 no Retry-After -> interval permanently 10s => 32s)
    // t=32s (pending -> stays 10s => 42s)
    expect(pollTimes).toEqual([5000, 17000, 22000, 32000, 42000]);
  });

  it('stops immediately on access_denied, expired_token, invalid_grant, and protocol errors', async () => {
    const terminalCases: Array<[Record<string, unknown>, RegExp]> = [
      [
        { error: 'access_denied', error_description: 'User rejected login' },
        /Authorization denied: User rejected login/,
      ],
      [{ error: 'access_denied' }, /Authorization was denied/],
      [{ error: 'expired_token' }, /Login code expired.*firecrawl login/],
      [{ error: 'invalid_grant' }, /invalid or was already used/],
      [
        { error: 'invalid_client' },
        /rejected device authorization.*invalid_client/,
      ],
      [
        { error: 'invalid_request' },
        /rejected device authorization.*invalid_request/,
      ],
      [
        { error: 'unsupported_grant_type' },
        /rejected device authorization.*unsupported_grant_type/,
      ],
    ];

    for (const [body, pattern] of terminalCases) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(jsonResponse(body, { status: 400 }));

      const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());
      const assertion = expect(pending).rejects.toThrow(pattern);
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('retries 500 server_error and transient network errors with bounded backoff and recovers', async () => {
    const pollTimes: number[] = [];
    const start = Date.now();
    let call = 0;

    fetchMock.mockImplementation(async () => {
      pollTimes.push(Date.now() - start);
      call += 1;
      if (call === 1) {
        return jsonResponse({ error: 'server_error' }, { status: 500 })();
      }
      if (call === 2) {
        throw transportFailure('ECONNRESET', 'socket hang up');
      }
      return jsonResponse(TOKEN_BODY)();
    });

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toMatchObject({
      accessToken: SECRET_ACCESS_TOKEN,
    });

    // t=5s (fail #1 -> wait 5s) -> t=10s (fail #2 -> wait 10s) -> t=20s (success)
    expect(pollTimes).toEqual([5000, 10000, 20000]);
  });

  it('retries a 503 without temporarily_unavailable and keeps the device code', async () => {
    const pollTimes: number[] = [];
    const start = Date.now();
    fetchMock
      .mockImplementationOnce(async () => {
        pollTimes.push(Date.now() - start);
        return new Response('Service Unavailable', {
          status: 503,
          headers: { 'Content-Type': 'text/plain' },
        });
      })
      .mockImplementationOnce(async () => {
        pollTimes.push(Date.now() - start);
        return jsonResponse(TOKEN_BODY)();
      });

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toMatchObject({
      accessToken: SECRET_ACCESS_TOKEN,
    });
    expect(pollTimes).toEqual([5000, 10000]);
  });

  it('fails cleanly after bounded consecutive 500 errors', async () => {
    fetchMock.mockImplementation(
      jsonResponse({ error: 'server_error' }, { status: 500 })
    );

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse(), {
      maxTransientFailures: 4,
    });
    const assertion = expect(pending).rejects.toThrow(
      /could not complete device login after 4 attempts.*HTTP 500: server_error/
    );
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('enforces local expires_in deadline and stops polling cleanly', async () => {
    fetchMock.mockImplementation(
      jsonResponse({ error: 'authorization_pending' }, { status: 400 })
    );

    const pending = waitForDeviceAuth(
      WEB_HOST,
      makeDeviceCodeResponse({ expires_in: 15, interval: 5 })
    );
    const assertion = expect(pending).rejects.toThrow(/Login code expired/);

    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;

    // Polls at 5s and 10s; at 15s deadline expires without making a 3rd poll.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts cleanly on SIGINT while waiting between polls and cleans up listeners', async () => {
    const beforeListeners = process.listenerCount('SIGINT');
    fetchMock.mockImplementation(
      jsonResponse({ error: 'authorization_pending' }, { status: 400 })
    );

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse());
    const assertion = expect(pending).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeviceAuthAbortedError && err.interruptedBySigint
    );

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Emit SIGINT while sleeping before poll #2.
    process.emit('SIGINT', 'SIGINT');
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(process.listenerCount('SIGINT')).toBe(beforeListeners);
  });

  it('aborts cleanly via AbortSignal while waiting between polls', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(
      jsonResponse({ error: 'authorization_pending' }, { status: 400 })
    );

    const pending = waitForDeviceAuth(WEB_HOST, makeDeviceCodeResponse(), {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toBeInstanceOf(
      DeviceAuthAbortedError
    );

    await vi.advanceTimersByTimeAsync(2000);
    controller.abort();
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});

describe('deviceLogin orchestration', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens verification_uri_complete on GUI sessions and falls back gracefully if browser launch fails', async () => {
    fetchMock
      .mockImplementationOnce(jsonResponse(makeDeviceCodeResponse()))
      .mockImplementationOnce(jsonResponse(TOKEN_BODY));

    const openBrowser = vi.fn().mockRejectedValue(new Error('no browser'));

    const pending = deviceLogin(WEB_HOST, {
      platform: 'darwin',
      env: {},
      openBrowser,
    });

    await vi.advanceTimersByTimeAsync(5000);
    const session = await pending;

    expect(openBrowser).toHaveBeenCalledWith(
      `${WEB_HOST}/cli-auth/device?user_code=WDJBMPFT`
    );
    expect(session).toMatchObject({
      oauth: { accessToken: SECRET_ACCESS_TOKEN },
    });

    const printed = logSpy.mock.calls.flat().map(String).join('\n');
    expect(printed).toContain(`${WEB_HOST}/cli-auth/device`);
    expect(printed).toContain('WDJB-MPFT');
    expect(printed).not.toContain(SECRET_DEVICE_CODE);
    expect(printed).not.toContain(SECRET_ACCESS_TOKEN);
    expect(printed).not.toContain(SECRET_REFRESH_TOKEN);
  });

  it('skips opening browser on headless sessions and on desktop when noBrowser is true', async () => {
    for (const envCase of [
      { platform: 'linux' as const, env: {}, noBrowser: false },
      { platform: 'darwin' as const, env: {}, noBrowser: true },
    ]) {
      fetchMock.mockReset();
      fetchMock
        .mockImplementationOnce(jsonResponse(makeDeviceCodeResponse()))
        .mockImplementationOnce(jsonResponse(TOKEN_BODY));

      const openBrowser = vi.fn().mockResolvedValue(undefined);

      const pending = deviceLogin(WEB_HOST, {
        platform: envCase.platform,
        env: envCase.env,
        noBrowser: envCase.noBrowser,
        openBrowser,
      });

      await vi.advanceTimersByTimeAsync(5000);
      await pending;

      expect(openBrowser).not.toHaveBeenCalled();
    }
  });

  it('falls back cleanly to browser login on 503 or 404 when fallbackToBrowser is enabled', async () => {
    for (const status of [503, 404]) {
      fetchMock.mockReset();
      fetchMock.mockImplementationOnce(
        jsonResponse(
          status === 503 ? { error: 'temporarily_unavailable' } : {},
          { status }
        )
      );

      const fallback = vi.fn().mockResolvedValue({
        apiKey: 'fc-fallback-key',
        apiUrl: 'https://api.firecrawl.dev',
        teamName: 'Fallback Team',
      });

      const result = await deviceLogin(WEB_HOST, {
        platform: 'linux',
        env: {},
        fallbackToBrowser: true,
        onFallbackToBrowser: fallback,
      });

      expect(fallback).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledWith(
        WEB_HOST,
        expect.any(DeviceFlowUnavailableError)
      );
      expect(result).toMatchObject({ apiKey: 'fc-fallback-key' });
    }
  });

  it('falls back to browser login when the token endpoint returns 503 temporarily_unavailable', async () => {
    const beforeListeners = process.listenerCount('SIGINT');
    fetchMock
      .mockImplementationOnce(jsonResponse(makeDeviceCodeResponse()))
      .mockImplementationOnce(
        jsonResponse({ error: 'temporarily_unavailable' }, { status: 503 })
      );

    const fallback = vi.fn().mockImplementation(async () => {
      // SIGINT listener from device flow should already be cleaned up before fallback runs.
      expect(process.listenerCount('SIGINT')).toBe(beforeListeners);
      return {
        apiKey: 'fc-token-fallback-key',
        apiUrl: 'https://api.firecrawl.dev',
      };
    });

    const pending = deviceLogin(WEB_HOST, {
      platform: 'linux',
      env: {},
      fallbackToBrowser: true,
      onFallbackToBrowser: fallback,
    });

    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ apiKey: 'fc-token-fallback-key' });
  });
});
