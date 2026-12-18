/**
 * Tests for agent start failures
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeAgent, handleAgentCommand } from '../../commands/agent';
import { getClient } from '../../utils/client';
import { initializeConfig, isUsingOAuthLogin } from '../../utils/config';
import { loadCredentials } from '../../utils/credentials';
import { setupTest, teardownTest } from '../utils/mock-client';

vi.mock('../../utils/client', async () => {
  const actual = await vi.importActual('../../utils/client');
  return {
    ...actual,
    getClient: vi.fn(),
  };
});

vi.mock('../../utils/credentials', async () => {
  const actual = await vi.importActual<
    typeof import('../../utils/credentials')
  >('../../utils/credentials');
  return {
    ...actual,
    loadCredentials: vi.fn(() => null),
  };
});

vi.mock('../../utils/config', async () => {
  const actual = await vi.importActual('../../utils/config');
  return {
    ...actual,
    isUsingOAuthLogin: vi.fn(() => false),
  };
});

const UNAVAILABLE = 'Agent runs for this credential are not available yet.';

function apiError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

describe('executeAgent start failures', () => {
  let mockClient: { startAgent: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    setupTest();
    initializeConfig({ apiUrl: 'https://api.firecrawl.dev' });
    mockClient = { startAgent: vi.fn() };
    vi.mocked(getClient).mockReset();
    vi.mocked(getClient).mockReturnValue(mockClient as any);
    vi.mocked(isUsingOAuthLogin).mockReturnValue(false);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    teardownTest();
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'tells a device login to use an API key when the API answers 503 (wait: %s)',
    async (wait) => {
      vi.mocked(isUsingOAuthLogin).mockReturnValue(true);
      mockClient.startAgent.mockRejectedValue(apiError(UNAVAILABLE, 503));

      const result = await executeAgent({ prompt: 'Find the title', wait });

      expect(result.success).toBe(false);
      expect(result.error).toContain(UNAVAILABLE);
      expect(result.error).toContain('FIRECRAWL_API_KEY');
      expect(mockClient.startAgent).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps the API error alone for an API key', async () => {
    mockClient.startAgent.mockRejectedValue(apiError(UNAVAILABLE, 503));

    const result = await executeAgent({
      prompt: 'Find the title',
      apiKey: 'fc-test',
    });

    expect(result.error).toBe(UNAVAILABLE);
    expect(isUsingOAuthLogin).toHaveBeenCalledWith('fc-test');
  });

  it('keeps the API error alone for a 503 that is not about the credential', async () => {
    vi.mocked(isUsingOAuthLogin).mockReturnValue(true);
    mockClient.startAgent.mockRejectedValue(
      apiError('Service temporarily unavailable', 503)
    );

    const result = await executeAgent({ prompt: 'Find the title' });

    expect(result.error).toBe('Service temporarily unavailable');
  });

  it('keeps the API error alone for other statuses', async () => {
    vi.mocked(isUsingOAuthLogin).mockReturnValue(true);
    mockClient.startAgent.mockRejectedValue(
      apiError('Insufficient credits', 402)
    );

    const result = await executeAgent({ prompt: 'Find the title' });

    expect(result.error).toBe('Insufficient credits');
  });

  it('previews start, status, and cancel agent requests in dry-run mode without calling API', async () => {
    vi.stubEnv('FIRECRAWL_API_KEY', '');
    vi.mocked(loadCredentials).mockReturnValue(null);
    initializeConfig({
      apiKey: undefined,
      apiUrl: 'https://api.firecrawl.dev',
    });

    const jobId = '550e8400-e29b-41d4-a716-446655440000';
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: any
    ) => {
      chunks.push(String(chunk));
      return true;
    }) as any);

    try {
      await handleAgentCommand({
        prompt: 'Find pricing tiers',
        urls: ['https://example.com'],
        model: 'spark-2',
        maxCredits: 50,
        dryRun: true,
      });
      expect(JSON.parse(chunks.join('').trim())).toEqual({
        dryRun: true,
        method: 'POST',
        url: 'https://api.firecrawl.dev/v2/agent',
        auth: 'none',
        body: {
          prompt: 'Find pricing tiers',
          urls: ['https://example.com'],
          model: 'spark-2',
          maxCredits: 50,
          integration: 'cli',
        },
      });

      chunks.length = 0;
      await handleAgentCommand({ prompt: jobId, dryRun: true });
      expect(JSON.parse(chunks.join('').trim())).toEqual({
        dryRun: true,
        method: 'GET',
        url: `https://api.firecrawl.dev/v2/agent/${jobId}`,
        auth: 'none',
      });

      chunks.length = 0;
      await handleAgentCommand({ prompt: jobId, cancel: true, dryRun: true });
      expect(JSON.parse(chunks.join('').trim())).toEqual({
        dryRun: true,
        method: 'DELETE',
        url: `https://api.firecrawl.dev/v2/agent/${jobId}`,
        auth: 'none',
      });
    } finally {
      stdoutSpy.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(getClient).not.toHaveBeenCalled();
  });
});
