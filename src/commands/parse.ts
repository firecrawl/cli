/**
 * Parse command implementation
 *
 * Uploads a local file to the Firecrawl /v2/parse endpoint and returns the
 * parsed document in the requested format(s). Supported file types:
 *   .html, .htm, .pdf, .docx, .doc, .odt, .rtf, .xlsx, .xls, and raster
 *   images (.png, .jpg, .jpeg, .jp2, .tif, .tiff, .gif, .bmp, .webp, .avif),
 *   which the API OCRs as one-page documents.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { FormatOption } from 'firecrawl';
import type { ParseOptions, ParseResult } from '../types/parse';
import type { ScrapeFormat } from '../types/scrape';
import {
  getClient,
  isKeylessMode,
  KEYLESS_CLI_HEADERS,
  validateKeylessOverride,
} from '../utils/client';
import { getConfig, validateConfig } from '../utils/config';
import { getCliOrigin } from '../utils/agent-origin';
import { buildDryRunPreview, emitDryRunPreview } from '../utils/dry-run';
import { handleScrapeOutput } from '../utils/output';
import { integrationHeaders } from '../utils/integration';
import { apiFetch } from '../utils/oauth';

const DEFAULT_API_URL = 'https://api.firecrawl.dev';

/** File extensions accepted by /v2/parse (mirrors the API controller). */
const SUPPORTED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.pdf',
  '.docx',
  '.doc',
  '.odt',
  '.rtf',
  '.xlsx',
  '.xls',
  // Raster images, OCR'd by the API as one-page documents.
  '.png',
  '.jpg',
  '.jpeg',
  '.jp2',
  '.tif',
  '.tiff',
  '.gif',
  '.bmp',
  '.webp',
  '.avif',
]);

/**
 * Best-effort content-type lookup so the API's kind detector has a hint
 * even if the extension is ambiguous.
 */
const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.rtf': 'application/rtf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jp2': 'image/jp2',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

function outputTiming(
  options: ParseOptions,
  requestStartTime: number,
  requestEndTime: number,
  error?: Error | unknown
): void {
  if (!options.timing) return;

  const duration = requestEndTime - requestStartTime;
  const info: Record<string, string> = {
    file: options.file,
    requestTime: new Date(requestStartTime).toISOString(),
    duration: `${duration}ms`,
    status: error ? 'error' : 'success',
  };
  if (error) {
    info.error = error instanceof Error ? error.message : 'Unknown error';
  }
  console.error('Timing:', JSON.stringify(info, null, 2));
}

function isParseEndpointFormat(
  format: ScrapeFormat
): format is Exclude<ScrapeFormat, 'network' | 'parse'> {
  return format !== 'network' && format !== 'parse';
}

/**
 * Build the `formats` array sent to the API (mirrors scrape's behavior).
 */
function buildFormats(options: ParseOptions): FormatOption[] {
  const formats: FormatOption[] = [];

  if (options.formats && options.formats.length > 0) {
    // network and parse are scrape-only; executeParse rejects them up front.
    formats.push(...options.formats.filter(isParseEndpointFormat));
  }

  if (options.query) {
    formats.push({ type: 'query', prompt: options.query } as any);
  }

  if (formats.length === 0) {
    formats.push('markdown');
  }

  return formats;
}

/**
 * Build the JSON `options` payload uploaded alongside the file.
 */
function buildOptionsPayload(options: ParseOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    formats: buildFormats(options),
    integration: 'cli',
    origin: getCliOrigin(),
  };

  if (options.onlyMainContent !== undefined) {
    payload.onlyMainContent = options.onlyMainContent;
  }
  if (options.includeTags && options.includeTags.length > 0) {
    payload.includeTags = options.includeTags;
  }
  if (options.excludeTags && options.excludeTags.length > 0) {
    payload.excludeTags = options.excludeTags;
  }
  if (options.timeout !== undefined) {
    payload.timeout = options.timeout;
  }
  if (options.location) {
    payload.location = options.location;
  }

  return payload;
}

function validateParseInput(options: ParseOptions): {
  filePath: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
} {
  validateKeylessOverride(options);

  if (options.formats?.includes('network')) {
    throw new Error('The network format is not supported by firecrawl parse');
  }
  if (options.formats?.includes('parse')) {
    throw new Error('The parse format is not supported by firecrawl parse');
  }

  const filePath = path.resolve(options.file);

  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${options.file}`);
  }

  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${options.file}`);
  }

  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported file type "${ext || '(none)'}". ` +
        `Supported extensions: ${[...SUPPORTED_EXTENSIONS].join(', ')}`
    );
  }

  return {
    filePath,
    filename: path.basename(filePath),
    contentType: CONTENT_TYPE_BY_EXT[ext] ?? 'application/octet-stream',
    sizeBytes: stat.size,
  };
}

/**
 * Execute the parse command by POSTing a multipart upload to /v2/parse.
 */
export async function executeParse(
  options: ParseOptions
): Promise<ParseResult> {
  let fileInfo: {
    filePath: string;
    filename: string;
    contentType: string;
    sizeBytes: number;
  };
  try {
    fileInfo = validateParseInput(options);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }

  const keyless = isKeylessMode(
    options.apiKey,
    options.apiUrl,
    options.keyless
  );

  // Ensure auth/url is resolved through the same config pipeline scrape uses
  // (skipped when keyless is forced so stored credentials are ignored).
  if (!keyless && (options.apiKey || options.apiUrl)) {
    getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
  }

  const config = getConfig();
  const apiKey = keyless ? undefined : options.apiKey || config.apiKey;
  if (!keyless) {
    validateConfig(apiKey);
  }

  const apiUrl = (
    keyless
      ? DEFAULT_API_URL
      : options.apiUrl || config.apiUrl || DEFAULT_API_URL
  ).replace(/\/$/, '');

  const buffer = fs.readFileSync(fileInfo.filePath);

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(buffer)], { type: fileInfo.contentType }),
    fileInfo.filename
  );
  form.append('options', JSON.stringify(buildOptionsPayload(options)));

  const requestStartTime = Date.now();

  try {
    const response = await apiFetch(`${apiUrl}/v2/parse`, {
      method: 'POST',
      // Multipart options are parsed after auth, so the header carries the
      // CLI origin to the keyless check.
      headers: {
        ...(!keyless && apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(keyless ? KEYLESS_CLI_HEADERS : {}),
        ...integrationHeaders(),
      },
      body: form,
    });

    const requestEndTime = Date.now();
    outputTiming(options, requestStartTime, requestEndTime);

    const payload = (await response.json().catch(() => ({}))) as any;

    if (!response.ok || payload?.success === false) {
      const message =
        payload?.error ||
        `HTTP ${response.status}: ${response.statusText || 'Request failed'}`;
      return { success: false, error: message };
    }

    return {
      success: true,
      data: payload?.data ?? payload,
    };
  } catch (error) {
    const requestEndTime = Date.now();
    outputTiming(options, requestStartTime, requestEndTime, error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * Handle parse command output. Reuses the scrape output formatter since the
 * /v2/parse response shape matches /v2/scrape.
 */
export async function handleParseCommand(options: ParseOptions): Promise<void> {
  if (options.dryRun) {
    let fileInfo: {
      filePath: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
    };
    try {
      fileInfo = validateParseInput(options);
    } catch (error) {
      console.error(
        'Error:',
        error instanceof Error ? error.message : 'Unknown error occurred'
      );
      process.exit(1);
      return;
    }

    const preview = buildDryRunPreview(
      'POST',
      '/v2/parse',
      {
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        keyless: options.keyless,
        keylessCapable: true,
      },
      {
        file: {
          path: options.file,
          filename: fileInfo.filename,
          contentType: fileInfo.contentType,
          sizeBytes: fileInfo.sizeBytes,
        },
        options: buildOptionsPayload(options),
      }
    );
    emitDryRunPreview(preview, options);
    return;
  }

  const result = await executeParse(options);

  if (options.query && result.success && result.data?.answer) {
    const { writeOutput } = await import('../utils/output');
    writeOutput(result.data.answer, options.output, !!options.output);
    return;
  }

  const effectiveFormats: ScrapeFormat[] =
    options.formats && options.formats.length > 0
      ? [...options.formats]
      : ['markdown'];

  handleScrapeOutput(
    result,
    effectiveFormats,
    options.output,
    options.pretty,
    options.json
  );
}
