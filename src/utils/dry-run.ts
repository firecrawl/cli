/**
 * Local dry-run request preview builder and formatter.
 * Never includes raw API keys or tokens in output.
 */

import {
  getApiKey,
  getConfig,
  isCustomApiUrl,
  isUsingOAuthLogin,
} from './config';
import { writeOutput } from './output';

const DEFAULT_API_URL = 'https://api.firecrawl.dev';

export type DryRunAuthMode = 'keyless' | 'api-key' | 'oauth' | 'none';

export interface DryRunPreview {
  dryRun: true;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  auth: DryRunAuthMode;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface DryRunBatchPreview {
  dryRun: true;
  requests: Array<Omit<DryRunPreview, 'dryRun'>>;
}

export interface DryRunContext {
  apiKey?: string;
  apiUrl?: string;
  keyless?: boolean;
  keylessCapable?: boolean;
}

/**
 * Resolve the auth mode that would be used for a request, without exposing any secret.
 */
export function resolveDryRunAuth(ctx: DryRunContext): DryRunAuthMode {
  if (ctx.keyless) {
    return 'keyless';
  }

  const hasKey = !!getApiKey(ctx.apiKey);
  if (hasKey) {
    return isUsingOAuthLogin(ctx.apiKey) ? 'oauth' : 'api-key';
  }

  if (ctx.keylessCapable && !isCustomApiUrl(ctx.apiUrl)) {
    return 'keyless';
  }

  return 'none';
}

/**
 * Resolve the target API base URL for dry-run preview.
 */
export function resolveDryRunBaseUrl(ctx: DryRunContext): string {
  if (ctx.keyless) {
    return DEFAULT_API_URL;
  }
  const url = ctx.apiUrl || getConfig().apiUrl || DEFAULT_API_URL;
  return url.replace(/\/+$/, '');
}

/**
 * Build a standardized dry-run preview object.
 */
export function buildDryRunPreview(
  method: DryRunPreview['method'],
  path: string,
  ctx: DryRunContext,
  body?: unknown,
  headers?: Record<string, string>
): DryRunPreview {
  const baseUrl = resolveDryRunBaseUrl(ctx);
  const preview: DryRunPreview = {
    dryRun: true,
    method,
    url: `${baseUrl}${path}`,
    auth: resolveDryRunAuth(ctx),
  };
  if (headers && Object.keys(headers).length > 0) {
    preview.headers = headers;
  }
  if (body !== undefined) {
    preview.body = body;
  }
  return preview;
}

/**
 * Emit a dry-run preview as JSON (respecting --pretty and -o/--output).
 */
export function emitDryRunPreview(
  preview: DryRunPreview | DryRunBatchPreview,
  options: { pretty?: boolean; output?: string }
): void {
  const content = options.pretty
    ? JSON.stringify(preview, null, 2)
    : JSON.stringify(preview);
  writeOutput(content, options.output, !!options.output);
}
