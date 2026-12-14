/**
 * Pool xoay vòng Gemini API key khi một key chạm giới hạn (429) hoặc bị từ chối (401/403).
 * Hỗ trợ GEMINI_API_KEYS (phân tách bằng dấu phẩy / khoảng trắng / xuống dòng),
 * GEMINI_API_KEY, và GEMINI_API_KEY_1, GEMINI_API_KEY_2, ...
 */

export type KeyAcquireResult =
  | { key: string; index: number; total: number }
  | { key: null; reason: 'missing' | 'disabled' | 'cooldown'; retryAfterMs: number | null };

export interface GeminiKeyRejection {
  mask: string;
  status: number;
  google: string;
}

const DEFAULT_RPM_COOLDOWN_MS = 60_000;
const DEFAULT_DAILY_COOLDOWN_MS = 60 * 60 * 1000;

function splitKeyTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Đọc và loại bỏ trùng lặp các Gemini API key từ biến môi trường. */
export function getGeminiApiKeys(env: Record<string, string | undefined> = process.env): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();
  const push = (token: string) => {
    if (!token || seen.has(token)) return;
    seen.add(token);
    collected.push(token);
  };

  for (const token of splitKeyTokens(env.GEMINI_API_KEYS)) push(token);
  for (const token of splitKeyTokens(env.GEMINI_API_KEY)) push(token);

  const numbered = Object.keys(env)
    .map((name) => {
      const match = /^GEMINI_API_KEY_(\d+)$/.exec(name);
      return match ? { name, order: Number(match[1]) } : null;
    })
    .filter((entry): entry is { name: string; order: number } => entry !== null)
    .sort((a, b) => a.order - b.order);

  for (const entry of numbered) {
    for (const token of splitKeyTokens(env[entry.name])) push(token);
  }

  return collected;
}

/** Ẩn phần giữa của key khi ghi log. */
export function maskGeminiKey(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function parseDurationToMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed) * 1000);
  }
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  const hours = Number(match[1] || 0);
  const mins = Number(match[2] || 0);
  const secs = Number(match[3] || 0);
  return Math.ceil((hours * 3600 + mins * 60 + secs) * 1000);
}

/** Đọc thời gian chờ hồi quota từ header Retry-After hoặc JSON lỗi của Gemini API. */
export function parseGeminiRateLimit(
  errorBodyText?: string,
  retryAfterHeader?: string | null
): { cooldownMs: number; isDailyQuota: boolean } {
  let cooldownMs: number | null = null;
  let isDailyQuota = false;

  if (retryAfterHeader) {
    const parsedHeader = parseDurationToMs(retryAfterHeader);
    if (parsedHeader !== null && parsedHeader > 0) cooldownMs = parsedHeader;
  }

  if (errorBodyText) {
    try {
      const parsed = JSON.parse(errorBodyText) as {
        error?: {
          message?: string;
          details?: Array<{
            '@type'?: string;
            retryDelay?: string;
            violations?: Array<{ quotaId?: string; quotaMetric?: string; description?: string }>;
          }>;
        };
      };
      const details = parsed.error?.details || [];
      for (const detail of details) {
        const type = detail['@type'] || '';
        if (type.endsWith('RetryInfo') && typeof detail.retryDelay === 'string') {
          const parsedDelay = parseDurationToMs(detail.retryDelay);
          if (parsedDelay !== null && parsedDelay > 0) cooldownMs = parsedDelay;
        }
        if (type.endsWith('QuotaFailure') && Array.isArray(detail.violations)) {
          for (const v of detail.violations) {
            const text = `${v.quotaId || ''} ${v.quotaMetric || ''} ${v.description || ''}`;
            if (/perday|per day/i.test(text)) isDailyQuota = true;
          }
        }
      }
      const msg = parsed.error?.message || '';
      if (/per day/i.test(msg)) isDailyQuota = true;
      if (cooldownMs === null) {
        const inlineMatch = /retry in\s+([0-9hms.]+)/i.exec(msg);
        if (inlineMatch) {
          const parsedInline = parseDurationToMs(inlineMatch[1]);
          if (parsedInline !== null && parsedInline > 0) cooldownMs = parsedInline;
        }
      }
    } catch {
      if (/per day|perday/i.test(errorBodyText)) isDailyQuota = true;
    }
  }

  if (cooldownMs === null) {
    cooldownMs = isDailyQuota ? DEFAULT_DAILY_COOLDOWN_MS : DEFAULT_RPM_COOLDOWN_MS;
  }

  return { cooldownMs, isDailyQuota };
}

export class GeminiKeyPool {
  private cooldownUntil = new Map<string, number>();
  private disabledKeys = new Set<string>();
  private keyRejections = new Map<string, GeminiKeyRejection>();
  private lastQuotaMessage = '';
  private cursor = 0;

  /** Trả về một key hợp lệ để kiểm tra cấu hình (không kích hoạt xoay). */
  peekConfiguredKey(env: Record<string, string | undefined> = process.env): string {
    const keys = getGeminiApiKeys(env);
    if (keys.length === 0) return '';
    const active = keys.find((k) => !this.disabledKeys.has(k));
    return active ?? keys[0];
  }

  /** Lấy key đang hoạt động; bỏ qua các key đang trong thời gian chờ hồi quota hoặc bị vô hiệu hóa. */
  acquireKey(
    now = Date.now(),
    env: Record<string, string | undefined> = process.env
  ): KeyAcquireResult {
    const keys = getGeminiApiKeys(env);
    if (keys.length === 0) {
      return { key: null, reason: 'missing', retryAfterMs: null };
    }

    const start = this.cursor % keys.length;
    let minWaitMs = Number.POSITIVE_INFINITY;
    let hasNonDisabled = false;

    for (let offset = 0; offset < keys.length; offset += 1) {
      const idx = (start + offset) % keys.length;
      const key = keys[idx];
      if (this.disabledKeys.has(key)) continue;
      hasNonDisabled = true;

      const until = this.cooldownUntil.get(key) ?? 0;
      if (until <= now) {
        this.cooldownUntil.delete(key);
        this.cursor = (idx + 1) % keys.length;
        return { key, index: idx, total: keys.length };
      }

      const waitMs = until - now;
      if (waitMs < minWaitMs) minWaitMs = waitMs;
    }

    if (!hasNonDisabled) {
      return { key: null, reason: 'disabled', retryAfterMs: null };
    }

    return {
      key: null,
      reason: 'cooldown',
      retryAfterMs: Number.isFinite(minWaitMs) ? Math.max(0, minWaitMs) : DEFAULT_RPM_COOLDOWN_MS,
    };
  }

  /** Đánh dấu key vừa chạm giới hạn (429) và đẩy con trỏ sang key kế tiếp. */
  markRateLimited(
    key: string,
    cooldownMs: number,
    now = Date.now(),
    env: Record<string, string | undefined> = process.env,
    googleMessage?: string
  ): void {
    this.cooldownUntil.set(key, now + Math.max(1000, cooldownMs));
    if (googleMessage) this.lastQuotaMessage = googleMessage;
    this.advancePast(key, env);
  }

  /** Đánh dấu key bị lỗi xác thực/quyền (401/403) và đẩy con trỏ sang key kế tiếp. */
  markInvalid(
    key: string,
    env: Record<string, string | undefined> = process.env,
    rejection?: { status: number; google: string }
  ): void {
    this.disabledKeys.add(key);
    if (rejection) {
      this.keyRejections.set(key, {
        mask: maskGeminiKey(key),
        status: rejection.status,
        google: rejection.google,
      });
    }
    this.advancePast(key, env);
  }

  getKeyRejections(): GeminiKeyRejection[] {
    return [...this.keyRejections.values()];
  }

  getLastQuotaMessage(): string {
    return this.lastQuotaMessage;
  }

  clearLastQuotaMessage(): void {
    this.lastQuotaMessage = '';
  }

  private advancePast(key: string, env: Record<string, string | undefined>): void {
    const keys = getGeminiApiKeys(env);
    if (keys.length === 0) {
      this.cursor = 0;
      return;
    }
    const idx = keys.indexOf(key);
    if (idx >= 0) {
      this.cursor = (idx + 1) % keys.length;
    } else {
      this.cursor = (this.cursor + 1) % keys.length;
    }
  }

  reset(): void {
    this.cooldownUntil.clear();
    this.disabledKeys.clear();
    this.keyRejections.clear();
    this.lastQuotaMessage = '';
    this.cursor = 0;
  }
}

export const defaultGeminiKeyPool = new GeminiKeyPool();
