import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleStatusCommand } from '../../commands/status';

vi.mock('../../utils/auth', () => ({ isAuthenticated: () => false }));
vi.mock('../../utils/credentials', () => ({
  loadCredentials: () => null,
}));

describe('firecrawl status cache count', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'firecrawl-status-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  async function writeCacheFiles(cwd: string, files: string[]) {
    const cache = path.join(cwd, '.firecrawl');
    for (const file of files) {
      const filename = path.join(cache, file);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, '');
    }
  }

  async function cacheLine(cwd: string) {
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await handleStatusCommand();
    return log.mock.calls
      .map(([line]) => stripVTControlCharacters(String(line)))
      .find((line) => line.includes('.firecrawl:'));
  }

  it('excludes home CLI state without excluding downloaded results', async () => {
    await writeCacheFiles(home, [
      'auto-update.json',
      'auto-update-state.json',
      'auto-update.lock',
      'auto-update.log',
      'update-check.json',
      'skill-update-check.json',
      'versions/node-22/pointers/install/current.json',
      'example.org.md',
      'example.org/update-check.json',
    ]);
    expect(await cacheLine(home)).toContain('.firecrawl: present - 2 sites');
  });

  it('keeps counting identically named files in project caches', async () => {
    const project = path.join(home, 'project');
    await writeCacheFiles(project, [
      'update-check.json',
      'versions/node-22/notes.md',
    ]);
    expect(await cacheLine(project)).toContain('.firecrawl: present - 2 sites');
  });
});
