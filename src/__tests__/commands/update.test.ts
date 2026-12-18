/**
 * Tests for update command (`firecrawl update --check`, `--json`)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import packageJson from '../../../package.json';
import { handleUpdateCommand } from '../../commands/update';
import * as autoUpdate from '../../utils/auto-update';
import * as installChannel from '../../utils/install-channel';
import * as managedPaths from '../../utils/managed-paths';
import * as managedUpdate from '../../utils/managed-update';
import * as npmRegistry from '../../utils/npm-registry';

vi.mock('../../utils/auto-update', () => ({
  autoUpdateBlocker: vi.fn(),
  setAutoUpdateEnabled: vi.fn(),
  updateNow: vi.fn().mockResolvedValue(true),
  rollbackUpdate: vi.fn().mockResolvedValue(true),
  updateHint: vi.fn().mockReturnValue('Run firecrawl update to update.'),
  updatesAutomatically: vi.fn().mockReturnValue(true),
}));

vi.mock('../../utils/install-channel', () => ({
  detectInstallChannel: vi.fn().mockReturnValue({
    kind: 'npm',
    packageRoot: '/usr/local/lib/node_modules/firecrawl-cli',
  }),
}));

vi.mock('../../utils/managed-paths', () => ({
  selectedManagedVersion: vi.fn().mockReturnValue(undefined),
}));

vi.mock('../../utils/managed-update', () => ({
  managedRegistry: vi.fn().mockReturnValue('https://registry.npmjs.org'),
}));

vi.mock('../../utils/npm-registry', async () => {
  const actual = await vi.importActual('../../utils/npm-registry');
  return {
    ...actual,
    getLatestVersion: vi.fn(),
  };
});

describe('handleUpdateCommand --check', () => {
  let stdoutText: string;
  let loggedLines: string[];
  let errorLines: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    stdoutText = '';
    loggedLines = [];
    errorLines = [];
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'npm',
      packageRoot: '/usr/local/lib/node_modules/firecrawl-cli',
    });
    vi.mocked(managedPaths.selectedManagedVersion).mockReturnValue(undefined);
    vi.mocked(managedUpdate.managedRegistry).mockReturnValue(
      'https://registry.npmjs.org'
    );
    vi.mocked(autoUpdate.updateHint).mockReturnValue(
      'Run firecrawl update to update.'
    );
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: any) => {
        stdoutText += String(chunk);
        return true;
      });
    consoleLogSpy = vi
      .spyOn(console, 'log')
      .mockImplementation((...args: any[]) => {
        loggedLines.push(args.join(' '));
      });
    consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: any[]) => {
        errorLines.push(args.join(' '));
      });
  });

  afterEach(() => {
    process.exitCode = undefined;
    stdoutSpy.mockRestore();
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('prints human-readable update available message with hint and exits 0', async () => {
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: '99.0.0',
      unreachable: false,
    });

    await handleUpdateCommand({ check: true });

    expect(npmRegistry.getLatestVersion).toHaveBeenCalledWith(
      packageJson.name,
      10_000,
      'https://registry.npmjs.org'
    );
    expect(autoUpdate.updateNow).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(loggedLines).toEqual([
      `Current version: ${packageJson.version}`,
      'Latest version:  99.0.0',
      'Update available. Run firecrawl update to update.',
    ]);
  });

  it('prints human-readable up-to-date message and exits 0', async () => {
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: packageJson.version,
      unreachable: false,
    });

    await handleUpdateCommand({ check: true });

    expect(process.exitCode).toBeUndefined();
    expect(loggedLines).toEqual([
      `Current version: ${packageJson.version}`,
      `Latest version:  ${packageJson.version}`,
      'You are on the latest version.',
    ]);
  });

  it('outputs JSON with updateHint when an update is available', async () => {
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'brew',
      cellar: '/opt/homebrew/Cellar/firecrawl-cli',
    });
    vi.mocked(autoUpdate.updateHint).mockReturnValue(
      'Run brew upgrade firecrawl-cli to update.'
    );
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: '99.0.0',
      unreachable: false,
    });

    await handleUpdateCommand({ check: true, json: true });

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: packageJson.version,
      latestVersion: '99.0.0',
      updateAvailable: true,
      installChannel: 'brew',
      updateHint: 'Run brew upgrade firecrawl-cli to update.',
    });
  });

  it('outputs JSON without updateHint when already on latest version', async () => {
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'npm',
      packageRoot: '/usr/local/lib/node_modules/firecrawl-cli',
    });
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: packageJson.version,
      unreachable: false,
    });

    await handleUpdateCommand({ check: true, json: true });

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: packageJson.version,
      latestVersion: packageJson.version,
      updateAvailable: false,
      installChannel: 'npm',
    });
  });

  it('exits 1 when registry is unreachable (human and JSON)', async () => {
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      unreachable: true,
      error: 'HTTP 503',
    });

    await handleUpdateCommand({ check: true });
    expect(process.exitCode).toBe(1);
    expect(errorLines[0]).toContain('Could not check for updates: HTTP 503');

    process.exitCode = undefined;
    stdoutText = '';
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'binary',
      executable: '/usr/local/bin/firecrawl',
      asset: 'firecrawl-darwin-arm64.tar.gz',
    });

    await handleUpdateCommand({ check: true, json: true });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: packageJson.version,
      latestVersion: null,
      updateAvailable: false,
      installChannel: 'binary',
      unreachable: true,
    });
  });

  it.each([
    { check: true, enableAuto: true },
    { check: true, disableAuto: true },
    { check: true, rollback: true },
  ])('rejects combining --check with %j', async (opts) => {
    await handleUpdateCommand(opts);

    expect(process.exitCode).toBe(1);
    expect(errorLines[0]).toContain(
      'Pass only one of --check, --enable-auto, --disable-auto, and --rollback.'
    );
    expect(npmRegistry.getLatestVersion).not.toHaveBeenCalled();
    expect(autoUpdate.updateNow).not.toHaveBeenCalled();
  });

  it('rejects --json without --check', async () => {
    await handleUpdateCommand({ json: true });

    expect(process.exitCode).toBe(1);
    expect(errorLines[0]).toBe('--json can only be used with --check.');
    expect(autoUpdate.updateNow).not.toHaveBeenCalled();
  });

  it('uses selectedManagedVersion for non-binary installs so updated CLIs report up to date', async () => {
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'npm',
      packageRoot: '/usr/local/lib/node_modules/firecrawl-cli',
    });
    vi.mocked(managedPaths.selectedManagedVersion).mockReturnValue('99.0.0');
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: '99.0.0',
      unreachable: false,
    });

    await handleUpdateCommand({ check: true, json: true });

    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: '99.0.0',
      latestVersion: '99.0.0',
      updateAvailable: false,
      installChannel: 'npm',
    });
  });

  it('keeps prerelease latest or current versions pinned (updateAvailable: false)', async () => {
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'npm',
      packageRoot: '/usr/local/lib/node_modules/firecrawl-cli',
    });
    vi.mocked(managedPaths.selectedManagedVersion).mockReturnValue(undefined);
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: '99.0.0-beta.1',
      unreachable: false,
    });

    await handleUpdateCommand({ check: true, json: true });
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: packageJson.version,
      latestVersion: '99.0.0-beta.1',
      updateAvailable: false,
      installChannel: 'npm',
    });

    stdoutText = '';
    vi.mocked(managedPaths.selectedManagedVersion).mockReturnValue(
      '98.0.0-rc.1'
    );
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: '99.0.0',
      unreachable: false,
    });

    await handleUpdateCommand({ check: true, json: true });
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: '98.0.0-rc.1',
      latestVersion: '99.0.0',
      updateAvailable: false,
      installChannel: 'npm',
    });
  });

  it('passes managedRegistry() for non-binary installs and omits it for binary installs', async () => {
    vi.mocked(managedUpdate.managedRegistry).mockReturnValue(
      'https://npm.internal.example'
    );
    vi.mocked(npmRegistry.getLatestVersion).mockResolvedValue({
      version: packageJson.version,
      unreachable: false,
    });

    await handleUpdateCommand({ check: true, json: true });
    expect(npmRegistry.getLatestVersion).toHaveBeenLastCalledWith(
      packageJson.name,
      10_000,
      'https://npm.internal.example'
    );

    vi.mocked(managedUpdate.managedRegistry).mockClear();
    vi.mocked(installChannel.detectInstallChannel).mockReturnValue({
      kind: 'binary',
      executable: '/usr/local/bin/firecrawl',
      asset: 'firecrawl-darwin-arm64.tar.gz',
    });

    await handleUpdateCommand({ check: true, json: true });
    expect(managedUpdate.managedRegistry).not.toHaveBeenCalled();
    expect(npmRegistry.getLatestVersion).toHaveBeenLastCalledWith(
      packageJson.name,
      10_000,
      undefined
    );
  });

  it('reports unreachable when managedRegistry() throws', async () => {
    vi.mocked(managedUpdate.managedRegistry).mockImplementation(() => {
      throw new Error('npm not found on PATH');
    });

    await handleUpdateCommand({ check: true, json: true });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stdoutText)).toEqual({
      currentVersion: packageJson.version,
      latestVersion: null,
      updateAvailable: false,
      installChannel: 'npm',
      unreachable: true,
    });
  });
});
