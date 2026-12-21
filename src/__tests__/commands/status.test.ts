/**
 * Tests for status command (`firecrawl status` / `firecrawl --status`)
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import packageJson from '../../../package.json';
import { handleStatusCommand } from '../../commands/status';
import { initializeConfig } from '../../utils/config';
import { loadCredentials } from '../../utils/credentials';
import { LoginExpiredError } from '../../utils/oauth';
import { setupTest, teardownTest } from '../utils/mock-client';

const mockHome = vi.hoisted(() => ({ dir: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => mockHome.dir || actual.homedir();
  // status.ts imports the module's default export, so the mock has to carry
  // the same override on both shapes.
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('../../utils/credentials', async () => {
  const actual = await vi.importActual('../../utils/credentials');
  return {
    ...actual,
    loadCredentials: vi.fn().mockReturnValue(null),
  };
});

const mockFetch = vi.fn();
global.fetch = mockFetch as any;

describe('handleStatusCommand', () => {
  let tmpDir: string;
  let originalCwd: string;
  let stdoutText: string;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let loggedLines: string[];

  beforeEach(() => {
    setupTest();
    originalCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-status-'));
    process.chdir(tmpDir);

    stdoutText = '';
    loggedLines = [];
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
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.FIRECRAWL_NO_SEARCH_FEEDBACK;
    stdoutSpy.mockRestore();
    consoleLogSpy.mockRestore();
    mockFetch.mockReset();
    vi.mocked(loadCredentials).mockReturnValue(null);
    teardownTest();
    vi.clearAllMocks();
  });

  it('outputs clean JSON when unauthenticated', async () => {
    delete process.env.FIRECRAWL_API_KEY;
    initializeConfig({ apiKey: undefined });

    await handleStatusCommand({ json: true });

    expect(consoleLogSpy).not.toHaveBeenCalled();
    expect(stdoutText.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(stdoutText)).toEqual({
      version: packageJson.version,
      authenticated: false,
      authSource: 'none',
      local: {
        firecrawlDirExists: false,
        firecrawlFileCount: 0,
        gitignoreExists: false,
        gitignoreHasFirecrawl: false,
      },
    });
  });

  it('outputs full JSON including concurrency, credits, local cache, and searchFeedbackDisabled', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    process.env.FIRECRAWL_NO_SEARCH_FEEDBACK = '1';
    initializeConfig({
      apiKey: 'fc-test-key',
      apiUrl: 'https://api.firecrawl.dev',
    });

    fs.writeFileSync(
      path.join(tmpDir, '.gitignore'),
      'node_modules/\n.firecrawl/\n'
    );
    fs.mkdirSync(path.join(tmpDir, '.firecrawl', 'scratchpad'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(tmpDir, '.firecrawl', 'page-1.md'), '# One');
    fs.writeFileSync(path.join(tmpDir, '.firecrawl', 'page-2.md'), '# Two');
    fs.writeFileSync(path.join(tmpDir, '.firecrawl', '.hidden'), 'skip');
    fs.writeFileSync(
      path.join(tmpDir, '.firecrawl', 'scratchpad', 'tmp.md'),
      'skip'
    );

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          activeJobsInQueue: 3,
          maxConcurrency: 20,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            remainingCredits: 4200,
            planCredits: 10000,
            billingPeriodStart: null,
            billingPeriodEnd: null,
          },
        }),
      });

    await handleStatusCommand({ json: true, pretty: true });

    expect(stdoutText.trim().split('\n').length).toBeGreaterThan(1);
    expect(JSON.parse(stdoutText)).toEqual({
      version: packageJson.version,
      authenticated: true,
      authSource: 'env',
      concurrency: { active: 3, max: 20 },
      credits: { remaining: 4200, plan: 10000 },
      local: {
        firecrawlDirExists: true,
        firecrawlFileCount: 2,
        gitignoreExists: true,
        gitignoreHasFirecrawl: true,
      },
      searchFeedbackDisabled: true,
    });
  });

  it('includes error in JSON output when API calls fail with null error body', async () => {
    process.env.FIRECRAWL_API_KEY = 'fc-test-key';
    initializeConfig({
      apiKey: 'fc-test-key',
      apiUrl: 'https://api.firecrawl.dev',
    });

    mockFetch.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: async () => null,
    });

    await handleStatusCommand({ json: true });

    const parsed = JSON.parse(stdoutText);
    expect(parsed.authenticated).toBe(true);
    expect(parsed.error).toBe('HTTP 502: Bad Gateway');
    expect(parsed.concurrency).toBeUndefined();
    expect(parsed.credits).toBeUndefined();
  });

  it('sets authenticated false on LoginExpiredError in JSON output', async () => {
    delete process.env.FIRECRAWL_API_KEY;
    initializeConfig({
      apiKey: 'fc-expired-oauth',
      apiUrl: 'https://api.firecrawl.dev',
    });
    mockFetch.mockRejectedValue(new LoginExpiredError());

    await handleStatusCommand({ json: true });

    const parsed = JSON.parse(stdoutText);
    expect(parsed.authenticated).toBe(false);
    expect(parsed.authSource).toBe('none');
    expect(parsed.error).toContain('firecrawl login');
  });

  it('preserves human-readable output when --json is not passed', async () => {
    delete process.env.FIRECRAWL_API_KEY;
    initializeConfig({ apiKey: undefined });

    await handleStatusCommand();

    const joined = loggedLines.join('\n');
    expect(joined).toContain(`v${packageJson.version}`);
    expect(joined).toContain('Not authenticated');
    expect(joined).toContain('.firecrawl:');
    expect(joined).toContain('.gitignore:');
  });

  it('reports authSource "flag" when authenticated via --api-key', async () => {
    delete process.env.FIRECRAWL_API_KEY;
    initializeConfig({ apiKey: undefined });
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          activeJobsInQueue: 0,
          maxConcurrency: 5,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            remainingCredits: 100,
            planCredits: 500,
            billingPeriodStart: null,
            billingPeriodEnd: null,
          },
        }),
      });

    await handleStatusCommand({
      json: true,
      apiKey: 'fc-cli-flag',
      apiUrl: 'https://custom.firecrawl.dev///',
    });

    const parsed = JSON.parse(stdoutText);
    expect(parsed.authenticated).toBe(true);
    expect(parsed.authSource).toBe('flag');
    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://custom.firecrawl.dev/v2/team/queue-status'
    );
  });

  it('reports authSource "stored" when authenticated via stored credentials', async () => {
    delete process.env.FIRECRAWL_API_KEY;
    vi.mocked(loadCredentials).mockReturnValue({ apiKey: 'fc-stored-key' });
    initializeConfig({ apiKey: undefined });
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          activeJobsInQueue: 1,
          maxConcurrency: 10,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            remainingCredits: 250,
            planCredits: 1000,
            billingPeriodStart: null,
            billingPeriodEnd: null,
          },
        }),
      });

    await handleStatusCommand({ json: true });

    const parsed = JSON.parse(stdoutText);
    expect(parsed.authenticated).toBe(true);
    expect(parsed.authSource).toBe('stored');
    expect(parsed.concurrency).toEqual({ active: 1, max: 10 });
    expect(parsed.credits).toEqual({ remaining: 250, plan: 1000 });
  });

  it('queries custom apiUrl without an API key and omits Authorization header', async () => {
    delete process.env.FIRECRAWL_API_KEY;
    vi.mocked(loadCredentials).mockReturnValue(null);
    initializeConfig({ apiKey: undefined });
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          activeJobsInQueue: 2,
          maxConcurrency: 8,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            remainingCredits: 9999,
            planCredits: 10000,
            billingPeriodStart: null,
            billingPeriodEnd: null,
          },
        }),
      });

    await handleStatusCommand({
      json: true,
      apiUrl: 'http://localhost:3002///',
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toBe(
      'http://localhost:3002/v2/team/queue-status'
    );
    expect(mockFetch.mock.calls[1][0]).toBe(
      'http://localhost:3002/v2/team/credit-usage'
    );
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty(
      'Authorization'
    );
    expect(mockFetch.mock.calls[1][1].headers).not.toHaveProperty(
      'Authorization'
    );
    expect(JSON.parse(stdoutText)).toMatchObject({
      authenticated: false,
      authSource: 'none',
      concurrency: { active: 2, max: 8 },
      credits: { remaining: 9999, plan: 10000 },
    });
  });

  it('does not count the CLI state files in ~/.firecrawl as scraped sites', async () => {
    // Running from the home directory makes the project directory and the
    // CLI's own state directory the same one, so the files auto-update and
    // the update notices keep there were reported as scraped pages
    // (issue #399).
    delete process.env.FIRECRAWL_API_KEY;
    initializeConfig({ apiKey: undefined });
    mockHome.dir = tmpDir;
    try {
      const firecrawlDir = path.join(tmpDir, '.firecrawl');
      fs.mkdirSync(path.join(firecrawlDir, 'versions'), { recursive: true });
      for (const name of [
        'auto-update.json',
        'auto-update-state.json',
        'auto-update.lock',
        'auto-update.log',
        'update-check.json',
        'skill-update-check.json',
      ]) {
        fs.writeFileSync(path.join(firecrawlDir, name), '{}');
      }
      fs.writeFileSync(path.join(firecrawlDir, 'page-1.md'), '# One');

      await handleStatusCommand({ json: true });

      expect(JSON.parse(stdoutText).local).toMatchObject({
        firecrawlDirExists: true,
        firecrawlFileCount: 1,
      });
    } finally {
      mockHome.dir = '';
    }
  });

  it('still counts every file in a project .firecrawl directory', async () => {
    // The exclusion is only for the CLI's own directory: a project which
    // happens to hold a file named like a state file keeps it counted.
    delete process.env.FIRECRAWL_API_KEY;
    initializeConfig({ apiKey: undefined });
    mockHome.dir = path.join(tmpDir, 'elsewhere');
    try {
      const firecrawlDir = path.join(tmpDir, '.firecrawl');
      fs.mkdirSync(firecrawlDir, { recursive: true });
      fs.writeFileSync(path.join(firecrawlDir, 'auto-update.log'), 'mine');
      fs.writeFileSync(path.join(firecrawlDir, 'page-1.md'), '# One');

      await handleStatusCommand({ json: true });

      expect(JSON.parse(stdoutText).local).toMatchObject({
        firecrawlDirExists: true,
        firecrawlFileCount: 2,
      });
    } finally {
      mockHome.dir = '';
    }
  });
});
