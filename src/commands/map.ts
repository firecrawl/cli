/**
 * Map command implementation
 */

import type { MapOptions, MapResult } from '../types/map';
import { getClient } from '../utils/client';
import { buildDryRunPreview, emitDryRunPreview } from '../utils/dry-run';
import { writeOutput } from '../utils/output';
import { selectFields } from '../utils/transform';

function validateMapOptions(options: MapOptions): void {
  if (options.json && options.jsonl) {
    throw new Error('Use either --json or --jsonl, not both');
  }
  if (options.jsonl && options.pretty) {
    throw new Error('--jsonl cannot be combined with --pretty');
  }
}

function buildMapRequestOptions(options: MapOptions): Record<string, unknown> {
  const mapOptions: Record<string, unknown> = {
    integration: 'cli',
  };

  if (options.limit !== undefined) {
    mapOptions.limit = options.limit;
  }
  if (options.search) {
    mapOptions.search = options.search;
  }
  if (options.sitemap) {
    mapOptions.sitemap = options.sitemap;
  }
  if (options.includeSubdomains !== undefined) {
    mapOptions.includeSubdomains = options.includeSubdomains;
  }
  if (options.ignoreQueryParameters !== undefined) {
    mapOptions.ignoreQueryParameters = options.ignoreQueryParameters;
  }
  if (options.timeout !== undefined) {
    mapOptions.timeout = options.timeout * 1000; // Convert to milliseconds
  }

  return mapOptions;
}

/**
 * Execute map command
 */
export async function executeMap(options: MapOptions): Promise<MapResult> {
  try {
    validateMapOptions(options);
    const app = getClient({ apiKey: options.apiKey, apiUrl: options.apiUrl });
    const { urlOrJobId } = options;

    const mapOptions = buildMapRequestOptions(options);

    // Execute map (seems synchronous in SDK)
    const mapData = await app.map(urlOrJobId, mapOptions as any);

    return {
      success: true,
      data: {
        links: mapData.links.map((link: any) => ({
          url: link.url,
          title: link.title,
          description: link.description,
        })),
      },
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    };
  }
}

/**
 * Format map data in human-readable way
 */
function formatMapReadable(data: MapResult['data']): string {
  if (!data || !data.links) return '';

  // Output one URL per line (like curl)
  return data.links.map((link) => link.url).join('\n') + '\n';
}

/**
 * Handle map command output
 */
export async function handleMapCommand(options: MapOptions): Promise<void> {
  try {
    validateMapOptions(options);
  } catch (error) {
    console.error(
      'Error:',
      error instanceof Error ? error.message : 'Unknown error occurred'
    );
    process.exit(1);
    return;
  }

  if (options.dryRun) {
    const mapOptions = buildMapRequestOptions(options);
    const preview = buildDryRunPreview(
      'POST',
      '/v2/map',
      {
        apiKey: options.apiKey,
        apiUrl: options.apiUrl,
      },
      { url: options.urlOrJobId, ...mapOptions }
    );
    emitDryRunPreview(preview, options);
    return;
  }

  const result = await executeMap(options);

  if (!result.success) {
    console.error('Error:', result.error);
    process.exit(1);
    return;
  }

  if (!result.data) {
    return;
  }

  const hasSelect = Boolean(options.select && options.select.length > 0);

  if (options.jsonl) {
    const lines = result.data.links.map((link) => {
      const record = hasSelect ? selectFields(link, options.select!) : link;
      return JSON.stringify(record);
    });
    const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    writeOutput(content, options.output, !!options.output);
    return;
  }

  let outputContent: string;

  // Use JSON format if --json or --select flag is set
  if (options.json || hasSelect) {
    const payloadData = hasSelect
      ? { links: selectFields(result.data.links, options.select!) }
      : result.data;
    outputContent = options.pretty
      ? JSON.stringify({ success: true, data: payloadData }, null, 2)
      : JSON.stringify({ success: true, data: payloadData });
  } else {
    // Default to human-readable format (one URL per line)
    outputContent = formatMapReadable(result.data);
  }

  writeOutput(outputContent, options.output, !!options.output);
}
