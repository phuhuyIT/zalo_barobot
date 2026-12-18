/**
 * Hybrid: dHash chống ảnh chép, Gemini đọc Like/Cmt/Share.
 * Lỗi Vision không claim processed_messages — tin được thử lại.
 * File nằm ở PROOF_DIR/<taskId>/<submissionId>.jpg.
 * Ảnh admin tải trên dashboard đi ingestAdminProof: cùng Gemini, không nhắc nhóm.
 */

import crypto from 'crypto';
import fs from 'fs';
import Database from 'better-sqlite3';
import { ActionType, formatMissingProofReply, parseActionsJson } from '../actionParser';
import { DOWNLOAD_FAILURE_NOTICE, noteJobRecovered } from '../geminiAlertText';
import { getProofDir } from '../env';
import { closeTaskIfQuotaReached } from '../records/lifecycle';
import { getTaskproofExcludeUids, getTaskproofSetting } from '../records/settings';
import { shouldScoreZcaGroup } from './groupMap';
import { downloadProofBytes } from './imageFetch';
import { compressProofJpeg, computeDHashOnly, hammingDistance } from './imageHash';
import {
  analyzeProofAgainstSample,
  evictSampleCache,
  GeminiConfigError,
  GeminiQuotaExhaustedError,
  geminiFailureNotice,
  getCompressedSample,
  isPageNameMatch,
  isPermanentGeminiError,
  isTransientGeminiError,
  ProofAnalysis,
  sweepSampleCache,
} from './geminiVerifier';
import { proofJpegPath, sampleFileVersion } from '../records/proofPath';
import { observeMember, stripMemberId } from './memberCache';
import { dispatchJobFailureAlert } from './jobAlert';
import { loadSession } from './session';
import {
  alreadyProcessedMessage,
  claimProcessedMessage,
  ProofImage,
  ProofIngestDeps,
  ProofIngestResult,
  writeProofFile,
} from './proofIngest';

export type HybridProofImage = ProofImage;
export type HybridIngestDeps = ProofIngestDeps;

export interface HybridIngestOptions {
  onlyTaskId?: string;
  ignoreProcessed?: boolean;
  skipIfAlreadySubmitted?: boolean;
  deferClaimIfNoMatch?: boolean;
}

export type HybridIngestResult = ProofIngestResult;

const MISSING_ACTION_MS = 15_000;
/** Like, Bình luận, và Share có thể là ba ảnh. Ảnh không thêm việc còn thiếu không tính vào mức này. */
const GROUP_PROOF_CAP = 3;
const missingActionTimers = new Map<string, NodeJS.Timeout>();

interface HybridTaskRow {
  id: string;
  short_code: string;
  zca_group_id: string | null;
  link: string;
  post_type: 'image' | 'video';
  reference_text: string;
  sample_meta: string | null;
  required_actions: string;
  required_count: number;
  sample_stored_path: string;
  sampleVersion?: string;
}

function listHybridCandidates(
  db: Database.Database,
  zcaGroupId: string,
  uidFrom: string,
  cleanUid: string,
  onlyTaskId?: string
): HybridTaskRow[] {
  const taskFilter = onlyTaskId ? 't.id = ? AND t.zca_group_id = ?' : 't.zca_group_id = ?';
  const params = onlyTaskId
    ? [onlyTaskId, zcaGroupId, uidFrom, cleanUid]
    : [zcaGroupId, uidFrom, cleanUid];
  return db
    .prepare(
      `SELECT t.id, t.short_code, t.zca_group_id, t.link, t.post_type, t.reference_text, t.sample_meta,
              t.required_actions, t.required_count, t.sample_stored_path
       FROM tasks t
       WHERE ${taskFilter}
         AND t.status IN ('collecting', 'overdue')
         AND t.engine = 'hybrid'
         AND IFNULL(t.sample_stored_path, '') != ''
         AND NOT EXISTS (
           SELECT 1 FROM task_member_progress p
           WHERE p.task_id = t.id
             AND (p.uid_from = ? OR p.uid_from = ?)
             AND p.is_completed = 1
         )
       ORDER BY t.created_at DESC`
    )
    .all(...params) as HybridTaskRow[];
}

function isMemberCompletedForTask(
  db: Database.Database,
  taskId: string,
  uidFrom: string,
  cleanUid: string
): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM task_member_progress
       WHERE task_id = ? AND (uid_from = ? OR uid_from = ?) AND is_completed = 1
       LIMIT 1`
    )
    .get(taskId, uidFrom, cleanUid) as { ok: number } | undefined;
  return Boolean(row);
}

function resolveMemberDisplayName(
  db: Database.Database,
  zcaGroupId: string,
  uidFrom: string,
  cleanUid: string,
  rawDisplayName?: string
): string {
  const direct = (rawDisplayName || '').trim();
  if (direct && direct !== uidFrom && direct !== cleanUid) return direct;
  const row = db
    .prepare(
      `SELECT display_name FROM group_members_cache
       WHERE zca_group_id = ? AND (user_id = ? OR user_id = ?)
       LIMIT 1`
    )
    .get(zcaGroupId, uidFrom, cleanUid) as { display_name: string } | undefined;
  const cached = (row?.display_name || '').trim();
  if (cached && cached !== uidFrom && cached !== cleanUid) return cached;
  return direct || uidFrom;
}

function requiredOf(task: HybridTaskRow): ActionType[] {
  return parseActionsJson(task.required_actions) ?? ['like'];
}

function readProgress(
  db: Database.Database,
  taskId: string,
  uidFrom: string,
  cleanUid: string
): { has_liked: number; has_commented: number; has_shared: number } | undefined {
  return db
    .prepare(
      `SELECT has_liked, has_commented, has_shared
       FROM task_member_progress
       WHERE task_id = ? AND (uid_from = ? OR uid_from = ?)`
    )
    .get(taskId, uidFrom, cleanUid) as
    | { has_liked: number; has_commented: number; has_shared: number }
    | undefined;
}

function addsRequiredAction(
  required: ActionType[],
  analysis: ProofAnalysis,
  prev: { has_liked: number; has_commented: number; has_shared: number } | undefined
): boolean {
  const liked = (prev?.has_liked ?? 0) === 1;
  const commented = (prev?.has_commented ?? 0) === 1;
  const shared = (prev?.has_shared ?? 0) === 1;
  if (required.includes('like') && analysis.has_liked && !liked) return true;
  if (required.includes('cmt') && analysis.has_commented && !commented) return true;
  if (required.includes('share') && analysis.has_shared && !shared) return true;
  return false;
}

function usefulProofCount(
  db: Database.Database,
  taskId: string,
  uidFrom: string,
  cleanUid: string,
  required: ActionType[]
): number {
  const parts: string[] = [];
  if (required.includes('like')) parts.push('detected_like = 1');
  if (required.includes('cmt')) parts.push('detected_cmt = 1');
  if (required.includes('share')) parts.push('detected_share = 1');
  if (parts.length === 0) return 0;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM submissions
       WHERE task_id = ? AND (uid_from = ? OR uid_from = ?) AND proof_origin = 'group'
         AND (verdict IS NULL OR verdict != 'UNDO')
         AND (${parts.join(' OR ')})`
    )
    .get(taskId, uidFrom, cleanUid) as { n: number };
  return Number(row?.n || 0);
}

function hasSameUserDuplicateHash(
  db: Database.Database,
  taskIds: string[],
  uidFrom: string,
  cleanUid: string,
  hashHex: string
): boolean {
  if (taskIds.length === 0) return false;
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT phash
       FROM submissions
       WHERE task_id IN (${placeholders})
         AND (uid_from = ? OR uid_from = ?)
         AND phash IS NOT NULL
         AND proof_origin = 'group'
         AND (verdict IS NULL OR verdict != 'UNDO')`
    )
    .all(...taskIds, uidFrom, cleanUid) as Array<{ phash: string }>;
  return rows.some((row) => hammingDistance(hashHex, row.phash) <= 5);
}

function referenceCaption(task: HybridTaskRow): string {
  if (task.sample_meta) {
    try {
      const meta = JSON.parse(task.sample_meta) as { caption_excerpt?: string };
      if (meta.caption_excerpt) return meta.caption_excerpt;
    } catch {
      // sample_meta hỏng — dùng reference_text
    }
  }
  return task.reference_text || '';
}

function expectedPageName(task: HybridTaskRow): string {
  if (!task.sample_meta) return '';
  try {
    const meta = JSON.parse(task.sample_meta) as { page_name?: string };
    return typeof meta.page_name === 'string' ? meta.page_name.trim() : '';
  } catch {
    return '';
  }
}

async function mention(
  deps: HybridIngestDeps,
  groupId: string,
  uid: string,
  name: string,
  text: string
): Promise<void> {
  if (!deps.sendGroupMention) return;
  await deps.sendGroupMention(groupId, uid, name, text);
}

export async function ingestHybridProof(
  db: Database.Database,
  image: HybridProofImage,
  deps: HybridIngestDeps = {},
  opts: HybridIngestOptions = {}
): Promise<HybridIngestResult> {
  const now = deps.now ?? Date.now;
  const proofDir = deps.proofDir ?? getProofDir();
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const zcaGroupId = (image.threadId || '').trim();
  const msgId = (image.msgId || '').trim();
  const uidFrom = (image.uidFrom || '').trim();
  if (!zcaGroupId || !msgId || !uidFrom || uidFrom === '0') {
    return { outcome: 'skipped', reason: 'missing_ids' };
  }
  releaseIdleHybridState(db);
  const excludeUids = deps.excludeUids ?? getTaskproofExcludeUids(db);
  const cleanUid = stripMemberId(uidFrom);
  if (excludeUids.has(uidFrom) || excludeUids.has(cleanUid)) {
    return { outcome: 'skipped', reason: 'excluded_sender' };
  }
  const displayName = resolveMemberDisplayName(db, zcaGroupId, uidFrom, cleanUid, image.displayName);
  observeMember(db, zcaGroupId, uidFrom, displayName, now());
  if (!shouldScoreZcaGroup(db, zcaGroupId)) {
    return { outcome: 'skipped', reason: 'unmapped_or_closed' };
  }
  if (!opts.ignoreProcessed && alreadyProcessedMessage(db, zcaGroupId, msgId)) {
    return { outcome: 'skipped', reason: 'already_processed' };
  }

  if (
    opts.skipIfAlreadySubmitted &&
    opts.onlyTaskId &&
    isMemberCompletedForTask(db, opts.onlyTaskId, uidFrom, cleanUid)
  ) {
    return { outcome: 'skipped', reason: 'already_submitted' };
  }

  const candidates = listHybridCandidates(db, zcaGroupId, uidFrom, cleanUid, opts.onlyTaskId).filter((row) =>
    fs.existsSync(row.sample_stored_path)
  );
  if (candidates.length === 0) {
    return { outcome: 'discarded', reason: 'no_reference' };
  }

  const session = deps.loadSession ? deps.loadSession() : loadSession();
  const downloaded = await downloadProofBytes(image.href, image.thumb, {
    session,
    download: deps.downloadImage,
  });
  if (!downloaded) {
    deps.onRetryableError?.({ reason: 'fetch_failed' });
    return { outcome: 'discarded', reason: 'fetch_failed', failure: DOWNLOAD_FAILURE_NOTICE };
  }
  noteJobRecovered('download');

  // Tính dHash trước khi nén JPEG 768px để ảnh trùng bỏ qua bước encode.
  let hashHex: string;
  try {
    hashHex = await computeDHashOnly(downloaded.buffer);
  } catch {
    claimProcessedMessage(db, zcaGroupId, msgId, now());
    return { outcome: 'discarded', reason: 'malformed_image' };
  }

  const taskIds = candidates.map((row) => row.id);
  if (hasSameUserDuplicateHash(db, taskIds, uidFrom, cleanUid, hashHex)) {
    claimProcessedMessage(db, zcaGroupId, msgId, now());
    return { outcome: 'skipped', reason: 'already_submitted' };
  }

  let proofJpeg: Buffer;
  try {
    proofJpeg = await compressProofJpeg(downloaded.buffer);
  } catch {
    claimProcessedMessage(db, zcaGroupId, msgId, now());
    return { outcome: 'discarded', reason: 'malformed_image' };
  }

  const analyze = deps.analyzeProof ?? analyzeProofAgainstSample;
  let hitProofCap = false;
  let cappedTask: HybridTaskRow | null = null;
  let scored = false;
  for (const task of candidates) {
    const required = requiredOf(task);
    if (usefulProofCount(db, task.id, uidFrom, cleanUid, required) >= GROUP_PROOF_CAP) {
      hitProofCap = true;
      cappedTask = task;
      continue;
    }
    let analysis: ProofAnalysis;
    const expectedPage = expectedPageName(task);
    try {
      analysis = await analyzeProofForTask(
        db,
        task,
        proofJpeg,
        required,
        uidFrom,
        cleanUid,
        displayName,
        analyze
      );
    } catch (err: unknown) {
      const permanent = isPermanentGeminiError(err);
      const configErr = err instanceof GeminiConfigError;
      const retryAfterMs =
        err instanceof GeminiQuotaExhaustedError ? err.retryAfterMs : undefined;
      const label = permanent || isTransientGeminiError(err) ? err.message : 'gemini error';
      console.error(
        `[TaskProofWorker] Gemini lỗi (${permanent ? 'claim' : 'chưa claim, có thể thử lại'}):`,
        label
      );
      if (permanent) claimProcessedMessage(db, zcaGroupId, msgId, now());
      if (!permanent && !configErr) {
        deps.onRetryableError?.({ reason: 'image_match_failed', retryAfterMs });
      }
      const failure = geminiFailureNotice(err);
      return {
        outcome: 'discarded',
        reason: 'image_match_failed',
        ...(failure ? { failure } : {}),
      };
    }
    noteJobRecovered('gemini');
    scored = true;
    if (!analysis.is_facebook_ui) {
      claimProcessedMessage(db, zcaGroupId, msgId, now());
      return { outcome: 'discarded', reason: 'not_facebook' };
    }
    if (!analysis.is_same_post) {
      if (expectedPage && analysis.detected_page_name && isPageNameMatch(analysis.detected_page_name, expectedPage)) {
        console.warn(
          `[TaskProofWorker] Mâu thuẫn nhận diện bài ${task.short_code}: detected_page_name="${analysis.detected_page_name}" khớp "${expectedPage}" nhưng is_same_post=false`
        );
      }
      continue;
    }

    const prevBefore = readProgress(db, task.id, uidFrom, cleanUid);
    if (!addsRequiredAction(required, analysis, prevBefore)) {
      claimProcessedMessage(db, zcaGroupId, msgId, now());
      if (!deps.sendGroupMention || deps.isScanningTask?.(task.id)) {
        return { outcome: 'discarded', reason: 'no_new_action' };
      }
      const text = formatMissingProofReply({
        link: task.link,
        required,
        hasLiked: (prevBefore?.has_liked ?? 0) === 1,
        hasCommented: (prevBefore?.has_commented ?? 0) === 1,
        hasShared: (prevBefore?.has_shared ?? 0) === 1,
      });
      if (text) {
        await mention(deps, zcaGroupId, uidFrom, displayName, text);
      }
      return { outcome: 'discarded', reason: 'no_new_action' };
    }

    const saved = savePassAndMaybeClose(db, deps, {
      proofDir,
      task,
      uidFrom,
      cleanUid,
      displayName,
      imageUrl: downloaded.sourceUrl,
      proofJpeg,
      hashHex,
      analysis,
      required,
      now: now(),
      newId,
    });
    if (saved.status === 'stale_task') return { outcome: 'skipped', reason: 'task_not_open' };
    if (saved.status === 'invalid_path') {
      return { outcome: 'skipped', reason: 'missing_ids' };
    }
    if (saved.status === 'duplicate_same_user') {
      claimProcessedMessage(db, zcaGroupId, msgId, now());
      return { outcome: 'skipped', reason: 'already_submitted' };
    }
    if (saved.status === 'proof_cap') {
      claimProcessedMessage(db, zcaGroupId, msgId, now());
      return { outcome: 'discarded', reason: 'proof_cap' };
    }
    if (saved.status === 'no_new_action') {
      claimProcessedMessage(db, zcaGroupId, msgId, now());
      return { outcome: 'discarded', reason: 'no_new_action' };
    }

    claimProcessedMessage(db, zcaGroupId, msgId, now());
    if (!saved.isCompleted && deps.sendGroupMention) {
      scheduleMissing(db, deps, zcaGroupId, uidFrom, cleanUid, displayName, task.id);
    }
    return {
      outcome: 'recorded',
      taskId: task.id,
      shortCode: task.short_code,
      submissionId: saved.submissionId,
      storedPath: saved.storedPath,
      score: analysis.confidence,
      closed: saved.closed,
    };
  }

  if (!opts.deferClaimIfNoMatch) {
    claimProcessedMessage(db, zcaGroupId, msgId, now());
  }
  if (hitProofCap && !scored) {
    await mention(
      deps,
      zcaGroupId,
      uidFrom,
      displayName,
      `⛔ Đã đủ ${GROUP_PROOF_CAP} ảnh. Không nhận thêm ảnh.${cappedTask ? '\n' + cappedTask.link : ''}`
    );
    return { outcome: 'discarded', reason: 'proof_cap' };
  }
  return { outcome: 'discarded', reason: 'below_threshold' };
}

export interface AdminProofInput {
  taskId: string;
  uidFrom: string;
  displayName?: string;
  image: Buffer;
}

/**
 * Dashboard nộp ảnh cho đúng một người trên đúng một việc đang mở.
 * Gemini và luật ghi giống ảnh nhóm. Không nhắc nhóm, không claim tin Zalo.
 */
export async function ingestAdminProof(
  db: Database.Database,
  input: AdminProofInput,
  deps: HybridIngestDeps = {}
): Promise<HybridIngestResult> {
  const now = deps.now ?? Date.now;
  const proofDir = deps.proofDir ?? getProofDir();
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const taskId = (input.taskId || '').trim();
  const requestedUid = (input.uidFrom || '').trim();
  if (!taskId || !requestedUid || requestedUid === '0' || !input.image?.length) {
    return { outcome: 'skipped', reason: 'missing_ids' };
  }

  const task = db
    .prepare(
      `SELECT id, short_code, link, post_type, reference_text, sample_meta,
              required_actions, required_count, sample_stored_path,
              status, engine, zca_group_id
       FROM tasks WHERE id = ?`
    )
    .get(taskId) as
    | (HybridTaskRow & { status: string; engine: string | null })
    | undefined;
  if (!task || (task.status !== 'collecting' && task.status !== 'overdue')) {
    return { outcome: 'skipped', reason: 'task_not_open' };
  }
  if (task.engine === 'sift') {
    return { outcome: 'skipped', reason: 'not_hybrid' };
  }
  if (!task.sample_stored_path || !fs.existsSync(task.sample_stored_path)) {
    return { outcome: 'discarded', reason: 'no_reference' };
  }

  const cleanUid = stripMemberId(requestedUid);
  const excludeUids = deps.excludeUids ?? getTaskproofExcludeUids(db);
  if (excludeUids.has(requestedUid) || (cleanUid && excludeUids.has(cleanUid))) {
    return { outcome: 'skipped', reason: 'excluded_sender' };
  }

  const progressUid = db
    .prepare(
      `SELECT uid_from FROM task_member_progress
       WHERE task_id = ? AND (uid_from = ? OR uid_from = ?)
       LIMIT 1`
    )
    .get(task.id, requestedUid, cleanUid) as { uid_from: string } | undefined;
  const uidFrom = progressUid?.uid_from || requestedUid;
  if (isMemberCompletedForTask(db, task.id, uidFrom, cleanUid)) {
    return { outcome: 'skipped', reason: 'member_completed' };
  }

  const zcaGroupId = (task.zca_group_id || '').trim();
  const displayName = zcaGroupId
    ? resolveMemberDisplayName(db, zcaGroupId, uidFrom, cleanUid, input.displayName)
    : (input.displayName || '').trim() || uidFrom;
  if (zcaGroupId) observeMember(db, zcaGroupId, uidFrom, displayName, now());

  let hashHex: string;
  try {
    hashHex = await computeDHashOnly(input.image);
  } catch {
    return { outcome: 'discarded', reason: 'malformed_image' };
  }
  if (hasSameUserDuplicateHash(db, [task.id], uidFrom, cleanUid, hashHex)) {
    return { outcome: 'skipped', reason: 'already_submitted' };
  }

  let proofJpeg: Buffer;
  try {
    proofJpeg = await compressProofJpeg(input.image);
  } catch {
    return { outcome: 'discarded', reason: 'malformed_image' };
  }

  const required = requiredOf(task);
  if (usefulProofCount(db, task.id, uidFrom, cleanUid, required) >= GROUP_PROOF_CAP) {
    return { outcome: 'discarded', reason: 'proof_cap' };
  }

  const analyze = deps.analyzeProof ?? analyzeProofAgainstSample;
  let analysis: ProofAnalysis;
  try {
    analysis = await analyzeProofForTask(
      db,
      task,
      proofJpeg,
      required,
      uidFrom,
      cleanUid,
      displayName,
      analyze
    );
  } catch (err: unknown) {
    const label = err instanceof Error ? err.message : 'gemini error';
    console.error('[TaskProofWorker] Gemini lỗi (admin):', label);
    const failure = geminiFailureNotice(err);
    if (failure) await dispatchJobFailureAlert(failure);
    return {
      outcome: 'discarded',
      reason: 'image_match_failed',
      ...(failure ? { failure } : {}),
    };
  }
  noteJobRecovered('gemini');

  if (!analysis.is_facebook_ui) {
    return { outcome: 'discarded', reason: 'not_facebook' };
  }
  if (!analysis.is_same_post) {
    return { outcome: 'discarded', reason: 'below_threshold' };
  }
  const prevBefore = readProgress(db, task.id, uidFrom, cleanUid);
  if (!addsRequiredAction(required, analysis, prevBefore)) {
    return { outcome: 'discarded', reason: 'no_new_action' };
  }

  const saved = savePassAndMaybeClose(db, deps, {
    proofDir,
    task,
    uidFrom,
    cleanUid,
    displayName,
    imageUrl: 'admin-upload',
    proofJpeg,
    hashHex,
    analysis,
    required,
    now: now(),
    newId,
  });
  if (saved.status === 'stale_task') return { outcome: 'skipped', reason: 'task_not_open' };
  if (saved.status === 'invalid_path') return { outcome: 'skipped', reason: 'missing_ids' };
  if (saved.status === 'duplicate_same_user') return { outcome: 'skipped', reason: 'already_submitted' };
  if (saved.status === 'proof_cap') return { outcome: 'discarded', reason: 'proof_cap' };
  if (saved.status === 'no_new_action') return { outcome: 'discarded', reason: 'no_new_action' };
  return {
    outcome: 'recorded',
    taskId: task.id,
    shortCode: task.short_code,
    submissionId: saved.submissionId,
    storedPath: saved.storedPath,
    score: analysis.confidence,
    closed: saved.closed,
  };
}

/** Xóa ảnh mẫu và hẹn nhắc của task đã đóng hoặc đã hủy. */
export function releaseIdleHybridState(db: Database.Database): void {
  const open = new Set(
    (
      db.prepare(`SELECT id FROM tasks WHERE status IN ('collecting', 'overdue')`).all() as Array<{
        id: string;
      }>
    ).map((row) => row.id)
  );
  sweepSampleCache(open);
  for (const key of missingActionTimers.keys()) {
    const taskId = key.slice(0, key.lastIndexOf(':'));
    if (!open.has(taskId)) clearMissingTimerKey(key);
  }
}

async function analyzeProofForTask(
  db: Database.Database,
  task: HybridTaskRow,
  proofJpeg: Buffer,
  required: ActionType[],
  uidFrom: string,
  cleanUid: string,
  displayName: string,
  analyze: typeof analyzeProofAgainstSample
): Promise<ProofAnalysis> {
  task.sampleVersion = sampleFileVersion(task.sample_stored_path);
  if (!task.sampleVersion) throw new Error('Không tìm thấy ảnh mẫu');
  const sampleJpeg = await getCompressedSample(task.id, task.sample_stored_path, task.sampleVersion);
  const model = getTaskproofSetting('gemini_model', db);
  const senderName = displayName.trim();
  const expectedPage = expectedPageName(task);
  return analyze({
    sampleJpeg,
    proofJpeg,
    postType: task.post_type === 'video' ? 'video' : 'image',
    referenceText: referenceCaption(task),
    requiredActions: required,
    ...(expectedPage ? { expectedPageName: expectedPage } : {}),
    ...(senderName && senderName !== uidFrom && senderName !== cleanUid ? { senderName } : {}),
    ...(model ? { model } : {}),
  });
}

type SavePassResult =
  | { status: 'stale_task' }
  | { status: 'invalid_path' }
  | { status: 'duplicate_same_user' }
  | { status: 'proof_cap' }
  | { status: 'no_new_action' }
  | { status: 'recorded'; isCompleted: number; closed: boolean; submissionId: string; storedPath: string };

function savePassAndMaybeClose(
  db: Database.Database,
  deps: HybridIngestDeps,
  input: {
    proofDir: string;
    task: HybridTaskRow;
    uidFrom: string;
    cleanUid: string;
    displayName: string;
    imageUrl: string;
    proofJpeg: Buffer;
    hashHex: string;
    analysis: ProofAnalysis;
    required: ActionType[];
    now: number;
    newId: () => string;
  }
): SavePassResult {
  const submissionId = input.newId();
  let storedPath: string;
  try {
    storedPath = proofJpegPath(input.proofDir, input.task.id, submissionId);
  } catch {
    return { status: 'invalid_path' };
  }
  writeProofFile(input.proofDir, input.task.id, submissionId, input.proofJpeg);
  let saved: RecordPassOutcome;
  try {
    saved = recordPassAtomic(db, {
      submissionId,
      task: input.task,
      uidFrom: input.uidFrom,
      cleanUid: input.cleanUid,
      displayName: input.displayName,
      imageUrl: input.imageUrl,
      storedPath,
      hashHex: input.hashHex,
      analysis: input.analysis,
      required: input.required,
      now: input.now,
    });
  } catch (err) {
    fs.rmSync(storedPath, { force: true });
    throw err;
  }
  if (saved.status !== 'recorded') {
    fs.rmSync(storedPath, { force: true });
    return saved;
  }
  const closed = saved.closed;
  if (saved.isCompleted) {
    clearMissingTimer(input.task.id, input.cleanUid || input.uidFrom);
    if (closed) {
      evictSampleCache(input.task.id);
      clearMissingTimersForTask(input.task.id);
      if (deps.kickReport) {
        void Promise.resolve(deps.kickReport(input.task.id)).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[TaskProofWorker] kick báo cáo ${input.task.short_code} lỗi:`, msg);
        });
      }
    }
  }
  return {
    status: 'recorded',
    isCompleted: saved.isCompleted,
    closed,
    submissionId,
    storedPath,
  };
}

type RecordPassOutcome =
  | { status: 'stale_task' }
  | { status: 'duplicate_same_user' }
  | { status: 'proof_cap' }
  | { status: 'no_new_action' }
  | { status: 'recorded'; isCompleted: number; closed: boolean };

function recordPassAtomic(
  db: Database.Database,
  input: {
    submissionId: string;
    task: HybridTaskRow;
    uidFrom: string;
    cleanUid: string;
    displayName: string;
    imageUrl: string;
    storedPath: string;
    hashHex: string;
    analysis: ProofAnalysis;
    required: ActionType[];
    now: number;
  }
): RecordPassOutcome {
  const needLike = input.required.includes('like') ? 1 : 0;
  const needCmt = input.required.includes('cmt') ? 1 : 0;
  const needShare = input.required.includes('share') ? 1 : 0;
  return db.transaction((): RecordPassOutcome => {
    const task = input.task;
    const current = db.prepare(
      `SELECT 1 FROM tasks WHERE id = ? AND status IN ('collecting', 'overdue')
         AND engine = 'hybrid' AND zca_group_id IS ? AND required_actions = ?
         AND post_type = ? AND sample_stored_path = ? AND reference_text IS ? AND sample_meta IS ?`
    ).get(task.id, task.zca_group_id, task.required_actions, task.post_type,
      task.sample_stored_path, task.reference_text, task.sample_meta);
    if (!current || sampleFileVersion(task.sample_stored_path) !== task.sampleVersion) {
      return { status: 'stale_task' };
    }
    // Re-check bên trong transaction để chặn race giữa 2 luồng Gemini song song của cùng người.
    if (hasSameUserDuplicateHash(db, [input.task.id], input.uidFrom, input.cleanUid, input.hashHex)) {
      return { status: 'duplicate_same_user' };
    }
    if (usefulProofCount(db, input.task.id, input.uidFrom, input.cleanUid, input.required) >= GROUP_PROOF_CAP) {
      return { status: 'proof_cap' };
    }
    const prev = readProgress(db, input.task.id, input.uidFrom, input.cleanUid);
    if (!addsRequiredAction(input.required, input.analysis, prev)) {
      return { status: 'no_new_action' };
    }

    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path,
         match_score, created_at, proof_origin, phash,
         detected_like, detected_cmt, detected_share, verdict
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'group', ?, ?, ?, ?, 'PASS')`
    ).run(
      input.submissionId,
      input.task.id,
      input.uidFrom,
      input.displayName,
      input.imageUrl,
      input.storedPath,
      input.analysis.confidence,
      input.now,
      input.hashHex,
      input.analysis.has_liked ? 1 : 0,
      input.analysis.has_commented ? 1 : 0,
      input.analysis.has_shared ? 1 : 0
    );
    const liked = Math.max(prev?.has_liked ?? 0, input.analysis.has_liked ? 1 : 0);
    const cmt = Math.max(prev?.has_commented ?? 0, input.analysis.has_commented ? 1 : 0);
    const shared = Math.max(prev?.has_shared ?? 0, input.analysis.has_shared ? 1 : 0);
    const isCompleted = liked >= needLike && cmt >= needCmt && shared >= needShare ? 1 : 0;
    db.prepare(
      `INSERT INTO task_member_progress (
         task_id, uid_from, display_name, has_liked, has_commented, has_shared,
         is_completed, updated_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, uid_from) DO UPDATE SET
         display_name = excluded.display_name,
         has_liked = excluded.has_liked,
         has_commented = excluded.has_commented,
         has_shared = excluded.has_shared,
         is_completed = excluded.is_completed,
         updated_at = excluded.updated_at,
         completed_at = COALESCE(task_member_progress.completed_at, excluded.completed_at)`
    ).run(
      input.task.id,
      input.uidFrom,
      input.displayName,
      liked,
      cmt,
      shared,
      isCompleted,
      input.now,
      isCompleted ? input.now : null
    );
    const closed = Boolean(isCompleted) && closeTaskIfQuotaReached(db, input.task.id);
    return { status: 'recorded', isCompleted, closed };
  }).immediate();
}

function clearMissingTimerKey(key: string): void {
  const timer = missingActionTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  missingActionTimers.delete(key);
}

function clearMissingTimer(taskId: string, uidFrom: string): void {
  clearMissingTimerKey(`${taskId}:${uidFrom}`);
}

export function clearMissingTimersForTask(taskId: string): void {
  for (const key of missingActionTimers.keys()) {
    if (key.startsWith(`${taskId}:`)) clearMissingTimerKey(key);
  }
}

function scheduleMissing(
  db: Database.Database,
  deps: HybridIngestDeps,
  zcaGroupId: string,
  uidFrom: string,
  cleanUid: string,
  displayName: string,
  taskId: string
): void {
  const timerUid = cleanUid || uidFrom;
  const key = `${taskId}:${timerUid}`;
  clearMissingTimer(taskId, timerUid);
  const timer = setTimeout(() => {
    missingActionTimers.delete(key);
    void notifyMissing(db, deps, zcaGroupId, uidFrom, timerUid, displayName, taskId).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[TaskProofWorker] notifyMissing lỗi:', msg);
    });
  }, MISSING_ACTION_MS);
  timer.unref?.();
  missingActionTimers.set(key, timer);
}

async function notifyMissing(
  db: Database.Database,
  deps: HybridIngestDeps,
  zcaGroupId: string,
  uidFrom: string,
  cleanUid: string,
  displayName: string,
  taskId: string
): Promise<void> {
  try {
    const latest = db
      .prepare(
        `SELECT p.has_liked, p.has_commented, p.has_shared, p.is_completed, t.required_actions, t.short_code, t.link
         FROM task_member_progress p
         JOIN tasks t ON t.id = p.task_id
         WHERE p.task_id = ? AND (p.uid_from = ? OR p.uid_from = ?) AND t.status IN ('collecting', 'overdue')`
      )
      .get(taskId, uidFrom, cleanUid) as
      | {
          has_liked: number;
          has_commented: number;
          has_shared: number;
          is_completed: number;
          required_actions: string;
          short_code: string;
          link: string;
        }
      | undefined;
    if (!latest || latest.is_completed === 1) return;
    if (deps.isScanningTask?.(taskId) || deps.hasPendingProofForMember?.(zcaGroupId, uidFrom)) {
      scheduleMissing(db, deps, zcaGroupId, uidFrom, cleanUid, displayName, taskId);
      return;
    }
    const text = formatMissingProofReply({
      link: latest.link,
      required: parseActionsJson(latest.required_actions) ?? ['like'],
      hasLiked: latest.has_liked === 1,
      hasCommented: latest.has_commented === 1,
      hasShared: latest.has_shared === 1,
    });
    if (!text) return;
    await mention(deps, zcaGroupId, uidFrom, displayName, text);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProofWorker] notifyMissing thất bại:', msg);
  }
}

export function clearAllHybridTimers(): void {
  for (const timer of missingActionTimers.values()) clearTimeout(timer);
  missingActionTimers.clear();
}

export function _resetHybridTimersForTests(): void {
  clearAllHybridTimers();
}
