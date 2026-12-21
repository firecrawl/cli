/**
 * Status command implementation
 * Displays CLI version, auth status, concurrency, and credits
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import packageJson from '../../package.json';
import { isAuthenticated } from '../utils/auth';
import {
  getConfig,
  isCustomApiUrl,
  updateConfig,
  validateConfig,
} from '../utils/config';
import { loadCredentials } from '../utils/credentials';
import { isSearchFeedbackDisabledLocally } from './search-feedback';
import { integrationHeaders } from '../utils/integration';
import { apiFetch, LoginExpiredError } from '../utils/oauth';
import { bold, dim, green, orange, red, reset } from '../utils/terminal';

export type AuthSource = 'flag' | 'env' | 'stored' | 'none';

interface QueueStatusResponse {
  success: boolean;
  jobsInQueue?: number;
  activeJobsInQueue?: number;
  waitingJobsInQueue?: number;
  maxConcurrency?: number;
  mostRecentSuccess?: string | null;
}

interface CreditUsageResponse {
  success: boolean;
  data?: {
    remainingCredits: number;
    planCredits: number;
    billingPeriodStart: string | null;
    billingPeriodEnd: string | null;
  };
}

export interface StatusResult {
  version: string;
  authenticated: boolean;
  authSource: AuthSource;
  concurrency?: {
    active: number;
    max: number;
  };
  credits?: {
    remaining: number;
    plan: number;
  };
  error?: string;
}

export interface LocalStatus {
  gitignoreExists: boolean;
  gitignoreHasFirecrawl: boolean;
  firecrawlDirExists: boolean;
  firecrawlFileCount: number;
}

export interface StatusCommandOptions {
  /** Output status as JSON */
  json?: boolean;
  /** Pretty print JSON output (only applies with --json) */
  pretty?: boolean;
  /** API key passed via CLI flag */
  apiKey?: string;
  /** API URL passed via CLI flag */
  apiUrl?: string;
}

export interface StatusJsonOutput {
  version: string;
  authenticated: boolean;
  authSource: AuthSource;
  concurrency?: {
    active: number;
    max: number;
  };
  credits?: {
    remaining: number;
    plan: number;
  };
  local: {
    firecrawlDirExists: boolean;
    firecrawlFileCount: number;
    gitignoreExists: boolean;
    gitignoreHasFirecrawl: boolean;
  };
  searchFeedbackDisabled?: boolean;
  error?: string;
}

/**
 * Detect how the user is authenticated
 */
export function getAuthSource(providedApiKey?: string): AuthSource {
  if (providedApiKey) {
    return 'flag';
  }
  const configKey = getConfig().apiKey;
  if (process.env.FIRECRAWL_API_KEY) {
    if (configKey && configKey !== process.env.FIRECRAWL_API_KEY) {
      return 'flag';
    }
    return 'env';
  }
  const stored = loadCredentials();
  if (stored?.apiKey || stored?.oauth) {
    if (
      configKey &&
      configKey !== stored.apiKey &&
      configKey !== stored.oauth?.accessToken
    ) {
      return 'flag';
    }
    return 'stored';
  }
  if (configKey) {
    return 'flag';
  }
  return 'none';
}

/**
 * Fetch queue status from API
 */
async function fetchQueueStatus(
  apiKey: string | undefined,
  apiUrl: string
): Promise<QueueStatusResponse> {
  const url = `${apiUrl.replace(/\/+$/, '')}/v2/team/queue-status`;
  const response = await apiFetch(url, {
    method: 'GET',
    headers: {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      'Content-Type': 'application/json',
      ...integrationHeaders(),
    },
  });

  if (!response.ok) {
    const errorData = (await response.json().catch(() => null)) as Record<
      string,
      any
    > | null;
    throw new Error(
      errorData?.error || `HTTP ${response.status}: ${response.statusText}`
    );
  }

  return response.json();
}

/**
 * Fetch credit usage from API
 */
async function fetchCreditUsage(
  apiKey: string | undefined,
  apiUrl: string
): Promise<CreditUsageResponse> {
  const url = `${apiUrl.replace(/\/+$/, '')}/v2/team/credit-usage`;
  const response = await apiFetch(url, {
    method: 'GET',
    headers: {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      'Content-Type': 'application/json',
      ...integrationHeaders(),
    },
  });

  if (!response.ok) {
    const errorData = (await response.json().catch(() => null)) as Record<
      string,
      any
    > | null;
    throw new Error(
      errorData?.error || `HTTP ${response.status}: ${response.statusText}`
    );
  }

  return response.json();
}

/**
 * Get full status information
 */
export async function getStatus(
  options: { apiKey?: string; apiUrl?: string } = {}
): Promise<StatusResult> {
  const normalizedApiUrl =
    options.apiUrl?.trim().replace(/\/+$/, '') || undefined;
  if (options.apiKey || normalizedApiUrl) {
    updateConfig({
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(normalizedApiUrl ? { apiUrl: normalizedApiUrl } : {}),
    });
  }

  const config = getConfig();
  const apiUrl = (
    normalizedApiUrl ||
    config.apiUrl ||
    'https://api.firecrawl.dev'
  )
    .trim()
    .replace(/\/+$/, '');
  const customApiUrl = isCustomApiUrl(apiUrl);
  const authSource = getAuthSource(options.apiKey);
  const result: StatusResult = {
    version: packageJson.version,
    authenticated: isAuthenticated(),
    authSource,
  };

  if (!result.authenticated && !customApiUrl) {
    return result;
  }

  try {
    const apiKey = options.apiKey || config.apiKey;
    validateConfig(apiKey);

    // Fetch both endpoints in parallel
    const [queueStatus, creditUsage] = await Promise.all([
      fetchQueueStatus(apiKey, apiUrl),
      fetchCreditUsage(apiKey, apiUrl),
    ]);

    if (queueStatus.success && queueStatus.maxConcurrency !== undefined) {
      result.concurrency = {
        active: queueStatus.activeJobsInQueue || 0,
        max: queueStatus.maxConcurrency,
      };
    }

    if (creditUsage.success && creditUsage.data) {
      result.credits = {
        remaining: creditUsage.data.remainingCredits,
        plan: creditUsage.data.planCredits,
      };
    }
  } catch (error: any) {
    if (error instanceof LoginExpiredError) {
      result.authenticated = false;
      result.authSource = 'none';
    }
    result.error = error?.message || 'Failed to fetch status';
  }

  return result;
}

/**
 * Format number with thousand separators
 */
function formatNumber(num: number): string {
  return num.toLocaleString('en-US');
}

/**
 * Check local repo status for .gitignore and .firecrawl
 */
/**
 * Files and directories the CLI keeps in `~/.firecrawl` for itself. When the
 * status command runs from the home directory, the project directory and the
 * CLI's own state directory are the same one, and counting these as scraped
 * sites reports the CLI's bookkeeping as user output (issue #399).
 *
 * auto-update.ts writes the four auto-update entries, update-notice.ts the
 * update check, skill-update-notice.ts the skill check, and managed-paths.ts
 * the two managed installation directories.
 */
const CLI_STATE_ENTRIES = new Set([
  'auto-update.json',
  'auto-update-state.json',
  'auto-update.lock',
  'auto-update.log',
  'update-check.json',
  'skill-update-check.json',
  'versions',
  'pointers',
]);

async function getLocalStatus(cwd: string): Promise<LocalStatus> {
  const gitignorePath = path.join(cwd, '.gitignore');
  let gitignoreExists = false;
  let gitignoreHasFirecrawl = false;

  try {
    const content = await fs.readFile(gitignorePath, 'utf8');
    gitignoreExists = true;
    const lines = content.split(/\r?\n/);
    gitignoreHasFirecrawl = lines.some((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        return false;
      }
      return /^\/?\.firecrawl(?:\/|$)/.test(trimmed);
    });
  } catch {
    gitignoreExists = false;
  }

  const firecrawlDir = path.join(cwd, '.firecrawl');
  let firecrawlDirExists = false;
  let firecrawlFileCount = 0;

  // The state entries only exist in the CLI's own directory, so a project
  // directory which happens to sit there is the only case which needs them
  // excluded.
  let isCliStateDir = false;
  try {
    isCliStateDir =
      path.resolve(firecrawlDir) === path.resolve(os.homedir(), '.firecrawl');
  } catch {
    isCliStateDir = false;
  }

  async function countFiles(dir: string): Promise<number> {
    let count = 0;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'scratchpad') {
        continue;
      }
      if (isCliStateDir && CLI_STATE_ENTRIES.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        count += await countFiles(fullPath);
      } else if (entry.isFile()) {
        if (!entry.name.startsWith('.')) {
          count += 1;
        }
      }
    }
    return count;
  }

  try {
    const stat = await fs.stat(firecrawlDir);
    if (stat.isDirectory()) {
      firecrawlDirExists = true;
      firecrawlFileCount = await countFiles(firecrawlDir);
    }
  } catch {
    firecrawlDirExists = false;
  }

  return {
    gitignoreExists,
    gitignoreHasFirecrawl,
    firecrawlDirExists,
    firecrawlFileCount,
  };
}

/**
 * Handle status command output
 */
export async function handleStatusCommand(
  options: StatusCommandOptions = {}
): Promise<void> {
  const status = await getStatus({
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
  });
  const localStatus = await getLocalStatus(process.cwd());

  if (options.json) {
    const payload: StatusJsonOutput = {
      version: status.version,
      authenticated: status.authenticated,
      authSource: status.authSource,
      ...(status.concurrency ? { concurrency: status.concurrency } : {}),
      ...(status.credits ? { credits: status.credits } : {}),
      local: {
        firecrawlDirExists: localStatus.firecrawlDirExists,
        firecrawlFileCount: localStatus.firecrawlFileCount,
        gitignoreExists: localStatus.gitignoreExists,
        gitignoreHasFirecrawl: localStatus.gitignoreHasFirecrawl,
      },
      ...(isSearchFeedbackDisabledLocally()
        ? { searchFeedbackDisabled: true }
        : {}),
      ...(status.error ? { error: status.error } : {}),
    };

    const output = options.pretty
      ? JSON.stringify(payload, null, 2)
      : JSON.stringify(payload);
    process.stdout.write(output + '\n');
    return;
  }

  // Header
  console.log('');
  console.log(
    `  ${orange}🔥 ${bold}firecrawl${reset} ${dim}cli${reset} ${dim}v${status.version}${reset}`
  );
  console.log('');

  // Auth status with source
  const effectiveApiUrl = options.apiUrl || getConfig().apiUrl;
  const usingCustomApiUrl = isCustomApiUrl(effectiveApiUrl);

  if (status.authenticated) {
    const sourceLabel =
      status.authSource === 'flag'
        ? 'via --api-key'
        : status.authSource === 'env'
          ? 'via FIRECRAWL_API_KEY'
          : 'via stored credentials';
    console.log(
      `  ${green}●${reset} Authenticated ${dim}${sourceLabel}${reset}`
    );
  } else if (usingCustomApiUrl) {
    console.log(
      `  ${green}●${reset} Custom API URL ${dim}(${effectiveApiUrl}, no API key)${reset}`
    );
  } else {
    console.log(`  ${red}●${reset} Not authenticated`);
    console.log(
      `  ${dim}Run 'firecrawl login --browser' to authenticate${reset}`
    );
    console.log('');
    if (localStatus.firecrawlDirExists) {
      console.log(
        `  ${dim}.firecrawl:${reset} present ${dim}- ${formatNumber(localStatus.firecrawlFileCount)} sites${reset}`
      );
    } else {
      console.log(
        `  ${dim}.firecrawl:${reset} not found ${dim}- no local cache${reset}`
      );
    }
    if (localStatus.gitignoreExists) {
      const ignoredLabel = localStatus.gitignoreHasFirecrawl ? 'yes' : 'no';
      console.log(
        `  ${dim}.gitignore:${reset} present ${dim}- .firecrawl ignored: ${ignoredLabel}${reset}`
      );
    } else {
      console.log(
        `  ${dim}.gitignore:${reset} missing ${dim}- add .firecrawl/ to ignore cache${reset}`
      );
    }
    console.log('');
    return;
  }

  // Show error if API calls failed
  if (status.error) {
    console.log(
      `  ${dim}Could not fetch account info: ${status.error}${reset}`
    );
    console.log('');
    if (localStatus.firecrawlDirExists) {
      console.log(
        `  ${dim}.firecrawl:${reset} present ${dim}- ${formatNumber(localStatus.firecrawlFileCount)} sites${reset}`
      );
    } else {
      console.log(
        `  ${dim}.firecrawl:${reset} not found ${dim}- no local cache${reset}`
      );
    }
    if (localStatus.gitignoreExists) {
      const ignoredLabel = localStatus.gitignoreHasFirecrawl ? 'yes' : 'no';
      console.log(
        `  ${dim}.gitignore:${reset} present ${dim}- .firecrawl ignored: ${ignoredLabel}${reset}`
      );
    } else {
      console.log(
        `  ${dim}.gitignore:${reset} missing ${dim}- add .firecrawl/ to ignore cache${reset}`
      );
    }
    console.log('');
    return;
  }

  // Concurrency (parallel jobs limit)
  if (status.concurrency) {
    const { active, max } = status.concurrency;
    console.log(
      `  ${dim}Concurrency:${reset} ${active}/${max} jobs ${dim}(parallel scrape limit)${reset}`
    );
  }

  // Credits
  if (status.credits) {
    const { remaining, plan } = status.credits;
    if (plan > 0) {
      const percent = ((remaining / plan) * 100).toFixed(0);
      console.log(
        `  ${dim}Credits:${reset} ${formatNumber(remaining)} / ${formatNumber(plan)} ${dim}(${percent}% left this cycle)${reset}`
      );
    } else {
      console.log(
        `  ${dim}Credits:${reset} ${formatNumber(remaining)} ${dim}(pay-as-you-go)${reset}`
      );
    }
  }

  if (localStatus.firecrawlDirExists) {
    console.log(
      `  ${dim}.firecrawl:${reset} present ${dim}- ${formatNumber(localStatus.firecrawlFileCount)} sites${reset}`
    );
  } else {
    console.log(
      `  ${dim}.firecrawl:${reset} not found ${dim}- no local cache${reset}`
    );
  }
  if (localStatus.gitignoreExists) {
    const ignoredLabel = localStatus.gitignoreHasFirecrawl ? 'yes' : 'no';
    console.log(
      `  ${dim}.gitignore:${reset} present ${dim}- .firecrawl ignored: ${ignoredLabel}${reset}`
    );
  } else {
    console.log(
      `  ${dim}.gitignore:${reset} missing ${dim}- add .firecrawl/ to ignore cache${reset}`
    );
  }

  if (isSearchFeedbackDisabledLocally()) {
    console.log(
      `  ${dim}Search feedback:${reset} ${red}disabled${reset} ${dim}(FIRECRAWL_NO_SEARCH_FEEDBACK is set)${reset}`
    );
  }

  console.log('');
}
