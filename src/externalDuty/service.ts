/**
 * Nhận lệnh `doi`, lưu thay ca, và gửi lại lịch nếu khung giờ đã tới hoặc lịch đã gửi.
 */

import Database from 'better-sqlite3';
import { getRecipientChatId } from '../config';
import { getEffectiveScheduleConfig, sendSchedule } from '../core/sendSchedule';
import { getSharedZaloClient, ZaloClient, ZaloTextStyle } from '../core/zaloClient';
import { readSheetTab, SheetCellUpdate, updateSheetCell, updateSheetCellsBatch } from '../sheets/sheetsClient';
import { getVietnamTimeParts } from '../sheets/dateUtils';
import { hasSentToday } from '../store';
import { getPatrolMembers } from '../patrol/repository';
import {
  columnHeaders,
  findChoColumns,
  foldText,
  isChoCell,
  matchShiftColumn,
  readShiftColumns,
  shiftCommandToken,
  subSlotFromHeader,
} from './columns';
import { looksLikeDoiCommand, parseConfirmWord, parseDoiMessage } from './parser';
import { dutyDateForSquad, minutesOf } from './prepare';
import {
  clearPendingChanges,
  findReportByMessageId,
  getExternalDutyConfig,
  getPendingChanges,
  listExternalDutyReports,
  PendingChange,
  resolvePartnerChatId,
  saveExternalDutyReport,
  savePendingChanges,
} from './repository';
import { ExternalDutyConfig, ExternalSquad, ShiftColumn } from './types';

export interface DoiCommandPayload {
  text: string;
  chatId: string;
  senderId: string;
  messageId?: string;
}

export interface DoiCommandResult {
  handled: boolean;
  success: boolean;
  ignoredReason?: string;
  reply?: string;
  sentScheduleKeys?: string[];
}

export interface DoiCommandOptions {
  now?: Date;
  database?: Database.Database;
  zaloClient?: ZaloClient;
  rowsBySquad?: Partial<Record<ExternalSquad, unknown[][]>>;
  skipSend?: boolean;
}

const MAX_COMMAND_LENGTH = 2000;

function canEdit(senderId: string, config: ExternalDutyConfig): boolean {
  return senderId === config.partnerLeaderUserId || config.extraEditorIds.includes(senderId);
}

function squadLabel(squad: ExternalSquad): string {
  return squad === 'main' ? 'Tiểu đội 2' : 'Tiểu đội culi';
}

function pendingCaDisplay(item: PendingChange): string {
  return item.subSlot ? `${item.caNumber}-${item.subSlot}` : String(item.caNumber);
}

/** Câu bot tự viết được gửi nguyên. Lỗi từ Google chỉ còn một câu cố định. */
function visibleError(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const safe =
    message.includes('Editor') ||
    message.startsWith('Không có dòng') ||
    message.startsWith('Không tìm thấy') ||
    message.startsWith('Chưa cấu hình') ||
    message.startsWith('Không ghi được Google Sheet');
  if (safe) return message;
  console.error('[ExternalDuty]', message);
  return fallback;
}

function sendTimeForSquad(squad: ExternalSquad): string | null {
  const schedule = getEffectiveScheduleConfig(squad === 'main' ? 'main_duty' : 'culi_duty');
  return schedule.effectiveEnabled ? schedule.effectiveSendTime || null : null;
}

async function loadRows(
  squad: ExternalSquad,
  options: DoiCommandOptions
): Promise<unknown[][]> {
  const provided = options.rowsBySquad?.[squad];
  if (provided) return provided;
  const scheduleKey = squad === 'main' ? 'main_duty' : 'culi_duty';
  const effective = getEffectiveScheduleConfig(scheduleKey);
  const spreadsheetId = process.env.GOOGLE_SHEET_ID || '';
  if (!spreadsheetId || !effective.effectiveTabName) {
    throw new Error('Chưa cấu hình Google Sheet cho lịch trực.');
  }
  return readSheetTab(spreadsheetId, effective.effectiveTabName);
}

async function readDutyRow(
  squad: ExternalSquad,
  date: string,
  options: DoiCommandOptions
): Promise<{ rowIndex: number; columns: ShiftColumn[]; tabName: string }> {
  const scheduleKey = squad === 'main' ? 'main_duty' : 'culi_duty';
  const effective = getEffectiveScheduleConfig(scheduleKey);
  const tabName = effective.effectiveTabName || '';
  if (!tabName) throw new Error('Chưa cấu hình Google Sheet để ghi tên.');
  const rows = await loadRows(squad, options);
  const headerStyle = effective.squad?.header_style || 'two_row_merged';
  const read = readShiftColumns(rows, headerStyle, date);
  if (!read.found || read.rowIndex === undefined) {
    throw new Error(`Không có dòng ngày ${date} trên lịch ${squadLabel(squad)}.`);
  }
  return { rowIndex: read.rowIndex, columns: read.columns, tabName };
}

async function readDutyRowCached(
  squad: ExternalSquad,
  date: string,
  options: DoiCommandOptions,
  cache: Map<string, { rowIndex: number; columns: ShiftColumn[]; tabName: string }>
): Promise<{ rowIndex: number; columns: ShiftColumn[]; tabName: string }> {
  const key = `${squad}|${date}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const fresh = await readDutyRow(squad, date, options);
  cache.set(key, fresh);
  return fresh;
}

async function locatePendingCell(
  item: PendingChange,
  options: DoiCommandOptions,
  cache: Map<string, { rowIndex: number; columns: ShiftColumn[]; tabName: string }>
): Promise<{ ok: true; tabName: string; rowIndex: number; colIndex: number } | { ok: false; message: string }> {
  let read: { rowIndex: number; columns: ShiftColumn[]; tabName: string };
  try {
    read = await readDutyRowCached(item.squad, item.date, options, cache);
  } catch (err: unknown) {
    return { ok: false, message: visibleError(err, `Không đọc được sheet ${squadLabel(item.squad)}.`) };
  }
  const column = read.columns.find((col) => col.name === item.shiftKey);
  if (!column) {
    return { ok: false, message: `Không còn thấy cột ${item.shiftLabel} ngày ${item.date}. Chưa ghi.` };
  }
  if (column.raw !== item.previous) {
    const current = column.raw || 'ô trống';
    return {
      ok: false,
      message: `Ca ${pendingCaDisplay(item)} ${item.alias} trên sheet hiện là "${current}". Chưa ghi đè. Gửi lại lệnh nếu vẫn muốn đổi.`,
    };
  }
  return { ok: true, tabName: read.tabName, rowIndex: read.rowIndex, colIndex: column.colIndex };
}

export async function handleDoiCommand(
  payload: DoiCommandPayload,
  options: DoiCommandOptions = {}
): Promise<DoiCommandResult> {
  const text = (payload.text || '').trim();
  const senderId = (payload.senderId || '').trim();
  const chatId = (payload.chatId || '').trim();
  const config = getExternalDutyConfig(options.database);
  const confirm = parseConfirmWord(text);

  if (confirm) {
    if (!config.partnerLeaderUserId || !canEdit(senderId, config)) {
      return { handled: false, success: false };
    }
  } else {
    if (!looksLikeDoiCommand(text, config)) {
      return { handled: false, success: false };
    }
    if (!config.partnerLeaderUserId) {
      return { handled: true, success: false, ignoredReason: 'not_configured' };
    }
    if (!canEdit(senderId, config)) {
      return { handled: true, success: false, ignoredReason: 'unauthorized_sender' };
    }
  }

  const parsed = confirm ? null : parseDoiMessage(text, config, getPatrolMembers(options.database));
  if (!confirm && parsed && !parsed.ok && parsed.notCommand) {
    return { handled: false, success: false };
  }

  const partnerChatId = resolvePartnerChatId(options.database);
  const direct = Boolean(chatId && chatId === senderId);
  const partnerGroup = Boolean(partnerChatId && chatId === partnerChatId);
  if (!direct && !partnerGroup) {
    const reply = 'Lệnh doi chỉ nhận trong chat riêng với bot hoặc trong nhóm đối tác.';
    await replyTo(options.zaloClient, chatId, reply);
    return { handled: true, success: false, ignoredReason: 'unauthorized_group', reply };
  }

  if (text.length > MAX_COMMAND_LENGTH) {
    const reply = 'Lệnh quá dài.';
    await replyTo(options.zaloClient, chatId, reply);
    return { handled: true, success: false, reply };
  }

  const messageId = (payload.messageId || '').trim();
  if (messageId && findReportByMessageId(messageId, options.database)) {
    return { handled: true, success: true, ignoredReason: 'duplicate_message' };
  }

  const now = options.now || new Date();
  if (confirm) {
    return answerPendingChange(confirm, senderId, chatId, messageId, text, now, options);
  }
  if (!parsed || !parsed.ok) {
    const error = parsed && !parsed.ok ? parsed.error : 'Cú pháp không hợp lệ';
    await replyTo(options.zaloClient, chatId, `⚠️ ${error}`);
    return { handled: true, success: false, reply: error };
  }

  const lines: string[] = [];
  const touched = new Set<ExternalSquad>();
  const pending: PendingChange[] = [];
  const rowCache = new Map<string, { rowIndex: number; columns: ShiftColumn[]; tabName: string }>();
    const readyWrites: Array<{
      squad: ExternalSquad;
      date: string;
      shiftKey: string;
      shiftLabel: string;
      names: string[];
      cleared: boolean;
      tabName: string;
      rowIndex: number;
      colIndex: number;
      cellValue: string;
    }> = [];
    let failed = false;

    for (const line of parsed.lines) {
      const date = dutyDateForSquad(line.squad, now);
      let columns: ShiftColumn[];
      let rowIndex: number;
      let tabName: string;
      try {
        const read = await readDutyRowCached(line.squad, date, options, rowCache);
        columns = read.columns;
        rowIndex = read.rowIndex;
        tabName = read.tabName;
      } catch (err: unknown) {
        lines.push(visibleError(err, `Không đọc được sheet ${squadLabel(line.squad)}.`));
        failed = true;
        continue;
      }

      const matched = matchShiftColumn(columns, line.shiftQuery);
      if (!matched.ok) {
        if (matched.reason === 'many') {
          const alias = line.squad === 'main' ? config.aliasMain : config.aliasCuli;
          const caNum = Number(foldText(line.shiftQuery).match(/^ca (\d+)/)?.[1] || 0);
          const sameCa = caNum ? columns.filter((col) => col.caNumber === caNum) : columns;
          const hints = (sameCa.length > 0 ? sameCa : columns)
            .map((col) => `- ${col.name} (${alias} ${shiftCommandToken(col)} <tên>)`)
            .join('\n');
          lines.push(`Ca "${line.shiftQuery}" có nhiều vị trí. Hãy ghi rõ vị trí:\n${hints}`);
        } else {
          const headers = columnHeaders(columns).map((name) => `- ${name}`).join('\n');
          lines.push(`Không thấy ca "${line.shiftQuery}". Các cột ngày ${date}:\n${headers}`);
        }
        failed = true;
        continue;
      }

      const cellValue = line.cleared ? '' : line.names.join(', ');
      const spreadsheetId = (process.env.GOOGLE_SHEET_ID || '').trim();
      if (!spreadsheetId || !tabName) {
        lines.push('Chưa cấu hình Google Sheet để ghi tên.');
        failed = true;
        continue;
      }
      const replacingSomeone = !matched.column.empty && !isChoCell(matched.column.raw);
      if (replacingSomeone) {
        pending.push({
          squad: line.squad,
          date,
          shiftKey: matched.column.name,
          shiftLabel: matched.column.name,
          caNumber: matched.column.caNumber || 0,
          subSlot: subSlotFromHeader(matched.column) || undefined,
          alias: line.squad === 'main' ? config.aliasMain : config.aliasCuli,
          names: line.names,
          cleared: line.cleared,
          previous: matched.column.raw,
          rowIndex,
          colIndex: matched.column.colIndex,
          tabName,
        });
        continue;
      }
      readyWrites.push({
        squad: line.squad,
        date,
        shiftKey: matched.column.name,
        shiftLabel: matched.column.name,
        names: line.names,
        cleared: line.cleared,
        tabName,
        rowIndex,
        colIndex: matched.column.colIndex,
        cellValue,
      });
    }

    if (readyWrites.length > 0) {
      const spreadsheetId = (process.env.GOOGLE_SHEET_ID || '').trim();
      const { succeeded, anyFailed } = await writeCellsGrouped(spreadsheetId, readyWrites, lines);
      if (anyFailed) failed = true;
      for (const item of succeeded) {
        saveExternalDutyReport(
          {
            date: item.date,
            squad: item.squad,
            shiftKey: item.shiftKey,
            shiftLabel: item.shiftLabel,
            names: item.names,
            cleared: item.cleared,
            rawMessage: text,
            messageId,
            senderId,
          },
          options.database
        );
        touched.add(item.squad);
        const shown = item.cleared ? 'ô trống' : item.cellValue;
        const squadName = squadLabel(item.squad);
        const sendAt = sendTimeForSquad(item.squad);
        const dueNow = sendAt && minutesOf(getVietnamTimeParts(now).timeHM) >= minutesOf(sendAt);
        lines.push(
          `Đã xếp ${squadName}, ngày ${item.date}, ${item.shiftLabel}: ${shown}. Đã ghi vào Google Sheet.${!sendAt || dueNow ? '' : ` Sẽ gửi lúc ${sendAt}.`}`
        );
      }
    }

  if (pending.length > 0) {
    savePendingChanges(senderId, chatId, pending, options.database);
    for (const item of pending) {
      const next = item.cleared ? 'ô trống' : item.names.join(', ');
      lines.push(`Bạn đổi ca ${pendingCaDisplay(item)} ${item.alias} từ ${item.previous} sang ${next} phải không`);
    }
    lines.push('Trả lời đúng hoặc không.');
  } else {
    clearPendingChanges(senderId, chatId, options.database);
  }

  const sentScheduleKeys = await sendTouchedSquads(touched, now, lines, options);
  const reply = lines.join('\n');
  if (reply) await replyTo(options.zaloClient, chatId, reply);
  return {
    handled: true,
    success: !failed && (touched.size > 0 || pending.length > 0),
    reply,
    sentScheduleKeys,
  };
}

async function writeCellsGrouped<
  T extends { tabName: string; rowIndex: number; colIndex: number; cellValue: string },
>(
  spreadsheetId: string,
  writes: T[],
  lines: string[]
): Promise<{ succeeded: T[]; anyFailed: boolean }> {
  const byTab = new Map<string, T[]>();
  for (const w of writes) {
    const list = byTab.get(w.tabName) || [];
    list.push(w);
    byTab.set(w.tabName, list);
  }
  const succeeded: T[] = [];
  let anyFailed = false;
  for (const batch of byTab.values()) {
    try {
      if (batch.length === 1) {
        const w = batch[0];
        await updateSheetCell(spreadsheetId, w.tabName, w.rowIndex, w.colIndex, w.cellValue);
      } else {
        const updates: SheetCellUpdate[] = batch.map((w) => ({
          tabName: w.tabName,
          rowIndex: w.rowIndex,
          colIndex: w.colIndex,
          value: w.cellValue,
        }));
        await updateSheetCellsBatch(spreadsheetId, updates);
      }
      succeeded.push(...batch);
    } catch (err: unknown) {
      lines.push(visibleError(err, 'Không ghi được Google Sheet. Thử lại sau.'));
      anyFailed = true;
    }
  }
  return { succeeded, anyFailed };
}

async function answerPendingChange(
  answer: 'yes' | 'no',
  senderId: string,
  chatId: string,
  messageId: string,
  text: string,
  now: Date,
  options: DoiCommandOptions
): Promise<DoiCommandResult> {
  const pending = getPendingChanges(senderId, chatId, options.database, now.getTime());
  if (pending.length === 0) {
    return { handled: false, success: false };
  }
  if (answer === 'no') {
    clearPendingChanges(senderId, chatId, options.database);
    const reply = 'Đã giữ nguyên, không đổi ca.';
    await replyTo(options.zaloClient, chatId, reply);
    return { handled: true, success: true, reply, sentScheduleKeys: [] };
  }

  const lines: string[] = [];
  const touched = new Set<ExternalSquad>();
  const failedItems: PendingChange[] = [];
  let failed = false;
  const spreadsheetId = (process.env.GOOGLE_SHEET_ID || '').trim();
  const rowCache = new Map<string, { rowIndex: number; columns: ShiftColumn[]; tabName: string }>();
  for (const item of pending) {
    const cellValue = item.cleared ? '' : item.names.join(', ');
    if (!spreadsheetId) {
      lines.push('Chưa cấu hình Google Sheet để ghi tên.');
      failedItems.push(item);
      failed = true;
      continue;
    }
    const located = await locatePendingCell(item, options, rowCache);
    if (!located.ok) {
      lines.push(located.message);
      failedItems.push(item);
      failed = true;
      continue;
    }
    try {
      await updateSheetCell(spreadsheetId, located.tabName, located.rowIndex, located.colIndex, cellValue);
    } catch (err: unknown) {
      lines.push(visibleError(err, 'Không ghi được Google Sheet. Thử lại sau.'));
      failedItems.push(item);
      failed = true;
      continue;
    }
    saveExternalDutyReport(
      {
        date: item.date,
        squad: item.squad,
        shiftKey: item.shiftKey,
        shiftLabel: item.shiftLabel,
        names: item.names,
        cleared: item.cleared,
        rawMessage: text,
        messageId,
        senderId,
      },
      options.database
    );
    touched.add(item.squad);
    lines.push(`Đã đổi ca ${pendingCaDisplay(item)} ${item.alias} từ ${item.previous} sang ${cellValue || 'ô trống'}. Đã ghi vào Google Sheet.`);
  }
  if (failedItems.length > 0) savePendingChanges(senderId, chatId, failedItems, options.database);
  else clearPendingChanges(senderId, chatId, options.database);
  const sentScheduleKeys = await sendTouchedSquads(touched, now, lines, options);
  const reply = lines.join('\n');
  if (reply) await replyTo(options.zaloClient, chatId, reply);
  return { handled: true, success: !failed, reply, sentScheduleKeys };
}

async function sendTouchedSquads(
  touched: Set<ExternalSquad>,
  now: Date,
  lines: string[],
  options: DoiCommandOptions
): Promise<string[]> {
  const sentScheduleKeys: string[] = [];
  if (options.skipSend || touched.size === 0) return sentScheduleKeys;
  for (const squad of touched) {
    const date = dutyDateForSquad(squad, now);
    const scheduleKey = squad === 'main' ? 'main_duty' : 'culi_duty';
    const sendAt = sendTimeForSquad(squad);
    const due = sendAt && minutesOf(getVietnamTimeParts(now).timeHM) >= minutesOf(sendAt);
    const primaryKey = squad === 'main' ? 'squad_main' : 'squad_culi';
    const primaryChat = getRecipientChatId(primaryKey);
    const already = primaryChat ? hasSentToday(scheduleKey, primaryChat, date, options.database) : false;
    if (!due && !already) continue;
    const result = await sendSchedule(scheduleKey, {
      targetDate: date,
      zaloClient: options.zaloClient,
      isAutomated: false,
    });
    if (result.held) {
      lines.push(result.holdReason || 'Lịch vẫn đang chờ đủ người.');
    } else if (result.results.some((item) => item.success && !item.skippedDueToIdempotency)) {
      sentScheduleKeys.push(scheduleKey);
      lines.push(`Đã gửi lại lịch ngày ${date}.`);
    }
  }
  return sentScheduleKeys;
}

async function replyTo(zalo: ZaloClient | undefined, chatId: string, text: string): Promise<void> {
  if (!chatId || !text) return;
  const client = zalo || getSharedZaloClient();
  try {
    await client.sendMessage(chatId, text);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[ExternalDuty] Không gửi được phản hồi:', message);
  }
}

export interface PartnerNotice {
  text: string;
  styles: ZaloTextStyle[];
  previewHtml: string;
  gateDate: string;
  culiDate: string;
  gateMissing: boolean;
  culiMissing: boolean;
  culiUnreadable: boolean;
}

const ALERT_HIGHLIGHT: string[] = ['b', 'c_db342e'];

function choPrompt(
  squad: ExternalSquad,
  column: Pick<ShiftColumn, 'name' | 'caNumber' | 'subName'>,
  alias: string
): { line: string; ranges: Array<{ start: number; len: number }> } {
  const unit = squad === 'main' ? 'tiểu đội 2' : 'tiểu đội culi';
  const caWord = shiftCommandToken(column);
  const command = `${alias} ${caWord} <tên người trực>`;
  const segments = [
    { text: column.name, highlight: true },
    { text: ' ở ', highlight: false },
    { text: unit, highlight: true },
    { text: ' đang chưa có người trực, bạn hãy xếp người trực bằng câu lệnh: ', highlight: false },
    { text: command, highlight: true },
  ];
  let line = '';
  const ranges: Array<{ start: number; len: number }> = [];
  for (const segment of segments) {
    if (segment.highlight && segment.text.length > 0) {
      ranges.push({ start: line.length, len: segment.text.length });
    }
    line += segment.text;
  }
  return { line, ranges };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderAlertPreview(text: string, styles: ZaloTextStyle[]): string {
  if (styles.length === 0) return escapeHtml(text).replace(/\n/g, '<br>');
  const marks = [...styles].sort((a, b) => a.start - b.start);
  let html = '';
  let cursor = 0;
  for (const mark of marks) {
    if (mark.start < cursor || mark.len <= 0) continue;
    html += escapeHtml(text.slice(cursor, mark.start));
    html += `<strong style="color:#db342e">${escapeHtml(text.slice(mark.start, mark.start + mark.len))}</strong>`;
    cursor = mark.start + mark.len;
  }
  html += escapeHtml(text.slice(cursor));
  return html.replace(/\n/g, '<br>');
}

export async function buildPartnerNotice(
  now: Date = new Date(),
  options: { database?: Database.Database; rowsBySquad?: Partial<Record<ExternalSquad, unknown[][]>> } = {}
): Promise<PartnerNotice> {
  const config = getExternalDutyConfig(options.database);
  const gateDate = dutyDateForSquad('main', now);
  const culiDate = dutyDateForSquad('culi', now);
  const parts: Array<{ line: string; ranges: Array<{ start: number; len: number }> }> = [];
  let gateMissing = false;
  let culiMissing = false;
  let culiUnreadable = false;

  const squads = ['main', 'culi'] as const;
  const rowResults = await Promise.all(
    squads.map(async (squad) => {
      try {
        const rows = options.rowsBySquad?.[squad] || (await loadRows(squad, options));
        return { ok: true as const, rows };
      } catch (err: unknown) {
        return { ok: false as const, err };
      }
    })
  );

  for (let i = 0; i < squads.length; i++) {
    const squad = squads[i];
    const date = squad === 'main' ? gateDate : culiDate;
    const alias = squad === 'main' ? config.aliasMain : config.aliasCuli;
    const loaded = rowResults[i];
    if (!loaded.ok) {
      const detail = loaded.err instanceof Error ? loaded.err.message : String(loaded.err);
      console.error(`[ExternalDuty] Không đọc được lịch ${squadLabel(squad)}:`, detail);
      const unit = squad === 'main' ? 'tiểu đội 2' : 'tiểu đội culi';
      parts.push({ line: `Không đọc được lịch ${unit}.`, ranges: [] });
      if (squad === 'culi') culiUnreadable = true;
      if (squad === 'main') gateMissing = true;
      else culiMissing = true;
      continue;
    }
    try {
      const rows = loaded.rows;
      const scheduleKey = squad === 'main' ? 'main_duty' : 'culi_duty';
      const style = getEffectiveScheduleConfig(scheduleKey).squad?.header_style || (squad === 'main' ? 'two_row_merged' : 'single_row');
      const read = readShiftColumns(rows, style, date);
      const reports = listExternalDutyReports(date, squad, options.database);
      const waiting = findChoColumns(read.columns).filter(
        (col) => !reports.some((report) => report.shiftKey === col.name && !report.cleared && report.names.length > 0)
      );
      if (squad === 'main') gateMissing = waiting.length > 0;
      else culiMissing = waiting.length > 0;
      for (const col of waiting) {
        parts.push(choPrompt(squad, col, alias));
      }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[ExternalDuty] Không đọc được lịch ${squadLabel(squad)}:`, detail);
      const unit = squad === 'main' ? 'tiểu đội 2' : 'tiểu đội culi';
      parts.push({ line: `Không đọc được lịch ${unit}.`, ranges: [] });
      if (squad === 'culi') culiUnreadable = true;
      if (squad === 'main') gateMissing = true;
      else culiMissing = true;
    }
  }

  let text = '';
  const styles: ZaloTextStyle[] = [];
  for (const part of parts) {
    const base = text.length === 0 ? 0 : text.length + 1;
    text = text.length === 0 ? part.line : `${text}\n${part.line}`;
    for (const range of part.ranges) {
      styles.push({ start: base + range.start, len: range.len, st: ALERT_HIGHLIGHT });
    }
  }
  if (!text) text = 'Đã xếp đủ các ca đang chờ.';

  return {
    text,
    styles,
    previewHtml: renderAlertPreview(text, styles),
    gateDate,
    culiDate,
    gateMissing,
    culiMissing,
    culiUnreadable,
  };
}
