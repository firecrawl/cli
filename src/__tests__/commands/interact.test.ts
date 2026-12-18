import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  formatProfileSize,
  formatProfilesTable,
  handleInteractExecute,
  handleInteractProfilesDelete,
  handleInteractProfilesList,
  handleInteractStop,
  validateProfileName,
  type InteractProfile,
} from '../../commands/interact';
import { initializeConfig } from '../../utils/config';
import { loadCredentials } from '../../utils/credentials';
import { LoginExpiredError } from '../../utils/oauth';
import { writeOutput } from '../../utils/output';
import { setupTest, teardownTest } from '../utils/mock-client';

vi.mock('../../utils/credentials', async () => {
  const actual = await vi.importActual<
    typeof import('../../utils/credentials')
  >('../../utils/credentials');
  return {
    ...actual,
    loadCredentials: vi.fn(() => null),
  };
});

vi.mock('../../utils/agent-origin', () => ({
  getCliOrigin: () => 'cli.test@1.0.0',
}));

vi.mock('../../utils/output', () => ({ writeOutput: vi.fn() }));

const SAMPLE_PROFILES: InteractProfile[] = [
  {
    name: 'my-app',
    createdAt: '2026-12-10T08:15:30.000Z',
    savedAt: '2026-12-18T12:00:00.000Z',
    sizeBytes: 148173,
  },
  {
    name: 'staging-login',
    createdAt: '2026-12-12T09:00:00.000Z',
    savedAt: '2026-12-17T18:30:00.000Z',
  },
];

describe('handleInteractExecute', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
    mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, stdout: 'ok' }),
    });
    vi.stubGlobal('fetch', mockFetch);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    teardownTest();
  });

  it('sends the CLI origin and integration in the request body', async () => {
    await handleInteractExecute({
      scrapeId: 'scrape-1',
      code: 'console.log(1)',
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.firecrawl.dev/v2/scrape/scrape-1/interact');
    expect(JSON.parse(init.body as string)).toEqual({
      origin: 'cli.test@1.0.0',
      integration: 'cli',
      code: 'console.log(1)',
      language: 'node',
    });
  });

  it('omits Authorization and sends X-Origin: cli when keyless is forced even with stored API key', async () => {
    await handleInteractExecute({
      scrapeId: 'scrape-1',
      prompt: 'Click the button',
      keyless: true,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe('https://api.firecrawl.dev/v2/scrape/scrape-1/interact');
    expect(init.headers['X-Origin']).toBe('cli');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('omits Authorization on interact stop when keyless is forced', async () => {
    await handleInteractStop({
      scrapeId: 'scrape-1',
      keyless: true,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [
      string,
      { method: string; headers: Record<string, string> },
    ];
    expect(url).toBe('https://api.firecrawl.dev/v2/scrape/scrape-1/interact');
    expect(init.method).toBe('DELETE');
    expect(init.headers['X-Origin']).toBe('cli');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('rejects keyless combined with --api-key or custom --api-url', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as any);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(
        handleInteractExecute({
          scrapeId: 'scrape-1',
          prompt: 'Hi',
          keyless: true,
          apiKey: 'fc-123',
        })
      ).rejects.toThrow('process.exit');
      expect(errSpy).toHaveBeenCalledWith(
        'Error:',
        expect.stringContaining('--keyless cannot be combined with --api-key')
      );

      await expect(
        handleInteractStop({
          scrapeId: 'scrape-1',
          keyless: true,
          apiUrl: 'http://localhost:3002',
        })
      ).rejects.toThrow('process.exit');
      expect(errSpy).toHaveBeenCalledWith(
        'Error:',
        expect.stringContaining('custom --api-url')
      );
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe('profile helpers', () => {
  it('formats profile sizes cleanly', () => {
    expect(formatProfileSize(undefined)).toBe('-');
    expect(formatProfileSize(-1)).toBe('-');
    expect(formatProfileSize(0)).toBe('0 B');
    expect(formatProfileSize(512)).toBe('512 B');
    expect(formatProfileSize(148173)).toBe('144.7 KB');
    expect(formatProfileSize(1024 * 1024 - 1)).toBe('1.0 MB');
    expect(formatProfileSize(1258291)).toBe('1.2 MB');
    expect(formatProfileSize(1024 * 1024 * 1024 - 1)).toBe('1.0 GB');
    expect(formatProfileSize(2147483648)).toBe('2.0 GB');
  });

  it('validates profile names within 1..128 UTF-8 bytes', () => {
    expect(() => validateProfileName('my-app')).not.toThrow();
    expect(() => validateProfileName('a'.repeat(128))).not.toThrow();
    expect(() => validateProfileName('')).toThrow(/cannot be empty/i);
    expect(() => validateProfileName('   ')).toThrow(/cannot be empty/i);
    expect(() => validateProfileName('a'.repeat(129))).toThrow(
      /at most 128 UTF-8 bytes/
    );
    // 43 * 3 = 129 UTF-8 bytes even though string length is 43
    expect(() => validateProfileName('€'.repeat(43))).toThrow(
      /at most 128 UTF-8 bytes/
    );
  });

  it('formats profiles table and empty state', () => {
    expect(formatProfilesTable([])).toBe('No saved browser profiles.');

    const table = formatProfilesTable(SAMPLE_PROFILES);
    const lines = table.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^NAME\s+CREATED\s+LAST SAVED\s+SIZE$/);
    expect(lines[1]).toContain('my-app');
    expect(lines[1]).toContain('2026-12-10 08:15:30 UTC');
    expect(lines[1]).toContain('2026-12-18 12:00:00 UTC');
    expect(lines[1]).toContain('144.7 KB');
    expect(lines[2]).toContain('staging-login');
    expect(lines[2]).toMatch(/\s-$/);
  });
});

describe('handleInteractProfilesList', () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as any);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FIRECRAWL_INTEGRATION;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(writeOutput).mockReset();
    teardownTest();
  });

  it('lists profiles via GET /v2/interact/profiles with auth and X-Origin', async () => {
    process.env.FIRECRAWL_INTEGRATION = '_ci';
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, profiles: SAMPLE_PROFILES }),
    });

    await handleInteractProfilesList();

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.firecrawl.dev/v2/interact/profiles',
      {
        method: 'GET',
        headers: {
          Authorization: 'Bearer test-api-key',
          'Content-Type': 'application/json',
          'X-Origin': 'cli',
          'X-Integration': '_ci',
        },
      }
    );
    expect(writeOutput).toHaveBeenCalledWith(
      expect.stringContaining('my-app'),
      undefined,
      false
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('supports --json, --pretty, --jsonl, and -o/--output', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, profiles: SAMPLE_PROFILES }),
    });

    await handleInteractProfilesList({
      json: true,
      pretty: true,
      output: 'profiles.json',
    });
    expect(writeOutput).toHaveBeenCalledWith(
      JSON.stringify({ success: true, profiles: SAMPLE_PROFILES }, null, 2),
      'profiles.json',
      true
    );

    vi.mocked(writeOutput).mockReset();
    await handleInteractProfilesList({ jsonl: true });
    expect(writeOutput).toHaveBeenCalledWith(
      SAMPLE_PROFILES.map((p) => JSON.stringify(p)).join('\n'),
      undefined,
      false
    );
  });

  it('rejects --json combined with --jsonl', async () => {
    await handleInteractProfilesList({ json: true, jsonl: true });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error: Cannot combine --json and --jsonl.'
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('handles null JSON error body and LoginExpiredError safely', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => null,
    });
    await handleInteractProfilesList();
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      'HTTP 500: Internal Server Error'
    );

    mockFetch.mockRejectedValueOnce(new LoginExpiredError());
    await handleInteractProfilesList();
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      expect.stringContaining('firecrawl login')
    );
  });

  it('errors on malformed success response with missing profiles array', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    await handleInteractProfilesList();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Error:',
      'Unexpected response: profiles is not an array.'
    );
    expect(writeOutput).not.toHaveBeenCalled();
  });
});

describe('handleInteractProfilesDelete', () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as any);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(loadCredentials).mockReturnValue(null);
    vi.mocked(writeOutput).mockReset();
    teardownTest();
  });

  it('URL-encodes profile name and deletes via DELETE /v2/interact/profiles/:name', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    await handleInteractProfilesDelete('team/my profile?v=1');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.firecrawl.dev/v2/interact/profiles/team%2Fmy%20profile%3Fv%3D1',
      {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer test-api-key',
          'Content-Type': 'application/json',
          'X-Origin': 'cli',
        },
      }
    );
    expect(writeOutput).toHaveBeenCalledWith(
      'Profile deleted: team/my profile?v=1',
      undefined,
      false
    );
  });

  it('outputs JSON when --json is passed', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    await handleInteractProfilesDelete('my-app', {
      json: true,
      pretty: true,
      output: 'deleted.json',
    });

    expect(writeOutput).toHaveBeenCalledWith(
      JSON.stringify({ success: true, name: 'my-app' }, null, 2),
      'deleted.json',
      true
    );
  });

  it('rejects invalid profile names locally without calling fetch', async () => {
    await handleInteractProfilesDelete('');
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      'Profile name cannot be empty.'
    );

    for (const dot of ['.', '..']) {
      await handleInteractProfilesDelete(dot);
      expect(exitSpy).toHaveBeenLastCalledWith(1);
      expect(errorSpy).toHaveBeenLastCalledWith(
        'Error:',
        'Profile name cannot be "." or "..".'
      );
    }

    await handleInteractProfilesDelete('x'.repeat(129));
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      expect.stringContaining('at most 128 UTF-8 bytes')
    );

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('still requires credentials when cloud apiUrl has trailing slashes', async () => {
    vi.stubEnv('FIRECRAWL_API_KEY', '');
    vi.mocked(loadCredentials).mockReturnValue(null);
    initializeConfig({
      apiKey: undefined,
      apiUrl: undefined,
    });

    await handleInteractProfilesList({
      apiUrl: 'https://api.firecrawl.dev///',
    });

    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      expect.stringContaining('firecrawl login')
    );
    expect(mockFetch).not.toHaveBeenCalled();

    await handleInteractProfilesDelete('my-profile', {
      apiUrl: 'https://api.firecrawl.dev/',
    });

    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      expect.stringContaining('firecrawl login')
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('omits Authorization header when using a custom apiUrl without an API key', async () => {
    vi.stubEnv('FIRECRAWL_API_KEY', '');
    vi.mocked(loadCredentials).mockReturnValue(null);
    initializeConfig({
      apiKey: undefined,
      apiUrl: 'http://localhost:3002///',
    });
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    await handleInteractProfilesDelete('local-profile');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(
      'http://localhost:3002/v2/interact/profiles/local-profile'
    );
    expect(init.headers).not.toHaveProperty('Authorization');
  });

  it('surfaces 404 and 409 server error messages cleanly', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      json: async () => ({ error: 'Profile "missing" not found' }),
    });
    await handleInteractProfilesDelete('missing');
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      'Profile "missing" not found'
    );

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      json: async () => ({ error: 'Profile is currently in use' }),
    });
    await handleInteractProfilesDelete('active-profile');
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(errorSpy).toHaveBeenLastCalledWith(
      'Error:',
      'Profile is currently in use'
    );
  });
});
