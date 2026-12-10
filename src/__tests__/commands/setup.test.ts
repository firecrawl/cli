import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import {
  handleMakeDefaultCommand,
  handleSetupCommand,
  installMcp,
  installHermesMcp,
  installOpenClawMcp,
  installSkillsForAgent,
} from '../../commands/setup';
import {
  ALL_SKILL_REPOS,
  BUILD_SKILLS,
  CLI_SKILLS,
  WORKFLOW_SKILLS,
} from '../../commands/skills-install';

import { detectGlobalSkillAgents } from '../../utils/skill-install-agents';

vi.mock('../../utils/skill-install-agents', () => ({
  detectGlobalSkillAgents: vi.fn(() => []),
}));

const cliSkillFlags = `--skill ${CLI_SKILLS.join(' ')}`;
const buildSkillFlags = `--skill ${BUILD_SKILLS.join(' ')}`;
const workflowSkillFlags = `--skill ${WORKFLOW_SKILLS.join(' ')}`;

/** Create a bin directory holding empty stand-ins for the given commands. */
function stubCommands(root: string, commands: string[]): string {
  const bin = path.join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const command of commands) {
    const filename = process.platform === 'win32' ? `${command}.cmd` : command;
    writeFileSync(path.join(bin, filename), '', { mode: 0o755 });
  }
  return bin;
}

function expectSkillsInstall(command: string) {
  const [bin, ...args] = command.split(' ');
  expect(execFileSync).toHaveBeenCalledWith(
    bin,
    args,
    expect.objectContaining({ stdio: 'inherit' })
  );
}
import { configureWebDefaults } from '../../utils/web-defaults';
import { getApiKey, isUsingOAuthLogin } from '../../utils/config';
import { browserLogin, isAuthenticated } from '../../utils/auth';
import { loadCredentials, saveCredentials } from '../../utils/credentials';
import { getCatalogSkills } from '../../utils/skill-catalog';

vi.mock('../../utils/skill-catalog', () => ({
  getCatalogSkills: vi.fn(async () => [
    ...CLI_SKILLS.map((name) => ({ name, family: 'core', files: {} })),
    ...BUILD_SKILLS.map((name) => ({ name, family: 'build', files: {} })),
    ...WORKFLOW_SKILLS.map((name) => ({
      name,
      family: 'workflows',
      files: {},
    })),
  ]),
}));

vi.mock('child_process', () => ({
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock('../../utils/web-defaults', () => ({
  configureWebDefaults: vi.fn(async () => []),
}));

vi.mock('../../utils/config', () => {
  const getApiKey = vi.fn(() => 'fc-test-key');
  const isUsingOAuthLogin = vi.fn(() => false);
  return {
    getApiKey,
    isUsingOAuthLogin,
    getPortableApiKey: () => (isUsingOAuthLogin() ? undefined : getApiKey()),
    updateConfig: vi.fn(),
  };
});

vi.mock('../../utils/auth', async (importOriginal) => ({
  isAuthenticated: vi.fn(() => true),
  browserLogin: vi.fn(async () => ({
    apiKey: 'fc-browser-key',
    apiUrl: 'https://api.firecrawl.dev',
  })),
  persistLogin: (await importOriginal<typeof import('../../utils/auth')>())
    .persistLogin,
}));

vi.mock('../../utils/credentials', () => ({
  loadCredentials: vi.fn(() => null),
  saveCredentials: vi.fn(),
}));

describe('handleSetupCommand', () => {
  let originalHome: string | undefined;
  let originalApiKey: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(detectGlobalSkillAgents).mockReturnValue([]);
    vi.mocked(getApiKey).mockReturnValue('fc-test-key');
    vi.mocked(isUsingOAuthLogin).mockReturnValue(false);
    vi.mocked(isAuthenticated).mockReturnValue(true);
    vi.mocked(loadCredentials).mockReturnValue(null);
    vi.mocked(browserLogin).mockResolvedValue({
      apiKey: 'fc-browser-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
    originalHome = process.env.HOME;
    originalApiKey = process.env.FIRECRAWL_API_KEY;
    delete process.env.FIRECRAWL_API_KEY;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalApiKey === undefined) delete process.env.FIRECRAWL_API_KEY;
    else process.env.FIRECRAWL_API_KEY = originalApiKey;
    vi.restoreAllMocks();
  });

  it('installs in the shared directory when no agents are detected', async () => {
    await handleSetupCommand('skills', {});

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${cliSkillFlags}`
    );
  });

  it.each([
    { agents: ['claude-code'], targets: 'codex claude-code' },
    {
      agents: ['claude-code', 'cursor', 'codex'],
      targets: 'codex claude-code cursor',
    },
  ])(
    'passes detected global targets explicitly: $targets',
    async ({ agents, targets }) => {
      vi.mocked(detectGlobalSkillAgents).mockReturnValue(agents);

      await handleSetupCommand('workflows', {});

      expectSkillsInstall(
        `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent ${targets} ${workflowSkillFlags}`
      );
    }
  );

  it('keeps an explicit target instead of adding detected agents', async () => {
    vi.mocked(detectGlobalSkillAgents).mockReturnValue(['claude-code']);

    await handleSetupCommand('core', { agent: 'cursor' });

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent cursor ${cliSkillFlags}`
    );
    expect(detectGlobalSkillAgents).not.toHaveBeenCalled();
  });

  it.each([
    { agent: 'kiro-cli', directory: '.kiro' },
    {
      agent: 'claude-code',
      directory: 'custom claude',
      variable: 'CLAUDE_CONFIG_DIR',
      configRoot: 'custom claude',
    },
    {
      agent: 'opencode',
      directory: 'custom config/opencode',
      variable: 'XDG_CONFIG_HOME',
      configRoot: 'custom config',
    },
    { agent: 'openclaw', directory: '.clawdbot' },
    {
      agent: 'crush',
      directory: '.config/crush',
      variable: 'XDG_CONFIG_HOME',
      configRoot: 'custom config',
    },
    { agent: 'continue', directory: 'project/.continue' },
  ])(
    'detects real configuration paths during setup: $agent',
    async (testCase) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'skill-targets-'));
      const { detectGlobalSkillAgents: detect } = await vi.importActual<
        typeof import('../../utils/skill-install-agents')
      >('../../utils/skill-install-agents');
      vi.mocked(detectGlobalSkillAgents).mockImplementation(detect);
      vi.spyOn(os, 'homedir').mockReturnValue(root);
      vi.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'project'));
      for (const variable of ['CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
        vi.stubEnv(variable, '');
      }
      try {
        mkdirSync(path.join(root, testCase.directory), { recursive: true });
        mkdirSync(path.join(root, 'project/.promptscript'), {
          recursive: true,
        });
        if (testCase.variable) {
          vi.stubEnv(testCase.variable, path.join(root, testCase.configRoot!));
        }

        await handleSetupCommand('workflows', {});

        expect(execFileSync).toHaveBeenCalledWith(
          'npx',
          expect.arrayContaining(['--agent', 'codex', testCase.agent]),
          expect.objectContaining({ stdio: 'inherit' })
        );
        const install = vi
          .mocked(execFileSync)
          .mock.calls.find(([bin]) => bin === 'npx');
        expect(install?.[1]).not.toContain('promptscript');
        expect(install?.[1]).not.toContain('eve');
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('ships the Alexandria skill in the core set', () => {
    expect(CLI_SKILLS).toContain('firecrawl-alexandria');
  });

  it('refreshes the current workflow catalog, including skills absent from this CLI release', async () => {
    vi.mocked(getCatalogSkills).mockResolvedValueOnce([
      { name: 'firecrawl-new-workflow', family: 'workflows', files: {} },
      { name: 'firecrawl-build', family: 'build', files: {} },
    ]);
    await handleSetupCommand('workflows', { agent: 'cursor' });
    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent cursor --skill firecrawl-new-workflow'
    );
  });

  it.each(['Catalog unavailable', 'HTTP 403', 'Invalid catalog response'])(
    'falls back to release skills with a warning when discovery fails: %s',
    async (message) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(getCatalogSkills).mockRejectedValueOnce(new Error(message));
      await handleSetupCommand('workflows', {});
      expectSkillsInstall(
        `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${workflowSkillFlags}`
      );
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("using this CLI release's skill list")
      );
    }
  );

  it('installs a newly published skill by full name once the catalog lists it', async () => {
    vi.mocked(getCatalogSkills).mockResolvedValueOnce([
      { name: 'firecrawl-new-workflow', family: 'workflows', files: {} },
    ]);
    await handleSetupCommand('firecrawl-new-workflow', {});
    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-new-workflow'
    );
  });

  describe('opt-in vertical skills', () => {
    const catalogWithVerticals = [
      { name: 'firecrawl-lead-gen', family: 'workflows' as const, files: {} },
      {
        name: 'firecrawl-legal-research',
        family: 'verticals' as const,
        files: {},
      },
      {
        name: 'firecrawl-travel-research',
        family: 'verticals' as const,
        files: {},
      },
    ];

    it('leaves vertical skills out of setup workflows', async () => {
      vi.mocked(getCatalogSkills).mockResolvedValueOnce(catalogWithVerticals);
      await handleSetupCommand('workflows', {});
      expectSkillsInstall(
        'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-lead-gen'
      );
    });

    it('installs the whole vertical family with setup verticals', async () => {
      vi.mocked(getCatalogSkills).mockResolvedValueOnce(catalogWithVerticals);
      await handleSetupCommand('verticals', {});
      expectSkillsInstall(
        'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-legal-research firecrawl-travel-research'
      );
    });

    it.each(['legal-research', 'firecrawl-legal-research'])(
      'installs one vertical skill by name: %s',
      async (name) => {
        vi.mocked(getCatalogSkills).mockResolvedValueOnce(catalogWithVerticals);
        await handleSetupCommand(name, {});
        expectSkillsInstall(
          'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-legal-research'
        );
      }
    );

    it('reports a catalog outage during setup verticals', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const exit = vi.spyOn(process, 'exit').mockImplementation(((
        code?: number
      ) => {
        throw new Error(`process.exit:${code}`);
      }) as never);
      vi.mocked(getCatalogSkills).mockRejectedValueOnce(new Error('offline'));
      await expect(handleSetupCommand('verticals', {})).rejects.toThrow(
        'process.exit:1'
      );
      expect(console.error).toHaveBeenCalledWith(
        'Failed to install skills from firecrawl/skills:',
        'offline'
      );
      expect(execFileSync).not.toHaveBeenCalled();
      exit.mockRestore();
    });

    it('rejects a bare name the catalog cannot confirm and says why', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const exit = vi.spyOn(process, 'exit').mockImplementation(((
        code?: number
      ) => {
        throw new Error(`process.exit:${code}`);
      }) as never);
      vi.mocked(getCatalogSkills).mockRejectedValueOnce(new Error('offline'));
      await expect(handleSetupCommand('legal-research', {})).rejects.toThrow(
        'process.exit:1'
      );
      expect(console.error).toHaveBeenCalledWith(
        'Could not reach the skill catalog to confirm "legal-research" (offline). Retry later, or run: firecrawl setup firecrawl-legal-research'
      );
      expect(console.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Unknown setup subcommand')
      );
      expect(execFileSync).not.toHaveBeenCalled();
      exit.mockRestore();
    });
  });

  it('rejects a full skill name the catalog does not list', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((
      code?: number
    ) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    await expect(
      handleSetupCommand('firecrawl-typo-workflow', {})
    ).rejects.toThrow('process.exit:1');
    expect(execFileSync).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('accepts a full skill name when the catalog cannot be reached', async () => {
    vi.mocked(getCatalogSkills).mockRejectedValueOnce(new Error('offline'));
    await handleSetupCommand('firecrawl-new-workflow', {});
    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-new-workflow'
    );
  });

  it('passes --agent to npx as one argument, never through a shell', async () => {
    const agent = 'cursor; touch /tmp/pwned';
    await handleSetupCommand('core', { agent });

    expect(execFileSync).toHaveBeenCalledWith(
      'npx',
      expect.arrayContaining(['--agent', agent]),
      expect.objectContaining({ stdio: 'inherit' })
    );
  });

  it('installs the CLI skills globally for a specific agent without using --all', async () => {
    await handleSetupCommand('skills', { agent: 'cursor' });

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent cursor ${cliSkillFlags}`
    );
  });

  it('treats "core" as the canonical name for the CLI skill set', async () => {
    await handleSetupCommand('core', {});

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${cliSkillFlags}`
    );
  });

  it('installs the build skills from the catalog as their own group', async () => {
    await handleSetupCommand('build', {});

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${buildSkillFlags}`
    );
  });

  it('does not offer auth when already authenticated', async () => {
    await handleSetupCommand('core', {});

    expect(browserLogin).not.toHaveBeenCalled();
  });

  it('prints a hint instead of logging in when unauthenticated and non-interactive', async () => {
    vi.mocked(isAuthenticated).mockReturnValue(false);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleSetupCommand('core', { yes: true });

    expect(browserLogin).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toContain(
      'No Firecrawl API key found'
    );
  });

  it('runs the browser login and persists credentials with --browser when unauthenticated', async () => {
    vi.mocked(isAuthenticated).mockReturnValue(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await handleSetupCommand('core', { yes: true, browser: true });

    expect(browserLogin).toHaveBeenCalled();
    expect(saveCredentials).toHaveBeenCalledWith({
      apiKey: 'fc-browser-key',
      apiUrl: 'https://api.firecrawl.dev',
    });
  });

  it('replaces and revokes a stored device login when the browser login returns an API key', async () => {
    vi.mocked(isAuthenticated).mockReturnValue(false);
    vi.mocked(loadCredentials).mockReturnValue({
      apiUrl: 'https://api.firecrawl.dev',
      oauth: {
        accessToken: 'fco_device',
        refreshToken: 'fcr_device',
        expiresAt: Date.now() + 3600_000,
        webUrl: 'https://auth-test.example',
      },
    });
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await handleSetupCommand('core', { yes: true, browser: true });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(vi.mocked(saveCredentials).mock.calls[0][0]).toStrictEqual({
      apiKey: 'fc-browser-key',
      oauth: undefined,
      apiUrl: 'https://api.firecrawl.dev',
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://auth-test.example/api/oauth/revoke');
    expect(new URLSearchParams(init.body as string).get('token')).toBe(
      'fcr_device'
    );
  });

  it('installs a single catalog skill by exact name', async () => {
    await handleSetupCommand('firecrawl-developer-index', {});

    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-developer-index'
    );
  });

  it('resolves bare skill names by adding the firecrawl- prefix', async () => {
    await handleSetupCommand('developer-index', {});

    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-developer-index'
    );
  });

  it('prefers the build group over the firecrawl-build skill for bare "build"', async () => {
    await handleSetupCommand('build', {});

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${buildSkillFlags}`
    );

    vi.mocked(execFileSync).mockClear();
    await handleSetupCommand('firecrawl-build', {});

    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-build'
    );
  });

  it('installs workflow skills from the catalog as a separate setup option', async () => {
    await handleSetupCommand('workflows', {});

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${workflowSkillFlags}`
    );
  });

  it.each([
    'business-contacts',
    'fantasy-sports',
    'job-postings',
    'lead-gen',
    'lead-research',
  ])('installs the %s workflow by name', async (name) => {
    await handleSetupCommand(name, { agent: 'codex', yes: true });

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex --skill firecrawl-${name}`
    );
  });

  it('installs all skill repos for Codex non-interactively', async () => {
    await installSkillsForAgent(
      'codex',
      { global: true, yes: true },
      ALL_SKILL_REPOS
    );

    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/cli --full-depth --global --yes --agent codex'
    );
    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex'
    );
    expectSkillsInstall(
      'npx -y skills@1.7.2 add firecrawl/firecrawl-workflows --full-depth --global --yes --agent codex'
    );
  });

  it('configures Firecrawl as the default web provider via make default', async () => {
    await handleMakeDefaultCommand({ yes: true });

    expect(configureWebDefaults).toHaveBeenCalledWith({
      undo: false,
      agents: undefined,
    });
  });

  it('installs the default setup bundle with --yes', async () => {
    vi.mocked(getApiKey).mockReturnValue(undefined);

    await handleSetupCommand(undefined, { yes: true });

    expectSkillsInstall(
      `npx -y skills@1.7.2 add firecrawl/skills --full-depth --global --yes --agent codex ${cliSkillFlags}`
    );
    expect(execFileSync).toHaveBeenCalledWith(
      'npx',
      [
        '-y',
        'add-mcp@1.14.0',
        'https://mcp.firecrawl.dev/v2/mcp',
        '--name',
        'firecrawl',
        '--transport',
        'http',
        '--global',
        '--yes',
      ],
      expect.objectContaining({ stdio: 'inherit' })
    );
  });
  it('requires a subcommand for bare setup in non-interactive mode', async () => {
    const originalIsTty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: false,
    });

    try {
      await expect(handleSetupCommand()).rejects.toThrow(
        'Setup subcommand is required in non-interactive mode'
      );
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        configurable: true,
        value: originalIsTty,
      });
    }
  });

  it('configures Firecrawl as the default web provider', async () => {
    await handleSetupCommand('defaults', { yes: true });

    expect(configureWebDefaults).toHaveBeenCalledWith({
      undo: false,
      agents: undefined,
    });
  });

  it('undoes default web provider config', async () => {
    await handleSetupCommand('defaults', { undo: true, yes: true });

    expect(configureWebDefaults).toHaveBeenCalledWith({
      undo: true,
      agents: undefined,
    });
  });

  it('limits defaults config to a single agent', async () => {
    await handleSetupCommand('defaults', { undo: true, agent: 'codex' });

    expect(configureWebDefaults).toHaveBeenCalledWith({
      undo: true,
      agents: ['Codex'],
    });
  });

  it('fails closed before spawning when only a stored API key is available', async () => {
    await expect(
      handleSetupCommand('mcp', {
        agent: 'claude-code',
        global: true,
        yes: true,
      })
    ).rejects.toThrow('Export FIRECRAWL_API_KEY');
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it('can explicitly install keyless MCP without exposing a stored API key', async () => {
    await installMcp({
      agent: 'claude-code',
      global: true,
      yes: true,
      keyless: true,
    });

    expect(execFileSync).toHaveBeenCalledWith(
      'npx',
      [
        '-y',
        'add-mcp@1.14.0',
        'https://mcp.firecrawl.dev/v2/mcp',
        '--name',
        'firecrawl',
        '--transport',
        'http',
        '--global',
        '--agent',
        'claude-code',
        '--yes',
      ],
      expect.objectContaining({ stdio: 'inherit' })
    );
    expect(vi.mocked(execFileSync).mock.calls.flat().join(' ')).not.toContain(
      'fc-test-key'
    );
  });
  it('accepts a launch-scoped environment while keeping the stored key out of MCP config and argv', async () => {
    await installMcp(
      {
        agent: 'claude-code',
        global: true,
        yes: true,
      },
      { ...process.env, FIRECRAWL_API_KEY: 'fc-test-key' }
    );

    const args = vi.mocked(execFileSync).mock.calls[0]?.[1];
    expect(args).toContain('Authorization: Bearer ${FIRECRAWL_API_KEY}');
    expect(args?.join(' ')).not.toContain('fc-test-key');
    const subprocessEnv = vi.mocked(execFileSync).mock.calls[0]?.[2]?.env;
    expect(subprocessEnv?.FIRECRAWL_API_KEY).toBeUndefined();
  });
  it('normalizes launch aliases for environment-backed MCP setup', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await handleSetupCommand('mcp', {
      agent: 'codex-app',
      global: true,
      yes: true,
    });

    expect(execFileSync).toHaveBeenCalledWith(
      'codex',
      [
        'mcp',
        'add',
        'firecrawl',
        '--url',
        'https://mcp.firecrawl.dev/v2/mcp',
        '--bearer-token-env-var',
        'FIRECRAWL_API_KEY',
      ],
      expect.objectContaining({ stdio: 'inherit' })
    );
  });
  it.each([
    ['claude-code', 'Bearer ${FIRECRAWL_API_KEY}'],
    ['vscode', 'Bearer ${env:FIRECRAWL_API_KEY}'],
    ['cursor', 'Bearer ${env:FIRECRAWL_API_KEY}'],
    ['opencode', 'Bearer {env:FIRECRAWL_API_KEY}'],
  ])(
    'uses the %s environment reference when the API key came from the environment',
    async (agent, header) => {
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';

      await handleSetupCommand('mcp', {
        agent,
        global: true,
        yes: true,
      });

      const args = vi.mocked(execFileSync).mock.calls[0]?.[1];
      expect(args).toContain(`Authorization: ${header}`);
      expect(args?.join(' ')).not.toContain('Bearer fc-test-key');
    }
  );

  it('uses Codex native environment-backed bearer configuration', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await handleSetupCommand('mcp', {
      agent: 'codex',
      global: true,
      yes: true,
    });

    expect(execFileSync).toHaveBeenCalledWith(
      'codex',
      [
        'mcp',
        'add',
        'firecrawl',
        '--url',
        'https://mcp.firecrawl.dev/v2/mcp',
        '--bearer-token-env-var',
        'FIRECRAWL_API_KEY',
      ],
      expect.objectContaining({ stdio: 'inherit' })
    );
    expect(vi.mocked(execFileSync).mock.calls.flat(2).join(' ')).not.toContain(
      'fc-test-key'
    );
  });

  it('sets up keyless MCP and says why under a device login', async () => {
    vi.mocked(getApiKey).mockReturnValue('fco_device_access_token');
    vi.mocked(isUsingOAuthLogin).mockReturnValue(true);
    const logSpy = vi.spyOn(console, 'log');

    await handleSetupCommand('mcp', {
      agent: 'claude-code',
      global: true,
      yes: true,
    });

    expect(execFileSync).toHaveBeenCalledWith(
      'npx',
      [
        '-y',
        'add-mcp@1.14.0',
        'https://mcp.firecrawl.dev/v2/mcp',
        '--name',
        'firecrawl',
        '--transport',
        'http',
        '--global',
        '--agent',
        'claude-code',
        '--yes',
      ],
      expect.objectContaining({ stdio: 'inherit' })
    );
    expect(JSON.stringify(vi.mocked(execFileSync).mock.calls)).not.toContain(
      'fco_device_access_token'
    );
    expect(logSpy.mock.calls.flat().join('\n')).toMatch(
      /Device logins have no API key to share/
    );
  });

  it('installs MCP with the keyless hosted Firecrawl URL without credentials', async () => {
    vi.mocked(getApiKey).mockReturnValue(undefined);

    await handleSetupCommand('mcp', {
      agent: 'claude-code',
      global: true,
      yes: true,
    });

    expect(execFileSync).toHaveBeenCalledWith(
      'npx',
      [
        '-y',
        'add-mcp@1.14.0',
        'https://mcp.firecrawl.dev/v2/mcp',
        '--name',
        'firecrawl',
        '--transport',
        'http',
        '--global',
        '--agent',
        'claude-code',
        '--yes',
      ],
      expect.objectContaining({ stdio: 'inherit' })
    );
  });

  it('rejects a stored key before writing Hermes MCP config', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-hermes-test-'));
    process.env.HOME = home;
    const configPath = path.join(home, '.hermes', 'config.yaml');
    mkdirSync(path.dirname(configPath), { recursive: true });
    const originalConfig =
      'theme: dark\nmcp_servers:\n  existing:\n    url: https://example.com/mcp\n';
    writeFileSync(configPath, originalConfig, { mode: 0o600 });

    try {
      await expect(
        handleSetupCommand('mcp', {
          agent: 'hermes',
          global: true,
          yes: true,
        })
      ).rejects.toThrow('Export FIRECRAWL_API_KEY');

      const config = readFileSync(configPath, 'utf-8');
      expect(config).toBe(originalConfig);
      expect(config).toContain('theme: dark');
      expect(config).toContain('existing:');
      expect(config).toContain('mcp_servers:');
      expect(config).not.toContain('firecrawl:');
      expect(config).not.toContain('fc-test-key');
      expect(execFileSync).not.toHaveBeenCalled();
      if (process.platform !== 'win32') {
        expect(statSync(configPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps an environment-backed key indirect in Hermes config', async () => {
    const home = mkdtempSync(
      path.join(os.tmpdir(), 'firecrawl-hermes-env-test-')
    );
    process.env.HOME = home;
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    try {
      await installHermesMcp();

      const config = readFileSync(
        path.join(home, '.hermes', 'config.yaml'),
        'utf-8'
      );
      expect(config).toContain('Authorization: Bearer ${FIRECRAWL_API_KEY}');
      expect(config).not.toContain('Bearer fc-test-key');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('honors explicit keyless setup for Hermes even when a key is stored', async () => {
    const home = mkdtempSync(
      path.join(os.tmpdir(), 'firecrawl-hermes-keyless-test-')
    );
    process.env.HOME = home;

    try {
      await installMcp({ agent: 'hermes', keyless: true });

      const config = readFileSync(
        path.join(home, '.hermes', 'config.yaml'),
        'utf-8'
      );
      expect(config).toContain('https://mcp.firecrawl.dev/v2/mcp');
      expect(config).not.toContain('Authorization');
      expect(config).not.toContain('fc-test-key');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects a stored key before invoking the OpenClaw CLI', async () => {
    await expect(installOpenClawMcp()).rejects.toThrow(
      'Export FIRECRAWL_API_KEY'
    );
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it('uses OpenClaw environment expansion instead of persisting an env-backed key', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await installOpenClawMcp();

    const config = vi.mocked(execFileSync).mock.calls[0]?.[1]?.[3] as string;
    expect(config).toContain('Bearer ${FIRECRAWL_API_KEY}');
    expect(config).not.toContain('Bearer fc-test-key');
  });

  it('honors explicit keyless setup for OpenClaw even when a key is stored', async () => {
    await installMcp({ agent: 'openclaw', keyless: true });

    const config = vi.mocked(execFileSync).mock.calls[0]?.[1]?.[3] as string;
    expect(config).toContain('https://mcp.firecrawl.dev/v2/mcp');
    expect(config).not.toContain('Authorization');
    expect(config).not.toContain('fc-test-key');
  });

  it('surfaces a sanitized OpenClaw setup failure', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw new Error('spawn failed with Authorization: Bearer fc-test-key');
    });

    await expect(installOpenClawMcp()).rejects.toThrow(
      'Failed to configure Firecrawl MCP for OpenClaw. Verify that OpenClaw is installed and available on PATH.'
    );
  });

  it('rejects stored credentials before configuring any launch integration', async () => {
    await expect(
      handleSetupCommand('mcp', {
        agent: 'all',
        global: true,
        yes: true,
      })
    ).rejects.toThrow('Export FIRECRAWL_API_KEY');
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it('uses each client native environment binding with --agent all', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-all-env-test-'));
    const originalPath = process.env.PATH;
    process.env.HOME = home;
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    process.env.PATH = stubCommands(home, ['codex', 'openclaw']);

    try {
      await handleSetupCommand('mcp', {
        agent: 'all',
        global: true,
        yes: true,
      });

      const calls = vi.mocked(execFileSync).mock.calls;
      const serialized = calls.map((call) => (call[1] as string[]).join(' '));
      expect(serialized).toEqual(
        expect.arrayContaining([
          expect.stringContaining('claude-code --yes'),
          expect.stringContaining(
            'Authorization: Bearer ${env:FIRECRAWL_API_KEY}'
          ),
          expect.stringContaining('--bearer-token-env-var FIRECRAWL_API_KEY'),
          expect.stringContaining(
            'Authorization: Bearer {env:FIRECRAWL_API_KEY}'
          ),
          expect.stringContaining('Authorization: Bearer ${FIRECRAWL_API_KEY}'),
        ])
      );
      expect(calls.flat(2).join(' ')).not.toContain('Bearer fc-test-key');
      expect(
        readFileSync(path.join(home, '.hermes', 'config.yaml'), 'utf-8')
      ).toContain('Authorization: Bearer ${FIRECRAWL_API_KEY}');
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('skips clients that are not installed with --agent all and still succeeds', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-all-skip-'));
    const originalPath = process.env.PATH;
    process.env.HOME = home;
    process.env.PATH = stubCommands(home, []);
    vi.mocked(getApiKey).mockReturnValue(undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await handleSetupCommand('mcp', {
        agent: 'all',
        global: true,
        yes: true,
      });

      const commands = vi.mocked(execFileSync).mock.calls.map(([cmd]) => cmd);
      expect(commands).not.toContain('openclaw');
      expect(commands.filter((cmd) => cmd === 'npx')).toHaveLength(8);
      expect(existsSync(path.join(home, '.hermes', 'config.yaml'))).toBe(true);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain('Skipping OpenClaw: openclaw not found on PATH');
      expect(output).toMatch(/Configured: .*Gemini CLI.*Hermes Agent/);
      expect(output).toContain(
        'Skipped: OpenClaw (openclaw not found on PATH)'
      );
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('skips clients without a verified environment binding with --agent all', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-all-env-skip-'));
    const originalPath = process.env.PATH;
    process.env.HOME = home;
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    process.env.PATH = stubCommands(home, []);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await handleSetupCommand('mcp', {
        agent: 'all',
        global: true,
        yes: true,
      });

      const serialized = vi
        .mocked(execFileSync)
        .mock.calls.map(([cmd, args]) =>
          [cmd, ...(args as string[])].join(' ')
        );
      expect(serialized.some((call) => call.includes('antigravity'))).toBe(
        false
      );
      expect(serialized.some((call) => call.startsWith('codex '))).toBe(false);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain('Skipping Codex: codex not found on PATH');
      expect(output).toContain(
        'Skipping Antigravity: no verified environment-variable syntax'
      );
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps configuring other clients when one add-mcp client fails', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-all-fail-'));
    const originalPath = process.env.PATH;
    process.env.HOME = home;
    process.env.PATH = stubCommands(home, ['openclaw']);
    vi.mocked(getApiKey).mockReturnValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(execFileSync).mockImplementation((_cmd, args) => {
      if ((args as string[]).includes('cursor')) {
        throw new Error('add-mcp failed');
      }
      return Buffer.from('');
    });

    try {
      await expect(
        handleSetupCommand('mcp', { agent: 'all', global: true, yes: true })
      ).rejects.toThrow('Failed to configure Firecrawl MCP for Cursor.');

      // On win32, .cmd clients run through cmd.exe with the client in its args.
      const invoked = vi
        .mocked(execFileSync)
        .mock.calls.map(([cmd, args]) =>
          [cmd, ...((args as string[] | undefined) ?? [])].join(' ')
        );
      expect(invoked.filter((line) => /\bnpx\b/.test(line))).toHaveLength(8);
      expect(invoked.some((line) => /\bopenclaw\b/.test(line))).toBe(true);
      expect(existsSync(path.join(home, '.hermes', 'config.yaml'))).toBe(true);
    } finally {
      vi.mocked(execFileSync).mockReset();
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects authenticated --agent all project setup before changing any client', async () => {
    const home = mkdtempSync(
      path.join(os.tmpdir(), 'firecrawl-all-project-preflight-')
    );
    process.env.HOME = home;
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    try {
      await expect(
        handleSetupCommand('mcp', {
          agent: 'all',
          project: true,
          yes: true,
        })
      ).rejects.toThrow(
        'Authenticated --agent all setup does not support --project'
      );

      expect(execFileSync).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalled();
      expect(existsSync(path.join(home, '.hermes', 'config.yaml'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps keyless --agent all project setup available', async () => {
    const home = mkdtempSync(
      path.join(os.tmpdir(), 'firecrawl-all-project-keyless-')
    );
    process.env.HOME = home;
    vi.mocked(getApiKey).mockReturnValue(undefined);

    try {
      await handleSetupCommand('mcp', {
        agent: 'all',
        project: true,
        yes: true,
      });

      const addMcpCalls = vi
        .mocked(execFileSync)
        .mock.calls.filter(([, args]) =>
          (args as string[])?.includes('add-mcp@1.14.0')
        );
      expect(addMcpCalls).toHaveLength(8);
      expect(addMcpCalls.flat(2)).not.toContain('--global');
      expect(
        readFileSync(path.join(home, '.hermes', 'config.yaml'), 'utf-8')
      ).toContain('https://mcp.firecrawl.dev/v2/mcp');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe('config-file clients (Amp, Grok Build, Zed)', () => {
    let home: string;
    let originalXdg: string | undefined;
    let originalAppData: string | undefined;

    beforeEach(() => {
      home = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-config-file-'));
      process.env.HOME = home;
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      originalXdg = process.env.XDG_CONFIG_HOME;
      delete process.env.XDG_CONFIG_HOME;
      originalAppData = process.env.APPDATA;
      process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = originalXdg;
      if (originalAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = originalAppData;
      vi.mocked(os.homedir).mockRestore();
      rmSync(home, { recursive: true, force: true });
    });

    const ampPath = () => path.join(home, '.config', 'amp', 'settings.json');
    const grokPath = () => path.join(home, '.grok', 'config.toml');
    const zedPath = () =>
      process.platform === 'win32'
        ? path.join(home, 'AppData', 'Roaming', 'Zed', 'settings.json')
        : path.join(home, '.config', 'zed', 'settings.json');
    const readJsonc = (filePath: string) =>
      parseJsonc(readFileSync(filePath, 'utf-8')) as Record<string, any>;

    it('writes an environment-backed Amp entry and keeps existing settings and comments', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';
      mkdirSync(path.dirname(ampPath()), { recursive: true });
      writeFileSync(
        ampPath(),
        '{\n  // keep me\n  "amp.notifications.enabled": false,\n  "amp.mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/sse" }\n  }\n}\n'
      );

      await handleSetupCommand('mcp', { agent: 'amp', yes: true });
      const first = readFileSync(ampPath(), 'utf-8');
      await handleSetupCommand('mcp', { agent: 'ampcode', yes: true });

      const raw = readFileSync(ampPath(), 'utf-8');
      expect(raw).toBe(first);
      expect(raw.match(/"firecrawl"/g)).toHaveLength(1);
      expect(raw).toContain('// keep me');
      expect(raw).not.toContain('fc-test-key');
      const settings = readJsonc(ampPath());
      expect(settings['amp.notifications.enabled']).toBe(false);
      expect(settings['amp.mcpServers']).toEqual({
        linear: { url: 'https://mcp.linear.app/sse' },
        firecrawl: {
          url: 'https://mcp.firecrawl.dev/v2/mcp',
          headers: { Authorization: 'Bearer ${FIRECRAWL_API_KEY}' },
        },
      });
      expect(execFileSync).not.toHaveBeenCalled();
    });

    it('writes a keyless Amp entry to settings.jsonc when only that file exists', async () => {
      const jsoncPath = `${ampPath()}c`;
      mkdirSync(path.dirname(jsoncPath), { recursive: true });
      writeFileSync(jsoncPath, '// amp\n{}\n');

      await installMcp({ agent: 'amp', keyless: true });

      expect(existsSync(ampPath())).toBe(false);
      expect(readJsonc(jsoncPath)['amp.mcpServers']).toEqual({
        firecrawl: { url: 'https://mcp.firecrawl.dev/v2/mcp' },
      });
    });

    it('rejects a stored key before writing Amp settings', async () => {
      await expect(
        handleSetupCommand('mcp', { agent: 'amp', yes: true })
      ).rejects.toThrow('Export FIRECRAWL_API_KEY');
      expect(existsSync(ampPath())).toBe(false);
    });

    it('replaces the Grok Build firecrawl table and keeps the rest of config.toml', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';
      mkdirSync(path.dirname(grokPath()), { recursive: true });
      const before =
        '# my grok config\n[models]\ndefault = "grok-build"   \n\n';
      const after =
        '[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n';
      writeFileSync(
        grokPath(),
        before +
          '[mcp_servers.firecrawl]\nurl = "https://old.example.com/mcp"\n\n' +
          '[mcp_servers.firecrawl.headers]\nAuthorization = "Bearer old"\n\n' +
          after
      );

      await handleSetupCommand('mcp', { agent: 'grok', yes: true });
      const first = readFileSync(grokPath(), 'utf-8');
      await handleSetupCommand('mcp', { agent: 'grok-build', yes: true });

      const raw = readFileSync(grokPath(), 'utf-8');
      expect(raw).toBe(first);
      expect(raw.startsWith(before + after)).toBe(true);
      expect(raw).not.toContain('old.example.com');
      expect(raw).not.toContain('fc-test-key');
      expect(raw.match(/\[mcp_servers\.firecrawl\]/g)).toHaveLength(1);
      const config = parseToml(raw) as Record<string, any>;
      expect(config.models).toEqual({ default: 'grok-build' });
      expect(config.mcp_servers).toEqual({
        linear: { url: 'https://mcp.linear.app/mcp' },
        firecrawl: {
          url: 'https://mcp.firecrawl.dev/v2/mcp',
          headers: { Authorization: 'Bearer ${FIRECRAWL_API_KEY}' },
        },
      });
    });

    it('keeps CRLF line endings in a Grok Build config.toml', async () => {
      mkdirSync(path.dirname(grokPath()), { recursive: true });
      const original = '[models]\r\ndefault = "grok-build"\r\n';
      writeFileSync(grokPath(), original);

      await installMcp({ agent: 'grok-build', keyless: true });

      const raw = readFileSync(grokPath(), 'utf-8');
      expect(raw.startsWith(original)).toBe(true);
      expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
      expect(parseToml(raw)).toEqual({
        models: { default: 'grok-build' },
        mcp_servers: { firecrawl: { url: 'https://mcp.firecrawl.dev/v2/mcp' } },
      });
    });

    it('ignores a Grok Build table header inside a multiline string', async () => {
      mkdirSync(path.dirname(grokPath()), { recursive: true });
      const original = [
        '[agent]',
        'notes = """',
        '[mcp_servers.firecrawl]',
        'kept as text',
        '"""',
        '',
      ].join('\n');
      writeFileSync(grokPath(), original);

      await installMcp({ agent: 'grok-build', keyless: true });

      const raw = readFileSync(grokPath(), 'utf-8');
      expect(raw.startsWith(original)).toBe(true);
      expect(parseToml(raw)).toEqual({
        agent: { notes: '[mcp_servers.firecrawl]\nkept as text\n' },
        mcp_servers: { firecrawl: { url: 'https://mcp.firecrawl.dev/v2/mcp' } },
      });
    });

    it('writes a keyless Grok Build entry into a fresh home', async () => {
      await installMcp({ agent: 'grok-build', keyless: true });

      expect(parseToml(readFileSync(grokPath(), 'utf-8'))).toEqual({
        mcp_servers: { firecrawl: { url: 'https://mcp.firecrawl.dev/v2/mcp' } },
      });
    });

    it('leaves an invalid Grok Build config.toml untouched', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';
      mkdirSync(path.dirname(grokPath()), { recursive: true });
      writeFileSync(grokPath(), '[models\n');

      await expect(
        handleSetupCommand('mcp', { agent: 'grok', yes: true })
      ).rejects.toThrow('is not valid TOML');
      expect(readFileSync(grokPath(), 'utf-8')).toBe('[models\n');
    });

    it('refuses a Grok Build firecrawl entry it cannot replace', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';
      mkdirSync(path.dirname(grokPath()), { recursive: true });
      const original =
        '[mcp_servers]\nfirecrawl = { url = "https://old.example.com/mcp" }\n';
      writeFileSync(grokPath(), original);

      await expect(
        handleSetupCommand('mcp', { agent: 'grok', yes: true })
      ).rejects.toThrow('in a form setup cannot replace');
      expect(readFileSync(grokPath(), 'utf-8')).toBe(original);
    });

    it('writes a keyless Zed context server and keeps settings comments', async () => {
      mkdirSync(path.dirname(zedPath()), { recursive: true });
      writeFileSync(
        zedPath(),
        '// Zed settings\n{\n  "theme": "One Dark",\n  "context_servers": {\n    "github": { "url": "https://api.githubcopilot.com/mcp/" },\n  },\n}\n'
      );

      await installMcp({ agent: 'zed', keyless: true });

      const raw = readFileSync(zedPath(), 'utf-8');
      expect(raw).toContain('// Zed settings');
      const settings = readJsonc(zedPath());
      expect(settings.theme).toBe('One Dark');
      expect(settings.context_servers).toEqual({
        github: { url: 'https://api.githubcopilot.com/mcp/' },
        firecrawl: { url: 'https://mcp.firecrawl.dev/v2/mcp' },
      });
    });

    it('adds the Zed entry to a settings file that holds only comments', async () => {
      mkdirSync(path.dirname(zedPath()), { recursive: true });
      writeFileSync(zedPath(), '// Zed settings\n');

      await installMcp({ agent: 'zed', keyless: true });

      expect(readFileSync(zedPath(), 'utf-8')).toContain('// Zed settings');
      expect(readJsonc(zedPath()).context_servers).toEqual({
        firecrawl: { url: 'https://mcp.firecrawl.dev/v2/mcp' },
      });
    });

    it('honors XDG_CONFIG_HOME for Zed on Linux', async () => {
      if (process.platform !== 'linux') return;
      const xdg = path.join(home, 'xdg');
      process.env.XDG_CONFIG_HOME = xdg;

      await installMcp({ agent: 'zed', keyless: true });

      expect(existsSync(path.join(xdg, 'zed', 'settings.json'))).toBe(true);
      expect(existsSync(zedPath())).toBe(false);
    });

    it('rejects an environment-backed key for Zed instead of writing it', async () => {
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';

      await expect(
        handleSetupCommand('mcp', { agent: 'zed', yes: true })
      ).rejects.toThrow('does not have a verified environment-variable syntax');
      expect(existsSync(zedPath())).toBe(false);
    });

    it('rejects --project for config-file clients', async () => {
      await expect(
        installMcp({ agent: 'amp', project: true, keyless: true })
      ).rejects.toThrow('Firecrawl configures Amp in its user settings only');
      expect(existsSync(path.join(process.cwd(), '.amp'))).toBe(false);
    });

    it('configures Amp and Grok Build and skips Zed with --agent all and an environment key', async () => {
      const originalPath = process.env.PATH;
      process.env.FIRECRAWL_API_KEY = 'fc-test-key';
      process.env.PATH = stubCommands(home, []);

      try {
        await handleSetupCommand('mcp', {
          agent: 'all',
          global: true,
          yes: true,
        });

        expect(
          readJsonc(ampPath())['amp.mcpServers'].firecrawl.headers
        ).toEqual({ Authorization: 'Bearer ${FIRECRAWL_API_KEY}' });
        expect(readFileSync(grokPath(), 'utf-8')).toContain(
          'Authorization = "Bearer ${FIRECRAWL_API_KEY}"'
        );
        expect(existsSync(zedPath())).toBe(false);
        const output = vi.mocked(console.log).mock.calls.flat().join('\n');
        expect(output).toMatch(/Configured: .*Amp, Grok Build/);
        expect(output).toContain(
          'Skipping Zed: no verified environment-variable syntax'
        );
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    });

    it('includes Zed in keyless --agent all and skips all three for --project', async () => {
      const originalPath = process.env.PATH;
      process.env.PATH = stubCommands(home, []);
      vi.mocked(getApiKey).mockReturnValue(undefined);

      try {
        await handleSetupCommand('mcp', {
          agent: 'all',
          global: true,
          yes: true,
        });
        expect(readJsonc(zedPath()).context_servers.firecrawl).toEqual({
          url: 'https://mcp.firecrawl.dev/v2/mcp',
        });

        rmSync(path.join(home, '.config'), { recursive: true, force: true });
        rmSync(path.join(home, '.grok'), { recursive: true, force: true });
        await handleSetupCommand('mcp', {
          agent: 'all',
          project: true,
          yes: true,
        });
        expect(existsSync(ampPath())).toBe(false);
        expect(existsSync(grokPath())).toBe(false);
        expect(existsSync(zedPath())).toBe(false);
        expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
          'Skipped: Amp (configured in user settings only, rerun without --project); Grok Build'
        );
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    });
  });

  it('requires a client selection for no-agent environment-backed setup', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await expect(
      handleSetupCommand('mcp', { global: true, yes: true })
    ).rejects.toThrow('requires --agent');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('rejects an environment-backed key for an unknown client instead of persisting it', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await expect(
      handleSetupCommand('mcp', {
        agent: 'future-client',
        global: true,
        yes: true,
      })
    ).rejects.toThrow('does not have a verified environment-variable syntax');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('rejects a stored key for an unknown client before spawning', async () => {
    await expect(
      handleSetupCommand('mcp', {
        agent: 'future-client',
        global: true,
        yes: true,
      })
    ).rejects.toThrow('Export FIRECRAWL_API_KEY');
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it('never includes environment-backed credentials in generated URLs or normal output', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await handleSetupCommand('mcp', {
      agent: 'claude-code',
      global: true,
      yes: true,
    });

    const args = vi.mocked(execFileSync).mock.calls[0]?.[1];
    expect(args).toContain('https://mcp.firecrawl.dev/v2/mcp');
    expect(args?.join(' ')).not.toContain('fc-test-key');
    expect(log.mock.calls.flat().join(' ')).not.toContain('fc-test-key');
  });
  it('never places a stored API key in subprocess argv', async () => {
    await expect(
      handleSetupCommand('mcp', {
        agent: 'claude-code',
        global: true,
        yes: true,
      })
    ).rejects.toThrow('Export FIRECRAWL_API_KEY');
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it('does not print a stored OpenClaw credential when setup is rejected', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(installOpenClawMcp()).rejects.toThrow(
      'Export FIRECRAWL_API_KEY'
    );

    expect(log.mock.calls.flat().join(' ')).not.toContain('fc-test-key');
  });
  it('rejects stored credentials containing hostile characters without spawning or printing them', async () => {
    const hostileKey = 'fc-$(touch /tmp/firecrawl-pwned)`echo bad`"\\n$HOME';
    vi.mocked(getApiKey).mockReturnValue(hostileKey);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await expect(
      handleSetupCommand('mcp', {
        agent: 'claude-code',
        global: true,
        yes: true,
      })
    ).rejects.toThrow('Export FIRECRAWL_API_KEY');

    expect(execFileSync).not.toHaveBeenCalled();
    expect(execSync).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(' ')).not.toContain(hostileKey);
    expect(error.mock.calls.flat().join(' ')).not.toContain(hostileKey);
  });
  // --- Scope: project and global are mutually exclusive ---

  it('rejects conflicting MCP scope flags', async () => {
    await expect(
      handleSetupCommand('mcp', {
        agent: 'claude-code',
        global: true,
        project: true,
      })
    ).rejects.toThrow('Choose either --global or --project');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('keeps project scope for an environment-backed credential', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await handleSetupCommand('mcp', {
      agent: 'cursor',
      project: true,
      yes: true,
    });

    const args = vi.mocked(execFileSync).mock.calls[0]?.[1] as string[];
    expect(args).toContain('Authorization: Bearer ${env:FIRECRAWL_API_KEY}');
    expect(args).not.toContain('--global');
    expect(args.join(' ')).not.toContain('Bearer fc-test-key');
  });

  it('does not force global MCP scope in the default bundle when --project is set', async () => {
    vi.mocked(getApiKey).mockReturnValue(undefined);

    await handleSetupCommand(undefined, {
      agent: 'cursor',
      project: true,
      yes: true,
    });

    const mcpCall = vi
      .mocked(execFileSync)
      .mock.calls.find(
        ([command, args]) =>
          command === 'npx' && !(args as string[]).includes('skills@1.7.2')
      );
    expect(mcpCall).toBeDefined();
    expect(mcpCall?.[1]).not.toContain('--global');
  });

  it('does not force global when using an environment reference (no raw key in header)', async () => {
    // Env-backed cursor uses ${env:FIRECRAWL_API_KEY}, not the literal secret,
    // so project scope is safe and must not be silently overridden.
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    await handleSetupCommand('mcp', {
      agent: 'cursor',
      yes: true,
    });

    const args = vi.mocked(execFileSync).mock.calls[0]?.[1] as string[];
    expect(args.join(' ')).not.toContain('Bearer fc-test-key');
    expect(args).toContain('Authorization: Bearer ${env:FIRECRAWL_API_KEY}');
    expect(args).not.toContain('--global');
  });

  it('does not force global for the keyless (unauthenticated) setup', async () => {
    vi.mocked(getApiKey).mockReturnValue(undefined);

    await handleSetupCommand('mcp', {
      agent: 'claude-code',
      yes: true,
    });

    const args = vi.mocked(execFileSync).mock.calls[0]?.[1] as string[];
    expect(args.join(' ')).not.toContain('--header');
    expect(args).not.toContain('--global');
  });

  // --- Windows: launch .cmd/.exe shims correctly (execFileSync cannot) ---

  it('launches the npx.cmd shim via the shell on win32 with cmd-escaped args', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-win-'));
    const bin = path.join(root, 'Program Files', 'nodejs');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'npx.CMD'), '@exit /b 0\r\n');
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      'platform'
    );
    const originalPath = process.env.PATH;
    const originalPathext = process.env.PATHEXT;
    const originalComspec = process.env.ComSpec;
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: 'win32',
    });
    process.env.PATH = bin;
    process.env.PATHEXT = '.EXE;.CMD';
    process.env.ComSpec = 'cmd.exe';
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    try {
      await handleSetupCommand('mcp', {
        agent: 'claude-code',
        global: true,
        yes: true,
      });

      const call = vi.mocked(execFileSync).mock.calls[0];
      const command = call?.[0] as string;
      const passthruArgs = call?.[1] as string[];
      const opts = call?.[2] as { windowsVerbatimArguments?: boolean };

      expect(command).toBe('cmd.exe');
      expect(passthruArgs.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(opts?.windowsVerbatimArguments).toBe(true);
      expect(passthruArgs[3]).toContain(`^\"${path.join(bin, 'npx.CMD')}^\"`);
      expect(passthruArgs[3]).toContain('add-mcp@1.14.0');
      expect(passthruArgs[3]).toContain(
        '^"Authorization: Bearer ${FIRECRAWL_API_KEY}^"'
      );
    } finally {
      if (originalPlatform)
        Object.defineProperty(process, 'platform', originalPlatform);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalPathext === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = originalPathext;
      if (originalComspec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = originalComspec;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('launches a native Codex executable directly on win32', async () => {
    const bin = mkdtempSync(path.join(os.tmpdir(), 'firecrawl-win-bin-'));
    const codexExe = path.join(bin, 'codex.EXE');
    writeFileSync(codexExe, '');
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      'platform'
    );
    const originalPath = process.env.PATH;
    const originalPathext = process.env.PATHEXT;
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: 'win32',
    });
    process.env.PATH = bin;
    process.env.PATHEXT = '.EXE;.CMD';
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';

    try {
      await handleSetupCommand('mcp', {
        agent: 'codex',
        global: true,
        yes: true,
      });

      const call = vi.mocked(execFileSync).mock.calls[0];
      const command = call?.[0] as string;
      const args = call?.[1] as string[];
      const opts = call?.[2] as { windowsVerbatimArguments?: boolean };
      expect(command).toBe(codexExe);
      expect(args).toContain('--bearer-token-env-var');
      expect(opts?.windowsVerbatimArguments).toBeUndefined();
    } finally {
      if (originalPlatform)
        Object.defineProperty(process, 'platform', originalPlatform);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalPathext === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = originalPathext;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('still spawns bare argv with no shell on non-win32', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    // Sanity: the pre-existing POSIX path is unchanged (argv-safe, no shell).
    await handleSetupCommand('mcp', {
      agent: 'claude-code',
      global: true,
      yes: true,
    });

    const call = vi.mocked(execFileSync).mock.calls[0];
    expect(call?.[0]).toBe('npx');
    expect(
      Array.isArray(call?.[1]) && (call?.[1] as string[]).length
    ).toBeGreaterThan(0);
    expect((call?.[2] as { shell?: boolean })?.shell).toBeUndefined();
  });

  it('strips inherited npm_* env vars before nested npx calls', async () => {
    // Reproduces the bug where running this CLI under `npx -y firecrawl-cli@VERSION`
    // leaks npm_command/npm_lifecycle_event/npm_execpath into nested
    // `npx -y skills add` calls and causes the second iteration to silently
    // not run. Without stripping, only the first repo gets installed.
    const restore = {
      npm_command: process.env.npm_command,
      npm_lifecycle_event: process.env.npm_lifecycle_event,
      npm_execpath: process.env.npm_execpath,
      INIT_CWD: process.env.INIT_CWD,
    };
    process.env.npm_command = 'exec';
    process.env.npm_lifecycle_event = 'npx';
    process.env.npm_execpath = '/fake/npm-cli.js';
    process.env.INIT_CWD = '/fake/init-cwd';

    try {
      await handleSetupCommand('skills', {});

      const allCalls = (
        execFileSync as unknown as {
          mock: { calls: [string, string[], { env?: NodeJS.ProcessEnv }][] };
        }
      ).mock.calls;
      const installCalls = allCalls
        .filter(([, args]) => args.join(' ').includes('skills@1.7.2 add'))
        .map(([, , opts]) => [undefined, opts] as const);
      expect(installCalls.length).toBe(1);
      for (const [, opts] of installCalls) {
        expect(opts.env).toBeDefined();
        expect(opts.env!.npm_command).toBeUndefined();
        expect(opts.env!.npm_lifecycle_event).toBeUndefined();
        expect(opts.env!.npm_execpath).toBeUndefined();
        expect(opts.env!.INIT_CWD).toBeUndefined();
      }
    } finally {
      for (const [k, v] of Object.entries(restore)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
