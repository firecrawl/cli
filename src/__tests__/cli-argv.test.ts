import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('CLI argv parsing', { timeout: 30000 }, () => {
  const cliPath = resolve(process.cwd(), 'dist/index.js');
  const testWithBuiltCli = existsSync(cliPath) ? it : it.skip;

  testWithBuiltCli(
    'skips skill notices for setup commands, not matching query words',
    () => {
      for (const [args, expected] of [
        [['search', 'setup', '--help'], true],
        [['search', 'init', '--help'], true],
        [['init', '--help'], false],
        [['setup', '--help'], false],
        [['-y'], false],
        [['--yes'], false],
      ] as const) {
        const script = `
        require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
        require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => console.log('SKILL_NOTICE_CHECK');
        require('./dist/commands/init').handleInitCommand = async () => {};
        process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
        require(${JSON.stringify(cliPath)});
      `;
        const result = spawnSync(process.execPath, ['-e', script], {
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout.includes('SKILL_NOTICE_CHECK')).toBe(expected);
      }
    }
  );

  testWithBuiltCli('rejects invalid PDF page caps before scraping', () => {
    for (const value of ['0', '10001', '2.5', '3pages']) {
      const result = spawnSync(
        process.execPath,
        [
          cliPath,
          'scrape',
          'https://example.com/report.pdf',
          '--max-pages',
          value,
        ],
        { encoding: 'utf8' }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('must be an integer between 1 and 10000');
    }
  });

  testWithBuiltCli('rejects crawl delays outside 1-60000 ms', () => {
    for (const value of ['0', '60001', '1.5', 'abc']) {
      const result = spawnSync(
        process.execPath,
        [cliPath, 'crawl', 'https://example.com', '--delay', value],
        { encoding: 'utf8' }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'must be between 1 and 60000 milliseconds'
      );
    }
  });

  testWithBuiltCli(
    'documents the PDF cap and per-page price in scrape help',
    () => {
      const result = spawnSync(
        process.execPath,
        [cliPath, 'scrape', '--help'],
        { encoding: 'utf8' }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('--max-pages');
      expect(result.stdout.replace(/\s+/g, ' ')).toContain(
        '1 credit per parsed page'
      );
    }
  );

  testWithBuiltCli('lists the developer command in root help output', () => {
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\s*developer\b/m);
  });

  testWithBuiltCli('parses the developer command and shows its help', () => {
    const result = spawnSync(
      process.execPath,
      [cliPath, 'developer', '--help'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: firecrawl developer');
    expect(result.stdout).toContain('--limit');
    for (const removedFilter of [
      '--passages',
      '--types',
      '--repos',
      '--sources',
      '--language',
      '--topic',
      '--license',
      '--min-stars',
      '--max-stars',
      '--archived',
      '--fork',
      '--skills-only',
      '--passage-budget',
    ]) {
      expect(result.stdout).not.toContain(removedFilter);
    }
    expect(result.stdout).toContain('scoping intent in');
    expect(result.stdout.replace(/\s+/g, ' ')).toContain('public repositories');
    // Lean surface: the CLI does not point at the REST API for filters.
    expect(result.stdout).not.toContain('docs.firecrawl.dev');
    expect(result.stderr).not.toContain('unknown command');
  });

  testWithBuiltCli('parses the gov command and shows its help', () => {
    const result = spawnSync(process.execPath, [cliPath, 'gov', '--help'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: firecrawl gov');
  });

  testWithBuiltCli(
    'describes default search highlights and public developer coverage',
    () => {
      const result = spawnSync(
        process.execPath,
        [cliPath, 'search', '--help'],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
        }
      );

      expect(result.status).toBe(0);
      const flattened = result.stdout.replace(/\s+/g, ' ');
      expect(flattened).toContain(
        'Search the web with query-relevant highlights and discover relevant Alexandria tools'
      );
      expect(flattened).toContain(
        'Return query-relevant page excerpts for web and news results when available (default).'
      );
      expect(flattened).toContain('public repositories');
      expect(flattened).toContain('research, pdf, developer');
      expect(flattened).not.toContain('github, research');
    }
  );

  testWithBuiltCli('rejects the github search category', () => {
    const result = spawnSync(
      process.execPath,
      [cliPath, 'search', 'tokio', '--categories', 'github'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      }
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('The github category was removed');
    expect(result.stderr).toContain('--categories developer');
    expect(result.stderr).toContain('firecrawl developer');
  });

  testWithBuiltCli(
    'rejects scrape-only network and parse formats in search',
    () => {
      for (const format of ['network', 'parse', 'markdown,network']) {
        const result = spawnSync(
          process.execPath,
          [cliPath, 'search', 'tokio', '--scrape', '--scrape-formats', format],
          { cwd: process.cwd(), encoding: 'utf8' }
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('not supported by search');
        expect(result.stderr).toContain('firecrawl scrape');
      }
    }
  );

  testWithBuiltCli('lists the research command in root help output', () => {
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\s*research\b/m);
  });

  testWithBuiltCli('parses the research command and shows its help', () => {
    const result = spawnSync(
      process.execPath,
      [cliPath, 'research', '--help'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
      }
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: firecrawl research');
    expect(result.stdout).toContain('search-papers');
    expect(result.stdout).toContain('read-paper');
    expect(result.stderr).not.toContain('unknown command');
  });

  testWithBuiltCli(
    'describes the research index by its real corpus, not just arXiv',
    () => {
      const result = spawnSync(process.execPath, [cliPath, '--help'], {
        cwd: process.cwd(),
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^\s*research\b/m);
      // Collapse wrapping so the assertion does not depend on terminal width.
      const flattened = result.stdout.replace(/\s+/g, ' ');
      expect(flattened).toContain('PubMed');
      expect(flattened).toContain('biomedical');
    }
  );

  testWithBuiltCli(
    'exposes explicit keyless MCP setup and launch flags',
    () => {
      const setup = spawnSync(process.execPath, [cliPath, 'setup', '--help'], {
        cwd: process.cwd(),
        encoding: 'utf8',
      });
      const launch = spawnSync(
        process.execPath,
        [cliPath, 'launch', '--help'],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
        }
      );

      expect(setup.status).toBe(0);
      expect(setup.stdout).toContain('--keyless');
      expect(launch.status).toBe(0);
      expect(launch.stdout).toContain('--keyless');
    }
  );

  testWithBuiltCli(
    'exposes device login flags in login and config help',
    () => {
      for (const cmd of ['login', 'config']) {
        const result = spawnSync(process.execPath, [cliPath, cmd, '--help'], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('--device');
        expect(result.stdout).toContain('--no-browser');
        expect(result.stdout).toContain('--method');
      }
    }
  );

  testWithBuiltCli(
    'preserves both --browser and --no-browser regardless of flag order',
    () => {
      for (const args of [
        ['login', '-b', '--no-browser'],
        ['login', '--no-browser', '-b'],
      ]) {
        const script = `
          require('./dist/commands/login').handleLoginCommand = async (opts) => {
            console.log(JSON.stringify(opts));
          };
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
          require(${JSON.stringify(cliPath)});
        `;
        const result = spawnSync(process.execPath, ['-e', script], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        const parsed = JSON.parse(result.stdout.trim());
        expect(parsed.browser).toBe(true);
        expect(parsed.noBrowser).toBe(true);
      }
    }
  );

  testWithBuiltCli(
    'parses subcommands when a wrapper leaves the entry script path in argv',
    () => {
      const script = `
        process.argv.splice(1, 0, ${JSON.stringify(cliPath)});
        require(process.argv[1]);
      `;

      const result = spawnSync(
        process.execPath,
        ['-e', script, 'setup', '--help'],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
        }
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Usage: firecrawl setup');
      expect(result.stderr).not.toContain('unknown command');
    }
  );

  testWithBuiltCli(
    'documents network, parse, contacts, and links-include-text flags in scrape and batch-scrape help',
    () => {
      for (const cmd of ['scrape', 'batch-scrape']) {
        const result = spawnSync(process.execPath, [cliPath, cmd, '--help'], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('--network-urls');
        expect(result.stdout).toContain('--parse-rules');
        expect(result.stdout).toContain('--parse-rules-file');
        expect(result.stdout).toContain('--links-include-text');
        expect(result.stdout).toContain('emails');
        expect(result.stdout).toContain('phoneNumbers');
      }
    }
  );

  testWithBuiltCli(
    'parses repeatable --network-urls, --parse-rules-file, and --links-include-text without forcing markdown',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-parse-rules-'));
      const rulesFile = join(dir, 'rules.json');
      writeFileSync(rulesFile, JSON.stringify({ title: 'h1', href: 'a@href' }));
      try {
        const args = [
          'scrape',
          'https://example.com',
          '--network-urls',
          'https://api.example.com/*,https://cdn.example.com/*',
          '--network-urls',
          '*://ws.example.com/*',
          '--parse-rules-file',
          rulesFile,
          '--links-include-text',
        ];
        const script = `
          require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
          require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => {};
          require('./dist/commands/scrape').handleScrapeCommand = async (opts) => {
            console.log(JSON.stringify(opts));
          };
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
          require(${JSON.stringify(cliPath)});
        `;
        const result = spawnSync(process.execPath, ['-e', script], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        const parsed = JSON.parse(result.stdout.trim());
        expect(parsed.formats).toBeUndefined();
        expect(parsed.networkUrls).toEqual([
          'https://api.example.com/*',
          'https://cdn.example.com/*',
          '*://ws.example.com/*',
        ]);
        expect(parsed.parseRules).toEqual({ title: 'h1', href: 'a@href' });
        expect(parsed.linksIncludeText).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'rejects missing --network-urls, missing --parse-rules, and conflicting parse rule flags locally',
    () => {
      const cases: Array<[string[], string]> = [
        [
          ['scrape', 'https://example.com', '--format', 'network'],
          'The network format requires --network-urls <urls>',
        ],
        [
          ['scrape', 'https://example.com', '--format', 'parse'],
          'The parse format requires --parse-rules <json> or --parse-rules-file <path>',
        ],
        [
          [
            'scrape',
            'https://example.com',
            '--parse-rules',
            '{"title":"h1"}',
            '--parse-rules-file',
            './rules.json',
          ],
          'Use either --parse-rules or --parse-rules-file, not both',
        ],
        [
          ['scrape', 'https://example.com', '--parse-rules', '{}'],
          '--parse-rules must be a non-empty JSON object',
        ],
        [
          ['scrape', 'https://example.com', '--network-urls', 'not-a-glob'],
          'Invalid network URL pattern',
        ],
      ];

      for (const [args, expectedError] of cases) {
        const result = spawnSync(process.execPath, [cliPath, ...args], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(expectedError);
      }
    }
  );

  testWithBuiltCli(
    'parses batch-scrape repeatable --network-urls, --parse-rules-file, and --links-include-text',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-batch-parse-rules-'));
      const rulesFile = join(dir, 'rules.json');
      writeFileSync(rulesFile, JSON.stringify({ title: 'h1' }));
      try {
        const args = [
          'batch-scrape',
          'https://example.com',
          'https://example.org',
          '--network-urls',
          'https://api.example.com/*',
          '--network-urls',
          '*://cdn.example.com/*',
          '--parse-rules-file',
          rulesFile,
          '--links-include-text',
        ];
        const script = `
          require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
          require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => {};
          require('./dist/utils/auth').ensureAuthenticated = async () => {};
          require('./dist/commands/batch-scrape').handleBatchScrapeCommand = async (opts) => {
            console.log(JSON.stringify(opts));
          };
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
          require(${JSON.stringify(cliPath)});
        `;
        const result = spawnSync(process.execPath, ['-e', script], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        const parsed = JSON.parse(result.stdout.trim());
        expect(parsed.urls).toEqual([
          'https://example.com',
          'https://example.org',
        ]);
        expect(parsed.networkUrls).toEqual([
          'https://api.example.com/*',
          '*://cdn.example.com/*',
        ]);
        expect(parsed.parseRules).toEqual({ title: 'h1' });
        expect(parsed.linksIncludeText).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'rejects invalid batch-scrape network/parse flags locally before calling API',
    () => {
      const cases: Array<[string[], string]> = [
        [
          ['batch-scrape', 'https://example.com', '--format', 'network'],
          'The network format requires --network-urls <urls>',
        ],
        [
          ['batch-scrape', 'https://example.com', '--format', 'parse'],
          'The parse format requires --parse-rules <json> or --parse-rules-file <path>',
        ],
        [
          [
            'batch-scrape',
            'https://example.com',
            '--parse-rules',
            '{"title":"h1"}',
            '--parse-rules-file',
            './rules.json',
          ],
          'Use either --parse-rules or --parse-rules-file, not both',
        ],
        [
          ['batch-scrape', 'https://example.com', '--parse-rules', '{}'],
          '--parse-rules must be a non-empty JSON object',
        ],
        [
          [
            'batch-scrape',
            'https://example.com',
            '--network-urls',
            'ftp://bad/*',
          ],
          'Invalid network URL pattern',
        ],
      ];

      for (const [args, expectedError] of cases) {
        const script = `
          require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
          require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => {};
          require('./dist/utils/auth').ensureAuthenticated = async () => {};
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
          require(${JSON.stringify(cliPath)});
        `;
        const result = spawnSync(process.execPath, ['-e', script], {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: { ...process.env, FIRECRAWL_API_KEY: 'fc-test-key' },
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(expectedError);
      }
    }
  );

  testWithBuiltCli(
    'parses activity / logs flags and rejects invalid endpoint, limit, and interval',
    () => {
      const help = spawnSync(
        process.execPath,
        [cliPath, 'activity', '--help'],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
        }
      );
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Usage: firecrawl activity|logs');
      expect(help.stdout).toContain('--endpoint');
      expect(help.stdout).toContain('--follow');
      expect(help.stdout).toContain('--interval');
      expect(help.stdout).toContain('--jsonl');

      for (const [args, expectedError] of [
        [['activity', '--endpoint', 'nope'], 'Invalid endpoint'],
        [['activity', '--limit', '0'], 'must be an integer between 1 and 100'],
        [
          ['activity', '--limit', '101'],
          'must be an integer between 1 and 100',
        ],
        [
          ['logs', '--interval', '0'],
          'must be an integer between 1 and 300 seconds',
        ],
        [
          ['logs', '--interval', '301'],
          'must be an integer between 1 and 300 seconds',
        ],
      ] as const) {
        const result = spawnSync(process.execPath, [cliPath, ...args], {
          cwd: process.cwd(),
          encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(expectedError);
      }
    }
  );

  testWithBuiltCli(
    'supports --dry-run without credentials across auth-required and keyless commands',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-dry-run-'));
      const sampleHtml = join(dir, 'sample.html');
      writeFileSync(sampleHtml, '<html><body>Hello</body></html>');
      const cleanEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        FIRECRAWL_NO_UPDATE_CHECK: '1',
      };
      delete cleanEnv.FIRECRAWL_API_KEY;
      delete cleanEnv.FIRECRAWL_API_URL;

      try {
        const cases: Array<{
          args: string[];
          method: string;
          path: string;
          auth: string;
        }> = [
          {
            args: ['scrape', 'https://example.com', '--dry-run'],
            method: 'POST',
            path: '/v2/scrape',
            auth: 'keyless',
          },
          {
            args: [
              'search',
              'firecrawl',
              '--include-domains',
              'docs.firecrawl.dev',
              '--exclude-domains',
              'spam.example.com',
              '--from',
              '2026-01-01',
              '--to',
              '2026-12-01',
              '--lane',
              'ultra',
              '--sources',
              'web,papers',
              '--dry-run',
            ],
            method: 'POST',
            path: '/v2/search',
            auth: 'keyless',
          },
          {
            args: ['map', 'https://example.com', '--limit', '10', '--dry-run'],
            method: 'POST',
            path: '/v2/map',
            auth: 'none',
          },
          {
            args: ['crawl', 'https://example.com', '--limit', '5', '--dry-run'],
            method: 'POST',
            path: '/v2/crawl',
            auth: 'none',
          },
          {
            args: [
              'batch-scrape',
              'https://example.com',
              'https://example.org',
              '--dry-run',
            ],
            method: 'POST',
            path: '/v2/batch/scrape',
            auth: 'none',
          },
          {
            args: ['parse', sampleHtml, '--dry-run'],
            method: 'POST',
            path: '/v2/parse',
            auth: 'keyless',
          },
          {
            args: ['agent', 'Find the homepage title', '--dry-run'],
            method: 'POST',
            path: '/v2/agent',
            auth: 'none',
          },
          {
            args: [
              'monitor',
              'create',
              '--name',
              'Pricing',
              '--schedule',
              'every 1 hour',
              '--page',
              'https://example.com/pricing',
              '--dry-run',
            ],
            method: 'POST',
            path: '/v2/monitor',
            auth: 'none',
          },
          {
            args: [
              'monitor',
              'update',
              'mon_1',
              '--state',
              'paused',
              '--dry-run',
            ],
            method: 'PATCH',
            path: '/v2/monitor/mon_1',
            auth: 'none',
          },
          {
            args: ['monitor', 'delete', 'mon_1', '--dry-run'],
            method: 'DELETE',
            path: '/v2/monitor/mon_1',
            auth: 'none',
          },
          {
            args: ['monitor', 'run', 'mon_1', '--dry-run'],
            method: 'POST',
            path: '/v2/monitor/mon_1/run',
            auth: 'none',
          },
        ];

        for (const testCase of cases) {
          const result = spawnSync(
            process.execPath,
            [cliPath, ...testCase.args],
            {
              cwd: process.cwd(),
              encoding: 'utf8',
              env: cleanEnv,
            }
          );
          expect(
            result.status,
            `${testCase.args.join(' ')}: ${result.stderr}`
          ).toBe(0);
          const preview = JSON.parse(result.stdout.trim());
          expect(preview.dryRun).toBe(true);
          expect(preview.method).toBe(testCase.method);
          expect(preview.url).toBe(`https://api.firecrawl.dev${testCase.path}`);
          expect(preview.auth).toBe(testCase.auth);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'routes interact profiles subcommands with option inheritance and auth gating',
    () => {
      const runProfiles = (args: string[]) => {
        const script = `
          const auth = require('./dist/utils/auth');
          auth.isAuthenticated = () => false;
          auth.ensureAuthenticated = async () => console.log('AUTH_CHECK');
          require('./dist/utils/credentials').loadCredentials = () => null;
          require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
          require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => {};
          const interact = require('./dist/commands/interact');
          interact.handleInteractProfilesList = async (opts) => console.log(JSON.stringify({ op: 'list', opts }));
          interact.handleInteractProfilesDelete = async (name, opts) => console.log(JSON.stringify({ op: 'delete', name, opts }));
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
          require(${JSON.stringify(cliPath)});
        `;
        const cleanEnv: NodeJS.ProcessEnv = {
          ...process.env,
          FIRECRAWL_NO_UPDATE_CHECK: '1',
        };
        delete cleanEnv.FIRECRAWL_API_KEY;
        delete cleanEnv.FIRECRAWL_API_URL;
        return spawnSync(process.execPath, ['-e', script], {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: cleanEnv,
        });
      };

      const defaultList = runProfiles(['interact', 'profiles', '--json']);
      expect(defaultList.status, defaultList.stderr).toBe(0);
      expect(defaultList.stdout).toContain('AUTH_CHECK');
      expect(defaultList.stdout).toContain('"op":"list"');
      expect(defaultList.stdout).toContain('"json":true');

      const inherited = runProfiles([
        '-k',
        'fc-global',
        'interact',
        'profiles',
        'list',
        '--pretty',
        '--json',
      ]);
      expect(inherited.status, inherited.stderr).toBe(0);
      expect(inherited.stdout).toContain('"apiKey":"fc-global"');
      expect(inherited.stdout).toContain('"pretty":true');

      const cloudTrailingSlash = runProfiles([
        'interact',
        'profiles',
        '--api-url',
        'https://api.firecrawl.dev/',
        '--json',
      ]);
      expect(cloudTrailingSlash.status, cloudTrailingSlash.stderr).toBe(0);
      expect(cloudTrailingSlash.stdout).toContain('AUTH_CHECK');

      const delCustom = runProfiles([
        'interact',
        'profiles',
        'delete',
        'my-app',
        '--api-url',
        'http://localhost:3002',
        '--json',
      ]);
      expect(delCustom.status, delCustom.stderr).toBe(0);
      expect(delCustom.stdout).not.toContain('AUTH_CHECK');
      expect(delCustom.stdout).toContain('"op":"delete"');
      expect(delCustom.stdout).toContain('"name":"my-app"');
    }
  );

  testWithBuiltCli('parses update --check --json flags', () => {
    const script = `
      require('./dist/commands/update').handleUpdateCommand = async (opts) => console.log(JSON.stringify(opts));
      process.argv = [process.execPath, ${JSON.stringify(cliPath)}, 'update', '--check', '--json'];
      require(${JSON.stringify(cliPath)});
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, FIRECRAWL_NO_UPDATE_CHECK: '1' },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      check: true,
      json: true,
    });
  });

  testWithBuiltCli(
    'forwards -k/--api-key and --api-url identically for status --json and --status --json',
    () => {
      for (const args of [
        [
          '-k',
          'fc-cli-key',
          '--api-url',
          'https://custom.example.com',
          '--status',
          '--json',
        ],
        [
          '-k',
          'fc-cli-key',
          '--api-url',
          'https://custom.example.com',
          'status',
          '--json',
        ],
        [
          '--status',
          '--api-key=fc-cli-key',
          '--api-url=https://custom.example.com',
          '--json',
        ],
      ]) {
        const script = `
          require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
          require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => {};
          require('./dist/commands/status').handleStatusCommand = async (opts) => console.log(JSON.stringify(opts));
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, ...${JSON.stringify(args)}];
          require(${JSON.stringify(cliPath)});
        `;
        const result = spawnSync(process.execPath, ['-e', script], {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: { ...process.env, FIRECRAWL_NO_UPDATE_CHECK: '1' },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          json: true,
          apiKey: 'fc-cli-key',
          apiUrl: 'https://custom.example.com',
        });
      }
    }
  );

  testWithBuiltCli(
    'supports --stdin piping on scrape and batch-scrape and --urls-file -',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-stdin-'));
      const cleanEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        FIRECRAWL_NO_UPDATE_CHECK: '1',
      };
      delete cleanEnv.FIRECRAWL_API_KEY;

      try {
        const scrapePipe = spawnSync(
          process.execPath,
          [cliPath, 'scrape', '--stdin', '--jsonl', '--dry-run'],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: cleanEnv,
            input: '# urls\nhttps://a.example.com\n\nb.example.com\n',
          }
        );
        expect(scrapePipe.status, scrapePipe.stderr).toBe(0);
        const scrapeLines = scrapePipe.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(scrapeLines).toHaveLength(2);
        expect(scrapeLines[0].body.url).toBe('https://a.example.com');
        expect(scrapeLines[1].body.url).toBe('https://b.example.com');

        const emptyScrapePipe = spawnSync(
          process.execPath,
          [cliPath, 'scrape', '--stdin', '--dry-run'],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: cleanEnv,
            input: '# only comments\n\n',
          }
        );
        expect(emptyScrapePipe.status).toBe(1);
        expect(emptyScrapePipe.stderr).toContain('No URLs provided on stdin');

        const batchStdin = spawnSync(
          process.execPath,
          [cliPath, 'batch-scrape', '--stdin', '--dry-run'],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: cleanEnv,
            input: 'https://one.example.com\ntwo.example.com\n',
          }
        );
        expect(batchStdin.status, batchStdin.stderr).toBe(0);
        expect(JSON.parse(batchStdin.stdout.trim()).body.urls).toEqual([
          'https://one.example.com',
          'https://two.example.com',
        ]);

        const batchDash = spawnSync(
          process.execPath,
          [cliPath, 'batch-scrape', '--urls-file', '-', '--dry-run'],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: cleanEnv,
            input: 'https://dash.example.com\n',
          }
        );
        expect(batchDash.status, batchDash.stderr).toBe(0);
        expect(JSON.parse(batchDash.stdout.trim()).body.urls).toEqual([
          'https://dash.example.com',
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'enforces --keyless / --anonymous override and rejects conflicting flags',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-keyless-'));
      const envWithKey: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        FIRECRAWL_API_KEY: 'fc-secret-env-key',
        FIRECRAWL_NO_UPDATE_CHECK: '1',
      };

      try {
        for (const flag of ['--keyless', '--anonymous']) {
          const searchRes = spawnSync(
            process.execPath,
            [cliPath, 'search', 'docs', flag, '--dry-run'],
            { cwd: process.cwd(), encoding: 'utf8', env: envWithKey }
          );
          expect(searchRes.status, searchRes.stderr).toBe(0);
          expect(searchRes.stdout).not.toContain('fc-secret-env-key');
          const preview = JSON.parse(searchRes.stdout.trim());
          expect(preview.auth).toBe('keyless');
          expect(preview.body.sources).toEqual([{ type: 'web' }]);
          expect(preview.body.domainTools).toBe(false);
        }

        const keylessConflicts: Array<[string[], string]> = [
          [
            ['scrape', 'https://example.com', '--keyless', '--api-key', 'fc-1'],
            '--keyless cannot be combined with --api-key',
          ],
          [
            [
              'search',
              'query',
              '--anonymous',
              '--api-url',
              'http://localhost:3002',
            ],
            'custom --api-url',
          ],
          [
            ['scrape', 'benzinga/news/search', '--keyless'],
            '--keyless cannot be combined with Alexandria',
          ],
          [
            [
              'interact',
              '--api-key',
              'fc-parent',
              'stop',
              'scrape-123',
              '--keyless',
            ],
            '--keyless cannot be combined with --api-key',
          ],
          [
            [
              'interact',
              '--api-url',
              'http://localhost:3002',
              'stop',
              'scrape-123',
              '--keyless',
            ],
            'custom --api-url',
          ],
        ];

        for (const [args, expectedError] of keylessConflicts) {
          const res = spawnSync(process.execPath, [cliPath, ...args], {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: envWithKey,
          });
          expect(res.status, args.join(' ')).toBe(1);
          expect(res.stderr).toContain(expectedError);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'validates new search and output shaping flags locally',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-search-flags-'));
      const envWithKey: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        FIRECRAWL_API_KEY: 'fc-secret-env-key',
        FIRECRAWL_NO_UPDATE_CHECK: '1',
      };

      try {
        const validationErrors: Array<[string[], string]> = [
          [
            [
              'search',
              'overlap',
              '--include-domains',
              'Example.COM',
              '--exclude-domains',
              'example.com',
              '--dry-run',
            ],
            'cannot overlap',
          ],
          [
            [
              'search',
              'bad-domain',
              '--include-domains',
              'https://docs.firecrawl.dev/guides',
              '--dry-run',
            ],
            'invalid domain',
          ],
          [
            [
              'search',
              'lane-conflict',
              '--lane',
              'instant',
              '--enrichment',
              '--dry-run',
            ],
            '--lane instant cannot be combined with --enrichment',
          ],
          [
            ['search', 'bad date', '--from', '2026-02-30', '--dry-run'],
            'not a valid calendar date',
          ],
          [
            [
              'search',
              'conflict',
              '--from',
              '2026-01-01',
              '--tbs',
              'qdr:w',
              '--dry-run',
            ],
            'cannot be combined with --tbs',
          ],
          [
            ['search', 'pipe', '--urls', '--json', '--dry-run'],
            '--urls cannot be combined with --json or --jsonl',
          ],
          [
            ['search', 'pipe', '--urls', '--select', 'url', '--dry-run'],
            '--urls cannot be combined with --select',
          ],
          [
            ['scrape', 'https://example.com', '--select', '__proto__'],
            'not allowed',
          ],
          [
            ['scrape', 'https://example.com', '--max-chars', '0'],
            'positive integer',
          ],
        ];

        for (const [args, expectedError] of validationErrors) {
          const res = spawnSync(process.execPath, [cliPath, ...args], {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: envWithKey,
          });
          expect(res.status, args.join(' ')).toBe(1);
          expect(res.stderr).toContain(expectedError);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'exposes new search flags in help, routes single-URL --jsonl through multi-scrape, and sets x-request-id header on Alexandria dry-run',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-search-help-'));
      const envWithKey: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        FIRECRAWL_API_KEY: 'fc-secret-env-key',
        FIRECRAWL_NO_UPDATE_CHECK: '1',
      };

      try {
        // Verify --pretty and Search v2 / piping flags are exposed on search --help
        const searchHelp = spawnSync(
          process.execPath,
          [cliPath, 'search', '--help'],
          { cwd: process.cwd(), encoding: 'utf8', env: envWithKey }
        );
        expect(searchHelp.status).toBe(0);
        expect(searchHelp.stdout).toContain('--pretty');
        expect(searchHelp.stdout).toContain('--urls');
        expect(searchHelp.stdout).toContain('--jsonl');
        expect(searchHelp.stdout).toContain('--include-domains');
        expect(searchHelp.stdout).toContain('--exclude-domains');
        expect(searchHelp.stdout).toContain('--from');
        expect(searchHelp.stdout).toContain('--to');
        expect(searchHelp.stdout).toContain('--lane');
        expect(searchHelp.stdout).toContain('--keyless');
        expect(searchHelp.stdout).toContain('--dry-run');

        // Single positional URL with --jsonl uses the same multi-scrape JSONL record route
        const singleJsonlScript = `
          require('./dist/utils/update-notice').maybeShowUpdateNotice = async () => {};
          require('./dist/utils/skill-update-notice').maybeShowSkillUpdateNotice = async () => {};
          require('./dist/commands/scrape').handleMultiScrapeCommand = async (urls, opts) => {
            console.log(JSON.stringify({ route: 'multi', urls, jsonl: opts.jsonl }));
          };
          process.argv = [process.execPath, ${JSON.stringify(cliPath)}, 'scrape', 'https://example.com', '--jsonl'];
          require(${JSON.stringify(cliPath)});
        `;
        const singleJsonl = spawnSync(
          process.execPath,
          ['-e', singleJsonlScript],
          { cwd: process.cwd(), encoding: 'utf8', env: envWithKey }
        );
        expect(singleJsonl.status, singleJsonl.stderr).toBe(0);
        expect(JSON.parse(singleJsonl.stdout.trim())).toEqual({
          route: 'multi',
          urls: ['https://example.com'],
          jsonl: true,
        });

        // Alexandria dry-run puts requestId in headers (x-request-id), never in body
        const alexDryRun = spawnSync(
          process.execPath,
          [
            cliPath,
            'scrape',
            'benzinga/news/search',
            '--request-id',
            'req-123',
            '--dry-run',
          ],
          { cwd: process.cwd(), encoding: 'utf8', env: envWithKey }
        );
        expect(alexDryRun.status, alexDryRun.stderr).toBe(0);
        const alexPreview = JSON.parse(alexDryRun.stdout.trim());
        expect(alexPreview.headers).toEqual({ 'x-request-id': 'req-123' });
        expect(alexPreview.body).not.toHaveProperty('requestId');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  testWithBuiltCli(
    'documents the --k result-count alias next to --limit',
    () => {
      for (const args of [
        ['developer', '--help'],
        ['gov', '--help'],
        ['research', 'search-papers', '--help'],
        ['research', 'related-papers', '--help'],
        ['research', 'read-paper', '--help'],
      ]) {
        const result = spawnSync(process.execPath, [cliPath, ...args], {
          encoding: 'utf8',
        });
        const label = args.join(' ');
        expect(result.status, `${label}: ${result.stderr}`).toBe(0);
        const help = result.stdout.replace(/\s+/g, ' ');
        expect(help, label).toContain('--k <number>');
        expect(help, label).toContain('Alias for --limit');
        expect(help, label).toContain('--limit <number>');
        expect(help, label).toContain('-k, --api-key <key>');
      }
    }
  );
});
