/**
 * Tests for agent start failures
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeAgent } from '../../commands/agent';
import { getClient } from '../../utils/client';
import { initializeConfig, isUsingOAuthLogin } from '../../utils/config';
import { setupTest, teardownTest } from '../utils/mock-client';

vi.mock('../../utils/client', async () => {
  const actual = await vi.importActual('../../utils/client');
  return {
    ...actual,
    getClient: vi.fn(),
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
});
