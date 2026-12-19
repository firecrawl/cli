import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('CLI compatibility aliases', { timeout: 30000 }, () => {
  const cliPath = resolve(process.cwd(), 'dist/index.js');
  const testWithBuiltCli = existsSync(cliPath) ? it : it.skip;

  function run(args: string[]) {
    const script = `
      const auth = require('./dist/utils/auth');
      auth.isAuthenticated = () => false;
      auth.ensureAuthenticated = async () => console.log('AUTH_CHECK');
      require('./dist/utils/credentials').loadCredentials = () => null;
      global.fetch = () => { throw new Error('Unexpected network request'); };
      const print = (value) => console.log(JSON.stringify(value));
      require('./dist/commands/credit-usage').handleCreditUsageCommand = print;
      require('./dist/commands/activity').handleActivityCommand = print;
      require('./dist/commands/alexandria').handleAlexandria = (calls, options) => print({ calls, options });
      const scrape = require('./dist/commands/scrape');
      scrape.handleScrapeCommand = print;
      scrape.handleAllScrapeCommand = (_url, options) => print(options);
      require('./dist/commands/parse').handleParseCommand = print;
      require('./dist/commands/crawl').handleCrawlCommand = print;
      require('./dist/commands/batch-scrape').handleBatchScrapeCommand = print;
      require('./dist/commands/agent').handleAgentCommand = print;
      process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
      require(${JSON.stringify(cliPath)});
    `;
    return spawnSync(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        FIRECRAWL_API_KEY: '',
        FIRECRAWL_NO_UPDATE_CHECK: '1',
      },
    });
  }

  testWithBuiltCli(
    'credits preserves credit-usage options and authentication',
    () => {
      const flags = ['--json', '--pretty', '-o', 'credits.json'];
      const canonical = run(['credit-usage', ...flags]);
      const alias = run(['credits', ...flags]);
      expect(alias.status).toBe(0);
      expect(alias.stdout).toBe(canonical.stdout);
      expect(alias.stdout).toContain('AUTH_CHECK');
      expect(alias.stdout).toContain('"output":"credits.json"');
    }
  );

  testWithBuiltCli('logs preserves activity options and authentication', () => {
    const flags = [
      '--endpoint',
      'scrape',
      '--limit',
      '25',
      '--json',
      '--pretty',
      '-o',
      'activity.json',
    ];
    const canonical = run(['activity', ...flags]);
    const alias = run(['logs', ...flags]);
    expect(alias.status, alias.stderr).toBe(0);
    expect(alias.stdout).toBe(canonical.stdout);
    expect(alias.stdout).toContain('AUTH_CHECK');
    expect(alias.stdout).toContain('"endpoint":"scrape"');
    expect(alias.stdout).toContain('"limit":25');
    expect(alias.stdout).toContain('"output":"activity.json"');
  });

  testWithBuiltCli(
    'status --json and --status --json produce identical valid JSON without login',
    () => {
      const canonical = run(['--status', '--json', '--pretty']);
      const alias = run(['status', '--json', '--pretty']);
      expect(canonical.status, canonical.stderr).toBe(0);
      expect(alias.status, alias.stderr).toBe(0);
      expect(alias.stdout).toBe(canonical.stdout);
      expect(alias.stdout).not.toContain('AUTH_CHECK');
      const parsed = JSON.parse(alias.stdout);
      expect(parsed).toMatchObject({
        authenticated: false,
        authSource: 'none',
        local: expect.objectContaining({
          firecrawlDirExists: expect.any(Boolean),
          gitignoreExists: expect.any(Boolean),
        }),
      });
    }
  );

  testWithBuiltCli(
    'credit-usage history and credits history forward historical options and auth',
    () => {
      const flags = [
        '--bin',
        'day',
        '--by-endpoint',
        '--json',
        '--pretty',
        '-o',
        'history.json',
      ];
      const canonical = run(['credit-usage', 'history', ...flags]);
      const alias = run(['credits', 'history', ...flags]);
      expect(canonical.status, canonical.stderr).toBe(0);
      expect(alias.status, alias.stderr).toBe(0);
      expect(alias.stdout).toBe(canonical.stdout);
      expect(alias.stdout).toContain('AUTH_CHECK');
      expect(alias.stdout).toContain('"historical":true');
      expect(alias.stdout).toContain('"bin":"day"');
      expect(alias.stdout).toContain('"byEndpoint":true');
      expect(alias.stdout).toContain('"output":"history.json"');
    }
  );

  testWithBuiltCli(
    'credit-usage merges parent and history subcommand options',
    () => {
      const result = run([
        'credit-usage',
        '--json',
        'history',
        '--bin',
        'day',
        '--by-api-key',
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('AUTH_CHECK');
      expect(result.stdout).toContain('"historical":true');
      expect(result.stdout).toContain('"bin":"day"');
      expect(result.stdout).toContain('"byApiKey":true');
      expect(result.stdout).toContain('"json":true');
    }
  );

  testWithBuiltCli(
    'credit-usage history skips auth for custom --api-url and forwards apiUrl',
    () => {
      const result = run([
        'credit-usage',
        'history',
        '--api-url',
        'http://localhost:3002',
        '--bin',
        'day',
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('AUTH_CHECK');
      expect(result.stdout).toContain('"historical":true');
      expect(result.stdout).toContain('"apiUrl":"http://localhost:3002"');
      expect(result.stdout).toContain('"bin":"day"');
    }
  );

  testWithBuiltCli(
    'credits preserves parent-level historical flags and authentication',
    () => {
      const flags = ['--bin', 'day', '--by-endpoint', '--json'];
      const canonical = run(['credit-usage', ...flags]);
      const alias = run(['credits', ...flags]);
      expect(canonical.status, canonical.stderr).toBe(0);
      expect(alias.status, alias.stderr).toBe(0);
      expect(alias.stdout).toBe(canonical.stdout);
      expect(alias.stdout).toContain('AUTH_CHECK');
      expect(alias.stdout).toContain('"bin":"day"');
      expect(alias.stdout).toContain('"byEndpoint":true');
    }
  );

  testWithBuiltCli(
    'credit-usage rejects invalid --bin values via CLI validation',
    () => {
      const result = run(['credit-usage', 'history', '--bin', 'week']);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('month, day');
    }
  );

  testWithBuiltCli(
    'status shows the existing unauthenticated overview without login',
    () => {
      const canonical = run(['--status']);
      const alias = run(['status']);
      expect(alias.status).toBe(0);
      expect(alias.stdout).toBe(canonical.stdout);
      expect(alias.stdout).toContain('Not authenticated');
      expect(alias.stdout).not.toContain('AUTH_CHECK');
    }
  );

  testWithBuiltCli.each([
    ['scrape', 'https://example.com'],
    ['https://example.com'],
    ['experimental', 'download', 'https://example.com'],
    ['parse', './report.pdf'],
  ])('accepts --formats for %j', (...command) => {
    const canonical = run([...command, '--format', 'markdown,links']);
    const alias = run([...command, '--formats=markdown,links']);
    expect(alias.status, alias.stderr).toBe(0);
    expect(alias.stdout).toBe(canonical.stdout);
    expect(alias.stdout).toContain('"formats":["markdown","links"]');
  });

  testWithBuiltCli.each(['crawl', 'batch-scrape', 'agent'])(
    'preserves %s job status',
    (command) => {
      const result = run([
        command,
        '12345678-1234-1234-1234-123456789abc',
        '--status',
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('"status":true');
      expect(result.stdout).not.toContain('Not authenticated');
    }
  );
});
