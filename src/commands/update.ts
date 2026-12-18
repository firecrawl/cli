import packageJson from '../../package.json';
import {
  autoUpdateBlocker,
  setAutoUpdateEnabled,
  updateNow,
  rollbackUpdate,
  updateHint,
  updatesAutomatically,
} from '../utils/auto-update';
import { detectInstallChannel } from '../utils/install-channel';
import { selectedManagedVersion } from '../utils/managed-paths';
import { managedRegistry } from '../utils/managed-update';
import {
  compareVersions,
  getLatestVersion,
  isPrerelease,
} from '../utils/npm-registry';

export interface UpdateOptions {
  check?: boolean;
  json?: boolean;
  enableAuto?: boolean;
  disableAuto?: boolean;
  rollback?: boolean;
}

export interface UpdateCheckOutput {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  installChannel: string;
  updateHint?: string;
  unreachable?: boolean;
}

export async function handleUpdateCommand(
  options: UpdateOptions = {}
): Promise<void> {
  if (
    [
      options.check,
      options.enableAuto,
      options.disableAuto,
      options.rollback,
    ].filter(Boolean).length > 1
  ) {
    console.error(
      'Pass only one of --check, --enable-auto, --disable-auto, and --rollback.'
    );
    process.exitCode = 1;
    return;
  }

  if (options.json && !options.check) {
    console.error('--json can only be used with --check.');
    process.exitCode = 1;
    return;
  }

  if (options.check) {
    const channel = detectInstallChannel();
    const currentVersion =
      (!isPrerelease(packageJson.version) &&
        channel.kind !== 'binary' &&
        selectedManagedVersion(packageJson.version)) ||
      packageJson.version;
    let latest: Awaited<ReturnType<typeof getLatestVersion>>;
    try {
      latest = await getLatestVersion(
        packageJson.name,
        10_000,
        channel.kind === 'binary' ? undefined : managedRegistry()
      );
    } catch (error) {
      latest = {
        unreachable: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (latest.unreachable || !latest.version) {
      if (options.json) {
        const payload: UpdateCheckOutput = {
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          installChannel: channel.kind,
          unreachable: true,
        };
        process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      } else {
        console.error(
          `Could not check for updates: ${latest.error ?? 'registry unreachable'}`
        );
      }
      process.exitCode = 1;
      return;
    }

    const currentIsPrerelease = isPrerelease(currentVersion);
    const latestIsPrerelease = isPrerelease(latest.version);
    const updateAvailable =
      !currentIsPrerelease &&
      !latestIsPrerelease &&
      compareVersions(currentVersion, latest.version) < 0;
    const hint = updateHint(channel);

    if (options.json) {
      const payload: UpdateCheckOutput = {
        currentVersion,
        latestVersion: latest.version,
        updateAvailable,
        installChannel: channel.kind,
        ...(updateAvailable ? { updateHint: hint } : {}),
      };
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      return;
    }

    console.log(`Current version: ${currentVersion}`);
    console.log(`Latest version:  ${latest.version}`);
    if (updateAvailable) {
      console.log(`Update available. ${hint}`);
    } else if (currentIsPrerelease) {
      console.log(
        `firecrawl ${currentVersion} is a prerelease build and remains pinned.`
      );
    } else if (latestIsPrerelease) {
      console.log(
        'Latest release is a prerelease; leaving this installation unchanged.'
      );
    } else {
      console.log('You are on the latest version.');
    }
    return;
  }

  if (options.rollback) {
    if (!(await rollbackUpdate())) process.exitCode = 1;
    return;
  }
  if (options.enableAuto && !updatesAutomatically(detectInstallChannel())) {
    console.error(
      `Automatic updates are not supported for this installation. ${updateHint(detectInstallChannel())}`
    );
    process.exitCode = 1;
    return;
  }

  if (
    (options.enableAuto || options.disableAuto) &&
    !setAutoUpdateEnabled(!!options.enableAuto)
  ) {
    console.error(
      'Could not save the setting to ~/.firecrawl/auto-update.json.'
    );
    process.exitCode = 1;
    return;
  }

  if (options.disableAuto) {
    console.log(
      `Automatic updates are off for this user. ${updateHint(detectInstallChannel())}`
    );
    return;
  }

  if (options.enableAuto) {
    const blocker = autoUpdateBlocker();
    console.log(
      blocker
        ? `Automatic updates are on, but stay paused while ${blocker}.`
        : 'Automatic updates are on.'
    );
    return;
  }

  if (!(await updateNow())) process.exitCode = 1;
}
