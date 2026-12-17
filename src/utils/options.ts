/**
 * Option parsing utilities
 */

import { InvalidArgumentError } from 'commander';
import type { ParseRules } from 'firecrawl';
import type {
  ScrapeOptions,
  ScrapeFormat,
  ScrapeLocation,
} from '../types/scrape';

/**
 * Valid scrape format values
 */
const VALID_FORMATS: ScrapeFormat[] = [
  'markdown',
  'html',
  'rawHtml',
  'links',
  'images',
  'emails',
  'phoneNumbers',
  'screenshot',
  'summary',
  'changeTracking',
  'json',
  'attributes',
  'branding',
  'network',
  'parse',
];

const NETWORK_URL_PATTERN_MAX_LENGTH = 2048;
const NETWORK_URLS_MAX_COUNT = 10;
const NETWORK_URL_GLOB_SCHEME_REGEX = /^(?:https?|\*):\/\/\S+$/;

function isValidNetworkUrlGlob(val: string): boolean {
  if (val.length === 0 || val.length > NETWORK_URL_PATTERN_MAX_LENGTH) {
    return false;
  }
  if (!NETWORK_URL_GLOB_SCHEME_REGEX.test(val)) {
    return false;
  }
  for (let i = 0; i < val.length; i++) {
    const code = val.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return false;
    }
  }
  return true;
}

/**
 * Parse --network-urls input (single string or repeatable flag array).
 * Splits comma-separated URL globs when followed by a scheme (http://, https://, *://),
 * preserving commas inside URL paths or query strings.
 */
export function parseNetworkUrls(raw: string | string[]): string[] {
  const entries = Array.isArray(raw) ? raw : [raw];
  const result: string[] = [];

  for (const entry of entries) {
    const parts = entry.split(
      /,[\s,]*(?=(?:[a-zA-Z][a-zA-Z0-9+.-]*|\*):\/\/|$)/
    );
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        result.push(trimmed);
      }
    }
  }

  return result;
}

/**
 * Validate network URL glob patterns against /v2/scrape constraints.
 */
export function validateNetworkUrls(urls: string[]): void {
  if (urls.length === 0 || urls.length > NETWORK_URLS_MAX_COUNT) {
    throw new Error(
      `--network-urls requires 1 to ${NETWORK_URLS_MAX_COUNT} URL patterns`
    );
  }

  for (const pattern of urls) {
    if (!isValidNetworkUrlGlob(pattern)) {
      throw new Error(
        `Invalid network URL pattern "${pattern}": each pattern must start with http://, https://, or *:// (max ${NETWORK_URL_PATTERN_MAX_LENGTH} characters, no whitespace or control characters)`
      );
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * Validate that CSS parse rules are a non-empty plain JSON object.
 */
export function validateParseRules(
  rules: unknown
): asserts rules is ParseRules {
  if (!isPlainObject(rules) || Object.keys(rules).length === 0) {
    throw new Error('--parse-rules must be a non-empty JSON object');
  }
}

/**
 * Map from lowercase to correct camelCase format
 */
const FORMAT_MAP: Record<string, ScrapeFormat> = Object.fromEntries(
  VALID_FORMATS.map((f) => [f.toLowerCase(), f])
) as Record<string, ScrapeFormat>;

/**
 * Parse format string into array of ScrapeFormat
 * Handles comma-separated values: "markdown,links,images"
 * Case-insensitive input, returns correct camelCase for API
 */
export function parseFormats(formatString: string): ScrapeFormat[] {
  const inputFormats = formatString
    .split(',')
    .map((f) => f.trim().toLowerCase())
    .filter((f) => f.length > 0);

  // Validate and map to correct casing
  const invalidFormats: string[] = [];
  const validFormats: ScrapeFormat[] = [];

  for (const input of inputFormats) {
    const mapped = FORMAT_MAP[input];
    if (mapped) {
      validFormats.push(mapped);
    } else {
      invalidFormats.push(input);
    }
  }

  if (invalidFormats.length > 0) {
    throw new Error(
      `Invalid format(s): ${invalidFormats.join(', ')}. Valid formats are: ${VALID_FORMATS.join(', ')}`
    );
  }

  // Remove duplicates while preserving order
  return [...new Set(validFormats)];
}

export function parseMaxPages(value: string): number {
  const pages = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isInteger(pages) ||
    pages < 1 ||
    pages > 10000
  ) {
    throw new InvalidArgumentError('must be an integer between 1 and 10000');
  }
  return pages;
}

export function parseCrawlDelay(value: string): number {
  const ms = Number(value);
  if (!/^\d+$/.test(value) || ms < 1 || ms > 60000) {
    throw new InvalidArgumentError(
      'must be between 1 and 60000 milliseconds (the API allows at most 60 seconds)'
    );
  }
  return ms;
}

/**
 * Convert commander options to ScrapeOptions
 */
/**
 * onlyMainContent for a scrape: true with --only-main-content, false with
 * --full-page, and unset otherwise so the API default (main content) applies.
 */
export function onlyMainContentFlag(options: {
  onlyMainContent?: boolean;
  fullPage?: boolean;
}): boolean | undefined {
  if (options.onlyMainContent && options.fullPage) {
    throw new Error('Use either --only-main-content or --full-page, not both');
  }
  return options.fullPage ? false : options.onlyMainContent;
}

export function parseScrapeOptions(options: any): ScrapeOptions {
  // Parse formats from comma-separated string
  let formats: ScrapeFormat[] | undefined;
  if (options.format) {
    formats = parseFormats(options.format);
  }

  // Build location object if country or languages are provided
  let location: ScrapeLocation | undefined;
  if (options.country || options.languages) {
    location = {};
    if (options.country) {
      location.country = options.country;
    }
    if (options.languages) {
      location.languages = options.languages
        .split(',')
        .map((l: string) => l.trim());
    }
  }

  let profile: { name: string; saveChanges?: boolean } | undefined;
  if (options.profile) {
    profile = {
      name: options.profile,
      saveChanges: options.saveChanges,
    };
  }

  return {
    url: options.url,
    domainTools: options.domainTools,
    toolDetail: options.toolDetail,
    formats,
    onlyMainContent: onlyMainContentFlag(options),
    waitFor: options.waitFor,
    screenshot: options.screenshot,
    fullPageScreenshot: options.fullPageScreenshot,
    includeTags: options.includeTags
      ? options.includeTags.split(',').map((t: string) => t.trim())
      : undefined,
    excludeTags: options.excludeTags
      ? options.excludeTags.split(',').map((t: string) => t.trim())
      : undefined,
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    output: options.output,
    pretty: options.pretty,
    json: options.json,
    timing: options.timing,
    maxAge: options.maxAge,
    maxPages: options.maxPages,
    location,
    query: options.query,
    networkUrls:
      options.networkUrls !== undefined
        ? parseNetworkUrls(options.networkUrls)
        : undefined,
    parseRules: options.parseRules,
    linksIncludeText: options.linksIncludeText,
    profile,
    lockdown: options.lockdown,
    redactPII: options.redactPii ?? options.redactPII,
  };
}
