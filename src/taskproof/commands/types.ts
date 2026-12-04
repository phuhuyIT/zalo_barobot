/**
 * types.ts
 *
 * Kiểu lệnh task-proof trên official bot.
 * official_chat_id = webhook chat.id (cùng convention /gui).
 * zca_group_id không lấy từ webhook — chỉ có sau /lienket.
 */

import { ActionType } from '../actionParser';

export type TaskproofCommandName =
  | 'task'
  | 'tasks'
  | 'nhac'
  | 'lienket'
  | 'dong'
  | 'huy'
  | 'quet'
  | 'suatask'
  | 'engine';

export interface WebhookInbound {
  eventName: string;
  text: string;
  caption: string;
  /** text, nếu trống thì caption — dùng để đọc lệnh (thẻ xem trước / ảnh kèm caption). */
  commandText: string;
  chatId: string;
  chatType: string;
  senderId: string;
  messageId: string;
  url: string;
  photo: string;
  message: Record<string, unknown>;
  rawBody: unknown;
}

export interface ParsedTaskFields {
  link: string;
  caption: string;
  requiredCount: number | null;
  /** null = default_deadline_offset_ms lúc insert. */
  deadlineUtcMs: number | null;
  /** true: link Facebook chưa có Caption — chờ ảnh mẫu. */
  needsSampleImage?: boolean;
  /** null = chưa chọn, wizard hỏi. */
  actions?: ActionType[] | null;
  postType?: 'image' | 'video';
  postTypeLocked?: boolean;
  engine?: 'hybrid' | 'sift';
}

export type ParseCommandResult =
  | { ok: true; found: true; command: 'task'; fields: ParsedTaskFields }
  | { ok: true; found: true; command: 'tasks' }
  | { ok: true; found: true; command: 'nhac'; shortCode: string | null }
  | { ok: true; found: true; command: 'dong' | 'huy'; shortCode: string }
  | { ok: true; found: true; command: 'quet'; shortCode: string; count: number }
  | { ok: true; found: true; command: 'lienket'; method: 'A'; zcaGroupId: null }
  | { ok: true; found: true; command: 'lienket'; method: 'B'; zcaGroupId: string }
  | {
      ok: true;
      found: true;
      command: 'suatask';
      shortCode: string;
      actions: ActionType[];
      postType?: 'image' | 'video';
    }
  | { ok: true; found: true; command: 'engine'; mode: 'hybrid' | 'sift' | null }
  | { ok: false; found: false }
  | { ok: false; found: true; command?: TaskproofCommandName; error: string };
