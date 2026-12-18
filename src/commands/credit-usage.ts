/**
 * Credit usage command implementation
 */

import * as fs from 'fs';
import * as path from 'path';
import { getConfig, validateConfig } from '../utils/config';
import { getClient } from '../utils/client';
import { integrationHeaders } from '../utils/integration';
import { apiFetch } from '../utils/oauth';

export type HistoricalCreditBin = 'month' | 'day';

export interface CreditUsageResult {
  success: boolean;
  data?: {
    remainingCredits: number;
    planCredits: number;
    billingPeriodStart: string | null;
    billingPeriodEnd: string | null;
  };
  error?: string;
}

export interface HistoricalCreditPeriod {
  startDate: string | null;
  endDate: string | null;
  creditsUsed: number;
  apiKey?: string;
  endpoint?: string;
}

export interface CreditUsageHistoricalData {
  bin?: HistoricalCreditBin;
  periods: HistoricalCreditPeriod[];
  notice?: string;
}

export interface CreditUsageHistoricalResult {
  success: boolean;
  data?: CreditUsageHistoricalData;
  error?: string;
}

export interface CreditUsageOptions {
  /** API key for Firecrawl */
  apiKey?: string;
  /** API URL for Firecrawl */
  apiUrl?: string;
  /** Output file path */
  output?: string;
  /** Output as JSON format */
  json?: boolean;
  /** Pretty print JSON output */
  pretty?: boolean;
  /** View historical credit usage over the last 90 days */
  historical?: boolean;
  /** Period length for historical credit usage: 'month' (default) or 'day' */
  bin?: HistoricalCreditBin;
  /** Break historical credit usage down by endpoint */
  byEndpoint?: boolean;
  /** Break historical credit usage down by API key */
  byApiKey?: boolean;
}

/**
 * Determine whether credit-usage options select the historical view
 */
export function isHistoricalCreditUsageOptions(
  options: CreditUsageOptions = {}
): boolean {
  return Boolean(
    options.historical ||
    options.bin !== undefined ||
    options.byEndpoint ||
    options.byApiKey
  );
}

/**
 * Execute the credit usage command
 */
export async function executeCreditUsage(
  options: CreditUsageOptions = {}
): Promise<CreditUsageResult> {
  try {
    // Update config if API key or URL provided (via getClient)
    if (options.apiKey || options.apiUrl) {
      getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
    }

    // Get config and validate API key
    const config = getConfig();
    const apiKey = options.apiKey || config.apiKey;
    validateConfig(apiKey);

    const apiUrl =
      options.apiUrl || config.apiUrl || 'https://api.firecrawl.dev';

    // Make the API call to /v2/team/credit-usage
    const url = `${apiUrl.replace(/\/$/, '')}/v2/team/credit-usage`;
    const response = await apiFetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...integrationHeaders(),
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(
        errorData.error || `HTTP ${response.status}: ${response.statusText}`
      );
    }

    const result = await response.json();

    // Extract data from response (handle both { data: {...} } and direct data formats)
    const data = result.data || result;

    return {
      success: true,
      data: {
        remainingCredits: data.remainingCredits,
        planCredits: data.planCredits,
        billingPeriodStart: data.billingPeriodStart,
        billingPeriodEnd: data.billingPeriodEnd,
      },
    };
  } catch (error: any) {
    // Handle different error formats
    const errorMessage =
      error?.message || error?.toString() || 'Unknown error occurred';

    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Execute the historical credit usage command
 */
export async function executeCreditUsageHistorical(
  options: CreditUsageOptions = {}
): Promise<CreditUsageHistoricalResult> {
  try {
    if (options.byEndpoint && options.byApiKey) {
      return {
        success: false,
        error: 'Options --by-endpoint and --by-api-key cannot be combined.',
      };
    }

    if (
      options.bin !== undefined &&
      options.bin !== 'month' &&
      options.bin !== 'day'
    ) {
      return {
        success: false,
        error: `Invalid --bin value "${String(options.bin)}". Must be "month" or "day".`,
      };
    }

    // Update config if API key or URL provided (via getClient)
    if (options.apiKey || options.apiUrl) {
      getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
    }

    // Get config and validate API key
    const config = getConfig();
    const apiKey = options.apiKey || config.apiKey;
    validateConfig(apiKey);

    const apiUrl =
      options.apiUrl || config.apiUrl || 'https://api.firecrawl.dev';

    // Send `bin` whenever daily periods, endpoint split, or an explicit bin was requested.
    // An API that supports these options echoes `bin` in the response.
    const requestedBin: HistoricalCreditBin | undefined =
      options.bin === 'day'
        ? 'day'
        : options.byEndpoint || options.bin === 'month'
          ? 'month'
          : undefined;

    const params = new URLSearchParams();
    if (options.byApiKey) params.set('byApiKey', 'true');
    if (options.byEndpoint) params.set('byEndpoint', 'true');
    if (requestedBin) params.set('bin', requestedBin);
    const query = params.toString();

    const url = `${apiUrl.replace(/\/$/, '')}/v2/team/credit-usage/historical${query ? `?${query}` : ''}`;
    const response = await apiFetch(url, {
      method: 'GET',
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        'Content-Type': 'application/json',
        ...integrationHeaders(),
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(
        errorData?.error || `HTTP ${response.status}: ${response.statusText}`
      );
    }

    const result: any = await response.json();
    if (result?.success === false) {
      throw new Error(
        result.error || 'Failed to fetch historical credit usage'
      );
    }

    const rawPeriods = Array.isArray(result?.periods)
      ? result.periods
      : Array.isArray(result?.data?.periods)
        ? result.data.periods
        : null;

    if (rawPeriods === null) {
      throw new Error(
        'Unexpected historical credit usage response: missing periods array.'
      );
    }

    const periods: HistoricalCreditPeriod[] = rawPeriods.map((entry: any) => {
      const creditsUsed =
        typeof entry?.creditsUsed === 'number' &&
        Number.isFinite(entry.creditsUsed)
          ? entry.creditsUsed
          : typeof entry?.totalCredits === 'number' &&
              Number.isFinite(entry.totalCredits)
            ? entry.totalCredits
            : null;
      if (creditsUsed === null) {
        throw new Error(
          'Unexpected historical credit usage response: period is missing numeric creditsUsed.'
        );
      }

      const period: HistoricalCreditPeriod = {
        startDate:
          typeof entry?.startDate === 'string' ? entry.startDate : null,
        endDate: typeof entry?.endDate === 'string' ? entry.endDate : null,
        creditsUsed,
      };
      if (entry?.apiKey !== undefined && entry?.apiKey !== null) {
        period.apiKey = String(entry.apiKey);
      }
      if (entry?.endpoint !== undefined && entry?.endpoint !== null) {
        period.endpoint = String(entry.endpoint);
      }
      return period;
    });

    const rawBin = result?.bin ?? result?.data?.bin;
    const responseBin: HistoricalCreditBin | undefined =
      rawBin === 'month' || rawBin === 'day' ? rawBin : undefined;

    const rawNotice = result?.notice ?? result?.data?.notice;
    let notice: string | undefined =
      typeof rawNotice === 'string' && rawNotice.trim().length > 0
        ? rawNotice
        : undefined;

    const dayBinUnsupported = options.bin === 'day' && responseBin !== 'day';
    const endpointSplitUnsupported =
      Boolean(options.byEndpoint) &&
      (responseBin !== requestedBin ||
        (periods.length > 0 && !periods.some((p) => p.endpoint !== undefined)));
    const apiKeySplitUnsupported =
      Boolean(options.byApiKey) &&
      periods.length > 0 &&
      !periods.some((p) => p.apiKey !== undefined);

    if (!notice) {
      const unavailable = [
        endpointSplitUnsupported && 'the endpoint split',
        apiKeySplitUnsupported && 'the API key split',
        dayBinUnsupported && 'daily periods',
      ]
        .filter(Boolean)
        .join(' and ');
      if (unavailable) {
        const periodDescription =
          responseBin === 'day' ? 'daily totals' : 'calendar-month totals';
        const splitSuffix =
          options.byApiKey && !apiKeySplitUnsupported
            ? ' per API key'
            : options.byEndpoint && !endpointSplitUnsupported
              ? ' per endpoint'
              : '';
        notice = `This API does not support ${unavailable} yet, so these periods are ${periodDescription}${splitSuffix}.`;
      }
    }

    const data: CreditUsageHistoricalData = {
      ...(responseBin !== undefined ? { bin: responseBin } : {}),
      periods,
      ...(notice !== undefined ? { notice } : {}),
    };

    return {
      success: true,
      data,
    };
  } catch (error: any) {
    const errorMessage =
      error?.message || error?.toString() || 'Unknown error occurred';

    return {
      success: false,
      error: errorMessage,
    };
  }
}

/**
 * Format credit usage data in a human-readable way
 */
function formatReadable(data: CreditUsageResult['data']): string {
  if (!data) return '';

  // Format credits with thousand separators
  const formatNumber = (num: number): string => {
    return num.toLocaleString('en-US');
  };

  const lines: string[] = [];

  // Main credit info
  lines.push(`Remaining Credits: ${formatNumber(data.remainingCredits)}`);

  if (data.planCredits > 0) {
    lines.push(`Plan Credits: ${formatNumber(data.planCredits)}`);
    if (data.remainingCredits <= data.planCredits) {
      const usedCredits = data.planCredits - data.remainingCredits;
      const usagePercent = ((usedCredits / data.planCredits) * 100).toFixed(1);
      lines.push(
        `Used Credits: ${formatNumber(usedCredits)} (${usagePercent}%)`
      );
    }
  }

  // Format billing period if available
  if (data.billingPeriodStart && data.billingPeriodEnd) {
    const startDate = new Date(data.billingPeriodStart);
    const endDate = new Date(data.billingPeriodEnd);
    const formatDate = (date: Date): string => {
      return date.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    };
    lines.push('');
    lines.push(
      `Billing Period: ${formatDate(startDate)} - ${formatDate(endDate)}`
    );
  }

  return lines.join('\n') + '\n';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcYearMonth(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}

function formatUtcDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function isMidnightUtc(date: Date): boolean {
  return (
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  );
}

function formatHistoricalPeriodLabel(
  period: HistoricalCreditPeriod,
  effectiveBin: HistoricalCreditBin
): string {
  if (!period.startDate) {
    if (period.endDate) {
      const end = new Date(period.endDate);
      return Number.isNaN(end.getTime())
        ? `Until ${period.endDate}`
        : `Until ${formatUtcDate(end)}`;
    }
    return 'Unknown';
  }

  const start = new Date(period.startDate);
  if (Number.isNaN(start.getTime())) {
    return period.startDate;
  }

  const end = period.endDate ? new Date(period.endDate) : null;
  const hasValidEnd = end !== null && !Number.isNaN(end.getTime());

  if (effectiveBin === 'day') {
    if (isMidnightUtc(start)) {
      if (period.endDate === null) {
        return formatUtcDate(start);
      }
      if (hasValidEnd) {
        const nextDayMs = Date.UTC(
          start.getUTCFullYear(),
          start.getUTCMonth(),
          start.getUTCDate() + 1
        );
        if (
          end.getTime() === nextDayMs ||
          formatUtcDate(end) === formatUtcDate(start)
        ) {
          return formatUtcDate(start);
        }
      }
    }
  } else if (start.getUTCDate() === 1 && isMidnightUtc(start)) {
    if (period.endDate === null) {
      return formatUtcYearMonth(start);
    }
    if (hasValidEnd) {
      const nextMonthMs = Date.UTC(
        start.getUTCFullYear(),
        start.getUTCMonth() + 1,
        1
      );
      const lastDayOfMonth = new Date(
        Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)
      );
      if (
        end.getTime() === nextMonthMs ||
        formatUtcDate(end) === formatUtcDate(lastDayOfMonth)
      ) {
        return formatUtcYearMonth(start);
      }
    }
  }

  const endLabel =
    period.endDate === null
      ? 'present'
      : hasValidEnd
        ? formatUtcDate(end)
        : period.endDate;
  return `${formatUtcDate(start)} - ${endLabel}`;
}

/**
 * Format historical credit usage data as a readable table
 */
export function formatHistoricalReadable(
  data: CreditUsageHistoricalData
): string {
  const effectiveBin: HistoricalCreditBin =
    data.bin === 'day' ? 'day' : 'month';
  const hasEndpoint = data.periods.some((p) => p.endpoint !== undefined);
  const hasApiKey =
    !hasEndpoint && data.periods.some((p) => p.apiKey !== undefined);

  const qualifiers: string[] = [
    effectiveBin === 'day' ? 'Daily, UTC' : 'Monthly',
  ];
  if (hasEndpoint) qualifiers.push('by Endpoint');
  else if (hasApiKey) qualifiers.push('by API Key');

  const lines: string[] = [
    `Historical Credit Usage (${qualifiers.join(', ')})`,
  ];

  if (data.notice) {
    lines.push('');
    lines.push(`Notice: ${data.notice}`);
  }

  if (data.periods.length === 0) {
    lines.push('');
    lines.push('No historical credit usage found.');
    return lines.join('\n') + '\n';
  }

  const formatNumber = (num: number): string => num.toLocaleString('en-US');

  const splitHeader = hasEndpoint
    ? 'Endpoint'
    : hasApiKey
      ? 'API Key'
      : undefined;

  const rows = data.periods.map((period) => ({
    period: formatHistoricalPeriodLabel(period, effectiveBin),
    split: hasEndpoint
      ? (period.endpoint ?? '-')
      : hasApiKey
        ? (period.apiKey ?? '-')
        : undefined,
    credits: formatNumber(period.creditsUsed),
  }));

  const totalCredits = Number(
    data.periods.reduce((sum, period) => sum + period.creditsUsed, 0).toFixed(6)
  );
  const totalCreditsStr = formatNumber(totalCredits);

  let periodWidth = Math.max('Period'.length, 'Total'.length);
  let splitWidth = splitHeader ? splitHeader.length : 0;
  let creditsWidth = Math.max('Credits Used'.length, totalCreditsStr.length);
  for (const row of rows) {
    if (row.period.length > periodWidth) periodWidth = row.period.length;
    if (splitHeader && (row.split ?? '').length > splitWidth) {
      splitWidth = (row.split ?? '').length;
    }
    if (row.credits.length > creditsWidth) creditsWidth = row.credits.length;
  }

  lines.push('');
  if (splitHeader) {
    lines.push(
      `${'Period'.padEnd(periodWidth)}  ${splitHeader.padEnd(splitWidth)}  ${'Credits Used'.padStart(creditsWidth)}`
    );
    lines.push(
      `${'-'.repeat(periodWidth)}  ${'-'.repeat(splitWidth)}  ${'-'.repeat(creditsWidth)}`
    );
    for (const row of rows) {
      lines.push(
        `${row.period.padEnd(periodWidth)}  ${(row.split ?? '-').padEnd(splitWidth)}  ${row.credits.padStart(creditsWidth)}`
      );
    }
    lines.push(
      `${'-'.repeat(periodWidth)}  ${'-'.repeat(splitWidth)}  ${'-'.repeat(creditsWidth)}`
    );
    lines.push(
      `${'Total'.padEnd(periodWidth)}  ${''.padEnd(splitWidth)}  ${totalCreditsStr.padStart(creditsWidth)}`
    );
  } else {
    lines.push(
      `${'Period'.padEnd(periodWidth)}  ${'Credits Used'.padStart(creditsWidth)}`
    );
    lines.push(`${'-'.repeat(periodWidth)}  ${'-'.repeat(creditsWidth)}`);
    for (const row of rows) {
      lines.push(
        `${row.period.padEnd(periodWidth)}  ${row.credits.padStart(creditsWidth)}`
      );
    }
    lines.push(`${'-'.repeat(periodWidth)}  ${'-'.repeat(creditsWidth)}`);
    lines.push(
      `${'Total'.padEnd(periodWidth)}  ${totalCreditsStr.padStart(creditsWidth)}`
    );
  }

  return lines.join('\n') + '\n';
}

function emitOutput(outputContent: string, outputPath?: string): void {
  if (outputPath) {
    const dir = path.dirname(outputPath);
    if (dir && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(outputPath, outputContent, 'utf-8');
    console.error(`Output written to: ${outputPath}`);
  } else {
    let text = outputContent;
    if (!text.endsWith('\n')) {
      text += '\n';
    }
    process.stdout.write(text);
  }
}

/**
 * Handle historical credit usage command output
 */
async function handleCreditUsageHistoricalCommand(
  options: CreditUsageOptions = {}
): Promise<void> {
  const result = await executeCreditUsageHistorical(options);

  if (!result.success) {
    console.error('Error:', result.error);
    process.exit(1);
  }

  if (!result.data) {
    return;
  }

  let outputContent: string;

  if (options.json) {
    const payload = {
      success: true,
      ...(result.data.bin !== undefined ? { bin: result.data.bin } : {}),
      periods: result.data.periods,
      ...(result.data.notice !== undefined
        ? { notice: result.data.notice }
        : {}),
    };
    try {
      outputContent = options.pretty
        ? JSON.stringify(payload, null, 2)
        : JSON.stringify(payload);
    } catch (error) {
      outputContent = JSON.stringify({
        error: 'Failed to serialize response',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  } else {
    outputContent = formatHistoricalReadable(result.data);
  }

  emitOutput(outputContent, options.output);
}

/**
 * Handle credit usage command output
 */
export async function handleCreditUsageCommand(
  options: CreditUsageOptions = {}
): Promise<void> {
  if (isHistoricalCreditUsageOptions(options)) {
    await handleCreditUsageHistoricalCommand(options);
    return;
  }

  const result = await executeCreditUsage(options);

  if (!result.success) {
    console.error('Error:', result.error);
    process.exit(1);
  }

  if (!result.data) {
    return;
  }

  let outputContent: string;

  // Use JSON format if --json flag is set
  if (options.json) {
    try {
      outputContent = options.pretty
        ? JSON.stringify({ success: true, data: result.data }, null, 2)
        : JSON.stringify({ success: true, data: result.data });
    } catch (error) {
      outputContent = JSON.stringify({
        error: 'Failed to serialize response',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  } else {
    // Default to human-readable format
    outputContent = formatReadable(result.data);
  }

  emitOutput(outputContent, options.output);
}
