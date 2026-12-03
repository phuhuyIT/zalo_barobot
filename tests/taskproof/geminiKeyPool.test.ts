import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiKeyPool,
  getGeminiApiKeys,
  maskGeminiKey,
  parseGeminiRateLimit,
} from '../../src/taskproof/worker/geminiKeyPool';
import {
  _resetGeminiKeyPoolForTests,
  analyzeSamplePost,
  GeminiConfigError,
  GeminiQuotaExhaustedError,
  geminiApiKey,
  isTransientGeminiError,
} from '../../src/taskproof/worker/geminiVerifier';

describe('Gemini API key rotation', () => {
  const prevKeys = process.env.GEMINI_API_KEYS;
  const prevKey = process.env.GEMINI_API_KEY;
  const prevKey1 = process.env.GEMINI_API_KEY_1;
  const prevKey2 = process.env.GEMINI_API_KEY_2;

  afterEach(() => {
    _resetGeminiKeyPoolForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    if (prevKey1 === undefined) delete process.env.GEMINI_API_KEY_1;
    else process.env.GEMINI_API_KEY_1 = prevKey1;
    if (prevKey2 === undefined) delete process.env.GEMINI_API_KEY_2;
    else process.env.GEMINI_API_KEY_2 = prevKey2;
  });

  it('parses and deduplicates keys from GEMINI_API_KEYS, GEMINI_API_KEY, and numbered vars', () => {
    const keys = getGeminiApiKeys({
      GEMINI_API_KEYS: ' keyA, keyB\nkeyC ; keyA ',
      GEMINI_API_KEY: 'keyD, keyB',
      GEMINI_API_KEY_10: 'key10',
      GEMINI_API_KEY_2: 'key2',
      GEMINI_API_KEY_1: 'key1',
    });
    expect(keys).toEqual(['keyA', 'keyB', 'keyC', 'keyD', 'key1', 'key2', 'key10']);
    expect(maskGeminiKey('AIzaSy1234567890abcd')).toBe('AIza...abcd');
    expect(maskGeminiKey('short')).toBe('***');
  });

  it('parses RetryInfo and PerDay quota limits from Gemini 429 payloads', () => {
    const dailyBody = JSON.stringify({
      error: {
        code: 429,
        message: 'Please retry in 6h14m17.2s.',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
          },
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '22457s',
          },
        ],
      },
    });
    expect(parseGeminiRateLimit(dailyBody, null)).toEqual({
      cooldownMs: 22_457_000,
      isDailyQuota: true,
    });
    expect(parseGeminiRateLimit(undefined, '45')).toEqual({
      cooldownMs: 45_000,
      isDailyQuota: false,
    });
    expect(parseGeminiRateLimit('{"error":{"message":"limit"}}', null)).toEqual({
      cooldownMs: 60_000,
      isDailyQuota: false,
    });
  });

  it('rotates past rate-limited and disabled keys and recovers after cooldown expires', () => {
    const env = { GEMINI_API_KEYS: 'k1,k2,k3' };
    const pool = new GeminiKeyPool();

    expect(pool.acquireKey(1_000, env)).toEqual({ key: 'k1', index: 0, total: 3 });
    pool.markRateLimited('k1', 10_000, 1_000, env);
    expect(pool.acquireKey(2_000, env)).toEqual({ key: 'k2', index: 1, total: 3 });

    pool.markInvalid('k2', env);
    expect(pool.acquireKey(2_500, env)).toEqual({ key: 'k3', index: 2, total: 3 });

    pool.markRateLimited('k3', 5_000, 3_000, env);
    expect(pool.acquireKey(4_000, env)).toEqual({
      key: null,
      reason: 'cooldown',
      retryAfterMs: 4_000,
    });

    // After k3's 5s cooldown expires at 8000ms, k3 is eligible again; k2 stays disabled
    expect(pool.acquireKey(8_000, env)).toEqual({ key: 'k3', index: 2, total: 3 });
    // After k1's 10s cooldown expires at 11000ms, k1 is also eligible again
    pool.markRateLimited('k3', 5_000, 11_000, env);
    expect(pool.acquireKey(11_000, env)).toEqual({ key: 'k1', index: 0, total: 3 });
  });

  it('automatically rotates keys inside analyzeSamplePost when a key returns 429 or 403', async () => {
    process.env.GEMINI_API_KEYS = 'AIzaKeyOne1111,AIzaKeyTwo2222,AIzaKeyThree3333';
    delete process.env.GEMINI_API_KEY;
    _resetGeminiKeyPoolForTests();

    expect(geminiApiKey()).toBe('AIzaKeyOne1111');

    const calledUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calledUrls.push(url);
        if (url.includes('AIzaKeyOne1111')) {
          return new Response(
            JSON.stringify({
              error: {
                details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3600s' }],
              },
            }),
            { status: 429 }
          );
        }
        if (url.includes('AIzaKeyTwo2222')) {
          return new Response('forbidden', { status: 403 });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        page_name: 'Tuổi Trẻ',
                        caption_excerpt: 'Hello',
                        is_video_post: false,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const meta = await analyzeSamplePost(Buffer.from('fake-jpeg'));
    expect(meta).toEqual({ page_name: 'Tuổi Trẻ', caption_excerpt: 'Hello', is_video_post: false });
    expect(calledUrls).toHaveLength(3);

    // Next call stays sticky on the working third key without retrying k1 or k2
    await analyzeSamplePost(Buffer.from('fake-jpeg'));
    expect(calledUrls).toHaveLength(4);
    expect(calledUrls[3]).toContain('AIzaKeyThree3333');
  });

  it('throws GeminiQuotaExhaustedError (transient) when all keys hit 429 and GeminiConfigError when all are 401/403', async () => {
    process.env.GEMINI_API_KEYS = 'AIzaFirst1111,AIzaSecond2222';
    delete process.env.GEMINI_API_KEY;
    _resetGeminiKeyPoolForTests();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: {
              details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1200s' }],
            },
          }),
          { status: 429 }
        );
      })
    );

    let caught: unknown;
    try {
      await analyzeSamplePost(Buffer.from('fake-jpeg'));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GeminiQuotaExhaustedError);
    expect(isTransientGeminiError(caught)).toBe(true);

    // Now simulate all keys rejected with 401
    _resetGeminiKeyPoolForTests();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    await expect(analyzeSamplePost(Buffer.from('fake-jpeg'))).rejects.toBeInstanceOf(GeminiConfigError);
  });

  it('sends thinkingBudget: 0 by default and retries without thinkingConfig on HTTP 400', async () => {
    process.env.GEMINI_API_KEY = 'AIzaOnlyKey1111';
    delete process.env.GEMINI_API_KEYS;
    _resetGeminiKeyPoolForTests();

    const payloads: Array<{ generationConfig?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as {
          generationConfig?: Record<string, unknown>;
        };
        payloads.push(body);
        if (payloads.length === 1) {
          return new Response('bad request: thinkingConfig unsupported', { status: 400 });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        page_name: 'Tuổi Trẻ',
                        caption_excerpt: 'Hello',
                        is_video_post: true,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const meta = await analyzeSamplePost(Buffer.from('fake-jpeg'));
    expect(meta).toEqual({ page_name: 'Tuổi Trẻ', caption_excerpt: 'Hello', is_video_post: true });
    expect(payloads).toHaveLength(2);
    expect(payloads[0].generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(payloads[1].generationConfig?.thinkingConfig).toBeUndefined();
  });
});
