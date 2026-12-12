/**
 * Hoàn tác một hành động mà ảnh thu được gán nhầm, khi task còn đang mở.
 * Ảnh giữ lại để xem. Hành động đó được tính lại là chưa làm.
 */

import Database from 'better-sqlite3';
import { ActionType, parseActionsJson } from '../actionParser';
import { stripMemberId } from '../worker/memberCache';

export type UndoProofAction = 'like' | 'cmt' | 'share' | 'submit';

export type UndoProofResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

const ACTION_COLUMN: Record<Exclude<UndoProofAction, 'submit'>, string> = {
  like: 'detected_like',
  cmt: 'detected_cmt',
  share: 'detected_share',
};

interface SubmissionRow {
  id: string;
  task_id: string;
  uid_from: string;
  proof_origin: string | null;
  verdict: string | null;
  detected_like: number;
  detected_cmt: number;
  detected_share: number;
}

interface TaskRow {
  id: string;
  status: string;
  required_actions: string | null;
}

function requiredActions(raw: string | null): ActionType[] {
  const parsed = parseActionsJson(raw) ?? ['like'];
  return parsed.length > 0 ? parsed : ['like'];
}

export function undoCollectedProof(
  db: Database.Database,
  taskId: string,
  submissionId: string,
  action: UndoProofAction
): UndoProofResult {
  const task = db
    .prepare(`SELECT id, status, required_actions FROM tasks WHERE id = ?`)
    .get(taskId) as TaskRow | undefined;
  if (!task) return { ok: false, status: 404, error: 'Không tìm thấy việc.' };
  if (task.status !== 'collecting' && task.status !== 'overdue') {
    return { ok: false, status: 409, error: 'Chỉ hoàn tác khi việc đang mở. Ảnh đã xóa sau khi đóng.' };
  }

  const submission = db
    .prepare(
      `SELECT id, task_id, uid_from, proof_origin, verdict, detected_like, detected_cmt, detected_share
       FROM submissions WHERE id = ? AND task_id = ?`
    )
    .get(submissionId, taskId) as SubmissionRow | undefined;
  if (!submission) return { ok: false, status: 404, error: 'Không tìm thấy ảnh đã thu.' };
  if (submission.proof_origin === 'sample') {
    return { ok: false, status: 409, error: 'Không hoàn tác ảnh mẫu.' };
  }

  const run = db.transaction((): UndoProofResult => {
    if (action === 'submit') {
      if (submission.verdict === 'UNDO') {
        return { ok: false, status: 409, error: 'Ảnh này đã được bỏ tính.' };
      }
      db.prepare(`UPDATE submissions SET verdict = 'UNDO' WHERE id = ? AND task_id = ?`).run(
        submissionId,
        taskId
      );
    } else {
      const column = ACTION_COLUMN[action];
      const flagged =
        action === 'like'
          ? submission.detected_like === 1
          : action === 'cmt'
            ? submission.detected_cmt === 1
            : submission.detected_share === 1;
      if (!flagged || submission.verdict === 'UNDO') {
        return { ok: false, status: 409, error: 'Ảnh này không được tính cho hành động đó.' };
      }
      db.prepare(`UPDATE submissions SET ${column} = 0 WHERE id = ? AND task_id = ?`).run(
        submissionId,
        taskId
      );
    }

    recomputeMemberProgress(db, task, submission.uid_from);
    return { ok: true };
  });
  return run();
}

function recomputeMemberProgress(db: Database.Database, task: TaskRow, uidFrom: string): void {
  const clean = stripMemberId(uidFrom) || uidFrom;
  const flags = db
    .prepare(
      `SELECT
         MAX(CASE WHEN detected_like = 1 THEN 1 ELSE 0 END) AS has_liked,
         MAX(CASE WHEN detected_cmt = 1 THEN 1 ELSE 0 END) AS has_commented,
         MAX(CASE WHEN detected_share = 1 THEN 1 ELSE 0 END) AS has_shared
       FROM submissions
       WHERE task_id = ?
         AND (uid_from = ? OR uid_from = ?)
         AND (proof_origin IS NULL OR proof_origin = 'group')
         AND (verdict IS NULL OR verdict != 'UNDO')`
    )
    .get(task.id, uidFrom, clean) as {
    has_liked: number | null;
    has_commented: number | null;
    has_shared: number | null;
  };
  const liked = Number(flags?.has_liked || 0) === 1 ? 1 : 0;
  const commented = Number(flags?.has_commented || 0) === 1 ? 1 : 0;
  const shared = Number(flags?.has_shared || 0) === 1 ? 1 : 0;
  const required = requiredActions(task.required_actions);
  const needLike = required.includes('like') ? 1 : 0;
  const needCmt = required.includes('cmt') ? 1 : 0;
  const needShare = required.includes('share') ? 1 : 0;
  const done = liked >= needLike && commented >= needCmt && shared >= needShare ? 1 : 0;
  const now = Date.now();
  db.prepare(
    `UPDATE task_member_progress
     SET has_liked = ?,
         has_commented = ?,
         has_shared = ?,
         is_completed = ?,
         completed_at = CASE WHEN ? = 1 THEN COALESCE(completed_at, ?) ELSE NULL END,
         updated_at = ?
     WHERE task_id = ? AND (uid_from = ? OR uid_from = ?)`
  ).run(liked, commented, shared, done, done, now, now, task.id, uidFrom, clean);
}
