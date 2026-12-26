#!/usr/bin/env node

/**
 * Firecrawl CLI
 * Entry point for the CLI application
 */

import { Command, InvalidArgumentError, Option } from 'commander';
import { addFormatsAlias } from './utils/format-option';
import {
  addAlexandriaScrapeOptions,
  createFindToolsCommand,
  createFindSkillsCommand,
  createReadSkillCommand,
  createCreateSkillCommand,
  createUpdateSkillCommand,
  handleAlexandria,
} from './commands/alexandria';
import { readFileSync } from 'fs';
import {
  buildScrapeParams,
  handleScrapeCommand,
  handleMultiScrapeCommand,
  handleAllScrapeCommand,
} from './commands/scrape';
import { initializeConfig, updateConfig } from './utils/config';
import { configure, viewConfig } from './commands/config';
import { handleCreditUsageCommand } from './commands/credit-usage';
import { handleCrawlCommand } from './commands/crawl';
import {
  collectBatchScrapeUrlsAsync,
  handleBatchScrapeCommand,
} from './commands/batch-scrape';
import { handleMapCommand } from './commands/map';
import { handleParseCommand } from './commands/parse';
import { createMonitorCommand } from './commands/monitor';
import { handleSearchCommand, VALID_SEARCH_SOURCES } from './commands/search';
import { handleDeveloperSearchCommand } from './commands/developer';
import { handleGovSearchCommand } from './commands/gov';
import {
  handleInspectPaperCommand,
  handleLookupProteinCommand,
  handleReadPaperCommand,
  handleRelatedPapersCommand,
  handleSearchPapersCommand,
} from './commands/research';
import {
  handleSearchFeedbackCommand,
  parseValuableSourcesArg,
  parseValuableResultsArg,
  parseMissingContentArg,
  type SearchFeedbackRating,
} from './commands/search-feedback';
import {
  handleEndpointFeedbackCommand,
  parseEndpointFeedbackCliOptions,
  parseEndpointFeedbackEndpoint,
} from './commands/feedback';
import { handleAgentCommand, handleAgentThreadCommand } from './commands/agent';
import {
  handleBrowserLaunch,
  handleBrowserExecute,
  handleBrowserList,
  handleBrowserClose,
  handleBrowserQuickExecute,
} from './commands/browser';
import {
  ACTIVITY_ENDPOINTS,
  handleActivityCommand,
  parseActivityEndpoint,
  parseActivityInterval,
  parseActivityLimit,
} from './commands/activity';
import {
  handleInteractExecute,
  handleInteractStop,
  handleInteractProfilesList,
  handleInteractProfilesDelete,
} from './commands/interact';
import { handleVersionCommand } from './commands/version';
import { handleLoginCommand } from './commands/login';
import { handleLogoutCommand } from './commands/logout';
import { handleLaunchCommand } from './commands/launch';
import {
  handleInitCommand,
  scaffoldTemplate,
  findTemplate,
  stepAuth,
} from './commands/init';
import { handleMakeDefaultCommand, handleSetupCommand } from './commands/setup';
import type { SetupSubcommand } from './commands/setup';
import { handleEnvPullCommand } from './commands/env';
import { handleStatusCommand } from './commands/status';
import { handleDoctorCommand } from './commands/doctor';
import { isUrl, normalizeUrl } from './utils/url';
import { validateKeylessOverride } from './utils/client';
import { buildDryRunPreview, emitDryRunPreview } from './utils/dry-run';
import { mergeAndNormalizeUrls, readUrlsFromStream } from './utils/stdin';
import { parseMaxChars, parseSelectFields } from './utils/transform';
import { resolveScrapeTarget } from './utils/scrape-target';
import {
  onlyMainContentFlag,
  parseCrawlDelay,
  parseMaxPages,
  parseNetworkUrls,
  parseScrapeOptions,
  validateNetworkUrls,
  validateParseRules,
} from './utils/options';
import { isJobId } from './utils/job';
import { ensureAuthenticated, printBanner } from './utils/auth';
import { maybeShowUpdateNotice } from './utils/update-notice';
import {
  isAutoUpdateWorker,
  runAutoUpdateWorker,
  startAutoUpdate,
  updateHint,
} from './utils/auto-update';
import { detectInstallChannel } from './utils/install-channel';
import { handleUpdateCommand } from './commands/update';
import { maybeShowSkillUpdateNotice } from './utils/skill-update-notice';
import packageJson from '../package.json';
import type {
  SearchSource,
  SearchCategory,
  SearchScrapeFormat,
} from './types/search';
import type { RelatedPapersOptions } from './types/research';
import type { AgentExchangeOptions, AgentWebhookConfig } from 'firecrawl';
import { createListCommand, createAlexandriaCommand } from './commands/list';

// Initialize global configuration from environment variables
initializeConfig();

// Commands that require authentication.
// NOTE: `scrape`, `search`, and `parse` are intentionally excluded — they fall
// back to the keyless free tier (rate-limited per IP) when no API key is
// configured, so they must not prompt for login. They still use a configured
// key when present.
const AUTH_REQUIRED_COMMANDS = [
  'download',
  'crawl',
  'batch-scrape',
  'map',
  'feedback',
  'search-feedback',
  'agent',
  'browser',
  'credit-usage',
  'activity',
  'logs',
  'monitor',
];

const commandSet = new Set<string>([]);

function collectTopLevelCommands(): void {
  commandSet.clear();
  for (const command of program.commands) {
    commandSet.add(command.name());
    for (const alias of command.aliases()) {
      commandSet.add(alias);
    }
  }
}

function parseJsonInput(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${label}: ${error instanceof Error ? error.message : 'Unable to parse JSON'}`
    );
  }
}

function parseJsonFromFile(filePath: string, label: string): unknown {
  try {
    const content = readFileSync(filePath, 'utf-8');
    return parseJsonInput(content, `${label} file`);
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Could not read ${label} file: ${filePath}`);
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${label} file: ${filePath}`);
    }
    throw error;
  }
}

function parseJsonPayload(
  inline: string | undefined,
  filePath: string | undefined,
  label: string
): unknown | undefined {
  if (inline !== undefined) {
    return parseJsonInput(inline, label);
  }

  if (filePath !== undefined) {
    return parseJsonFromFile(filePath, label);
  }

  return undefined;
}

function parseJsonObject(
  inline: string | undefined,
  filePath: string | undefined,
  label: string
): Record<string, unknown> | undefined {
  const parsed = parseJsonPayload(inline, filePath, label);
  if (parsed === undefined) {
    return undefined;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label}: expected a JSON object`);
  }

  return parsed as Record<string, unknown>;
}

function parseJsonArray(
  inline: string | undefined,
  filePath: string | undefined,
  label: string
): Record<string, unknown>[] | undefined {
  const parsed = parseJsonPayload(inline, filePath, label);
  if (parsed === undefined) {
    return undefined;
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid ${label}: expected a JSON array`);
  }

  return parsed as Record<string, unknown>[];
}

function parseWebhookOption(
  raw: string | undefined,
  label: string
): string | Record<string, unknown> | undefined {
  if (!raw) {
    return undefined;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = parseJsonPayload(trimmed, undefined, label);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(`Invalid ${label}: expected webhook object or URL`);
    }
    return parsed as Record<string, unknown>;
  }

  return trimmed;
}

function parseCommaList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? values : undefined;
}

function researchLimit(options: {
  limit?: number;
  k?: number;
}): number | undefined {
  return options.k ?? options.limit;
}

function parseNonEmpty(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidArgumentError('Must not be empty.');
  return trimmed;
}

function parseJurisdiction(value: string): string {
  const jurisdiction = value.trim().toLowerCase();
  if (!/^us(-[a-z]{2})?$/.test(jurisdiction)) {
    throw new InvalidArgumentError(
      'Must be "us" for federal, or "us-" plus a two-letter state or territory code, such as "us-ca" or "us-dc".'
    );
  }
  return jurisdiction;
}

function parseAgentWebhookOption(
  raw: string | undefined,
  label: string
): string | AgentWebhookConfig | undefined {
  const webhook = parseWebhookOption(raw, label);

  if (webhook === undefined || typeof webhook === 'string') {
    return webhook;
  }

  if (typeof webhook.url !== 'string' || webhook.url.trim().length === 0) {
    throw new Error(
      `Invalid ${label}: webhook object requires a non-empty "url"`
    );
  }

  return webhook as unknown as AgentWebhookConfig;
}

function getFirstPositionalArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg || arg === '--' || arg === '--status') {
      continue;
    }

    if (!arg.startsWith('-')) {
      return arg;
    }

    // Skip values for known global options and positional flags used before subcommand parsing.
    if (
      [
        '-k',
        '--api-key',
        '--api-url',
        '-u',
        '--url',
        '-f',
        '--format',
        '--formats',
      ].includes(arg) &&
      args[i + 1] !== undefined
    ) {
      i += 1;
      continue;
    }

    if (arg.startsWith('--')) {
      const equalsIndex = arg.indexOf('=');
      if (equalsIndex !== -1) {
        continue;
      }

      // Single-dash option with attached value is rare in commander CLI usage;
      // safest to ignore as positional-only command parser here.
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) {
        i += 1;
        continue;
      }
    }
  }

  return undefined;
}

function shouldShowGlobalStatus(args: string[]): boolean {
  const command = getFirstPositionalArg(args);
  if (!command) {
    return true;
  }

  return !commandSet.has(command);
}

function extractGlobalStatusArgs(args: string[]): {
  apiKey?: string;
  apiUrl?: string;
} {
  let apiKey: string | undefined;
  let apiUrl: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if ((arg === '-k' || arg === '--api-key') && args[i + 1] !== undefined) {
      apiKey = args[++i];
    } else if (arg.startsWith('--api-key=')) {
      apiKey = arg.slice('--api-key='.length);
    } else if (arg.startsWith('-k=')) {
      apiKey = arg.slice('-k='.length);
    } else if (arg === '--api-url' && args[i + 1] !== undefined) {
      apiUrl = args[++i];
    } else if (arg.startsWith('--api-url=')) {
      apiUrl = arg.slice('--api-url='.length);
    }
  }
  return { apiKey, apiUrl };
}

const program = new Command();

program
  .name('firecrawl')
  .description(
    'Firecrawl CLI. Search, scrape and interact with the web from your terminal or any coding agent.'
  )
  .version(packageJson.version)
  .option(
    '-k, --api-key <key>',
    'Firecrawl API key (or set FIRECRAWL_API_KEY env var)'
  )
  .option('--api-url <url>', 'API URL (or set FIRECRAWL_API_URL env var)')
  .addOption(
    new Option('--enable <feature>').choices(['alexandria']).hideHelp()
  )
  .option('--status', 'Show version, auth status, concurrency, and credits')
  .allowUnknownOption() // Allow unknown options when URL is passed directly
  .hook('preAction', async (thisCommand, actionCommand) => {
    // Command-level credentials take precedence over root options.
    const globalOptions = thisCommand.opts();
    const commandOptions = actionCommand.opts();
    const commandName = actionCommand.name();
    const parentCommandName = actionCommand.parent?.name();
    const parentOpts =
      commandName === 'stop' && parentCommandName === 'interact'
        ? actionCommand.parent?.opts()
        : undefined;
    const isKeylessApiCommand =
      commandName === 'scrape' ||
      commandName === 'search' ||
      commandName === 'parse' ||
      commandName === 'interact' ||
      (commandName === 'stop' && parentCommandName === 'interact');

    const forceKeyless =
      isKeylessApiCommand &&
      Boolean(
        commandOptions.keyless ||
        commandOptions.anonymous ||
        parentOpts?.keyless ||
        parentOpts?.anonymous
      );

    if (forceKeyless) {
      try {
        validateKeylessOverride({
          keyless: true,
          apiKey:
            commandOptions.apiKey || parentOpts?.apiKey || globalOptions.apiKey,
          apiUrl:
            commandOptions.apiUrl || parentOpts?.apiUrl || globalOptions.apiUrl,
        });
      } catch (error) {
        console.error(
          'Error:',
          error instanceof Error ? error.message : String(error)
        );
        process.exit(1);
      }
    } else {
      const effectiveApiKey =
        commandOptions.apiKey || parentOpts?.apiKey || globalOptions.apiKey;
      const effectiveApiUrl = parentOpts?.apiUrl || globalOptions.apiUrl;
      if (effectiveApiKey) {
        updateConfig({ apiKey: effectiveApiKey });
      }
      if (effectiveApiUrl) {
        updateConfig({ apiUrl: effectiveApiUrl });
      }
    }

    // Check if this command requires authentication
    if (commandName === 'scrape')
      resolveScrapeTarget(actionCommand.args, commandOptions);
    if (
      AUTH_REQUIRED_COMMANDS.includes(commandName) &&
      !commandOptions.dryRun
    ) {
      // Skip auth for custom API URLs (e.g., local development)
      // Check both global and command-level options
      const { isCustomApiUrl } = await import('./utils/config');
      const effectiveApiUrl = commandOptions.apiUrl || globalOptions.apiUrl;
      if (!isCustomApiUrl(effectiveApiUrl)) {
        // Ensure user is authenticated (prompts for login if needed)
        await ensureAuthenticated();
      }
    }
  });

/**
 * Create and configure the scrape command
 */
function createScrapeCommand(): Command {
  const scrapeCmd = new Command('scrape')
    .description(
      'Scrape URLs or execute Alexandria provider/capability tools. Multiple URLs are saved to .firecrawl/'
    )
    .argument('[urls...]', 'URL(s) or provider/capability tool address(es)')
    .option(
      '-u, --url <url>',
      'URL to scrape (alternative to positional argument)'
    )
    .option('-H, --html', 'Output raw HTML (shortcut for --format html)')
    .option(
      '-f, --format <formats>',
      'Output format(s). Multiple formats can be specified with commas (e.g., "markdown,links,images"). Available: markdown, html, rawHtml, links, images, emails, phoneNumbers, screenshot, summary, changeTracking, json, attributes, branding, network, parse. Single format outputs raw content; multiple formats output JSON.'
    )
    .option(
      '--max-pages <number>',
      'Maximum PDF pages to parse (1-10000). PDFs cost 1 credit per parsed page; extra options may cost more.',
      parseMaxPages
    )
    .option(
      '--only-main-content',
      'Include only the main content (the API default)'
    )
    .option(
      '--full-page',
      'Keep the whole page, including navigation, headers and footers'
    )
    .option(
      '--wait-for <ms>',
      'Wait time before scraping in milliseconds',
      parseInt
    )
    .option('-S, --summary', 'Output summary (shortcut for --format summary)')
    .option('--screenshot', 'Take a screenshot', false)
    .option('--full-page-screenshot', 'Take a full page screenshot', false)
    .option('--include-tags <tags>', 'Comma-separated list of tags to include')
    .option('--exclude-tags <tags>', 'Comma-separated list of tags to exclude')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--timing',
      'Show request timing and other useful information',
      false
    )
    .option(
      '--max-age <milliseconds>',
      'Maximum age of cached content in milliseconds',
      parseInt
    )
    .option(
      '--country <code>',
      'ISO country code for geo-targeted scraping (e.g., US, DE, BR)'
    )
    .option(
      '--languages <codes>',
      'Comma-separated language codes for scraping (e.g., en,es)'
    )
    .option(
      '-Q, --query <prompt>',
      'Ask a question about the page content (query format)'
    )
    .option(
      '--profile <name>',
      'Persistent browser profile name for maintaining state across scrapes'
    )
    .option(
      '--no-save-changes',
      'Load existing profile data without saving changes (default: saves changes)'
    )
    .option('--lockdown', 'Enable lockdown mode for the scrape', false)
    .option(
      '--redact-pii',
      'Redact personally identifiable information from returned content',
      false
    )
    .option('--schema <json>', 'JSON schema for structured extraction')
    .option('--schema-file <path>', 'Path to JSON schema file')
    .addOption(
      new Option(
        '--network-urls <urls>',
        'URL glob pattern(s) for network response capture (comma-separated or repeatable; adds the network format)'
      ).argParser((value: string, previous: string[] = []) => [
        ...previous,
        value,
      ])
    )
    .option(
      '--parse-rules <json>',
      'JSON object of CSS parse rules for deterministic extraction (adds the parse format)'
    )
    .option(
      '--parse-rules-file <path>',
      'Path to JSON file of CSS parse rules (adds the parse format)'
    )
    .option(
      '--links-include-text',
      'Include anchor text alongside link URLs in linksWithText (adds or upgrades the links format)',
      false
    )
    .option('--actions <json>', 'JSON actions array to run during scrape')
    .option('--actions-file <path>', 'Path to JSON actions file')
    .option('--proxy <proxy>', 'Proxy mode for scraping (e.g., auto, basic)')
    .option(
      '--stdin',
      'Read newline-separated URLs from stdin (blank lines and # comments ignored)',
      false
    )
    .option(
      '--jsonl',
      'Output one compact JSON record per line (NDJSON)',
      false
    )
    .option(
      '--select <fields>',
      'Comma-separated dot-path fields to include in JSON/JSONL output (implies --json)'
    )
    .option(
      '--max-chars <n>',
      'Truncate text content fields to at most N characters',
      parseMaxChars
    )
    .option(
      '--keyless',
      'Use the keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY',
      false
    )
    .option('--anonymous', 'Alias for --keyless', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )

    .action(async (positionalArgs, options) => {
      onlyMainContentFlag(options);
      const keyless = Boolean(options.keyless || options.anonymous);
      const target = resolveScrapeTarget(positionalArgs ?? [], options);
      if (target.kind === 'alexandria') {
        if (options.dryRun) {
          const preview = buildDryRunPreview(
            'POST',
            '/v2/scrape',
            {
              apiKey: options.apiKey,
              apiUrl: options.apiUrl,
              keyless,
              keylessCapable: false,
            },
            { alexandria: target.calls },
            options.requestId
              ? { 'x-request-id': options.requestId }
              : undefined
          );
          emitDryRunPreview(preview, options);
          return;
        }
        await handleAlexandria(target.calls, options);
        return;
      }
      const { positionalFormats } = target;
      let urls = target.urls;

      let schema: Record<string, unknown> | undefined;
      let actions: Record<string, unknown>[] | undefined;
      let parseRules: Record<string, unknown> | undefined;
      let networkUrls: string[] | undefined;
      let select: string[] | undefined;

      try {
        if (options.select !== undefined) {
          select = parseSelectFields(options.select);
        }
        schema = parseJsonObject(options.schema, undefined, '--schema');
        actions = parseJsonArray(options.actions, undefined, '--actions');
        if (
          options.parseRules !== undefined &&
          options.parseRulesFile !== undefined
        ) {
          throw new Error(
            'Use either --parse-rules or --parse-rules-file, not both'
          );
        }
        parseRules =
          parseJsonObject(options.parseRules, undefined, '--parse-rules') ??
          parseJsonObject(
            undefined,
            options.parseRulesFile,
            '--parse-rules-file'
          );
        if (parseRules !== undefined) {
          validateParseRules(parseRules);
        }
        if (options.networkUrls !== undefined) {
          networkUrls = parseNetworkUrls(options.networkUrls);
          validateNetworkUrls(networkUrls);
        }
        if (options.schemaFile) {
          schema = parseJsonObject(
            undefined,
            options.schemaFile,
            '--schema-file'
          );
        }
        if (options.actionsFile) {
          actions = parseJsonArray(
            undefined,
            options.actionsFile,
            '--actions-file'
          );
        }
      } catch (error) {
        if (error instanceof Error) {
          console.error('Error:', error.message);
          process.exit(1);
        }
      }

      // Determine format
      let format: string | undefined;
      if (positionalFormats.length > 0) {
        format = positionalFormats.join(',');
      } else if (options.html) {
        format = 'html';
      } else if (options.summary) {
        format = 'summary';
      } else if (options.format) {
        format = options.format;
      } else if (
        networkUrls === undefined &&
        parseRules === undefined &&
        !options.linksIncludeText
      ) {
        format = 'markdown';
      }

      // Validate scrape options before reading stdin so invalid flags fail fast
      const baseScrapeOptions = {
        ...parseScrapeOptions({
          ...options,
          url: urls[0] ?? 'https://example.com',
          format,
          networkUrls,
          parseRules,
        }),
        schema,
        actions,
        proxy: options.proxy,
        jsonl: options.jsonl,
        stdin: options.stdin,
        select,
        maxChars: options.maxChars,
        keyless,
        dryRun: options.dryRun,
      };
      try {
        buildScrapeParams(baseScrapeOptions);
      } catch (error) {
        console.error(
          'Error:',
          error instanceof Error ? error.message : 'Unknown error occurred'
        );
        process.exit(1);
      }

      if (options.stdin) {
        const stdinUrls = await readUrlsFromStream();
        urls = mergeAndNormalizeUrls([urls, stdinUrls]);
        if (urls.length === 0) {
          console.error('Error: No URLs provided on stdin.');
          process.exit(1);
        }
      }

      const scrapeOptionsWithExtensions = {
        ...baseScrapeOptions,
        url: urls[0],
      };

      if (urls.length === 1 && !options.jsonl) {
        await handleScrapeCommand(scrapeOptionsWithExtensions);
      } else {
        await handleMultiScrapeCommand(urls, scrapeOptionsWithExtensions);
      }
    });

  scrapeCmd.addHelpText(
    'after',
    `
Examples:
  firecrawl scrape https://example.com
  firecrawl scrape example.com markdown
  firecrawl scrape benzinga/news/search --options '{"pageSize":10}'
  firecrawl scrape --alexandria benzinga/news/search --options '{"pageSize":10}'

Bare names such as "amazon" show guidance without a lookup or execution.
Tool addresses are validated by Alexandria; unknown tools never fall back to URL scraping.
`
  );
  addAlexandriaScrapeOptions(scrapeCmd);
  return addFormatsAlias(scrapeCmd);
}

// Add scrape command to main program
program.addCommand(createScrapeCommand());

/**
 * Create and configure the download command
 */
function createDownloadCommand(): Command {
  const downloadCmd = new Command('download')
    .description(
      'Download a site into .firecrawl/ as nested directories. Maps the site first to discover pages, then scrapes them.'
    )
    .argument('<url>', 'URL of the site to download')
    .option('--limit <number>', 'Max pages to download', parseInt)
    .option('--search <query>', 'Filter pages by search query')
    .option(
      '--include-paths <paths>',
      'Only download URLs matching these paths (comma-separated, e.g. "/docs,/blog")'
    )
    .option(
      '--exclude-paths <paths>',
      'Skip URLs matching these paths (comma-separated, e.g. "/zh,/ja,/fr,/es")'
    )
    .option('--allow-subdomains', 'Include subdomains', false)
    .option(
      '-f, --format <formats>',
      'Output format(s), comma-separated (default: markdown). Available: markdown, html, rawHtml, links, images, emails, phoneNumbers, summary, json'
    )
    .option('-H, --html', 'Download as HTML (shortcut for --format html)')
    .option(
      '-S, --summary',
      'Download as summary (shortcut for --format summary)'
    )
    .option(
      '--only-main-content',
      'Include only the main content (the API default)'
    )
    .option(
      '--full-page',
      'Keep the whole page, including navigation, headers and footers'
    )
    .option(
      '--wait-for <ms>',
      'Wait time before scraping in milliseconds',
      parseInt
    )
    .option('--screenshot', 'Take a screenshot', false)
    .option('--full-page-screenshot', 'Take a full page screenshot', false)
    .option('--include-tags <tags>', 'Comma-separated list of tags to include')
    .option('--exclude-tags <tags>', 'Comma-separated list of tags to exclude')
    .option(
      '--max-age <milliseconds>',
      'Maximum age of cached content in milliseconds',
      parseInt
    )
    .option(
      '--country <code>',
      'ISO country code for geo-targeted scraping (e.g., US, DE, BR)'
    )
    .option(
      '--languages <codes>',
      'Comma-separated language codes for scraping (e.g., en,es)'
    )
    .option('--lockdown', 'Enable lockdown mode for the scrape', false)
    .option('-y, --yes', 'Skip confirmation prompt', false)
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .action(async (url, options) => {
      let format = 'markdown';
      if (options.html) {
        format = 'html';
      } else if (options.summary) {
        format = 'summary';
      } else if (options.format) {
        format = options.format;
      }

      const scrapeOptions = parseScrapeOptions({
        ...options,
        url: normalizeUrl(url),
        format,
      });

      await handleAllScrapeCommand(normalizeUrl(url), scrapeOptions, {
        limit: options.limit,
        yes: options.yes,
        search: options.search,
        includePaths: options.includePaths
          ?.split(',')
          .map((p: string) => p.trim()),
        excludePaths: options.excludePaths
          ?.split(',')
          .map((p: string) => p.trim()),
        allowSubdomains: options.allowSubdomains,
      });
    });

  downloadCmd.addHelpText(
    'after',
    `
Examples:
  firecrawl experimental download https://docs.example.com --limit 50 --yes
  firecrawl experimental download https://example.com --include-paths /blog,/docs --only-main-content
`
  );

  return addFormatsAlias(downloadCmd);
}

// download command is registered under 'experimental' below

/**
 * Create and configure the crawl command
 */
function createCrawlCommand(): Command {
  const crawlCmd = new Command('crawl')
    .description('Crawl a website using Firecrawl')
    .argument(
      '[url-or-job-id]',
      'URL to crawl, or job ID to read its status and pages'
    )
    .option(
      '-u, --url <url>',
      'URL to crawl (alternative to positional argument)'
    )
    .option(
      '--status',
      'Read the status and pages of an existing crawl job',
      false
    )
    .option(
      '--wait',
      'Wait for the crawl (new or by job ID) to finish before returning results; exits 1 if it fails or is cancelled',
      false
    )
    .option(
      '--poll-interval <seconds>',
      'Polling interval in seconds when waiting (default: 5)',
      parseFloat
    )
    .option(
      '--timeout <seconds>',
      'Timeout in seconds when waiting (default: no timeout)',
      parseFloat
    )
    .option('--progress', 'Show progress dots while waiting', false)
    .option('--limit <number>', 'Maximum number of pages to crawl', parseInt)
    .option('--max-depth <number>', 'Maximum crawl depth', parseInt)
    .option(
      '--exclude-paths <paths>',
      'Comma-separated list of paths to exclude'
    )
    .option(
      '--include-paths <paths>',
      'Comma-separated list of paths to include'
    )
    .option('--sitemap <mode>', 'Sitemap handling: skip, include', 'include')
    .option(
      '--ignore-query-parameters',
      'Ignore query parameters when crawling',
      false
    )
    .option('--crawl-entire-domain', 'Crawl entire domain', false)
    .option('--allow-external-links', 'Allow external links', false)
    .option('--allow-subdomains', 'Allow subdomains', false)
    .option(
      '--delay <ms>',
      'Delay between requests in milliseconds, 1 to 60000 (sent to the API in seconds)',
      parseCrawlDelay
    )
    .option(
      '--max-concurrency <number>',
      'Maximum concurrent requests',
      parseInt
    )
    .option(
      '--scrape-options <json>',
      'JSON scrape options passed to each page crawl'
    )
    .option('--scrape-options-file <path>', 'Path to scrape options JSON file')
    .option('--webhook <url-or-json>', 'Webhook URL or webhook configuration')
    .option('--cancel', 'Cancel active crawl job by job ID', false)
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )
    .action(async (positionalUrlOrJobId, options) => {
      // Use positional argument if provided, otherwise use --url option
      const urlOrJobId = positionalUrlOrJobId || options.url;
      if (!urlOrJobId) {
        console.error(
          'Error: URL or job ID is required. Provide it as argument or use --url option.'
        );
        process.exit(1);
      }

      let scrapeOptions: Record<string, unknown> | undefined;
      let webhook: string | Record<string, unknown> | undefined;

      try {
        scrapeOptions = parseJsonObject(
          options.scrapeOptions,
          undefined,
          '--scrape-options'
        );
        webhook = parseWebhookOption(options.webhook, '--webhook');
      } catch (error) {
        if (error instanceof Error) {
          console.error('Error:', error.message);
          process.exit(1);
        }
      }

      if (options.scrapeOptionsFile) {
        scrapeOptions = parseJsonObject(
          undefined,
          options.scrapeOptionsFile,
          '--scrape-options-file'
        );
      }

      // Auto-detect if it's a job ID (UUID format)
      const isStatusCheck = options.status || isJobId(urlOrJobId);

      const crawlOptions = {
        urlOrJobId,
        status: isStatusCheck,
        wait: options.wait,
        pollInterval: options.pollInterval,
        timeout: options.timeout,
        progress: options.progress,
        output: options.output,
        pretty: options.pretty,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        limit: options.limit,
        maxDepth: options.maxDepth,
        excludePaths: options.excludePaths
          ? options.excludePaths.split(',').map((p: string) => p.trim())
          : undefined,
        includePaths: options.includePaths
          ? options.includePaths.split(',').map((p: string) => p.trim())
          : undefined,
        sitemap: options.sitemap,
        ignoreQueryParameters: options.ignoreQueryParameters,
        crawlEntireDomain: options.crawlEntireDomain,
        allowExternalLinks: options.allowExternalLinks,
        allowSubdomains: options.allowSubdomains,
        delay: options.delay,
        maxConcurrency: options.maxConcurrency,
        scrapeOptions,
        webhook,
        cancel: options.cancel,
        dryRun: options.dryRun,
      };

      await handleCrawlCommand(crawlOptions);
    });

  crawlCmd.addHelpText(
    'after',
    `
Examples:
  firecrawl crawl https://example.com --limit 100 --wait --progress
  firecrawl crawl https://example.com --include-paths /blog,/docs --wait -o crawl.json
  firecrawl crawl <job-id>
  firecrawl crawl <job-id> --cancel
`
  );

  return crawlCmd;
}

/**
 * Create and configure the batch-scrape command
 */
function createBatchScrapeCommand(): Command {
  const batchCmd = new Command('batch-scrape')
    .description(
      'Scrape a list of known URLs as one async job (returns a job ID unless --wait)'
    )
    .argument('[urls-or-job-id...]', 'URLs to scrape, or a job ID to check')
    .option(
      '--urls-file <path>',
      'File with one URL per line, or "-" to read from stdin (blank lines and # comments ignored)'
    )
    .option(
      '--stdin',
      'Read newline-separated URLs from stdin (blank lines and # comments ignored)',
      false
    )
    .option(
      '-f, --format <formats>',
      'Output format(s), comma-separated (default: markdown). Available: markdown, html, rawHtml, links, images, emails, phoneNumbers, screenshot, summary, changeTracking, json, attributes, branding, network, parse'
    )
    .option(
      '--only-main-content',
      'Include only the main content (the API default)'
    )
    .option(
      '--full-page',
      'Keep the whole page, including navigation, headers and footers'
    )
    .option(
      '--wait-for <ms>',
      'Wait time before scraping in milliseconds',
      parseInt
    )
    .option(
      '--max-age <milliseconds>',
      'Maximum age of cached content in milliseconds',
      parseInt
    )
    .option(
      '--schema <json>',
      'JSON schema for structured extraction (adds the json format)'
    )
    .option('--schema-file <path>', 'Path to JSON schema file')
    .option(
      '--prompt <text>',
      'Extraction prompt for the json format (adds the json format)'
    )
    .addOption(
      new Option(
        '--network-urls <urls>',
        'URL glob pattern(s) for network response capture (comma-separated or repeatable; adds the network format)'
      ).argParser((value: string, previous: string[] = []) => [
        ...previous,
        value,
      ])
    )
    .option(
      '--parse-rules <json>',
      'JSON object of CSS parse rules for deterministic extraction (adds the parse format)'
    )
    .option(
      '--parse-rules-file <path>',
      'Path to JSON file of CSS parse rules (adds the parse format)'
    )
    .option(
      '--links-include-text',
      'Include anchor text alongside link URLs in linksWithText (adds or upgrades the links format)',
      false
    )
    .option(
      '--scrape-options <json>',
      'JSON scrape options applied to every URL (explicit flags win)'
    )
    .option('--scrape-options-file <path>', 'Path to scrape options JSON file')
    .option('--status', 'Check status of existing batch scrape job', false)
    .option('--cancel', 'Cancel active batch scrape job by job ID', false)
    .option('--wait', 'Wait for the job to complete and return results', false)
    .option(
      '--poll-interval <seconds>',
      'Polling interval in seconds when waiting (default: 2)',
      parseFloat
    )
    .option(
      '--timeout <seconds>',
      'Timeout in seconds when waiting (default: no timeout)',
      parseFloat
    )
    .option('--progress', 'Show progress while waiting', false)
    .option('--webhook <url-or-json>', 'Webhook URL or webhook configuration')
    .option(
      '--max-concurrency <number>',
      'Maximum concurrent scrapes for this job',
      parseInt
    )
    .option(
      '--ignore-invalid-urls',
      'Skip invalid URLs instead of failing the job',
      false
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )
    .action(async (positional: string[], options, command: Command) => {
      const jobId =
        positional.length === 1 &&
        isJobId(positional[0]) &&
        !options.stdin &&
        !options.urlsFile
          ? positional[0]
          : undefined;

      let urls: string[] = [];
      let schema: Record<string, unknown> | undefined;
      let parseRules: Record<string, unknown> | undefined;
      let networkUrls: string[] | undefined;
      let scrapeOptions: Record<string, unknown> | undefined;
      let webhook: string | Record<string, unknown> | undefined;

      try {
        if (!jobId) {
          urls = await collectBatchScrapeUrlsAsync(positional, {
            urlsFile: options.urlsFile,
            stdin: options.stdin,
          });
        }
        schema =
          parseJsonObject(options.schema, undefined, '--schema') ??
          parseJsonObject(undefined, options.schemaFile, '--schema-file');
        if (
          options.parseRules !== undefined &&
          options.parseRulesFile !== undefined
        ) {
          throw new Error(
            'Use either --parse-rules or --parse-rules-file, not both'
          );
        }
        parseRules =
          parseJsonObject(options.parseRules, undefined, '--parse-rules') ??
          parseJsonObject(
            undefined,
            options.parseRulesFile,
            '--parse-rules-file'
          );
        if (parseRules !== undefined) {
          validateParseRules(parseRules);
        }
        if (options.networkUrls !== undefined) {
          networkUrls = parseNetworkUrls(options.networkUrls);
          validateNetworkUrls(networkUrls);
        }
        scrapeOptions =
          parseJsonObject(
            options.scrapeOptions,
            undefined,
            '--scrape-options'
          ) ??
          parseJsonObject(
            undefined,
            options.scrapeOptionsFile,
            '--scrape-options-file'
          );
        webhook = parseWebhookOption(options.webhook, '--webhook');
      } catch (error) {
        console.error(
          'Error:',
          error instanceof Error ? error.message : String(error)
        );
        process.exit(1);
      }

      await handleBatchScrapeCommand({
        urls,
        jobId,
        status: options.status || command.parent?.opts().status,
        cancel: options.cancel,
        wait: options.wait,
        pollInterval: options.pollInterval,
        timeout: options.timeout,
        progress: options.progress,
        output: options.output,
        pretty: options.pretty,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        format: options.format,
        onlyMainContent: onlyMainContentFlag(options),
        waitFor: options.waitFor,
        maxAge: options.maxAge,
        schema,
        prompt: options.prompt,
        networkUrls,
        parseRules,
        linksIncludeText: options.linksIncludeText,
        scrapeOptions,
        webhook,
        maxConcurrency: options.maxConcurrency,
        ignoreInvalidUrls: options.ignoreInvalidUrls,
        stdin: options.stdin,
        dryRun: options.dryRun,
      });
    });

  batchCmd.addHelpText(
    'after',
    `
Examples:
  firecrawl batch-scrape https://example.com https://example.org
  firecrawl batch-scrape --urls-file urls.txt --format markdown,links --wait -o .firecrawl/batch.json
  firecrawl batch-scrape --urls-file urls.txt --wait --schema '{"type":"object","properties":{"title":{"type":"string"}}}'
  firecrawl batch-scrape <job-id>
`
  );
  return addFormatsAlias(batchCmd);
}

/**
 * Create and configure the map command
 */
function createMapCommand(): Command {
  const mapCmd = new Command('map')
    .description('Map URLs on a website using Firecrawl')
    .argument('[url]', 'URL to map')
    .option(
      '-u, --url <url>',
      'URL to map (alternative to positional argument)'
    )
    .option('--wait', 'Wait for map to complete', false)
    .option('--limit <number>', 'Maximum URLs to discover', parseInt)
    .option('--search <query>', 'Search query to filter URLs')
    .option(
      '--sitemap <mode>',
      'Sitemap handling: only, include, skip',
      'include'
    )
    .option('--include-subdomains', 'Include subdomains', false)
    .option('--ignore-query-parameters', 'Ignore query parameters', false)
    .option('--timeout <seconds>', 'Timeout in seconds', parseFloat)
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option(
      '--jsonl',
      'Output one compact JSON link object per line (NDJSON)',
      false
    )
    .option(
      '--select <fields>',
      'Comma-separated dot-path fields to include in JSON/JSONL output (implies --json)'
    )
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )
    .action(async (positionalUrl, options) => {
      // Use positional URL if provided, otherwise use --url option
      const url = positionalUrl || options.url;
      if (!url) {
        console.error(
          'Error: URL is required. Provide it as argument or use --url option.'
        );
        process.exit(1);
      }

      let select: string[] | undefined;
      if (options.select !== undefined) {
        try {
          select = parseSelectFields(options.select);
        } catch (error) {
          console.error(
            'Error:',
            error instanceof Error ? error.message : String(error)
          );
          process.exit(1);
        }
      }

      const mapOptions = {
        urlOrJobId: url,
        wait: options.wait,
        output: options.output,
        json: options.json,
        jsonl: options.jsonl,
        select,
        pretty: options.pretty,
        dryRun: options.dryRun,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        limit: options.limit,
        search: options.search,
        sitemap: options.sitemap,
        includeSubdomains: options.includeSubdomains,
        ignoreQueryParameters: options.ignoreQueryParameters,
        timeout: options.timeout,
      };

      await handleMapCommand(mapOptions);
    });

  mapCmd.addHelpText(
    'after',
    `
Examples:
  firecrawl map https://example.com --limit 500
  firecrawl map https://example.com --search "pricing"
  firecrawl map https://example.com --jsonl --select url,title
  firecrawl map https://docs.example.com --limit 20 | firecrawl batch-scrape --stdin --wait
`
  );

  return mapCmd;
}

/**
 * Create and configure the parse command
 */
function createParseCommand(): Command {
  const parseCmd = new Command('parse')
    .description(
      'Parse a local file (HTML, PDF, DOCX, DOC, ODT, RTF, XLSX, XLS) into markdown, HTML, links, JSON, and more. Uses /v2/parse.'
    )
    .argument('<file>', 'Path to the local file to parse')
    .option('-H, --html', 'Output raw HTML (shortcut for --format html)')
    .option(
      '-f, --format <formats>',
      'Output format(s). Multiple formats can be specified with commas (e.g., "markdown,links"). Available: markdown, html, rawHtml, links, images, emails, phoneNumbers, summary, json, attributes. Single format outputs raw content; multiple formats output JSON.'
    )
    .option(
      '--only-main-content',
      'Include only the main content (the API default)'
    )
    .option(
      '--full-page',
      'Keep the whole page, including navigation, headers and footers'
    )
    .option('-S, --summary', 'Output summary (shortcut for --format summary)')
    .option('--include-tags <tags>', 'Comma-separated list of tags to include')
    .option('--exclude-tags <tags>', 'Comma-separated list of tags to exclude')
    .option(
      '--timeout <ms>',
      'Timeout in milliseconds for the parse job',
      parseInt
    )
    .option(
      '-Q, --query <prompt>',
      'Ask a question about the parsed content (query format)'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--timing',
      'Show request timing and other useful information',
      false
    )
    .option(
      '--keyless',
      'Use the keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY',
      false
    )
    .option('--anonymous', 'Alias for --keyless', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl parse ./report.pdf
  $ firecrawl parse ./report.pdf -f markdown,links
  $ firecrawl parse ./page.html -H
  $ firecrawl parse ./contract.docx --only-main-content
  $ firecrawl parse ./report.pdf -Q "What is the total revenue?"
  $ firecrawl parse ./report.pdf --json --pretty -o report.json

Supported file types: .html, .htm, .pdf, .docx, .doc, .odt, .rtf, .xlsx, .xls
Max upload size: 50 MB
`
    )
    .action(async (file: string, options) => {
      let format: string | undefined;
      if (options.html) {
        format = 'html';
      } else if (options.summary) {
        format = 'summary';
      } else if (options.format) {
        format = options.format;
      }

      const scrapeOptions = parseScrapeOptions({
        ...options,
        url: 'file://' + file,
        format: format ?? 'markdown',
      });

      await handleParseCommand({
        file,
        formats: scrapeOptions.formats,
        onlyMainContent: scrapeOptions.onlyMainContent,
        includeTags: scrapeOptions.includeTags,
        excludeTags: scrapeOptions.excludeTags,
        timeout: options.timeout,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        pretty: options.pretty,
        json: options.json,
        timing: options.timing,
        query: options.query,
        keyless: Boolean(options.keyless || options.anonymous),
        dryRun: options.dryRun,
      });
    });

  return addFormatsAlias(parseCmd);
}

/**
 * Create and configure the search command
 */
function createSearchCommand(): Command {
  const searchCmd = new Command('search')
    .description(
      'Search the web with query-relevant highlights and discover relevant Alexandria tools'
    )
    .argument('<query>', 'Search query, or alexandria for semantic tool search')
    .argument('[tool-query]', 'Query for search alexandria')
    .addOption(new Option('--objective <goal>').hideHelp())
    .addOption(new Option('--client-model <model>').hideHelp())
    .option(
      '--limit <number>',
      'Maximum number of results (default: 5, max: 100)',
      parseInt
    )
    .option(
      '--sources <sources>',
      'Comma-separated sources: web, images, news, papers, alexandria (default: web; with an API key, alexandria is always added)'
    )
    .option(
      '--categories <categories>',
      'Comma-separated categories to filter: research, pdf, developer, gov (research filters web results to research-affiliated websites -- it is NOT the paper index; for papers use `firecrawl research search-papers`. developer searches an index of public repositories, GitHub issues, merged PRs, READMEs, and docs. gov searches US federal, state, and local government legal and regulatory sources and cannot be combined with other categories)'
    )
    .option(
      '--include-domains <domains>',
      'Comma-separated domains to restrict results to'
    )
    .option(
      '--exclude-domains <domains>',
      'Comma-separated domains to exclude from results'
    )
    .option(
      '--from <date>',
      'Inclusive lower date bound (YYYY-MM-DD; cannot be combined with --tbs)'
    )
    .option(
      '--to <date>',
      'Inclusive upper date bound (YYYY-MM-DD; cannot be combined with --tbs)'
    )
    .addOption(
      new Option(
        '--lane <lane>',
        'Search lane: instant (default) or ultra'
      ).choices(['instant', 'ultra'])
    )
    .option(
      '--tbs <value>',
      'Time-based search: qdr:h (hour), qdr:d (day), qdr:w (week), qdr:m (month), qdr:y (year)'
    )
    .option(
      '--location <location>',
      'Location for geo-targeting (e.g., "Germany", "San Francisco,California,United States")'
    )
    .option(
      '--country <code>',
      'ISO country code for geo-targeting (default: US)'
    )
    .option(
      '--timeout <ms>',
      'Timeout in milliseconds (default: 60000)',
      parseInt
    )
    .option(
      '--ignore-invalid-urls',
      'Exclude URLs invalid for other Firecrawl endpoints',
      false
    )
    .option(
      '--highlights',
      'Return query-relevant page excerpts for web and news results when available (default).'
    )
    .option(
      '--no-highlights',
      'Keep the original search snippets instead of returning highlights'
    )
    .option('--scrape', 'Enable scraping of search results', false)
    .option(
      '--scrape-formats <formats>',
      'Comma-separated scrape formats when --scrape is enabled: markdown, html, rawHtml, links, etc. (default: markdown)'
    )
    .option(
      '--only-main-content',
      'Include only the main content when scraping (the API default)'
    )
    .option(
      '--full-page',
      'Keep the whole page when scraping, including navigation, headers and footers'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--pretty', 'Pretty print JSON output (implies --json)', false)
    .option('--json', 'Output as compact JSON', false)
    .option(
      '--jsonl',
      'Output one compact JSON record per line (NDJSON)',
      false
    )
    .option(
      '--urls',
      'Output one deduplicated result URL per line for Unix piping',
      false
    )
    .option(
      '--select <fields>',
      'Comma-separated dot-path fields to include in JSON/JSONL output (implies --json)'
    )
    .option(
      '--max-chars <n>',
      'Truncate text content fields to at most N characters',
      parseMaxChars
    )
    .option(
      '--keyless',
      'Use the keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY',
      false
    )
    .option('--anonymous', 'Alias for --keyless', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )
    .action(async (query, toolQuery, options) => {
      const alexandriaOnly = toolQuery !== undefined;
      if (alexandriaOnly && query !== 'alexandria') {
        throw new Error(
          'Quote your search query, or use search alexandria "query".'
        );
      }
      if (alexandriaOnly && !toolQuery.trim()) {
        throw new Error('Provide a non-empty Alexandria search query.');
      }
      if (
        alexandriaOnly &&
        options.sources &&
        options.sources.trim().toLowerCase() !== 'alexandria'
      ) {
        throw new Error(
          'search alexandria requires --sources alexandria; omit --sources or use regular search.'
        );
      }
      if (alexandriaOnly) query = toolQuery;
      // Parse sources
      let sources: SearchSource[] | undefined = alexandriaOnly
        ? ['alexandria']
        : undefined;
      if (options.sources) {
        sources = options.sources
          .split(',')
          .map((s: string) => s.trim().toLowerCase()) as SearchSource[];

        // Validate sources
        for (const source of sources) {
          if (!VALID_SEARCH_SOURCES.includes(source)) {
            console.error(
              `Error: Invalid source "${source}". Valid sources: ${VALID_SEARCH_SOURCES.join(', ')}`
            );
            process.exit(1);
          }
        }
      }

      // Parse domain filters
      let includeDomains: string[] | undefined;
      if (options.includeDomains !== undefined) {
        includeDomains = parseCommaList(options.includeDomains);
        if (!includeDomains) {
          console.error(
            'Error: --include-domains requires at least one domain'
          );
          process.exit(1);
        }
      }
      let excludeDomains: string[] | undefined;
      if (options.excludeDomains !== undefined) {
        excludeDomains = parseCommaList(options.excludeDomains);
        if (!excludeDomains) {
          console.error(
            'Error: --exclude-domains requires at least one domain'
          );
          process.exit(1);
        }
      }

      // Parse --select fields
      let select: string[] | undefined;
      if (options.select !== undefined) {
        try {
          select = parseSelectFields(options.select);
        } catch (error) {
          console.error(
            'Error:',
            error instanceof Error ? error.message : String(error)
          );
          process.exit(1);
        }
      }

      // Parse categories
      let categories: SearchCategory[] | undefined;
      if (options.categories) {
        categories = options.categories
          .split(',')
          .map((c: string) => c.trim().toLowerCase()) as SearchCategory[];

        // Validate categories
        const validCategories = ['research', 'pdf', 'developer', 'gov'];
        for (const category of categories) {
          if (!validCategories.includes(category)) {
            console.error(
              (category as string) === 'github'
                ? 'Error: The github category was removed. Use --categories developer or `firecrawl developer`.'
                : `Error: Invalid category "${category}". Valid categories: ${validCategories.join(', ')}`
            );
            process.exit(1);
          }
        }
      }

      // Parse scrape formats
      let scrapeFormats: SearchScrapeFormat[] | undefined;
      if (options.scrapeFormats) {
        const requested: string[] = options.scrapeFormats
          .split(',')
          .map((f: string) => f.trim());
        const unsupported = requested.filter(
          (f) => f === 'network' || f === 'parse'
        );
        if (unsupported.length > 0) {
          console.error(
            `Error: The ${unsupported.join(', ')} format${unsupported.length > 1 ? 's are' : ' is'} not supported by search. Use \`firecrawl scrape\` with --network-urls or --parse-rules instead.`
          );
          process.exit(1);
        }
        scrapeFormats = requested as SearchScrapeFormat[];
      }

      const searchOptions = {
        query,
        toolDetail: options.toolDetail,
        domainTools: options.domainTools,
        limit: options.limit,
        sources,
        categories,
        includeDomains,
        excludeDomains,
        from: options.from,
        to: options.to,
        lane: options.lane,
        tbs: options.tbs,
        location: options.location,
        country: options.country,
        timeout: options.timeout,
        ignoreInvalidUrls: options.ignoreInvalidUrls,
        highlights: options.highlights,
        enrichment: options.enrichment,
        scrape: options.scrape,
        scrapeFormats,
        onlyMainContent: onlyMainContentFlag(options),
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        keyless: Boolean(options.keyless || options.anonymous),
        dryRun: options.dryRun,
        output: options.output,
        json: options.json,
        jsonl: options.jsonl,
        urls: options.urls,
        select,
        maxChars: options.maxChars,
        pretty: options.pretty,
      };

      await handleSearchCommand(searchOptions);
    });

  searchCmd.addOption(
    new Option(
      '--tool-detail <detail>',
      'Tool detail: compact identities/descriptions (default), summary metadata, full contracts'
    ).choices(['compact', 'summary', 'full'])
  );
  searchCmd.option(
    '--domain-tools',
    'Include tools for domains in web results (on by default with Alexandria)'
  );
  searchCmd.option(
    '--no-domain-tools',
    'Disable domain matching; source selection still controls semantic tools'
  );
  searchCmd.option(
    '--enrichment',
    'Enable supplemental structured enrichment (data.additionalResults)'
  );
  searchCmd.option(
    '--no-enrichment',
    'Disable supplemental structured enrichment for this search'
  );
  searchCmd.addHelpText(
    'after',
    '\nSemantic tool search: firecrawl search alexandria "find company contacts"\n'
  );
  return searchCmd;
}

/**
 * Create and configure the developer command
 */
function createDeveloperCommand(): Command {
  const developerCmd = new Command('developer')
    .description(
      'Search an index built for coding agents: public repositories, GitHub issues, merged PRs, repository READMEs, and curated documentation sites. Express repository, source, language, topic, license, and other scoping intent in the query text; semantic retrieval handles the scoping.'
    )
    .argument('<query>', 'Natural-language developer question or search phrase')
    .option(
      '--limit <number>',
      'Number of results to return (default: 10, max: 100)',
      parseInt
    )
    .addOption(new Option('--k <number>').argParser(parseInt).hideHelp())
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .addHelpText(
      'after',
      `
Developer search accepts a query and a result count. Put all scoping intent in
the query text; semantic retrieval handles it.

Examples:
  $ firecrawl developer "axum middleware ordering in tokio-rs/axum issues" --limit 10
  $ firecrawl developer "tokio select cancellation safety" --json
`
    )
    .action(async (query, options) => {
      await handleDeveloperSearchCommand({
        query,
        k: researchLimit(options),
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  return developerCmd;
}

/**
 * Create and configure the gov command
 */
function createGovCommand(): Command {
  const govCmd = new Command('gov')
    .description(
      'Search the Firecrawl Government Index: primary law and regulatory material from US federal, state, and local government sources, including statutes, regulations, codes, court opinions, and other government publications.'
    )
    .argument('<query>', 'Natural-language legal question or search phrase')
    .option(
      '--limit <number>',
      'Number of results to return (default: 10, max: 100)',
      parseInt
    )
    .addOption(new Option('--k <number>').argParser(parseInt).hideHelp())
    .option(
      '--jurisdiction <code>',
      'Keep only pages of one jurisdiction: "us" for federal, or "us-" plus a two-letter state or territory code, such as "us-ca" or "us-dc"',
      parseJurisdiction
    )
    .option(
      '--court <id>',
      'Keep only pages labeled for one court, by CourtListener court id, such as "scotus", "ca9" or "nysd"',
      parseNonEmpty
    )
    .addOption(
      new Option(
        '--court-type <type>',
        'Keep only pages from one type of court'
      ).choices([
        'federal-supreme',
        'federal-appellate',
        'federal-district',
        'federal-bankruptcy',
        'federal-special',
        'military',
        'state-supreme',
        'state-appellate',
        'state-trial',
        'state-special',
        'state-attorney-general',
      ])
    )
    .option(
      '--cites <citation>',
      'Keep only pages that cite one law or case, as a printed citation such as "42 U.S.C. § 1983" or "5 U.S. 137", or a citation id such as "us:usc:42:1983"',
      parseNonEmpty
    )
    .option(
      '--domain <domain>',
      'Keep only pages from one site, such as "irs.gov"',
      parseNonEmpty
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .addHelpText(
      'after',
      `
Filters keep only pages the index has labeled, so a filtered search can leave
out relevant pages, and no results does not mean none exist. Court labels are
most complete for federal courts and case-law collections.

Examples:
  $ firecrawl gov "food labeling requirements for allergens" --limit 10
  $ firecrawl gov "California data breach notification statute" --json
  $ firecrawl gov "qualified immunity excessive force" --court ca9
`
    )
    .action(async (query, options) => {
      await handleGovSearchCommand({
        query,
        k: researchLimit(options),
        jurisdiction: options.jurisdiction,
        court: options.court,
        courtType: options.courtType,
        cites: options.cites,
        domain: options.domain,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  return govCmd;
}

/**
 * Create and configure the research command group
 */
function createResearchCommand(): Command {
  const researchCmd = new Command('research')
    .description(
      "Search Firecrawl's research paper index: ~43M abstracts, around 90% biomedical (PubMed, bioRxiv, medRxiv) plus arXiv. Use this for biomedical, clinical, and scientific literature instead of scraping PubMed, bioRxiv, or Google Scholar by hand."
    )
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl research search-papers "CRISPR base editing off-target effects" --limit 20
  $ firecrawl research search-papers "diffusion image synthesis" --limit 20
  $ firecrawl research inspect-paper pmid:40953549
  $ firecrawl research related-papers pmcid:PMC12530322 --intent "in vivo delivery"
  $ firecrawl research read-paper doi:10.1016/j.neunet.2025.108095 --question "What was the sample size?"
  $ firecrawl research read-paper arxiv:1706.03762 --question "What is the attention mechanism?"
  $ firecrawl research lookup-protein RPUSD3
  $ firecrawl research lookup-protein Prkcb --organism "Mus musculus"
`
    );

  researchCmd
    .command('search-papers')
    .description(
      'Primary entry point for finding research papers by topic. Semantic (HyDE) search over ~43M paper abstracts, around 90% biomedical (PubMed, bioRxiv, medRxiv) plus arXiv; returns ranked papers with a source id (pmid:, pmcid:, doi:, or arxiv:), title, and abstract. Use this instead of web-searching or scraping PubMed, bioRxiv, medRxiv, or Google Scholar. The query should be a natural-language description of what you want. Run several distinct framings of the question rather than one query. Returns up to k results (default 40).'
    )
    .argument('<query>', 'Natural-language description of the papers to find')
    .option(
      '--limit <number>',
      'Number of results to return (default: 40)',
      parseInt
    )
    .addOption(new Option('--k <number>').argParser(parseInt).hideHelp())
    .option(
      '--authors <authors>',
      'Comma-separated author substring filter(s); all must match case-insensitively'
    )
    .option(
      '--categories <categories>',
      'Comma-separated category filter(s); all must match. Values are arXiv-style taxonomy labels, e.g. cs.LG,cs.IR. PubMed/bioRxiv/medRxiv records do not use that taxonomy, so omit this flag when searching biomedical literature.'
    )
    .option(
      '--from <date>',
      'Inclusive lower bound on created/updated date (YYYY-MM-DD)'
    )
    .option(
      '--to <date>',
      'Inclusive upper bound on created/updated date (YYYY-MM-DD)'
    )
    .addOption(
      new Option(
        '--sort <order>',
        'relevance (default) or date_desc, which returns the newest of the most relevant matches'
      ).choices(['relevance', 'date_desc'])
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .action(async (query, options) => {
      await handleSearchPapersCommand({
        query,
        k: researchLimit(options),
        authors: parseCommaList(options.authors),
        categories: parseCommaList(options.categories),
        from: options.from,
        to: options.to,
        sort: options.sort,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  researchCmd
    .command('inspect-paper')
    .description(
      'Fetch canonical metadata for one paper by primaryId or canonical paperId. Use this after search/related results when you need the full title, abstract, authors, categories, source ids, and dates rendered as markdown.'
    )
    .argument(
      '<paperId>',
      'Canonical paperId or primaryId such as arxiv:1706.03762, pmcid:PMC12530322, pmid:40953549, or doi:10.1016/j.neunet.2025.108095'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .action(async (paperId, options) => {
      await handleInspectPaperCommand({
        paperId,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  researchCmd
    .command('related-papers')
    .description(
      'Expand from anchor papers you have already found, via the citation graph, ranked and filtered to a natural-language intent. Pass the ids of your strongest hits as seed ids, in any supported form (pmid:, pmcid:, doi:, arxiv:, or a canonical paperId). Modes: similar, citers, references. This reaches relevant papers that plain search misses. A similar call already runs a deep multi-round expansion internally.'
    )
    .argument(
      '<seedIds...>',
      'Space-separated seed paper ids such as pmid:40953549, pmcid:PMC12530322, doi:10.1016/j.neunet.2025.108095, or arxiv:1706.03762; canonical paperIds (e.g. 2014215642691656232) also work'
    )
    .requiredOption(
      '--intent <text>',
      'Natural-language ranking/filtering intent'
    )
    .option(
      '--mode <mode>',
      'Similarity mode: similar, citers, references (default: similar)'
    )
    .option(
      '--limit <number>',
      'Number of results to return (default: 40)',
      parseInt
    )
    .addOption(new Option('--k <number>').argParser(parseInt).hideHelp())
    .option(
      '--rerank',
      'Apply an additional rerank over the fused candidates',
      false
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .action(async (seedIds: string[], options) => {
      const mode = options.mode as RelatedPapersOptions['mode'] | undefined;
      if (
        mode !== undefined &&
        !['similar', 'citers', 'references'].includes(mode)
      ) {
        console.error(
          'Error: Invalid mode. Valid modes are: similar, citers, references'
        );
        process.exit(1);
      }
      await handleRelatedPapersCommand({
        seedIds,
        intent: options.intent,
        mode,
        k: researchLimit(options),
        rerank: options.rerank,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  researchCmd
    .command('read-paper')
    .description(
      'Read the most relevant in-body full-text passages of one specific paper for a question. Use this to verify whether a candidate actually satisfies a constraint before you include or reject it. Returns the best-matching passages, or a notice if the paper full text is unavailable.'
    )
    .argument(
      '<paperId>',
      'Canonical paperId or primaryId such as arxiv:1706.03762, pmcid:PMC12530322, pmid:40953549, or doi:10.1016/j.neunet.2025.108095'
    )
    .requiredOption(
      '--question <text>',
      'Question to answer from the paper body'
    )
    .option(
      '--limit <number>',
      'Number of passages to return (default: 4)',
      parseInt
    )
    .addOption(new Option('--k <number>').argParser(parseInt).hideHelp())
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .action(async (paperId, options) => {
      await handleReadPaperCommand({
        paperId,
        question: options.question,
        k: researchLimit(options),
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  researchCmd
    .command('lookup-protein')
    .description(
      'Look up one protein in UniProtKB/Swiss-Prot, the reviewed section of UniProt, and print what its curators state: subcellular location, function, and GO cellular-component terms. Each statement carries an evidence label and, where UniProt cites one, a pmid: paper ID that inspect-paper and read-paper accept. Only labels starting with "Experimental" are measurements. Not for free-text questions or lists of proteins; use search-papers for those. If a symbol names several proteins, the result lists candidates; run again with one accession.'
    )
    .argument(
      '<protein>',
      'One protein: a UniProt accession (P05771, or an isoform such as P05771-2), an entry name (KPCB_HUMAN), a gene symbol (PRKCB), or the exact protein name'
    )
    .option(
      '--organism <organism>',
      'Organism that scopes a gene symbol or protein name: an NCBI taxon ID (10090), a scientific name (Mus musculus), or a UniProt common name (Mouse). Default: human (9606). Accessions and entry names ignore it.'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .action(async (protein, options) => {
      await handleLookupProteinCommand({
        protein,
        organism: options.organism,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  researchCmd.addCommand(
    new Command('search-github')
      .helpOption(false)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        console.error(
          'Error: `firecrawl research search-github` was removed after 2026-11-03. Use `firecrawl developer "<query>"` instead.'
        );
        process.exit(1);
      }),
    { hidden: true }
  );

  return researchCmd;
}

/**
 * Create the search-feedback command. Used by agents (CLI, MCP, skills) to
 * report search-result quality after a `firecrawl search` call. The first
 * feedback per search id refunds 1 credit (search costs 2). Re-submitting
 * for the same search id is a no-op refund-wise.
 */
function createSearchFeedbackCommand(): Command {
  const cmd = new Command('search-feedback')
    .description(
      'Send feedback on a previous search result. Refunds 1 credit on first submission.'
    )
    .argument('<searchId>', 'The id returned by `firecrawl search ... --json`')
    .requiredOption('--rating <rating>', 'Overall rating: good | bad | partial')
    .option(
      '--valuable-results <positionsOrJson>',
      'Every result that was useful, as "source:position" (e.g. ' +
        '"web:1,news:2") OR a JSON array of {source, position, reason}. ' +
        'Results are grouped and each group is numbered from 1, so the ' +
        'source is required. Unlisted results are treated as not useful.'
    )
    .option(
      '--valuable-sources <urlsOrJson>',
      'Comma-separated URLs OR JSON array of {url, reason} entries. ' +
        'For useful URLs NOT among the returned results; use ' +
        '--valuable-results for results the search returned.'
    )
    .option(
      '--missing-content <topicsOrJson...>',
      'Specific pieces of content missing from results. ' +
        'Accepts: JSON array of {topic, description} objects, ' +
        'comma-separated topics ("pricing tiers, api rate limits"), ' +
        'or "topic: description" form. Repeat the flag for multiple entries.'
    )
    .option(
      '--query-suggestions <text>',
      'How the query or result set could be improved'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--silent',
      'Suppress output; useful when called in the background by another agent',
      false
    )
    .action(async (searchId: string, options: any) => {
      const rating = String(options.rating || '').toLowerCase();
      if (!['good', 'bad', 'partial'].includes(rating)) {
        console.error('Error: --rating must be one of: good, bad, partial');
        process.exit(1);
      }

      let valuableSources;
      try {
        valuableSources = parseValuableSourcesArg(options.valuableSources);
      } catch (error: any) {
        console.error('Error:', error?.message || 'Invalid --valuable-sources');
        process.exit(1);
      }

      let valuableResults;
      try {
        valuableResults = parseValuableResultsArg(options.valuableResults);
      } catch (error: any) {
        console.error('Error:', error?.message || 'Invalid --valuable-results');
        process.exit(1);
      }

      let missingContent;
      try {
        missingContent = parseMissingContentArg(options.missingContent);
      } catch (error: any) {
        console.error('Error:', error?.message || 'Invalid --missing-content');
        process.exit(1);
      }

      await handleSearchFeedbackCommand({
        searchId,
        rating: rating as SearchFeedbackRating,
        valuableSources,
        valuableResults,
        missingContent,
        querySuggestions: options.querySuggestions,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
        silent: options.silent,
      });
    });

  return cmd;
}

/**
 * Create the generic feedback command for v2 endpoint jobs.
 */
function createFeedbackCommand(): Command {
  const cmd = new Command('feedback')
    .description('Send feedback on a Firecrawl endpoint job.')
    .argument('<endpoint>', 'Endpoint: search | scrape | parse | map')
    .argument('<jobId>', 'The job id returned by the endpoint')
    .requiredOption('--rating <rating>', 'Overall rating: good | bad | partial')
    .option(
      '--issues <codesOrJson>',
      'Comma-separated issue codes OR JSON array of issue codes'
    )
    .option(
      '--tags <codesOrJson>',
      'Comma-separated tags OR JSON array of tags'
    )
    .option('--note <text>', 'Short note describing the feedback')
    .option(
      '--valuable-sources <urlsOrJson>',
      'Comma-separated URLs OR JSON array of {url, reason} entries'
    )
    .option(
      '--valuable-results <positionsOrJson>',
      'Search only: every useful result as "source:position" (e.g. ' +
        '"web:1,news:2") OR a JSON array of {source, position, reason}'
    )
    .option(
      '--missing-content <topicsOrJson...>',
      'Specific pieces of content missing from results. ' +
        'Accepts: JSON array of {topic, description} objects, ' +
        'comma-separated topics, or "topic: description" form.'
    )
    .option(
      '--query-suggestions <text>',
      'How the query or result set could be improved'
    )
    .option('--url <url>', 'Relevant URL for scrape/parse feedback')
    .option(
      '--page-numbers <numbersOrJson>',
      'Comma-separated positive page numbers OR JSON array of numbers'
    )
    .option('--metadata <json>', 'Additional small JSON object metadata')
    .option('--metadata-file <path>', 'Path to metadata JSON object')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as compact JSON', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--silent',
      'Suppress output; useful when called in the background by another agent',
      false
    )
    .action(async (endpointArg: string, jobId: string, options: any) => {
      let endpoint;
      try {
        endpoint = parseEndpointFeedbackEndpoint(endpointArg);
      } catch (error: any) {
        console.error('Error:', error?.message || 'Invalid endpoint');
        process.exit(1);
      }

      let parsed;
      try {
        parsed = parseEndpointFeedbackCliOptions(options);
      } catch (error: any) {
        console.error('Error:', error?.message || 'Invalid feedback options');
        process.exit(1);
      }

      await handleEndpointFeedbackCommand({
        endpoint,
        jobId,
        rating: parsed.rating,
        issues: parsed.issues,
        tags: parsed.tags,
        note: options.note,
        valuableSources: parsed.valuableSources,
        valuableResults: parsed.valuableResults,
        missingContent: parsed.missingContent,
        querySuggestions: options.querySuggestions,
        url: options.url,
        pageNumbers: parsed.pageNumbers,
        metadata: parsed.metadata,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
        silent: options.silent,
      });
    });

  return cmd;
}

/**
 * Create and configure the agent command
 */
function createAgentCommand(): Command {
  const agentCmd = new Command('agent')
    .description('Run an AI agent to extract data from the web')
    .argument(
      '<prompt-or-job-id>',
      'Natural language prompt describing data to extract, or job ID to check status'
    )
    .option('--urls <urls>', 'Comma-separated URLs to focus extraction on')
    .option(
      '--model <model>',
      'Model to use: spark-2 (default). spark-1-mini and spark-1-pro are deprecated and run spark-2'
    )
    .option(
      '--schema <json>',
      'JSON schema for structured output (inline JSON string)'
    )
    .option(
      '--schema-file <path>',
      'Path to JSON schema file for structured output'
    )
    .option(
      '--max-credits <number>',
      'Maximum credits to spend (job fails if exceeded)',
      parseInt
    )
    .option('--webhook <url-or-json>', 'Webhook URL or webhook configuration')
    .option('--status', 'Check status of existing agent job', false)
    .option('--cancel', 'Cancel active agent job by job ID', false)
    .option(
      '--wait',
      'Wait for agent to complete before returning results',
      false
    )
    .option(
      '--poll-interval <seconds>',
      'Polling interval in seconds when waiting (default: 5)',
      parseFloat
    )
    .option(
      '--timeout <seconds>',
      'Timeout in seconds when waiting (default: no timeout)',
      parseFloat
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option('--pretty', 'Pretty print JSON output', false)
    .option(
      '--dry-run',
      'Validate options and preview the API request without sending it',
      false
    )
    // Alexandria beta: agent threads (spark-2).
    .addOption(
      new Option(
        '--thread <threadId>',
        'Continue an existing thread with this prompt as the next turn'
      )
    )
    .addOption(
      new Option(
        '--mode <mode>',
        'extract returns structured data; chat returns a text message'
      ).choices(['extract', 'chat'])
    )
    .addOption(
      new Option('--effort <level>', 'Reasoning effort for the run').choices([
        'low',
        'medium',
        'high',
      ])
    )
    // Alexandria providers: each flag maps onto one field of `exchange`.
    .option(
      '--alexandria',
      'Let the agent call Alexandria providers (implied by the flags below)'
    )
    .option('--no-alexandria', 'Keep the agent off Alexandria providers')
    .option(
      '--toolkits <slugs>',
      'Comma-separated provider slugs the agent may use (up to 5; default: the whole catalog)'
    )
    .option(
      '--max-calls <n>',
      'Most provider calls the agent may make this turn (1-30)'
    )
    .option(
      '--require-approval',
      'Stop for approval before any paid provider call (needs --mode chat)'
    )
    .option(
      '--approve <approvalId>',
      "Approve the previous turn's pending approval (needs --thread)"
    )
    .option(
      '--call-ids <ids>',
      'With --approve: comma-separated call IDs to approve (default: all)'
    )
    .option(
      '--always',
      'With --approve: stop asking for the rest of the thread'
    )
    .option(
      '--decline <approvalId>',
      "Decline the previous turn's pending approval (needs --thread)"
    )
    .addOption(
      new Option(
        '--on-terms-required <action>',
        'When a provider needs data terms the team has not accepted: skip it (default) or ask'
      ).choices(['skip', 'ask'])
    )
    .action(async (promptOrJobId, options) => {
      // Auto-detect if it's a job ID (UUID format)
      const isStatusCheck = options.status || isJobId(promptOrJobId);
      const isCancel = options.cancel;

      if ((isStatusCheck || isCancel) && !isJobId(promptOrJobId)) {
        console.error(
          'Error: --status and --cancel require a job ID, not a prompt.'
        );
        process.exit(1);
      }

      if (options.thread && !isJobId(options.thread)) {
        console.error('Error: --thread requires a thread ID (UUID).');
        process.exit(1);
      }
      if (options.thread && (isStatusCheck || isCancel)) {
        console.error(
          'Error: --thread continues a thread with a new prompt; it cannot be combined with --status or --cancel.'
        );
        process.exit(1);
      }
      if (options.approve && options.decline) {
        console.error(
          'Error: use --approve or --decline, not both: each answers the pending approval one way.'
        );
        process.exit(1);
      }
      if (
        (options.callIds !== undefined || options.always) &&
        !options.approve
      ) {
        console.error(
          'Error: --call-ids and --always only apply with --approve.'
        );
        process.exit(1);
      }
      if ((options.approve || options.decline) && !options.thread) {
        console.error(
          "Error: --approve and --decline answer a thread's pending approval; pass that thread with --thread."
        );
        process.exit(1);
      }
      if (options.requireApproval && options.mode !== 'chat') {
        console.error(
          'Error: --require-approval needs --mode chat on the same request, including follow-ups.'
        );
        process.exit(1);
      }

      // Parse URLs
      let urls: string[] | undefined;
      if (options.urls) {
        urls = options.urls
          .split(',')
          .map((u: string) => u.trim())
          .filter((u: string) => u.length > 0);
      }

      // Parse inline schema
      let schema: Record<string, unknown> | undefined;
      if (options.schema) {
        try {
          schema = JSON.parse(options.schema) as Record<string, unknown>;
        } catch {
          console.error('Error: Invalid JSON in --schema option');
          process.exit(1);
        }
      }
      if (options.schemaFile) {
        schema = parseJsonObject(
          undefined,
          options.schemaFile,
          '--schema-file'
        );
      }

      let webhook: string | AgentWebhookConfig | undefined;
      try {
        webhook = parseAgentWebhookOption(options.webhook, '--webhook');
      } catch (error) {
        if (error instanceof Error) {
          console.error('Error:', error.message);
          process.exit(1);
        }
      }

      // Validate model
      const validModels = ['spark-1-pro', 'spark-1-mini', 'spark-2'];
      if (options.model && !validModels.includes(options.model)) {
        console.error(
          `Error: Invalid model "${options.model}". Valid models: ${validModels.join(', ')}`
        );
        process.exit(1);
      }

      const toolkits = parseCommaList(options.toolkits);
      if (toolkits && toolkits.length > 5) {
        console.error('Error: --toolkits takes at most 5 provider slugs.');
        process.exit(1);
      }
      const maxCalls =
        options.maxCalls === undefined ? undefined : Number(options.maxCalls);
      if (
        maxCalls !== undefined &&
        !(Number.isInteger(maxCalls) && maxCalls >= 1 && maxCalls <= 30)
      ) {
        console.error(
          'Error: --max-calls must be a whole number from 1 to 30.'
        );
        process.exit(1);
      }

      const exchange: AgentExchangeOptions = {
        enabled: options.alexandria,
        toolkits,
        maxCalls,
        requireApproval: options.requireApproval,
        approve: options.approve && {
          approvalId: options.approve,
          callIds: parseCommaList(options.callIds),
          always: options.always,
        },
        decline: options.decline && { approvalId: options.decline },
        onTermsRequired: options.onTermsRequired,
      };

      const agentOptions = {
        prompt: promptOrJobId,
        urls,
        schema,
        model: options.model,
        effort: options.effort,
        threadId: options.thread,
        mode: options.mode,
        maxCredits: options.maxCredits,
        status: isStatusCheck,
        cancel: isCancel,
        wait: options.wait,
        pollInterval: options.pollInterval,
        timeout: options.timeout,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
        dryRun: options.dryRun,
        webhook,
        exchange: Object.values(exchange).some((value) => value !== undefined)
          ? exchange
          : undefined,
      };

      await handleAgentCommand(agentOptions);
    });

  // Alexandria beta: `firecrawl agent thread <threadId>` lists a thread's runs.
  agentCmd.addCommand(
    new Command('thread')
      .description('Show a thread and its runs, oldest turn first')
      .argument('<threadId>', 'Thread ID returned when an agent run starts')
      .option('--include-data', "Inline each succeeded run's data", false)
      .option(
        '-k, --api-key <key>',
        'Firecrawl API key (overrides global --api-key)'
      )
      .option('--api-url <url>', 'API URL (overrides global --api-url)')
      .option('-o, --output <path>', 'Output file path (default: stdout)')
      .option('--json', 'Output as JSON format', false)
      .option('--pretty', 'Pretty print JSON output', false)
      .action(async (threadId: string, _opts, command: Command) => {
        if (!isJobId(threadId)) {
          console.error('Error: thread requires a thread ID (UUID).');
          process.exit(1);
        }
        // `agent` shares option names with this subcommand and consumes them
        // first, so merge the parent's parsed values back in.
        const options = command.optsWithGlobals();
        // Subcommands are not matched by AUTH_REQUIRED_COMMANDS; gate here.
        const { isCustomApiUrl } = await import('./utils/config');
        if (!isCustomApiUrl(options.apiUrl)) {
          await ensureAuthenticated();
        }
        await handleAgentThreadCommand({
          threadId,
          includeData: options.includeData,
          apiKey: options.apiKey,
          apiUrl: options.apiUrl,
          output: options.output,
          json: options.json,
          pretty: options.pretty,
        });
      })
  );

  agentCmd.addHelpText(
    'after',
    `
Examples:
  firecrawl agent "Find the pricing plans for Firecrawl" --wait
  firecrawl agent "List the main features" --urls https://example.com/features --wait
  firecrawl agent "Extract product data" --schema-file ./schema.json --max-credits 100 --wait --json
  firecrawl agent <job-id>
`
  );

  return agentCmd;
}

/**
 * Create and configure the browser command (deprecated — prefer scrape + interact)
 */
function createBrowserCommand(): Command {
  const browserCmd = new Command('browser')
    .description(
      '[Deprecated: prefer scrape + interact] Launch cloud browser sessions and execute code remotely via Playwright'
    )
    .argument('[code]', 'Shorthand: auto-launch session + execute command')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option(
      '--profile <name>',
      'Name for a profile (survives close, reconnect by name later)'
    )
    .option(
      '--no-save-changes',
      'Load existing profile data without saving changes (default: saves changes)'
    )
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .action(async (code, options) => {
      if (code) {
        await handleBrowserQuickExecute({
          code,
          profile: options.profile,
          saveChanges: options.saveChanges,
          apiKey: options.apiKey,
          apiUrl: options.apiUrl,
          output: options.output,
          json: options.json,
        });
      }
    })
    .addHelpText(
      'after',
      `
Shorthand (auto-launches session if needed):
  $ firecrawl browser "open https://example.com"
  $ firecrawl browser "snapshot"
  $ firecrawl browser "click @e5"
  $ firecrawl browser "scrape"

Explicit subcommands:
  $ firecrawl browser launch-session
  $ firecrawl browser execute "open https://example.com"
  $ firecrawl browser list active
  $ firecrawl browser close
  $ firecrawl browser profiles
  $ firecrawl browser profiles delete <name>

  By default, commands are sent to agent-browser (pre-installed in every sandbox).
  Use --python or --node to run Playwright code instead.
  $ firecrawl browser execute --python 'print(await page.title())'
  $ firecrawl browser execute --node 'await page.title()'

  See all agent-browser commands:
  $ firecrawl browser execute "--help"
`
    );

  browserCmd
    .command('launch-session')
    .description(
      'Launch a new cloud browser session (without executing a command)'
    )
    .option(
      '--ttl <seconds>',
      'Total session TTL in seconds (default: 300)',
      parseInt
    )
    .option('--ttl-inactivity <seconds>', 'Inactivity TTL in seconds', parseInt)
    .option(
      '--profile <name>',
      'Name for a profile (survives close, reconnect by name later)'
    )
    .option(
      '--no-save-changes',
      'Load existing profile data without saving changes (default: saves changes)'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .addHelpText(
      'after',
      `
Output:
  Prints the Session ID and CDP URL. The session is auto-saved so
  subsequent execute/close commands target it automatically.

  Tip: Use the shorthand to launch + execute in one step:
    $ firecrawl browser "open https://example.com"

Examples:
  $ firecrawl browser launch-session
  $ firecrawl browser launch-session --ttl 600
  $ firecrawl browser launch-session --ttl 300 --ttl-inactivity 60
  $ firecrawl browser launch-session --profile my-session
  $ firecrawl browser launch-session --profile my-session --no-save-changes
  $ firecrawl browser launch-session -o session.json --json
`
    )
    .action(async (options) => {
      await handleBrowserLaunch({
        ttl: options.ttl,
        ttlInactivity: options.ttlInactivity,
        profile: options.profile,
        saveChanges: options.saveChanges,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
      });
    });

  browserCmd
    .command('execute')
    .description(
      'Execute agent-browser commands (default), or Playwright Python/JS in a session'
    )
    .argument(
      '<code>',
      'agent-browser command (default) or Playwright code (with --python/--node)'
    )
    .option('--python', 'Execute as Playwright Python code', false)
    .option('--node', 'Execute as Playwright JavaScript code', false)
    .option(
      '--bash',
      'Execute bash in the sandbox (agent-browser pre-installed, CDP_URL auto-injected)',
      false
    )
    .option(
      '--session <id>',
      'Session ID (default: active session from last launch)'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .addHelpText(
      'after',
      `
How it works:
  By default, commands are sent to agent-browser (pre-installed in every sandbox).
  You don't need to type "agent-browser" — it's added automatically.

agent-browser examples (default):
  $ firecrawl browser execute "open https://example.com"
  $ firecrawl browser execute "snapshot"
  $ firecrawl browser execute "click @e5"
  $ firecrawl browser execute "scrape"

  You can still pass the full command if you prefer:
  $ firecrawl browser execute "agent-browser snapshot"

  Use --bash for arbitrary bash commands (not just agent-browser):
  $ firecrawl browser execute --bash 'ls /tmp'

Python examples (use --python):
  $ firecrawl browser execute --python 'print(await page.title())'
  $ firecrawl browser execute --python '
    await page.goto("https://news.ycombinator.com")
    title = await page.title()
    items = await page.query_selector_all(".titleline > a")
    for item in items[:5]:
        print(await item.inner_text())
  '

JavaScript examples (use --node):
  $ firecrawl browser execute --node 'await page.goto("https://example.com"); await page.title()'

Target a specific session:
  $ firecrawl browser execute --session <id> "snapshot"

Note: --python, --node, and --bash are mutually exclusive.
`
    )
    .action(async (code, options) => {
      const flagCount = [options.python, options.node, options.bash].filter(
        Boolean
      ).length;
      if (flagCount > 1) {
        console.error(
          'Error: Only one of --python, --node, or --bash can be specified'
        );
        process.exit(1);
      }
      const language = options.python
        ? 'python'
        : options.node
          ? 'node'
          : 'bash';

      // In default/bash mode, auto-prefix "agent-browser" if not already present
      let finalCode = code;
      if (
        language === 'bash' &&
        !options.bash &&
        !finalCode.startsWith('agent-browser')
      ) {
        finalCode = `agent-browser ${finalCode}`;
      }

      await handleBrowserExecute({
        code: finalCode,
        language,
        session: options.session,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
      });
    });

  browserCmd
    .command('list [status]')
    .description(
      'List browser sessions (optionally filter by: active, destroyed)'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl browser list
  $ firecrawl browser list active
  $ firecrawl browser list destroyed
  $ firecrawl browser list --json
`
    )
    .action(async (status, options) => {
      if (status && !['active', 'destroyed'].includes(status)) {
        console.error(
          `Error: Invalid status "${status}". Use "active" or "destroyed".`
        );
        process.exit(1);
      }
      await handleBrowserList({
        status,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
      });
    });

  browserCmd
    .command('close')
    .description('Close a browser session')
    .option(
      '--session <id>',
      'Session ID (default: active session from last launch)'
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl browser close
  $ firecrawl browser close --session <id>
`
    )
    .action(async (options) => {
      await handleBrowserClose({
        session: options.session,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
      });
    });

  browserCmd.addCommand(createProfilesCommand('browser'));

  return browserCmd;
}

async function ensureProfilesAuthenticated(options: {
  apiKey?: string;
  apiUrl?: string;
}): Promise<void> {
  if (options.apiKey) {
    updateConfig({ apiKey: options.apiKey });
  }
  const normalizedApiUrl =
    options.apiUrl?.trim().replace(/\/+$/, '') || undefined;
  if (normalizedApiUrl) {
    updateConfig({ apiUrl: normalizedApiUrl });
  }
  const { isCustomApiUrl } = await import('./utils/config');
  if (!isCustomApiUrl(normalizedApiUrl)) {
    await ensureAuthenticated();
  }
}

function createProfilesCommand(parentName: 'interact' | 'browser'): Command {
  const profilesCmd = new Command('profiles')
    .description('Manage saved browser profiles')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option('--jsonl', 'Output one JSON object per profile per line', false)
    .option(
      '--pretty',
      'Pretty print JSON output (only applies with --json)',
      false
    )
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl ${parentName} profiles
  $ firecrawl ${parentName} profiles list --json --pretty
  $ firecrawl ${parentName} profiles delete my-profile
`
    )
    .action(async (_opts, command: Command) => {
      const options = command.optsWithGlobals();
      await ensureProfilesAuthenticated(options);
      await handleInteractProfilesList({
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        jsonl: options.jsonl,
        pretty: options.pretty,
      });
    });

  profilesCmd
    .command('list')
    .description('List saved browser profiles')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option('--jsonl', 'Output one JSON object per profile per line', false)
    .option(
      '--pretty',
      'Pretty print JSON output (only applies with --json)',
      false
    )
    .action(async (_opts, command: Command) => {
      const options = command.optsWithGlobals();
      await ensureProfilesAuthenticated(options);
      await handleInteractProfilesList({
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        jsonl: options.jsonl,
        pretty: options.pretty,
      });
    });

  profilesCmd
    .command('delete')
    .description('Delete a saved browser profile')
    .argument('<name>', 'Name of the profile to delete')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .option(
      '--pretty',
      'Pretty print JSON output (only applies with --json)',
      false
    )
    .action(async (name: string, _opts, command: Command) => {
      const options = command.optsWithGlobals();
      await ensureProfilesAuthenticated(options);
      await handleInteractProfilesDelete(name, {
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        output: options.output,
        json: options.json,
        pretty: options.pretty,
      });
    });

  return profilesCmd;
}

/**
 * Create and configure the interact command
 */
function createInteractCommand(): Command {
  const interactCmd = new Command('interact')
    .description(
      'Interact with a scraped page in a live browser session. Run AI prompts or execute code against any previous scrape.'
    )
    .argument('[args...]', 'Prompt text, or scrape-id followed by prompt text')
    .option('-c, --code <code>', 'Code to execute in the browser sandbox')
    .option(
      '-p, --prompt <text>',
      'AI prompt (alternative to positional argument)'
    )
    .option('-s, --scrape-id <id>', 'Scrape job ID (default: last scrape)')
    .option('--node', 'Execute code as Node.js/Playwright (default)', false)
    .option('--python', 'Execute code as Python/Playwright', false)
    .option('--bash', 'Execute code as Bash', false)
    .option(
      '--timeout <seconds>',
      'Timeout in seconds (1-300, default: 30)',
      parseInt
    )
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option(
      '--keyless',
      'Use the keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY',
      false
    )
    .option('--anonymous', 'Alias for --keyless', false)
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .addHelpText(
      'after',
      `
  The scrape ID is saved automatically after every scrape, so you
  don't need to pass it explicitly. Just scrape and interact:

    $ firecrawl scrape https://example.com
    $ firecrawl interact "Click the pricing tab"
    $ firecrawl interact "What is the price of the Pro plan?"
    $ firecrawl interact stop

  You can also pass a scrape ID explicitly:

    $ firecrawl interact <scrape-id> "Click the pricing tab"
    $ firecrawl interact -s <scrape-id> "Click the pricing tab"

  Code execution:

    $ firecrawl interact -c "await page.title()"
    $ firecrawl interact -c "print(await page.title())" --python
    $ firecrawl interact -c "snapshot" --bash

  Saved browser profiles:

    $ firecrawl interact profiles
    $ firecrawl interact profiles delete my-profile
`
    )
    .action(async (positionalArgs: string[], options) => {
      // Disambiguate positional args: if the first arg looks like a UUID,
      // treat it as scrape-id; otherwise treat everything as prompt text.
      let scrapeId: string | undefined = options.scrapeId;
      let prompt: string | undefined = options.prompt;

      if (positionalArgs.length > 0) {
        if (!scrapeId && isJobId(positionalArgs[0])) {
          scrapeId = positionalArgs[0];
          if (positionalArgs.length > 1) {
            prompt = prompt || positionalArgs.slice(1).join(' ');
          }
        } else {
          prompt = prompt || positionalArgs.join(' ');
        }
      }

      if (!options.code && !prompt) {
        console.error(
          'Error: Provide an AI prompt or use --code to execute code.\n' +
            'Example: firecrawl interact "Click the pricing tab"'
        );
        process.exit(1);
      }

      if (options.code && prompt) {
        console.error('Error: Provide either a prompt or --code, not both.');
        process.exit(1);
      }

      const flagCount = [options.python, options.node, options.bash].filter(
        Boolean
      ).length;
      if (flagCount > 1) {
        console.error(
          'Error: Only one of --python, --node, or --bash can be specified'
        );
        process.exit(1);
      }
      const language = options.python
        ? 'python'
        : options.bash
          ? 'bash'
          : 'node';

      await handleInteractExecute({
        scrapeId,
        prompt: options.code ? undefined : prompt,
        code: options.code,
        language,
        timeout: options.timeout,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        keyless: Boolean(options.keyless || options.anonymous),
        output: options.output,
        json: options.json,
      });
    });

  interactCmd
    .command('stop')
    .description('Stop the interactive browser session for a scrape')
    .argument('[scrape-id]', 'Scrape job ID (default: last scrape)')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .option(
      '--keyless',
      'Use the keyless free tier, ignoring stored credentials and FIRECRAWL_API_KEY',
      false
    )
    .option('--anonymous', 'Alias for --keyless', false)
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option('--json', 'Output as JSON format', false)
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl interact stop
  $ firecrawl interact stop <scrape-id>
`
    )
    .action(async (scrapeId, options, command: Command) => {
      const parentOpts = command.parent?.opts() ?? {};
      await handleInteractStop({
        scrapeId,
        apiKey: options.apiKey ?? parentOpts.apiKey,
        apiUrl: options.apiUrl ?? parentOpts.apiUrl,
        keyless: Boolean(
          options.keyless ||
          options.anonymous ||
          parentOpts.keyless ||
          parentOpts.anonymous
        ),
        output: options.output,
        json: options.json,
      });
    });

  interactCmd.addCommand(createProfilesCommand('interact'));

  return interactCmd;
}

/**
 * Create and configure the activity command (alias: logs)
 */
function createActivityCommand(): Command {
  return new Command('activity')
    .alias('logs')
    .description('View recent team API activity (last 24 hours)')
    .option(
      '--endpoint <endpoint>',
      `Filter by endpoint (${ACTIVITY_ENDPOINTS.join(', ')})`,
      parseActivityEndpoint
    )
    .option(
      '--limit <number>',
      'Maximum number of items to return (1-100, default: 50)',
      parseActivityLimit
    )
    .option('--cursor <cursor>', 'Pagination cursor from a previous response')
    .option('--follow', 'Poll continuously for new activity items', false)
    .option(
      '--interval <seconds>',
      'Poll interval in seconds for --follow (1-300, default: 10)',
      parseActivityInterval
    )
    .option('--json', 'Output API response as JSON', false)
    .option(
      '--jsonl',
      'Output one compact JSON object per activity item per line',
      false
    )
    .option(
      '--pretty',
      'Pretty print JSON output (only applies with --json)',
      false
    )
    .option('-o, --output <path>', 'Output file path (default: stdout)')
    .option(
      '-k, --api-key <key>',
      'Firecrawl API key (overrides global --api-key)'
    )
    .option('--api-url <url>', 'API URL (overrides global --api-url)')
    .addHelpText(
      'after',
      `
Examples:
  $ firecrawl activity
  $ firecrawl logs --endpoint scrape --limit 20
  $ firecrawl activity --follow --interval 5
  $ firecrawl activity --follow --jsonl
  $ firecrawl activity --cursor <cursor>
`
    )
    .action(async (_opts, command: Command) => {
      const options = command.optsWithGlobals();
      await handleActivityCommand({
        endpoint: options.endpoint,
        limit: options.limit,
        cursor: options.cursor,
        follow: options.follow,
        interval: options.interval,
        json: options.json,
        jsonl: options.jsonl,
        pretty: options.pretty,
        output: options.output,
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
      });
    });
}

// Add core commands to main program
program.addCommand(createCrawlCommand());
program.addCommand(createBatchScrapeCommand());
program.addCommand(createMapCommand());
program.addCommand(createParseCommand());
program.addCommand(createMonitorCommand());
program.addCommand(createSearchCommand());
program.addCommand(createFindToolsCommand());
program.addCommand(createFindSkillsCommand());
program.addCommand(createReadSkillCommand());
program.addCommand(createCreateSkillCommand());
program.addCommand(createUpdateSkillCommand());
program.addCommand(createListCommand());
program.addCommand(createAlexandriaCommand());
program.addCommand(createDeveloperCommand());
program.addCommand(createGovCommand());
program.addCommand(createResearchCommand());
program.addCommand(createFeedbackCommand());
program.addCommand(createSearchFeedbackCommand());
program.addCommand(createAgentCommand());
program.addCommand(createInteractCommand());

// Hidden: deprecated browser command (still works, just not in --help)
program.addCommand(createBrowserCommand(), { hidden: true });

// Experimental: download command
const experimental = new Command('experimental')
  .description('Experimental commands (download)')
  .alias('x')
  .addHelpText(
    'after',
    `
Shorthand: "firecrawl x" is an alias for "firecrawl experimental".
`
  );
experimental.addCommand(createDownloadCommand());
program.addCommand(experimental);

function registerLoginOptions(
  cmd: Command,
  handler: (options: {
    apiKey?: string;
    apiUrl?: string;
    webUrl?: string;
    method?: string;
    browser?: boolean;
    device?: boolean;
    noBrowser?: boolean;
  }) => Promise<void>
): Command {
  let sawBrowser = false;
  let sawNoBrowser = false;

  return cmd
    .option(
      '-k, --api-key <key>',
      'Provide API key directly (skips interactive flow)'
    )
    .option('--api-url <url>', 'API URL (default: https://api.firecrawl.dev)')
    .option(
      '--web-url <url>',
      'Web URL for login (default: https://www.firecrawl.dev)'
    )
    .option(
      '-m, --method <method>',
      'Login method: "browser", "device", or "manual" (default: interactive prompt, or device in headless environments)'
    )
    .option(
      '-b, --browser',
      'Login via browser (shortcut for --method browser)'
    )
    .option(
      '--device',
      'Login via RFC 8628 device code (shortcut for --method device)'
    )
    .option('--no-browser', 'Do not open a local browser automatically')
    .on('option:browser', () => {
      sawBrowser = true;
    })
    .on('option:no-browser', () => {
      sawNoBrowser = true;
    })
    .action(async (options) => {
      const explicitBrowser = sawBrowser || options.browser === true;
      const explicitNoBrowser = sawNoBrowser || options.browser === false;
      sawBrowser = false;
      sawNoBrowser = false;

      await handler({
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
        webUrl: options.webUrl,
        method: options.method,
        browser: explicitBrowser ? true : undefined,
        device: options.device,
        noBrowser: explicitNoBrowser ? true : undefined,
      });
    });
}

registerLoginOptions(
  program
    .command('config')
    .description('Configure Firecrawl (login if not authenticated)'),
  async (options) => {
    await configure(options);
  }
);

program
  .command('view-config')
  .description('View current configuration and authentication status')
  .action(async () => {
    await viewConfig();
  });

registerLoginOptions(
  program.command('login').description('Login to Firecrawl (alias for config)'),
  async (options) => {
    const globalOptions = program.opts();
    await handleLoginCommand({
      ...options,
      apiKey: options.apiKey ?? globalOptions.apiKey,
      apiUrl: options.apiUrl ?? globalOptions.apiUrl,
    });
  }
);

program
  .command('logout')
  .description('Logout and clear stored credentials')
  .action(async () => {
    await handleLogoutCommand();
  });

program
  .command('init')
  .description(
    'Set up Firecrawl: install CLI, authenticate, add integrations, and scaffold a template'
  )
  .argument('[template]', 'Template to scaffold (e.g. open-lovable)')
  .option(
    '--all',
    'Explicitly install skills to all detected agents (default unless --agent is used)'
  )
  .option(
    '-y, --yes',
    'Run init non-interactively; skills still install globally across all detected agents unless --agent is used'
  )
  .option('-g, --global', 'Install skills globally (user-level, default)')
  .option('-a, --agent <agent>', 'Install skills to a specific agent')
  .option(
    '-k, --api-key <key>',
    'Authenticate with this API key (skips interactive login)'
  )
  .option(
    '-b, --browser',
    'Authenticate via browser without prompting (recommended for agents)'
  )
  .option('--skip-install', 'Skip global CLI installation')
  .option('--skip-auth', 'Skip authentication')
  .option('--skip-skills', 'Skip skills installation')
  .action(async (template, options) => {
    const globalOptions = program.opts();
    await handleInitCommand({
      template,
      global: options.global,
      agent: options.agent,
      all: options.all,
      yes: options.yes,
      apiKey: options.apiKey ?? globalOptions.apiKey,
      browser: options.browser,
      skipInstall: options.skipInstall,
      skipAuth: options.skipAuth,
      skipSkills: options.skipSkills,
    });
  });

program
  .command('setup')
  .description(
    'Set up individual firecrawl integrations (core, build, workflows, mcp, defaults)'
  )
  .argument(
    '[subcommand]',
    'What to set up: "core" (alias "skills"), "build", "workflows", "mcp", "defaults", or a single catalog skill name (the "firecrawl-" prefix is optional, e.g. "developer-index"); omit for an interactive installer'
  )
  .option('-g, --global', 'Install globally (user-level)')
  .option(
    '--project',
    'For "mcp", install into project scope (stored API keys are never written to project files)'
  )
  .option(
    '-a, --agent <agent>',
    'Limit to a specific agent; required for environment-backed MCP setup, or use "all" to update every launch integration'
  )
  .option(
    '-y, --yes',
    'Skip prompts; for bare setup, install the default skills + MCP bundle'
  )
  .option(
    '--keyless',
    'Configure anonymous hosted MCP even when an API key is stored'
  )
  .option(
    '--browser',
    'If no API key is found after installing skills, log in via browser'
  )
  .option(
    '--undo',
    'Undo setup defaults by re-enabling native web tools where supported'
  )
  .action(async (subcommand: SetupSubcommand, options) => {
    await handleSetupCommand(subcommand, options);
  });

program
  .command('make')
  .description('Make Firecrawl the default provider for supported workflows')
  .argument('<target>', 'What to make default: "default"')
  .option(
    '--undo',
    'Undo default provider config by re-enabling native web tools where supported'
  )
  .action(async (target, options) => {
    if (target !== 'default') {
      console.error(`Unknown make target: ${target}`);
      console.log('\nAvailable targets:');
      console.log(
        '  default    Make Firecrawl the default web provider for supported AI agents'
      );
      process.exit(1);
    }

    await handleMakeDefaultCommand(options);
  });

program
  .command('launch')
  .alias('launcher')
  .description('Configure Firecrawl MCP for an AI agent, then launch it')
  .argument(
    '[agent]',
    'Agent to launch: claude, code/vscode, codex, codex-app, hermes, openclaw, or opencode; omit for an interactive picker'
  )
  .argument('[args...]', 'Extra arguments passed to the launched agent')
  .option('--install', 'Install Firecrawl MCP without launching')
  .option('--setup', 'Alias for --install')
  .option('--config', 'Alias for --install')
  .option('--skip-mcp', 'Launch without installing or updating Firecrawl MCP')
  .option('--skip-skills', 'Launch without installing Firecrawl skills')
  .option(
    '--keyless',
    'Configure anonymous hosted MCP without an Authorization header'
  )
  .option(
    '-g, --global',
    'Install Firecrawl MCP globally for the selected agent',
    true
  )
  .option('-y, --yes', 'Skip setup picker and installer confirmation prompts')
  .allowUnknownOption()
  .action(async (agent: string, args: string[], options) => {
    await handleLaunchCommand(agent, options, args);
  });

program
  .command('env')
  .description('Pull FIRECRAWL_API_KEY into a local .env file')
  .option('-f, --file <path>', 'Target env file (default: .env)')
  .option('--overwrite', 'Overwrite existing FIRECRAWL_API_KEY if present')
  .action(async (options) => {
    await handleEnvPullCommand({
      file: options.file,
      overwrite: options.overwrite,
    });
  });

program
  .command('status')
  .description(
    'Show version, auth status, concurrency, and credits (same as --status)'
  )
  .option(
    '-k, --api-key <key>',
    'Firecrawl API key (overrides global --api-key)'
  )
  .option('--api-url <url>', 'API URL (overrides global --api-url)')
  .option('--json', 'Output as JSON format', false)
  .option(
    '--pretty',
    'Pretty print JSON output (only applies with --json)',
    false
  )
  .action(async (_options, command) => {
    const opts = command.optsWithGlobals();
    await handleStatusCommand({
      json: opts.json,
      pretty: opts.pretty,
      apiKey: opts.apiKey,
      apiUrl: opts.apiUrl,
    });
  });

program.addCommand(createActivityCommand());

const creditUsageCmd = program
  .command('credit-usage')
  .alias('credits')
  .description('Get current or historical team credit usage')
  .option('--historical', 'Show historical credit usage over the last 90 days')
  .addOption(
    new Option(
      '--bin <period>',
      'Period length for historical usage: month (default) or day (implies --historical)'
    ).choices(['month', 'day'])
  )
  .option(
    '--by-endpoint',
    'Break historical usage down by endpoint (implies --historical)'
  )
  .option(
    '--by-api-key',
    'Break historical usage down by API key (implies --historical)'
  )
  .option(
    '-k, --api-key <key>',
    'Firecrawl API key (overrides global --api-key)'
  )
  .option('--api-url <url>', 'API URL (overrides global --api-url)')
  .option('-o, --output <path>', 'Output file path (default: stdout)')
  .option('--json', 'Output as JSON format', false)
  .option(
    '--pretty',
    'Pretty print JSON output (only applies with --json)',
    false
  )
  .addHelpText(
    'after',
    `
Examples:
  $ firecrawl credit-usage
  $ firecrawl credit-usage history
  $ firecrawl credit-usage history --bin day
  $ firecrawl credit-usage history --by-endpoint
  $ firecrawl credit-usage history --by-api-key --json --pretty
  $ firecrawl credit-usage --historical --bin day --by-endpoint
`
  )
  .action(async (options) => {
    await handleCreditUsageCommand(options);
  });

creditUsageCmd
  .command('history')
  .description('Show historical credit usage over the last 90 days')
  .addOption(
    new Option(
      '--bin <period>',
      'Period length: month (default) or day'
    ).choices(['month', 'day'])
  )
  .option('--by-endpoint', 'Break historical usage down by endpoint')
  .option('--by-api-key', 'Break historical usage down by API key')
  .option(
    '-k, --api-key <key>',
    'Firecrawl API key (overrides global --api-key)'
  )
  .option('--api-url <url>', 'API URL (overrides global --api-url)')
  .option('-o, --output <path>', 'Output file path (default: stdout)')
  .option('--json', 'Output as JSON format')
  .option('--pretty', 'Pretty print JSON output (only applies with --json)')
  .action(async (_opts, command: Command) => {
    const parentOpts = creditUsageCmd.opts();
    const globalOpts = program.opts();
    const subOpts = command.opts();
    const apiKey = subOpts.apiKey ?? parentOpts.apiKey ?? globalOpts.apiKey;
    const apiUrl = subOpts.apiUrl ?? parentOpts.apiUrl ?? globalOpts.apiUrl;

    if (apiKey) {
      updateConfig({ apiKey });
    }
    if (apiUrl) {
      updateConfig({ apiUrl });
    }

    // Subcommands are not matched by AUTH_REQUIRED_COMMANDS in root preAction.
    const { isCustomApiUrl } = await import('./utils/config');
    if (!isCustomApiUrl(apiUrl)) {
      await ensureAuthenticated();
    }

    await handleCreditUsageCommand({
      historical: true,
      bin: subOpts.bin ?? parentOpts.bin,
      byEndpoint: Boolean(subOpts.byEndpoint || parentOpts.byEndpoint),
      byApiKey: Boolean(subOpts.byApiKey || parentOpts.byApiKey),
      apiKey,
      apiUrl,
      output: subOpts.output ?? parentOpts.output,
      json: Boolean(subOpts.json || parentOpts.json),
      pretty: Boolean(subOpts.pretty || parentOpts.pretty),
    });
  });

program
  .command('doctor')
  .description(
    'Run environment diagnostics, or diagnose a specific run by job ID'
  )
  .argument('[job-id]', 'Job ID to diagnose via /v2/support/ask')
  .option('--run <id>', 'Job ID to diagnose (alternative to positional arg)')
  .option(
    '--query <text>',
    'Custom support query (default: "why did this run fail?")'
  )
  .option(
    '-k, --api-key <key>',
    'Firecrawl API key (overrides global --api-key)'
  )
  .option('--api-url <url>', 'API URL (overrides global --api-url)')
  .option('--json', 'Output as JSON', false)
  .addHelpText(
    'after',
    `
Examples:
  $ firecrawl doctor                  # environment health check
  $ firecrawl doctor <job-id>         # diagnose a failed run
  $ firecrawl doctor --run <job-id>   # same, via flag
  $ firecrawl doctor --json           # machine-readable output

Exits 1 if any check fails.
`
  )
  .action(async (positionalJobId: string | undefined, options) => {
    const globalOptions = program.opts();
    let jobId = options.run || positionalJobId;
    if (jobId && !isJobId(jobId)) {
      console.error(
        `Error: "${jobId}" is not a valid job ID. Run \`firecrawl doctor\` (no argument) for an environment health check.`
      );
      process.exit(1);
    }

    await handleDoctorCommand({
      jobId,
      query: options.query,
      apiKey: options.apiKey ?? globalOptions.apiKey,
      apiUrl: options.apiUrl ?? globalOptions.apiUrl,
      json: options.json,
    });
  });

program
  .command('update')
  .description('Update the Firecrawl CLI to the latest release')
  .option(
    '--check',
    'Check whether a newer CLI version is available without updating',
    false
  )
  .option('--json', 'Output check result as JSON (with --check)', false)
  .option('--enable-auto', 'Turn automatic background updates on')
  .option('--disable-auto', 'Turn automatic background updates off')
  .option(
    '--rollback',
    'Restore the previous version and disable automatic updates'
  )
  .action(async (options) => {
    await handleUpdateCommand(options);
  });

program
  .command('version')
  .description('Display version information')
  .option('--auth-status', 'Also show authentication status', false)
  .action((options) => {
    handleVersionCommand({ authStatus: options.authStatus });
  });

collectTopLevelCommands();

// Handle the main entry point
async function main() {
  if (isAutoUpdateWorker()) {
    await runAutoUpdateWorker();
    return;
  }
  // Parse user arguments explicitly instead of letting Commander infer whether
  // argv came from node, eval, electron, or another wrapper.
  const args = process.argv.slice(2);
  const isUpdate = getFirstPositionalArg(args) === 'update';
  const channel = detectInstallChannel();
  // Handle --version with --auth-status before Commander processes it
  // Commander's built-in --version handler doesn't support additional flags
  const hasVersion = args.includes('--version') || args.includes('-V');
  const hasAuthStatus = args.includes('--auth-status');

  if (hasVersion && hasAuthStatus) {
    const { isAuthenticated } = await import('./utils/auth');
    console.log(`version: ${packageJson.version}`);
    console.log(`authenticated: ${isAuthenticated()}`);
    return;
  }

  // Handle --status flag
  if (args.includes('--status') && shouldShowGlobalStatus(args)) {
    const statusArgs = extractGlobalStatusArgs(args);
    await handleStatusCommand({
      json: args.includes('--json'),
      pretty: args.includes('--pretty'),
      apiKey: statusArgs.apiKey,
      apiUrl: statusArgs.apiUrl,
    });
    return;
  }

  if (!isUpdate && !(await startAutoUpdate({ channel }))) {
    await maybeShowUpdateNotice({ hint: updateHint(channel) });
  }
  const isSetup =
    args[0] === 'init' ||
    args[0] === 'setup' ||
    (args.length === 1 && ['-y', '--yes'].includes(args[0]));
  if (!isSetup && !isUpdate) {
    await maybeShowSkillUpdateNotice();
  }

  // If no arguments or just help flags, check auth and show appropriate message
  if (args.length === 0) {
    const { isAuthenticated } = await import('./utils/auth');

    if (!isAuthenticated() && process.stdin.isTTY) {
      // Not authenticated - run the onboarding auth step, which offers logging in
      // OR continuing on the keyless free tier (no API key required).
      printBanner();
      await stepAuth({});

      console.log("You're all set! Try scraping a URL:\n");
      console.log('  firecrawl https://example.com\n');
      console.log('For more commands, run: firecrawl --help\n');
      return;
    }

    // Authenticated, or no terminal to prompt in - show banner and help
    printBanner();
    program.outputHelp();
    return;
  }

  // Shorthand: `firecrawl -y` → `firecrawl init --all --browser`
  if (
    args.length >= 1 &&
    (args[0] === '-y' || args[0] === '--yes') &&
    args.length <= 1
  ) {
    await handleInitCommand({ yes: true, all: true, browser: true });
    return;
  }

  // Check if first argument is a template name
  if (!args[0].startsWith('-') && findTemplate(args[0])) {
    await scaffoldTemplate(args[0]);
    return;
  }

  // Check if first argument is a URL (and not a command)
  if (!args[0].startsWith('-') && isUrl(args[0])) {
    // Treat as scrape command with URL - reuse commander's parsing
    const url = normalizeUrl(args[0]);

    // Collect any positional format arguments (non-flag arguments after the URL)
    const remainingArgs = args.slice(1);
    const positionalFormats: string[] = [];
    const otherArgs: string[] = [];

    for (const arg of remainingArgs) {
      // If it starts with a dash, it's a flag (and everything after goes to otherArgs)
      if (arg.startsWith('-')) {
        otherArgs.push(arg);
      } else if (otherArgs.length === 0) {
        // Only treat as positional format if we haven't hit a flag yet
        positionalFormats.push(arg);
      } else {
        // This is an argument to a flag
        otherArgs.push(arg);
      }
    }

    // Modify argv to include scrape command with URL and formats as positional arguments
    // This allows commander to parse it normally with all hooks and options
    const modifiedArgs = ['scrape', url, ...positionalFormats, ...otherArgs];

    // Parse using the main program (which includes hooks and global options)
    await program.parseAsync(modifiedArgs, { from: 'user' });
  } else {
    // Normal command parsing
    await program.parseAsync(args, { from: 'user' });
  }
}

main().catch((error) => {
  console.error(
    'Error:',
    error instanceof Error ? error.message : 'Unknown error'
  );
  process.exit(1);
});
