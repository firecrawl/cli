/**
 * RFC 8628 OAuth 2.0 Device Authorization Grant client for CLI login.
 */

import { bold, dim, isInteractive, orange, reset } from './terminal';
import type { StoredOAuthLogin } from './credentials';
import {
  OAUTH_CLIENT_ID,
  OAUTH_SCOPE,
  parseTokenResponse,
  tokenEndpoint,
} from './oauth';

export const DEVICE_CLIENT_ID = OAUTH_CLIENT_ID;
export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
export const DEFAULT_DEVICE_INTERVAL_SECONDS = 5;
export const DEFAULT_DEVICE_EXPIRES_IN_SECONDS = 900;
export const SLOW_DOWN_INCREMENT_SECONDS = 5;
export const DEVICE_REQUEST_TIMEOUT_MS = 10_000;
export const MAX_DEVICE_TRANSIENT_FAILURES = 5;
export const MAX_DEVICE_BACKOFF_SECONDS = 30;

const DEFAULT_WEB_URL = 'https://www.firecrawl.dev';

/** API key session from the legacy browser login fallback. */
export interface ApiKeyLoginSession {
  apiKey: string;
  apiUrl: string;
  teamName?: string;
}

export type DeviceLoginResult =
  | { oauth: StoredOAuthLogin }
  | ApiKeyLoginSession;

export interface DeviceCliMetadata {
  cli_version?: string;
  os_platform?: string;
  node_version?: string;
  hostname?: string;
  detected_agents?: string;
  source?: string;
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface HeadlessEnvOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  noBrowser?: boolean;
}

export interface RequestDeviceCodeOptions {
  metadata?: DeviceCliMetadata | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
}

export interface PollDeviceTokenOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
}

export interface WaitForDeviceAuthOptions {
  signal?: AbortSignal;
  handleSigint?: boolean;
  startedAt?: number;
  timeoutMs?: number;
  maxTransientFailures?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface DeviceLoginOptions {
  noBrowser?: boolean;
  metadata?: DeviceCliMetadata | null;
  openBrowser?: (url: string) => Promise<void>;
  fallbackToBrowser?: boolean;
  onFallbackToBrowser?: (
    webUrl: string,
    reason: DeviceFlowUnavailableError
  ) => Promise<ApiKeyLoginSession>;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  handleSigint?: boolean;
  timeoutMs?: number;
  maxTransientFailures?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type DeviceTokenPollResult =
  | { status: 'complete'; login: StoredOAuthLogin }
  | { status: 'authorization_pending' }
  | { status: 'slow_down' }
  | { status: 'rate_limited'; retryAfterSeconds: number | null }
  | { status: 'access_denied'; description?: string }
  | { status: 'expired_token'; description?: string }
  | { status: 'invalid_grant'; description?: string }
  | {
      status: 'protocol_error';
      httpStatus: number;
      errorCode: string;
      description?: string;
    }
  | {
      status: 'unavailable';
      httpStatus: number;
      errorCode?: string;
      description?: string;
    }
  | { status: 'transient_error'; detail: string };

/**
 * Thrown when the target web origin does not support device authorization
 * (HTTP 404 or 503 temporarily_unavailable).
 */
export class DeviceFlowUnavailableError extends Error {
  readonly host: string;
  readonly httpStatus: number;
  readonly errorCode?: string;

  constructor(
    host: string,
    httpStatus: number,
    errorCode?: string,
    description?: string
  ) {
    const detail = errorCode
      ? `HTTP ${httpStatus}: ${errorCode}`
      : `HTTP ${httpStatus}`;
    const suffix = description ? ` (${description})` : '';
    super(
      `Device login is not available on ${host} (${detail})${suffix}. Run "firecrawl login --method browser" or "firecrawl login --api-key <key>" instead.`
    );
    this.name = 'DeviceFlowUnavailableError';
    this.host = host;
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
  }
}

/**
 * Thrown when device authorization is interrupted by SIGINT or an AbortSignal.
 */
export class DeviceAuthAbortedError extends Error {
  readonly interruptedBySigint: boolean;

  constructor(interruptedBySigint: boolean = false) {
    super('Login cancelled.');
    this.name = 'DeviceAuthAbortedError';
    this.interruptedBySigint = interruptedBySigint;
  }
}

/**
 * Thrown for non-retryable RFC 8628 protocol errors (e.g. invalid_client, invalid_request).
 */
export class DeviceAuthProtocolError extends Error {
  readonly host: string;
  readonly httpStatus: number;
  readonly errorCode: string;

  constructor(
    host: string,
    httpStatus: number,
    errorCode: string,
    description?: string
  ) {
    const detail = description ? `${errorCode}: ${description}` : errorCode;
    super(
      `${host} rejected device authorization (HTTP ${httpStatus}: ${detail}). Run "firecrawl login" to try again.`
    );
    this.name = 'DeviceAuthProtocolError';
    this.host = host;
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeFetchError(error: unknown): string {
  const base = errorMessage(error);
  const cause =
    error instanceof Error
      ? (error as Error & { cause?: unknown }).cause
      : undefined;
  if (!cause) return base;

  const causeText = errorMessage(cause).replace(/\s*\.\s*$/, '');
  const causeCode = (cause as { code?: unknown }).code;
  const code = typeof causeCode === 'string' ? ` (${causeCode})` : '';
  return causeText && causeText !== base
    ? `${base}: ${causeText}${code}`
    : `${base}${code}`;
}

function hostLabel(webUrl: string): string {
  try {
    return new URL(webUrl).host;
  } catch {
    return webUrl;
  }
}

function debugLog(message: string): void {
  if (process.env.FIRECRAWL_DEBUG) {
    process.stderr.write(`[firecrawl] ${message}\n`);
  }
}

function normalizePositiveNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

/**
 * Validate that an authentication URL uses http or https and contains no control characters.
 */
export function validateAuthUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new Error('Invalid authentication URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid authentication URL');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `Unsupported authentication URL protocol: ${parsed.protocol}`
    );
  }

  return parsed.href;
}

/**
 * Format an 8-character user code with a hyphen in the middle (XXXX-XXXX).
 */
export function formatUserCode(userCode: string): string {
  const cleaned = userCode.trim().replace(/-/g, '').toUpperCase();
  if (cleaned.length === 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return userCode.trim().toUpperCase();
}

/**
 * Parse a Retry-After header (delta-seconds or HTTP-date) into whole seconds.
 */
export function parseRetryAfterSeconds(
  headerValue: string | null,
  nowMs: number = Date.now()
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }

  if (/[a-zA-Z]{3}/.test(trimmed)) {
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      const deltaSeconds = Math.ceil((parsedDate - nowMs) / 1000);
      return deltaSeconds > 0 ? deltaSeconds : 0;
    }
  }

  return null;
}

/**
 * Detect environments where a local GUI browser is unavailable or disabled.
 */
export function isHeadlessEnvironment(
  options: HeadlessEnvOptions = {}
): boolean {
  if (options.noBrowser) {
    return true;
  }

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  const browserEnv = env.BROWSER?.trim().toLowerCase();
  if (browserEnv === 'none' || browserEnv === 'false') {
    return true;
  }

  const noBrowserEnv = env.FIRECRAWL_NO_BROWSER?.trim().toLowerCase();
  if (noBrowserEnv === '1' || noBrowserEnv === 'true') {
    return true;
  }

  const ciEnv = env.CI?.trim().toLowerCase();
  if (ciEnv === '1' || ciEnv === 'true') {
    return true;
  }

  if (
    Boolean(env.SSH_CONNECTION?.trim()) ||
    Boolean(env.SSH_CLIENT?.trim()) ||
    Boolean(env.SSH_TTY?.trim())
  ) {
    return true;
  }

  if (platform === 'darwin' || platform === 'win32') {
    return false;
  }

  const hasDisplay =
    Boolean(env.DISPLAY?.trim()) || Boolean(env.WAYLAND_DISPLAY?.trim());
  return !hasDisplay;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DeviceAuthAbortedError(false));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DeviceAuthAbortedError(false));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withSigintAbort<T>(
  externalSignal: AbortSignal | undefined,
  attachSigint: boolean,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new DeviceAuthAbortedError(false);
  }

  const controller = new AbortController();
  let interruptedBySigint = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  const onSigint = () => {
    interruptedBySigint = true;
    controller.abort();
  };

  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  if (attachSigint) {
    process.once('SIGINT', onSigint);
  }

  try {
    return await fn(controller.signal);
  } catch (error) {
    if (error instanceof DeviceAuthAbortedError) {
      throw new DeviceAuthAbortedError(
        interruptedBySigint || error.interruptedBySigint
      );
    }
    if (controller.signal.aborted) {
      throw new DeviceAuthAbortedError(interruptedBySigint);
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (attachSigint) {
      process.removeListener('SIGINT', onSigint);
    }
  }
}

interface JsonFetchResult {
  response: Response;
  parsed: Record<string, unknown> | null;
}

/**
 * Fetch and read the response body under one shared timeout and abort controller
 * so a stalled response body cannot hang past timeoutMs or ignore cancellation.
 */
async function fetchJsonWithAbort(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<JsonFetchResult> {
  if (signal?.aborted) {
    throw new DeviceAuthAbortedError(false);
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    const textPromise = response.text();
    // Prevent unhandled rejections if the body stream aborts after racing.
    textPromise.catch(() => {});

    const text = await new Promise<string>((resolve, reject) => {
      const onBodyAbort = () => {
        response.body?.cancel().catch(() => {});
        reject(
          signal?.aborted
            ? new DeviceAuthAbortedError(false)
            : new Error(`Request timed out after ${timeoutMs}ms`)
        );
      };
      if (controller.signal.aborted) {
        onBodyAbort();
        return;
      }
      controller.signal.addEventListener('abort', onBodyAbort, { once: true });
      textPromise.then(
        (value) => {
          controller.signal.removeEventListener('abort', onBodyAbort);
          resolve(value);
        },
        (err) => {
          controller.signal.removeEventListener('abort', onBodyAbort);
          reject(err);
        }
      );
    });

    let parsed: Record<string, unknown> | null = null;
    if (text.trim()) {
      try {
        const value = JSON.parse(text);
        if (value && typeof value === 'object') {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
    }
    return { response, parsed };
  } catch (error) {
    if (signal?.aborted) {
      throw new DeviceAuthAbortedError(false);
    }
    if (timedOut) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

function readOptionalString(
  obj: Record<string, unknown> | null,
  key: string
): string | undefined {
  const value = obj?.[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeDisplayText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const cleaned = text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatHttpDetail(
  response: Response,
  errorCode?: string,
  description?: string
): string {
  if (errorCode && description) {
    return `HTTP ${response.status}: ${errorCode} (${description})`;
  }
  if (errorCode) {
    return `HTTP ${response.status}: ${errorCode}`;
  }
  if (description) {
    return `HTTP ${response.status}: ${description}`;
  }
  return `HTTP ${response.status} ${response.statusText}`.trim();
}

function normalizeWebOrigin(webUrl: string): string {
  const validated = validateAuthUrl(webUrl);
  return validated.replace(/\/+$/, '');
}

/**
 * Step 1: Request a device code and user verification code from the server.
 */
export async function requestDeviceCode(
  webUrl: string = DEFAULT_WEB_URL,
  options: RequestDeviceCodeOptions = {}
): Promise<DeviceCodeResponse> {
  const normalizedWebUrl = normalizeWebOrigin(webUrl);
  const host = hostLabel(normalizedWebUrl);
  const endpoint = `${normalizedWebUrl}/api/auth/device/code`;
  const timeoutMs = options.timeoutMs ?? DEVICE_REQUEST_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  const body: Record<string, string> = {
    client_id: DEVICE_CLIENT_ID,
    scope: OAUTH_SCOPE,
  };

  const metadata = options.metadata;
  if (metadata) {
    if (metadata.cli_version?.trim()) {
      body.cli_version = metadata.cli_version.trim().slice(0, 64);
    }
    if (metadata.os_platform?.trim()) {
      body.os_platform = metadata.os_platform.trim().slice(0, 64);
    }
    if (metadata.node_version?.trim()) {
      body.node_version = metadata.node_version.trim().slice(0, 64);
    }
    if (metadata.hostname?.trim()) {
      body.hostname = metadata.hostname.trim().slice(0, 128);
    }
    if (metadata.detected_agents?.trim()) {
      body.detected_agents = metadata.detected_agents.trim().slice(0, 256);
    }
    if (metadata.source?.trim()) {
      body.source = metadata.source.trim().slice(0, 64);
    }
  }

  let response: Response;
  let parsed: Record<string, unknown> | null;
  try {
    ({ response, parsed } = await fetchJsonWithAbort(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
      options.signal
    ));
  } catch (error) {
    if (error instanceof DeviceAuthAbortedError) {
      throw error;
    }
    throw new Error(
      `Cannot reach ${host} to start device login: ${describeFetchError(error)}. Check your network connection or pass --web-url <url>.`
    );
  }
  const errorCode = sanitizeDisplayText(readOptionalString(parsed, 'error'));
  const errorDescription = sanitizeDisplayText(
    readOptionalString(parsed, 'error_description')
  );

  if (!response.ok) {
    if (response.status === 404 || response.status === 503) {
      throw new DeviceFlowUnavailableError(
        host,
        response.status,
        errorCode,
        errorDescription
      );
    }

    if (response.status === 429) {
      const retryAfter = parseRetryAfterSeconds(
        response.headers.get('Retry-After'),
        now()
      );
      const waitHint =
        retryAfter !== null && retryAfter > 0
          ? ` Please wait ${retryAfter} seconds and try again.`
          : ' Please wait a moment and try again.';
      throw new Error(`Too many device login requests to ${host}.${waitHint}`);
    }

    if (response.status >= 400 && response.status < 500) {
      throw new DeviceAuthProtocolError(
        host,
        response.status,
        errorCode || `http_${response.status}`,
        errorDescription
      );
    }

    throw new Error(
      `${host} could not start device login (${formatHttpDetail(response, errorCode, errorDescription)}). Please try again in a moment.`
    );
  }

  const deviceCode = readOptionalString(parsed, 'device_code');
  const userCode = readOptionalString(parsed, 'user_code');
  const rawVerificationUri = readOptionalString(parsed, 'verification_uri');

  if (!deviceCode || !userCode || !rawVerificationUri) {
    throw new Error(
      `${host} returned an incomplete device authorization response.`
    );
  }

  if (/[\u0000-\u001f\u007f-\u009f]/.test(userCode)) {
    throw new Error(`${host} returned an invalid device login code.`);
  }

  const verificationUri = validateAuthUrl(rawVerificationUri);
  let verificationUriComplete: string | undefined;
  const rawCompleteUri = readOptionalString(
    parsed,
    'verification_uri_complete'
  );
  if (rawCompleteUri) {
    try {
      const validatedComplete = validateAuthUrl(rawCompleteUri);
      if (
        new URL(validatedComplete).origin === new URL(verificationUri).origin
      ) {
        verificationUriComplete = validatedComplete;
      }
    } catch {
      // Fall back to verification_uri if the complete URI is malformed.
    }
  }

  const expiresIn = normalizePositiveNumber(
    parsed?.expires_in,
    DEFAULT_DEVICE_EXPIRES_IN_SECONDS
  );
  const interval = normalizePositiveNumber(
    parsed?.interval,
    DEFAULT_DEVICE_INTERVAL_SECONDS
  );

  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    expires_in: expiresIn,
    interval,
  };
}

/**
 * Step 2 (single poll): Poll the token endpoint once for device authorization status.
 */
export async function pollDeviceToken(
  webUrl: string,
  deviceCode: string,
  options: PollDeviceTokenOptions = {}
): Promise<DeviceTokenPollResult> {
  const normalizedWebUrl = normalizeWebOrigin(webUrl);
  const endpoint = tokenEndpoint(normalizedWebUrl);
  const timeoutMs = options.timeoutMs ?? DEVICE_REQUEST_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  let response: Response;
  let parsed: Record<string, unknown> | null;
  try {
    ({ response, parsed } = await fetchJsonWithAbort(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: DEVICE_GRANT_TYPE,
          device_code: deviceCode,
          client_id: DEVICE_CLIENT_ID,
        }).toString(),
      },
      timeoutMs,
      options.signal
    ));
  } catch (error) {
    if (error instanceof DeviceAuthAbortedError) {
      throw error;
    }
    return { status: 'transient_error', detail: describeFetchError(error) };
  }
  const errorCode = sanitizeDisplayText(readOptionalString(parsed, 'error'));
  const errorDescription = sanitizeDisplayText(
    readOptionalString(parsed, 'error_description')
  );

  if (response.ok) {
    const tokens = parseTokenResponse(parsed, now());
    if (tokens?.refreshToken) {
      return {
        status: 'complete',
        login: {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          webUrl: normalizedWebUrl,
        },
      };
    }

    // The device code is spent, so polling again cannot succeed.
    return {
      status: 'protocol_error',
      httpStatus: response.status,
      errorCode: 'invalid_token_response',
      description: 'missing access or refresh token',
    };
  }

  if (response.status === 429) {
    return {
      status: 'rate_limited',
      retryAfterSeconds: parseRetryAfterSeconds(
        response.headers.get('Retry-After'),
        now()
      ),
    };
  }

  if (response.status === 404) {
    return {
      status: 'unavailable',
      httpStatus: 404,
      errorCode,
      description: errorDescription,
    };
  }

  if (response.status === 503 && errorCode === 'temporarily_unavailable') {
    return {
      status: 'unavailable',
      httpStatus: 503,
      errorCode,
      description: errorDescription,
    };
  }

  if (response.status >= 500) {
    return {
      status: 'transient_error',
      detail: formatHttpDetail(response, errorCode, errorDescription),
    };
  }

  switch (errorCode) {
    case 'authorization_pending':
      return { status: 'authorization_pending' };
    case 'slow_down':
      return { status: 'slow_down' };
    case 'access_denied':
      return { status: 'access_denied', description: errorDescription };
    case 'expired_token':
      return { status: 'expired_token', description: errorDescription };
    case 'invalid_grant':
      return { status: 'invalid_grant', description: errorDescription };
    case 'invalid_client':
    case 'invalid_request':
    case 'unsupported_grant_type':
      return {
        status: 'protocol_error',
        httpStatus: response.status,
        errorCode,
        description: errorDescription,
      };
    default:
      return {
        status: 'protocol_error',
        httpStatus: response.status,
        errorCode: errorCode || `http_${response.status}`,
        description: errorDescription,
      };
  }
}

/**
 * Poll the device token endpoint until approved, denied, expired, or aborted.
 */
export async function waitForDeviceAuth(
  webUrl: string,
  deviceAuth: DeviceCodeResponse,
  options: WaitForDeviceAuthOptions = {}
): Promise<StoredOAuthLogin> {
  const normalizedWebUrl = normalizeWebOrigin(webUrl);
  const host = hostLabel(normalizedWebUrl);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepWithAbort;
  const maxTransientFailures =
    options.maxTransientFailures ?? MAX_DEVICE_TRANSIENT_FAILURES;

  let intervalSeconds = normalizePositiveNumber(
    deviceAuth.interval,
    DEFAULT_DEVICE_INTERVAL_SECONDS
  );
  const expiresInSeconds = normalizePositiveNumber(
    deviceAuth.expires_in,
    DEFAULT_DEVICE_EXPIRES_IN_SECONDS
  );
  const startedAt = options.startedAt ?? now();
  const deadline = startedAt + expiresInSeconds * 1000;
  let nextWaitMs = intervalSeconds * 1000;
  let transientFailures = 0;
  let dots = 0;
  let printedNonTtyWait = false;
  const interactiveStdout = isInteractive(process.stdout);

  const clearLine = (): void => {
    if (interactiveStdout) {
      process.stdout.write('\r' + ' '.repeat(50) + '\r');
    }
  };

  const renderWaiting = (): void => {
    if (interactiveStdout) {
      process.stdout.write(
        `\rWaiting for authorization${'.'.repeat(dots % 4).padEnd(3)} `
      );
      dots += 1;
    } else if (!printedNonTtyWait) {
      console.log('Waiting for authorization...');
      printedNonTtyWait = true;
    }
  };

  return withSigintAbort(
    options.signal,
    options.handleSigint ?? true,
    async (signal) => {
      try {
        while (true) {
          const remainingMs = deadline - now();
          if (remainingMs <= 0) {
            throw new Error(
              'Login code expired. Run "firecrawl login" to start a new session.'
            );
          }

          renderWaiting();

          const sleepMs = Math.min(nextWaitMs, remainingMs);
          await sleep(sleepMs, signal);

          if (now() >= deadline) {
            throw new Error(
              'Login code expired. Run "firecrawl login" to start a new session.'
            );
          }

          const result = await pollDeviceToken(
            normalizedWebUrl,
            deviceAuth.device_code,
            {
              signal,
              timeoutMs: options.timeoutMs,
              now,
            }
          );

          switch (result.status) {
            case 'complete':
              return result.login;

            case 'authorization_pending':
              transientFailures = 0;
              nextWaitMs = intervalSeconds * 1000;
              break;

            case 'slow_down':
              transientFailures = 0;
              intervalSeconds += SLOW_DOWN_INCREMENT_SECONDS;
              nextWaitMs = intervalSeconds * 1000;
              debugLog(
                `device poll received slow_down; interval increased to ${intervalSeconds}s`
              );
              break;

            case 'rate_limited':
              transientFailures = 0;
              if (result.retryAfterSeconds !== null) {
                const waitSeconds = Math.max(
                  result.retryAfterSeconds,
                  intervalSeconds
                );
                nextWaitMs = waitSeconds * 1000;
                debugLog(
                  `device poll rate limited; waiting ${waitSeconds}s per Retry-After`
                );
              } else {
                intervalSeconds += SLOW_DOWN_INCREMENT_SECONDS;
                nextWaitMs = intervalSeconds * 1000;
                debugLog(
                  `device poll rate limited; interval increased to ${intervalSeconds}s`
                );
              }
              break;

            case 'access_denied':
              throw new Error(
                result.description
                  ? `Authorization denied: ${result.description}`
                  : 'Authorization was denied. Run "firecrawl login" to try again.'
              );

            case 'expired_token':
              throw new Error(
                'Login code expired. Run "firecrawl login" to start a new session.'
              );

            case 'invalid_grant':
              throw new Error(
                result.description
                  ? `Device login failed (${result.description}). Run "firecrawl login" to start a new session.`
                  : 'Device authorization code is invalid or was already used. Run "firecrawl login" to start a new session.'
              );

            case 'protocol_error':
              throw new DeviceAuthProtocolError(
                host,
                result.httpStatus,
                result.errorCode,
                result.description
              );

            case 'unavailable':
              throw new DeviceFlowUnavailableError(
                host,
                result.httpStatus,
                result.errorCode,
                result.description
              );

            case 'transient_error': {
              transientFailures += 1;
              debugLog(
                `device poll transient error (${transientFailures}/${maxTransientFailures}) for ${host}: ${result.detail}`
              );
              if (transientFailures >= maxTransientFailures) {
                throw new Error(
                  `${host} could not complete device login after ${transientFailures} attempts: ${result.detail}. Please try again in a moment.`
                );
              }
              const maxBackoffSeconds = Math.max(
                MAX_DEVICE_BACKOFF_SECONDS,
                intervalSeconds
              );
              const backoffSeconds = Math.max(
                intervalSeconds,
                Math.min(
                  intervalSeconds * 2 ** (transientFailures - 1),
                  maxBackoffSeconds
                )
              );
              nextWaitMs = backoffSeconds * 1000;
              break;
            }
          }
        }
      } finally {
        clearLine();
      }
    }
  );
}

/**
 * Perform the full RFC 8628 device authorization login flow.
 */
export async function deviceLogin(
  webUrl: string = DEFAULT_WEB_URL,
  options: DeviceLoginOptions = {}
): Promise<DeviceLoginResult> {
  const normalizedWebUrl = normalizeWebOrigin(webUrl);
  const now = options.now ?? Date.now;
  const headless = isHeadlessEnvironment({
    platform: options.platform,
    env: options.env,
    noBrowser: options.noBrowser,
  });

  try {
    return await withSigintAbort(
      options.signal,
      options.handleSigint ?? true,
      async (signal) => {
        const startedAt = now();
        const deviceAuth = await requestDeviceCode(normalizedWebUrl, {
          metadata: options.metadata,
          signal,
          timeoutMs: options.timeoutMs,
          now,
        });

        const formattedCode = formatUserCode(deviceAuth.user_code);

        console.log('');
        console.log('To authenticate, visit:');
        console.log(`  ${bold}${deviceAuth.verification_uri}${reset}`);
        console.log('');
        console.log('And enter this code:');
        console.log(`  ${bold}${orange}${formattedCode}${reset}`);
        if (deviceAuth.verification_uri_complete) {
          console.log('');
          console.log(
            `${dim}Direct link: ${deviceAuth.verification_uri_complete}${reset}`
          );
        }
        console.log('');

        if (!headless && !options.noBrowser && options.openBrowser) {
          const launchUrl =
            deviceAuth.verification_uri_complete || deviceAuth.verification_uri;
          console.log('Opening browser for authentication...');
          try {
            await options.openBrowser(launchUrl);
          } catch {
            console.log(
              'Could not open browser automatically. Please visit the URL above and enter the code.'
            );
          }
        }

        const oauth = await waitForDeviceAuth(normalizedWebUrl, deviceAuth, {
          signal,
          handleSigint: false,
          startedAt,
          timeoutMs: options.timeoutMs,
          maxTransientFailures: options.maxTransientFailures,
          now,
          sleep: options.sleep,
        });
        return { oauth };
      }
    );
  } catch (error) {
    if (
      error instanceof DeviceFlowUnavailableError &&
      options.fallbackToBrowser &&
      options.onFallbackToBrowser
    ) {
      console.log(
        `\nDevice login is not available on ${error.host}. Falling back to browser login...`
      );
      return options.onFallbackToBrowser(normalizedWebUrl, error);
    }
    throw error;
  }
}
