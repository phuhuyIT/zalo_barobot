/**
 * taskProgress.ts
 *
 * Chi tiết tiến độ từng thành viên cho một task (đọc từ SQLite, không import zca-js).
 * Web UI dùng để hiển thị ai đã xong, ai còn thiếu việc gì, ai chưa làm.
 */

import Database from 'better-sqlite3';
import { getDatabase } from '../../store';
import { ActionType, parseActionsJson } from '../actionParser';
import { botUidsFromDisplayNames, stripMemberId } from '../worker/memberCache';
import { collectExcludeUids } from '../worker/reminders';
import { readableSamplePath } from './replaceImage';
import { getTaskproofSetting } from './settings';

export type MemberProgressStatus = 'done' | 'partial' | 'missing';

export interface MemberProof {
  id: string;
  created_at: number;
  detected_like: boolean;
  detected_cmt: boolean;
  detected_share: boolean;
  counted: boolean;
}

export interface TaskMemberProgressItem {
  user_id: string;
  display_name: string;
  status: MemberProgressStatus;
  has_liked: boolean;
  has_commented: boolean;
  has_shared: boolean;
  done_actions: ActionType[];
  missing_actions: ActionType[];
  completed_at: number | null;
  updated_at: number | null;
  proofs: MemberProof[];
}

export interface TaskProgressDetail {
  task: {
    id: string;
    short_code: string;
    status: string;
    link: string;
    post_type: string;
    engine: 'hybrid' | 'sift';
    required_count: number;
    zca_group_id: string | null;
    group_display_name: string | null;
    deadline: number;
    created_at: number;
    has_sample: boolean;
  };
  mode: 'hybrid' | 'sift';
  required_actions: ActionType[];
  cache_available: boolean;
  summary: {
    total: number;
    done: number;
    partial: number;
    missing: number;
    required_count: number;
  };
  members: TaskMemberProgressItem[];
}

const ACTION_ORDER: readonly ActionType[] = ['like', 'cmt', 'share'];

const STATUS_PRIORITY: Record<MemberProgressStatus, number> = {
  partial: 0,
  missing: 1,
  done: 2,
};

function dbOf(database?: Database.Database): Database.Database {
  return database || getDatabase();
}

function normalizeActions(raw: string | null | undefined): ActionType[] {
  const parsed = parseActionsJson(raw) ?? ['like'];
  const set = new Set(parsed);
  const ordered = ACTION_ORDER.filter((action) => set.has(action));
  return ordered.length > 0 ? ordered : ['like'];
}

function canonicalUid(uid: string): string {
  const trimmed = (uid || '').trim();
  return stripMemberId(trimmed) || trimmed;
}

function isExcluded(uid: string, exclude: Set<string>): boolean {
  const trimmed = (uid || '').trim();
  if (!trimmed) return true;
  const stripped = stripMemberId(trimmed);
  return exclude.has(trimmed) || (Boolean(stripped) && exclude.has(stripped));
}

export function getTaskProgressDetail(
  taskId: string,
  database?: Database.Database
): TaskProgressDetail | null {
  const db = dbOf(database);
  const task = db
    .prepare(
      `SELECT t.id, t.short_code, t.status, t.link, t.post_type, t.engine, t.required_count,
              t.zca_group_id, t.deadline, t.created_at, t.required_actions, t.sample_stored_path,
              m.display_name AS group_display_name
       FROM tasks t
       LEFT JOIN group_id_map m ON m.official_chat_id = t.official_chat_id
       WHERE t.id = ?`
    )
    .get(taskId) as
    | {
        id: string;
        short_code: string;
        status: string;
        link: string;
        post_type: string;
        engine: string;
        required_count: number;
        zca_group_id: string | null;
        deadline: number;
        created_at: number;
        required_actions: string | null;
        sample_stored_path: string | null;
        group_display_name: string | null;
      }
    | undefined;

  if (!task) return null;

  const requiredActions = normalizeActions(task.required_actions);

  const cachedMembers = task.zca_group_id
    ? (db
        .prepare(
          `SELECT user_id, display_name
           FROM group_members_cache
           WHERE zca_group_id = ?`
        )
        .all(task.zca_group_id) as Array<{ user_id: string; display_name: string }>)
    : [];

  const exclude = collectExcludeUids({
    officialBotUid: getTaskproofSetting('official_bot_uid', db),
    zcaOwnUid: getTaskproofSetting('zca_own_uid', db),
    extra: [
      ...getTaskproofSetting('remind_exclude_uids', db),
      ...botUidsFromDisplayNames(cachedMembers),
    ],
  });

  const cacheAvailable = cachedMembers.some(
    (member) => member.user_id && !isExcluded(member.user_id, exclude)
  );

  const progressRows = db
    .prepare(
      `SELECT uid_from, display_name, has_liked, has_commented, has_shared,
              is_completed, updated_at, completed_at
       FROM task_member_progress
       WHERE task_id = ?`
    )
    .all(task.id) as Array<{
    uid_from: string;
    display_name: string | null;
    has_liked: number;
    has_commented: number;
    has_shared: number;
    is_completed: number;
    updated_at: number;
    completed_at: number | null;
  }>;

  const submissionRows = db
    .prepare(
      `SELECT id, uid_from, display_name, created_at, proof_origin, verdict,
              detected_like, detected_cmt, detected_share
       FROM submissions
       WHERE task_id = ?
       ORDER BY created_at ASC`
    )
    .all(task.id) as Array<{
    id: string;
    uid_from: string;
    display_name: string;
    created_at: number;
    proof_origin: string | null;
    verdict: string | null;
    detected_like: number;
    detected_cmt: number;
    detected_share: number;
  }>;

  const taskEngine: 'hybrid' | 'sift' = task.engine === 'sift' ? 'sift' : 'hybrid';
  const mode: 'hybrid' | 'sift' =
    progressRows.length > 0 || taskEngine === 'hybrid' ? 'hybrid' : 'sift';

  const memberMap = new Map<string, { user_id: string; display_name: string }>();
  for (const cached of cachedMembers) {
    if (isExcluded(cached.user_id, exclude)) continue;
    const key = canonicalUid(cached.user_id);
    if (!key) continue;
    if (!memberMap.has(key)) {
      memberMap.set(key, {
        user_id: cached.user_id,
        display_name: (cached.display_name || '').trim() || cached.user_id,
      });
    }
  }

  for (const row of progressRows) {
    if (isExcluded(row.uid_from, exclude)) continue;
    const key = canonicalUid(row.uid_from);
    if (!key || memberMap.has(key)) continue;
    memberMap.set(key, {
      user_id: row.uid_from,
      display_name: (row.display_name || '').trim() || row.uid_from,
    });
  }

  for (const row of submissionRows) {
    if (mode !== 'sift' && row.proof_origin !== 'group') continue;
    if (isExcluded(row.uid_from, exclude)) continue;
    const key = canonicalUid(row.uid_from);
    if (!key || memberMap.has(key)) continue;
    memberMap.set(key, {
      user_id: row.uid_from,
      display_name: (row.display_name || '').trim() || row.uid_from,
    });
  }

  const progressByUid = new Map<string, (typeof progressRows)[number]>();
  for (const row of progressRows) {
    progressByUid.set(row.uid_from, row);
    const key = canonicalUid(row.uid_from);
    if (key && !progressByUid.has(key)) progressByUid.set(key, row);
  }

  const taskOpen = task.status === 'collecting' || task.status === 'overdue';
  const proofsByUid = new Map<string, MemberProof[]>();
  const submissionByUid = new Map<string, (typeof submissionRows)[number]>();
  for (const row of submissionRows) {
    if (row.proof_origin === 'sample') continue;
    const key = canonicalUid(row.uid_from);
    if (!key) continue;
    const counted = row.verdict !== 'UNDO';
    if (counted && !submissionByUid.has(key)) submissionByUid.set(key, row);
    if (!taskOpen || !counted) continue;
    const list = proofsByUid.get(key) || [];
    list.push({
      id: row.id,
      created_at: row.created_at,
      detected_like: row.detected_like === 1,
      detected_cmt: row.detected_cmt === 1,
      detected_share: row.detected_share === 1,
      counted,
    });
    proofsByUid.set(key, list);
  }

  const members: TaskMemberProgressItem[] = [];
  for (const [key, member] of memberMap.entries()) {
    if (mode === 'hybrid') {
      const prog = progressByUid.get(member.user_id) ?? progressByUid.get(key);
      const hasLiked = prog?.has_liked === 1;
      const hasCommented = prog?.has_commented === 1;
      const hasShared = prog?.has_shared === 1;
      const doneActions = requiredActions.filter((action) => {
        if (action === 'like') return hasLiked;
        if (action === 'cmt') return hasCommented;
        return hasShared;
      });
      const missingActions = requiredActions.filter((action) => {
        if (action === 'like') return !hasLiked;
        if (action === 'cmt') return !hasCommented;
        return !hasShared;
      });
      const isDone =
        prog?.is_completed === 1 || (Boolean(prog) && missingActions.length === 0);
      const status: MemberProgressStatus = isDone
        ? 'done'
        : doneActions.length > 0
          ? 'partial'
          : 'missing';

      members.push({
        user_id: member.user_id,
        display_name: member.display_name,
        status,
        has_liked: hasLiked,
        has_commented: hasCommented,
        has_shared: hasShared,
        done_actions: doneActions,
        missing_actions: missingActions,
        completed_at: prog?.completed_at ?? null,
        updated_at: prog?.updated_at ?? null,
        proofs: proofsByUid.get(key) || [],
      });
    } else {
      const sub = submissionByUid.get(key);
      members.push({
        user_id: member.user_id,
        display_name: member.display_name,
        status: sub ? 'done' : 'missing',
        has_liked: false,
        has_commented: false,
        has_shared: false,
        done_actions: [],
        missing_actions: [],
        completed_at: sub?.created_at ?? null,
        updated_at: sub?.created_at ?? null,
        proofs: proofsByUid.get(key) || [],
      });
    }
  }

  members.sort((a, b) => {
    const prioDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (prioDiff !== 0) return prioDiff;
    return a.display_name.localeCompare(b.display_name, 'vi');
  });

  let done = 0;
  let partial = 0;
  let missing = 0;
  for (const item of members) {
    if (item.status === 'done') done += 1;
    else if (item.status === 'partial') partial += 1;
    else missing += 1;
  }

  return {
    task: {
      id: task.id,
      short_code: task.short_code,
      status: task.status,
      link: task.link,
      post_type: task.post_type || 'image',
      engine: taskEngine,
      required_count: task.required_count,
      zca_group_id: task.zca_group_id,
      group_display_name: task.group_display_name,
      deadline: task.deadline,
      created_at: task.created_at,
      has_sample: readableSamplePath(task.id, task.sample_stored_path) !== null,
    },
    mode,
    required_actions: requiredActions,
    cache_available: cacheAvailable,
    summary: {
      total: members.length,
      done,
      partial,
      missing,
      required_count: task.required_count,
    },
    members,
  };
}
