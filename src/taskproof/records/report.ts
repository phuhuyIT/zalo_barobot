/**
 * report.ts
 *
 * T6 — báo cáo hoàn thành.
 * Official bot sendPhoto chỉ nhận 1 ảnh mỗi tin nhắn, nên ảnh minh chứng được
 * worker gửi qua zca-js thành 1 album tới Zalo cá nhân của admin
 * (admin_zca_uid). Câu "Đã báo cáo task …" gửi qua official bot vào
 * admin_official_chat_id. Không gửi nhóm báo cáo hay nhóm task.
 * Một ảnh chết: log + bỏ qua, không hủy cả báo cáo.
 * /huy (cancelled) không vào hàng đợi này. Xóa proofs sau khi set reported_at.
 */

import Database from 'better-sqlite3';
import { getDatabase } from '../../store';
import { getSharedZaloClient } from '../../core/zaloClient';
import { getProofDir } from '../env';
import { postSendReportAlbum, SendReportAlbumResult } from '../http/workerClient';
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
  link: string;
  reference_text: string;
  required_count: number;
}

export interface ReportSendDeps {
  sendReportAlbum?: (input: {
    taskId: string;
    userId: string;
    submissions: ReportSubmission[];
  }) => Promise<SendReportAlbumResult>;
  sendMessage?: (chatId: string, text: string) => Promise<unknown>;
  proofDir?: string;
  now?: () => number;
  /** Chat 1-1 official bot nhận câu "Đã báo cáo task …". Mặc định admin_official_chat_id. */
  getAdminChatId?: () => string;
  /** UID Zalo cá nhân nhận album ảnh minh chứng. Mặc định admin_zca_uid. */
  getAdminZcaUid?: () => string;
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
  destination: 'admin_dm' | 'admin_zca_dm' | null;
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

function defaultSendMessage(chatId: string, text: string): Promise<unknown> {
  return getSharedZaloClient().sendMessage(chatId, text);
}

function defaultSendReportAlbum(input: {
  taskId: string;
  userId: string;
  submissions: ReportSubmission[];
}): Promise<SendReportAlbumResult> {
  return postSendReportAlbum({
    task_id: input.taskId,
    user_id: input.userId,
    submissions: input.submissions.map((sub) => ({
      id: sub.id,
      stored_path: sub.stored_path,
      image_url: sub.image_url,
    })),
  });
}

function stripMemberUid(raw: string): string {
  const value = (raw || '').trim();
  if (!value) return '';
  const match = value.match(/^(.+)_(\d+)$/);
  return match ? match[1] : value;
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

function resolveAdminReportChatId(
  db: Database.Database,
  getAdminChatId?: () => string
): string {
  return (
    getAdminChatId ? getAdminChatId() : getTaskproofSetting('admin_official_chat_id', db) || ''
  ).trim();
}

function resolveAdminZcaUid(
  db: Database.Database,
  getAdminZcaUid?: () => string
): string {
  const raw = getAdminZcaUid
    ? getAdminZcaUid()
    : getTaskproofSetting('admin_zca_uid', db) || '';
  return stripMemberUid(raw);
}

async function notifyAdminReported(
  adminChatId: string,
  task: UnreportedTask,
  sendMessage: (chatId: string, text: string) => Promise<unknown>
): Promise<boolean> {
  if (!adminChatId) {
    console.warn(`[TaskProof] Không có admin_official_chat_id, bỏ qua báo đã báo cáo ${task.short_code}.`);
    return false;
  }
  try {
    await sendMessage(adminChatId, formatAdminReportedNotice(task.short_code));
    return true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[TaskProof] Không báo được admin task ${task.short_code}:`, msg);
    return false;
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
 * Gửi một task completed:
 * - Ảnh minh chứng gửi thành 1 album zca-js tới DM cá nhân admin (admin_zca_uid).
 * - Câu chữ "Đã báo cáo task …" gửi sau khi ảnh đã tới qua official bot vào admin_official_chat_id.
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
  const sendAlbum = deps.sendReportAlbum ?? defaultSendReportAlbum;
  const sendMessage = deps.sendMessage ?? defaultSendMessage;
  const proofDir = deps.proofDir ?? getProofDir();
  const now = deps.now ?? Date.now;
  const submissions = listSubmissionsForTask(task.id, db);
  const adminChatId = resolveAdminReportChatId(db, deps.getAdminChatId);

  if (submissions.length === 0) {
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
    if (!(await notifyAdminReported(adminChatId, task, sendMessage))) {
      return {
        taskId: task.id,
        shortCode: task.short_code,
        reported: false,
        photosSent: 0,
        photosSkipped: 0,
        destination: null,
        error: 'admin notification failed',
      };
    }
    const marked = markReported(db, task.id, now(), proofDir);
    if (!marked) return alreadyReportedResult(task);
    return {
      taskId: task.id,
      shortCode: task.short_code,
      reported: true,
      photosSent: 0,
      photosSkipped: 0,
      destination: 'admin_dm',
    };
  }

  const adminZcaUid = resolveAdminZcaUid(db, deps.getAdminZcaUid);
  if (!adminZcaUid) {
    console.warn(`[TaskProof] Không có admin_zca_uid, bỏ qua báo cáo ${task.short_code}.`);
    return {
      taskId: task.id,
      shortCode: task.short_code,
      reported: false,
      photosSent: 0,
      photosSkipped: 0,
      destination: null,
      error: 'no admin zca uid',
    };
  }

  let delivered: SendReportAlbumResult;
  try {
    delivered = await sendAlbum({
      taskId: task.id,
      userId: adminZcaUid,
      submissions,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TaskProof] Gửi album báo cáo ${task.short_code} thất bại:`, msg);
    delivered = {
      ok: false,
      photosSent: 0,
      photosSkipped: submissions.length,
      batches: 0,
      error: msg,
    };
  }

  if (!delivered.ok || delivered.photosSent <= 0) {
    return {
      taskId: task.id,
      shortCode: task.short_code,
      reported: false,
      photosSent: delivered.photosSent,
      photosSkipped: delivered.photosSkipped,
      destination: null,
      error: delivered.error || 'admin photo send failed',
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
    destination: 'admin_zca_dm',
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
