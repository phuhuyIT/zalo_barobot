import { describe, expect, it, beforeEach } from 'vitest';
import {
  claimJobFailure,
  decideLiveJobAlert,
  formatJobFailureMessage,
  formatKeyRejections,
  googleErrorMessage,
  MAX_LIVE_RETRIES,
  MAX_LIVE_RETRY_DELAY_MS,
  noteJobRecovered,
  releaseJobFailureClaim,
  resetJobAlertMemory,
  sanitizeAlertSentence,
} from '../../src/taskproof/geminiAlertText';

const keyError = {
  kind: 'gemini' as const,
  sentence: 'Key AIza...1111 bị từ chối (HTTP 403): API key not valid.',
};

describe('decideLiveJobAlert', () => {
  it('stays quiet while another live retry is queued', () => {
    const decision = decideLiveJobAlert({
      failure: keyError,
      retryInfo: { retryAfterMs: 15_000 },
      retryAttempt: 0,
      canSchedule: true,
    });
    expect(decision).toEqual({ scheduleRetry: true, alert: null });
  });

  it('alerts when the last live retry has also failed', () => {
    const decision = decideLiveJobAlert({
      failure: keyError,
      retryInfo: {},
      retryAttempt: MAX_LIVE_RETRIES,
      canSchedule: true,
    });
    expect(decision.scheduleRetry).toBe(false);
    expect(decision.alert).toEqual(keyError);
  });

  it('alerts on the first try when nothing will be retried', () => {
    const missing = decideLiveJobAlert({
      failure: { kind: 'gemini', sentence: 'Chưa có GEMINI_API_KEY.' },
      retryInfo: null,
      retryAttempt: 0,
      canSchedule: true,
    });
    expect(missing).toEqual({
      scheduleRetry: false,
      alert: { kind: 'gemini', sentence: 'Chưa có GEMINI_API_KEY.' },
    });

    const longWait = decideLiveJobAlert({
      failure: keyError,
      retryInfo: { retryAfterMs: MAX_LIVE_RETRY_DELAY_MS + 1 },
      retryAttempt: 0,
      canSchedule: true,
    });
    expect(longWait.scheduleRetry).toBe(false);
    expect(longWait.alert).toEqual(keyError);

    const cannotSchedule = decideLiveJobAlert({
      failure: { kind: 'download', sentence: 'Không tải được ảnh minh chứng từ Zalo.' },
      retryInfo: {},
      retryAttempt: 0,
      canSchedule: false,
    });
    expect(cannotSchedule.alert?.kind).toBe('download');
  });

  it('does not alert a scored photo', () => {
    expect(
      decideLiveJobAlert({
        failure: undefined,
        retryInfo: null,
        retryAttempt: 0,
        canSchedule: true,
      })
    ).toEqual({ scheduleRetry: false, alert: null });
  });
});

describe('job failure Zalo text', () => {
  beforeEach(() => resetJobAlertMemory());

  it('includes Google\'s sentence and hides the raw key', () => {
    const raw = 'AIzaSySECRETKEY1234567890';
    const text = formatJobFailureMessage({
      kind: 'gemini',
      sentence: `Key ${raw} bị từ chối (HTTP 403): API key not valid. Please pass a valid API key.`,
    });
    expect(text).toContain('API key not valid. Please pass a valid API key.');
    expect(text).toContain('Gemini chưa chấm được ảnh');
    expect(text).not.toContain(raw);
    expect(sanitizeAlertSentence(`token ${raw}`)).not.toContain(raw);
  });

  it('reads Google\'s error.message and drops a non-JSON dump', () => {
    expect(
      googleErrorMessage(
        JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } })
      )
    ).toBe('API key not valid. Please pass a valid API key.');
    expect(googleErrorMessage('<html>big error page</html>')).toBe('');
  });

  it('names each rejected key without the raw secret', () => {
    const text = formatKeyRejections([
      { mask: 'AIza...1111', status: 403, google: 'API key not valid.' },
      { mask: 'AIza...2222', status: 401, google: '' },
    ]);
    expect(text).toContain('Key AIza...1111 bị từ chối (HTTP 403): API key not valid.');
    expect(text).toContain('Key AIza...2222 bị từ chối (HTTP 401).');
    expect(text).not.toContain('AIzaSy');
  });

  it('sends one sentence once until a later call of that kind succeeds', () => {
    expect(claimJobFailure(keyError)).toBe(true);
    expect(claimJobFailure(keyError)).toBe(false);
    expect(
      claimJobFailure({ kind: 'gemini', sentence: 'Gemini HTTP 503. The model is overloaded.' })
    ).toBe(true);
    noteJobRecovered('download');
    expect(
      claimJobFailure({ kind: 'gemini', sentence: 'Gemini HTTP 503. The model is overloaded.' })
    ).toBe(false);
    noteJobRecovered('gemini');
    expect(
      claimJobFailure({ kind: 'gemini', sentence: 'Gemini HTTP 503. The model is overloaded.' })
    ).toBe(true);
    releaseJobFailureClaim({
      kind: 'gemini',
      sentence: 'Gemini HTTP 503. The model is overloaded.',
    });
    expect(
      claimJobFailure({ kind: 'gemini', sentence: 'Gemini HTTP 503. The model is overloaded.' })
    ).toBe(true);
  });
});
