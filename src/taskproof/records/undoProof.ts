/**
 * Hoàn tác một hành động mà ảnh thu được gán nhầm, khi task còn đang mở.
 * Hành động đó được tính lại là chưa làm. Khi ảnh không còn tính hành động nào,
 * file JPEG được xóa và đường dẫn bị bỏ để trang không giữ ảnh trong bộ nhớ.
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { ActionType, parseActionsJson } from '../actionParser';
import { getProofDir } from '../env';
import { stripMemberId } from '../worker/memberCache';
import { proofDirectory } from './proofPath';

export type UndoProofAction = 'like' | 'cmt' | 'share' | 'submit' | 'drop';

export type UndoProofResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

const ACTION_COLUMN: Record<Exclude<UndoProofAction, 'submit' | 'drop'>, string> = {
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
  stored_path: string | null;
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
      `SELECT id, task_id, uid_from, proof_origin, verdict, stored_path,
              detected_like, detected_cmt, detected_share
       FROM submissions WHERE id = ? AND task_id = ?`
    )
    .get(submissionId, taskId) as SubmissionRow | undefined;
  if (!submission) return { ok: false, status: 404, error: 'Không tìm thấy ảnh đã thu.' };
  if (submission.proof_origin === 'sample') {
    return { ok: false, status: 409, error: 'Không hoàn tác ảnh mẫu.' };
  }

  const run = db.transaction((): UndoProofResult => {
    if (action === 'drop' || action === 'submit') {
      if (submission.verdict === 'UNDO') {
        return { ok: false, status: 409, error: 'Ảnh này đã được bỏ tính.' };
      }
      if (action === 'drop') {
        db.prepare(
          `UPDATE submissions
           SET detected_like = 0, detected_cmt = 0, detected_share = 0
           WHERE id = ? AND task_id = ?`
        ).run(submissionId, taskId);
      } else {
        db.prepare(`UPDATE submissions SET verdict = 'UNDO' WHERE id = ? AND task_id = ?`).run(
          submissionId,
          taskId
        );
      }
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

    const fresh = db
      .prepare(
        `SELECT detected_like, detected_cmt, detected_share, stored_path
         FROM submissions WHERE id = ? AND task_id = ?`
      )
      .get(submissionId, taskId) as
      | {
          detected_like: number;
          detected_cmt: number;
          detected_share: number;
          stored_path: string | null;
        }
      | undefined;
    const spent =
      action === 'submit' ||
      !fresh ||
      (fresh.detected_like === 0 && fresh.detected_cmt === 0 && fresh.detected_share === 0);
    if (spent) {
      const storedPath = fresh?.stored_path ?? submission.stored_path;
      db.prepare(
        `UPDATE submissions SET verdict = 'UNDO', stored_path = NULL, phash = NULL WHERE id = ? AND task_id = ?`
      ).run(submissionId, taskId);
      releaseProofFile(task.id, storedPath);
    }

    recomputeMemberProgress(db, task, submission.uid_from);
    return { ok: true };
  });
  return run();
}

/** Xóa JPEG đã thu chỉ khi đường dẫn nằm trong thư mục minh chứng của việc. */
function releaseProofFile(taskId: string, storedPath: string | null): void {
  if (!storedPath) return;
  let root: string;
  try {
    root = proofDirectory(getProofDir(), taskId);
  } catch {
    return;
  }
  const resolved = path.resolve(storedPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return;
  fs.rmSync(resolved, { force: true });
}

function personKey(uid: string): string {
  return stripMemberId(uid) || uid.trim();
}

interface StoredProof {
  id: string;
  uid_from: string;
  detected_like: number;
  detected_cmt: number;
  detected_share: number;
  proof_origin: string | null;
  verdict: string | null;
  created_at: number;
}

function storedProofs(db: Database.Database, taskId: string): StoredProof[] {
  return db
    .prepare(
      `SELECT id, uid_from, detected_like, detected_cmt, detected_share, proof_origin, verdict, created_at
       FROM submissions
       WHERE task_id = ?
       ORDER BY created_at DESC, id DESC`
    )
    .all(taskId) as StoredProof[];
}

function countedProofsFor(db: Database.Database, taskId: string, uid: string): StoredProof[] {
  const clean = personKey(uid);
  return storedProofs(db, taskId).filter(
    (row) =>
      row.proof_origin !== 'sample' &&
      row.verdict !== 'UNDO' &&
      personKey(row.uid_from) === clean
  );
}

function recomputeMemberProgress(db: Database.Database, task: TaskRow, uidFrom: string): void {
  const clean = personKey(uidFrom);
  let liked = 0;
  let commented = 0;
  let shared = 0;
  for (const row of countedProofsFor(db, task.id, clean)) {
    if (row.detected_like === 1) liked = 1;
    if (row.detected_cmt === 1) commented = 1;
    if (row.detected_share === 1) shared = 1;
  }
  const required = requiredActions(task.required_actions);
  const needLike = required.includes('like') ? 1 : 0;
  const needCmt = required.includes('cmt') ? 1 : 0;
  const needShare = required.includes('share') ? 1 : 0;
  const done = liked >= needLike && commented >= needCmt && shared >= needShare ? 1 : 0;
  const now = Date.now();
  const targets = (
    db.prepare(`SELECT uid_from FROM task_member_progress WHERE task_id = ?`).all(task.id) as Array<{
      uid_from: string;
    }>
  ).filter((row) => personKey(row.uid_from) === clean);
  const update = db.prepare(
    `UPDATE task_member_progress
     SET has_liked = ?,
         has_commented = ?,
         has_shared = ?,
         is_completed = ?,
         completed_at = CASE WHEN ? = 1 THEN COALESCE(completed_at, ?) ELSE NULL END,
         updated_at = ?
     WHERE task_id = ? AND uid_from = ?`
  );
  for (const target of targets) {
    update.run(liked, commented, shared, done, done, now, now, task.id, target.uid_from);
  }
}
