/**
 * Câu Zalo khi một việc chấm minh chứng đã dừng.
 * Không chứa API key. Im khi câu lỗi không đổi, cho đến khi lần gọi cùng loại thành công.
 */

export const MAX_LIVE_RETRIES = 2;
export const MAX_LIVE_RETRY_DELAY_MS = 120_000;

export type JobFailureKind = 'gemini' | 'download';

export interface JobFailureNotice {
  kind: JobFailureKind;
  sentence: string;
}

export const DOWNLOAD_FAILURE_NOTICE: JobFailureNotice = {
  kind: 'download',
  sentence: 'Không tải được ảnh minh chứng từ Zalo.',
};

const API_KEY_RE = /AIza[0-9A-Za-z_-]{8,}/g;

/** Bỏ ký tự điều khiển và mọi Gemini API key còn sót trong câu. */
export function sanitizeAlertSentence(sentence: string): string {
  const cleaned = sentence
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
  return cleaned.replace(API_KEY_RE, (match) => maskKeptTail(match)).slice(0, 500);
}

function maskKeptTail(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

/** Lấy error.message của Gemini. Body không phải JSON ngắn thì bỏ. */
export function googleErrorMessage(bodyText: string): string {
  const sliced = bodyText.slice(0, 2000);
  let message = '';
  try {
    const parsed = JSON.parse(sliced) as { error?: { message?: string } };
    message = typeof parsed.error?.message === 'string' ? parsed.error.message : '';
  } catch {
    const plain = sliced.replace(/\s+/g, ' ').trim();
    if (!plain || plain.startsWith('<') || plain.length > 180) return '';
    message = plain;
  }
  return sanitizeAlertSentence(message).slice(0, 300);
}

export function withGoogleSentence(base: string, google: string): string {
  const extra = sanitizeAlertSentence(google);
  if (!extra || base.includes(extra)) return sanitizeAlertSentence(base);
  return sanitizeAlertSentence(`${base} ${extra}`);
}

export function formatKeyRejections(
  rejections: Array<{ mask: string; status: number; google: string }>
): string {
  const lines = rejections.map((row) => {
    const google = sanitizeAlertSentence(row.google);
    const tail = google ? `: ${google}` : '.';
    return `Key ${row.mask} bị từ chối (HTTP ${row.status})${tail}`;
  });
  if (lines.length === 0) return 'Mọi Gemini key đều bị từ chối (HTTP 401/403).';
  if (lines.length === 1) return lines[0];
  return `Mọi Gemini key đều bị từ chối.\n${lines.join('\n')}`;
}

export function formatJobFailureMessage(notice: JobFailureNotice): string {
  const sentence = sanitizeAlertSentence(notice.sentence);
  if (notice.kind === 'download') {
    return [
      '⚠️ Không tải được ảnh minh chứng. Việc này đã dừng.',
      sentence,
      'Ảnh này chưa được tính.',
    ].join('\n');
  }
  return [
    '⚠️ Gemini chưa chấm được ảnh. Việc này đã dừng.',
    sentence,
    'Ảnh này chưa được chấm.',
  ].join('\n');
}

/**
 * Việc nhóm đang mở: thử lại khi còn lượt, chờ không quá 2 phút, và lịch được.
 * Không có failure thì không báo (ảnh đã được Gemini chấm).
 */
export function decideLiveJobAlert(input: {
  failure?: JobFailureNotice;
  retryInfo: { retryAfterMs?: number } | null;
  retryAttempt: number;
  canSchedule: boolean;
}): { scheduleRetry: boolean; alert: JobFailureNotice | null } {
  const waitTooLong =
    input.retryInfo?.retryAfterMs !== undefined &&
    input.retryInfo.retryAfterMs > MAX_LIVE_RETRY_DELAY_MS;
  const scheduleRetry = Boolean(
    input.retryInfo && input.canSchedule && input.retryAttempt < MAX_LIVE_RETRIES && !waitTooLong
  );
  return {
    scheduleRetry,
    alert: input.failure && !scheduleRetry ? input.failure : null,
  };
}

let lastSent: JobFailureNotice | null = null;

export function resetJobAlertMemory(): void {
  lastSent = null;
}

/** true khi câu này chưa được gửi. Cùng kind + cùng câu thì im. */
export function claimJobFailure(notice: JobFailureNotice): boolean {
  if (lastSent && lastSent.kind === notice.kind && lastSent.sentence === notice.sentence) {
    return false;
  }
  lastSent = { kind: notice.kind, sentence: notice.sentence };
  return true;
}

/** Gửi Zalo thất bại thì cho phép lần sau gửi lại đúng câu đó. */
export function releaseJobFailureClaim(notice: JobFailureNotice): void {
  if (lastSent && lastSent.kind === notice.kind && lastSent.sentence === notice.sentence) {
    lastSent = null;
  }
}

/** Một lần gọi Gemini hoặc tải ảnh thành công mở lại đúng loại lỗi đó. */
export function noteJobRecovered(kind: JobFailureKind): void {
  if (lastSent?.kind === kind) lastSent = null;
}
