/**
 * report.ts
 *
 * T6 — báo cáo hoàn thành (official bot only).
 * sendPhoto chỉ nhận URL https (không đường dẫn đĩa) và chỉ gửi 1 ảnh mỗi tin nhắn.
 * Task có >= 2 minh chứng được ghép thành 1 ảnh tổng hợp (collage) rồi gửi 1 lần sendPhoto.
 * Ảnh minh chứng và câu "Đã báo cáo task …" chỉ vào chat 1-1 admin
 * (admin_official_chat_id). Không gửi nhóm báo cáo hay nhóm task.
 * Ảnh không có caption. Một ảnh chết: log + bỏ qua, không hủy cả báo cáo.
 * /huy (cancelled) không vào hàng đợi này. Xóa proofs sau khi set reported_at.
 */

import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import Database from 'better-sqlite3';
import { getDatabase } from '../../store';
import { getSharedZaloClient } from '../../core/zaloClient';
import { withTimeout } from '../asyncTimeout';
import { buildTokenGatedUrl, getProofDir } from '../env';
import { downloadImageBytes } from '../worker/imageFetch';
import { loadSession } from '../worker/session';
import { deleteTaskProofDir } from './lifecycle';
import { reportCollagePath } from './proofPath';
import { buildReportCollage } from './reportCollage';
import { getTaskproofSetting } from './settings';
import { listMissingTaskproofTables } from './store';

export interface ReportSubmission {
  id: string;
  uid_from: string;
  display_name: string;
  image_url: string;
  stored_path: string | null;
  match_score: number;
  created_at: number;
}

export interface UnreportedTask {
  id: string;
  short_code: string;
  official_chat_id: string;
  link: string;
  reference_text: string;
  required_count: number;
}

export interface ReportSendDeps {
  sendPhoto?: (chatId: string, photoUrl: string, caption?: string) => Promise<unknown>;
  sendMessage?: (chatId: string, text: string) => Promise<unknown>;
  proofFileUrl?: (submissionId: string) => string;
  reportCollageUrl?: (taskId: string) => string;
  downloadImage?: (url: string) => Promise<Buffer | null>;
  proofDir?: string;
  now?: () => number;
  /** Chat 1-1 nhận ảnh và câu đã báo cáo. Mặc định admin_official_chat_id. */
  getAdminChatId?: () => string;
  /** Chỉ task này — kick ngay khi đủ quota / /dong. Cron không truyền. */
  taskId?: string;
  /** Trần thời gian gửi báo cáo mỗi lần cron quét để không chặn các tick sau. */
  maxDurationMs?: number;
}

export interface TaskReportResult {
  taskId: string;
  shortCode: string;
  reported: boolean;
  photosSent: number;
  photosSkipped: number;
  destination: 'admin_dm' | null;
  error?: string;
}

function dbOf(database?: Database.Database): Database.Database {
  return database || getDatabase();
}

/** Cùng process: kick HTTP + cron + /dong không gửi báo cáo hai lần. */
const inFlightReports = new Map<string, Promise<TaskReportResult>>();

export function resetReportInFlightForTests(): void {
  inFlightReports.clear();
}

function defaultSendPhoto(chatId: string, photoUrl: string, caption?: string): Promise<unknown> {
  return getSharedZaloClient().sendPhoto(chatId, photoUrl, caption);
}

function defaultSendMessage(chatId: string, text: string): Promise<unknown> {
  return getSharedZaloClient().sendMessage(chatId, text);
}

export function listUnreportedCompletedTasks(
  database?: Database.Database,
  taskId?: string
): UnreportedTask[] {
  try {
    if (listMissingTaskproofTables(dbOf(database)).length > 0) return [];
    const db = dbOf(database);
    if (taskId) {
      return db
        .prepare(
          `SELECT id, short_code, official_chat_id, link, reference_text, required_count
           FROM tasks
           WHERE status = 'completed' AND reported_at IS NULL AND id = ?
           ORDER BY created_at ASC`
        )
        .all(taskId) as UnreportedTask[];
    }
    return db
      .prepare(
        `SELECT id, short_code, official_chat_id, link, reference_text, required_count
         FROM tasks
         WHERE status = 'completed' AND reported_at IS NULL
         ORDER BY created_at ASC`
      )
      .all() as UnreportedTask[];
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProof] list unreported bỏ qua:', msg);
    return [];
  }
}

export function listSubmissionsForTask(
  taskId: string,
  database?: Database.Database
): ReportSubmission[] {
  const db = dbOf(database);
  const progress = db
    .prepare(`SELECT COUNT(*) AS n FROM task_member_progress WHERE task_id = ?`)
    .get(taskId) as { n: number };
  if (Number(progress?.n || 0) > 0) {
    return db
      .prepare(
        `SELECT id, uid_from, display_name, image_url, stored_path, match_score, created_at
         FROM (
           SELECT s.id, s.uid_from, s.display_name, s.image_url, s.stored_path, s.match_score, s.created_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY s.uid_from
                    ORDER BY s.created_at ASC, s.id ASC
                  ) AS proof_rank
           FROM submissions s
           JOIN task_member_progress p
             ON p.task_id = s.task_id AND p.uid_from = s.uid_from AND p.is_completed = 1
           JOIN tasks t ON t.id = s.task_id
           WHERE s.task_id = ?
             AND s.proof_origin = 'group'
             AND (s.verdict = 'PASS' OR s.verdict IS NULL)
             AND (
               (s.detected_like = 1 AND instr(t.required_actions, '"like"') > 0)
               OR (s.detected_cmt = 1 AND instr(t.required_actions, '"cmt"') > 0)
               OR (s.detected_share = 1 AND instr(t.required_actions, '"share"') > 0)
             )
         )
         WHERE proof_rank <= 3
         ORDER BY uid_from ASC, created_at ASC`
      )
      .all(taskId) as ReportSubmission[];
  }
  return db
    .prepare(
      `SELECT id, uid_from, display_name, image_url, stored_path, match_score, created_at
       FROM submissions
       WHERE task_id = ? AND (verdict IS NULL OR verdict != 'UNDO')
       ORDER BY created_at ASC`
    )
    .all(taskId) as ReportSubmission[];
}

export function formatAdminReportedNotice(shortCode: string): string {
  return `Đã báo cáo task ${shortCode}.`;
}

function isHttpsUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

const SEND_PHOTO_TIMEOUT_MS = 15_000;

async function sendOneProofPhoto(
  chatId: string,
  sub: ReportSubmission,
  shortCode: string,
  sendPhoto: (chatId: string, photoUrl: string, caption?: string) => Promise<unknown>,
  proofFileUrl: (submissionId: string) => string
): Promise<'ok' | 'skip'> {
  if (isHttpsUrl(sub.image_url)) {
    try {
      await withTimeout(sendPhoto(chatId, sub.image_url), SEND_PHOTO_TIMEOUT_MS, 'sendPhoto timeout');
      return 'ok';
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[TaskProof] sendPhoto CDN thất bại ${sub.id}:`, msg);
    }
  }
  const fileUrl = proofFileUrl(sub.id);
  if (isHttpsUrl(fileUrl)) {
    try {
      await withTimeout(sendPhoto(chatId, fileUrl), SEND_PHOTO_TIMEOUT_MS, 'sendPhoto timeout');
      return 'ok';
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[TaskProof] sendPhoto file URL fallback thất bại ${sub.id}:`, msg);
    }
  }
  console.warn(`[TaskProof] Bỏ qua ảnh chết ${sub.id} (task ${shortCode})`);
  return 'skip';
}

function resolveInsideRoot(rootDir: string, filePath: string): string | null {
  if (!filePath) return null;
  const root = path.resolve(rootDir);
  const resolved = path.resolve(filePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

async function loadSubmissionBytes(
  sub: ReportSubmission,
  proofDir: string,
  downloadImage: (url: string) => Promise<Buffer | null>
): Promise<Buffer | null> {
  if (sub.stored_path) {
    const jailed = resolveInsideRoot(proofDir, sub.stored_path);
    if (jailed) {
      try {
        const buf = await fsp.readFile(jailed);
        if (buf.length > 0) return buf;
      } catch {
        // file đã mất hoặc chưa ghi kịp — thử tải lại từ CDN nếu có
      }
    }
  }
  if (isHttpsUrl(sub.image_url)) {
    try {
      const buf = await downloadImage(sub.image_url);
      if (buf && buf.length > 0) return buf;
    } catch {
      return null;
    }
  }
  return null;
}

function writeCollageAtomic(filePath: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, filePath);
  } catch (err: unknown) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

async function deliverPhotosToChat(
  chatId: string,
  task: UnreportedTask,
  submissions: ReportSubmission[],
  deps: Required<Pick<ReportSendDeps, 'sendPhoto'>> & {
    proofFileUrl: (id: string) => string;
    reportCollageUrl: (taskId: string) => string;
    downloadImage: (url: string) => Promise<Buffer | null>;
    proofDir: string;
  }
): Promise<{ photosSent: number; photosSkipped: number }> {
  if (submissions.length === 0) {
    return { photosSent: 0, photosSkipped: 0 };
  }

  if (submissions.length === 1) {
    try {
      const outcome = await sendOneProofPhoto(
        chatId,
        submissions[0],
        task.short_code,
        deps.sendPhoto,
        deps.proofFileUrl
      );
      return outcome === 'ok'
        ? { photosSent: 1, photosSkipped: 0 }
        : { photosSent: 0, photosSkipped: 1 };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[TaskProof] Ảnh ${submissions[0].id} lỗi, bỏ qua:`, msg);
      return { photosSent: 0, photosSkipped: 1 };
    }
  }

  const loaded: Buffer[] = [];
  let missingCount = 0;
  for (const sub of submissions) {
    const buf = await loadSubmissionBytes(sub, deps.proofDir, deps.downloadImage);
    if (buf) {
      loaded.push(buf);
    } else {
      missingCount += 1;
      console.warn(`[TaskProof] Bỏ qua ảnh chết ${sub.id} (task ${task.short_code})`);
    }
  }

  if (loaded.length === 0) {
    return { photosSent: 0, photosSkipped: submissions.length };
  }

  let collage;
  try {
    collage = await buildReportCollage(loaded);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TaskProof] Ghép ảnh báo cáo thất bại (task ${task.short_code}):`, msg);
    return { photosSent: 0, photosSkipped: submissions.length };
  }

  if (!collage || collage.included === 0) {
    return { photosSent: 0, photosSkipped: submissions.length };
  }

  const photosSkipped = missingCount + collage.skipped;
  try {
    const targetPath = reportCollagePath(deps.proofDir, task.id);
    writeCollageAtomic(targetPath, collage.buffer);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TaskProof] Ghi ảnh tổng hợp thất bại (task ${task.short_code}):`, msg);
    return { photosSent: 0, photosSkipped: submissions.length };
  }

  const collageUrl = deps.reportCollageUrl(task.id);
  if (!isHttpsUrl(collageUrl)) {
    console.warn(`[TaskProof] Không tạo được URL HTTPS cho ảnh tổng hợp (task ${task.short_code})`);
    return { photosSent: 0, photosSkipped: submissions.length };
  }

  try {
    await withTimeout(deps.sendPhoto(chatId, collageUrl), SEND_PHOTO_TIMEOUT_MS, 'sendPhoto timeout');
    return { photosSent: collage.included, photosSkipped };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TaskProof] sendPhoto ảnh tổng hợp thất bại (task ${task.short_code}):`, msg);
    return { photosSent: 0, photosSkipped: submissions.length };
  }
}

function photosLanded(submissionCount: number, photosSent: number): boolean {
  return submissionCount === 0 || photosSent > 0;
}

function resolveAdminReportChatId(
  db: Database.Database,
  getAdminChatId?: () => string
): string {
  return (
    getAdminChatId ? getAdminChatId() : getTaskproofSetting('admin_official_chat_id', db) || ''
  ).trim();
}

async function notifyAdminReported(
  adminChatId: string,
  task: UnreportedTask,
  sendMessage: (chatId: string, text: string) => Promise<unknown>
): Promise<void> {
  if (!adminChatId) {
    console.warn(`[TaskProof] Không có admin_official_chat_id, bỏ qua báo đã báo cáo ${task.short_code}.`);
    return;
  }
  try {
    await sendMessage(adminChatId, formatAdminReportedNotice(task.short_code));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[TaskProof] Không báo được admin task ${task.short_code}:`, msg);
  }
}

function markReported(
  db: Database.Database,
  taskId: string,
  now: number,
  proofDir: string
): boolean {
  const result = db
    .prepare(
      `UPDATE tasks SET reported_at = ?
       WHERE id = ? AND status = 'completed' AND reported_at IS NULL`
    )
    .run(now, taskId);
  if (Number(result.changes || 0) === 0) return false;
  deleteTaskProofDir(taskId, proofDir);
  return true;
}

function alreadyReportedResult(task: UnreportedTask): TaskReportResult {
  return {
    taskId: task.id,
    shortCode: task.short_code,
    reported: true,
    photosSent: 0,
    photosSkipped: 0,
    destination: null,
    error: 'already_reported',
  };
}

function isAlreadyReported(db: Database.Database, taskId: string): boolean {
  const row = db
    .prepare(`SELECT status, reported_at FROM tasks WHERE id = ?`)
    .get(taskId) as { status: string; reported_at: number | null } | undefined;
  return !row || row.status !== 'completed' || row.reported_at != null;
}

/**
 * Gửi một task completed vào chat 1-1 admin. Ảnh chết không hủy báo cáo.
 * Câu chữ gửi sau khi ảnh đã tới, cùng chat đó.
 * Kick ngay + cron cùng process: một lần gửi (in-flight + reported_at).
 */
export async function sendTaskCompletionReport(
  task: UnreportedTask,
  database?: Database.Database,
  deps: ReportSendDeps = {}
): Promise<TaskReportResult> {
  const existing = inFlightReports.get(task.id);
  if (existing) return existing;
  const run = sendTaskCompletionReportOnce(task, database, deps);
  inFlightReports.set(task.id, run);
  try {
    return await run;
  } finally {
    if (inFlightReports.get(task.id) === run) inFlightReports.delete(task.id);
  }
}

async function sendTaskCompletionReportOnce(
  task: UnreportedTask,
  database: Database.Database | undefined,
  deps: ReportSendDeps
): Promise<TaskReportResult> {
  const db = dbOf(database);
  if (isAlreadyReported(db, task.id)) return alreadyReportedResult(task);
  const sendPhoto = deps.sendPhoto ?? defaultSendPhoto;
  const sendMessage = deps.sendMessage ?? defaultSendMessage;
  const proofFileUrl = deps.proofFileUrl ?? ((id: string) => buildTokenGatedUrl(`/internal/taskproof/file/${id}`));
  const reportCollageUrl =
    deps.reportCollageUrl ?? ((id: string) => buildTokenGatedUrl(`/internal/taskproof/report/${id}`));
  const downloadImage =
    deps.downloadImage ?? ((url: string) => downloadImageBytes(url, { session: loadSession() }));
  const proofDir = deps.proofDir ?? getProofDir();
  const now = deps.now ?? Date.now;
  const submissions = listSubmissionsForTask(task.id, db);

  const photoDeps = { sendPhoto, proofFileUrl, reportCollageUrl, downloadImage, proofDir };
  const adminChatId = resolveAdminReportChatId(db, deps.getAdminChatId);
  if (!adminChatId) {
    console.warn(`[TaskProof] Không có admin_official_chat_id, bỏ qua báo cáo ${task.short_code}.`);
    return {
      taskId: task.id,
      shortCode: task.short_code,
      reported: false,
      photosSent: 0,
      photosSkipped: 0,
      destination: null,
      error: 'no admin chat id',
    };
  }

  const delivered = await deliverPhotosToChat(adminChatId, task, submissions, photoDeps);
  if (!photosLanded(submissions.length, delivered.photosSent)) {
    return {
      taskId: task.id,
      shortCode: task.short_code,
      reported: false,
      photosSent: delivered.photosSent,
      photosSkipped: delivered.photosSkipped,
      destination: null,
      error: 'admin photo send failed',
    };
  }

  const marked = markReported(db, task.id, now(), proofDir);
  if (!marked) return alreadyReportedResult(task);
  await notifyAdminReported(adminChatId, task, sendMessage);
  return {
    taskId: task.id,
    shortCode: task.short_code,
    reported: true,
    photosSent: delivered.photosSent,
    photosSkipped: delivered.photosSkipped,
    destination: 'admin_dm',
  };
}

/**
 * Quét completed AND reported_at IS NULL. Lỗi một task không chặn các task còn lại.
 * deps.taskId: chỉ kick task vừa đóng (quota / /dong); cron không truyền.
 */
export async function reportUnreportedCompletedTasks(
  database?: Database.Database,
  deps: ReportSendDeps = {}
): Promise<TaskReportResult[]> {
  const db = dbOf(database);
  const results: TaskReportResult[] = [];
  const startedAt = Date.now();
  for (const task of listUnreportedCompletedTasks(db, deps.taskId)) {
    if (deps.maxDurationMs && Date.now() - startedAt >= deps.maxDurationMs) {
      console.warn(`[TaskProof] Hết ngân sách ${deps.maxDurationMs}ms báo cáo trong tick — phần còn lại chạy ở tick sau.`);
      break;
    }
    try {
      results.push(await sendTaskCompletionReport(task, db, deps));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[TaskProof] Báo cáo ${task.short_code} lỗi:`, msg);
      results.push({
        taskId: task.id,
        shortCode: task.short_code,
        reported: false,
        photosSent: 0,
        photosSkipped: 0,
        destination: null,
        error: msg,
      });
    }
  }
  return results;
}

/** Kick ngay sau quota / /dong. Cron phút vẫn quét phần còn lại. */
export async function kickTaskCompletionReport(
  taskId: string,
  database?: Database.Database,
  deps: ReportSendDeps = {}
): Promise<TaskReportResult[]> {
  return reportUnreportedCompletedTasks(database, { ...deps, taskId });
}
