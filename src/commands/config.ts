/**
 * Config command implementation
 * Handles configuration and authentication
 */

import { loadCredentials, getConfigDirectoryPath } from '../utils/credentials';
import { getApiKey, getConfig, isUsingOAuthLogin } from '../utils/config';
import { isAuthenticated, ensureAuthenticated } from '../utils/auth';

export interface ConfigureOptions {
  apiKey?: string;
  apiUrl?: string;
  webUrl?: string;
  method?: 'browser' | 'device' | 'manual' | string;
  device?: boolean;
  browser?: boolean;
  noBrowser?: boolean;
}

/**
 * Configure/login - triggers login flow when not authenticated
 */
export async function configure(options: ConfigureOptions = {}): Promise<void> {
  // If not authenticated, trigger the login flow
  if (
    !isAuthenticated() ||
    options.apiKey ||
    options.method ||
    options.device ||
    options.browser === true
  ) {
    // Import handleLoginCommand to avoid circular dependency
    const { handleLoginCommand } = await import('./login');
    await handleLoginCommand({
      apiKey: options.apiKey,
      apiUrl: options.apiUrl,
      webUrl: options.webUrl,
      method: options.method,
      device: options.device,
      browser: options.browser,
      noBrowser: options.noBrowser,
    });
    return;
  }

  // Already authenticated - show config and offer to re-authenticate
  await viewConfig();
  console.log(
    'To re-authenticate, run: firecrawl logout && firecrawl config\n'
  );
}

/**
 * View current configuration (read-only)
 */
export async function viewConfig(): Promise<void> {
  const credentials = loadCredentials();
  const config = getConfig();

  console.log('\n┌─────────────────────────────────────────┐');
  console.log('│          Firecrawl Configuration        │');
  console.log('└─────────────────────────────────────────┘\n');

  if (isAuthenticated()) {
    const apiKey = getApiKey();
    const maskedKey = apiKey
      ? `${apiKey.substring(0, 6)}...${apiKey.slice(-4)}`
      : 'Not set';

    console.log('Status: ✓ Authenticated\n');
    if (isUsingOAuthLogin() && credentials?.oauth) {
      console.log(`Login:    device login (${credentials.oauth.webUrl})`);
    } else {
      console.log(`API Key:  ${maskedKey}`);
    }
    console.log(`API URL:  ${config.apiUrl || 'https://api.firecrawl.dev'}`);
    console.log(`Config:   ${getConfigDirectoryPath()}`);
    console.log('\nCommands:');
    console.log('  firecrawl logout       Clear credentials');
    console.log('  firecrawl config       Re-authenticate');
  } else {
    console.log('Status: Not authenticated\n');
    console.log('Run any command to start authentication, or use:');
    console.log('  firecrawl config    Authenticate with browser or API key');
  }
  console.log('');
}
