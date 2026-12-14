/**
 * proofIngest.ts
 *
 * Hàng đợi minh chứng: pre-filter → tải bytes → SIFT + lưới xám với ảnh mẫu
 * của từng task mở → ghi file + submissions → đóng khi đủ quota.
 *
 * Lỗi chấm ảnh hoặc task chưa có ảnh mẫu: chưa claim, có thể thử lại.
 * Ảnh FAIL: claim, không row, không đổi task.
 * SIFT ghi đè ảnh group của cùng uid bằng UPDATE theo id. Không dùng
 * ON CONFLICT(task_id, uid_from): unique đó đã bỏ để hybrid giữ 2 ảnh.
 * Ảnh mẫu (proof_origin=sample) không bị ảnh nhóm sau ghi đè.
 * Worker không sendPhoto (T6 = official bot); đủ quota thì HTTP kick report-now.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { DOWNLOAD_FAILURE_NOTICE, JobFailureNotice, noteJobRecovered } from '../geminiAlertText';
import { getProofDir } from '../env';
import { closeTaskIfQuotaReached } from '../records/lifecycle';
import { getTaskproofExcludeUids } from '../records/settings';
import { shouldScoreZcaGroup } from './groupMap';
import { ingestHybridProof } from './hybridIngest';
import type { analyzeProofAgainstSample } from './geminiVerifier';
import { downloadProofBytes } from './imageFetch';
import {
  ImageMatchCandidate,
  ImageScore,
  pickBestImageMatch,
  ScoreImagePair,
  setSiftArmed,
} from './imageMatch';
import { observeMember, stripMemberId } from './memberCache';
import { proofJpegPath } from '../records/proofPath';
import { loadSession, ZcaCredentials } from './session';

const ORIGIN_COL_CACHE = new WeakMap<Database.Database, boolean>();

export interface ProofImage {
  threadId: string;
  msgId: string;
  uidFrom: string;
  displayName: string;
  href?: string;
  thumb?: string;
}

export interface ProofIngestDeps {
  now?: () => number;
  scoreImages?: ScoreImagePair;
  downloadImage?: (url: string) => Promise<Buffer | null>;
  loadSession?: () => ZcaCredentials | null;
  proofDir?: string;
  newId?: () => string;
  /** Official bot gửi T6; worker không sendPhoto. */
  kickReport?: (taskId: string) => Promise<unknown>;
  excludeUids?: Set<string>;
  analyzeProof?: typeof analyzeProofAgainstSample;
  sendGroupMention?: (
    zcaGroupId: string,
    uid: string,
    displayName: string,
    text: string
  ) => Promise<void>;
  hasPendingProofForMember?: (zcaGroupId: string, uidFrom: string) => boolean;
  onRetryableError?: (info: {
    reason: 'fetch_failed' | 'image_match_failed';
    retryAfterMs?: number;
  }) => void;
}

/** /quet: chỉ chấm một task, cho phép ảnh đã processed dưới ngưỡng. */
export interface ProofIngestOptions {
  onlyTaskId?: string;
  ignoreProcessed?: boolean;
  skipIfAlreadySubmitted?: boolean;
}

export type ProofIngestResult =
  | { outcome: 'skipped'; reason: string }
  | {
      outcome: 'discarded';
      reason: string;
      failure?: JobFailureNotice;
    }
  | {
      outcome: 'recorded';
      taskId: string;
      shortCode?: string;
      submissionId: string;
      storedPath: string;
      score: number;
      closed: boolean;
    };

interface OpenTaskRow {
  id: string;
  short_code: string;
  reference_path: string;
  created_at: number;
}

export function alreadyProcessedMessage(
  db: Database.Database,
  zcaGroupId: string,
  msgId: string
): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM processed_messages WHERE zca_group_id = ? AND msg_id = ?`
    )
    .get(zcaGroupId, msgId) as { ok: number } | undefined;
  return Boolean(row);
}

/** Trả true nếu claim thành công (chưa thấy msg này). */
export function claimProcessedMessage(
  db: Database.Database,
  zcaGroupId: string,
  msgId: string,
  now: number
): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO processed_messages (zca_group_id, msg_id, created_at)
       VALUES (?, ?, ?)`
    )
    .run(zcaGroupId, msgId, now);
  return Number(result.changes || 0) > 0;
}

const REFERENCE_PATH_SQL = `
  COALESCE(
    NULLIF(t.sample_stored_path, ''),
    (
      SELECT s.stored_path FROM submissions s
      WHERE s.task_id = t.id AND s.proof_origin = 'sample'
        AND IFNULL(s.stored_path, '') != ''
      ORDER BY s.created_at ASC
      LIMIT 1
    )
  )`;

function listOpenCandidates(
  db: Database.Database,
  zcaGroupId: string,
  onlyTaskId?: string
): OpenTaskRow[] {
  const taskFilter = onlyTaskId ? 't.id = ? AND t.zca_group_id = ?' : 't.zca_group_id = ?';
  const params = onlyTaskId ? [onlyTaskId, zcaGroupId] : [zcaGroupId];
  return db
    .prepare(
      `SELECT id, short_code, created_at, reference_path FROM (
         SELECT t.id, t.short_code, t.created_at, ${REFERENCE_PATH_SQL} AS reference_path
         FROM tasks t
         WHERE ${taskFilter}
           AND t.status IN ('collecting', 'overdue')
           AND t.engine = 'sift'
       )
       WHERE IFNULL(reference_path, '') != ''
       ORDER BY created_at ASC, id ASC`
    )
    .all(...params) as OpenTaskRow[];
}

function listOpenTaskEngines(
  db: Database.Database,
  zcaGroupId: string,
  onlyTaskId?: string
): Set<'hybrid' | 'sift'> {
  const rows = (onlyTaskId
    ? db
        .prepare(
          `SELECT engine FROM tasks
           WHERE id = ? AND zca_group_id = ? AND status IN ('collecting', 'overdue')`
        )
        .all(onlyTaskId, zcaGroupId)
    : db
        .prepare(
          `SELECT DISTINCT engine FROM tasks
           WHERE zca_group_id = ? AND status IN ('collecting', 'overdue')`
        )
        .all(zcaGroupId)) as Array<{ engine: string }>;
  const engines = new Set<'hybrid' | 'sift'>();
  for (const row of rows) {
    engines.add(row.engine === 'sift' ? 'sift' : 'hybrid');
  }
  return engines;
}

function submissionsHaveOrigin(db: Database.Database): boolean {
  const cached = ORIGIN_COL_CACHE.get(db);
  if (cached !== undefined) return cached;
  const cols = db.prepare(`PRAGMA table_info(submissions)`).all() as Array<{ name: string }>;
  const has = cols.some((col) => col.name === 'proof_origin');
  ORIGIN_COL_CACHE.set(db, has);
  return has;
}

function findExistingSubmission(
  db: Database.Database,
  taskId: string,
  uidFrom: string
): { id: string; stored_path: string | null; proof_origin?: string } | undefined {
  const clean = stripMemberId(uidFrom);
  const origin = submissionsHaveOrigin(db) ? ', proof_origin' : '';
  return db
    .prepare(
      `SELECT id, stored_path${origin} FROM submissions
       WHERE task_id = ? AND (uid_from = ? OR uid_from = ?)
         AND (verdict IS NULL OR verdict != 'UNDO')`
    )
    .get(taskId, uidFrom, clean) as
    | { id: string; stored_path: string | null; proof_origin?: string }
    | undefined;
}

export function writeProofFile(
  proofDir: string,
  taskId: string,
  submissionId: string,
  buf: Buffer
): string {
  const storedPath = proofJpegPath(proofDir, taskId, submissionId);
  fs.mkdirSync(path.dirname(storedPath), { recursive: true });
  const tmp = `${storedPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, storedPath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return storedPath;
}

function upsertSubmission(
  db: Database.Database,
  row: {
    id: string;
    taskId: string;
    uidFrom: string;
    displayName: string;
    imageUrl: string;
    storedPath: string;
    matchScore: number;
    createdAt: number;
  }
): void {
  const updated = db
    .prepare(
      `UPDATE submissions
       SET display_name = ?, image_url = ?, stored_path = ?, match_score = ?, created_at = ?
       WHERE id = ? AND task_id = ? AND proof_origin = 'group'`
    )
    .run(
      row.displayName,
      row.imageUrl,
      row.storedPath,
      row.matchScore,
      row.createdAt,
      row.id,
      row.taskId
    );
  if (Number(updated.changes || 0) > 0) return;
  db.prepare(
    `INSERT INTO submissions
       (id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at, proof_origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'group')`
  ).run(
    row.id,
    row.taskId,
    row.uidFrom,
    row.displayName,
    row.imageUrl,
    row.storedPath,
    row.matchScore,
    row.createdAt
  );
}

export async function ingestProofImage(
  db: Database.Database,
  image: ProofImage,
  deps: ProofIngestDeps = {},
  opts: ProofIngestOptions = {}
): Promise<ProofIngestResult> {
  const zcaGroupId = (image.threadId || '').trim();
  const engines = zcaGroupId
    ? listOpenTaskEngines(db, zcaGroupId, opts.onlyTaskId)
    : new Set<'hybrid' | 'sift'>();
  if (engines.has('hybrid')) {
    const hybridResult = await ingestHybridProof(db, image, deps, {
      ...opts,
      deferClaimIfNoMatch: engines.has('sift'),
    });
    if (
      !engines.has('sift') ||
      hybridResult.outcome === 'recorded' ||
      hybridResult.outcome === 'skipped' ||
      (hybridResult.reason !== 'no_reference' && hybridResult.reason !== 'below_threshold')
    ) {
      return hybridResult;
    }
  }
  const now = deps.now ?? Date.now;
  const proofDir = deps.proofDir ?? getProofDir();
  const newId = deps.newId ?? (() => crypto.randomUUID());

  const msgId = (image.msgId || '').trim();
  const uidFrom = (image.uidFrom || '').trim();
  if (!zcaGroupId || !msgId || !uidFrom || uidFrom === '0') {
    return { outcome: 'skipped', reason: 'missing_ids' };
  }
  const cleanUid = stripMemberId(uidFrom);
  const excludeUids = deps.excludeUids ?? getTaskproofExcludeUids(db);
  if (excludeUids.has(uidFrom) || excludeUids.has(cleanUid)) {
    console.log(`[TaskProofWorker] Bỏ qua ảnh từ tài khoản bot/loại trừ msg=${msgId} uid=${uidFrom}`);
    return { outcome: 'skipped', reason: 'excluded_sender' };
  }
  observeMember(db, zcaGroupId, uidFrom, image.displayName || uidFrom, now());
  if (!shouldScoreZcaGroup(db, zcaGroupId)) {
    return { outcome: 'skipped', reason: 'unmapped_or_closed' };
  }
  if (opts.onlyTaskId && listOpenCandidates(db, zcaGroupId, opts.onlyTaskId).length === 0) {
    return { outcome: 'skipped', reason: 'task_not_open' };
  }
  if (opts.skipIfAlreadySubmitted && opts.onlyTaskId && findExistingSubmission(db, opts.onlyTaskId, uidFrom)) {
    return { outcome: 'skipped', reason: 'already_submitted' };
  }
  if (!opts.ignoreProcessed && alreadyProcessedMessage(db, zcaGroupId, msgId)) {
    return { outcome: 'skipped', reason: 'already_processed' };
  }

  const session = deps.loadSession ? deps.loadSession() : loadSession();
  const downloaded = await downloadProofBytes(image.href, image.thumb, {
    session,
    download: deps.downloadImage,
  });
  if (!downloaded) {
    console.warn(
      `[TaskProofWorker] Tải minh chứng thất bại msg=${msgId} group=${zcaGroupId}`
    );
    deps.onRetryableError?.({ reason: 'fetch_failed' });
    return { outcome: 'discarded', reason: 'fetch_failed', failure: DOWNLOAD_FAILURE_NOTICE };
  }
  noteJobRecovered('download');

  const candidates: ImageMatchCandidate[] = listOpenCandidates(db, zcaGroupId, opts.onlyTaskId)
    .filter((row) => fs.existsSync(row.reference_path))
    .map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      referencePath: row.reference_path,
    }));
  if (candidates.length === 0) {
    console.warn(
      `[TaskProofWorker] Không có ảnh mẫu để chấm msg=${msgId} group=${zcaGroupId}`
    );
    return { outcome: 'discarded', reason: 'no_reference' };
  }

  let winner: { candidate: ImageMatchCandidate; result: ImageScore } | null;
  try {
    if (!deps.scoreImages) setSiftArmed(true);
    winner = await pickBestImageMatch(downloaded.buffer, candidates, deps.scoreImages);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProofWorker] Chấm ảnh lỗi (chưa claim, có thể thử lại):', msg);
    deps.onRetryableError?.({ reason: 'image_match_failed' });
    return { outcome: 'discarded', reason: 'image_match_failed' };
  }
  if (!winner) {
    const claimed = claimProcessedMessage(db, zcaGroupId, msgId, now());
    if (!opts.ignoreProcessed && !claimed) {
      return { outcome: 'skipped', reason: 'already_processed' };
    }
    console.log(
      `[TaskProofWorker] Ảnh không khớp mẫu msg=${msgId} bytes=${downloaded.buffer.length}`
    );
    return { outcome: 'discarded', reason: 'below_threshold' };
  }

  const existing = findExistingSubmission(db, winner.candidate.id, uidFrom);
  if (existing?.proof_origin === 'sample') {
    claimProcessedMessage(db, zcaGroupId, msgId, now());
    console.log(
      `[TaskProofWorker] Giữ ảnh mẫu, bỏ qua ảnh sau msg=${msgId} uid=${uidFrom}`
    );
    return { outcome: 'skipped', reason: 'already_submitted' };
  }
  const submissionId = existing?.id || newId();
  const storedPath = writeProofFile(proofDir, winner.candidate.id, submissionId, downloaded.buffer);
  upsertSubmission(db, {
    id: submissionId,
    taskId: winner.candidate.id,
    uidFrom,
    displayName: image.displayName || uidFrom,
    imageUrl: downloaded.sourceUrl,
    storedPath,
    matchScore: winner.result.score,
    createdAt: now(),
  });
  claimProcessedMessage(db, zcaGroupId, msgId, now());

  const closed = closeTaskIfQuotaReached(db, winner.candidate.id);
  const taskRow = db
    .prepare(`SELECT short_code FROM tasks WHERE id = ?`)
    .get(winner.candidate.id) as { short_code: string } | undefined;
  console.log(
    `[TaskProofWorker] Ghi minh chứng ${taskRow?.short_code || winner.candidate.id} score=${winner.result.score} uid=${uidFrom} bytes=${downloaded.buffer.length}`
  );

  if (closed) {
    console.log(
      `[TaskProofWorker] Task ${taskRow?.short_code || winner.candidate.id} đủ quota → completed.`
    );
    const kick = deps.kickReport;
    if (kick) {
      void Promise.resolve(kick(winner.candidate.id)).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[TaskProofWorker] kick báo cáo ${taskRow?.short_code || winner.candidate.id} lỗi:`,
          msg
        );
      });
    }
  }

  return {
    outcome: 'recorded',
    taskId: winner.candidate.id,
    shortCode: taskRow?.short_code,
    submissionId,
    storedPath,
    score: winner.result.score,
    closed,
  };
}
