/**
 * webhook.ts
 *
 * Tầng Webhook Channel nhận tin nhắn từ Zalo Bot Platform (F3).
 * Xử lý lệnh chat /gui trong nhóm Zalo:
 * - Xác định chat_id của nhóm gửi lệnh.
 * - Tìm tất cả schedule_key có nhóm đó trong danh sách người nhận.
 * - Gửi lại đúng các lịch liên quan đến nhóm đó (Mục 5.2).
 */

import fs from 'fs';
import path from 'path';
import { Router, Request, Response } from 'express';
import { getConfig, getRecipientChatId } from '../config';
import { sendSchedule, getEffectiveScheduleConfig } from '../core';
import { getSharedZaloClient } from '../core/zaloClient';
import { resolveWebhookLogPath } from '../store';
import { handlePatrolCommand } from '../patrol';
import { handleDoiCommand } from '../externalDuty';
import {
  extractWebhookInbound,
  handleTaskproofCommand,
  isUnsupportedEvent,
} from '../taskproof/commands';
import { timingSafeCompare } from '../taskproof/http/internalAuth';

export const webhookRouter = Router();

const WEBHOOK_LOG_MAX_BYTES = 5 * 1024 * 1024;
let webhookLogChain: Promise<void> = Promise.resolve();

function appendWebhookLog(line: string): void {
  const entry = `[${new Date().toISOString()}] ${line}\n`;
  webhookLogChain = webhookLogChain
    .then(async () => {
      const logPath = resolveWebhookLogPath();
      await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
      try {
        const st = await fs.promises.stat(logPath);
        if (st.size >= WEBHOOK_LOG_MAX_BYTES) {
          await fs.promises.rename(logPath, `${logPath}.1`);
        }
      } catch {
        // file chưa có
      }
      await fs.promises.appendFile(logPath, entry);
    })
    .catch((err: unknown) => {
      console.error('[Webhook] Lỗi ghi log webhook:', err);
    });
}

webhookRouter.post('/webhook/zalo', async (req: Request, res: Response) => {
  // 1. Xác thực webhook secret token qua header hoặc URL query (Mục 6.2 & Quy tắc #7)
  const webhookSecret = (process.env.ZALO_WEBHOOK_SECRET || '').trim();
  const localDevelopment =
    process.env.NODE_ENV === 'development' &&
    process.env.ZALO_WEBHOOK_ENFORCE_SECRET === 'false' &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '') &&
    ['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) &&
    !Object.keys(req.headers).some((key) => key === 'forwarded' || key.startsWith('x-forwarded-'));
  if ((!webhookSecret && !localDevelopment) ||
      ['your_webhook_secret_token', 'chuoi_secret_webhook_cua_ban'].includes(webhookSecret)) {
    appendWebhookLog('REJECTED: webhook secret not configured');
    res.status(403).json({ success: false, error: 'Unauthorized: webhook secret is not configured' });
    return;
  }
  if (webhookSecret) {
    const rawSecret =
      req.headers['x-bot-api-secret-token'] ||
      req.headers['x-bot-secret-token'] ||
      req.headers['x-zalo-bot-secret-token'] ||
      req.headers['x-telegram-bot-api-secret-token'] ||
      req.headers['x-secret-token'] ||
      req.headers['secret-token'] ||
      req.headers['secret_token'] ||
      req.headers['x-bot-token'] ||
      (typeof req.headers['authorization'] === 'string' && req.headers['authorization'].startsWith('Bearer ')
        ? req.headers['authorization'].slice(7)
        : undefined) ||
      (typeof req.query?.secret_token === 'string' ? req.query.secret_token : undefined) ||
      (typeof req.query?.secret === 'string' ? req.query.secret : undefined) ||
      (typeof req.query?.token === 'string' ? req.query.token : undefined);

    const receivedSecret = typeof rawSecret === 'string' ? rawSecret : Array.isArray(rawSecret) ? rawSecret[0] : '';

    if (receivedSecret) {
      if (!timingSafeCompare(receivedSecret, webhookSecret)) {
        console.warn('[Webhook] Từ chối request do secret token không khớp (mismatch)');
        appendWebhookLog('REJECTED: secret token mismatch');
        res.status(403).json({ success: false, error: 'Unauthorized secret token' });
        return;
      }
    } else if (!localDevelopment) {
      appendWebhookLog('REJECTED: missing secret token');
      res.status(403).json({ success: false, error: 'Unauthorized: missing secret token' });
      return;
    }
  }

  // Ghi log metadata an toàn (không ghi thông tin nhạy cảm/PII)
  appendWebhookLog('REQ: message received');

  // Trả về 200 OK ngay lập tức cho Zalo Bot Platform
  res.status(200).json({ ok: true });

  // 2. Phân tích nội dung tin nhắn đến (xử lý bất đồng bộ trong background)
  try {
    const rawBody = (req as { rawBody?: string }).rawBody;
    const body =
      typeof req.body === 'string' && req.body.trim()
        ? req.body
        : req.body && typeof req.body === 'object' && Object.keys(req.body as object).length > 0
          ? req.body
          : rawBody || req.body;
    const inbound = extractWebhookInbound(body);
    const text = (inbound?.text || inbound?.commandText || '').trim();
    const chatId = (inbound?.chatId || '').trim();

    if (!chatId) {
      appendWebhookLog('NO_CHAT');
      return;
    }

    const senderId = (inbound?.senderId || chatId).trim();
    const messageId = (inbound?.messageId || '').trim();

    if (inbound && isUnsupportedEvent(inbound.eventName) && !inbound.commandText) {
      appendWebhookLog('UNSUPPORTED empty commandText');
    }

    // Lệnh task-proof: parser nằm ở src/taskproof/commands — webhook chỉ route.
    // /gui, /id, tuantra không đi vào nhánh này.
    if (inbound) {
      try {
        const handled = await handleTaskproofCommand(inbound);
        if (handled) {
          appendWebhookLog('TASKPROOF COMMAND handled');
          return;
        }
      } catch {
        appendWebhookLog('TASKPROOF ERROR');
        console.error('[Webhook] Lỗi xử lý lệnh task-proof');
      }
    }

    if (!text) {
      return;
    }

    // Lệnh hỗ trợ kiểm tra định danh: /id hoặc /myid
    if (text === '/id' || text === '/myid') {
      const zalo = getSharedZaloClient();
      try {
        await zalo.sendMessage(
          chatId,
          `🆔 Thông tin định danh Zalo của bạn:\n• Chat ID (Nhóm/Chat): ${chatId}\n• User ID của bạn: ${senderId}`
        );
      } catch {
        console.error('[Webhook] Lỗi gửi phản hồi /id');
      }
      return;
    }

    // 2a0. Xếp hoặc đổi ca: a2 ca1 <tên>, rồi đúng / không
    try {
      const doiRes = await handleDoiCommand({ text, chatId, senderId, messageId });
      if (doiRes.handled) {
        appendWebhookLog(`DUTY COMMAND success=${doiRes.success}`);
        return;
      }
    } catch {
      appendWebhookLog('DUTY ERROR');
      console.error('[Webhook] Lỗi xử lý lệnh xếp ca');
    }

    // 2a. Kiểm tra lệnh đi tuần: tuantra <tên 1> [tên 2] (kể cả có @mention bot hoặc /tuantra)
    if (/(?:^|\s|\/)tuantra(?:\s*[+:]|\s+|$)/i.test(text)) {
      try {
        const patrolRes = await handlePatrolCommand({
          text,
          chatId,
          senderId,
          messageId,
        });
        appendWebhookLog(`PATROL RESULT success=${patrolRes.success}`);
      } catch {
        appendWebhookLog('PATROL ERROR');
        console.error('[Webhook] Lỗi xử lý lệnh tuantra');
      }
      return;
    }

    // 2b. Kiểm tra lệnh /gui hoặc /send
    if (text.startsWith('/gui') || text.startsWith('/send')) {
      const config = getConfig();

      // Tìm các schedule có chat_id này trong danh sách recipients
      const matchedSchedules: { scheduleKey: string; recipientKey: string }[] = [];

      for (const s of config.schedules) {
        const { effectiveRecipients } = getEffectiveScheduleConfig(s.key);
        for (const rKey of effectiveRecipients) {
          const mappedChatId = getRecipientChatId(rKey, config);
          if (mappedChatId === chatId) {
            matchedSchedules.push({ scheduleKey: s.key, recipientKey: rKey });
          }
        }
      }

      if (matchedSchedules.length === 0) {
        return;
      }

      console.log(`[Webhook] Kích hoạt gửi lại ${matchedSchedules.length} lịch`);

      // Gửi tuần tự từng schedule liên quan (Quy tắc #13)
      for (const item of matchedSchedules) {
        try {
          await sendSchedule(item.scheduleKey, {
            recipientKey: item.recipientKey,
            isAutomated: false, // Do người dùng gọi -> gửi ngay, không chặn bởi idempotency
          });
        } catch {
          console.error(`[Webhook] Lỗi gửi schedule ${item.scheduleKey}`);
        }
      }
    }
  } catch {
    console.error('[Webhook] Lỗi xử lý cập nhật tin nhắn Zalo');
  }
});
