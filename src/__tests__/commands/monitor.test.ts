import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  buildCreateBody,
  createMonitorCommand,
  hasCreateFlagPayload,
  hasUpdateFlagPayload,
} from '../../commands/monitor';

describe('monitor command helpers', () => {
  describe('buildCreateBody', () => {
    it('includes a goal when creating a monitor from flags', () => {
      expect(
        buildCreateBody({
          name: 'Pricing',
          goal: 'Track plan price and feature changes',
          scheduleText: 'every 30 minutes',
          timezone: 'UTC',
          urls: ['https://example.com/pricing'],
        })
      ).toEqual({
        name: 'Pricing',
        goal: 'Track plan price and feature changes',
        schedule: {
          text: 'every 30 minutes',
          timezone: 'UTC',
        },
        targets: [
          {
            type: 'scrape',
            urls: ['https://example.com/pricing'],
          },
        ],
      });
    });

    it('builds a search target from queries and search options', () => {
      expect(
        buildCreateBody({
          name: 'LLM releases',
          goal: 'Notify me about major new LLM model releases',
          scheduleText: 'every 2 hours',
          timezone: 'UTC',
          queries: ['new LLM release', 'frontier model launch'],
          searchWindow: '24h',
          maxResults: 10,
          includeDomains: ['openai.com'],
          excludeDomains: ['reddit.com'],
        })
      ).toEqual({
        name: 'LLM releases',
        goal: 'Notify me about major new LLM model releases',
        schedule: {
          text: 'every 2 hours',
          timezone: 'UTC',
        },
        targets: [
          {
            type: 'search',
            queries: ['new LLM release', 'frontier model launch'],
            searchWindow: '24h',
            maxResults: 10,
            includeDomains: ['openai.com'],
            excludeDomains: ['reddit.com'],
          },
        ],
      });
    });

    it('requires a goal for web monitors', () => {
      expect(() =>
        buildCreateBody({
          name: 'No goal',
          scheduleText: 'hourly',
          queries: ['something'],
        })
      ).toThrow(/goal is required for web monitors/);
    });

    it('supports the simple page plus goal path', () => {
      expect(
        buildCreateBody({
          name: 'Docs',
          goal: 'Tell me when the changelog adds a new release',
          scheduleText: 'hourly',
          page: 'https://example.com/changelog',
        })
      ).toMatchObject({
        name: 'Docs',
        goal: 'Tell me when the changelog adds a new release',
        targets: [
          {
            type: 'scrape',
            urls: ['https://example.com/changelog'],
          },
        ],
      });
    });
  });

  describe('stdin payload policy', () => {
    it('does not implicitly read stdin when create flags can build a payload', () => {
      expect(
        hasCreateFlagPayload({
          name: 'LLM releases',
          goal: 'Track new model launches',
          schedule: 'hourly',
          queries: ['OpenAI release'],
        })
      ).toBe(true);
    });

    it('still allows implicit stdin for create when no payload flags are present', () => {
      expect(hasCreateFlagPayload({ timezone: 'UTC' })).toBe(false);
    });

    it('does not implicitly read stdin when update flags can build a payload', () => {
      expect(hasUpdateFlagPayload({ state: 'paused' })).toBe(true);
    });

    it('still allows implicit stdin for update when no update flags are present', () => {
      expect(hasUpdateFlagPayload({})).toBe(false);
    });
  });

  describe('dry-run preview', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it('previews create, update, delete, and run without making network requests', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const runMonitor = async (args: string[]) => {
        const chunks: string[] = [];
        const stdoutSpy = vi
          .spyOn(process.stdout, 'write')
          .mockImplementation(((chunk: any) => {
            chunks.push(String(chunk));
            return true;
          }) as any);
        try {
          const cmd = createMonitorCommand();
          await cmd.parseAsync(args, { from: 'user' });
        } finally {
          stdoutSpy.mockRestore();
        }
        return JSON.parse(chunks.join('').trim());
      };

      const created = await runMonitor([
        'create',
        '--name',
        'Blog Watch',
        '--schedule',
        'every 1 hour',
        '--page',
        'https://example.com/blog',
        '--dry-run',
      ]);
      expect(created).toMatchObject({
        dryRun: true,
        method: 'POST',
        url: 'https://api.firecrawl.dev/v2/monitor',
        body: {
          name: 'Blog Watch',
          schedule: { text: 'every 1 hour', timezone: 'UTC' },
          targets: [{ type: 'scrape', urls: ['https://example.com/blog'] }],
        },
      });

      const updated = await runMonitor([
        'update',
        'mon_123',
        '--state',
        'paused',
        '--dry-run',
      ]);
      expect(updated).toMatchObject({
        dryRun: true,
        method: 'PATCH',
        url: 'https://api.firecrawl.dev/v2/monitor/mon_123',
        body: { status: 'paused' },
      });

      const deleted = await runMonitor(['delete', 'mon_123', '--dry-run']);
      expect(deleted).toMatchObject({
        dryRun: true,
        method: 'DELETE',
        url: 'https://api.firecrawl.dev/v2/monitor/mon_123',
      });

      const triggered = await runMonitor(['run', 'mon_123', '--dry-run']);
      expect(triggered).toMatchObject({
        dryRun: true,
        method: 'POST',
        url: 'https://api.firecrawl.dev/v2/monitor/mon_123/run',
      });

      const dir = mkdtempSync(join(tmpdir(), 'monitor-dry-run-'));
      try {
        const arrayFile = join(dir, 'array.json');
        writeFileSync(arrayFile, JSON.stringify(['not-a-plain-object']));
        const arrayUpdate = await runMonitor([
          'update',
          'mon_123',
          arrayFile,
          '--dry-run',
        ]);
        expect(arrayUpdate.body).toEqual(['not-a-plain-object']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
