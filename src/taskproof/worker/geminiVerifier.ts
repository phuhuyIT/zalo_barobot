/**
 * Gemini Vision cho ảnh mẫu và ảnh nộp. Tối đa 2 request cùng lúc.
 * Thiếu GEMINI_API_KEY thì ném lỗi — caller không claim tin để thử lại.
 */

import fs from 'node:fs/promises';
import sharp from 'sharp';
import { peekDatabase } from '../../store';
import { getTaskproofSetting } from '../records/settings';
import { peekWorkerDatabase } from '../records/store';
import { configureSharpLimits } from '../sharpConfig';
import {
  formatKeyRejections,
  googleErrorMessage,
  JobFailureNotice,
  sanitizeAlertSentence,
  withGoogleSentence,
} from '../geminiAlertText';
import {
  defaultGeminiKeyPool,
  getGeminiApiKeys,
  maskGeminiKey,
  parseGeminiRateLimit,
} from './geminiKeyPool';
import { buildLikeCheckPrompt, buildProofPrompt } from './proofPrompt';

configureSharpLimits();

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export function resolveGeminiModel(override?: string): string {
  const explicit = (override || '').trim();
  if (explicit) return explicit;
  const db = peekWorkerDatabase() ?? peekDatabase();
  if (!db) return DEFAULT_GEMINI_MODEL;
  return getTaskproofSetting('gemini_model', db) || DEFAULT_GEMINI_MODEL;
}
const VALID_LEFT_ICONS = new Set(['solid-blue', 'solid-red', 'gray-outline', 'not-visible']);
const GEMINI_FETCH_TIMEOUT_MS = 30_000;
/** Một JPEG 768px. Trần để task đã đóng không giữ buffer mãi trên Railway 512MB. */
const SAMPLE_CACHE_MAX = 32;
const sampleJpegCache = new Map<string, { jpeg: Buffer; version: string }>();

export class GeminiTransientError extends Error {
  readonly alertSentence: string;
  readonly alertDedupKey?: string;
  constructor(message: string, alertSentence?: string, alertDedupKey?: string) {
    super(message);
    this.name = 'GeminiTransientError';
    this.alertSentence = alertSentence ?? message;
    this.alertDedupKey = alertDedupKey;
  }
}

/** Thiếu key: không claim, và không ngủ retry. */
export class GeminiConfigError extends GeminiTransientError {
  constructor(message: string, alertSentence?: string, alertDedupKey?: string) {
    super(message, alertSentence, alertDedupKey);
    this.name = 'GeminiConfigError';
  }
}

export class GeminiPermanentError extends Error {
  readonly alertSentence: string;
  readonly alertDedupKey?: string;
  constructor(message: string, alertSentence?: string, alertDedupKey?: string) {
    super(message);
    this.name = 'GeminiPermanentError';
    this.alertSentence = alertSentence ?? message;
    this.alertDedupKey = alertDedupKey;
  }
}

export class GeminiQuotaExhaustedError extends GeminiTransientError {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs: number, alertSentence?: string, alertDedupKey?: string) {
    super(message, alertSentence, alertDedupKey);
    this.name = 'GeminiQuotaExhaustedError';
    this.retryAfterMs = retryAfterMs;
  }
}

const MISSING_KEY_SENTENCE = 'Chưa có GEMINI_API_KEY.';

/** Câu gửi Zalo cho lỗi Gemini. Ảnh đã chấm xong thì null. */
export function geminiFailureNotice(err: unknown): JobFailureNotice | null {
  if (!(err instanceof GeminiTransientError) && !(err instanceof GeminiPermanentError)) return null;
  const sentence = sanitizeAlertSentence(err.alertSentence || err.message);
  if (!sentence) return null;
  const dedupKey = err.alertDedupKey ? sanitizeAlertSentence(err.alertDedupKey) : '';
  return dedupKey ? { kind: 'gemini', sentence, dedupKey } : { kind: 'gemini', sentence };
}

export function isTransientGeminiError(err: unknown): err is GeminiTransientError {
  return err instanceof GeminiTransientError;
}

export function isPermanentGeminiError(err: unknown): err is GeminiPermanentError {
  return err instanceof GeminiPermanentError;
}

let active = 0;
const waiters: Array<() => void> = [];

async function withGeminiSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (active >= 2) {
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  }
}

export function geminiApiKey(): string {
  return defaultGeminiKeyPool.peekConfiguredKey();
}

export function _resetGeminiKeyPoolForTests(): void {
  defaultGeminiKeyPool.reset();
}

const sampleInFlight = new Map<string, { load: Promise<Buffer>; version: string }>();
const sampleGeneration = new Map<string, number>();

export function evictSampleCache(taskId: string): void {
  sampleJpegCache.delete(taskId);
  sampleInFlight.delete(taskId);
  sampleGeneration.set(taskId, (sampleGeneration.get(taskId) || 0) + 1);
}

/** Giữ ảnh mẫu của task còn collecting hoặc overdue. Task đóng / hủy bị xóa. */
export function sweepSampleCache(activeTaskIds: ReadonlySet<string>): void {
  for (const taskId of sampleJpegCache.keys()) {
    if (!activeTaskIds.has(taskId)) sampleJpegCache.delete(taskId);
  }
  for (const taskId of sampleGeneration.keys()) {
    if (!activeTaskIds.has(taskId)) sampleGeneration.delete(taskId);
  }
}

function rememberSample(taskId: string, jpeg: Buffer, generation: number, version: string): void {
  if ((sampleGeneration.get(taskId) || 0) !== generation) return;
  sampleJpegCache.delete(taskId);
  sampleJpegCache.set(taskId, { jpeg, version });
  while (sampleJpegCache.size > SAMPLE_CACHE_MAX) {
    const oldest = sampleJpegCache.keys().next().value;
    if (!oldest) break;
    sampleJpegCache.delete(oldest);
  }
}

export async function getCompressedSample(
  taskId: string,
  sampleStoredPath: string,
  version = sampleStoredPath
): Promise<Buffer> {
  const cached = sampleJpegCache.get(taskId);
  if (cached?.version === version) {
    sampleJpegCache.delete(taskId);
    sampleJpegCache.set(taskId, cached);
    return cached.jpeg;
  }
  const existing = sampleInFlight.get(taskId);
  if (existing?.version === version) return existing.load;
  if (existing || cached) evictSampleCache(taskId);
  const generation = sampleGeneration.get(taskId) || 0;
  const load = (async () => {
    const rawBuffer = await fs.readFile(sampleStoredPath);
    const compressed = await sharp(rawBuffer, { failOn: 'none', animated: false })
      .rotate()
      .resize({ width: 768, withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();
    rememberSample(taskId, compressed, generation, version);
    return compressed;
  })();
  sampleInFlight.set(taskId, { load, version });
  try {
    return await load;
  } finally {
    if (sampleInFlight.get(taskId)?.load === load) sampleInFlight.delete(taskId);
  }
}

export interface ProofAnalysis {
  is_facebook_ui: boolean;
  is_same_post: boolean;
  has_liked: boolean;
  has_commented: boolean;
  has_shared: boolean;
  confidence: number;
  reject_reason: string;
  left_icon?: string;
  detected_page_name?: string;
  sharer_name?: string;
  screen_type?: string;
  matched_commenter?: string;
}

export interface SamplePostMeta {
  page_name: string;
  caption_excerpt: string;
  is_video_post: boolean;
}

function normalizePageText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** Khớp tên Page đầy đủ hoặc dạng bị cắt gọn bằng dấu "...". */
export function isPageNameMatch(detected: string, expected: string): boolean {
  const det = normalizePageText(detected);
  const exp = normalizePageText(expected);
  if (!det || !exp) return false;
  if (det === exp) return true;
  if (det.endsWith('...') || det.endsWith('…')) {
    const prefix = det.replace(/[.…]+$/, '').trim();
    return prefix.length >= 8 && exp.startsWith(prefix);
  }
  return false;
}

/** Chuẩn hóa cờ trả về từ Gemini để tránh mâu thuẫn nội tại giữa screen_type, left_icon, matched_commenter, has_shared, has_liked, has_commented. */
export function normalizeProofAnalysis(parsed: Partial<ProofAnalysis>): ProofAnalysis {
  const leftIcon = typeof parsed.left_icon === 'string' ? parsed.left_icon.trim().toLowerCase() : '';
  const detectedPageName =
    typeof parsed.detected_page_name === 'string' ? parsed.detected_page_name.trim() : '';
  const sharerName = typeof parsed.sharer_name === 'string' ? parsed.sharer_name.trim() : '';
  let screenType =
    typeof parsed.screen_type === 'string' ? parsed.screen_type.trim().toLowerCase() : '';
  if (
    screenType === 'shared_post' &&
    sharerName &&
    detectedPageName &&
    (isPageNameMatch(sharerName, detectedPageName) || isPageNameMatch(detectedPageName, sharerName))
  ) {
    screenType = 'original_post';
  }
  const matchedCommenter =
    typeof parsed.matched_commenter === 'string' ? parsed.matched_commenter.trim() : '';
  const isSamePost = parsed.is_same_post === true;

  let hasShared: boolean;
  if (screenType === 'shared_post') {
    hasShared = isSamePost;
  } else if (screenType === 'original_post' || screenType === 'other') {
    hasShared = false;
  } else {
    hasShared = parsed.has_shared === true;
  }

  let hasLiked: boolean;
  if (hasShared || screenType === 'shared_post' || screenType === 'other') {
    hasLiked = false;
  } else if (leftIcon === 'solid-blue' || leftIcon === 'solid-red') {
    hasLiked = true;
  } else if (leftIcon === 'gray-outline' || leftIcon === 'not-visible') {
    hasLiked = false;
  } else {
    hasLiked = parsed.has_liked === true;
  }

  let hasCommented: boolean;
  if (hasShared || screenType === 'shared_post' || screenType === 'other') {
    hasCommented = false;
  } else if (typeof parsed.matched_commenter === 'string') {
    hasCommented = matchedCommenter.length > 0;
  } else {
    hasCommented = parsed.has_commented === true;
  }

  const isFacebookUi =
    parsed.is_facebook_ui === true || (isSamePost && (hasLiked || hasCommented || hasShared));

  return {
    is_facebook_ui: isFacebookUi,
    is_same_post: isSamePost,
    has_liked: hasLiked,
    has_commented: hasCommented,
    has_shared: hasShared,
    confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
    reject_reason: String(parsed.reject_reason || ''),
    ...(leftIcon ? { left_icon: leftIcon } : {}),
    ...(detectedPageName ? { detected_page_name: detectedPageName } : {}),
    ...(sharerName ? { sharer_name: sharerName } : {}),
    ...(screenType ? { screen_type: screenType } : {}),
    ...(matchedCommenter ? { matched_commenter: matchedCommenter } : {}),
  };
}

async function callWithRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (
        err instanceof GeminiConfigError ||
        (err instanceof GeminiQuotaExhaustedError && err.retryAfterMs > 10_000) ||
        !(err instanceof GeminiTransientError) ||
        attempt > maxRetries
      ) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
}

function quotaAlert(retryAfterMs: number, google: string): string {
  return withGoogleSentence(
    `Mọi Gemini key đều hết hạn mức (thử lại sau ${Math.ceil(retryAfterMs / 1000)}s).`,
    google
  );
}

function quotaDedupKey(google: string): string {
  return withGoogleSentence('Mọi Gemini key đều hết hạn mức.', google);
}

async function generateJson(parts: unknown[], modelOverride?: string): Promise<unknown> {
  const configuredCount = getGeminiApiKeys().length;
  if (configuredCount === 0) throw new GeminiConfigError('GEMINI_API_KEY missing', MISSING_KEY_SENTENCE);
  const model = resolveGeminiModel(modelOverride);

  return withGeminiSlot(async () => {
    let lastQuotaGoogle = '';
    for (let keyAttempt = 0; keyAttempt < configuredCount; keyAttempt += 1) {
      const acquired = defaultGeminiKeyPool.acquireKey();
      if (acquired.key === null) {
        if (acquired.reason === 'missing') {
          throw new GeminiConfigError('GEMINI_API_KEY missing', MISSING_KEY_SENTENCE);
        }
        if (acquired.reason === 'disabled') {
          throw new GeminiConfigError(
            'all GEMINI_API_KEY entries rejected (401/403)',
            formatKeyRejections(defaultGeminiKeyPool.getKeyRejections())
          );
        }
        const retryAfterMs = acquired.retryAfterMs ?? 60_000;
        const quotaGoogle = lastQuotaGoogle || defaultGeminiKeyPool.getLastQuotaMessage();
        throw new GeminiQuotaExhaustedError(
          `gemini all keys rate-limited (retry in ${Math.ceil(retryAfterMs / 1000)}s)`,
          retryAfterMs,
          quotaAlert(retryAfterMs, quotaGoogle),
          quotaDedupKey(quotaGoogle)
        );
      }

      let response: Response;
      try {
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(acquired.key)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: {
                temperature: 0,
                responseMimeType: 'application/json',
              },
            }),
            signal: AbortSignal.timeout(GEMINI_FETCH_TIMEOUT_MS),
          }
        );
      } catch {
        throw new GeminiTransientError('gemini network', 'Gemini không phản hồi (lỗi mạng).');
      }

      if (response.status === 429) {
        const bodyText = await response.text().catch(() => '');
        const google = googleErrorMessage(bodyText);
        if (google) lastQuotaGoogle = google;
        const { cooldownMs } = parseGeminiRateLimit(bodyText, response.headers.get('retry-after'));
        defaultGeminiKeyPool.markRateLimited(acquired.key, cooldownMs, Date.now(), process.env, google);
        console.warn(
          `[TaskProof] Gemini key ${maskGeminiKey(acquired.key)} chạm giới hạn 429 (chờ ${Math.ceil(cooldownMs / 1000)}s), xoay sang key khác.`
        );
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        const bodyText = await response.text().catch(() => '');
        defaultGeminiKeyPool.markInvalid(acquired.key, process.env, {
          status: response.status,
          google: googleErrorMessage(bodyText),
        });
        console.warn(
          `[TaskProof] Gemini key ${maskGeminiKey(acquired.key)} bị từ chối (${response.status}), xoay sang key khác.`
        );
        continue;
      }

      if (!response.ok) {
        const status = response.status;
        const bodyText = await response.text().catch(() => '');
        const sentence = withGoogleSentence(`Gemini HTTP ${status}.`, googleErrorMessage(bodyText));
        if (status >= 500) throw new GeminiTransientError(`gemini http ${status}`, sentence);
        if (status === 404) throw new GeminiConfigError(`gemini http ${status}`, sentence);
        throw new GeminiPermanentError(`gemini http ${status}`, sentence);
      }

      const body = (await response.json()) as {
        usageMetadata?: { totalTokenCount?: number };
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const db = peekWorkerDatabase() ?? peekDatabase();
      if (db) {
        const tokens = body.usageMetadata?.totalTokenCount;
        const known = typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0;
        try {
          db.prepare(
            `INSERT INTO gemini_usage (model, calls, tokens, missing) VALUES (?, 1, ?, ?)
             ON CONFLICT(model) DO UPDATE SET
               calls = calls + 1,
               tokens = tokens + excluded.tokens,
               missing = missing + excluded.missing`
          ).run(model, known ? tokens : 0, known ? 0 : 1);
        } catch (error) {
          console.warn('[TaskProof] Không lưu được thống kê Gemini', error);
        }
      }
      const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new GeminiTransientError('gemini empty', 'Gemini trả về rỗng.');
      try {
        const parsed = JSON.parse(text) as unknown;
        defaultGeminiKeyPool.clearLastQuotaMessage();
        return parsed;
      } catch {
        throw new GeminiTransientError('gemini json', 'Gemini trả về JSON không đọc được.');
      }
    }

    const postLoop = defaultGeminiKeyPool.acquireKey();
    if (postLoop.key === null && postLoop.reason === 'disabled') {
      throw new GeminiConfigError(
        'all GEMINI_API_KEY entries rejected (401/403)',
        formatKeyRejections(defaultGeminiKeyPool.getKeyRejections())
      );
    }
    const retryAfterMs = postLoop.key === null ? (postLoop.retryAfterMs ?? 60_000) : 60_000;
    const quotaGoogle = lastQuotaGoogle || defaultGeminiKeyPool.getLastQuotaMessage();
    throw new GeminiQuotaExhaustedError(
      `gemini all keys rate-limited (retry in ${Math.ceil(retryAfterMs / 1000)}s)`,
      retryAfterMs,
      quotaAlert(retryAfterMs, quotaGoogle),
      quotaDedupKey(quotaGoogle)
    );
  });
}

function jpegPart(buf: Buffer): { inlineData: { mimeType: string; data: string } } {
  return { inlineData: { mimeType: 'image/jpeg', data: buf.toString('base64') } };
}

export async function analyzeSamplePost(sampleJpeg: Buffer, model?: string): Promise<SamplePostMeta> {
  return callWithRetry(async () => {
    const parsed = (await generateJson(
      [
        jpegPart(sampleJpeg),
        {
          text: 'Extract the Facebook Page/Author name, first 150 chars of caption, and whether this post is a video/Reels post. Return JSON {"page_name":"","caption_excerpt":"","is_video_post":false}.',
        },
      ],
      model
    )) as Partial<SamplePostMeta>;
    if (typeof parsed?.is_video_post !== 'boolean') {
      throw new GeminiTransientError('gemini json', 'Gemini trả về loại bài không hợp lệ.');
    }
    return {
      page_name: String(parsed.page_name || ''),
      caption_excerpt: String(parsed.caption_excerpt || ''),
      is_video_post: parsed.is_video_post === true,
    };
  });
}

async function verifyLikeButton(proofJpeg: Buffer, model?: string): Promise<string> {
  return callWithRetry(async () => {
    const parsed = (await generateJson(
      [jpegPart(proofJpeg), { text: buildLikeCheckPrompt() }],
      model
    )) as { left_icon?: unknown };
    return String(parsed?.left_icon || '')
      .trim()
      .toLowerCase();
  });
}

export async function analyzeProofAgainstSample(params: {
  sampleJpeg: Buffer;
  proofJpeg: Buffer;
  postType: 'image' | 'video';
  referenceText: string;
  requiredActions?: Array<'like' | 'cmt' | 'share'>;
  expectedPageName?: string;
  senderName?: string;
  model?: string;
}): Promise<ProofAnalysis> {
  const prompt = buildProofPrompt(params);

  const normalized = await callWithRetry(async () => {
    const parsed = (await generateJson(
      [jpegPart(params.sampleJpeg), jpegPart(params.proofJpeg), { text: prompt }],
      params.model
    )) as Partial<ProofAnalysis>;
    for (const field of ['is_facebook_ui', 'is_same_post', 'has_liked', 'has_commented', 'has_shared'] as const) {
      if (typeof parsed?.[field] !== 'boolean') {
        throw new GeminiTransientError('gemini json', `Gemini trả về ${field} không hợp lệ.`);
      }
    }
    return normalizeProofAnalysis(parsed);
  });

  const needLike = !params.requiredActions || params.requiredActions.includes('like');
  if (
    needLike &&
    normalized.is_facebook_ui &&
    normalized.is_same_post &&
    normalized.screen_type === 'original_post'
  ) {
    const refinedIcon = await verifyLikeButton(params.proofJpeg, params.model);
    if (VALID_LEFT_ICONS.has(refinedIcon)) {
      return normalizeProofAnalysis({
        ...normalized,
        left_icon: refinedIcon,
      });
    }
  }
  return normalized;
}
