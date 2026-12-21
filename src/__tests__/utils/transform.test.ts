import { describe, it, expect } from 'vitest';
import {
  parseMaxChars,
  parseSelectFields,
  selectFields,
  truncateChars,
} from '../../utils/transform';

describe('parseSelectFields', () => {
  it('parses comma-separated dot-path field names and trims whitespace', () => {
    expect(parseSelectFields('title, url , metadata.statusCode')).toEqual([
      'title',
      'url',
      'metadata.statusCode',
    ]);
  });

  it('deduplicates field paths while preserving order', () => {
    expect(parseSelectFields('url,title,url,metadata.title')).toEqual([
      'url',
      'title',
      'metadata.title',
    ]);
  });

  it('allows colon-delimited metadata keys such as og:title', () => {
    expect(parseSelectFields('metadata.og:title,url')).toEqual([
      'metadata.og:title',
      'url',
    ]);
  });

  it('rejects empty input or empty field items', () => {
    for (const raw of ['', '   ', ',', 'title,', ',url', 'title,,url']) {
      expect(() => parseSelectFields(raw)).toThrow(
        /requires at least one|cannot be empty/i
      );
    }
  });

  it('rejects empty or whitespace path segments', () => {
    for (const raw of ['.title', 'title.', 'a..b', 'a. .b', 'a .b']) {
      expect(() => parseSelectFields(raw)).toThrow(
        /empty or whitespace segment/i
      );
    }
  });

  it('rejects prototype-pollution segments', () => {
    for (const raw of [
      '__proto__',
      'constructor',
      'prototype',
      'metadata.__proto__.polluted',
      'a.constructor.b',
      'a.prototype',
    ]) {
      expect(() => parseSelectFields(raw)).toThrow(/not allowed/i);
    }
  });

  it('rejects unsupported characters in segments', () => {
    for (const raw of ['a[0]', 'title;drop', 'foo/bar']) {
      expect(() => parseSelectFields(raw)).toThrow(/invalid segment/i);
    }
  });
});

describe('selectFields', () => {
  it('projects top-level and nested dot-paths while preserving nested shape', () => {
    const input = {
      url: 'https://example.com',
      title: 'Example',
      markdown: '# Body',
      metadata: {
        statusCode: 200,
        sourceURL: 'https://example.com',
        title: 'Example Meta',
        nested: { deep: 'ok', skip: 'nope' },
      },
    };

    expect(
      selectFields(input, [
        'url',
        'metadata.statusCode',
        'metadata.nested.deep',
      ])
    ).toEqual({
      url: 'https://example.com',
      metadata: {
        statusCode: 200,
        nested: { deep: 'ok' },
      },
    });
  });

  it('ignores missing paths without throwing or creating empty parent objects', () => {
    const input = {
      url: 'https://example.com',
      metadata: { statusCode: 200 },
    };

    expect(
      selectFields(input, ['url', 'missing', 'metadata.missing', 'nope.deep'])
    ).toEqual({
      url: 'https://example.com',
    });
  });

  it('does not traverse prototype properties', () => {
    const input = { title: 'Hello' };
    expect(selectFields(input, ['title', 'toString', 'valueOf'])).toEqual({
      title: 'Hello',
    });
  });

  it('projects each element when given an array of objects', () => {
    const records = [
      { url: 'https://a.com', title: 'A', markdown: 'body a' },
      { url: 'https://b.com', title: 'B', markdown: 'body b' },
    ];

    expect(selectFields(records, ['url', 'title'])).toEqual([
      { url: 'https://a.com', title: 'A' },
      { url: 'https://b.com', title: 'B' },
    ]);
  });

  it('does not mutate the input object when overlapping paths are selected', () => {
    const input = {
      metadata: { title: 'Meta', statusCode: 200 },
    };
    const snapshot = structuredClone(input);

    const projected = selectFields(input, ['metadata', 'metadata.title']);
    expect(projected).toEqual({ metadata: { title: 'Meta', statusCode: 200 } });
    expect(input).toEqual(snapshot);
  });

  it('returns primitives and null unchanged', () => {
    expect(selectFields(null, ['a'])).toBeNull();
    expect(selectFields('text', ['a'])).toBe('text');
    expect(selectFields(42, ['a'])).toBe(42);
  });
});

describe('parseMaxChars', () => {
  it('parses positive integers', () => {
    expect(parseMaxChars('1')).toBe(1);
    expect(parseMaxChars('500')).toBe(500);
    expect(parseMaxChars(' 1200 ')).toBe(1200);
  });

  it('rejects zero, negative, fractional, and non-numeric values', () => {
    for (const raw of ['0', '-5', '1.5', 'abc', '', '10px']) {
      expect(() => parseMaxChars(raw)).toThrow(/positive integer/i);
    }
  });
});

describe('truncateChars', () => {
  it('truncates strings and reports truncated status accurately', () => {
    expect(truncateChars('hello', 10)).toEqual({
      value: 'hello',
      truncated: false,
    });
    expect(truncateChars('hello', 5)).toEqual({
      value: 'hello',
      truncated: false,
    });
    expect(truncateChars('hello world', 5)).toEqual({
      value: 'hello',
      truncated: true,
    });
  });

  it('handles multi-byte Unicode code points without splitting surrogate pairs', () => {
    expect(truncateChars('🔥🚀✨🎉', 2)).toEqual({
      value: '🔥🚀',
      truncated: true,
    });
    expect(truncateChars('🔥🚀', 2)).toEqual({
      value: '🔥🚀',
      truncated: false,
    });
  });

  it('truncates content fields in objects without truncating URLs, IDs, or metadata keys', () => {
    const record = {
      id: 'job-1234567890-abcdef',
      url: 'https://example.com/very/long/path/that/must/never/be/truncated',
      sourceURL: 'https://example.com/canonical/long/path',
      status: 'completed',
      publishedAt: '2026-12-01T12:00:00Z',
      markdown: '0123456789abcdef',
      html: '<p>0123456789</p>',
      rawHtml: '<html>0123456789</html>',
      summary: 'summary text here',
      description: 'description text here',
      snippet: 'snippet text here',
      abstract: 'abstract text here',
      content: 'content text here',
      text: 'plain text here',
      highlights: ['highlight one is long', 'short'],
      links: ['https://example.com/a/very/long/link/url'],
      metadata: {
        sourceURL: 'https://example.com/source/long/url',
        statusCode: 200,
        scrapeId: '550e8400-e29b-41d4-a716-446655440000',
      },
    };
    const original = structuredClone(record);

    const res = truncateChars(record, 6);
    expect(res.truncated).toBe(true);
    expect(record).toEqual(original); // immutable

    const out = res.value as typeof record;
    // Content fields truncated to 6 chars
    expect(out.markdown).toBe('012345');
    expect(out.html).toBe('<p>012');
    expect(out.rawHtml).toBe('<html>');
    expect(out.summary).toBe('summar');
    expect(out.description).toBe('descri');
    expect(out.snippet).toBe('snippe');
    expect(out.abstract).toBe('abstra');
    expect(out.content).toBe('conten');
    expect(out.text).toBe('plain ');
    expect(out.highlights).toEqual(['highli', 'short']);

    // Non-content fields untouched
    expect(out.id).toBe(record.id);
    expect(out.url).toBe(record.url);
    expect(out.sourceURL).toBe(record.sourceURL);
    expect(out.status).toBe(record.status);
    expect(out.publishedAt).toBe(record.publishedAt);
    expect(out.links).toEqual(record.links);
    expect(out.metadata).toEqual(record.metadata);
  });

  it('reports truncated: false when no content fields exceed maxChars', () => {
    const record = {
      url: 'https://example.com/very/long/url/that/exceeds/five/chars',
      markdown: 'short',
    };
    expect(truncateChars(record, 10)).toEqual({
      value: record,
      truncated: false,
    });
  });

  it('preserves own __proto__ properties without losing them or re-parenting the object', () => {
    const input = JSON.parse('{"__proto__":{"markdown":"0123456789"},"ok":1}');
    const res = truncateChars(input, 4);
    expect(res.truncated).toBe(true);
    const out = res.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(JSON.stringify(out)).toBe(
      '{"__proto__":{"markdown":"0123"},"ok":1}'
    );
  });

  it('rejects non-positive maxChars', () => {
    expect(() => truncateChars('hello', 0)).toThrow(/positive integer/i);
    expect(() => truncateChars('hello', -1)).toThrow(/positive integer/i);
    expect(() => truncateChars('hello', 1.5)).toThrow(/positive integer/i);
  });
});
