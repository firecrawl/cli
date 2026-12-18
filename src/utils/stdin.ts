/**
 * Stdin URL reading helpers for Unix pipe workflows.
 */

import { isUrl, normalizeUrl } from './url';

/**
 * Parse newline-separated URLs from text, ignoring blank lines and # comments.
 */
export function parseUrlLines(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

/**
 * Read and validate newline-separated URLs from a readable stream (defaults to process.stdin).
 */
export async function readUrlsFromStream(
  stream: NodeJS.ReadableStream = process.stdin
): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf-8')
        : Buffer.from(chunk as Uint8Array)
    );
  }
  const raw = Buffer.concat(chunks).toString('utf-8');
  const lines = parseUrlLines(raw);
  for (const line of lines) {
    if (!isUrl(line)) {
      throw new Error(`Invalid URL on stdin: ${line}`);
    }
  }
  return lines;
}

/**
 * Merge, normalize, and deduplicate URLs in order.
 */
export function mergeAndNormalizeUrls(urlGroups: string[][]): string[] {
  const combined: string[] = [];
  for (const group of urlGroups) {
    for (const url of group) {
      const trimmed = url.trim();
      if (trimmed) {
        combined.push(normalizeUrl(trimmed));
      }
    }
  }
  return [...new Set(combined)];
}
