/**
 * report.ts
 *
 * T6 — báo cáo hoàn thành (official bot only).
 * sendPhoto chỉ nhận URL https (không đường dẫn đĩa).
 * Ảnh minh chứng và câu "Đã báo cáo task …" chỉ vào chat 1-1 admin
 * (admin_official_chat_id). Không gửi nhóm báo cáo hay nhóm task.
 * Ảnh không có caption. Một ảnh chết: log + bỏ qua, không hủy cả báo cáo.
 * /huy (cancelled) không vào hàng đợi này. Xóa proofs sau khi set reported_at.
 */

import Database from 'better-sqlite3';
import { getDatabase } from '../../store';
import { getSharedZaloClient } from '../../core/zaloClient';
import { withTimeout } from '../asyncTimeout';
import { buildTokenGatedUrl, getProofDir } from '../env';
import { deleteTaskProofDir } from './lifecycle';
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
  report_group_id: string;
  link: string;
  reference_text: string;
  required_count: number;
}

export interface ReportSendDeps {
  sendPhoto?: (chatId: string, photoUrl: string, caption?: string) => Promise<unknown>;
  sendMessage?: (chatId: string, text: string) => Promise<unknown>;
  proofFileUrl?: (submissionId: string) => string;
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
          `SELECT id, short_code, official_chat_id, report_group_id, link, reference_text, required_count
           FROM tasks
           WHERE status = 'completed' AND reported_at IS NULL AND id = ?
           ORDER BY created_at ASC`
        )
        .all(taskId) as UnreportedTask[];
    }
    return db
      .prepare(
        `SELECT id, short_code, official_chat_id, report_group_id, link, reference_text, required_count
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
       FROM submissions WHERE task_id = ? ORDER BY created_at ASC`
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

async function deliverPhotosToChat(
  chatId: string,
  task: UnreportedTask,
  submissions: ReportSubmission[],
  deps: Required<Pick<ReportSendDeps, 'sendPhoto'>> & {
    proofFileUrl: (id: string) => string;
  }
): Promise<{ photosSent: number; photosSkipped: number }> {
  let photosSent = 0;
  let photosSkipped = 0;
  for (const sub of submissions) {
    try {
      const outcome = await sendOneProofPhoto(
        chatId,
        sub,
        task.short_code,
        deps.sendPhoto,
        deps.proofFileUrl
      );
      if (outcome === 'ok') photosSent += 1;
      else photosSkipped += 1;
    } catch (err: unknown) {
      photosSkipped += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[TaskProof] Ảnh ${sub.id} lỗi, bỏ qua:`, msg);
    }
  }
  return { photosSent, photosSkipped };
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
  const proofDir = deps.proofDir ?? getProofDir();
  const now = deps.now ?? Date.now;
  const submissions = listSubmissionsForTask(task.id, db);

  const photoDeps = { sendPhoto, proofFileUrl };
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
