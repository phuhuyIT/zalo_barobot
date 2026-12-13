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
  const safe: JobFailureNotice = {
    kind: notice.kind,
    sentence: sanitizeAlertSentence(notice.sentence),
  };
  if (!safe.sentence) return;
  if (!claimJobFailure(safe)) return;
  try {
    const { status } = await postGeminiJobAlert(safe);
    if (status >= 400) throw new Error(`HTTP ${status}`);
  } catch (err: unknown) {
    releaseJobFailureClaim(safe);
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProofWorker] Không gửi được lỗi Gemini qua Zalo:', msg);
  }
}
