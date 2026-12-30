/**
 * Tests for scrape command
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  executeScrape,
  handleAllScrapeCommand,
  handleMultiScrapeCommand,
  handleScrapeCommand,
  resolveScrapeFormats,
} from '../../commands/scrape';
import { executeMap } from '../../commands/map';
import { getStatus } from '../../commands/status';
import { getClient, isKeylessMode, keylessRequest } from '../../utils/client';
import { initializeConfig } from '../../utils/config';
import { setupTest, teardownTest } from '../utils/mock-client';
import { resetSiteProviderHints } from '../../utils/alexandria-hint';

// Mock the Firecrawl client module
vi.mock('../../utils/client', async () => {
  const actual = await vi.importActual('../../utils/client');
  return {
    ...actual,
    getClient: vi.fn(),
    isKeylessMode: vi.fn(() => false),
    keylessRequest: vi.fn(),
  };
});

vi.mock('../../commands/map', () => ({
  executeMap: vi.fn(),
}));

vi.mock('../../commands/status', () => ({
  getStatus: vi.fn(),
}));

const resolveResponse = (skills: Array<{ id: string }>) =>
  new Response(JSON.stringify({ skills }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('executeScrape', () => {
  let mockClient: any;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setupTest();
    resetSiteProviderHints();
    vi.mocked(isKeylessMode).mockReturnValue(false);
    fetchMock = vi.fn(async () => resolveResponse([]));
    vi.stubGlobal('fetch', fetchMock);
    // Initialize config with test API key
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });

    // Create mock client
    mockClient = {
      scrape: vi.fn(),
    };

    // Mock getClient to return our mock
    vi.mocked(getClient).mockReturnValue(mockClient as any);
  });

  afterEach(() => {
    teardownTest();
    resetSiteProviderHints();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('Alexandria site hint', () => {
    it('looks up the page host and prints a hint when a provider covers it', async () => {
      fetchMock.mockResolvedValue(resolveResponse([{ id: 'fred' }]));
      mockClient.scrape.mockResolvedValue({ markdown: '# Series' });
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      const result = await executeScrape({
        url: 'https://fred.stlouisfed.org/series/CPIAUCSL?x=1',
      });

      expect(result.success).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.firecrawl.dev/exchange/skills/resolve');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        urls: ['https://fred.stlouisfed.org/'],
      });
      expect((init.headers as Record<string, string>).Authorization).toBe(
        'Bearer test-api-key'
      );
      const output = stderr.mock.calls.map(([text]) => String(text)).join('');
      expect(output).toContain(
        'Alexandria has a structured-data provider for fred.stlouisfed.org (fred).'
      );
      expect(output).toContain('firecrawl list fred');
      expect(output).toContain('firecrawl scrape fred/<capability>');
    });

    it('prints the hint once per host and looks the host up once', async () => {
      fetchMock.mockResolvedValue(resolveResponse([{ id: 'fred' }]));
      mockClient.scrape.mockResolvedValue({ markdown: '# Series' });
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      await executeScrape({ url: 'https://fred.stlouisfed.org/a' });
      await executeScrape({ url: 'https://fred.stlouisfed.org/b' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const hints = stderr.mock.calls.filter(([text]) =>
        String(text).startsWith('Alexandria has')
      );
      expect(hints).toHaveLength(1);
    });

    it('prints nothing when no provider matches or the lookup fails', async () => {
      mockClient.scrape.mockResolvedValue({ markdown: '# Page' });
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      await executeScrape({ url: 'https://example.com' });
      fetchMock.mockResolvedValue(new Response('nope', { status: 503 }));
      await executeScrape({ url: 'https://example.org' });
      fetchMock.mockRejectedValue(new Error('offline'));
      const result = await executeScrape({ url: 'https://example.net' });

      expect(result.success).toBe(true);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).startsWith('Alexandria has')
        )
      ).toBe(false);
    });

    it('skips the lookup with --domain-tools, lockdown, keyless mode or a self-hosted API', async () => {
      mockClient.scrape.mockResolvedValue({ markdown: '# Page' });

      await executeScrape({ url: 'https://example.com', domainTools: true });
      await executeScrape({ url: 'https://example.com', lockdown: true });
      await executeScrape({
        url: 'https://example.com',
        apiUrl: 'http://localhost:3002',
      });
      vi.mocked(isKeylessMode).mockReturnValue(true);
      vi.mocked(keylessRequest).mockResolvedValueOnce({
        data: { markdown: '# Page' },
      });
      await executeScrape({ url: 'https://example.com' });

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('looks up the cloud API given with a trailing slash', async () => {
      mockClient.scrape.mockResolvedValue({ markdown: '# Page' });

      await executeScrape({
        url: 'https://example.com',
        apiUrl: 'https://api.firecrawl.dev/',
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.firecrawl.dev/exchange/skills/resolve',
        expect.anything()
      );
    });

    it('keeps the hint for a concurrent same-host scrape when another fails', async () => {
      let answer: (response: Response) => void = () => {};
      fetchMock.mockImplementation(
        () => new Promise<Response>((resolve) => (answer = resolve))
      );
      let failScrape: (error: Error) => void = () => {};
      mockClient.scrape
        .mockImplementationOnce(
          () => new Promise((_resolve, reject) => (failScrape = reject))
        )
        .mockResolvedValueOnce({ markdown: '# Series' });
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      const failing = executeScrape({ url: 'https://fred.stlouisfed.org/a' });
      const succeeding = executeScrape({
        url: 'https://fred.stlouisfed.org/b',
      });
      failScrape(new Error('boom'));
      expect((await failing).success).toBe(false);
      answer(resolveResponse([{ id: 'fred' }]));
      expect((await succeeding).success).toBe(true);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        stderr.mock.calls.some(([text]) =>
          String(text).startsWith('Alexandria has')
        )
      ).toBe(true);
    });

    it('aborts a late lookup instead of waiting for it', async () => {
      let signal: AbortSignal | undefined;
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            signal = init.signal as AbortSignal;
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            );
          })
      );
      mockClient.scrape.mockResolvedValue({ markdown: '# Page' });

      const started = Date.now();
      const result = await executeScrape({ url: 'https://example.com' });

      expect(result.success).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(signal?.aborted).toBe(true);
    });
  });

  describe('API call generation', () => {
    it('should call scrape with correct URL and default markdown format', async () => {
      const mockResponse = { markdown: '# Test Content' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
      });

      expect(mockClient.scrape).toHaveBeenCalledTimes(1);
      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
      });
    });

    it('forwards the PDF page cap without changing formats', async () => {
      mockClient.scrape.mockResolvedValue({ markdown: 'First pages' });
      await executeScrape({
        url: 'https://example.com/report.pdf',
        maxPages: 5,
      });
      expect(mockClient.scrape).toHaveBeenCalledWith(
        'https://example.com/report.pdf',
        {
          formats: ['markdown'],
          integration: 'cli',
          parsers: [{ type: 'pdf', maxPages: 5 }],
        }
      );
    });

    it('forwards the PDF page cap in keyless requests', async () => {
      vi.mocked(isKeylessMode).mockReturnValueOnce(true);
      vi.mocked(keylessRequest).mockResolvedValueOnce({
        data: { markdown: 'First page' },
      });
      await executeScrape({
        url: 'https://example.com/report.pdf',
        maxPages: 1,
      });
      expect(keylessRequest).toHaveBeenCalledWith('/v2/scrape', {
        url: 'https://example.com/report.pdf',
        formats: ['markdown'],
        integration: 'cli',
        parsers: [{ type: 'pdf', maxPages: 1 }],
      });
      expect(mockClient.scrape).not.toHaveBeenCalled();
    });

    it('should pass apiUrl to getClient when provided', async () => {
      const mockResponse = { markdown: '# Test Content' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        apiUrl: 'http://localhost:3002',
      });

      expect(getClient).toHaveBeenCalledWith({
        apiKey: undefined,
        apiUrl: 'http://localhost:3002',
      });
    });

    it('should pass both apiKey and apiUrl to getClient when provided', async () => {
      const mockResponse = { markdown: '# Test Content' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        apiKey: 'fc-custom-key',
        apiUrl: 'http://localhost:3002',
      });

      expect(getClient).toHaveBeenCalledWith({
        apiKey: 'fc-custom-key',
        apiUrl: 'http://localhost:3002',
      });
    });

    it('should call scrape with specified format', async () => {
      const mockResponse = { html: '<html>...</html>' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        formats: ['html'],
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['html'],
        integration: 'cli',
      });
    });

    it('should call scrape with summary format when summary option is true', async () => {
      const mockResponse = { summary: 'This is a summary of the page.' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        formats: ['summary'],
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['summary'],
        integration: 'cli',
      });
    });

    it('should include screenshot format when screenshot option is true', async () => {
      const mockResponse = {
        markdown: '# Test',
        screenshot: 'base64image...',
      };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        screenshot: true,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['screenshot'],
        integration: 'cli',
      });
    });

    it('should include screenshot format alongside other formats', async () => {
      const mockResponse = {
        markdown: '# Test',
        screenshot: 'base64image...',
      };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        formats: ['markdown'],
        screenshot: true,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown', 'screenshot'],
        integration: 'cli',
      });
    });

    it('should include onlyMainContent parameter when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        onlyMainContent: true,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        onlyMainContent: true,
      });
    });

    it('should include waitFor parameter when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        waitFor: 2000,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        waitFor: 2000,
      });
    });

    it('should include includeTags parameter when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        includeTags: ['article', 'main'],
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        includeTags: ['article', 'main'],
      });
    });

    it('should include excludeTags parameter when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        excludeTags: ['nav', 'footer'],
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        excludeTags: ['nav', 'footer'],
      });
    });

    it('should combine all parameters correctly', async () => {
      const mockResponse = { markdown: '# Test', screenshot: 'base64...' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        formats: ['markdown'],
        screenshot: true,
        onlyMainContent: true,
        waitFor: 3000,
        includeTags: ['article'],
        excludeTags: ['nav'],
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown', 'screenshot'],
        integration: 'cli',
        onlyMainContent: true,
        waitFor: 3000,
        includeTags: ['article'],
        excludeTags: ['nav'],
      });
    });

    it('should include maxAge parameter when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        maxAge: 3600,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        maxAge: 3600,
      });
    });

    it('should include location parameter with country and languages', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        location: { country: 'US', languages: ['en'] },
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        location: { country: 'US', languages: ['en'] },
      });
    });

    it('should include location parameter with only country', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        location: { country: 'DE' },
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        location: { country: 'DE' },
      });
    });

    it('should include location parameter with only languages', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        location: { languages: ['en', 'es'] },
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        location: { languages: ['en', 'es'] },
      });
    });

    it('should include schema in json format when provided', async () => {
      const mockResponse = { json: { title: 'Example Domain' } };
      const schema = {
        type: 'object',
        properties: {
          title: { type: 'string' },
        },
        required: ['title'],
      };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        formats: ['json'],
        schema,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: [{ type: 'json', schema }],
        integration: 'cli',
      });
    });

    it('should include actions and proxy when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      const actions = [{ type: 'wait', milliseconds: 100 }];
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        actions,
        proxy: 'basic',
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        actions,
        proxy: 'basic',
      });
    });

    it('should include redactPII when provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
        redactPII: true,
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
        redactPII: true,
      });
    });

    it('should not include location parameter when not provided', async () => {
      const mockResponse = { markdown: '# Test' };
      mockClient.scrape.mockResolvedValue(mockResponse);

      await executeScrape({
        url: 'https://example.com',
      });

      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown'],
        integration: 'cli',
      });
    });
  });

  describe('Response handling', () => {
    it('should return success result with data when scrape succeeds', async () => {
      const mockResponse = {
        markdown: '# Test Content',
        url: 'https://example.com',
      };
      mockClient.scrape.mockResolvedValue(mockResponse);

      const result = await executeScrape({
        url: 'https://example.com',
      });

      expect(result).toEqual({
        success: true,
        data: mockResponse,
      });
    });

    it('should handle complex response data', async () => {
      const mockResponse = {
        markdown: '# Test',
        html: '<html>...</html>',
        screenshot: 'base64image...',
        metadata: {
          title: 'Test Page',
          description: 'Test description',
        },
      };
      mockClient.scrape.mockResolvedValue(mockResponse);

      const result = await executeScrape({
        url: 'https://example.com',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockResponse);
    });

    it('should return error result when scrape fails', async () => {
      const errorMessage = 'API Error: Invalid URL';
      mockClient.scrape.mockRejectedValue(new Error(errorMessage));

      const result = await executeScrape({
        url: 'https://example.com',
      });

      expect(result).toEqual({
        success: false,
        error: errorMessage,
      });
    });

    it('should handle non-Error exceptions', async () => {
      mockClient.scrape.mockRejectedValue('String error');

      const result = await executeScrape({
        url: 'https://example.com',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unknown error occurred');
    });
  });

  describe('Type safety', () => {
    it('should accept valid ScrapeFormat types', async () => {
      const formatList: Array<'markdown' | 'html' | 'rawHtml' | 'links'> = [
        'markdown',
        'html',
        'rawHtml',
        'links',
      ];

      for (const format of formatList) {
        mockClient.scrape.mockResolvedValue({ [format]: 'test' });
        const result = await executeScrape({
          url: 'https://example.com',
          formats: [format],
        });
        expect(result.success).toBe(true);
      }
    });

    it('should accept multiple formats', async () => {
      mockClient.scrape.mockResolvedValue({
        markdown: '# Test',
        links: ['http://a.com'],
        images: ['http://img.com/a.png'],
      });

      const result = await executeScrape({
        url: 'https://example.com',
        formats: ['markdown', 'links', 'images'],
      });

      expect(result.success).toBe(true);
      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['markdown', 'links', 'images'],
        integration: 'cli',
      });
    });
  });

  describe('network, parse, contacts, and linksWithText formats', () => {
    it('sends emails and phoneNumbers formats', async () => {
      mockClient.scrape.mockResolvedValue({
        emails: ['team@example.com'],
        phoneNumbers: ['+1-555-0100'],
      });

      const result = await executeScrape({
        url: 'https://example.com',
        formats: ['emails', 'phoneNumbers'],
      });

      expect(result.success).toBe(true);
      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: ['emails', 'phoneNumbers'],
        integration: 'cli',
      });
    });

    it('adds network format object automatically when networkUrls is provided', async () => {
      mockClient.scrape.mockResolvedValue({ network: [] });

      const result = await executeScrape({
        url: 'https://example.com',
        networkUrls: ['https://api.example.com/*', '*://cdn.example.com/*'],
      });

      expect(result.success).toBe(true);
      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: [
          {
            type: 'network',
            urls: ['https://api.example.com/*', '*://cdn.example.com/*'],
          },
        ],
        integration: 'cli',
      });
    });

    it('replaces explicit network format in place and appends when combined with other formats', async () => {
      mockClient.scrape.mockResolvedValue({ markdown: '# Test', network: [] });

      await executeScrape({
        url: 'https://example.com',
        formats: ['network', 'markdown'],
        networkUrls: ['https://api.example.com/*'],
      });

      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: [
            { type: 'network', urls: ['https://api.example.com/*'] },
            'markdown',
          ],
          integration: 'cli',
        }
      );

      await executeScrape({
        url: 'https://example.com',
        formats: ['markdown'],
        networkUrls: ['https://api.example.com/*'],
      });

      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: [
            'markdown',
            { type: 'network', urls: ['https://api.example.com/*'] },
          ],
          integration: 'cli',
        }
      );
    });

    it('fails with a clear usage error when network format is requested without networkUrls', async () => {
      const result = await executeScrape({
        url: 'https://example.com',
        formats: ['network'],
      });

      expect(result).toEqual({
        success: false,
        error: 'The network format requires --network-urls <urls>',
      });
      expect(mockClient.scrape).not.toHaveBeenCalled();
    });

    it('fails with a clear error on invalid networkUrls', async () => {
      const result = await executeScrape({
        url: 'https://example.com',
        networkUrls: ['not-a-glob'],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid network URL pattern');
      expect(mockClient.scrape).not.toHaveBeenCalled();
    });

    it('adds parse format object automatically when parseRules is provided', async () => {
      const rules = {
        title: 'h1',
        items: {
          selector: '.card',
          type: 'list',
          output: { name: 'h2', href: 'a@href' },
        },
      };
      mockClient.scrape.mockResolvedValue({
        parsed: { title: 'Hi', items: [] },
      });

      const result = await executeScrape({
        url: 'https://example.com',
        parseRules: rules,
      });

      expect(result.success).toBe(true);
      expect(mockClient.scrape).toHaveBeenCalledWith('https://example.com', {
        formats: [{ type: 'parse', rules }],
        integration: 'cli',
      });
    });

    it('replaces explicit parse format in place and appends when combined with markdown', async () => {
      const rules = { title: 'h1' };
      mockClient.scrape.mockResolvedValue({
        markdown: '# Hi',
        parsed: { title: 'Hi' },
      });

      await executeScrape({
        url: 'https://example.com',
        formats: ['parse', 'markdown'],
        parseRules: rules,
      });

      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: [{ type: 'parse', rules }, 'markdown'],
          integration: 'cli',
        }
      );

      await executeScrape({
        url: 'https://example.com',
        formats: ['markdown'],
        parseRules: rules,
      });

      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: ['markdown', { type: 'parse', rules }],
          integration: 'cli',
        }
      );
    });

    it('fails with a clear usage error when parse format is requested without parseRules', async () => {
      const result = await executeScrape({
        url: 'https://example.com',
        formats: ['parse'],
      });

      expect(result).toEqual({
        success: false,
        error:
          'The parse format requires --parse-rules <json> or --parse-rules-file <path>',
      });
      expect(mockClient.scrape).not.toHaveBeenCalled();
    });

    it('fails with a clear error when parseRules is empty', async () => {
      const result = await executeScrape({
        url: 'https://example.com',
        parseRules: {},
      });

      expect(result).toEqual({
        success: false,
        error: '--parse-rules must be a non-empty JSON object',
      });
      expect(mockClient.scrape).not.toHaveBeenCalled();
    });

    it('adds or upgrades links format when linksIncludeText is true', async () => {
      mockClient.scrape.mockResolvedValue({
        links: ['https://example.com/a'],
        linksWithText: [{ url: 'https://example.com/a', text: 'A' }],
      });

      await executeScrape({
        url: 'https://example.com',
        linksIncludeText: true,
      });
      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: [{ type: 'links', includeText: true }],
          integration: 'cli',
        }
      );

      await executeScrape({
        url: 'https://example.com',
        formats: ['markdown', 'links'],
        linksIncludeText: true,
      });
      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: ['markdown', { type: 'links', includeText: true }],
          integration: 'cli',
        }
      );

      await executeScrape({
        url: 'https://example.com',
        formats: ['markdown'],
        linksIncludeText: true,
      });
      expect(mockClient.scrape).toHaveBeenLastCalledWith(
        'https://example.com',
        {
          formats: ['markdown', { type: 'links', includeText: true }],
          integration: 'cli',
        }
      );
    });

    it('computes effectiveFormats matching resolved requestFormats', () => {
      expect(
        resolveScrapeFormats({
          url: 'https://example.com',
          formats: ['markdown'],
          parseRules: { title: 'h1' },
          networkUrls: ['https://api.example.com/*'],
          linksIncludeText: true,
        }).effectiveFormats
      ).toEqual(['markdown', 'network', 'parse', 'links']);
    });

    it('outputs parsed, network, and linksWithText cleanly via handleScrapeCommand', async () => {
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);

      try {
        mockClient.scrape.mockResolvedValueOnce({
          markdown: '# Hello',
          parsed: { title: 'Hello' },
        });
        await handleScrapeCommand({
          url: 'https://example.com',
          formats: ['markdown'],
          parseRules: { title: 'h1' },
        });
        expect(JSON.parse(String(stdoutSpy.mock.calls[0][0]))).toEqual({
          markdown: '# Hello',
          parsed: { title: 'Hello' },
        });

        stdoutSpy.mockClear();
        const network = [
          {
            url: 'https://api.example.com/items',
            status: 200,
            contentType: 'application/json',
            body: '{"ok":true}',
            encoding: 'utf8',
          },
        ];
        mockClient.scrape.mockResolvedValueOnce({
          markdown: '# Hello',
          network,
        });
        await handleScrapeCommand({
          url: 'https://example.com',
          formats: ['markdown'],
          networkUrls: ['https://api.example.com/*'],
        });
        expect(mockClient.scrape).toHaveBeenLastCalledWith(
          'https://example.com',
          expect.objectContaining({
            formats: [
              'markdown',
              { type: 'network', urls: ['https://api.example.com/*'] },
            ],
          })
        );
        expect(JSON.parse(String(stdoutSpy.mock.calls[0][0]))).toEqual({
          markdown: '# Hello',
          network,
        });

        stdoutSpy.mockClear();
        mockClient.scrape.mockResolvedValueOnce({
          links: ['https://example.com/a'],
          linksWithText: [{ url: 'https://example.com/a', text: 'A' }],
        });
        await handleScrapeCommand({
          url: 'https://example.com',
          linksIncludeText: true,
        });
        expect(JSON.parse(String(stdoutSpy.mock.calls[0][0]))).toEqual({
          links: ['https://example.com/a'],
          linksWithText: [{ url: 'https://example.com/a', text: 'A' }],
        });
      } finally {
        stdoutSpy.mockRestore();
      }
    });
  });

  describe('handleAllScrapeCommand', () => {
    it('fails fast before calling executeMap when network or parse formats lack required flags', async () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined as never);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await handleAllScrapeCommand(
          'https://example.com',
          { url: 'https://example.com', formats: ['network'] },
          { yes: true }
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Error:',
          'The network format requires --network-urls <urls>'
        );
        expect(executeMap).not.toHaveBeenCalled();

        exitSpy.mockClear();
        errorSpy.mockClear();

        await handleAllScrapeCommand(
          'https://example.com',
          { url: 'https://example.com', formats: ['parse'] },
          { yes: true }
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(errorSpy).toHaveBeenCalledWith(
          'Error:',
          'The parse format requires --parse-rules <json> or --parse-rules-file <path>'
        );
        expect(executeMap).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it('writes files for flag-implied parse, network, linksWithText, emails, and phoneNumbers formats', async () => {
      const origCwd = process.cwd();
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'firecrawl-download-test-')
      );
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        process.chdir(tmpDir);
        vi.mocked(executeMap).mockResolvedValue({
          success: true,
          data: { links: [{ url: 'https://example.com/about' }] },
        } as any);
        vi.mocked(getStatus).mockResolvedValue({
          concurrency: { max: 2 },
          credits: { remaining: 100 },
        } as any);
        mockClient.scrape.mockResolvedValue({
          emails: ['hello@example.com'],
          phoneNumbers: ['+1-555-0100'],
          links: ['https://example.com/contact'],
          linksWithText: [
            { url: 'https://example.com/contact', text: 'Contact' },
          ],
          parsed: { heading: 'About' },
          network: [
            {
              url: 'https://api.example.com/v1',
              status: 200,
              body: '{}',
              encoding: 'utf8',
            },
          ],
        });

        await handleAllScrapeCommand(
          'https://example.com',
          {
            url: 'https://example.com',
            formats: ['emails', 'phoneNumbers'],
            parseRules: { heading: 'h1' },
            networkUrls: ['https://api.example.com/*'],
            linksIncludeText: true,
          },
          { yes: true }
        );

        const outDir = path.join(tmpDir, '.firecrawl', 'example.com', 'about');
        expect(fs.readFileSync(path.join(outDir, 'emails.txt'), 'utf-8')).toBe(
          'hello@example.com'
        );
        expect(
          fs.readFileSync(path.join(outDir, 'phone-numbers.txt'), 'utf-8')
        ).toBe('+1-555-0100');
        expect(
          JSON.parse(
            fs.readFileSync(path.join(outDir, 'links-with-text.json'), 'utf-8')
          )
        ).toEqual([{ url: 'https://example.com/contact', text: 'Contact' }]);
        expect(
          JSON.parse(fs.readFileSync(path.join(outDir, 'parsed.json'), 'utf-8'))
        ).toEqual({ heading: 'About' });
        expect(
          JSON.parse(
            fs.readFileSync(path.join(outDir, 'network.json'), 'utf-8')
          )
        ).toEqual([
          {
            url: 'https://api.example.com/v1',
            status: 200,
            body: '{}',
            encoding: 'utf8',
          },
        ]);
      } finally {
        process.chdir(origCwd);
        stderrSpy.mockRestore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('JSONL streaming, output shaping, keyless override, and dry-run', () => {
    it('forces keyless request when keyless is true even if API key is configured', async () => {
      vi.mocked(isKeylessMode).mockImplementationOnce(
        (_key, _url, forceKeyless) => Boolean(forceKeyless)
      );
      vi.mocked(keylessRequest).mockResolvedValueOnce({
        data: { markdown: '# Keyless Page' },
      });

      const result = await executeScrape({
        url: 'https://example.com',
        keyless: true,
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ markdown: '# Keyless Page' });
      expect(mockClient.scrape).not.toHaveBeenCalled();
      expect(keylessRequest).toHaveBeenCalledWith('/v2/scrape', {
        url: 'https://example.com',
        formats: ['markdown'],
        integration: 'cli',
      });
    });

    it('rejects keyless override combined with apiKey, custom apiUrl, or domainTools', async () => {
      const withKey = await executeScrape({
        url: 'https://example.com',
        keyless: true,
        apiKey: 'fc-123',
      });
      expect(withKey.success).toBe(false);
      expect(withKey.error).toContain(
        '--keyless cannot be combined with --api-key'
      );

      const withCustomUrl = await executeScrape({
        url: 'https://example.com',
        keyless: true,
        apiUrl: 'http://localhost:3002',
      });
      expect(withCustomUrl.success).toBe(false);
      expect(withCustomUrl.error).toContain('custom --api-url');

      const withDomainTools = await executeScrape({
        url: 'https://example.com',
        keyless: true,
        domainTools: true,
      });
      expect(withDomainTools.success).toBe(false);
      expect(withDomainTools.error).toContain('--domain-tools');
    });

    it('applies --select and --max-chars on single-URL scrape output (implying JSON for --select)', async () => {
      mockClient.scrape.mockResolvedValue({
        markdown: '0123456789abcdef',
        metadata: {
          title: 'Example Title',
          sourceURL: 'https://example.com/very/long/url',
          statusCode: 200,
        },
      });

      const chunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: any
      ) => {
        chunks.push(String(chunk));
        return true;
      }) as any);

      try {
        await handleScrapeCommand({
          url: 'https://example.com',
          select: ['markdown', 'metadata.sourceURL', 'metadata.statusCode'],
          maxChars: 6,
        });
      } finally {
        stdoutSpy.mockRestore();
      }

      const parsed = JSON.parse(chunks.join('').trim());
      expect(parsed).toEqual({
        markdown: '012345',
        metadata: {
          sourceURL: 'https://example.com/very/long/url',
          statusCode: 200,
        },
      });
    });

    it('truncates raw text output when --max-chars is set without JSON flags', async () => {
      mockClient.scrape.mockResolvedValue({
        markdown: 'Hello World from Firecrawl',
      });

      const chunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: any
      ) => {
        chunks.push(String(chunk));
        return true;
      }) as any);

      try {
        await handleScrapeCommand({
          url: 'https://example.com',
          maxChars: 5,
        });
      } finally {
        stdoutSpy.mockRestore();
      }

      expect(chunks.join('')).toBe('Hello\n');
    });

    it('streams valid JSONL lines on multi-URL scrape with --jsonl, --select, and --max-chars', async () => {
      mockClient.scrape
        .mockResolvedValueOnce({
          markdown: 'Long markdown body for A',
          metadata: { statusCode: 200, title: 'Page A' },
        })
        .mockRejectedValueOnce(new Error('HTTP 500'));

      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: any
      ) => {
        outChunks.push(String(chunk));
        return true;
      }) as any);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
        chunk: any
      ) => {
        errChunks.push(String(chunk));
        return true;
      }) as any);

      try {
        await handleMultiScrapeCommand(
          ['https://a.example.com', 'https://b.example.com'],
          {
            url: 'https://a.example.com',
            jsonl: true,
            select: ['markdown', 'metadata.statusCode'],
            maxChars: 8,
          }
        );
      } finally {
        stdoutSpy.mockRestore();
        stderrSpy.mockRestore();
      }

      const lines = outChunks
        .join('')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(lines).toHaveLength(2);
      const byUrl = Object.fromEntries(lines.map((r) => [r.url, r]));
      expect(byUrl['https://a.example.com']).toEqual({
        url: 'https://a.example.com',
        success: true,
        data: { markdown: 'Long mar', metadata: { statusCode: 200 } },
        truncated: true,
      });
      expect(byUrl['https://b.example.com']).toEqual({
        url: 'https://b.example.com',
        success: false,
        error: 'HTTP 500',
      });
      // Progress diagnostics went to stderr, leaving stdout pure JSONL
      expect(errChunks.join('')).toContain('Scraping 2 URLs');
    });

    it('emits dry-run preview without calling the API and never exposes API keys', async () => {
      const chunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: any
      ) => {
        chunks.push(String(chunk));
        return true;
      }) as any);

      try {
        await handleScrapeCommand({
          url: 'https://example.com',
          formats: ['markdown', 'links'],
          dryRun: true,
        });
      } finally {
        stdoutSpy.mockRestore();
      }

      expect(mockClient.scrape).not.toHaveBeenCalled();
      expect(keylessRequest).not.toHaveBeenCalled();
      const raw = chunks.join('');
      expect(raw).not.toContain('test-api-key');
      expect(JSON.parse(raw)).toEqual({
        dryRun: true,
        method: 'POST',
        url: 'https://api.firecrawl.dev/v2/scrape',
        auth: 'api-key',
        body: {
          url: 'https://example.com',
          formats: ['markdown', 'links'],
          integration: 'cli',
        },
      });
    });

    it('emits per-URL request previews for multi-URL dry-run instead of an invalid array body', async () => {
      const chunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: any
      ) => {
        chunks.push(String(chunk));
        return true;
      }) as any);

      try {
        await handleMultiScrapeCommand(
          ['https://a.example.com', 'https://b.example.com'],
          {
            url: 'https://a.example.com',
            formats: ['markdown'],
            dryRun: true,
          }
        );
      } finally {
        stdoutSpy.mockRestore();
      }

      expect(mockClient.scrape).not.toHaveBeenCalled();
      expect(JSON.parse(chunks.join(''))).toEqual({
        dryRun: true,
        requests: [
          {
            method: 'POST',
            url: 'https://api.firecrawl.dev/v2/scrape',
            auth: 'api-key',
            body: {
              url: 'https://a.example.com',
              formats: ['markdown'],
              integration: 'cli',
            },
          },
          {
            method: 'POST',
            url: 'https://api.firecrawl.dev/v2/scrape',
            auth: 'api-key',
            body: {
              url: 'https://b.example.com',
              formats: ['markdown'],
              integration: 'cli',
            },
          },
        ],
      });
    });

    it('does not slice URLs, emails, or screenshot URLs when --max-chars is set on raw single-format output', async () => {
      mockClient.scrape
        .mockResolvedValueOnce({
          links: ['https://example.com/very/long/path/that/must/stay/intact'],
        })
        .mockResolvedValueOnce({
          emails: ['engineering-team@example.com'],
        })
        .mockResolvedValueOnce({
          screenshot: 'https://storage.example.com/screenshots/abc123.png',
        });

      const chunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: any
      ) => {
        chunks.push(String(chunk));
        return true;
      }) as any);

      try {
        await handleScrapeCommand({
          url: 'https://example.com',
          formats: ['links'],
          maxChars: 10,
        });
        expect(chunks.join('').trim()).toBe(
          'https://example.com/very/long/path/that/must/stay/intact'
        );

        chunks.length = 0;
        await handleScrapeCommand({
          url: 'https://example.com',
          formats: ['emails'],
          maxChars: 10,
        });
        expect(chunks.join('').trim()).toBe('engineering-team@example.com');

        chunks.length = 0;
        await handleScrapeCommand({
          url: 'https://example.com',
          formats: ['screenshot'],
          maxChars: 10,
        });
        expect(chunks.join('')).toContain(
          'Screenshot: https://storage.example.com/screenshots/abc123.png'
        );
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it('streams multi-URL --jsonl output directly to a file with a trailing newline', async () => {
      mockClient.scrape
        .mockResolvedValueOnce({ markdown: 'Alpha' })
        .mockResolvedValueOnce({ markdown: 'Beta' });

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrape-jsonl-out-'));
      const outFile = path.join(dir, 'nested', 'results.jsonl');
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        await handleMultiScrapeCommand(
          ['https://a.example.com', 'https://b.example.com'],
          {
            url: 'https://a.example.com',
            jsonl: true,
            output: outFile,
          }
        );

        const raw = fs.readFileSync(outFile, 'utf-8');
        expect(raw.endsWith('\n')).toBe(true);
        const records = raw
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(records).toHaveLength(2);
        expect(records.map((r) => r.url).sort()).toEqual([
          'https://a.example.com',
          'https://b.example.com',
        ]);
      } finally {
        stderrSpy.mockRestore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
