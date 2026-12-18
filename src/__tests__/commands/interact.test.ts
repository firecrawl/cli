import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  handleInteractExecute,
  handleInteractStop,
} from '../../commands/interact';
import { initializeConfig } from '../../utils/config';
import { setupTest, teardownTest } from '../utils/mock-client';

vi.mock('../../utils/agent-origin', () => ({
  getCliOrigin: () => 'cli.test@1.0.0',
}));

vi.mock('../../utils/output', () => ({ writeOutput: vi.fn() }));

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
