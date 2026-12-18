/**
 * Output shaping utilities: field selection and character truncation.
 */

import { InvalidArgumentError } from 'commander';

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_SEGMENT_PATTERN = /^[A-Za-z0-9_$:-]+$/;

/**
 * Content-heavy string fields eligible for truncation inside JSON records.
 * Identifiers, URLs, statuses, timestamps, and short metadata keys are never truncated.
 */
const TRUNCATABLE_FIELDS = new Set([
  'markdown',
  'html',
  'rawHtml',
  'summary',
  'description',
  'snippet',
  'abstract',
  'content',
  'text',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse and validate --max-chars as a positive integer (>= 1).
 */
export function parseMaxChars(raw: string): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError('must be a positive integer (>= 1)');
  }
  return parsed;
}

/**
 * Parse comma-separated dot-path field names (e.g. "title,url,metadata.statusCode").
 * Rejects empty lists, empty/invalid segments, and prototype-pollution segments.
 */
export function parseSelectFields(raw: string): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('--select requires at least one field name');
  }

  const parts = raw.split(',');
  const fields: string[] = [];
  const seen = new Set<string>();

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(
        `Invalid --select value "${raw}": field names cannot be empty`
      );
    }

    const segments = trimmed.split('.');
    for (const segment of segments) {
      if (!segment || segment !== segment.trim()) {
        throw new Error(
          `Invalid field path "${trimmed}" in --select: empty or whitespace segment`
        );
      }
      if (FORBIDDEN_SEGMENTS.has(segment)) {
        throw new Error(
          `Invalid field path "${trimmed}" in --select: "${segment}" is not allowed`
        );
      }
      if (!VALID_SEGMENT_PATTERN.test(segment)) {
        throw new Error(
          `Invalid field path "${trimmed}" in --select: invalid segment "${segment}"`
        );
      }
    }

    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      fields.push(trimmed);
    }
  }

  if (fields.length === 0) {
    throw new Error('--select requires at least one field name');
  }

  return fields;
}

function readDotPath(
  source: Record<string, unknown>,
  segments: string[]
): { found: boolean; value: unknown } {
  let current: unknown = source;
  for (const segment of segments) {
    if (
      !isPlainRecord(current) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function writeDotPath(
  target: Record<string, unknown>,
  segments: string[],
  value: unknown
): void {
  let current = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    const existing = Object.prototype.hasOwnProperty.call(current, segment)
      ? current[segment]
      : undefined;
    if (isPlainRecord(existing)) {
      // Shallow clone so we never mutate an object referenced from the source record.
      const next = { ...existing };
      current[segment] = next;
      current = next;
    } else {
      const next: Record<string, unknown> = {};
      current[segment] = next;
      current = next;
    }
  }

  const leaf = segments[segments.length - 1];
  current[leaf] = value;
}

/**
 * Project only requested dot-paths from a record (or each element of an array).
 * Preserves nested object structure and silently ignores missing paths.
 */
export function selectFields(record: unknown, fields: string[]): unknown {
  if (Array.isArray(record)) {
    return record.map((item) => selectFields(item, fields));
  }

  if (!isPlainRecord(record)) {
    return record;
  }

  const projected: Record<string, unknown> = {};

  for (const field of fields) {
    const segments = field.split('.');
    if (
      segments.length === 0 ||
      segments.some((seg) => !seg || FORBIDDEN_SEGMENTS.has(seg))
    ) {
      continue;
    }

    const { found, value } = readDotPath(record, segments);
    if (!found) {
      continue;
    }

    writeDotPath(projected, segments, value);
  }

  return projected;
}

function truncateString(
  str: string,
  maxChars: number
): { value: string; truncated: boolean } {
  if (str.length <= maxChars) {
    return { value: str, truncated: false };
  }
  const codePoints = Array.from(str);
  if (codePoints.length <= maxChars) {
    return { value: str, truncated: false };
  }
  return {
    value: codePoints.slice(0, maxChars).join(''),
    truncated: true,
  };
}

function truncateNode(
  node: unknown,
  maxChars: number,
  parentKey?: string
): { value: unknown; truncated: boolean } {
  if (node === null || node === undefined) {
    return { value: node, truncated: false };
  }

  if (Array.isArray(node)) {
    let truncated = false;
    const next = node.map((item) => {
      if (parentKey === 'highlights' && typeof item === 'string') {
        const res = truncateString(item, maxChars);
        if (res.truncated) truncated = true;
        return res.value;
      }
      if (typeof item === 'object' && item !== null) {
        const res = truncateNode(item, maxChars);
        if (res.truncated) truncated = true;
        return res.value;
      }
      return item;
    });
    return { value: next, truncated };
  }

  if (typeof node === 'object') {
    let truncated = false;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      let nextVal: unknown;
      if (typeof val === 'string' && TRUNCATABLE_FIELDS.has(key)) {
        const res = truncateString(val, maxChars);
        if (res.truncated) truncated = true;
        nextVal = res.value;
      } else if (typeof val === 'object' && val !== null) {
        const res = truncateNode(val, maxChars, key);
        if (res.truncated) truncated = true;
        nextVal = res.value;
      } else {
        nextVal = val;
      }
      if (key === '__proto__') {
        Object.defineProperty(out, key, {
          value: nextVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[key] = nextVal;
      }
    }
    return { value: out, truncated };
  }

  return { value: node, truncated: false };
}

/**
 * Truncate strings (or content fields inside JSON objects/arrays) to at most maxChars characters.
 * Reports whether any string was shortened.
 */
export function truncateChars(
  value: unknown,
  maxChars: number
): { value: unknown; truncated: boolean } {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new Error('--max-chars must be a positive integer (>= 1)');
  }

  if (typeof value === 'string') {
    return truncateString(value, maxChars);
  }

  return truncateNode(value, maxChars);
}
