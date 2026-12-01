/**
 * Option parsing utilities
 */

import { InvalidArgumentError } from 'commander';
import type {
  ScrapeOptions,
  ScrapeFormat,
  ScrapeLocation,
  VideoMaxResolution,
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
  'screenshot',
  'summary',
  'changeTracking',
  'json',
  'attributes',
  'branding',
  'audio',
  'video',
];

const VIDEO_MAX_RESOLUTIONS: VideoMaxResolution[] = [
  '144p',
  '240p',
  '360p',
  '480p',
  '720p',
  '1080p',
  '1440p',
  '2160p',
];

const MAX_RESOLUTION_MESSAGE = `maxResolution must be one of ${VIDEO_MAX_RESOLUTIONS.join(', ')}.`;

function isVideoFormat(format: unknown): boolean {
  return (
    format === 'video' ||
    (typeof format === 'object' &&
      format !== null &&
      (format as { type?: unknown }).type === 'video')
  );
}

export function parseMaxResolution(value: string): VideoMaxResolution {
  const preset = VIDEO_MAX_RESOLUTIONS.find(
    (resolution) => resolution === value.trim().toLowerCase()
  );
  if (!preset) {
    throw new InvalidArgumentError(MAX_RESOLUTION_MESSAGE);
  }
  return preset;
}

/**
 * Checks maxResolution on video format objects, and applies a --max-resolution
 * value to the video format, which must be in the list.
 */
export function withMaxResolution(
  formats: unknown[],
  maxResolution?: VideoMaxResolution
): unknown[] {
  for (const format of formats) {
    const value =
      typeof format === 'object' && format !== null && isVideoFormat(format)
        ? (format as { maxResolution?: unknown }).maxResolution
        : undefined;
    if (
      value !== undefined &&
      !VIDEO_MAX_RESOLUTIONS.some((resolution) => resolution === value)
    ) {
      throw new Error(MAX_RESOLUTION_MESSAGE);
    }
  }
  if (maxResolution === undefined) {
    return formats;
  }
  if (!formats.some(isVideoFormat)) {
    throw new Error(
      '--max-resolution applies only to the video format. Add video to --format.'
    );
  }
  return formats.map((format) => {
    if (!isVideoFormat(format)) return format;
    return typeof format === 'object'
      ? { ...format, maxResolution }
      : { type: 'video', maxResolution };
  });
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
    maxResolution: options.maxResolution,
    location,
    query: options.query,
    profile,
    lockdown: options.lockdown,
    redactPII: options.redactPii ?? options.redactPII,
  };
}
