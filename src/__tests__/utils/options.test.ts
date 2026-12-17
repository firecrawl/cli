/**
 * Tests for option parsing utilities
 */

import { describe, it, expect } from 'vitest';
import {
  parseCrawlDelay,
  parseFormats,
  parseMaxPages,
  parseNetworkUrls,
  parseScrapeOptions,
  validateNetworkUrls,
  validateParseRules,
} from '../../utils/options';

describe('Option Parsing Utilities', () => {
  describe('parseFormats', () => {
    describe('Single format parsing', () => {
      it('should parse single markdown format', () => {
        expect(parseFormats('markdown')).toEqual(['markdown']);
      });

      it('should parse single html format', () => {
        expect(parseFormats('html')).toEqual(['html']);
      });

      it('should parse single rawHtml format', () => {
        expect(parseFormats('rawHtml')).toEqual(['rawHtml']);
      });

      it('should parse single links format', () => {
        expect(parseFormats('links')).toEqual(['links']);
      });

      it('should parse single images format', () => {
        expect(parseFormats('images')).toEqual(['images']);
      });

      it('should parse single screenshot format', () => {
        expect(parseFormats('screenshot')).toEqual(['screenshot']);
      });

      it('should parse single summary format', () => {
        expect(parseFormats('summary')).toEqual(['summary']);
      });

      it('should parse single json format', () => {
        expect(parseFormats('json')).toEqual(['json']);
      });

      it('should parse single branding format', () => {
        expect(parseFormats('branding')).toEqual(['branding']);
      });

      it('should parse single changeTracking format', () => {
        expect(parseFormats('changeTracking')).toEqual(['changeTracking']);
      });

      it('should parse single attributes format', () => {
        expect(parseFormats('attributes')).toEqual(['attributes']);
      });

      it('should parse single emails format', () => {
        expect(parseFormats('emails')).toEqual(['emails']);
      });

      it('should parse single phoneNumbers format', () => {
        expect(parseFormats('phoneNumbers')).toEqual(['phoneNumbers']);
        expect(parseFormats('phonenumbers')).toEqual(['phoneNumbers']);
        expect(parseFormats('PHONENUMBERS')).toEqual(['phoneNumbers']);
      });

      it('should parse single network format', () => {
        expect(parseFormats('network')).toEqual(['network']);
        expect(parseFormats('NETWORK')).toEqual(['network']);
      });

      it('should parse single parse format', () => {
        expect(parseFormats('parse')).toEqual(['parse']);
        expect(parseFormats('PARSE')).toEqual(['parse']);
      });
    });

    describe('Multiple format parsing', () => {
      it('should parse comma-separated formats', () => {
        expect(parseFormats('markdown,links')).toEqual(['markdown', 'links']);
      });

      it('should parse multiple formats with spaces', () => {
        expect(parseFormats('markdown, links, images')).toEqual([
          'markdown',
          'links',
          'images',
        ]);
      });

      it('should handle all common formats together', () => {
        expect(parseFormats('markdown,html,links,images,screenshot')).toEqual([
          'markdown',
          'html',
          'links',
          'images',
          'screenshot',
        ]);
      });
    });

    describe('Case insensitivity', () => {
      it('should handle lowercase input', () => {
        expect(parseFormats('markdown')).toEqual(['markdown']);
      });

      it('should handle uppercase input', () => {
        expect(parseFormats('MARKDOWN')).toEqual(['markdown']);
      });

      it('should handle mixed case input', () => {
        expect(parseFormats('MarkDown')).toEqual(['markdown']);
      });

      it('should handle mixed case for camelCase formats', () => {
        expect(parseFormats('rawhtml')).toEqual(['rawHtml']);
        expect(parseFormats('RAWHTML')).toEqual(['rawHtml']);
        expect(parseFormats('RawHtml')).toEqual(['rawHtml']);
      });

      it('should handle mixed case for changeTracking', () => {
        expect(parseFormats('changetracking')).toEqual(['changeTracking']);
        expect(parseFormats('CHANGETRACKING')).toEqual(['changeTracking']);
      });
    });

    describe('Deduplication', () => {
      it('should remove duplicate formats', () => {
        expect(parseFormats('markdown,markdown,links')).toEqual([
          'markdown',
          'links',
        ]);
      });

      it('should remove duplicates with different cases', () => {
        expect(parseFormats('markdown,MARKDOWN,Markdown')).toEqual([
          'markdown',
        ]);
      });

      it('should preserve order of first occurrence', () => {
        expect(parseFormats('links,markdown,links,html')).toEqual([
          'links',
          'markdown',
          'html',
        ]);
      });
    });

    describe('Error handling', () => {
      it('should throw error for invalid format', () => {
        expect(() => parseFormats('invalid')).toThrow(
          /Invalid format\(s\): invalid/
        );
      });

      it('should throw error for multiple invalid formats', () => {
        expect(() => parseFormats('invalid1,invalid2')).toThrow(
          /Invalid format\(s\): invalid1, invalid2/
        );
      });

      it('should throw error showing valid formats', () => {
        expect(() => parseFormats('invalid')).toThrow(/Valid formats are:/);
      });

      it('should list invalid formats among valid ones', () => {
        expect(() => parseFormats('markdown,invalid,links')).toThrow(
          /Invalid format\(s\): invalid/
        );
      });
    });

    describe('Edge cases', () => {
      it('should handle empty format parts', () => {
        expect(parseFormats('markdown,,links')).toEqual(['markdown', 'links']);
      });

      it('should handle whitespace-only parts', () => {
        expect(parseFormats('markdown,   ,links')).toEqual([
          'markdown',
          'links',
        ]);
      });

      it('should handle leading/trailing whitespace', () => {
        expect(parseFormats('  markdown  ,  links  ')).toEqual([
          'markdown',
          'links',
        ]);
      });
    });
  });

  describe('parseScrapeOptions', () => {
    it('should parse basic scrape options', () => {
      const options = {
        url: 'https://example.com',
        format: 'markdown',
      };

      const result = parseScrapeOptions(options);

      expect(result.url).toBe('https://example.com');
      expect(result.formats).toEqual(['markdown']);
    });

    it('should parse multiple formats', () => {
      const options = {
        url: 'https://example.com',
        format: 'markdown,links,images',
      };

      const result = parseScrapeOptions(options);

      expect(result.formats).toEqual(['markdown', 'links', 'images']);
    });

    it('should parse onlyMainContent option', () => {
      const options = {
        url: 'https://example.com',
        onlyMainContent: true,
      };

      const result = parseScrapeOptions(options);

      expect(result.onlyMainContent).toBe(true);
    });

    it('should leave onlyMainContent unset so the API default applies', () => {
      const result = parseScrapeOptions({ url: 'https://example.com' });

      expect(result.onlyMainContent).toBeUndefined();
    });

    it('should send onlyMainContent: false for --full-page', () => {
      const result = parseScrapeOptions({
        url: 'https://example.com',
        fullPage: true,
      });

      expect(result.onlyMainContent).toBe(false);
    });

    it('should reject --only-main-content together with --full-page', () => {
      expect(() =>
        parseScrapeOptions({
          url: 'https://example.com',
          onlyMainContent: true,
          fullPage: true,
        })
      ).toThrow('Use either --only-main-content or --full-page, not both');
    });

    it('should parse waitFor option', () => {
      const options = {
        url: 'https://example.com',
        waitFor: 3000,
      };

      const result = parseScrapeOptions(options);

      expect(result.waitFor).toBe(3000);
    });

    it('should parse screenshot option', () => {
      const options = {
        url: 'https://example.com',
        screenshot: true,
      };

      const result = parseScrapeOptions(options);

      expect(result.screenshot).toBe(true);
    });

    it('should parse includeTags from comma-separated string', () => {
      const options = {
        url: 'https://example.com',
        includeTags: 'article, main, section',
      };

      const result = parseScrapeOptions(options);

      expect(result.includeTags).toEqual(['article', 'main', 'section']);
    });

    it('should parse excludeTags from comma-separated string', () => {
      const options = {
        url: 'https://example.com',
        excludeTags: 'nav, footer, .ad',
      };

      const result = parseScrapeOptions(options);

      expect(result.excludeTags).toEqual(['nav', 'footer', '.ad']);
    });

    it('should parse apiKey option', () => {
      const options = {
        url: 'https://example.com',
        apiKey: 'fc-test-api-key',
      };

      const result = parseScrapeOptions(options);

      expect(result.apiKey).toBe('fc-test-api-key');
    });

    it('should parse apiUrl option', () => {
      const options = {
        url: 'https://example.com',
        apiUrl: 'http://localhost:3002',
      };

      const result = parseScrapeOptions(options);

      expect(result.apiUrl).toBe('http://localhost:3002');
    });

    it('should parse output option', () => {
      const options = {
        url: 'https://example.com',
        output: '.firecrawl/example.md',
      };

      const result = parseScrapeOptions(options);

      expect(result.output).toBe('.firecrawl/example.md');
    });

    it('should parse pretty option', () => {
      const options = {
        url: 'https://example.com',
        pretty: true,
      };

      const result = parseScrapeOptions(options);

      expect(result.pretty).toBe(true);
    });

    it('should parse timing option', () => {
      const options = {
        url: 'https://example.com',
        timing: true,
      };

      const result = parseScrapeOptions(options);

      expect(result.timing).toBe(true);
    });

    it('should parse redactPii option from the CLI flag', () => {
      const options = {
        url: 'https://example.com',
        redactPii: true,
      };

      const result = parseScrapeOptions(options);

      expect(result.redactPII).toBe(true);
    });

    it('should handle undefined format', () => {
      const options = {
        url: 'https://example.com',
      };

      const result = parseScrapeOptions(options);

      expect(result.formats).toBeUndefined();
    });

    it('should handle all options together', () => {
      const options = {
        url: 'https://example.com',
        format: 'markdown,links',
        onlyMainContent: true,
        waitFor: 2000,
        screenshot: true,
        includeTags: 'article,main',
        excludeTags: 'nav,footer',
        apiKey: 'fc-test-key',
        apiUrl: 'http://localhost:3002',
        output: '.firecrawl/output.json',
        pretty: true,
        timing: true,
        redactPii: true,
      };

      const result = parseScrapeOptions(options);

      expect(result).toEqual({
        url: 'https://example.com',
        formats: ['markdown', 'links'],
        onlyMainContent: true,
        waitFor: 2000,
        screenshot: true,
        includeTags: ['article', 'main'],
        excludeTags: ['nav', 'footer'],
        apiKey: 'fc-test-key',
        apiUrl: 'http://localhost:3002',
        output: '.firecrawl/output.json',
        pretty: true,
        timing: true,
        redactPII: true,
      });
    });

    it('should parse location with country and languages', () => {
      const options = {
        url: 'https://example.com',
        country: 'US',
        languages: 'en,es',
      };

      const result = parseScrapeOptions(options);

      expect(result.location).toEqual({
        country: 'US',
        languages: ['en', 'es'],
      });
    });

    it('should parse location with only country', () => {
      const options = {
        url: 'https://example.com',
        country: 'DE',
      };

      const result = parseScrapeOptions(options);

      expect(result.location).toEqual({
        country: 'DE',
      });
    });

    it('should parse location with only languages', () => {
      const options = {
        url: 'https://example.com',
        languages: 'en,fr,de',
      };

      const result = parseScrapeOptions(options);

      expect(result.location).toEqual({
        languages: ['en', 'fr', 'de'],
      });
    });

    it('should not set location when neither country nor languages provided', () => {
      const options = {
        url: 'https://example.com',
      };

      const result = parseScrapeOptions(options);

      expect(result.location).toBeUndefined();
    });

    it('should trim whitespace from language codes', () => {
      const options = {
        url: 'https://example.com',
        languages: ' en , es , fr ',
      };

      const result = parseScrapeOptions(options);

      expect(result.location).toEqual({
        languages: ['en', 'es', 'fr'],
      });
    });

    it('should parse networkUrls, parseRules, and linksIncludeText', () => {
      const result = parseScrapeOptions({
        url: 'https://example.com',
        networkUrls: 'https://api.example.com/*, *://cdn.example.com/*',
        parseRules: { title: 'h1' },
        linksIncludeText: true,
      });

      expect(result.networkUrls).toEqual([
        'https://api.example.com/*',
        '*://cdn.example.com/*',
      ]);
      expect(result.parseRules).toEqual({ title: 'h1' });
      expect(result.linksIncludeText).toBe(true);
    });
  });

  describe('parseNetworkUrls & validateNetworkUrls', () => {
    it('parses single, comma-separated, and repeatable URL patterns', () => {
      expect(parseNetworkUrls('https://api.example.com/*')).toEqual([
        'https://api.example.com/*',
      ]);
      expect(
        parseNetworkUrls(
          'https://api.example.com/*, http://cdn.example.com/*,*://assets.example.com/*'
        )
      ).toEqual([
        'https://api.example.com/*',
        'http://cdn.example.com/*',
        '*://assets.example.com/*',
      ]);
      expect(
        parseNetworkUrls([
          'https://api.example.com/*',
          'https://cdn.example.com/*,*://ws.example.com/*',
        ])
      ).toEqual([
        'https://api.example.com/*',
        'https://cdn.example.com/*',
        '*://ws.example.com/*',
      ]);
    });

    it('preserves commas inside URL paths or query strings', () => {
      expect(
        parseNetworkUrls('https://api.example.com/v1/items?ids=1,2,3')
      ).toEqual(['https://api.example.com/v1/items?ids=1,2,3']);
      expect(
        parseNetworkUrls(
          'https://api.example.com/v1/items?ids=1,2,*://cdn.example.com/a,b'
        )
      ).toEqual([
        'https://api.example.com/v1/items?ids=1,2',
        '*://cdn.example.com/a,b',
      ]);
    });

    it('splits malformed schemes and strips delimiter gaps/trailing commas', () => {
      expect(
        parseNetworkUrls('https://api.example.com/*,ftp://evil.com/*')
      ).toEqual(['https://api.example.com/*', 'ftp://evil.com/*']);
      expect(() =>
        validateNetworkUrls(
          parseNetworkUrls('https://api.example.com/*,ftp://evil.com/*')
        )
      ).toThrow(/Invalid network URL pattern/);

      expect(
        parseNetworkUrls('https://api.example.com/*,HTTPS://cdn.example.com/*')
      ).toEqual(['https://api.example.com/*', 'HTTPS://cdn.example.com/*']);
      expect(() =>
        validateNetworkUrls(
          parseNetworkUrls(
            'https://api.example.com/*,HTTPS://cdn.example.com/*'
          )
        )
      ).toThrow(/Invalid network URL pattern/);

      expect(parseNetworkUrls('https://api.example.com/*,')).toEqual([
        'https://api.example.com/*',
      ]);
      expect(
        parseNetworkUrls(
          'https://api.example.com/*, , https://cdn.example.com/*'
        )
      ).toEqual(['https://api.example.com/*', 'https://cdn.example.com/*']);
      expect(parseNetworkUrls(',,,')).toEqual([]);

      const repeated = `https://a.com/?${',  '.repeat(200)}x`;
      const start = Date.now();
      expect(parseNetworkUrls(repeated)).toEqual([repeated]);
      expect(Date.now() - start).toBeLessThan(100);
    });

    it('validates valid network URL patterns', () => {
      expect(() =>
        validateNetworkUrls([
          'https://api.example.com/*',
          'http://localhost:3000/api/*',
          '*://cdn.example.com/v1?ids=1,2',
        ])
      ).not.toThrow();
    });

    it('rejects empty or too many network URL patterns', () => {
      expect(() => validateNetworkUrls([])).toThrow(
        '--network-urls requires 1 to 10 URL patterns'
      );
      const eleven = Array.from(
        { length: 11 },
        (_, i) => `https://api.example.com/${i}`
      );
      expect(() => validateNetworkUrls(eleven)).toThrow(
        '--network-urls requires 1 to 10 URL patterns'
      );
    });

    it.each([
      'api.example.com/*',
      'ftp://example.com/*',
      'https://',
      'https://api.example.com/has space',
      'https://api.example.com/\x00bad',
      `https://api.example.com/${'a'.repeat(2040)}`,
    ])('rejects invalid network URL pattern %j', (pattern) => {
      expect(() => validateNetworkUrls([pattern])).toThrow(
        /Invalid network URL pattern/
      );
    });
  });

  describe('validateParseRules', () => {
    it('accepts non-empty plain objects', () => {
      expect(() =>
        validateParseRules({ title: 'h1', link: 'a@href' })
      ).not.toThrow();
      const nullProto = Object.assign(Object.create(null), { title: 'h1' });
      expect(() => validateParseRules(nullProto)).not.toThrow();
    });

    it.each([{}, [], null, undefined, 'h1', 42])(
      'rejects invalid parse rules %j',
      (rules) => {
        expect(() => validateParseRules(rules)).toThrow(
          '--parse-rules must be a non-empty JSON object'
        );
      }
    );
  });
});

describe('PDF page cap options', () => {
  it.each(['1', '5', '10000'])(
    'accepts %s and preserves it in scrape options',
    (value) => {
      expect(
        parseScrapeOptions({
          url: 'https://example.com/report.pdf',
          maxPages: parseMaxPages(value),
        }).maxPages
      ).toBe(Number(value));
    }
  );
  it.each(['0', '-1', '10001', '1.5', '5pages', 'NaN', 'Infinity', '1e2', ''])(
    'rejects %s',
    (value) => {
      expect(() => parseMaxPages(value)).toThrow(
        'must be an integer between 1 and 10000'
      );
    }
  );
});

describe('crawl delay option', () => {
  it.each(['1', '1500', '60000'])('accepts %s milliseconds', (value) => {
    expect(parseCrawlDelay(value)).toBe(Number(value));
  });
  it.each(['0', '-1', '60001', '1.5', '1e3', 'abc', ''])(
    'rejects %s',
    (value) => {
      expect(() => parseCrawlDelay(value)).toThrow(
        'must be between 1 and 60000 milliseconds'
      );
    }
  );
});
