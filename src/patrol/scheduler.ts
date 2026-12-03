import Database from 'better-sqlite3';
import { getSharedZaloClient, ZaloClient } from '../core/zaloClient';
import { getVietnamTimeParts, reminderSlotForNow } from '../sheets/dateUtils';
import {
  getPatrolDailyStatus,
  updatePatrolReminder,
  getPatrolSiteConfigs,
  listPatrolReporterStatuses,
  updatePatrolReporterReminder,
} from './repository';
import { getSquad1LeaderUserId, getPatrolGroupId, getSiteReporterIds } from './service';

export { reminderSlotForNow } from '../sheets/dateUtils';

export interface PatrolReminderResult {
  triggered: boolean;
  date: string;
  time: string;
  reminderCount: number;
  siteKey?: string;
  reason?: string;
  sentChatId?: string;
  siteResults?: Array<{
    siteKey: string;
    triggered: boolean;
    reminderCount: number;
    sentChatId?: string;
    reason?: string;
  }>;
}

const DEFAULT_REMINDER_SCHEDULE_TIMES = ['06:30', '06:35', '06:40'];
const DEFAULT_MAX_REMINDERS = 3;

function buildReminderMessage(
  nextReminderCount: number,
  maxReminders: number,
  displayName: string,
  todayDmy: string
): string {
  return (
    `⏰ Nhắc nhở nộp lịch tuần tra (Lần ${nextReminderCount}/${maxReminders})\n\n` +
    `Người phụ trách ${displayName} chưa nộp lịch đi tuần hôm nay (${todayDmy}).\n\n` +
    `Vui lòng sử dụng cú pháp:\n` +
    `tuantra <tên 1>, <tên 2>\n` +
    `hoặc đa ca:\n` +
    `tuantra\nCa 1: <tên>\nCa 2: <tên>\n` +
    `hoặc báo nghỉ nếu không có ca tuần:\n` +
    `tuantra 0 / tuantra nghi / tuantra none`
  );
}

async function deliverPatrolReminderTarget(params: {
  zalo: ZaloClient;
  siteKey: string;
  targetLabel: string;
  alreadySubmittedReason: string;
  maxedReason: string;
  idempotencyReason: string;
  recipientChatId: string;
  submitted: boolean;
  currentCount: number;
  lastReminderAt: string | null;
  maxReminders: number;
  slotTime: string;
  currentTime: string;
  todayDmy: string;
  displayName: string;
  persistMark: (nextReminderCount: number) => void;
}): Promise<{
  siteKey: string;
  triggered: boolean;
  reminderCount: number;
  sentChatId?: string;
  reason?: string;
}> {
  if (params.submitted) {
    return {
      siteKey: params.siteKey,
      triggered: false,
      reminderCount: params.currentCount,
      reason: params.alreadySubmittedReason,
    };
  }

  if (params.currentCount >= params.maxReminders) {
    return {
      siteKey: params.siteKey,
      triggered: false,
      reminderCount: params.currentCount,
      reason: params.maxedReason,
    };
  }

  if (params.lastReminderAt === params.slotTime) {
    return {
      siteKey: params.siteKey,
      triggered: false,
      reminderCount: params.currentCount,
      reason: params.idempotencyReason,
    };
  }

  const nextReminderCount = params.currentCount + 1;
  const reminderMessage = buildReminderMessage(
    nextReminderCount,
    params.maxReminders,
    params.displayName,
    params.todayDmy
  );

  try {
    console.log(
      `[Patrol] Đang gửi nhắc nhở #${nextReminderCount} tới ${params.recipientChatId} cho ${params.targetLabel} lúc ${params.slotTime} (kiểm tra ${params.currentTime})...`
    );
    await params.zalo.sendMessage(params.recipientChatId, reminderMessage);
    params.persistMark(nextReminderCount);
    console.log(
      `[Patrol]\nReminder #${nextReminderCount} sent for ${params.targetLabel}\nDate: ${params.todayDmy}\nTime: ${params.slotTime}`
    );
    return {
      siteKey: params.siteKey,
      triggered: true,
      reminderCount: nextReminderCount,
      sentChatId: params.recipientChatId,
    };
  } catch (err: unknown) {
    const messageText = err instanceof Error ? err.message : String(err);
    console.error(
      `[Patrol] Lỗi gửi nhắc nhở #${nextReminderCount} cho ${params.targetLabel}:`,
      messageText
    );
    return {
      siteKey: params.siteKey,
      triggered: false,
      reminderCount: params.currentCount,
      reason: `Gửi tin nhắn thất bại: ${messageText}`,
    };
  }
}

/**
 * Kiểm tra và thực hiện gửi nhắc nhở nếu đến giờ và chưa nộp lịch cho từng site độc lập.
 */
export async function runPatrolReminders(
  now: Date = new Date(),
  options?: {
    zaloClient?: ZaloClient;
    database?: Database.Database;
    overrideTimeHM?: string; // Cho phép giả lập giờ kiểm tra trong manual test mode
    targetSiteKey?: string; // Cho phép kiểm tra riêng một site cụ thể
  }
): Promise<PatrolReminderResult> {
  const vn = getVietnamTimeParts(now);
  const currentTime = options?.overrideTimeHM || vn.timeHM; // "HH:MM"
  const todayDmy = vn.dateDMY; // "DD/MM/YYYY"

  let sites = getPatrolSiteConfigs(options?.database).filter((s) => s.enabled);
  if (options?.targetSiteKey) {
    sites = sites.filter((s) => s.siteKey === options.targetSiteKey);
  }

  // Fallback nếu chưa có site nào trong DB
  if (sites.length === 0) {
    const s1Leader = getSquad1LeaderUserId();
    const s1Group = getPatrolGroupId();
    if (s1Leader || s1Group) {
      sites = [
        {
          siteKey: 'site_1',
          displayName: 'Trụ sở 1 (Tân Phước Khánh)',
          leaderUserId: s1Leader,
          chatId: s1Group,
          mergeWithSheet: true,
          reminderTimes: DEFAULT_REMINDER_SCHEDULE_TIMES,
          maxReminders: DEFAULT_MAX_REMINDERS,
          enabled: true,
        },
      ];
    }
  }

  const siteResults: Array<{
    siteKey: string;
    triggered: boolean;
    reminderCount: number;
    sentChatId?: string;
    reason?: string;
  }> = [];

  const zalo = options?.zaloClient || getSharedZaloClient();

  for (const site of sites) {
    const reminderTimes =
      site.reminderTimes && site.reminderTimes.length > 0
        ? site.reminderTimes
        : DEFAULT_REMINDER_SCHEDULE_TIMES;
    const maxReminders = site.maxReminders || DEFAULT_MAX_REMINDERS;

    // 1. Đúng mốc giờ, hoặc trễ tối đa 4 phút (cron Free plan có thể lệch phút).
    const slotTime = reminderSlotForNow(reminderTimes, currentTime);
    if (!slotTime) {
      siteResults.push({
        siteKey: site.siteKey,
        triggered: false,
        reminderCount: 0,
        reason: `Thời gian hiện tại (${currentTime}) không thuộc các mốc nhắc nhở của ${site.displayName} (${reminderTimes.join(', ')})`,
      });
      continue;
    }

    // Trụ sở 1 do hai người gửi: nhắc riêng từng người chưa nộp. Trụ sở 2 giữ một người.
    const reporterIds = getSiteReporterIds(site);
    if (site.siteKey === 'site_1' && reporterIds.length >= 2) {
      const reporterStatuses = listPatrolReporterStatuses(todayDmy, options?.database, site.siteKey);
      const reporterMap = new Map(reporterStatuses.map((r) => [r.reporterUserId, r]));
      for (const reporterId of reporterIds) {
        const reporter = reporterMap.get(reporterId);
        const result = await deliverPatrolReminderTarget({
          zalo,
          siteKey: site.siteKey,
          targetLabel: `${site.displayName} (${reporterId})`,
          alreadySubmittedReason: `${site.displayName}: ${reporterId} đã nộp lịch hôm nay.`,
          maxedReason: `Đã đạt giới hạn tối đa ${maxReminders} lần nhắc nhở cho ${reporterId}.`,
          idempotencyReason: `Nhắc nhở cho mốc giờ này của ${reporterId} đã được gửi thành công.`,
          recipientChatId: reporterId,
          submitted: Boolean(reporter?.submitted),
          currentCount: reporter?.reminderCount || 0,
          lastReminderAt: reporter?.lastReminderAt || null,
          maxReminders,
          slotTime,
          currentTime,
          todayDmy,
          displayName: site.displayName,
          persistMark: (nextReminderCount) =>
            updatePatrolReporterReminder(
              {
                date: todayDmy,
                siteKey: site.siteKey,
                reporterUserId: reporterId,
                groupId: site.chatId || reporterId,
                reminderCount: nextReminderCount,
                lastReminderAt: slotTime,
              },
              options?.database
            ),
        });
        siteResults.push(result);
      }
      continue;
    }

    const status = getPatrolDailyStatus(todayDmy, site.siteKey, options?.database);
    const recipientChatId =
      site.leaderUserId ||
      site.chatId ||
      (site.siteKey === 'site_1' ? getSquad1LeaderUserId() || getPatrolGroupId() : '');

    if (!recipientChatId) {
      console.warn(
        `[Patrol] Không thể gửi nhắc nhở: Chưa cấu hình người nhận cho ${site.displayName}.`
      );
      siteResults.push({
        siteKey: site.siteKey,
        triggered: false,
        reminderCount: status?.reminderCount || 0,
        reason: `Chưa cấu hình người nhận nhắc nhở cho ${site.displayName}.`,
      });
      continue;
    }

    const result = await deliverPatrolReminderTarget({
      zalo,
      siteKey: site.siteKey,
      targetLabel: site.displayName,
      alreadySubmittedReason: `${site.displayName} đã nộp lịch hôm nay. Dừng gửi nhắc nhở.`,
      maxedReason: `Đã đạt giới hạn tối đa ${maxReminders} lần nhắc nhở cho ${site.displayName}.`,
      idempotencyReason: `Nhắc nhở cho mốc giờ này của ${site.displayName} đã được gửi thành công.`,
      recipientChatId,
      submitted: Boolean(status?.submitted),
      currentCount: status?.reminderCount || 0,
      lastReminderAt: status?.lastReminderAt || null,
      maxReminders,
      slotTime,
      currentTime,
      todayDmy,
      displayName: site.displayName,
      persistMark: (nextReminderCount) =>
        updatePatrolReminder(
          {
            date: todayDmy,
            siteKey: site.siteKey,
            groupId: site.chatId || recipientChatId,
            leaderUserId: site.leaderUserId || recipientChatId,
            reminderCount: nextReminderCount,
            lastReminderAt: slotTime,
          },
          options?.database
        ),
    });
    if (!result.triggered && status?.submitted) {
      console.log(
        `[Patrol] Reminder stopped because schedule was received for ${site.displayName} on ${todayDmy}.`
      );
    }
    siteResults.push(result);
  }

  const triggeredSites = siteResults.filter((r) => r.triggered);
  const isTriggered = triggeredSites.length > 0;

  return {
    triggered: isTriggered,
    date: todayDmy,
    time: currentTime,
    reminderCount: triggeredSites[0]?.reminderCount || 0,
    siteKey: triggeredSites[0]?.siteKey,
    sentChatId: triggeredSites[0]?.sentChatId,
    reason: isTriggered ? undefined : siteResults[0]?.reason || 'Không có nhắc nhở nào được kích hoạt',
    siteResults,
  };
}
