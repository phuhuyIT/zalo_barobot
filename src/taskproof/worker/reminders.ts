/**
 * reminders.ts
 *
 * Thuật toán nhắc (Section 8.4). Gửi đúng một tin:
 *   0 missing → không gửi
 *   ít người + text ngắn → mention từng uid
 *   quá MAX_MENTIONS_PER_MESSAGE hoặc quá MAX_REMINDER_TEXT_LEN → một @all (uid -1)
 * Không tách nhiều tin mention. Timer tự động chạy khi worker đang listen.
 *
 * @all vs từng người: mention từng uid khi vừa một tin; @all khi không vừa.
 */

import { ActionType } from '../actionParser';
import { shouldAutoRemind } from '../records/lifecycle';
import { CachedMember, stripMemberId } from './memberCache';
import { ZcaMention } from './zcaAdapter';

export { shouldAutoRemind };

export const ALL_MENTION_UID = '-1';

export type ReminderKind = 'none' | 'mentions' | 'all' | 'generic';

export interface MissingMember extends CachedMember {
  missingActions?: ActionType[];
}

export interface ReminderPlan {
  kind: ReminderKind;
  msg: string;
  mentions: ZcaMention[];
  missingCount: number;
}

export function collectExcludeUids(opts: {
  officialBotUid?: string;
  zcaOwnUid?: string;
  liveOwnId?: string;
  extra?: string[];
}): Set<string> {
  const out = new Set<string>();
  for (const value of [opts.officialBotUid, opts.zcaOwnUid, opts.liveOwnId, ...(opts.extra || [])]) {
    const id = (value || '').trim();
    if (!id) continue;
    out.add(id);
    const stripped = stripMemberId(id);
    if (stripped) out.add(stripped);
  }
  return out;
}

export function computeMissing(
  members: CachedMember[],
  submittedUids: Iterable<string>,
  exclude: Set<string>
): CachedMember[] {
  const submittedExact = new Set<string>();
  const submittedStripped = new Set<string>();
  for (const id of submittedUids) {
    const trimmed = (id || '').trim();
    if (!trimmed) continue;
    submittedExact.add(trimmed);
    const stripped = stripMemberId(trimmed);
    if (stripped) submittedStripped.add(stripped);
  }
  return members.filter((member) => {
    if (!member.user_id) return false;
    if (exclude.has(member.user_id) || exclude.has(stripMemberId(member.user_id))) return false;
    const stripped = stripMemberId(member.user_id);
    if (
      submittedExact.has(member.user_id) ||
      submittedExact.has(stripped) ||
      submittedStripped.has(stripped)
    ) {
      return false;
    }
    return true;
  });
}

function mentionLabel(name: string): string {
  const cleaned = (name || '').trim() || 'thành viên';
  return `@${cleaned}`;
}

const ACTION_ORDER: readonly ActionType[] = ['like', 'cmt', 'share'];

const REMINDER_ACTION_LABELS: Record<ActionType, string> = {
  like: 'like',
  cmt: 'bình luận',
  share: 'chia sẻ',
};

function canonicalActions(actions?: ActionType[]): ActionType[] {
  if (!actions || actions.length === 0) return [];
  const set = new Set(actions);
  return ACTION_ORDER.filter((action) => set.has(action));
}

export function formatReminderActions(actions?: ActionType[]): string {
  const ordered = canonicalActions(actions);
  if (ordered.length === 0) return 'nộp minh chứng';
  return ordered.map((action) => REMINDER_ACTION_LABELS[action]).join(', ');
}

function buildMentionsMessage(
  missing: MissingMember[],
  shortCode: string,
  link?: string,
  requiredActions?: ActionType[]
): {
  msg: string;
  mentions: ZcaMention[];
} {
  const target = link ? link : shortCode;
  const groups = new Map<string, { actions: ActionType[]; members: MissingMember[] }>();

  for (const member of missing) {
    const actions = canonicalActions(
      member.missingActions && member.missingActions.length > 0
        ? member.missingActions
        : requiredActions
    );
    const key = actions.join(',');
    let group = groups.get(key);
    if (!group) {
      group = { actions, members: [] };
      groups.set(key, group);
    }
    group.members.push(member);
  }

  const sortedGroups = [...groups.entries()]
    .sort(([keyA, a], [keyB, b]) => {
      if (a.actions.length !== b.actions.length) return a.actions.length - b.actions.length;
      return keyA.localeCompare(keyB);
    })
    .map(([, group]) => group);

  const mentions: ZcaMention[] = [];
  const lines: string[] = [];
  let pos = 0;

  for (const group of sortedGroups) {
    if (lines.length > 0) pos += 1; // newline between lines
    const tokens: string[] = [];
    for (const member of group.members) {
      const token = mentionLabel(member.display_name);
      if (tokens.length > 0) pos += 1; // space between mentions
      mentions.push({ pos, len: token.length, uid: member.user_id });
      tokens.push(token);
      pos += token.length;
    }
    const actionText = formatReminderActions(group.actions);
    const suffix = `Các đồng chí này thực hiện ${actionText} bài viết ${target} nhé`;
    const line = `${tokens.join(' ')} ${suffix}`;
    pos += 1 + suffix.length; // space + suffix
    lines.push(line);
  }

  return { msg: lines.join('\n'), mentions };
}

function buildAllMessage(
  missingCount: number,
  shortCode: string,
  link?: string,
  requiredActions?: ActionType[]
): {
  msg: string;
  mentions: ZcaMention[];
} {
  const token = '@all';
  const actionText = formatReminderActions(requiredActions);
  const target = link ? link : shortCode;
  const suffix = `Còn ${missingCount} người — các đồng chí thực hiện ${actionText} bài viết ${target} nhé`;
  return {
    msg: `${token} ${suffix}`,
    mentions: [{ pos: 0, len: token.length, uid: ALL_MENTION_UID }],
  };
}

export function planReminder(opts: {
  missing: MissingMember[];
  shortCode: string;
  maxMentions: number;
  maxTextLen: number;
  cacheAvailable: boolean;
  link?: string;
  requiredActions?: ActionType[];
}): ReminderPlan {
  const { missing, shortCode, maxMentions, maxTextLen, cacheAvailable, link, requiredActions } = opts;

  if (!cacheAvailable) {
    const taskRef = link ? `bài viết ${link}` : `task ${shortCode}`;
    return {
      kind: 'generic',
      msg: `Nhắc nộp minh chứng cho ${taskRef}. Không lấy được danh sách thành viên — đưa tài khoản phụ làm phó nhóm (hoặc tắt khóa xem thành viên) rồi /nhac lại.`,
      mentions: [],
      missingCount: 0,
    };
  }

  if (missing.length === 0) {
    return { kind: 'none', msg: '', mentions: [], missingCount: 0 };
  }

  const perPerson = buildMentionsMessage(missing, shortCode, link, requiredActions);
  const fits =
    missing.length <= maxMentions && perPerson.msg.length <= maxTextLen;

  if (fits) {
    return {
      kind: 'mentions',
      msg: perPerson.msg,
      mentions: perPerson.mentions,
      missingCount: missing.length,
    };
  }

  const all = buildAllMessage(missing.length, shortCode, link, requiredActions);
  return {
    kind: 'all',
    msg: all.msg,
    mentions: all.mentions,
    missingCount: missing.length,
  };
}

