/**
 * Logout command implementation
 * Revokes a device login and clears stored credentials
 */

import { deleteCredentials, loadCredentials } from '../utils/credentials';
import { updateConfig } from '../utils/config';
import { getStoredLogin, revokeLogin } from '../utils/oauth';

/**
 * Main logout command handler
 */
export async function handleLogoutCommand(): Promise<void> {
  const credentials = loadCredentials();
  const login = getStoredLogin();

  if (!credentials || (!credentials.apiKey && !login)) {
    console.log('No credentials found. You are not logged in.');
    return;
  }

  if (login && !(await revokeLogin(login))) {
    console.log(
      'Could not revoke the login session on the server; it expires on its own.'
    );
  }

  try {
    deleteCredentials();
    // Clear the global config
    updateConfig({
      apiKey: '',
      apiUrl: '',
    });

    console.log('✓ Logged out successfully');
  } catch (error) {
    console.error(
      'Error logging out:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exit(1);
  }
}
