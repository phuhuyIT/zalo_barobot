/**
 * Worker báo official bot khi một việc chấm đã dừng.
 * Không gọi Zalo trực tiếp.
 */

import {
  claimJobFailure,
  JobFailureNotice,
  releaseJobFailureClaim,
  sanitizeAlertSentence,
} from '../geminiAlertText';
import { postGeminiJobAlert } from './callbacks';

export async function dispatchJobFailureAlert(notice: JobFailureNotice): Promise<void> {
  const dedupKey = notice.dedupKey ? sanitizeAlertSentence(notice.dedupKey) : '';
  const safe: JobFailureNotice = {
    kind: notice.kind,
    sentence: sanitizeAlertSentence(notice.sentence),
    ...(dedupKey ? { dedupKey } : {}),
  };
  if (!safe.sentence) return;
  if (!claimJobFailure(safe)) return;
  try {
    const { status, json } = await postGeminiJobAlert({
      kind: safe.kind,
      sentence: safe.sentence,
    });
    if (status >= 400 || json.sent !== true) {
      const reason = typeof json.reason === 'string' && json.reason ? json.reason : `HTTP ${status}`;
      throw new Error(reason);
    }
  } catch (err: unknown) {
    releaseJobFailureClaim(safe);
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProofWorker] Không gửi được lỗi Gemini qua Zalo:', msg);
  }
}
