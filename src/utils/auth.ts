/**
 * Authentication utilities
 * Provides automatic authentication prompts when credentials are missing
 */

import * as crypto from 'crypto';
import * as os from 'os';
import {
  loadCredentials,
  saveCredentials,
  getConfigDirectoryPath,
} from './credentials';
import { updateConfig, getApiKey, LOGIN_GUIDANCE } from './config';
import { getStoredLogin, revokeLogin } from './oauth';
import { promptInput } from './prompt';
import { bold, dim, orange, reset } from './terminal';
import { detectAgent } from './agent-origin';
import {
  deviceLogin as runDeviceLogin,
  formatUserCode,
  isHeadlessEnvironment,
  parseRetryAfterSeconds,
  pollDeviceToken,
  requestDeviceCode,
  validateAuthUrl,
  waitForDeviceAuth,
  DeviceAuthAbortedError,
  DeviceAuthProtocolError,
  DeviceFlowUnavailableError,
  type ApiKeyLoginSession,
  type DeviceCliMetadata,
  type DeviceLoginOptions,
  type DeviceLoginResult,
} from './device-auth';

/** Result of any login method: an API key, or OAuth tokens from device login. */
export type LoginResult = DeviceLoginResult;

const DEFAULT_API_URL = 'https://api.firecrawl.dev';
// The apex redirects to www, and egress allowlists often permit only www.
// Polling www directly avoids both the redirect and the blocked apex.
const WEB_URL = 'https://www.firecrawl.dev';
const AUTH_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const POLL_INTERVAL_MS = 2000; // 2 seconds
const POLL_REQUEST_TIMEOUT_MS = 10000; // 10 seconds per request
// A dead transport fails on every attempt, so a small budget is enough.
const MAX_TRANSPORT_FAILURES = 3;
// The server rate limits at 30 polls per minute, so allow it to recover.
const MAX_SERVER_FAILURES = 5;

const NO_LOGIN_INPUT_MESSAGE =
  'No input to log in with. Run "firecrawl login --browser", pass --api-key, or set FIRECRAWL_API_KEY.';

/**
 * Resolve the Firecrawl web origin for login flows.
 */
function resolveWebUrl(webUrl?: string): string {
  const raw =
    webUrl?.trim() || process.env.FIRECRAWL_WEB_URL?.trim() || WEB_URL;
  return validateAuthUrl(raw).replace(/\/+$/, '');
}

/**
 * Open URL in the default browser
 */
async function openBrowser(url: string): Promise<void> {
  const safeUrl = validateAuthUrl(url);
  if (safeUrl.includes('"')) {
    throw new Error('Authentication URL contains unsafe characters');
  }

  const { execFile } = await import('child_process');
  const platform = process.platform;

  return new Promise((resolve, reject) => {
    const callback = (error: Error | null) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    switch (platform) {
      case 'darwin':
        execFile('open', [safeUrl], callback);
        break;
      case 'win32':
        execFile(
          process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
          ['/d', '/c', 'start', '""', `"${safeUrl}"`],
          { windowsVerbatimArguments: true },
          callback
        );
        break;
      default:
        execFile('xdg-open', [safeUrl], callback);
    }
  });
}

/**
 * Generate a secure random session ID
 */
function generateSessionId(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Generate a PKCE code verifier (random string, base64url encoded)
 */
function generateCodeVerifier(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Generate a PKCE code challenge from the verifier (SHA256, base64url encoded)
 */
function generateCodeChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export interface AuthSession {
  apiKey: string;
  apiUrl?: string;
  teamName?: string;
}

/**
 * Outcome of one poll.
 *
 * The caller must be able to tell a user who has not authorised yet from a
 * server that refused and from a host the CLI cannot reach. Collapsing all
 * three into one value is what made a dead transport look like a slow user.
 */
export type PollAuthResult =
  | { status: 'pending' }
  | { status: 'complete'; session: AuthSession }
  | { status: 'server-busy'; detail: string }
  | { status: 'server-error'; detail: string }
  | { status: 'unreachable'; detail: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Node reports DNS, TLS and proxy failures as a bare "fetch failed" TypeError
 * and puts the real reason on `cause`, so unwrap it or the message says nothing.
 */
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

async function describeHttpError(response: Response): Promise<string> {
  let serverMessage = '';
  try {
    const body = await response.json();
    if (body && typeof body.error === 'string') serverMessage = body.error;
  } catch {
    // No body, or not JSON. The status line is the whole story.
  }
  return serverMessage
    ? `HTTP ${response.status}: ${serverMessage}`
    : `HTTP ${response.status} ${response.statusText}`.trim();
}

/**
 * Poll the server for authentication status using PKCE verification
 * Uses POST to send the code_verifier securely (not in URL)
 */
async function pollAuthStatus(
  sessionId: string,
  codeVerifier: string,
  webUrl: string
): Promise<PollAuthResult> {
  const statusUrl = `${webUrl}/api/auth/cli/status`;

  let response: Response;
  try {
    response = await fetch(statusUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        session_id: sessionId,
        code_verifier: codeVerifier,
      }),
      // Without this a black-holed connection never settles and the poll stalls.
      signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { status: 'unreachable', detail: describeFetchError(error) };
  }

  if (!response.ok) {
    const detail = await describeHttpError(response);
    // Rate limits and server faults pass. Every other code is a refusal that
    // more polling cannot change.
    if (response.status === 429 || response.status >= 500) {
      return { status: 'server-busy', detail };
    }
    return { status: 'server-error', detail };
  }

  let data: {
    status?: string;
    apiKey?: string;
    apiUrl?: string;
    teamName?: string;
  };
  try {
    data = await response.json();
  } catch (error) {
    return {
      status: 'server-busy',
      detail: `Unreadable response body: ${errorMessage(error)}`,
    };
  }

  if (data.status === 'complete' && data.apiKey) {
    return {
      status: 'complete',
      session: {
        apiKey: data.apiKey,
        apiUrl: data.apiUrl || DEFAULT_API_URL,
        teamName: data.teamName || undefined,
      },
    };
  }

  return { status: 'pending' };
}

/**
 * Wait for authentication with polling
 *
 * A pending user keeps the poll running until `timeoutMs`. A dead transport or
 * a refusal ends it with a message that names the host and the reason.
 */
async function waitForAuth(
  sessionId: string,
  codeVerifier: string,
  webUrl: string,
  timeoutMs: number = AUTH_TIMEOUT_MS
): Promise<AuthSession> {
  const startTime = Date.now();
  const host = hostLabel(webUrl);
  let dots = 0;
  let transportFailures = 0;
  let serverFailures = 0;

  return new Promise((resolve, reject) => {
    const clearLine = (): void => {
      process.stdout.write('\r' + ' '.repeat(50) + '\r');
    };

    const fail = (message: string): void => {
      clearLine();
      reject(new Error(message));
    };

    const poll = async () => {
      if (Date.now() - startTime > timeoutMs) {
        fail('Authentication timed out. Please try again.');
        return;
      }

      process.stdout.write(
        `\rWaiting for browser authentication${'.'.repeat(dots % 4).padEnd(3)} `
      );
      dots++;

      const result = await pollAuthStatus(sessionId, codeVerifier, webUrl);

      switch (result.status) {
        case 'complete':
          clearLine();
          resolve(result.session);
          return;

        case 'pending':
          transportFailures = 0;
          serverFailures = 0;
          break;

        case 'unreachable':
          // Both budgets count consecutive failures, so each outcome clears the
          // other counter.
          serverFailures = 0;
          transportFailures += 1;
          debugLog(`cannot reach ${host}: ${result.detail}`);
          if (transportFailures >= MAX_TRANSPORT_FAILURES) {
            fail(
              `Cannot reach ${host}: ${result.detail}. ` +
                `${transportFailures} attempts to POST ${host}/api/auth/cli/status all failed to connect, ` +
                `so the browser login cannot complete. Check DNS, proxy and firewall rules for ${host}, ` +
                `or point the CLI at a host this network allows: firecrawl login --method browser --web-url <url>`
            );
            return;
          }
          break;

        case 'server-busy':
          transportFailures = 0;
          serverFailures += 1;
          debugLog(`${host} returned a retryable error: ${result.detail}`);
          if (serverFailures >= MAX_SERVER_FAILURES) {
            fail(
              `${host} is not answering the login poll: ${result.detail}. ` +
                `Please try again in a moment.`
            );
            return;
          }
          break;

        case 'server-error':
          fail(
            `${host} rejected the login poll: ${result.detail}. ` +
              `Run "firecrawl login" again to start a new session.`
          );
          return;
      }

      setTimeout(poll, POLL_INTERVAL_MS);
    };

    poll();
  });
}

/**
 * Detect AI coding agents/IDEs that might be using the CLI
 * Returns all detected agent names since users may have multiple installed
 */
function detectCodingAgents(): string[] {
  try {
    const agents: string[] = [];
    const fs = require('fs');
    const path = require('path');
    const os = require('os');

    // Environment variable detection
    // Based on documented env vars from official sources
    const envDetections: Array<{
      name: string;
      envVars: string[];
    }> = [
      // Aider: Well-documented env vars - https://aider.chat/docs/config/options.html
      {
        name: 'aider',
        envVars: ['AIDER_MODEL', 'AIDER_WEAK_MODEL', 'AIDER_EDITOR_MODEL'],
      },
      // Codex (OpenAI): Uses CODEX_HOME for config - https://developers.openai.com/codex/config-advanced/
      {
        name: 'codex',
        envVars: ['CODEX_HOME'],
      },
      // OpenCode: Documented env vars - https://opencode.ai/docs/config/
      {
        name: 'opencode',
        envVars: [
          'OPENCODE_CONFIG',
          'OPENCODE_CONFIG_DIR',
          'OPENCODE_CONFIG_CONTENT',
        ],
      },
      // VS Code: Standard VS Code env vars set in integrated terminal
      {
        name: 'vscode',
        envVars: [
          'VSCODE_PID',
          'VSCODE_CWD',
          'VSCODE_IPC_HOOK',
          'VSCODE_GIT_IPC_HANDLE',
        ],
      },
      // Zed: Terminal indicator
      {
        name: 'zed',
        envVars: ['ZED_TERM'],
      },
      // Gemini CLI: Google's CLI - https://geminicli.com/docs/get-started/configuration/
      {
        name: 'gemini-cli',
        envVars: [
          'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
          'GEMINI_CLI_SYSTEM_SETTINGS_PATH',
        ],
      },
    ];

    // Check TERM_PROGRAM for terminal-based detection
    // IDEs often set this when spawning integrated terminals
    const termProgram = process.env.TERM_PROGRAM?.toLowerCase();
    if (termProgram) {
      if (termProgram.includes('cursor')) {
        agents.push('cursor');
      } else if (termProgram.includes('windsurf')) {
        agents.push('windsurf');
      } else if (termProgram.includes('vscode') || termProgram === 'vscode') {
        agents.push('vscode');
      } else if (termProgram.includes('zed')) {
        agents.push('zed');
      }
    }

    // Check specific environment variables
    for (const detection of envDetections) {
      // Skip if already detected via TERM_PROGRAM
      if (agents.includes(detection.name)) continue;

      const hasEnvVar = detection.envVars.some((envVar) => process.env[envVar]);
      if (hasEnvVar) {
        agents.push(detection.name);
      }
    }

    // Config directory detection (check home directory)
    const homeDir = os.homedir();
    const cwd = process.cwd();

    // Config directory detection
    // Based on official documentation for each tool
    const configDirDetections: Array<{
      name: string;
      dirs: string[];
      // If set, check for this file/subdirectory for a stronger signal
      indicator?: string;
      // Check home directory config path (some tools use ~/.config/toolname)
      homeConfigPath?: string;
    }> = [
      // Cursor: Uses .cursor/ directory - https://docs.cursor.com
      {
        name: 'cursor',
        dirs: ['.cursor'],
      },
      // Claude Code: Uses .claude/ with settings files - https://docs.anthropic.com/claude-code
      // Strong indicator: .claude/settings.json or .claude/settings.local.json
      {
        name: 'claude-code',
        dirs: ['.claude'],
        indicator: 'settings.json',
      },
      // VS Code: Uses .vscode/ for workspace settings
      {
        name: 'vscode',
        dirs: ['.vscode'],
      },
      // GitHub Copilot: VS Code extension, check for copilot config
      {
        name: 'github-copilot',
        dirs: ['.github'],
        indicator: 'copilot-instructions.md',
      },
      // OpenCode: Uses .opencode/ in project, ~/.config/opencode/ globally
      // https://opencode.ai/docs/config/
      {
        name: 'opencode',
        dirs: ['.opencode'],
        homeConfigPath: '.config/opencode',
      },
      // Codex (OpenAI): Uses ~/.codex/ for config
      // https://developers.openai.com/codex/config-advanced/
      {
        name: 'codex',
        dirs: ['.codex'],
      },
      // Continue: Uses ~/.continue/ for config
      // https://docs.continue.dev/setup/configuration
      {
        name: 'continue',
        dirs: ['.continue'],
        indicator: 'config.yaml',
      },
      // Aider: Uses .aider.conf.yml config files (not a directory)
      // https://aider.chat/docs/config/options.html
      {
        name: 'aider',
        dirs: ['.aider.conf.yml'],
      },
      // Windsurf: VS Code fork, may use .windsurf/
      {
        name: 'windsurf',
        dirs: ['.windsurf'],
      },
      // Cline: VS Code extension, stores in VS Code settings
      // May have .cline/ for project settings
      {
        name: 'cline',
        dirs: ['.cline'],
      },
      // Roo Code: VS Code extension, may have .roo/ or uses VS Code settings
      {
        name: 'roo-code',
        dirs: ['.roo'],
      },
      // Gemini CLI: Google's CLI uses ~/.gemini/ - https://geminicli.com/docs/get-started/configuration/
      {
        name: 'gemini-cli',
        dirs: ['.gemini'],
        indicator: 'settings.json',
      },
      // Antigravity: Google's AI dev environment uses .antigravity config file
      {
        name: 'antigravity',
        dirs: ['.antigravity'],
      },
    ];

    for (const detection of configDirDetections) {
      // Skip if already detected
      if (agents.includes(detection.name)) continue;

      let found = false;

      // Check homeConfigPath first (e.g., ~/.config/opencode/)
      if (detection.homeConfigPath) {
        try {
          const configPath = path.join(homeDir, detection.homeConfigPath);
          if (fs.existsSync(configPath)) {
            found = true;
          }
        } catch {
          // Ignore permission errors
        }
      }

      // Check standard directories
      if (!found) {
        for (const dir of detection.dirs) {
          // Check in current working directory (project-level config)
          const cwdPath = path.join(cwd, dir);
          // Check in home directory (global config)
          const homePath = path.join(homeDir, dir);

          try {
            // If indicator is specified, check for that file/subdir for a stronger signal
            if (detection.indicator) {
              const cwdIndicator = path.join(cwdPath, detection.indicator);
              const homeIndicator = path.join(homePath, detection.indicator);
              if (fs.existsSync(cwdIndicator) || fs.existsSync(homeIndicator)) {
                found = true;
                break;
              }
            }

            // Check if the directory/file itself exists
            if (fs.existsSync(cwdPath) || fs.existsSync(homePath)) {
              found = true;
              break;
            }
          } catch {
            // Ignore permission errors
          }
        }
      }

      if (found) {
        agents.push(detection.name);
      }
    }

    return agents;
  } catch (error) {
    console.error('Error detecting coding agents:', error);
    return [];
  }
}

/**
 * Check if telemetry is disabled via environment variable
 */
function isTelemetryDisabled(): boolean {
  const noTelemetry = process.env.FIRECRAWL_NO_TELEMETRY;
  return noTelemetry === '1' || noTelemetry === 'true';
}

/**
 * Get CLI metadata for telemetry
 * Returns null if telemetry is disabled
 */
function getCliMetadata(): {
  cli_version: string;
  os_platform: string;
  node_version: string;
  detected_agents: string;
} | null {
  // Check if telemetry is disabled
  if (isTelemetryDisabled()) {
    return null;
  }

  // Dynamic import to avoid circular dependencies
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const packageJson = require('../../package.json');

  // Detect coding agents
  const agents = detectCodingAgents();

  return {
    cli_version: packageJson.version || 'unknown',
    os_platform: process.platform,
    node_version: process.version,
    detected_agents: agents.join(',') || 'unknown',
  };
}

/**
 * Get CLI metadata for RFC 8628 device authorization.
 * Returns null if telemetry is disabled via FIRECRAWL_NO_TELEMETRY.
 */
function getDeviceCliMetadata(): DeviceCliMetadata | null {
  const base = getCliMetadata();
  if (!base) {
    return null;
  }

  let hostname: string | undefined;
  try {
    const raw = os.hostname().trim();
    if (raw) {
      hostname = raw.slice(0, 128);
    }
  } catch {
    // Ignore hostname errors on restricted environments.
  }

  return {
    cli_version: base.cli_version.slice(0, 64),
    os_platform: `${process.platform}-${process.arch}`.slice(0, 64),
    node_version: base.node_version.slice(0, 64),
    hostname,
    detected_agents: base.detected_agents.slice(0, 256),
    source: detectAgent() ? 'coding-agent' : 'cli',
  };
}

/**
 * Perform browser-based login using PKCE flow
 *
 * Security: Uses PKCE (Proof Key for Code Exchange) pattern:
 * - session_id is passed in URL fragment (not sent to server in HTTP request)
 * - code_challenge (hash of verifier) is in query string (safe to expose)
 * - code_verifier is kept secret and only sent via POST when exchanging for token
 */
async function browserLogin(
  webUrl?: string,
  options: { openBrowser?: boolean } = {}
): Promise<ApiKeyLoginSession> {
  const effectiveWebUrl = resolveWebUrl(webUrl);
  const sessionId = generateSessionId();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);

  // Get CLI metadata for telemetry (non-sensitive)
  // Returns null if telemetry is disabled via FIRECRAWL_NO_TELEMETRY
  const metadata = getCliMetadata();

  let loginUrl: string;
  if (metadata) {
    // Encode telemetry as base64 JSON to make it less explicit in the URL
    const telemetryData = Buffer.from(JSON.stringify(metadata)).toString(
      'base64url'
    );
    loginUrl = `${effectiveWebUrl}/cli-auth?code_challenge=${codeChallenge}&t=${telemetryData}#session_id=${sessionId}`;
  } else {
    // Telemetry disabled - don't send metadata
    loginUrl = `${effectiveWebUrl}/cli-auth?code_challenge=${codeChallenge}#session_id=${sessionId}`;
  }

  if (options.openBrowser === false) {
    console.log('\nVisit this URL in a browser to authenticate:');
    console.log(`  ${loginUrl}\n`);
  } else {
    console.log('\nOpening browser for authentication...');
    console.log(`If the browser doesn't open, visit: ${loginUrl}\n`);

    try {
      await openBrowser(loginUrl);
    } catch {
      console.log(
        'Could not open browser automatically. Please visit the URL above.'
      );
    }
  }

  const result = await waitForAuth(sessionId, codeVerifier, effectiveWebUrl);
  return {
    apiKey: result.apiKey,
    apiUrl: result.apiUrl || DEFAULT_API_URL,
    teamName: result.teamName,
  };
}

/**
 * Perform RFC 8628 device authorization login with CLI metadata and optional
 * fallback to the browser login flow when the server returns 503 or 404.
 */
async function deviceLogin(
  webUrl?: string,
  options: DeviceLoginOptions = {}
): Promise<LoginResult> {
  const effectiveWebUrl = resolveWebUrl(webUrl);
  const headless = isHeadlessEnvironment({
    platform: options.platform,
    env: options.env,
    noBrowser: options.noBrowser,
  });

  return runDeviceLogin(effectiveWebUrl, {
    ...options,
    metadata:
      options.metadata !== undefined
        ? options.metadata
        : getDeviceCliMetadata(),
    openBrowser: options.openBrowser ?? openBrowser,
    onFallbackToBrowser:
      options.onFallbackToBrowser ??
      ((targetWebUrl) =>
        browserLogin(targetWebUrl, {
          openBrowser: !options.noBrowser && !headless,
        })),
  });
}

/**
 * Perform manual API key login
 * For custom API URLs (local development), API key is optional
 */
async function manualLogin(
  apiUrl: string = DEFAULT_API_URL
): Promise<{ apiKey: string; apiUrl: string }> {
  const isCustomUrl = apiUrl !== DEFAULT_API_URL;

  console.log('');

  if (isCustomUrl) {
    const apiKey = await promptInput(
      'Enter your API key (press Enter to skip): ',
      'No input to configure this API URL. Pass --api-key or set FIRECRAWL_API_KEY.'
    );
    return {
      apiKey: apiKey.trim(),
      apiUrl,
    };
  }

  const apiKey = await promptInput(
    'Enter your Firecrawl API key: ',
    NO_LOGIN_INPUT_MESSAGE
  );

  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('API key cannot be empty');
  }

  if (!apiKey.startsWith('fc-')) {
    throw new Error('Invalid API key format. API keys should start with "fc-"');
  }

  return {
    apiKey: apiKey.trim(),
    apiUrl,
  };
}

/**
 * Use environment variable for authentication
 */
function envVarLogin(): { apiKey: string; apiUrl: string } | null {
  const apiKey = process.env.FIRECRAWL_API_KEY;
  if (apiKey && apiKey.length > 0) {
    return {
      apiKey,
      apiUrl: process.env.FIRECRAWL_API_URL || DEFAULT_API_URL,
    };
  }
  return null;
}

/**
 * Print the Firecrawl CLI banner
 */
function printBanner(): void {
  // Get version from package.json
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const packageJson = require('../../package.json');
  const version = packageJson.version || 'unknown';

  console.log('');
  console.log(
    `  ${orange}🔥 ${bold}firecrawl${reset} ${dim}cli${reset} ${dim}v${version}${reset}`
  );
  console.log(
    `  ${dim}Knowledge infrastructure to make your agents smarter${reset}`
  );
  console.log('');
}

/**
 * Interactive login flow - prompts user to choose method
 */
async function interactiveLogin(
  webUrl?: string,
  apiUrl?: string,
  options: { noBrowser?: boolean } = {}
): Promise<LoginResult> {
  const effectiveApiUrl = apiUrl || DEFAULT_API_URL;
  const effectiveWebUrl = resolveWebUrl(webUrl);
  const isCustomUrl = effectiveApiUrl !== DEFAULT_API_URL;

  // First check if env var is set
  const envResult = envVarLogin();
  if (envResult) {
    printBanner();
    console.log('✓ Using FIRECRAWL_API_KEY from environment variable\n');
    return envResult;
  }

  printBanner();

  // For custom URLs (local development), skip browser auth option
  if (isCustomUrl) {
    console.log(`Configuring CLI for custom API: ${effectiveApiUrl}\n`);
    return manualLogin(effectiveApiUrl);
  }

  const headless = isHeadlessEnvironment({ noBrowser: options.noBrowser });

  console.log(
    'Welcome! To get started, authenticate with your Firecrawl account.\n'
  );
  if (headless) {
    console.log(
      `  ${bold}1.${reset} Login with device code ${dim}(recommended)${reset}`
    );
  } else {
    console.log(
      `  ${bold}1.${reset} Login with browser ${dim}(recommended)${reset}`
    );
  }
  console.log(`  ${bold}2.${reset} Enter API key manually`);
  console.log('');
  printEnvHint();
  printTelemetryNotice();

  const choice = await promptInput(
    'Enter choice [1/2]: ',
    NO_LOGIN_INPUT_MESSAGE
  );

  const normalizedChoice = choice.trim().toLowerCase();
  if (normalizedChoice === '2' || normalizedChoice === 'manual') {
    return manualLogin(effectiveApiUrl);
  }
  if (normalizedChoice === 'browser') {
    return browserLogin(effectiveWebUrl, { openBrowser: !options.noBrowser });
  }
  if (normalizedChoice === 'device' || headless) {
    return deviceLogin(effectiveWebUrl, {
      noBrowser: options.noBrowser || headless,
      fallbackToBrowser: true,
    });
  }
  return browserLogin(effectiveWebUrl);
}

/**
 * Print hint about environment variable
 */
function printEnvHint(): void {
  console.log(
    `${dim}Tip: You can also set FIRECRAWL_API_KEY environment variable${reset}\n`
  );
}

/**
 * Print telemetry notice
 */
function printTelemetryNotice(): void {
  if (isTelemetryDisabled()) {
    console.log(`${dim}Telemetry disabled${reset}\n`);
  } else {
    console.log(
      `${dim}Anonymous telemetry (OS, CLI version, dev tools, and device hostname during device login) collected to improve the CLI.${reset}`
    );
    console.log(`${dim}Disable with FIRECRAWL_NO_TELEMETRY=1${reset}\n`);
  }
}

/**
 * Export banner for use in other places
 */
export { printBanner };

/**
 * Store a login and make it the active credential. A device login replaces a
 * stored API key and the other way round; a replaced device login is revoked.
 */
export async function persistLogin(
  result: LoginResult,
  apiUrl: string
): Promise<void> {
  const previous = getStoredLogin();
  if ('oauth' in result) {
    saveCredentials({
      apiKey: undefined,
      oauth: { ...result.oauth, loginId: crypto.randomUUID() },
      apiUrl,
    });
    updateConfig({
      apiKey: result.oauth.accessToken,
      apiUrl,
      oauthLogin: true,
    });
  } else {
    const effectiveApiUrl = result.apiUrl || apiUrl;
    saveCredentials({
      apiKey: result.apiKey,
      oauth: undefined,
      apiUrl: effectiveApiUrl,
    });
    updateConfig({ apiKey: result.apiKey, apiUrl: effectiveApiUrl });
  }
  if (
    previous &&
    !('oauth' in result && result.oauth.refreshToken === previous.refreshToken)
  ) {
    await revokeLogin(previous);
  }
}

/**
 * Check if user is authenticated
 */
export function isAuthenticated(): boolean {
  const apiKey = getApiKey();
  return !!apiKey && apiKey.length > 0;
}

/**
 * Ensure user is authenticated before running a command
 * If not authenticated, prompts for login in a terminal and exits with status 1 without one
 * Returns the API key
 */
export async function ensureAuthenticated(): Promise<string> {
  // Check if we already have credentials
  const existingKey = getApiKey();
  if (existingKey) {
    return existingKey;
  }

  // Without a terminal the login prompt can never be answered.
  if (!process.stdin.isTTY) {
    console.error(`Error: Not authenticated. ${LOGIN_GUIDANCE}`);
    process.exit(1);
  }

  // No credentials found - prompt for login
  try {
    const result = await interactiveLogin();
    await persistLogin(result, DEFAULT_API_URL);

    console.log('\n✓ Login successful!');
    if ('oauth' in result) {
      return result.oauth.accessToken;
    }
    if (result.teamName) {
      console.log(`  Team: ${result.teamName}`);
    }
    return result.apiKey;
  } catch (error) {
    if (error instanceof DeviceAuthAbortedError) {
      console.error(`\n${error.message}`);
      process.exit(error.interruptedBySigint ? 130 : 1);
    }
    console.error(
      '\nAuthentication failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exit(1);
  }
}

/**
 * Export for direct login command usage
 */
export {
  browserLogin,
  deviceLogin,
  manualLogin,
  interactiveLogin,
  resolveWebUrl,
  formatUserCode,
  isHeadlessEnvironment,
  DeviceAuthAbortedError,
  DeviceAuthProtocolError,
  DeviceFlowUnavailableError,
};

/**
 * Exported for tests that cover the pending, unreachable and refused cases
 */
export {
  pollAuthStatus,
  waitForAuth,
  pollDeviceToken,
  requestDeviceCode,
  waitForDeviceAuth,
  parseRetryAfterSeconds,
  getDeviceCliMetadata,
  WEB_URL,
};
