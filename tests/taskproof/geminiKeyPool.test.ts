import Database from 'better-sqlite3';
import * as store from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GeminiKeyPool,
  getGeminiApiKeys,
  maskGeminiKey,
  parseGeminiRateLimit,
} from '../../src/taskproof/worker/geminiKeyPool';
import {
  _resetGeminiKeyPoolForTests,
  analyzeProofAgainstSample,
  analyzeSamplePost,
  GeminiConfigError,
  GeminiQuotaExhaustedError,
  geminiApiKey,
  geminiFailureNotice,
  isTransientGeminiError,
} from '../../src/taskproof/worker/geminiVerifier';

describe('Gemini API key rotation', () => {
  const prevKeys = process.env.GEMINI_API_KEYS;
  const prevKey = process.env.GEMINI_API_KEY;
  const prevKey1 = process.env.GEMINI_API_KEY_1;
  const prevKey2 = process.env.GEMINI_API_KEY_2;

  it('retries string booleans instead of accepting a false match as truthy', async () => {
    process.env.GEMINI_API_KEY = 'dummy';
    delete process.env.GEMINI_API_KEYS;
    _resetGeminiKeyPoolForTests();
    const analysis = {
      is_facebook_ui: true, is_same_post: false, has_liked: false, has_commented: false, has_shared: false,
    };
    const reply = (value: unknown) => Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }],
    });
    const request = vi.fn()
      .mockResolvedValueOnce(reply({ ...analysis, is_same_post: 'false', has_liked: 'false' }))
      .mockResolvedValueOnce(reply(analysis));
    vi.stubGlobal('fetch', request);
    const result = await analyzeProofAgainstSample({
      sampleJpeg: Buffer.from('sample'), proofJpeg: Buffer.from('proof'), postType: 'image', referenceText: 'caption',
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject(analysis);
  });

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

    const db = new Database(':memory:');
    initTaskproofTables(db);
    vi.spyOn(store, 'peekDatabase').mockReturnValue(db);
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
            usageMetadata: calledUrls.length <= 4 ? { totalTokenCount: 123 } : undefined,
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

    await analyzeSamplePost(Buffer.from('fake-jpeg'), 'another-model');
    expect(db.prepare('SELECT * FROM gemini_usage ORDER BY calls DESC').all()).toEqual([
      { model: expect.any(String), calls: 2, tokens: 246, missing: 0 },
      { model: 'another-model', calls: 1, tokens: 0, missing: 1 },
    ]);
    db.close();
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
    expect((caught as GeminiQuotaExhaustedError).alertSentence).toContain('hết hạn mức');
    expect((caught as GeminiQuotaExhaustedError).alertSentence).not.toContain('AIzaFirst1111');

    // Now simulate all keys rejected with 401
    _resetGeminiKeyPoolForTests();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    await expect(analyzeSamplePost(Buffer.from('fake-jpeg'))).rejects.toBeInstanceOf(GeminiConfigError);
  });

  it('keeps Google\'s 401 sentence and drops the raw key', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSySECRETKEY1234567890';
    delete process.env.GEMINI_API_KEYS;
    _resetGeminiKeyPoolForTests();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: { message: 'API key not valid. Please pass a valid API key.' },
            }),
            { status: 403 }
          )
      )
    );
    await expect(analyzeSamplePost(Buffer.from('fake-jpeg'))).rejects.toMatchObject({
      alertSentence: expect.stringContaining('API key not valid. Please pass a valid API key.'),
    });
    try {
      await analyzeSamplePost(Buffer.from('fake-jpeg'));
    } catch (err) {
      expect(err).toBeInstanceOf(GeminiConfigError);
      expect((err as GeminiConfigError).alertSentence).toContain(
        'Key AIza...7890 bị từ chối (HTTP 403): API key not valid. Please pass a valid API key.'
      );
      expect((err as GeminiConfigError).alertSentence).not.toContain('AIzaSySECRETKEY1234567890');
    }
  });

  it('keeps a stable dedupKey across ticking 429 cooldowns', async () => {
    process.env.GEMINI_API_KEY = 'AIzaRateKey1111';
    delete process.env.GEMINI_API_KEYS;
    _resetGeminiKeyPoolForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T10:00:00Z'));

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              error: {
                message: 'Quota exceeded for metric.',
                details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3600s' }],
              },
            }),
            { status: 429 }
          )
        )
      );

      let firstErr: unknown;
      try {
        await analyzeSamplePost(Buffer.from('fake-jpeg'));
      } catch (err) {
        firstErr = err;
      }
      vi.advanceTimersByTime(5_000);
      let secondErr: unknown;
      try {
        await analyzeSamplePost(Buffer.from('fake-jpeg'));
      } catch (err) {
        secondErr = err;
      }

      const firstNotice = geminiFailureNotice(firstErr);
      const secondNotice = geminiFailureNotice(secondErr);
      expect(firstNotice?.sentence).toContain('3600s');
      expect(secondNotice?.sentence).toContain('3595s');
      expect(firstNotice?.dedupKey).toBe('Mọi Gemini key đều hết hạn mức. Quota exceeded for metric.');
      expect(secondNotice?.dedupKey).toBe(firstNotice?.dedupKey);
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits thinkingConfig on Gemini requests and refines left_icon on required original_post likes', async () => {
    process.env.GEMINI_API_KEY = 'AIzaOnlyKey1111';
    delete process.env.GEMINI_API_KEYS;
    _resetGeminiKeyPoolForTests();

    const payloads: Array<{
      contents?: Array<{ parts?: Array<{ inlineData?: unknown; text?: string }> }>;
      generationConfig?: Record<string, unknown>;
    }> = [];
    const responses: Array<Record<string, unknown>> = [
      { page_name: 'Tuổi Trẻ', caption_excerpt: 'Hello', is_video_post: true },
      // False negative rescue: Call #1 says gray-outline, Call #2 says solid-blue
      {
        detected_page_name: 'Tuổi Trẻ',
        screen_type: 'original_post',
        left_icon: 'gray-outline',
        matched_commenter: '',
        is_facebook_ui: true,
        is_same_post: true,
        has_liked: false,
        has_commented: false,
        has_shared: false,
        confidence: 1,
        reject_reason: '',
      },
      { icon_interior: 'solid blue filled thumb', left_icon: 'solid-blue' },
      // False positive fix: Call #1 says solid-blue, Call #2 says gray-outline
      {
        detected_page_name: 'Tuổi Trẻ',
        screen_type: 'original_post',
        left_icon: 'solid-blue',
        matched_commenter: '',
        is_facebook_ui: true,
        is_same_post: true,
        has_liked: true,
        has_commented: false,
        has_shared: false,
        confidence: 1,
        reject_reason: '',
      },
      { icon_interior: 'hollow gray outline thumb', left_icon: 'gray-outline' },
      // Skipped when shared_post
      {
        detected_page_name: 'Tuổi Trẻ',
        screen_type: 'shared_post',
        left_icon: 'not-visible',
        matched_commenter: '',
        is_facebook_ui: true,
        is_same_post: true,
        has_liked: false,
        has_commented: false,
        has_shared: true,
        confidence: 1,
        reject_reason: '',
      },
      // Skipped when is_same_post is false
      {
        detected_page_name: 'Other Page',
        screen_type: 'original_post',
        left_icon: 'gray-outline',
        matched_commenter: '',
        is_facebook_ui: true,
        is_same_post: false,
        has_liked: false,
        has_commented: false,
        has_shared: false,
        confidence: 0.9,
        reject_reason: 'Khác trang',
      },
      // Skipped when requiredActions excludes 'like'
      {
        detected_page_name: 'Tuổi Trẻ',
        screen_type: 'original_post',
        left_icon: 'gray-outline',
        matched_commenter: 'An',
        is_facebook_ui: true,
        is_same_post: true,
        has_liked: false,
        has_commented: true,
        has_shared: false,
        confidence: 1,
        reject_reason: '',
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as (typeof payloads)[number];
        payloads.push(body);
        const next = responses.shift();
        if (!next) throw new Error('unexpected extra fetch call');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }],
          }),
          { status: 200 }
        );
      })
    );

    const meta = await analyzeSamplePost(Buffer.from('fake-sample'));
    expect(meta).toEqual({ page_name: 'Tuổi Trẻ', caption_excerpt: 'Hello', is_video_post: true });
    expect(payloads).toHaveLength(1);
    expect(payloads[0].generationConfig).toEqual({
      temperature: 0,
      responseMimeType: 'application/json',
    });
    expect(payloads[0].generationConfig?.thinkingConfig).toBeUndefined();

    const baseArgs = {
      sampleJpeg: Buffer.from('sample'),
      proofJpeg: Buffer.from('proof'),
      postType: 'image' as const,
      referenceText: 'Hello',
      expectedPageName: 'Tuổi Trẻ',
    };

    const rescued = await analyzeProofAgainstSample(baseArgs);
    expect(rescued.left_icon).toBe('solid-blue');
    expect(rescued.has_liked).toBe(true);
    expect(payloads).toHaveLength(3);
    const secondCallParts = payloads[2].contents?.[0]?.parts ?? [];
    expect(secondCallParts.filter((p) => p.inlineData)).toHaveLength(1);
    expect(secondCallParts.some((p) => p.text?.includes('INTERIOR fill'))).toBe(true);

    const corrected = await analyzeProofAgainstSample({ ...baseArgs, requiredActions: ['like', 'share'] });
    expect(corrected.left_icon).toBe('gray-outline');
    expect(corrected.has_liked).toBe(false);
    expect(payloads).toHaveLength(5);

    const shared = await analyzeProofAgainstSample(baseArgs);
    expect(shared.has_shared).toBe(true);
    expect(payloads).toHaveLength(6);

    const differentPost = await analyzeProofAgainstSample(baseArgs);
    expect(differentPost.is_same_post).toBe(false);
    expect(payloads).toHaveLength(7);

    const commentOnly = await analyzeProofAgainstSample({ ...baseArgs, requiredActions: ['cmt'] });
    expect(commentOnly.has_commented).toBe(true);
    expect(payloads).toHaveLength(8);
  });

  it('round-robins healthy keys across concurrent calls and enforces max 2 active Gemini slots', async () => {
    const env = { GEMINI_API_KEYS: 'k1,k2,k3' };
    const pool = new GeminiKeyPool();
    expect(pool.acquireKey(1_000, env).key).toBe('k1');
    expect(pool.acquireKey(1_000, env).key).toBe('k2');
    expect(pool.acquireKey(1_000, env).key).toBe('k3');
    expect(pool.acquireKey(1_000, env).key).toBe('k1');

    process.env.GEMINI_API_KEYS = 'AIzaRound1111,AIzaRound2222,AIzaRound3333';
    delete process.env.GEMINI_API_KEY;
    _resetGeminiKeyPoolForTests();

    let inFlight = 0;
    let maxInFlight = 0;
    const seenKeys: string[] = [];
    const resolvers: Array<() => void> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const keyMatch = /[?&]key=([^&]+)/.exec(url);
        if (keyMatch) seenKeys.push(decodeURIComponent(keyMatch[1]));
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => resolvers.push(resolve));
        inFlight -= 1;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        page_name: 'Page',
                        caption_excerpt: 'Cap',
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

    const p1 = analyzeSamplePost(Buffer.from('a'));
    const p2 = analyzeSamplePost(Buffer.from('b'));
    const p3 = analyzeSamplePost(Buffer.from('c'));
    const p4 = analyzeSamplePost(Buffer.from('d'));

    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(maxInFlight).toBe(2);

    resolvers.shift()?.();
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(maxInFlight).toBe(2);

    while (resolvers.length > 0 || seenKeys.length < 4) {
      resolvers.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all([p1, p2, p3, p4]);
    expect(maxInFlight).toBe(2);
    expect(seenKeys).toEqual(['AIzaRound1111', 'AIzaRound2222', 'AIzaRound3333', 'AIzaRound1111']);
  });
});
