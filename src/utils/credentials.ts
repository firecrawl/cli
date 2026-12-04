/**
 * OS-level credential storage utility
 * Stores credentials in platform-specific application data directories
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/** OAuth tokens from device login. expiresAt is the access token expiry in epoch ms. */
export interface StoredOAuthLogin {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  webUrl: string;
  /** Random id fixed for the life of one login. */
  loginId?: string;
}

export interface StoredCredentials {
  apiKey?: string;
  apiUrl?: string;
  oauth?: StoredOAuthLogin;
}

/**
 * Get the platform-specific config directory
 */
function getConfigDir(): string {
  const homeDir = os.homedir();
  const platform = os.platform();

  switch (platform) {
    case 'darwin': // macOS
      return path.join(
        homeDir,
        'Library',
        'Application Support',
        'firecrawl-cli'
      );
    case 'win32': // Windows
      return path.join(homeDir, 'AppData', 'Roaming', 'firecrawl-cli');
    default: // Linux and others
      return path.join(homeDir, '.config', 'firecrawl-cli');
  }
}

/**
 * Get the credentials file path
 */
function getCredentialsPath(): string {
  return path.join(getConfigDir(), 'credentials.json');
}

/**
 * Ensure the config directory exists
 */
function ensureConfigDir(): void {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 }); // rwx------
  }
}

/**
 * Replace a file through a rename, so a reader never sees it half written and
 * it never exists with wider permissions than owner-only.
 */
function writeFileAtomic(filePath: string, data: string): void {
  const staged = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(staged, data, {
      encoding: 'utf-8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(staged, filePath);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
}

/**
 * Load credentials from OS storage
 */
export function loadCredentials(): StoredCredentials | null {
  try {
    const credentialsPath = getCredentialsPath();
    if (!fs.existsSync(credentialsPath)) {
      return null;
    }

    const data = fs.readFileSync(credentialsPath, 'utf-8');
    const credentials = JSON.parse(data) as StoredCredentials;
    return credentials;
  } catch (error) {
    // If file is corrupted or unreadable, return null
    return null;
  }
}

/**
 * Replace the stored credentials with exactly these
 */
export function writeCredentials(credentials: StoredCredentials): void {
  try {
    ensureConfigDir();
    writeFileAtomic(getCredentialsPath(), JSON.stringify(credentials, null, 2));
  } catch (error) {
    throw new Error(
      `Failed to save credentials: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

/**
 * Save credentials to OS storage, merged over the stored ones
 */
export function saveCredentials(credentials: StoredCredentials): void {
  writeCredentials({ ...loadCredentials(), ...credentials });
}

export interface CredentialsLockOptions {
  /** A lock older than this was abandoned and may be taken over. */
  staleMs: number;
  /** How long to wait for another process before giving up. */
  waitMs: number;
}

const LOCK_POLL_MS = 50;

/** Age of the lock, or undefined when nobody holds it. */
function lockAge(lockPath: string): number | undefined {
  try {
    const { createdAt } = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    if (typeof createdAt === 'number') return Date.now() - createdAt;
  } catch {
    // Missing, or created a moment ago and not written yet.
  }
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return undefined;
  }
}

function isLockStale(lockPath: string, staleMs: number): boolean {
  const age = lockAge(lockPath);
  return age !== undefined && age > staleMs;
}

function isFileStale(file: string, staleMs: number): boolean {
  return Date.now() - fs.statSync(file).mtimeMs > staleMs;
}

/**
 * Remove a guard left behind by a process that died during a takeover. The
 * guard is moved aside first, so a guard another process created meanwhile is
 * put back instead of deleted.
 */
function reclaimStaleGuard(guard: string, staleMs: number): void {
  const claimed = `${guard}.stale.${process.pid}.${randomUUID()}`;
  try {
    if (!isFileStale(guard, staleMs)) return;
    fs.renameSync(guard, claimed);
  } catch {
    return;
  }
  try {
    if (!isFileStale(claimed, staleMs)) fs.linkSync(claimed, guard);
  } catch {
    // Another process created a new guard meanwhile.
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}

/**
 * Replace an abandoned lock under a short-lived guard. The lock file never
 * disappears during a takeover, so no other process can slip in meanwhile.
 * The guard holds its owner's token. Only its owner removes a live guard, and a stale one is reclaimed.
 */
function takeOverStaleLock(
  lockPath: string,
  content: string,
  staleMs: number
): boolean {
  if (!isLockStale(lockPath, staleMs)) return false;
  const guard = `${lockPath}.takeover`;
  const token = `${process.pid} ${randomUUID()}`;
  try {
    fs.writeFileSync(guard, token, { flag: 'wx', mode: 0o600 });
  } catch {
    reclaimStaleGuard(guard, staleMs);
    return false;
  }
  try {
    if (!isLockStale(lockPath, staleMs)) return false;
    writeFileAtomic(lockPath, content);
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (fs.readFileSync(guard, 'utf-8') === token) {
        fs.rmSync(guard, { force: true });
      }
    } catch {
      // Already reclaimed as stale.
    }
  }
}

/**
 * Run while holding an exclusive lock on the credentials file, shared by
 * every CLI process of this user.
 */
export async function withCredentialsLock<T>(
  run: () => Promise<T>,
  { staleMs, waitMs }: CredentialsLockOptions
): Promise<T> {
  ensureConfigDir();
  const lockPath = `${getCredentialsPath()}.lock`;
  const deadline = Date.now() + waitMs;
  let content: string;
  for (;;) {
    content = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now(),
      id: randomUUID(),
    });
    try {
      fs.writeFileSync(lockPath, content, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows refuses to recreate a file whose deletion is still pending.
      if (
        code !== 'EEXIST' &&
        !(process.platform === 'win32' && code === 'EPERM')
      ) {
        throw error;
      }
    }
    if (takeOverStaleLock(lockPath, content, staleMs)) break;
    if (Date.now() >= deadline) {
      throw new Error(
        'Timed out waiting for another firecrawl process to update the stored login. Try again.'
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }

  const release = () => {
    try {
      if (fs.readFileSync(lockPath, 'utf-8') === content) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // Already taken over as stale.
    }
  };
  process.once('exit', release);
  try {
    return await run();
  } finally {
    process.off('exit', release);
    release();
  }
}

/**
 * Delete stored credentials
 */
export function deleteCredentials(): void {
  try {
    const credentialsPath = getCredentialsPath();
    if (fs.existsSync(credentialsPath)) {
      fs.unlinkSync(credentialsPath);
    }
  } catch (error) {
    throw new Error(
      `Failed to delete credentials: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

/**
 * Get the config directory path (for informational purposes)
 */
export function getConfigDirectoryPath(): string {
  return getConfigDir();
}
