/**
 * Tests for credit-usage command
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  executeCreditUsage,
  executeCreditUsageHistorical,
  formatHistoricalReadable,
  handleCreditUsageCommand,
  isHistoricalCreditUsageOptions,
} from '../../commands/credit-usage';
import {
  initializeConfig,
  resetConfig,
  updateConfig,
} from '../../utils/config';
import { setupTest, teardownTest } from '../utils/mock-client';

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch as any;

describe('executeCreditUsage', () => {
  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  afterEach(() => {
    teardownTest();
    vi.clearAllMocks();
  });

  it.each([
    [1109895, 'Remaining Credits: 1,109,895\nPlan Credits: 100,000\n'],
    [
      100000,
      'Remaining Credits: 100,000\nPlan Credits: 100,000\nUsed Credits: 0 (0.0%)\n',
    ],
    [
      25000,
      'Remaining Credits: 25,000\nPlan Credits: 100,000\nUsed Credits: 75,000 (75.0%)\n',
    ],
  ])(
    'formats a remaining balance of %i without negative usage',
    async (remainingCredits, expected) => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          data: {
            remainingCredits,
            planCredits: 100000,
            billingPeriodStart: null,
            billingPeriodEnd: null,
          },
        }),
      });
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        await handleCreditUsageCommand();
        expect(stdout).toHaveBeenCalledWith(expected);
      } finally {
        stdout.mockRestore();
      }
    }
  );

  describe('API call generation', () => {
    it('should make GET request to correct endpoint', async () => {
      const mockResponse = {
        remainingCredits: 1000,
        planCredits: 5000,
        billingPeriodStart: '2024-01-01',
        billingPeriodEnd: '2024-01-31',
      };

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: mockResponse }),
      });

      await executeCreditUsage();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage',
        {
          method: 'GET',
          headers: {
            Authorization: 'Bearer test-api-key',
            'Content-Type': 'application/json',
          },
        }
      );
    });

    it('should use custom API URL when provided', async () => {
      initializeConfig({
        apiKey: 'test-api-key',
        apiUrl: 'https://custom-api.example.com',
      });

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { remainingCredits: 1000 } }),
      });

      await executeCreditUsage();

      expect(mockFetch).toHaveBeenCalledWith(
        'https://custom-api.example.com/v2/team/credit-usage',
        expect.any(Object)
      );
    });

    it('should handle API URL with trailing slash', async () => {
      initializeConfig({
        apiKey: 'test-api-key',
        apiUrl: 'https://api.firecrawl.dev/',
      });

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { remainingCredits: 1000 } }),
      });

      await executeCreditUsage();

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage',
        expect.any(Object)
      );
    });

    it('should include API key from options when provided', async () => {
      initializeConfig({
        apiKey: 'config-api-key',
        apiUrl: 'https://api.firecrawl.dev',
      });

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { remainingCredits: 1000 } }),
      });

      await executeCreditUsage({ apiKey: 'option-api-key' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer option-api-key',
          }),
        })
      );
    });

    it('should use apiUrl from options when provided', async () => {
      initializeConfig({
        apiKey: 'test-api-key',
        apiUrl: 'https://api.firecrawl.dev',
      });

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { remainingCredits: 1000 } }),
      });

      await executeCreditUsage({ apiUrl: 'http://localhost:3002' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3002/v2/team/credit-usage',
        expect.any(Object)
      );
    });

    it('should use both apiKey and apiUrl from options when provided', async () => {
      initializeConfig({
        apiKey: 'config-api-key',
        apiUrl: 'https://api.firecrawl.dev',
      });

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { remainingCredits: 1000 } }),
      });

      await executeCreditUsage({
        apiKey: 'option-api-key',
        apiUrl: 'http://localhost:3002',
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3002/v2/team/credit-usage',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer option-api-key',
          }),
        })
      );
    });
  });

  describe('Response handling', () => {
    it('should return success result with credit data', async () => {
      const mockData = {
        remainingCredits: 1000,
        planCredits: 5000,
        billingPeriodStart: '2024-01-01T00:00:00Z',
        billingPeriodEnd: '2024-01-31T23:59:59Z',
      };

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: mockData }),
      });

      const result = await executeCreditUsage();

      expect(result).toEqual({
        success: true,
        data: mockData,
      });
    });

    it('should handle response with direct data (not nested)', async () => {
      const mockData = {
        remainingCredits: 500,
        planCredits: 2000,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => mockData,
      });

      const result = await executeCreditUsage();

      expect(result).toEqual({
        success: true,
        data: mockData,
      });
    });

    it('should handle HTTP error responses', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ error: 'Invalid API key' }),
      });

      const result = await executeCreditUsage();

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid API key');
    });

    it('should handle HTTP error without error message', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({}),
      });

      const result = await executeCreditUsage();

      expect(result.success).toBe(false);
      expect(result.error).toBe('HTTP 500: Internal Server Error');
    });

    it('should handle network errors', async () => {
      mockFetch.mockRejectedValue(new Error('Network error'));

      const result = await executeCreditUsage();

      expect(result.success).toBe(false);
      expect(result.error).toBe('Network error');
    });

    it('should handle invalid JSON responses', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw new Error('Invalid JSON');
        },
      });

      const result = await executeCreditUsage();

      expect(result.success).toBe(false);
      expect(result.error).toBe('HTTP 500: Internal Server Error');
    });
  });

  describe('Data extraction', () => {
    it('should extract all required fields from response', async () => {
      const mockData = {
        remainingCredits: 1000,
        planCredits: 5000,
        billingPeriodStart: '2024-01-01',
        billingPeriodEnd: '2024-01-31',
      };

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: mockData }),
      });

      const result = await executeCreditUsage();

      expect(result.data).toHaveProperty('remainingCredits', 1000);
      expect(result.data).toHaveProperty('planCredits', 5000);
      expect(result.data).toHaveProperty('billingPeriodStart', '2024-01-01');
      expect(result.data).toHaveProperty('billingPeriodEnd', '2024-01-31');
    });

    it('should handle null billing period dates', async () => {
      const mockData = {
        remainingCredits: 1000,
        planCredits: 5000,
        billingPeriodStart: null,
        billingPeriodEnd: null,
      };

      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ data: mockData }),
      });

      const result = await executeCreditUsage();

      expect(result.data?.billingPeriodStart).toBeNull();
      expect(result.data?.billingPeriodEnd).toBeNull();
    });
  });
});

describe('isHistoricalCreditUsageOptions', () => {
  it('returns false when no historical options are provided', () => {
    expect(isHistoricalCreditUsageOptions()).toBe(false);
    expect(isHistoricalCreditUsageOptions({ json: true, pretty: true })).toBe(
      false
    );
  });

  it.each([
    [{ historical: true }],
    [{ bin: 'month' as const }],
    [{ bin: 'day' as const }],
    [{ byEndpoint: true }],
    [{ byApiKey: true }],
  ])('returns true for %j', (options) => {
    expect(isHistoricalCreditUsageOptions(options)).toBe(true);
  });
});

describe('executeCreditUsageHistorical', () => {
  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  afterEach(() => {
    teardownTest();
    vi.clearAllMocks();
  });

  describe('request generation and option validation', () => {
    it('calls GET /v2/team/credit-usage/historical with no query params by default', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: '2026-12-01T00:00:00.000Z',
              creditsUsed: 1200,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({ historical: true });

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage/historical',
        {
          method: 'GET',
          headers: {
            Authorization: 'Bearer test-api-key',
            'Content-Type': 'application/json',
          },
        }
      );
    });

    it('sends bin=day when daily periods are requested', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          bin: 'day',
          periods: [],
        }),
      });

      const result = await executeCreditUsageHistorical({ bin: 'day' });

      expect(result).toEqual({
        success: true,
        data: { bin: 'day', periods: [] },
      });
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage/historical?bin=day',
        expect.any(Object)
      );
    });

    it('sends byEndpoint=true and bin=month when --by-endpoint is requested', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          bin: 'month',
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: null,
              endpoint: 'scrape',
              creditsUsed: 420,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({ byEndpoint: true });

      expect(result).toEqual({
        success: true,
        data: {
          bin: 'month',
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: null,
              endpoint: 'scrape',
              creditsUsed: 420,
            },
          ],
        },
      });
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage/historical?byEndpoint=true&bin=month',
        expect.any(Object)
      );
    });

    it('sends byEndpoint=true and bin=day when combined', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          bin: 'day',
          periods: [],
        }),
      });

      await executeCreditUsageHistorical({ byEndpoint: true, bin: 'day' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage/historical?byEndpoint=true&bin=day',
        expect.any(Object)
      );
    });

    it('sends byApiKey=true without bin when only --by-api-key is requested', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: null,
              apiKey: 'Default',
              creditsUsed: 500,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({ byApiKey: true });

      expect(result.success).toBe(true);
      expect(result.data?.periods[0]).toEqual({
        startDate: '2026-11-01T00:00:00.000Z',
        endDate: null,
        apiKey: 'Default',
        creditsUsed: 500,
      });
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage/historical?byApiKey=true',
        expect.any(Object)
      );
    });

    it('sends byApiKey=true and bin=day when combined', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          bin: 'day',
          periods: [],
        }),
      });

      await executeCreditUsageHistorical({ byApiKey: true, bin: 'day' });

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/v2/team/credit-usage/historical?byApiKey=true&bin=day',
        expect.any(Object)
      );
    });

    it('rejects combining --by-endpoint and --by-api-key without making a request', async () => {
      const result = await executeCreditUsageHistorical({
        byEndpoint: true,
        byApiKey: true,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        'Options --by-endpoint and --by-api-key cannot be combined.'
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects an invalid --bin value without making a request', async () => {
      const result = await executeCreditUsageHistorical({
        bin: 'week' as any,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        'Invalid --bin value "week". Must be "month" or "day".'
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('supports custom apiUrl and apiKey options and strips trailing slash', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, periods: [] }),
      });

      await executeCreditUsageHistorical({
        historical: true,
        apiKey: 'override-key',
        apiUrl: 'http://localhost:3002/',
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3002/v2/team/credit-usage/historical',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer override-key',
          }),
        })
      );
    });

    it('omits Authorization header when using a custom API URL without an API key', async () => {
      resetConfig();
      updateConfig({
        apiKey: undefined,
        apiUrl: 'http://localhost:3002',
      });
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, periods: [] }),
      });

      const result = await executeCreditUsageHistorical({ historical: true });

      expect(result.success).toBe(true);
      const headers = mockFetch.mock.calls[0][1].headers;
      expect(headers).not.toHaveProperty('Authorization');
    });
  });

  describe('response handling and fallback notices', () => {
    it('adds a notice when daily periods are requested from an API that does not echo bin', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: null,
              apiKey: 'Default',
              creditsUsed: 900,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({
        bin: 'day',
        byApiKey: true,
      });

      expect(result.success).toBe(true);
      expect(result.data?.bin).toBeUndefined();
      expect(result.data?.notice).toBe(
        'This API does not support daily periods yet, so these periods are calendar-month totals per API key.'
      );
    });

    it('adds a notice when --by-endpoint is ignored even if the API echoes bin', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          bin: 'day',
          periods: [
            {
              startDate: '2026-12-18T00:00:00.000Z',
              endDate: null,
              creditsUsed: 300,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({
        bin: 'day',
        byEndpoint: true,
      });

      expect(result.success).toBe(true);
      expect(result.data?.notice).toBe(
        'This API does not support the endpoint split yet, so these periods are daily totals.'
      );
    });

    it('adds a notice when --by-api-key is ignored on non-empty periods', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: null,
              creditsUsed: 900,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({
        byApiKey: true,
      });

      expect(result.success).toBe(true);
      expect(result.data?.notice).toBe(
        'This API does not support the API key split yet, so these periods are calendar-month totals.'
      );
    });

    it('fails when the response omits the periods array', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true }),
      });

      const result = await executeCreditUsageHistorical({ historical: true });

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        'Unexpected historical credit usage response: missing periods array.'
      );
    });

    it('fails when a period is missing numeric creditsUsed and totalCredits', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [
            {
              startDate: '2026-11-01T00:00:00.000Z',
              endDate: null,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({ historical: true });

      expect(result.success).toBe(false);
      expect(result.error).toBe(
        'Unexpected historical credit usage response: period is missing numeric creditsUsed.'
      );
    });

    it('adds a combined notice when both byEndpoint and bin=day are unsupported', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [],
        }),
      });

      const result = await executeCreditUsageHistorical({
        bin: 'day',
        byEndpoint: true,
      });

      expect(result.success).toBe(true);
      expect(result.data?.notice).toBe(
        'This API does not support the endpoint split and daily periods yet, so these periods are calendar-month totals.'
      );
    });

    it('does not add a notice when only bin=month is requested and API omits bin', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [],
        }),
      });

      const result = await executeCreditUsageHistorical({ bin: 'month' });

      expect(result.success).toBe(true);
      expect(result.data?.notice).toBeUndefined();
    });

    it('preserves a server-supplied notice', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [],
          notice: 'Custom server notice.',
        }),
      });

      const result = await executeCreditUsageHistorical({ bin: 'day' });

      expect(result.success).toBe(true);
      expect(result.data?.notice).toBe('Custom server notice.');
    });

    it('falls back to totalCredits when creditsUsed is absent', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          periods: [
            {
              startDate: '2025-01-01T00:00:00Z',
              endDate: '2025-01-31T23:59:59Z',
              totalCredits: 750,
            },
          ],
        }),
      });

      const result = await executeCreditUsageHistorical({ historical: true });

      expect(result.success).toBe(true);
      expect(result.data?.periods[0].creditsUsed).toBe(750);
    });

    it('handles HTTP errors and success:false responses', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({
          error: 'byApiKey and byEndpoint cannot be combined.',
        }),
      });

      const err1 = await executeCreditUsageHistorical({ historical: true });
      expect(err1.success).toBe(false);
      expect(err1.error).toBe('byApiKey and byEndpoint cannot be combined.');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: false, error: 'Backend unavailable' }),
      });

      const err2 = await executeCreditUsageHistorical({ historical: true });
      expect(err2.success).toBe(false);
      expect(err2.error).toBe('Backend unavailable');

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => null,
      });

      const err3 = await executeCreditUsageHistorical({ historical: true });
      expect(err3.success).toBe(false);
      expect(err3.error).toBe('HTTP 502: Bad Gateway');
    });
  });
});

describe('formatHistoricalReadable', () => {
  it('formats monthly periods in UTC with aligned total', () => {
    const output = formatHistoricalReadable({
      periods: [
        {
          startDate: '2026-10-01T00:00:00.000Z',
          endDate: '2026-11-01T00:00:00.000Z',
          creditsUsed: 1250,
        },
        {
          startDate: '2026-11-01T00:00:00.000Z',
          endDate: null,
          creditsUsed: 340,
        },
      ],
    });

    expect(output).toBe(
      [
        'Historical Credit Usage (Monthly)',
        '',
        'Period   Credits Used',
        '-------  ------------',
        '2026-10         1,250',
        '2026-11           340',
        '-------  ------------',
        'Total           1,590',
        '',
      ].join('\n')
    );
  });

  it('formats daily UTC periods split by endpoint', () => {
    const output = formatHistoricalReadable({
      bin: 'day',
      periods: [
        {
          startDate: '2026-12-17T00:00:00.000Z',
          endDate: '2026-12-18T00:00:00.000Z',
          endpoint: 'scrape',
          creditsUsed: 310,
        },
        {
          startDate: '2026-12-18T00:00:00.000Z',
          endDate: null,
          endpoint: 'search',
          creditsUsed: 90,
        },
      ],
    });

    expect(output).toBe(
      [
        'Historical Credit Usage (Daily, UTC, by Endpoint)',
        '',
        'Period      Endpoint  Credits Used',
        '----------  --------  ------------',
        '2026-12-17  scrape             310',
        '2026-12-18  search              90',
        '----------  --------  ------------',
        'Total                          400',
        '',
      ].join('\n')
    );
  });

  it('formats periods split by API key and custom date ranges', () => {
    const output = formatHistoricalReadable({
      periods: [
        {
          startDate: '2026-10-15T00:00:00.000Z',
          endDate: '2026-11-15T00:00:00.000Z',
          apiKey: 'CI Key',
          creditsUsed: 500,
        },
        {
          startDate: '2026-11-15T00:00:00.000Z',
          endDate: null,
          apiKey: 'Default',
          creditsUsed: 250,
        },
      ],
    });

    expect(output).toContain('Historical Credit Usage (Monthly, by API Key)');
    expect(output).toContain('2026-10-15 - 2026-11-15');
    expect(output).toContain('2026-11-15 - present');
    expect(output).toContain('CI Key');
    expect(output).toContain('Default');
    expect(output).toContain('750');
  });

  it('preserves full-month end-of-month ranges as YYYY-MM but shows partial-month ranges explicitly', () => {
    const output = formatHistoricalReadable({
      periods: [
        {
          startDate: '2025-01-01T00:00:00.000Z',
          endDate: '2025-01-31T23:59:59.000Z',
          creditsUsed: 800,
        },
        {
          startDate: '2026-10-01T00:00:00.000Z',
          endDate: '2026-10-15T00:00:00.000Z',
          creditsUsed: 300,
        },
      ],
    });

    expect(output).toContain('2025-01');
    expect(output).not.toContain('2025-01-01 - 2025-01-31');
    expect(output).toContain('2026-10-01 - 2026-10-15');
  });

  it('renders notice and empty state cleanly', () => {
    const output = formatHistoricalReadable({
      periods: [],
      notice: 'Daily periods are not available yet.',
    });

    expect(output).toBe(
      [
        'Historical Credit Usage (Monthly)',
        '',
        'Notice: Daily periods are not available yet.',
        '',
        'No historical credit usage found.',
        '',
      ].join('\n')
    );
  });
});

describe('handleCreditUsageCommand (historical)', () => {
  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  afterEach(() => {
    teardownTest();
    vi.clearAllMocks();
  });

  it('outputs historical JSON matching the API shape', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        bin: 'day',
        periods: [
          {
            startDate: '2026-12-18T00:00:00.000Z',
            endDate: null,
            endpoint: 'scrape',
            creditsUsed: 42,
          },
        ],
      }),
    });

    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await handleCreditUsageCommand({
        bin: 'day',
        byEndpoint: true,
        json: true,
        pretty: true,
      });

      expect(stdout).toHaveBeenCalledTimes(1);
      const printed = String(stdout.mock.calls[0][0]);
      expect(JSON.parse(printed)).toEqual({
        success: true,
        bin: 'day',
        periods: [
          {
            startDate: '2026-12-18T00:00:00.000Z',
            endDate: null,
            endpoint: 'scrape',
            creditsUsed: 42,
          },
        ],
      });
    } finally {
      stdout.mockRestore();
    }
  });

  it('writes historical output to a file when --output is set', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        periods: [
          {
            startDate: '2026-12-01T00:00:00.000Z',
            endDate: null,
            creditsUsed: 100,
          },
        ],
      }),
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-credit-history-'));
    const outFile = path.join(tmpDir, 'history.json');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handleCreditUsageCommand({
        historical: true,
        json: true,
        output: outFile,
      });

      const saved = JSON.parse(fs.readFileSync(outFile, 'utf-8'));
      expect(saved).toEqual({
        success: true,
        periods: [
          {
            startDate: '2026-12-01T00:00:00.000Z',
            endDate: null,
            creditsUsed: 100,
          },
        ],
      });
    } finally {
      stderr.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exits 1 and logs error when mutually exclusive flags are passed', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('EXIT_1');
    }) as never);

    try {
      await expect(
        handleCreditUsageCommand({
          byEndpoint: true,
          byApiKey: true,
        })
      ).rejects.toThrow('EXIT_1');

      expect(stderr).toHaveBeenCalledWith(
        'Error:',
        'Options --by-endpoint and --by-api-key cannot be combined.'
      );
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      stderr.mockRestore();
      exit.mockRestore();
    }
  });
});
