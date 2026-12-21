/**
 * Env command implementation
 * Pull authenticated environment variables into project .env files
 */

import * as fs from 'fs';
import * as path from 'path';
import { getApiKey, isUsingOAuthLogin } from '../utils/config';
import { ensureAuthenticated } from '../utils/auth';

export const DEVICE_LOGIN_HAS_NO_KEY =
  'This CLI is signed in with a device login, which has no API key to write. Set FIRECRAWL_API_KEY or pass --api-key with a key from https://www.firecrawl.dev/app/api-keys.';

export interface EnvPullOptions {
  file?: string;
  overwrite?: boolean;
}

/**
 * Pull FIRECRAWL_API_KEY into a local .env file
 */
export async function handleEnvPullCommand(
  options: EnvPullOptions = {}
): Promise<void> {
  if (isUsingOAuthLogin()) {
    throw new Error(DEVICE_LOGIN_HAS_NO_KEY);
  }
  const apiKey = getApiKey() || (await ensureAuthenticated());
  if (isUsingOAuthLogin(apiKey)) {
    throw new Error(DEVICE_LOGIN_HAS_NO_KEY);
  }

  const envFile = options.file || '.env';
  const envPath = path.resolve(process.cwd(), envFile);
  const envKey = 'FIRECRAWL_API_KEY';
  const envLine = `${envKey}=${apiKey}`;

  if (fs.existsSync(envPath)) {
    const contents = fs.readFileSync(envPath, 'utf-8');
    const lines = contents.split('\n');
    const existingIndex = lines.findIndex((line) =>
      line.startsWith(`${envKey}=`)
    );

    if (existingIndex !== -1) {
      if (!options.overwrite) {
        console.log(
          `${envKey} already exists in ${envFile}. Use --overwrite to replace it.`
        );
        return;
      }
      lines[existingIndex] = envLine;
      fs.writeFileSync(envPath, lines.join('\n'), 'utf-8');
      console.log(`✓ Updated ${envKey} in ${envFile}`);
    } else {
      const separator = contents.endsWith('\n') ? '' : '\n';
      fs.appendFileSync(envPath, `${separator}${envLine}\n`, 'utf-8');
      console.log(`✓ Added ${envKey} to ${envFile}`);
    }
  } else {
    fs.writeFileSync(envPath, `${envLine}\n`, 'utf-8');
    console.log(`✓ Created ${envFile} with ${envKey}`);
  }
}
