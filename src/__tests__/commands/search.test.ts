/**
 * Tests for search command
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeSearch, handleSearchCommand } from '../../commands/search';
import { getClient, keylessRequest } from '../../utils/client';
import { initializeConfig } from '../../utils/config';
import { writeOutput } from '../../utils/output';
import { setupTest, teardownTest } from '../utils/mock-client';

vi.mock('../../utils/output', () => ({ writeOutput: vi.fn() }));

// Mock the Firecrawl client module
vi.mock('../../utils/client', async () => {
  const actual = await vi.importActual('../../utils/client');
  return {
    ...actual,
    getClient: vi.fn(),
    keylessRequest: vi.fn(),
  };
});

vi.mock('../../utils/credentials', async () => {
  const actual = await vi.importActual('../../utils/credentials');
  return { ...actual, loadCredentials: vi.fn(() => null) };
});

describe('executeSearch', () => {
  let mockClient: any;
  let mockHttpPost: ReturnType<typeof vi.fn>;

  // Wrap a payload in the axios envelope returned by `client.http.post`.
  // Mirrors the `/v2/search` response shape:
  //   { success, data: { web?, news?, images? }, id?, creditsUsed?, warning? }
  const mockSearchResponse = (
    payload: Record<string, any> | any[],
    extras: Record<string, any> = {}
  ) => {
    const inner: Record<string, any> = {
      success: true,
      data: Array.isArray(payload) ? { web: payload } : payload,
      ...extras,
    };
    return { data: inner };
  };

  beforeEach(() => {
    setupTest();
    initializeConfig({
      apiKey: 'test-api-key',
      apiUrl: 'https://api.firecrawl.dev',
    });

    mockHttpPost = vi.fn();
    mockClient = {
      http: {
        post: mockHttpPost,
      },
    };

    vi.mocked(getClient).mockReturnValue(mockClient as any);
  });

  afterEach(() => {
    teardownTest();
    vi.clearAllMocks();
  });

  describe('API call generation', () => {
    it.each(['compact', 'summary', 'full'] as const)(
      'forwards %s tool detail',
      async (toolDetail) => {
        mockHttpPost.mockResolvedValue(mockSearchResponse({ tools: [] }));
        await executeSearch({
          query: 'records',
          sources: ['alexandria'],
          toolDetail,
        });
        expect(mockHttpPost).toHaveBeenCalledWith(
          '/v2/search',
          expect.objectContaining({ toolDetail })
        );
      }
    );
    it('should call /v2/search with correct query and default options', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [
            {
              url: 'https://example.com',
              title: 'Example',
              description: 'Test',
            },
          ],
        })
      );

      await executeSearch({
        query: 'test query',
      });

      expect(mockHttpPost).toHaveBeenCalledTimes(1);
      expect(mockHttpPost).toHaveBeenCalledWith('/v2/search', {
        query: 'test query',
        limit: 5,
        integration: 'cli',
        toolDetail: 'compact',
        sources: [{ type: 'web' }, { type: 'alexandria' }],
        domainTools: true,
      });
      const body = mockHttpPost.mock.calls[0][1];
      expect(body).not.toHaveProperty('objective');
      expect(body).not.toHaveProperty('clientModel');
    });

    it('should allow highlights to be disabled', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'test query',
        highlights: false,
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          highlights: false,
          query: 'test query',
        })
      );
    });

    it('ignores legacy search task context', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      const options = {
        query: 'React memo docs',
        objective: 'Find official guidance on preventing unnecessary rerenders',
        clientModel: 'claude-sonnet-4-6',
      };
      await executeSearch(options);

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'React memo docs',
        })
      );
      expect(mockHttpPost.mock.calls[0][1]).not.toHaveProperty('objective');
      expect(mockHttpPost.mock.calls[0][1]).not.toHaveProperty('clientModel');
    });

    it('should pass apiUrl to getClient when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'test query',
        apiUrl: 'http://localhost:3002',
      });

      expect(getClient).toHaveBeenCalledWith({
        apiKey: undefined,
        apiUrl: 'http://localhost:3002',
      });
    });

    it('should pass both apiKey and apiUrl to getClient when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'test query',
        apiKey: 'fc-custom-key',
        apiUrl: 'http://localhost:3002',
      });

      expect(getClient).toHaveBeenCalledWith({
        apiKey: 'fc-custom-key',
        apiUrl: 'http://localhost:3002',
      });
    });

    it('should include limit option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'AI news',
        limit: 10,
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'AI news',
          limit: 10,
        })
      );
    });

    it('should include sources option when provided', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({ web: [], images: [], news: [] })
      );

      await executeSearch({
        query: 'test query',
        sources: ['web', 'images', 'news'],
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'test query',
          sources: [
            { type: 'web' },
            { type: 'images' },
            { type: 'news' },
            { type: 'alexandria' },
          ],
        })
      );
    });

    it('should include single source correctly', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ news: [] }));

      await executeSearch({
        query: 'tech news',
        sources: ['news'],
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'tech news',
          sources: [{ type: 'news' }, { type: 'alexandria' }],
        })
      );
    });

    it.each([
      [undefined, [{ type: 'web' }, { type: 'alexandria' }], true],
      [['web'], [{ type: 'web' }, { type: 'alexandria' }], true],
      [['web', 'alexandria'], [{ type: 'web' }, { type: 'alexandria' }], true],
      [
        ['web', 'alexandria', 'alexandria'],
        [{ type: 'web' }, { type: 'alexandria' }],
        true,
      ],
      [['alexandria'], [{ type: 'alexandria' }], false],
    ] as const)(
      'always includes alexandria once for sources %j',
      async (sources, sent, domainTools) => {
        mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));
        await executeSearch({
          query: 'records',
          sources: sources ? [...sources] : undefined,
        });
        expect(mockHttpPost).toHaveBeenCalledWith(
          '/v2/search',
          expect.objectContaining({ sources: sent, domainTools })
        );
      }
    );

    it('keeps an explicit --no-domain-tools when alexandria is added', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));
      await executeSearch({
        query: 'records',
        sources: ['web'],
        domainTools: false,
      });
      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          sources: [{ type: 'web' }, { type: 'alexandria' }],
          domainTools: false,
        })
      );
    });

    it.each([
      [undefined, [{ type: 'web' }]],
      [['news'], [{ type: 'news' }]],
    ] as const)(
      'keyless search sends only the requested sources %j',
      async (sources, sent) => {
        const savedKey = process.env.FIRECRAWL_API_KEY;
        delete process.env.FIRECRAWL_API_KEY;
        try {
          initializeConfig({ apiKey: '', apiUrl: 'https://api.firecrawl.dev' });
          vi.mocked(keylessRequest).mockResolvedValueOnce({
            success: true,
            data: { web: [] },
          });
          const result = await executeSearch({
            query: 'records',
            sources: sources ? [...sources] : undefined,
          });
          expect(result.success).toBe(true);
          expect(mockHttpPost).not.toHaveBeenCalled();
          expect(keylessRequest).toHaveBeenCalledWith(
            '/v2/search',
            expect.objectContaining({ sources: sent, domainTools: false })
          );
        } finally {
          if (savedKey !== undefined) process.env.FIRECRAWL_API_KEY = savedKey;
        }
      }
    );

    it('does not add alexandria on a self-hosted URL without an API key', async () => {
      const savedKey = process.env.FIRECRAWL_API_KEY;
      delete process.env.FIRECRAWL_API_KEY;
      try {
        initializeConfig({ apiKey: '', apiUrl: 'https://firecrawl.internal' });
        mockHttpPost.mockResolvedValue(mockSearchResponse({ news: [] }));
        const result = await executeSearch({
          query: 'records',
          sources: ['news'],
          apiUrl: 'https://firecrawl.internal',
        });
        expect(result.success).toBe(true);
        expect(mockHttpPost).toHaveBeenCalledWith('/v2/search', {
          query: 'records',
          limit: 5,
          integration: 'cli',
          sources: [{ type: 'news' }],
        });
      } finally {
        if (savedKey !== undefined) process.env.FIRECRAWL_API_KEY = savedKey;
      }
    });

    it.each([
      ['explicit', 'http://localhost:3002'],
      ['configured', undefined],
    ])(
      'omits cloud discovery defaults on a keyed %s self-hosted URL',
      async (_kind, apiUrl) => {
        initializeConfig({
          apiKey: 'local-key',
          apiUrl: apiUrl
            ? 'https://api.firecrawl.dev'
            : 'http://localhost:3002',
        });
        mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

        const result = await executeSearch({
          query: 'records',
          apiKey: 'local-key',
          apiUrl,
        });

        expect(result.success).toBe(true);
        expect(mockHttpPost).toHaveBeenCalledWith('/v2/search', {
          query: 'records',
          limit: 5,
          integration: 'cli',
          sources: [{ type: 'web' }],
        });
      }
    );

    it.each([
      'https://api.firecrawl.dev/',
      'https://API.FIRECRAWL.DEV',
      'https://api.firecrawl.dev:443',
    ])('keeps cloud discovery for equivalent URL %s', async (apiUrl) => {
      initializeConfig({ apiKey: 'cloud-key', apiUrl });
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      const result = await executeSearch({
        query: 'records',
        apiKey: 'cloud-key',
        apiUrl,
      });

      expect(result.success).toBe(true);
      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          toolDetail: 'compact',
          sources: [{ type: 'web' }, { type: 'alexandria' }],
          domainTools: true,
        })
      );
    });

    it('keeps explicitly requested discovery fields on a custom API URL', async () => {
      initializeConfig({
        apiKey: 'local-key',
        apiUrl: 'http://localhost:3002',
      });
      mockHttpPost.mockResolvedValue(mockSearchResponse({ tools: [] }));

      const result = await executeSearch({
        query: 'records',
        apiKey: 'local-key',
        apiUrl: 'http://localhost:3002',
        sources: ['web', 'alexandria'],
        toolDetail: 'summary',
        domainTools: false,
      });

      expect(result.success).toBe(true);
      expect(mockHttpPost).toHaveBeenCalledWith('/v2/search', {
        query: 'records',
        limit: 5,
        integration: 'cli',
        sources: [{ type: 'web' }, { type: 'alexandria' }],
        toolDetail: 'summary',
        domainTools: false,
      });
    });

    it('retries on the requested sources when added discovery is refused', async () => {
      mockHttpPost
        .mockRejectedValueOnce({
          response: {
            status: 403,
            data: {
              error:
                'Provider discovery requires access and does not support zero data retention.',
            },
          },
        })
        .mockResolvedValueOnce(mockSearchResponse({ news: [] }));
      const result = await executeSearch({
        query: 'records',
        sources: ['news'],
      });
      expect(result.success).toBe(true);
      expect(mockHttpPost).toHaveBeenCalledTimes(2);
      expect(mockHttpPost.mock.calls[1][1]).toMatchObject({
        sources: [{ type: 'news' }],
        domainTools: false,
      });
    });

    it('does not retry when alexandria was requested explicitly', async () => {
      mockHttpPost.mockRejectedValue({
        response: {
          status: 403,
          data: {
            error:
              'Provider discovery requires access and does not support zero data retention.',
          },
        },
      });
      const result = await executeSearch({
        query: 'records',
        sources: ['web', 'alexandria'],
      });
      expect(result.success).toBe(false);
      expect(mockHttpPost).toHaveBeenCalledTimes(1);
    });

    it('should include categories option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'web scraping python',
        categories: ['pdf'],
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'web scraping python',
          categories: [{ type: 'pdf' }],
        })
      );
    });

    it('should include the developer category when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'tokio select cancellation safety',
        categories: ['developer'],
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'tokio select cancellation safety',
          categories: [{ type: 'developer' }],
        })
      );
    });

    it('should include multiple categories correctly', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'transformer architecture',
        categories: ['research', 'pdf'],
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'transformer architecture',
          categories: [{ type: 'research' }, { type: 'pdf' }],
        })
      );
    });

    it('should include tbs (time-based search) option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'AI announcements',
        tbs: 'qdr:d', // Past day
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'AI announcements',
          tbs: 'qdr:d',
        })
      );
    });

    it('should include location option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'restaurants',
        location: 'San Francisco,California,United States',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'restaurants',
          location: 'San Francisco,California,United States',
        })
      );
    });

    it('should include country option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'local news',
        country: 'DE',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'local news',
          country: 'DE',
        })
      );
    });

    it('should include timeout option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'test query',
        timeout: 30000,
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'test query',
          timeout: 30000,
        })
      );
    });

    it('should include ignoreInvalidUrls option when provided', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'test query',
        ignoreInvalidUrls: true,
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'test query',
          ignoreInvalidURLs: true,
        })
      );
    });

    it('should include scrape options when scrape is enabled', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://example.com', markdown: '# Test' }],
        })
      );

      await executeSearch({
        query: 'firecrawl tutorials',
        scrape: true,
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'firecrawl tutorials',
          scrapeOptions: {
            formats: [{ type: 'markdown' }],
          },
        })
      );
    });

    it('should include custom scrape formats when provided', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://example.com', markdown: '# Test', links: [] }],
        })
      );

      await executeSearch({
        query: 'API docs',
        scrape: true,
        scrapeFormats: ['markdown', 'links'],
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'API docs',
          scrapeOptions: {
            formats: [{ type: 'markdown' }, { type: 'links' }],
          },
        })
      );
    });

    it('should include onlyMainContent in scrape options when provided', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://example.com', markdown: '# Test' }],
        })
      );

      await executeSearch({
        query: 'test query',
        scrape: true,
        onlyMainContent: true,
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'test query',
          scrapeOptions: {
            formats: [{ type: 'markdown' }],
            onlyMainContent: true,
          },
        })
      );
    });

    it('should combine all options correctly', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://example.com', markdown: '# Test' }],
          news: [{ url: 'https://news.example.com', title: 'News' }],
        })
      );

      await executeSearch({
        query: 'comprehensive test',
        limit: 20,
        sources: ['web', 'news'],
        categories: ['developer'],
        tbs: 'qdr:w',
        location: 'Germany',
        country: 'DE',
        timeout: 60000,
        scrape: true,
        scrapeFormats: ['markdown', 'links'],
        onlyMainContent: true,
      });

      expect(mockHttpPost).toHaveBeenCalledWith('/v2/search', {
        query: 'comprehensive test',
        limit: 20,
        integration: 'cli',
        toolDetail: 'compact',
        sources: [{ type: 'web' }, { type: 'news' }, { type: 'alexandria' }],
        domainTools: true,
        categories: [{ type: 'developer' }],
        tbs: 'qdr:w',
        location: 'Germany',
        country: 'DE',
        timeout: 60000,
        scrapeOptions: {
          formats: [{ type: 'markdown' }, { type: 'links' }],
          onlyMainContent: true,
        },
      });
    });
  });

  describe('Response handling', () => {
    it('should return success result with web results', async () => {
      const web = [
        {
          url: 'https://example.com',
          title: 'Example',
          description: 'Test description',
        },
        {
          url: 'https://example2.com',
          title: 'Example 2',
          description: 'Another test',
        },
      ];
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web }));

      const result = await executeSearch({
        query: 'test query',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ web });
    });

    it('should return the developer group beside the web results', async () => {
      const web = [{ url: 'https://example.com', title: 'Example' }];
      const developer = [
        {
          url: 'https://github.com/tokio-rs/tokio/issues/7364',
          title: 'select! cancellation safety',
          description: 'The matched passage.',
          position: 1,
          category: 'developer',
        },
      ];
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web, developer }));

      const result = await executeSearch({
        query: 'tokio select cancellation safety',
        categories: ['developer'],
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ web, developer });
    });

    it('should return success result with image results', async () => {
      const images = [
        {
          imageUrl: 'https://example.com/image.jpg',
          url: 'https://example.com',
          title: 'Image 1',
          imageWidth: 800,
          imageHeight: 600,
        },
      ];
      mockHttpPost.mockResolvedValue(mockSearchResponse({ images }));

      const result = await executeSearch({
        query: 'landscapes',
        sources: ['images'],
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ images });
    });

    it('should return success result with news results', async () => {
      const news = [
        {
          url: 'https://news.example.com',
          title: 'Breaking News',
          snippet: 'Something happened',
          date: '2024-01-15',
        },
      ];
      mockHttpPost.mockResolvedValue(mockSearchResponse({ news }));

      const result = await executeSearch({
        query: 'tech news',
        sources: ['news'],
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ news });
    });

    it('should handle combined results from multiple sources', async () => {
      const payload = {
        web: [{ url: 'https://example.com', title: 'Web Result' }],
        images: [
          {
            imageUrl: 'https://example.com/img.jpg',
            url: 'https://example.com',
          },
        ],
        news: [{ url: 'https://news.example.com', title: 'News' }],
      };
      mockHttpPost.mockResolvedValue(mockSearchResponse(payload));

      const result = await executeSearch({
        query: 'machine learning',
        sources: ['web', 'images', 'news'],
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual(payload);
    });

    it('should handle response with scraped content', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [
            {
              url: 'https://example.com',
              title: 'Example',
              markdown: '# Page Content\n\nThis is the content.',
            },
          ],
        })
      );

      const result = await executeSearch({
        query: 'test',
        scrape: true,
      });

      expect(result.success).toBe(true);
      expect(result.data?.web?.[0].markdown).toBe(
        '# Page Content\n\nThis is the content.'
      );
    });

    it('should include warning in result when present', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse(
          { web: [{ url: 'https://example.com', title: 'Test' }] },
          { warning: 'Some warning message' }
        )
      );

      const result = await executeSearch({
        query: 'test',
      });

      expect(result.success).toBe(true);
      expect(result.warning).toBe('Some warning message');
    });

    it('should include id in result when present', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse(
          { web: [{ url: 'https://example.com', title: 'Test' }] },
          { id: 'search-123' }
        )
      );

      const result = await executeSearch({
        query: 'test',
      });

      expect(result.success).toBe(true);
      expect(result.id).toBe('search-123');
    });

    it('should include creditsUsed in result when present', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse(
          { web: [{ url: 'https://example.com', title: 'Test' }] },
          { creditsUsed: 5 }
        )
      );

      const result = await executeSearch({
        query: 'test',
      });

      expect(result.success).toBe(true);
      expect(result.creditsUsed).toBe(5);
    });

    it('should handle empty results', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({}));

      const result = await executeSearch({
        query: 'nonexistent content xyz123',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({});
    });

    it('should return error result when search fails', async () => {
      const errorMessage = 'API Error: Rate limit exceeded';
      mockHttpPost.mockRejectedValue(new Error(errorMessage));

      const result = await executeSearch({
        query: 'test query',
      });

      expect(result).toEqual({
        success: false,
        error: errorMessage,
      });
    });

    it('should handle non-Error exceptions', async () => {
      mockHttpPost.mockRejectedValue('String error');

      const result = await executeSearch({
        query: 'test query',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unknown error occurred');
    });
  });

  describe('Time-based search parameters', () => {
    it('should support qdr:h for past hour', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'breaking news',
        tbs: 'qdr:h',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({ tbs: 'qdr:h' })
      );
    });

    it('should support qdr:d for past day', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'AI announcements',
        tbs: 'qdr:d',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({ tbs: 'qdr:d' })
      );
    });

    it('should support qdr:w for past week', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'tech news',
        tbs: 'qdr:w',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({ tbs: 'qdr:w' })
      );
    });

    it('should support qdr:m for past month', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'startup funding',
        tbs: 'qdr:m',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({ tbs: 'qdr:m' })
      );
    });

    it('should support qdr:y for past year', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      await executeSearch({
        query: 'yearly review',
        tbs: 'qdr:y',
      });

      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({ tbs: 'qdr:y' })
      );
    });
  });

  describe('Type safety', () => {
    it('should accept valid source types', async () => {
      const sourceList: Array<'web' | 'images' | 'news'> = [
        'web',
        'images',
        'news',
      ];
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({ web: [], images: [], news: [] })
      );

      for (const source of sourceList) {
        const result = await executeSearch({
          query: 'test',
          sources: [source],
        });
        expect(result.success).toBe(true);
      }
    });

    it('should accept valid category types', async () => {
      const categoryList: Array<'research' | 'pdf' | 'developer'> = [
        'research',
        'pdf',
        'developer',
      ];
      mockHttpPost.mockResolvedValue(mockSearchResponse({ web: [] }));

      for (const category of categoryList) {
        const result = await executeSearch({
          query: 'test',
          categories: [category],
        });
        expect(result.success).toBe(true);
      }
    });

    it('should accept valid scrape format types', async () => {
      const formatList: Array<'markdown' | 'html' | 'rawHtml' | 'links'> = [
        'markdown',
        'html',
        'rawHtml',
        'links',
      ];

      for (const format of formatList) {
        mockHttpPost.mockResolvedValue(
          mockSearchResponse({ web: [{ url: 'https://example.com' }] })
        );
        const result = await executeSearch({
          query: 'test',
          scrape: true,
          scrapeFormats: [format],
        });
        expect(result.success).toBe(true);
      }
    });
  });

  describe('Developer results in the readable output', () => {
    // Read the text that `handleSearchCommand` sent to the writer.
    const writtenOutput = () =>
      vi.mocked(writeOutput).mock.calls.at(-1)?.[0] as string;

    it('should label both groups and print each developer hit', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://example.com', title: 'Example' }],
          developer: [
            {
              url: 'https://github.com/tokio-rs/tokio/issues/7364',
              title: 'select! cancellation safety',
              description: 'The matched passage.',
            },
          ],
        })
      );

      await handleSearchCommand({ query: 'tokio select cancellation safety' });

      const output = writtenOutput();
      expect(output).toContain('=== Web Results ===');
      expect(output).toContain('=== Developer Results ===');
      expect(output).toContain('select! cancellation safety');
      expect(output).toContain(
        'URL: https://github.com/tokio-rs/tokio/issues/7364'
      );
      expect(output).toContain('The matched passage.');
    });

    it('should truncate a long passage and name the flag that keeps it', async () => {
      const passage = 'x'.repeat(900);
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          developer: [
            {
              url: 'https://github.com/firecrawl/firecrawl/issues/1',
              title: 'Long passage',
              description: passage,
            },
          ],
        })
      );

      await handleSearchCommand({ query: 'long passage' });

      const output = writtenOutput();
      expect(output).toContain('x'.repeat(500));
      expect(output).not.toContain('x'.repeat(501));
      expect(output).toContain('use --json for the full passage');
    });

    it('should keep the full passage in the JSON output', async () => {
      const passage = 'y'.repeat(900);
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          developer: [
            {
              url: 'https://github.com/firecrawl/firecrawl/issues/2',
              title: 'Long passage',
              description: passage,
            },
          ],
        })
      );

      await handleSearchCommand({ query: 'long passage', json: true });

      expect(JSON.parse(writtenOutput()).data.developer[0].description).toBe(
        passage
      );
    });
  });

  describe('Search v2 flags, piping, output shaping, keyless override, and dry-run', () => {
    const writtenOutput = () =>
      vi.mocked(writeOutput).mock.calls.at(-1)?.[0] as string;

    it('forwards normalized includeDomains, excludeDomains, date range, lane, and papers source', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://docs.example.com/a', title: 'Doc A' }],
          papers: [
            {
              paperId: 'arxiv:1706.03762',
              primaryId: 'arxiv:1706.03762',
              ids: { arxiv: ['1706.03762'] },
              title: 'Attention Is All You Need',
              authors: ['Vaswani et al.'],
              createdDate: '2017-06-12',
              updateDate: '2023-08-02',
              abstract: 'Transformer architecture abstract.',
              score: 0.98,
            },
          ],
        })
      );

      const res = await executeSearch({
        query: 'transformers',
        includeDomains: ['Docs.Example.com', 'arxiv.org'],
        excludeDomains: ['www.docs.example.com', 'SPAM.example.com'],
        from: '2026-01-01',
        to: '2026-06-30',
        lane: 'ultra',
        sources: ['web', 'papers'],
      });

      expect(res.success).toBe(true);
      expect(res.data?.papers).toHaveLength(1);
      expect(mockHttpPost).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'transformers',
          includeDomains: ['docs.example.com', 'arxiv.org'],
          excludeDomains: ['www.docs.example.com', 'spam.example.com'],
          date: { from: '2026-01-01', to: '2026-06-30' },
          lane: 'ultra',
          sources: [
            { type: 'web' },
            { type: 'papers' },
            { type: 'alexandria' },
          ],
        })
      );
    });

    it('validates domain hostnames and rejects exact case-insensitive overlap without rejecting subdomain exclusions', async () => {
      const overlap = await executeSearch({
        query: 'overlap test',
        includeDomains: ['Example.COM'],
        excludeDomains: ['example.com'],
      });
      expect(overlap.success).toBe(false);
      expect(overlap.error).toContain('cannot overlap');

      for (const bad of [
        'https://docs.firecrawl.dev/guides',
        'localhost',
        'example.com.',
      ]) {
        const invalid = await executeSearch({
          query: 'invalid domain',
          includeDomains: [bad],
        });
        expect(invalid.success).toBe(false);
        expect(invalid.error).toContain('invalid domain');
      }

      expect(mockHttpPost).not.toHaveBeenCalled();
    });

    it('rejects invalid calendar dates, pre-1000 years, inverted ranges, and --from/--to combined with --tbs', async () => {
      const badCalendar = await executeSearch({
        query: 'dates',
        from: '2026-02-30',
      });
      expect(badCalendar.success).toBe(false);
      expect(badCalendar.error).toContain('not a valid calendar date');

      const oldYear = await executeSearch({
        query: 'dates',
        from: '0999-12-31',
      });
      expect(oldYear.success).toBe(false);
      expect(oldYear.error).toContain('not a valid calendar date');

      const inverted = await executeSearch({
        query: 'dates',
        from: '2026-05-10',
        to: '2026-05-01',
      });
      expect(inverted.success).toBe(false);
      expect(inverted.error).toContain('must be on or before');

      const withTbs = await executeSearch({
        query: 'dates',
        from: '2026-01-01',
        tbs: 'qdr:w',
      });
      expect(withTbs.success).toBe(false);
      expect(withTbs.error).toContain('cannot be combined with --tbs');
      expect(mockHttpPost).not.toHaveBeenCalled();
    });

    it('rejects contradicting --lane and --enrichment/--no-enrichment combinations', async () => {
      const instantWithEnrichment = await executeSearch({
        query: 'lane conflict',
        lane: 'instant',
        enrichment: true,
      });
      expect(instantWithEnrichment.success).toBe(false);
      expect(instantWithEnrichment.error).toContain(
        '--lane instant cannot be combined with --enrichment'
      );

      const ultraNoEnrichment = await executeSearch({
        query: 'lane conflict',
        lane: 'ultra',
        enrichment: false,
      });
      expect(ultraNoEnrichment.success).toBe(false);
      expect(ultraNoEnrichment.error).toContain(
        '--lane ultra cannot be combined with --no-enrichment'
      );
      expect(mockHttpPost).not.toHaveBeenCalled();
    });

    it('formats backend paper results nicely in readable output', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          papers: [
            {
              paperId: 'arxiv:1706.03762',
              primaryId: 'arxiv:1706.03762',
              ids: { arxiv: ['1706.03762'] },
              title: 'Attention Is All You Need',
              authors: ['Ashish Vaswani', 'Noam Shazeer'],
              createdDate: '2017-06-12',
              updateDate: '2023-08-02',
              abstract: 'The dominant sequence transduction models...',
              score: 0.99,
            },
          ],
        })
      );

      await handleSearchCommand({ query: 'attention', sources: ['papers'] });

      const out = writtenOutput();
      expect(out).toContain('=== Paper Results ===');
      expect(out).toContain('Attention Is All You Need');
      expect(out).toContain('ID: arxiv:1706.03762');
      expect(out).toContain('Authors: Ashish Vaswani, Noam Shazeer');
      expect(out).toContain('Date: 2017-06-12');
      expect(out).toContain('The dominant sequence transduction models...');
    });

    it('outputs deduplicated URLs across web, news, images, and papers with --urls', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [
            { url: 'https://a.com', title: 'A' },
            { url: 'https://b.com', title: 'B' },
          ],
          news: [
            { url: 'https://b.com', title: 'Dup B' },
            { url: 'https://news.com/1', title: 'News 1' },
          ],
          images: [
            {
              url: 'https://img.com/page',
              imageUrl: 'https://img.com/pic.png',
            },
          ],
          papers: [
            { url: 'https://arxiv.org/abs/1234.5678', title: 'Paper 1' },
          ],
        })
      );

      await handleSearchCommand({ query: 'pipe test', urls: true });

      expect(writtenOutput()).toBe(
        `${[
          'https://a.com',
          'https://b.com',
          'https://news.com/1',
          'https://img.com/page',
          'https://arxiv.org/abs/1234.5678',
        ].join('\n')}\n`
      );
    });

    it('outputs source-tagged JSONL records with --jsonl, --select, and --max-chars', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [
            {
              url: 'https://example.com',
              title: 'Web Hit',
              description: 'A very long description that should be clipped',
            },
          ],
          news: [
            {
              url: 'https://news.example.com',
              title: 'News Hit',
              snippet: 'Breaking news snippet content',
            },
          ],
          papers: [
            {
              url: 'https://arxiv.org/abs/1706.03762',
              title: 'Paper Hit',
              abstract: 'Long scientific abstract text',
            },
          ],
          tools: [
            {
              provider: 'fred',
              capability: 'series/observations',
              description: 'Economic series data',
            },
          ],
        })
      );

      await handleSearchCommand({
        query: 'jsonl test',
        jsonl: true,
        select: [
          'source',
          'title',
          'url',
          'description',
          'snippet',
          'abstract',
        ],
        maxChars: 10,
      });

      const raw = writtenOutput();
      expect(raw.endsWith('\n')).toBe(true);
      const lines = raw
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(lines).toEqual([
        {
          source: 'web',
          title: 'Web Hit',
          url: 'https://example.com',
          description: 'A very lon',
        },
        {
          source: 'news',
          title: 'News Hit',
          url: 'https://news.example.com',
          snippet: 'Breaking n',
        },
        {
          source: 'papers',
          title: 'Paper Hit',
          url: 'https://arxiv.org/abs/1706.03762',
          abstract: 'Long scien',
        },
        {
          source: 'alexandria',
          description: 'Economic s',
        },
      ]);
    });

    it('implies JSON output when --select is provided without --json or --jsonl', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [
            {
              url: 'https://example.com',
              title: 'Example',
              description: 'Drop me',
            },
          ],
        })
      );

      await handleSearchCommand({
        query: 'select implies json',
        select: ['title', 'url'],
      });

      const parsed = JSON.parse(writtenOutput());
      expect(parsed).toEqual({
        success: true,
        data: {
          web: [{ title: 'Example', url: 'https://example.com' }],
        },
      });
    });

    it('forces keyless request without alexandria when --keyless is set even with stored key', async () => {
      vi.mocked(keylessRequest).mockResolvedValueOnce({
        success: true,
        data: { web: [{ url: 'https://example.com', title: 'Keyless Hit' }] },
      });

      const result = await executeSearch({
        query: 'keyless test',
        keyless: true,
      });

      expect(result.success).toBe(true);
      expect(mockHttpPost).not.toHaveBeenCalled();
      expect(keylessRequest).toHaveBeenCalledWith(
        '/v2/search',
        expect.objectContaining({
          query: 'keyless test',
          sources: [{ type: 'web' }],
          domainTools: false,
        })
      );
    });

    it('rejects --keyless combined with --api-key, custom --api-url, or alexandria', async () => {
      const withKey = await executeSearch({
        query: 'test',
        keyless: true,
        apiKey: 'fc-123',
      });
      expect(withKey.success).toBe(false);
      expect(withKey.error).toContain(
        '--keyless cannot be combined with --api-key'
      );

      const withCustomUrl = await executeSearch({
        query: 'test',
        keyless: true,
        apiUrl: 'http://localhost:3002',
      });
      expect(withCustomUrl.success).toBe(false);
      expect(withCustomUrl.error).toContain('custom --api-url');

      const withAlexandria = await executeSearch({
        query: 'test',
        keyless: true,
        sources: ['alexandria'],
      });
      expect(withAlexandria.success).toBe(false);
      expect(withAlexandria.error).toContain('Alexandria');
    });

    it('emits a dry-run preview without making any network call and never exposes API keys', async () => {
      await handleSearchCommand({
        query: 'preview query',
        includeDomains: ['example.com'],
        from: '2026-01-01',
        lane: 'instant',
        dryRun: true,
      });

      expect(mockHttpPost).not.toHaveBeenCalled();
      expect(keylessRequest).not.toHaveBeenCalled();
      const raw = writtenOutput();
      expect(raw).not.toContain('test-api-key');
      const preview = JSON.parse(raw);
      expect(preview).toMatchObject({
        dryRun: true,
        method: 'POST',
        url: 'https://api.firecrawl.dev/v2/search',
        auth: 'api-key',
        body: {
          query: 'preview query',
          includeDomains: ['example.com'],
          date: { from: '2026-01-01' },
          lane: 'instant',
        },
      });
    });

    it('rejects --urls combined with --json, --jsonl, --pretty, or --select', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit');
      }) as any);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        for (const badOpts of [
          { query: 'x', urls: true, json: true },
          { query: 'x', urls: true, jsonl: true },
          { query: 'x', urls: true, pretty: true },
          { query: 'x', urls: true, select: ['url'] },
        ]) {
          await expect(handleSearchCommand(badOpts)).rejects.toThrow(
            'process.exit'
          );
        }
        expect(mockHttpPost).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it('emits valid JSON via writeOutput on empty results when --json, --pretty, or --select is set', async () => {
      mockHttpPost.mockResolvedValue(mockSearchResponse({ papers: [] }));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        for (const opts of [
          { query: 'empty', sources: ['papers'] as const, json: true },
          { query: 'empty', sources: ['papers'] as const, pretty: true },
          {
            query: 'empty',
            sources: ['papers'] as const,
            select: ['title'],
          },
        ]) {
          await handleSearchCommand({ ...opts, sources: [...opts.sources] });
          expect(JSON.parse(writtenOutput())).toEqual({
            success: true,
            data: { papers: [] },
          });
        }
        expect(logSpy).not.toHaveBeenCalledWith('No results found.');
      } finally {
        logSpy.mockRestore();
      }
    });

    it('reports auth "none" for unauthenticated Alexandria dry-run previews', async () => {
      initializeConfig({
        apiKey: undefined,
        apiUrl: 'https://api.firecrawl.dev',
      });
      const prevEnv = process.env.FIRECRAWL_API_KEY;
      delete process.env.FIRECRAWL_API_KEY;
      try {
        await handleSearchCommand({
          query: 'alexandria dry run',
          sources: ['alexandria'],
          dryRun: true,
        });
        expect(JSON.parse(writtenOutput()).auth).toBe('none');

        await handleSearchCommand({
          query: 'domain tools dry run',
          domainTools: true,
          dryRun: true,
        });
        expect(JSON.parse(writtenOutput()).auth).toBe('none');
      } finally {
        if (prevEnv !== undefined) {
          process.env.FIRECRAWL_API_KEY = prevEnv;
        }
      }
    });

    it('includes additionalResults in --jsonl output with trailing newline and applies select/maxChars', async () => {
      mockHttpPost.mockResolvedValue(
        mockSearchResponse({
          web: [{ url: 'https://example.com', title: 'Example' }],
          additionalResults: [
            {
              type: 'company',
              title: 'Firecrawl',
              url: 'https://firecrawl.dev',
              summary: 'Long enrichment summary text here',
              data: { employees: 50 },
            },
          ],
        })
      );

      await handleSearchCommand({
        query: 'firecrawl',
        jsonl: true,
        select: ['source', 'title', 'summary'],
        maxChars: 10,
      });

      const raw = writtenOutput();
      expect(raw.endsWith('\n')).toBe(true);
      const records = raw
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records).toEqual([
        { source: 'web', title: 'Example' },
        {
          source: 'additionalResults',
          title: 'Firecrawl',
          summary: 'Long enric',
        },
      ]);
    });
  });
});
