/**
 * Login command implementation
 * Handles manual API key entry, browser-based login, and RFC 8628 device authorization
 */

import { saveCredentials, getConfigDirectoryPath } from '../utils/credentials';
import { updateConfig, getApiKey } from '../utils/config';
import {
  browserLogin,
  deviceLogin,
  manualLogin,
  interactiveLogin,
  isAuthenticated,
  isHeadlessEnvironment,
  resolveWebUrl,
  DeviceAuthAbortedError,
} from '../utils/auth';
import type { HeadlessEnvOptions } from '../utils/device-auth';

const DEFAULT_API_URL = 'https://api.firecrawl.dev';

export type LoginMethod = 'browser' | 'device' | 'manual';

export interface LoginOptions {
  apiKey?: string;
  apiUrl?: string;
  webUrl?: string;
  method?: LoginMethod | string;
  device?: boolean;
  browser?: boolean;
  noBrowser?: boolean;
}

export interface ResolvedLoginMethod {
  method: 'browser' | 'device' | 'manual' | 'interactive';
  explicit: boolean;
  noBrowser: boolean;
}

/**
 * Resolve which login method to run from CLI flags and environment detection.
 */
export function resolveLoginMethod(
  options: LoginOptions = {},
  envOptions: HeadlessEnvOptions = {}
): ResolvedLoginMethod {
  const noBrowser = Boolean(options.noBrowser || options.browser === false);
  const rawMethod = options.method?.trim().toLowerCase();

  if (
    rawMethod !== undefined &&
    rawMethod !== 'browser' &&
    rawMethod !== 'device' &&
    rawMethod !== 'manual'
  ) {
    throw new Error(
      `Invalid login method "${options.method}". Choose "browser", "device", or "manual".`
    );
  }

  const explicitBrowser = options.browser === true;
  const explicitDevice = options.device === true;

  if (explicitDevice && explicitBrowser) {
    throw new Error('Cannot combine --device and --browser.');
  }
  if (explicitDevice && rawMethod && rawMethod !== 'device') {
    throw new Error(`Cannot combine --device with --method ${rawMethod}.`);
  }
  if (explicitBrowser && rawMethod && rawMethod !== 'browser') {
    throw new Error(`Cannot combine --browser with --method ${rawMethod}.`);
  }

  if (explicitDevice || rawMethod === 'device') {
    return { method: 'device', explicit: true, noBrowser };
  }
  if (explicitBrowser || rawMethod === 'browser') {
    return { method: 'browser', explicit: true, noBrowser };
  }
  if (rawMethod === 'manual') {
    return { method: 'manual', explicit: true, noBrowser };
  }

  if (isHeadlessEnvironment({ ...envOptions, noBrowser })) {
    return { method: 'device', explicit: false, noBrowser: true };
  }

  return { method: 'interactive', explicit: false, noBrowser: false };
}

/**
 * Main login command handler
 */
export async function handleLoginCommand(
  options: LoginOptions = {}
): Promise<void> {
  const apiUrl = options.apiUrl?.replace(/\/+$/, '') || DEFAULT_API_URL;
  const isCustomUrl = apiUrl !== DEFAULT_API_URL;

  let resolved: ResolvedLoginMethod;
  try {
    resolved = resolveLoginMethod(options);
    if (options.apiKey && resolved.explicit) {
      throw new Error(
        'Cannot combine --api-key with --device, --browser, or --method.'
      );
    }
  } catch (error) {
    console.error(
      '\nError:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exit(1);
  }

  const hasExplicitMethod = resolved.explicit;

  // If already authenticated, let them know
  if (
    isAuthenticated() &&
    !options.apiKey &&
    !hasExplicitMethod &&
    !isCustomUrl
  ) {
    console.log('You are already logged in.');
    console.log(`Credentials stored at: ${getConfigDirectoryPath()}`);
    console.log('\nTo login with a different account, run:');
    console.log('  firecrawl logout');
    console.log('  firecrawl login');
    return;
  }

  // If only a custom --api-url is provided (no --api-key), persist the new URL
  // alongside the existing API key rather than starting an interactive login flow.
  if (isCustomUrl && !options.apiKey && !hasExplicitMethod) {
    const existingApiKey = getApiKey();
    try {
      saveCredentials({
        apiKey: existingApiKey,
        apiUrl: apiUrl,
      });
      updateConfig({ apiKey: existingApiKey, apiUrl });
      console.log('✓ API URL updated successfully!');
    } catch (error) {
      console.error(
        'Error saving credentials:',
        error instanceof Error ? error.message : 'Unknown error'
      );
      process.exit(1);
    }
    return;
  }

  // If API key provided directly, save it
  if (options.apiKey) {
    // Only validate fc- prefix for cloud API
    if (!isCustomUrl && !options.apiKey.startsWith('fc-')) {
      console.error(
        'Error: Invalid API key format. API keys should start with "fc-"'
      );
      process.exit(1);
    }

    try {
      saveCredentials({
        apiKey: options.apiKey,
        apiUrl: apiUrl,
      });
      console.log('✓ Login successful!');

      updateConfig({
        apiKey: options.apiKey,
        apiUrl: apiUrl,
      });
    } catch (error) {
      console.error(
        'Error saving credentials:',
        error instanceof Error ? error.message : 'Unknown error'
      );
      process.exit(1);
    }
    return;
  }

  try {
    const webUrl = resolveWebUrl(options.webUrl);
    let result: { apiKey: string; apiUrl: string; teamName?: string };

    if (resolved.method === 'manual') {
      result = await manualLogin(apiUrl);
    } else if (resolved.method === 'browser') {
      result = await browserLogin(webUrl, { openBrowser: !resolved.noBrowser });
    } else if (resolved.method === 'device') {
      result = await deviceLogin(webUrl, {
        noBrowser: resolved.noBrowser,
        fallbackToBrowser: !resolved.explicit,
      });
    } else {
      result = await interactiveLogin(webUrl, apiUrl, {
        noBrowser: resolved.noBrowser,
      });
    }

    // Save credentials
    saveCredentials({
      apiKey: result.apiKey,
      apiUrl: result.apiUrl || apiUrl,
    });

    console.log('\n✓ Login successful!');
    if (result.teamName) {
      console.log(`  Team: ${result.teamName}`);
    }

    updateConfig({
      apiKey: result.apiKey,
      apiUrl: result.apiUrl || apiUrl,
    });
  } catch (error) {
    if (error instanceof DeviceAuthAbortedError) {
      console.error(`\n${error.message}`);
      process.exit(error.interruptedBySigint ? 130 : 1);
    }
    console.error(
      '\nError:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exit(1);
  }
}
