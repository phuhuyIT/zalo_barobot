/**
 * Nhắc tiểu đội trưởng đối tác trước 18:00 nếu còn ca bắt buộc chưa có tên.
 */

import Database from 'better-sqlite3';
import { getRecipientChatId } from '../config';
import { getSharedZaloClient, ZaloClient } from '../core/zaloClient';
import { getVietnamTimeParts, reminderSlotForNow } from '../sheets/dateUtils';
import { hasSentToday, saveLastMessage } from '../store';
import { buildPartnerNotice } from './service';
import { getExternalDutyConfig, getReminderMark, isExternalDutyEnabled, saveReminderMark } from './repository';
import { dutyDateForSquad } from './prepare';
import { ExternalSquad } from './types';

export { reminderSlotForNow } from '../sheets/dateUtils';

const LIVE_ALERT_GAP_MS = 30_000;
let lastLiveAlertAt = 0;

function canRemindSlot(
  mark: { reminderCount: number; lastReminderSlot: string | null },
  slotTime: string,
  maxReminders: number
): boolean {
  return mark.reminderCount < maxReminders && mark.lastReminderSlot !== slotTime;
}

export interface ExternalReminderResult {
  triggered: boolean;
  slotTime?: string;
  reason?: string;
}

export async function runExternalDutyReminders(
  now: Date = new Date(),
  options?: {
    zaloClient?: ZaloClient;
    database?: Database.Database;
    overrideTimeHM?: string;
    rowsBySquad?: Partial<Record<ExternalSquad, unknown[][]>>;
  }
): Promise<ExternalReminderResult> {
  if (!isExternalDutyEnabled(options?.database)) {
    return { triggered: false, reason: 'not_configured' };
  }
  const config = getExternalDutyConfig(options?.database);
  const vn = getVietnamTimeParts(now);
  const currentTime = options?.overrideTimeHM || vn.timeHM;
  const slotTime = reminderSlotForNow(config.reminderTimes, currentTime);
  if (!slotTime) return { triggered: false, reason: 'not_time' };

  const gateDate = dutyDateForSquad('main', now);
  const culiDate = dutyDateForSquad('culi', now);
  const marksBySlot = {
    gate: getReminderMark(gateDate, 'gate', options?.database),
    culi: getReminderMark(culiDate, 'culi', options?.database),
  };
  if (
    !canRemindSlot(marksBySlot.gate, slotTime, config.maxReminders) &&
    !canRemindSlot(marksBySlot.culi, slotTime, config.maxReminders)
  ) {
    return { triggered: false, slotTime, reason: 'already_reminded' };
  }

  const notice = await buildPartnerNotice(now, {
    database: options?.database,
    rowsBySquad: options?.rowsBySquad,
  });
  if (!notice.gateMissing && !notice.culiMissing) {
    return { triggered: false, slotTime, reason: 'complete' };
  }

  const slots: Array<'gate' | 'culi'> = [];
  if (notice.gateMissing) slots.push('gate');
  if (notice.culiMissing) slots.push('culi');

  const pending = slots.filter((slot) =>
    canRemindSlot(marksBySlot[slot], slotTime, config.maxReminders)
  );
  if (pending.length === 0) return { triggered: false, slotTime, reason: 'already_reminded' };

  const leaderId = config.partnerLeaderUserId;
  if (!leaderId) return { triggered: false, slotTime, reason: 'no_leader' };

  const zalo = options?.zaloClient || getSharedZaloClient();
  try {
    await zalo.sendMessage(leaderId, notice.text, { textStyles: notice.styles });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[ExternalDuty] Lỗi nhắc tiểu đội trưởng đối tác:', message);
    return { triggered: false, slotTime, reason: message };
  }

  for (const slot of pending) {
    const date = slot === 'gate' ? gateDate : culiDate;
    const mark = marksBySlot[slot];
    saveReminderMark(
      {
        date,
        slot,
        reminderCount: mark.reminderCount + 1,
        lastReminderSlot: slotTime,
        adminWarned: mark.adminWarned,
      },
      options?.database
    );
  }

  const adminId = getRecipientChatId('admin');
  if (adminId && adminId !== 'admin' && !hasSentToday(`external_notice_${slotTime}`, adminId, vn.dateDMY, options?.database)) {
    try {
      await zalo.sendMessage(adminId, `Đã nhắc tiểu đội trưởng đối tác gửi người trực trước 18:00 (${slotTime}).`);
      saveLastMessage(`external_notice_${slotTime}`, adminId, `notice_${Date.now()}`, vn.dateDMY, options?.database);
    } catch {
      // Nhắc leader đã gửi. Cảnh báo admin là phụ.
    }
  }

  return { triggered: true, slotTime };
}

/** Gửi ngay nội dung nhắc hiện tại cho tiểu đội trưởng đối tác. Không tính vào số lần nhắc tự động. */
export async function sendPartnerAlertNow(options?: {
  zaloClient?: ZaloClient;
  database?: Database.Database;
  now?: Date;
  rowsBySquad?: Partial<Record<ExternalSquad, unknown[][]>>;
}): Promise<{ sent: boolean; reason?: string; text?: string; previewHtml?: string; leaderId?: string }> {
  const config = getExternalDutyConfig(options?.database);
  const leaderId = config.partnerLeaderUserId;
  if (!leaderId) return { sent: false, reason: 'no_leader' };

  const live = options?.now === undefined;
  const now = options?.now || new Date();
  if (live && now.getTime() - lastLiveAlertAt < LIVE_ALERT_GAP_MS) {
    return { sent: false, reason: 'cooldown' };
  }
  if (live) lastLiveAlertAt = now.getTime();

  const notice = await buildPartnerNotice(now, {
    database: options?.database,
    rowsBySquad: options?.rowsBySquad,
  });
  const zalo = options?.zaloClient || getSharedZaloClient();
  try {
    await zalo.sendMessage(leaderId, notice.text, { textStyles: notice.styles });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[ExternalDuty] Gửi nhắc thử thất bại:', message);
    return { sent: false, reason: 'send_failed', text: notice.text, leaderId };
  }
  return { sent: true, text: notice.text, previewHtml: notice.previewHtml, leaderId };
}
