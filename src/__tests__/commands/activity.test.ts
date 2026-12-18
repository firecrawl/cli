/**
 * Tests for activity command (`firecrawl activity` / `firecrawl logs`)
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ACTIVITY_ENDPOINTS,
  executeActivity,
  formatActivityTable,
  formatUtcTimestamp,
  handleActivityCommand,
  parseActivityEndpoint,
  parseActivityInterval,
  parseActivityLimit,
  type ActivityItem,
} from '../../commands/activity';
import { initializeConfig } from '../../utils/config';
import { loadCredentials } from '../../utils/credentials';
import { LoginExpiredError } from '../../utils/oauth';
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

const mockFetch = vi.fn();
global.fetch = mockFetch as any;

const SAMPLE_ITEMS: ActivityItem[] = [
  {
    id: '22222222-2222-2222-2222-222222222222',
    endpoint: 'scrape',
    api_version: 'v2',
    created_at: '2026-12-18T14:23:05.000Z',
    target: 'https://example.com/pricing',
  },
  {
    id: '11111111-1111-1111-1111-111111111111',
    endpoint: 'search',
    api_version: 'v2',
    created_at: '2026-12-18T14:20:00.000Z',
    target: null,
  },
];

describe('activity parsers and formatters', () => {
  it('validates and normalizes all supported endpoints', () => {
    for (const ep of ACTIVITY_ENDPOINTS) {
      expect(parseActivityEndpoint(ep)).toBe(ep);
      expect(parseActivityEndpoint(`  ${ep.toUpperCase()}  `)).toBe(ep);
    }
    expect(() => parseActivityEndpoint('unknown')).toThrow(/Invalid endpoint/);
  });

  it('validates limit within 1..100', () => {
    expect(parseActivityLimit('1')).toBe(1);
    expect(parseActivityLimit('50')).toBe(50);
    expect(parseActivityLimit('100')).toBe(100);
    for (const bad of ['0', '101', '-1', '2.5', '10px', 'abc']) {
      expect(() => parseActivityLimit(bad)).toThrow(
        'must be an integer between 1 and 100'
      );
    }
  });

  it('validates interval within 1..300 seconds', () => {
    expect(parseActivityInterval('1')).toBe(1);
    expect(parseActivityInterval('10')).toBe(10);
    expect(parseActivityInterval('300')).toBe(300);
    for (const bad of ['0', '301', '-2', '1.5', 'abc']) {
      expect(() => parseActivityInterval(bad)).toThrow(
        'must be an integer between 1 and 300 seconds'
      );
    }
  });

  it('formats UTC timestamps cleanly, including ClickHouse naive UTC strings', () => {
    expect(formatUtcTimestamp('2026-12-18T04:05:09.123Z')).toBe(
      '2026-12-18 04:05:09 UTC'
    );
    expect(formatUtcTimestamp('2026-12-18 14:23:05.123')).toBe(
      '2026-12-18 14:23:05 UTC'
    );
    expect(formatUtcTimestamp('2026-12-18 14:23:05')).toBe(
      '2026-12-18 14:23:05 UTC'
    );
    expect(formatUtcTimestamp('2026-12-18T14:23:05.123')).toBe(
      '2026-12-18 14:23:05 UTC'
    );
    expect(formatUtcTimestamp('2026-12-18T16:23:05.123+02:00')).toBe(
      '2026-12-18 14:23:05 UTC'
    );
    expect(formatUtcTimestamp('')).toBe('-');
    expect(formatUtcTimestamp('not-a-date')).toBe('not-a-date');
  });

  it('formats aligned table and empty state', () => {
    expect(formatActivityTable([])).toBe('No activity in the last 24 hours.');

    const table = formatActivityTable(SAMPLE_ITEMS);
    const lines = table.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^TIMESTAMP\s+ENDPOINT\s+ID\s+TARGET$/);
    expect(lines[1]).toContain('2026-12-18 14:23:05 UTC');
    expect(lines[1]).toContain('scrape');
    expect(lines[1]).toContain('https://example.com/pricing');
    expect(lines[2]).toContain('search');
    expect(lines[2]).toMatch(/\s-$/);
  });
});

describe('executeActivity', () => {
  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  afterEach(() => {
    delete process.env.FIRECRAWL_INTEGRATION;
    vi.unstubAllEnvs();
    vi.mocked(loadCredentials).mockReturnValue(null);
    mockFetch.mockReset();
    teardownTest();
    vi.clearAllMocks();
  });

  it('calls GET /v2/team/activity with auth, X-Origin, and integration headers', async () => {
    process.env.FIRECRAWL_INTEGRATION = '_test-runner';
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: SAMPLE_ITEMS,
        cursor: 'next-abc',
        has_more: true,
      }),
    });

    const result = await executeActivity({
      endpoint: 'SCRAPE',
      limit: 25,
      cursor: 'cur-1',
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.firecrawl.dev/v2/team/activity?endpoint=scrape&limit=25&cursor=cur-1',
      {
        method: 'GET',
        headers: {
          Authorization: 'Bearer test-api-key',
          'Content-Type': 'application/json',
          'X-Origin': 'cli',
          'X-Integration': '_test-runner',
        },
      }
    );
    expect(result).toEqual({
      success: true,
      data: SAMPLE_ITEMS,
      cursor: 'next-abc',
      has_more: true,
    });
  });

  it('supports custom apiUrl with trailing slash and option overrides', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: [],
        cursor: null,
        has_more: false,
      }),
    });

    await executeActivity({
      apiKey: 'override-key',
      apiUrl: 'http://localhost:3002/',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3002/v2/team/activity',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer override-key',
        }),
      })
    );
  });

  it('handles null JSON error bodies safely', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => null,
    });

    const result = await executeActivity();
    expect(result.success).toBe(false);
    expect(result.error).toBe('HTTP 500: Internal Server Error');
    expect(result.isAuthError).toBe(false);
  });

  it('marks 401/403 responses and LoginExpiredError as auth errors', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ error: 'Invalid API key' }),
    });

    const res401 = await executeActivity();
    expect(res401).toEqual({
      success: false,
      error: 'Invalid API key',
      isAuthError: true,
    });

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ error: 'Forbidden' }),
    });

    const res403 = await executeActivity();
    expect(res403).toEqual({
      success: false,
      error: 'Forbidden',
      isAuthError: true,
    });

    mockFetch.mockRejectedValueOnce(new LoginExpiredError());
    const resExpired = await executeActivity();
    expect(resExpired.success).toBe(false);
    expect(resExpired.isAuthError).toBe(true);
    expect(resExpired.error).toContain('firecrawl login');
  });
});

describe('handleActivityCommand', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stdoutText: string;
  let stderrText: string;

  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
    stdoutText = '';
    stderrText = '';
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: any) => {
        stdoutText += String(chunk);
        return true;
      });
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: any) => {
        stderrText += String(chunk);
        return true;
      });
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as any);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.mocked(loadCredentials).mockReturnValue(null);
    mockFetch.mockReset();
    teardownTest();
    vi.clearAllMocks();
  });

  it('prints table output and stderr pagination hint when has_more is true', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: SAMPLE_ITEMS,
        cursor: 'next_cursor_123',
        has_more: true,
      }),
    });

    await handleActivityCommand();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(stdoutText).toContain('TIMESTAMP');
    expect(stdoutText).toContain('https://example.com/pricing');
    expect(stderrText).toContain(
      'More results available. Next page: firecrawl activity --cursor next_cursor_123'
    );
  });

  it('prints empty-state message without pagination hint when no items', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: [],
        cursor: null,
        has_more: false,
      }),
    });

    await handleActivityCommand();

    expect(stdoutText).toBe('No activity in the last 24 hours.\n');
    expect(stderrText).toBe('');
  });

  it('outputs compact and pretty JSON with --json / --pretty', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: SAMPLE_ITEMS,
        cursor: 'cur-2',
        has_more: true,
      }),
    });

    await handleActivityCommand({ json: true });
    expect(stdoutText.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(stdoutText)).toEqual({
      success: true,
      data: SAMPLE_ITEMS,
      cursor: 'cur-2',
      has_more: true,
    });

    stdoutText = '';
    await handleActivityCommand({ json: true, pretty: true });
    expect(stdoutText.trim().split('\n').length).toBeGreaterThan(1);
    expect(JSON.parse(stdoutText).data).toHaveLength(2);
  });

  it('outputs one compact JSON line per item with --jsonl and stderr pagination hint when has_more', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: SAMPLE_ITEMS,
        cursor: 'next_jsonl_cur',
        has_more: true,
      }),
    });

    await handleActivityCommand({ jsonl: true, endpoint: 'scrape', limit: 2 });
    const lines = stdoutText.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual(SAMPLE_ITEMS[0]);
    expect(JSON.parse(lines[1])).toEqual(SAMPLE_ITEMS[1]);
    expect(stderrText).toContain(
      'More results available. Next page: firecrawl activity --endpoint scrape --limit 2 --jsonl --cursor next_jsonl_cur'
    );
  });

  it('writes output to file with -o/--output', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-activity-'));
    const outFile = path.join(tmpDir, 'activity.json');
    try {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: SAMPLE_ITEMS,
          cursor: null,
          has_more: false,
        }),
      });

      await handleActivityCommand({ json: true, output: outFile });
      expect(stdoutText).toBe('');
      expect(JSON.parse(fs.readFileSync(outFile, 'utf-8'))).toEqual({
        success: true,
        data: SAMPLE_ITEMS,
        cursor: null,
        has_more: false,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects incompatible flag combinations', async () => {
    await handleActivityCommand({ json: true, jsonl: true });
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(consoleErrorSpy).toHaveBeenLastCalledWith(
      'Error: Cannot combine --json and --jsonl.'
    );

    await handleActivityCommand({ follow: true, cursor: 'abc' });
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(consoleErrorSpy).toHaveBeenLastCalledWith(
      'Error: --follow cannot be combined with --cursor.'
    );

    await handleActivityCommand({ follow: true, output: 'out.txt' });
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(consoleErrorSpy).toHaveBeenLastCalledWith(
      'Error: --follow cannot be combined with --output.'
    );

    await handleActivityCommand({ follow: true, json: true });
    expect(exitSpy).toHaveBeenLastCalledWith(1);
    expect(consoleErrorSpy).toHaveBeenLastCalledWith(
      'Error: --follow cannot be combined with --json. Use --jsonl to stream JSON output.'
    );

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('streams deduplicated items chronologically in --follow mode', async () => {
    const item3: ActivityItem = {
      id: '33333333-3333-3333-3333-333333333333',
      endpoint: 'crawl',
      api_version: 'v2',
      created_at: '2026-12-18T14:25:00.000Z',
      target: 'https://example.com/docs',
    };
    const item4: ActivityItem = {
      id: '44444444-4444-4444-4444-444444444444',
      endpoint: 'map',
      api_version: 'v2',
      created_at: '2026-12-18T14:26:00.000Z',
      target: 'https://example.com',
    };

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: SAMPLE_ITEMS, // newest-first: item2 (14:23), item1 (14:20)
          cursor: null,
          has_more: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          // Poll 2 returns item4 (14:26), item3 (14:25), plus already-seen item2
          data: [item4, item3, SAMPLE_ITEMS[0]],
          cursor: null,
          has_more: false,
        }),
      });

    const controller = new AbortController();
    let sleepCount = 0;
    const fakeSleep = vi.fn(async () => {
      sleepCount += 1;
      if (sleepCount >= 2) {
        controller.abort();
      }
    });

    await handleActivityCommand({
      follow: true,
      interval: 5,
      signal: controller.signal,
      sleep: fakeSleep,
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(fakeSleep).toHaveBeenCalledWith(5000, expect.any(AbortSignal));

    const lines = stdoutText.trim().split('\n');
    expect(lines).toHaveLength(5); // header + 4 unique items
    expect(lines[0]).toMatch(/^TIMESTAMP\s+ENDPOINT\s+ID\s+TARGET$/);
    // Chronological order: item1 (14:20), item2 (14:23), item3 (14:25), item4 (14:26)
    expect(lines[1]).toContain(SAMPLE_ITEMS[1].id);
    expect(lines[2]).toContain(SAMPLE_ITEMS[0].id);
    expect(lines[3]).toContain(item3.id);
    expect(lines[4]).toContain(item4.id);
  });

  it('streams one JSON object per line with --follow --jsonl', async () => {
    const item3: ActivityItem = {
      id: '33333333-3333-3333-3333-333333333333',
      endpoint: 'agent',
      api_version: 'v2',
      created_at: '2026-12-18T14:25:00.000Z',
      target: 'https://example.com',
    };

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [SAMPLE_ITEMS[1]],
          cursor: null,
          has_more: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [item3, SAMPLE_ITEMS[1]],
          cursor: null,
          has_more: false,
        }),
      });

    const controller = new AbortController();
    let sleepCount = 0;
    const fakeSleep = vi.fn(async () => {
      sleepCount += 1;
      if (sleepCount >= 2) controller.abort();
    });

    await handleActivityCommand({
      follow: true,
      jsonl: true,
      signal: controller.signal,
      sleep: fakeSleep,
    });

    const parsed = stdoutText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(parsed).toEqual([SAMPLE_ITEMS[1], item3]);
  });

  it('continues past transient poll errors and stops on auth errors during --follow', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [],
          cursor: null,
          has_more: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => null,
      })
      .mockRejectedValueOnce(new LoginExpiredError());

    const controller = new AbortController();
    const fakeSleep = vi.fn(async () => {});

    await handleActivityCommand({
      follow: true,
      signal: controller.signal,
      sleep: fakeSleep,
    });

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Warning:',
      'HTTP 503: Service Unavailable'
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Error:',
      expect.stringContaining('firecrawl login')
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('omits Authorization header when using custom apiUrl without an API key', async () => {
    vi.stubEnv('FIRECRAWL_API_KEY', '');
    vi.mocked(loadCredentials).mockReturnValue(null);
    initializeConfig({
      apiKey: undefined,
      apiUrl: 'http://localhost:3002///',
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: [],
        cursor: null,
        has_more: false,
      }),
    });

    const result = await executeActivity();
    expect(result.success).toBe(true);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('http://localhost:3002/v2/team/activity');
    expect(init.headers).not.toHaveProperty('Authorization');
  });

  it('preserves --endpoint and --limit in the pagination hint', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: SAMPLE_ITEMS,
        cursor: 'page2-cursor',
        has_more: true,
      }),
    });

    await handleActivityCommand({ endpoint: 'SCRAPE', limit: 25 });

    expect(stderrText).toContain(
      'firecrawl activity --endpoint scrape --limit 25 --cursor page2-cursor'
    );
  });

  it('uses initial --limit for snapshot and limit=100 for subsequent --follow polls', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [SAMPLE_ITEMS[1]],
          cursor: null,
          has_more: false,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [SAMPLE_ITEMS[0], SAMPLE_ITEMS[1]],
          cursor: null,
          has_more: false,
        }),
      });

    const controller = new AbortController();
    let sleepCount = 0;
    const fakeSleep = vi.fn(async () => {
      sleepCount += 1;
      if (sleepCount >= 2) controller.abort();
    });

    await handleActivityCommand({
      follow: true,
      limit: 5,
      signal: controller.signal,
      sleep: fakeSleep,
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toContain('limit=5');
    expect(mockFetch.mock.calls[1][0]).toContain('limit=100');
  });

  it('aborts in-flight fetch cleanly during --follow without logging errors', async () => {
    const controller = new AbortController();
    mockFetch.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(
              new DOMException('The operation was aborted.', 'AbortError')
            );
          });
          controller.abort();
        })
    );

    await handleActivityCommand({
      follow: true,
      signal: controller.signal,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('pages through cursor during --follow polls until a seen ID is reached', async () => {
    const itemA: ActivityItem = {
      id: 'item-a',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:20:00.000Z',
      target: 'https://example.com/a',
    };
    const itemB: ActivityItem = {
      id: 'item-b',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:21:00.000Z',
      target: 'https://example.com/b',
    };
    const itemC: ActivityItem = {
      id: 'item-c',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:22:00.000Z',
      target: 'https://example.com/c',
    };
    const itemD: ActivityItem = {
      id: 'item-d',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:23:00.000Z',
      target: 'https://example.com/d',
    };

    mockFetch
      // Initial snapshot
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemA],
          cursor: 'older-cursor',
          has_more: true,
        }),
      })
      // Poll page 1 (newest unseen items, has_more: true)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemD, itemC],
          cursor: 'poll-cursor-2',
          has_more: true,
        }),
      })
      // Poll page 2 (remaining unseen item + seen itemA)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemB, itemA],
          cursor: 'poll-cursor-3',
          has_more: true,
        }),
      });

    const controller = new AbortController();
    let sleepCount = 0;
    const fakeSleep = vi.fn(async () => {
      sleepCount += 1;
      if (sleepCount >= 2) controller.abort();
    });

    await handleActivityCommand({
      follow: true,
      jsonl: true,
      signal: controller.signal,
      sleep: fakeSleep,
    });

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[1][0]).not.toContain('cursor=');
    expect(mockFetch.mock.calls[2][0]).toContain('cursor=poll-cursor-2');

    const emittedIds = stdoutText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).id);
    expect(emittedIds).toEqual(['item-a', 'item-b', 'item-c', 'item-d']);
  });

  it('retries incomplete multi-page --follow poll on transient error without dropping items', async () => {
    const itemA: ActivityItem = {
      id: 'item-a',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:20:00.000Z',
      target: 'https://example.com/a',
    };
    const itemB: ActivityItem = {
      id: 'item-b',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:21:00.000Z',
      target: 'https://example.com/b',
    };
    const itemC: ActivityItem = {
      id: 'item-c',
      endpoint: 'scrape',
      api_version: 'v2',
      created_at: '2026-12-18T14:22:00.000Z',
      target: 'https://example.com/c',
    };

    mockFetch
      // Initial snapshot
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemA],
          cursor: null,
          has_more: false,
        }),
      })
      // Poll 1 page 1 succeeds
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemC],
          cursor: 'c2',
          has_more: true,
        }),
      })
      // Poll 1 page 2 fails transiently
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => null,
      })
      // Poll 2 page 1 retries cleanly
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemC],
          cursor: 'c2',
          has_more: true,
        }),
      })
      // Poll 2 page 2 succeeds and reaches itemA
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: [itemB, itemA],
          cursor: null,
          has_more: false,
        }),
      });

    const controller = new AbortController();
    let sleepCount = 0;
    const fakeSleep = vi.fn(async () => {
      sleepCount += 1;
      if (sleepCount >= 3) controller.abort();
    });

    await handleActivityCommand({
      follow: true,
      jsonl: true,
      signal: controller.signal,
      sleep: fakeSleep,
    });

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Warning:',
      'HTTP 503: Service Unavailable'
    );
    const emittedIds = stdoutText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).id);
    expect(emittedIds).toEqual(['item-a', 'item-b', 'item-c']);
  });
});
