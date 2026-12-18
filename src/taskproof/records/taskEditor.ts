/**
 * /suatask — đổi required_actions hoặc post_type khi task đang mở hoặc đã đóng.
 * Tính lại is_completed. Mở lại task chỉ khi báo cáo chưa gửi.
 */

import Database from 'better-sqlite3';
import { ActionType } from '../actionParser';
import { closeTaskIfQuotaReached, countDistinctSubmitters } from './lifecycle';
import { getDatabase } from '../../store';

export interface TaskEditResult {
  finalActions: ActionType[];
  finalPostType: 'image' | 'video';
  completedCount: number;
  incompleteCount: number;
  reopened: boolean;
  closed: boolean;
  status: string;
}

function dbOf(database?: Database.Database): Database.Database {
  return database || getDatabase();
}

export function updateTaskConfig(
  taskId: string,
  updates: {
    newActions?: ActionType[];
    newPostType?: 'image' | 'video';
  },
  database?: Database.Database
): TaskEditResult {
  const db = dbOf(database);
  const run = db.transaction(() => {
    const task = db
      .prepare(
        `SELECT id, required_actions, post_type, required_count, status, reported_at, engine
         FROM tasks WHERE id = ?`
      )
      .get(taskId) as
      | {
          id: string;
          required_actions: string;
          post_type: 'image' | 'video';
          required_count: number;
          status: string;
          reported_at: number | null;
          engine: string;
        }
      | undefined;
    if (!task) throw new Error('Task not found');
    if (task.status === 'cancelled') throw new Error('Task đã hủy');

    const finalActions: ActionType[] =
      updates.newActions && updates.newActions.length > 0
        ? updates.newActions
        : (JSON.parse(task.required_actions) as ActionType[]);
    const finalPostType = updates.newPostType ?? task.post_type;
    const lockFlag = updates.newPostType ? 1 : 0;
    db.prepare(
      `UPDATE tasks
       SET required_actions = ?,
           post_type = ?,
           post_type_locked = CASE WHEN ? = 1 THEN 1 ELSE post_type_locked END
       WHERE id = ?`
    ).run(JSON.stringify(finalActions), finalPostType, lockFlag, taskId);

    let completedCount: number;
    let incompleteCount = 0;
    if (task.engine === 'sift') {
      completedCount = countDistinctSubmitters(db, taskId);
    } else {
      const needLike = finalActions.includes('like') ? 1 : 0;
      const needCmt = finalActions.includes('cmt') ? 1 : 0;
      const needShare = finalActions.includes('share') ? 1 : 0;
      const now = Date.now();
      db.prepare(
        `UPDATE task_member_progress
         SET is_completed = CASE
               WHEN has_liked >= ? AND has_commented >= ? AND has_shared >= ? THEN 1
               ELSE 0
             END,
             completed_at = CASE
               WHEN has_liked >= ? AND has_commented >= ? AND has_shared >= ? THEN COALESCE(completed_at, ?)
               ELSE NULL
             END,
             updated_at = ?
         WHERE task_id = ?`
      ).run(needLike, needCmt, needShare, needLike, needCmt, needShare, now, now, taskId);

      const stats = db
        .prepare(
          `SELECT
             COUNT(*) AS total_submitters,
             SUM(CASE WHEN is_completed = 1 THEN 1 ELSE 0 END) AS completed_count
           FROM task_member_progress
           WHERE task_id = ?`
        )
        .get(taskId) as { total_submitters: number; completed_count: number | null };
      completedCount = Number(stats.completed_count || 0);
      incompleteCount = Number(stats.total_submitters || 0) - completedCount;
    }
    let status = task.status;
    let reopened = false;
    if (
      task.status === 'completed' &&
      task.reported_at == null &&
      completedCount < task.required_count
    ) {
      db.prepare(`UPDATE tasks SET status = 'collecting', close_reason = NULL WHERE id = ? AND reported_at IS NULL`).run(
        taskId
      );
      status = 'collecting';
      reopened = true;
    }
    const closed = !reopened && closeTaskIfQuotaReached(db, taskId);
    if (closed) status = 'completed';
    return {
      closed,
      finalActions,
      finalPostType,
      completedCount,
      incompleteCount,
      reopened,
      status,
    };
  });
  return run.immediate();
}
