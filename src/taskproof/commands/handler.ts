/**
 * handler.ts
 *
 * Official bot nhận lệnh task-proof.
 * /task /tasks /nhac /huy /dong /quet: chat riêng 1-1 với admin.
 * /lienket vẫn gõ trong nhóm. Worker đối chiếu ảnh, nhắc, và báo cáo.
 */

import { getSharedZaloClient } from '../../core/zaloClient';
import { getDatabase } from '../../store';
import { ACTION_LABELS, parseTaskSpec } from '../actionParser';
import { formatEngineReply } from '../engineMode';
import { normalizeFacebookUrl } from './facebookUrl';
import {
  GROUP_COMMAND_HINT,
  LIENKET_IN_GROUP_HINT,
  NO_LINKED_GROUPS_HINT,
  PRIVATE_NOT_ADMIN_HINT,
  LinkedGroup,
  cancelOpenGroupPicks,
  completePickByIndex,
  createGroupPick,
  formatPickerMessage,
  formatVnDeadline,
  getOpenGroupPickForAdmin,
  listLinkedGroups,
  resolveGroupChoice,
  updateOpenPickCaption,
} from '../groupPick';
import { cancelTask, completeTask } from '../records/lifecycle';
import { kickTaskCompletionReport, TaskReportResult } from '../records/report';
import { getTaskproofSetting, setTaskproofSetting } from '../records/settings';
import { updateTaskConfig } from '../records/taskEditor';
import {
  duplicateTaskMessage,
  findDuplicatePostTask,
  formatTasksListReply,
  insertNewTask,
  InsertedTask,
  InsertTaskInput,
  listOpenTasks,
  TaskListRow,
} from '../records/tasks';
import { historyFetchCount } from '../quet';
import {
  postEnsureListening,
  postEngineMode,
  postLinkGroup,
  postMaybeStop,
  postRemind,
  postScanHistory,
  EnsureListeningResponse,
} from '../http/workerClient';
import {
  ACTIONS_ASK_REPLY,
  clearSamplePending,
  downloadSampleImage,
  getOpenSample,
  SAMPLE_ASK_REPLY,
  sampleAskReply,
  SAMPLE_CAPTION_FALLBACK,
  SAMPLE_DOWNLOAD_FAIL_REPLY,
  SAMPLE_NEED_PHOTO_REPLY,
  saveAwaitingSample,
  updatePendingActions,
  updateSampleCaption,
  writeAcceptedSample,
} from '../sampleCaption';
import { parseTaskproofCommand } from './parser';
import { isUnsupportedEvent } from './payload';
import { getTaskByExactShortCode, TaskShortCodeRow } from './shortCode';
import { ParseCommandResult, ParsedTaskFields, WebhookInbound } from './types';

export { ACTIONS_ASK_REPLY, SAMPLE_ASK_REPLY, SAMPLE_CAPTION_FALLBACK, SAMPLE_NEED_PHOTO_REPLY };

const RESEND_SAMPLE_PHOTO = `${ACTIONS_ASK_REPLY}\nGửi lại ảnh sau khi chọn việc cần làm.`;

export {
  GROUP_COMMAND_HINT,
  LIENKET_IN_GROUP_HINT,
  NO_LINKED_GROUPS_HINT,
  PRIVATE_NOT_ADMIN_HINT,
} from '../groupPick';

export interface TaskproofCommandDeps {
  sendMessage: (chatId: string, text: string) => Promise<unknown>;
  ensureListening?: (taskId?: string) => Promise<EnsureListeningResponse>;
  linkGroup?: (
    officialChatId: string,
    zcaGroupId?: string
  ) => Promise<{ status: number; json: Record<string, unknown> }>;
  remind?: (taskId: string) => Promise<{ status: number; json: Record<string, unknown> }>;
  scanHistory?: (
    taskId: string,
    count: number,
    replyChatId: string
  ) => Promise<{ status: number; json: Record<string, unknown> }>;
  lookupTask?: (shortCode: string) => TaskShortCodeRow | null;
  cancelTask?: (taskId: string) => boolean;
  completeTask?: (taskId: string) => boolean;
  kickReport?: (taskId: string) => Promise<TaskReportResult[]>;
  insertTask?: (input: InsertTaskInput) => InsertedTask;
  listTasks?: () => TaskListRow[];
  listLinkedGroups?: () => LinkedGroup[];
  getAdminChatId?: () => string;
  publicBaseUrl?: () => string;
  now?: () => number;
  downloadSampleImage?: (url: string) => Promise<Buffer | null>;
  maybeStop?: () => Promise<unknown>;
  postEngineMode?: (
    mode: 'hybrid' | 'sift'
  ) => Promise<{ status: number; json?: Record<string, unknown> }>;
}

function defaultSendMessage(chatId: string, text: string): Promise<unknown> {
  return getSharedZaloClient().sendMessage(chatId, text);
}

function defaultLookupTask(shortCode: string): TaskShortCodeRow | null {
  return getTaskByExactShortCode(getDatabase(), shortCode);
}

function defaultCancelTask(taskId: string): boolean {
  return cancelTask(getDatabase(), taskId);
}

function defaultCompleteTask(taskId: string): boolean {
  return completeTask(getDatabase(), taskId);
}

function defaultKickReport(taskId: string): Promise<TaskReportResult[]> {
  return kickTaskCompletionReport(taskId);
}

function defaultInsertTask(input: InsertTaskInput): InsertedTask {
  return insertNewTask(input);
}

function defaultListTasks(): TaskListRow[] {
  return listOpenTasks();
}

function defaultAdminChatId(): string {
  return (getTaskproofSetting('admin_official_chat_id') || '').trim();
}

function defaultListLinkedGroups(): LinkedGroup[] {
  return listLinkedGroups();
}

export function formatParseReply(inbound: WebhookInbound): string | null {
  const parsed = parseTaskproofCommand(inbound);
  if (!parsed.found) return null;
  if (!parsed.ok) return parsed.error;

  switch (parsed.command) {
    case 'task': {
      const soLuong = parsed.fields.requiredCount === null ? 'mặc định' : String(parsed.fields.requiredCount);
      const han =
        parsed.fields.deadlineUtcMs && parsed.fields.deadlineUtcMs > 0
          ? `${formatVnDeadline(parsed.fields.deadlineUtcMs)} (Asia/Ho_Chi_Minh)`
          : 'mặc định (1 giờ sau khi tạo)';
      const lines = [
        'Lệnh /task hợp lệ.',
        `• Link: ${parsed.fields.link}`,
        `• Caption: ${parsed.fields.caption || '(ảnh mẫu)'}`,
        `• Số lượng: ${soLuong}`,
        `• Hạn chót: ${han}`,
      ];
      if (parsed.fields.engine) {
        lines.push(`• Engine: ${parsed.fields.engine}`);
      }
      return lines.join('\n');
    }
    case 'tasks':
      return 'Lệnh /tasks hợp lệ.';
    case 'nhac':
      return parsed.shortCode
        ? `Lệnh /nhac hợp lệ. Mã: ${parsed.shortCode}`
        : 'Lệnh /nhac hợp lệ. Nhắc mọi task đang mở.';
    case 'dong':
      return `Lệnh /dong hợp lệ. Mã: ${parsed.shortCode}`;
    case 'huy':
      return `Lệnh /huy hợp lệ. Mã: ${parsed.shortCode}`;
    case 'quet':
      return `Lệnh /quet hợp lệ. Mã: ${parsed.shortCode}. Số tin: ${parsed.count}.`;
    case 'lienket':
      return parsed.method === 'A'
        ? 'Lệnh /lienket hợp lệ (cách A).'
        : `Lệnh /lienket hợp lệ (cách B). zca_group_id=${parsed.zcaGroupId}`;
    default:
      return null;
  }
}

export function isPrivateChat(inbound: WebhookInbound): boolean {
  if (inbound.chatType === 'PRIVATE') return true;
  if (inbound.chatType === 'GROUP') return false;
  return Boolean(inbound.chatId && inbound.senderId && inbound.chatId === inbound.senderId);
}

function isAdminDm(inbound: WebhookInbound, adminId: string): boolean {
  return Boolean(adminId && isPrivateChat(inbound) && inbound.chatId === adminId);
}

/** Option B: Zalo ẩn /task sau thẻ xem trước — nhắc gửi lại văn bản 1-1, không đánh thức worker. */
export const PREVIEW_CARD_HINT =
  'Zalo đổi tin thành thẻ xem trước nên bot không đọc được lệnh. Gửi lại /task dạng văn bản thuần trong chat riêng 1-1 với bot (tắt xem trước, hoặc để Link sang tin sau).';

export const PREVIEW_HINT_THROTTLE_MS = 5 * 60 * 1000;

const lastPreviewHintAt = new Map<string, number>();

export function resetPreviewHintThrottle(): void {
  lastPreviewHintAt.clear();
}

function shouldSendPreviewHint(chatId: string, now: number): boolean {
  const prev = lastPreviewHintAt.get(chatId);
  if (prev !== undefined && now - prev < PREVIEW_HINT_THROTTLE_MS) return false;
  lastPreviewHintAt.set(chatId, now);
  return true;
}

async function maybeHintPreviewCard(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<boolean> {
  if (!isUnsupportedEvent(inbound.eventName)) return false;
  if (!inbound.chatId) return false;
  const now = deps.now ?? Date.now;
  if (!shouldSendPreviewHint(inbound.chatId, now())) return true;
  try {
    await deps.sendMessage(inbound.chatId, PREVIEW_CARD_HINT);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] Không gửi được gợi ý thẻ xem trước:', msg);
  }
  return true;
}

function loginHint(listen: EnsureListeningResponse): string {
  if (listen.state === 'qr_required') {
    return 'QR đang gửi admin. Hãy quét mã để worker đăng nhập.';
  }
  if (listen.status >= 400) {
    return `Worker chưa đăng nhập zca-js (${listen.state}${listen.error ? `: ${listen.error}` : ''}).`;
  }
  return '';
}

async function handleLienket(
  inbound: WebhookInbound,
  parsed: Extract<ParseCommandResult, { ok: true; command: 'lienket' }>,
  deps: TaskproofCommandDeps
): Promise<void> {
  const ensureListening = deps.ensureListening ?? (() => postEnsureListening());
  const linkGroup = deps.linkGroup ?? postLinkGroup;

  let listen: EnsureListeningResponse;
  try {
    listen = await ensureListening();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] ensure-listening lỗi:', msg);
    await deps.sendMessage(
      inbound.chatId,
      'Worker không chạy. /gui vẫn dùng được. Thử lại /lienket sau.'
    );
    return;
  }

  if (parsed.method === 'A' && listen.status >= 400) {
    await deps.sendMessage(
      inbound.chatId,
      `Không mở được cửa liên kết. ${loginHint(listen)} Gõ /lienket lại sau khi đăng nhập.`
    );
    return;
  }

  let link: { status: number; json: Record<string, unknown> };
  try {
    link = await linkGroup(
      inbound.chatId,
      parsed.method === 'B' ? parsed.zcaGroupId : undefined
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] link-group lỗi:', msg);
    await deps.sendMessage(
      inbound.chatId,
      'Không gọi được worker để liên kết nhóm. Thử lại /lienket.'
    );
    return;
  }

  if (link.status >= 400) {
    const err = typeof link.json.error === 'string' ? link.json.error : `HTTP ${link.status}`;
    await deps.sendMessage(inbound.chatId, `Không liên kết được: ${err}`);
    return;
  }

  if (parsed.method === 'A') {
    const challenge = link.json.challenge;
    if (typeof challenge !== 'string' || !challenge.trim()) {
      await deps.sendMessage(inbound.chatId, 'Worker chưa cung cấp mã liên kết. Thử lại sau.');
      return;
    }
    const lines = [
      'Đang mở liên kết 2 phút. Gửi đúng mã sau vào nhóm vừa gọi /lienket (tài khoản phụ zca-js phải ở trong nhóm).',
      challenge,
    ];
    const hint = loginHint(listen);
    if (hint) lines.push(hint);
    await deps.sendMessage(inbound.senderId, lines.join('\n'));
    return;
  }

  const zca = typeof link.json.zca_group_id === 'string' ? link.json.zca_group_id : parsed.zcaGroupId;
  await deps.sendMessage(inbound.chatId, `Đã liên kết: ${zca}`);
}

function remindReply(code: string, status: number, json: Record<string, unknown>): string {
  const error = typeof json.error === 'string' ? json.error : '';
  if (status === 404 || error === 'task not found') {
    return `Không tìm thấy mã ${code}.`;
  }
  if (error === 'unlinked' || (status === 409 && error === 'unlinked')) {
    return `Nhóm chưa liên kết. Gõ /lienket trong nhóm đó rồi /nhac ${code}.`;
  }
  if (status >= 400 && /cancelled|completed/.test(error)) {
    return `Task ${code} đã đóng hoặc hủy, không nhắc.`;
  }
  if (status >= 400) {
    return `Không nhắc được ${code}${error ? `: ${error}` : ''}.`;
  }

  const kind = typeof json.kind === 'string' ? json.kind : '';
  const missing = typeof json.missing_count === 'number' ? json.missing_count : 0;
  const reminded = json.reminded === true;

  if (kind === 'none' || (!reminded && kind === 'none')) {
    return `Không còn thành viên nào cần nhắc cho mã ${code}.`;
  }
  if (!reminded && (error === 'qr_required' || json.state === 'qr_required')) {
    return `QR đang gửi admin. Quét xong hãy gõ /nhac ${code} lại.`;
  }
  if (!reminded) {
    return `Chưa gửi được nhắc ${code}${error ? `: ${error}` : ''}.`;
  }
  if (kind === 'all') {
    return `Đã gửi @all — còn ${missing} người chưa nộp (${code}).`;
  }
  if (kind === 'generic') {
    return `Đã gửi nhắc trong nhóm (không lấy được danh sách thành viên). Mã ${code}.`;
  }
  return `Đã nhắc ${missing} người chưa nộp (${code}).`;
}

/** Đăng nhập worker một lần. false = đã trả lời admin, không nhắc tiếp. */
async function prepareNhacWorker(
  deps: TaskproofCommandDeps,
  chatId: string,
  retryHint: string
): Promise<boolean> {
  const ensureListening = deps.ensureListening ?? (() => postEnsureListening());
  let listen: EnsureListeningResponse;
  try {
    listen = await ensureListening();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] /nhac ensure-listening lỗi:', msg);
    await deps.sendMessage(
      chatId,
      'Worker không chạy. /gui vẫn dùng được. Thử lại /nhac sau.'
    );
    return false;
  }

  if (listen.status >= 400) {
    await deps.sendMessage(
      chatId,
      `Không nhắc được. ${loginHint(listen)} ${retryHint}`
    );
    return false;
  }
  return true;
}

function isOpenTaskStatus(status: string): boolean {
  return status === 'collecting' || status === 'overdue';
}

/** /nhac không mã: nhắc lần lượt mọi task đang thu hoặc quá hạn. */
async function handleNhacAll(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<void> {
  const list = deps.listTasks ?? defaultListTasks;
  const open = list().filter((row) => isOpenTaskStatus(row.status));
  if (open.length === 0) {
    await deps.sendMessage(inbound.chatId, 'Không có task đang thu hoặc quá hạn.');
    return;
  }

  const linked = open.filter((row) => row.zca_group_id);
  if (linked.length === 0) {
    const lines = open.map(
      (row) => `• Nhóm chưa liên kết. Gõ /lienket trong nhóm đó rồi /nhac ${row.short_code}.`
    );
    await deps.sendMessage(
      inbound.chatId,
      [`Không nhắc được ${open.length} task — nhóm chưa liên kết.`, ...lines].join('\n')
    );
    return;
  }

  const ready = await prepareNhacWorker(
    deps,
    inbound.chatId,
    'Gõ /nhac lại sau khi đăng nhập.'
  );
  if (!ready) return;

  const remind = deps.remind ?? postRemind;
  const lines: string[] = [];
  for (const task of open) {
    if (!task.zca_group_id) {
      lines.push(
        `• Nhóm chưa liên kết. Gõ /lienket trong nhóm đó rồi /nhac ${task.short_code}.`
      );
      continue;
    }
    try {
      const result = await remind(task.id);
      lines.push(`• ${remindReply(task.short_code, result.status, result.json)}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[TaskProof] /nhac remind lỗi:', msg);
      lines.push(`• Không gọi được worker để nhắc ${task.short_code}.`);
    }
  }

  await deps.sendMessage(
    inbound.chatId,
    [`Nhắc ${open.length} task đang mở:`, ...lines].join('\n')
  );
}

async function handleNhac(
  inbound: WebhookInbound,
  parsed: { shortCode: string | null },
  deps: TaskproofCommandDeps
): Promise<void> {
  if (!parsed.shortCode) {
    await handleNhacAll(inbound, deps);
    return;
  }

  const lookupTask = deps.lookupTask ?? defaultLookupTask;
  const remind = deps.remind ?? postRemind;
  const code = parsed.shortCode;

  const task = lookupTask(code);
  if (!task) {
    await deps.sendMessage(
      inbound.chatId,
      `Không tìm thấy mã ${code}. Mã phải đúng 6 ký tự [A-Z0-9], không dùng UUID.`
    );
    return;
  }
  if (!isOpenTaskStatus(task.status)) {
    await deps.sendMessage(inbound.chatId, `Task ${code} đã đóng hoặc hủy, không nhắc.`);
    return;
  }
  if (!task.zca_group_id) {
    await deps.sendMessage(
      inbound.chatId,
      `Nhóm chưa liên kết. Gõ /lienket trong nhóm đó rồi /nhac ${code}.`
    );
    return;
  }

  const ready = await prepareNhacWorker(
    deps,
    inbound.chatId,
    `Gõ /nhac ${code} lại sau khi đăng nhập.`
  );
  if (!ready) return;

  let result: { status: number; json: Record<string, unknown> };
  try {
    result = await remind(task.id);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] /nhac remind lỗi:', msg);
    await deps.sendMessage(inbound.chatId, `Không gọi được worker để nhắc ${code}. Thử lại /nhac.`);
    return;
  }

  await deps.sendMessage(inbound.chatId, remindReply(code, result.status, result.json));
}

function quetReply(
  code: string,
  count: number,
  status: number,
  json: Record<string, unknown>
): string {
  const n = historyFetchCount(count);
  const error = typeof json.error === 'string' ? json.error : '';
  if (status === 404 || error === 'task not found') {
    return `Không tìm thấy mã ${code}.`;
  }
  if (error === 'unlinked' || (status === 409 && error === 'unlinked')) {
    return `Nhóm chưa liên kết. Gõ /lienket trong nhóm đó rồi /quet ${code}.`;
  }
  if (status >= 400 && /cancelled|completed/.test(error)) {
    return `Task ${code} đã đóng hoặc hủy, không quét.`;
  }
  if (error === 'already_scanning' || json.state === 'already_scanning') {
    return `Đang quét ${code} rồi. Đợi tin kết quả.`;
  }
  if (!error && (status === 202 || json.state === 'scanning')) {
    return `Đang quét ${n} tin gần nhất cho mã ${code}… Kết quả sẽ gửi sau.`;
  }
  if (status >= 400) {
    return `Không quét được ${code}${error ? `: ${error}` : ''}.`;
  }
  return `Đang quét ${n} tin gần nhất cho mã ${code}… Kết quả sẽ gửi sau.`;
}

async function handleQuet(
  inbound: WebhookInbound,
  parsed: { shortCode: string; count: number },
  deps: TaskproofCommandDeps
): Promise<void> {
  const lookupTask = deps.lookupTask ?? defaultLookupTask;
  const ensureListening = deps.ensureListening ?? (() => postEnsureListening());
  const scanHistory = deps.scanHistory ?? postScanHistory;
  const code = parsed.shortCode;

  const task = lookupTask(code);
  if (!task) {
    await deps.sendMessage(
      inbound.chatId,
      `Không tìm thấy mã ${code}. Mã phải đúng 6 ký tự [A-Z0-9], không dùng UUID.`
    );
    return;
  }
  if (task.status !== 'collecting' && task.status !== 'overdue') {
    await deps.sendMessage(inbound.chatId, `Task ${code} đã đóng hoặc hủy, không quét.`);
    return;
  }
  if (!task.zca_group_id) {
    await deps.sendMessage(
      inbound.chatId,
      `Nhóm chưa liên kết. Gõ /lienket trong nhóm đó rồi /quet ${code}.`
    );
    return;
  }

  let listen: EnsureListeningResponse;
  try {
    listen = await ensureListening();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] /quet ensure-listening lỗi:', msg);
    await deps.sendMessage(
      inbound.chatId,
      'Worker không chạy. /gui vẫn dùng được. Thử lại /quet sau.'
    );
    return;
  }

  if (listen.status >= 400) {
    await deps.sendMessage(
      inbound.chatId,
      `Không quét được. ${loginHint(listen)} Gõ /quet ${code} lại sau khi đăng nhập.`
    );
    return;
  }
  if (listen.state === 'qr_required') {
    await deps.sendMessage(
      inbound.chatId,
      `QR đang gửi admin. Quét xong hãy gõ /quet ${code} lại.`
    );
    return;
  }

  let result: { status: number; json: Record<string, unknown> };
  try {
    result = await scanHistory(task.id, parsed.count, inbound.chatId);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] /quet scan-history lỗi:', msg);
    await deps.sendMessage(inbound.chatId, `Không gọi được worker để quét ${code}. Thử lại /quet.`);
    return;
  }

  await deps.sendMessage(inbound.chatId, quetReply(code, parsed.count, result.status, result.json));
}

async function pickSampleGroup(
  fields: ParsedTaskFields,
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<void> {
  const groups = (deps.listLinkedGroups ?? defaultListLinkedGroups)();
  if (groups.length === 0) {
    await deps.sendMessage(inbound.chatId, NO_LINKED_GROUPS_HINT);
    return;
  }

  const now = (deps.now ?? Date.now)();
  const pick = createGroupPick({
    adminChatId: inbound.chatId,
    fields,
    groups,
    now,
  });
  const base = deps.publicBaseUrl?.() ?? '';
  await deps.sendMessage(
    inbound.chatId,
    formatPickerMessage(pick, base || undefined, { sample: true })
  );
}

function inboundPhotoUrl(inbound: WebhookInbound): string {
  if ((inbound.photo || '').trim()) return inbound.photo.trim();
  const attachments = inbound.message.attachments;
  if (!Array.isArray(attachments)) return '';
  for (const item of attachments) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const payload =
      rec.payload && typeof rec.payload === 'object' ? (rec.payload as Record<string, unknown>) : null;
    const url = String(rec.url || rec.photo || (payload && (payload.url || payload.href)) || '').trim();
    if (/^https?:\/\//i.test(url)) return url;
  }
  return '';
}

function isSampleImageMessage(inbound: WebhookInbound): boolean {
  if (inbound.eventName.trim().toLowerCase() === 'message.image.received') return true;
  return Boolean(inboundPhotoUrl(inbound));
}

async function sendSamplePicker(
  inbound: WebhookInbound,
  caption: string,
  deps: TaskproofCommandDeps
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const pending = getOpenSample(inbound.chatId, now);
  if (!pending) return;
  const existing = getOpenGroupPickForAdmin(inbound.chatId, now);
  if (existing) {
    const updated = updateOpenPickCaption(inbound.chatId, caption, now);
    if (!updated) return;
    const base = deps.publicBaseUrl?.() ?? '';
    await deps.sendMessage(inbound.chatId, formatPickerMessage(updated, base || undefined, { sample: true }));
    return;
  }
  await pickSampleGroup(
    {
      link: pending.link,
      caption,
      requiredCount: pending.requiredCount,
      deadlineUtcMs: pending.deadline > 0 ? pending.deadline : null,
      needsSampleImage: false,
      actions: pending.requiredActions,
      postType: pending.postType ?? undefined,
      postTypeLocked: pending.postTypeLocked,
      engine: pending.engine ?? undefined,
    },
    inbound,
    deps
  );
}

async function acceptSamplePhoto(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const pending = getOpenSample(inbound.chatId, now);
  if (!pending) {
    await deps.sendMessage(inbound.chatId, 'Hết hạn chờ ảnh mẫu. Gõ /task <link> lại.');
    return;
  }
  const photoUrl = inboundPhotoUrl(inbound);
  if (!photoUrl) {
    await deps.sendMessage(inbound.chatId, SAMPLE_DOWNLOAD_FAIL_REPLY);
    return;
  }
  let downloaded: Awaited<ReturnType<typeof downloadSampleImage>>;
  try {
    downloaded = await downloadSampleImage(photoUrl, deps.downloadSampleImage);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] Tải ảnh mẫu lỗi:', msg);
    await deps.sendMessage(inbound.chatId, SAMPLE_DOWNLOAD_FAIL_REPLY);
    return;
  }
  if (!downloaded.ok) {
    await deps.sendMessage(inbound.chatId, downloaded.reply);
    return;
  }
  const caption = (pending.caption || '').trim() || SAMPLE_CAPTION_FALLBACK;
  const saved = writeAcceptedSample(inbound.chatId, downloaded.image, caption, photoUrl, now);
  if (!saved) {
    await deps.sendMessage(inbound.chatId, 'Hết hạn chờ ảnh mẫu. Gõ /task <link> lại.');
    return;
  }
  await sendSamplePicker(inbound, caption, deps);
}

function defaultEngineSetting(): 'hybrid' | 'sift' {
  try {
    return getTaskproofSetting('taskproof_engine') === 'sift' ? 'sift' : 'hybrid';
  } catch {
    return 'hybrid';
  }
}

function findSingleGroupDuplicate(officialChatId: string, link: string): { short_code: string; status: string } | null {
  const canonical = normalizeFacebookUrl(link);
  if (!canonical) return null;
  try {
    return findDuplicatePostTask(officialChatId, canonical.canonicalUrl);
  } catch {
    return null;
  }
}

async function handleTaskCreate(
  inbound: WebhookInbound,
  parsed: Extract<ParseCommandResult, { ok: true; command: 'task' }>,
  deps: TaskproofCommandDeps
): Promise<void> {
  const effectiveEngine = parsed.fields.engine ?? defaultEngineSetting();
  const fields: ParsedTaskFields = { ...parsed.fields, engine: effectiveEngine };
  const now = (deps.now ?? Date.now)();
  cancelOpenGroupPicks(inbound.chatId);
  clearSamplePending(inbound.chatId);

  const groups = (deps.listLinkedGroups ?? defaultListLinkedGroups)();
  if (groups.length === 0) {
    await deps.sendMessage(inbound.chatId, NO_LINKED_GROUPS_HINT);
    return;
  }
  if (groups.length === 1) {
    const existing = findSingleGroupDuplicate(groups[0].official_chat_id, fields.link);
    if (existing) {
      await deps.sendMessage(inbound.chatId, duplicateTaskMessage(existing));
      return;
    }
  }
  const actionsForPending =
    effectiveEngine === 'sift' && (!fields.actions || fields.actions.length === 0)
      ? (['like'] as const)
      : fields.actions ?? null;
  saveAwaitingSample({
    adminChatId: inbound.chatId,
    link: fields.link,
    caption: fields.caption,
    requiredCount: fields.requiredCount,
    deadline: fields.deadlineUtcMs && fields.deadlineUtcMs > 0 ? fields.deadlineUtcMs : 0,
    now,
    requiredActions: actionsForPending ? [...actionsForPending] : null,
    postType: fields.postType ?? null,
    postTypeLocked: Boolean(fields.postTypeLocked),
    engine: effectiveEngine,
  });
  const actionsReady =
    effectiveEngine === 'sift' || Boolean(fields.actions && fields.actions.length > 0);
  if (!actionsReady) {
    const photoAttached = isSampleImageMessage(inbound) && Boolean(inboundPhotoUrl(inbound));
    await deps.sendMessage(inbound.chatId, photoAttached ? RESEND_SAMPLE_PHOTO : ACTIONS_ASK_REPLY);
    return;
  }
  if (isSampleImageMessage(inbound) && inboundPhotoUrl(inbound)) {
    await acceptSamplePhoto(inbound, deps);
    return;
  }
  await deps.sendMessage(
    inbound.chatId,
    sampleAskReply(actionsForPending ? [...actionsForPending] : null, effectiveEngine)
  );
}

async function maybeAnswerActions(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<boolean> {
  const now = (deps.now ?? Date.now)();
  const pending = getOpenSample(inbound.chatId, now);
  if (!pending || (pending.requiredActions && pending.requiredActions.length > 0)) return false;
  if (isSampleImageMessage(inbound)) {
    await deps.sendMessage(inbound.chatId, RESEND_SAMPLE_PHOTO);
    return true;
  }
  const text = (inbound.commandText || inbound.text || '').trim();
  if (!text || text.startsWith('/')) return false;
  const spec = parseTaskSpec(text);
  const nextEngine = spec.engine ?? pending.engine;
  if (spec.actions.length === 0 && spec.engine !== 'sift') {
    if (spec.postType || spec.engine) {
      updatePendingActions(
        inbound.chatId,
        [],
        spec.postType ?? pending.postType,
        Boolean(spec.postType),
        now,
        undefined,
        nextEngine
      );
    }
    await deps.sendMessage(inbound.chatId, ACTIONS_ASK_REPLY);
    return true;
  }
  const nextActions = spec.actions.length > 0 ? spec.actions : (['like'] as const);
  const updated = updatePendingActions(
    inbound.chatId,
    [...nextActions],
    spec.postType ?? pending.postType,
    Boolean(spec.postType) || pending.postTypeLocked,
    now,
    undefined,
    nextEngine
  );
  if (!updated) {
    await deps.sendMessage(inbound.chatId, 'Hết hạn chờ ảnh mẫu. Gõ /task <link> lại.');
    return true;
  }
  await deps.sendMessage(
    inbound.chatId,
    sampleAskReply(updated.requiredActions, updated.engine)
  );
  return true;
}

async function maybeReviseSample(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<boolean> {
  const now = (deps.now ?? Date.now)();
  const pending = getOpenSample(inbound.chatId, now);
  if (!pending) return false;
  if (isSampleImageMessage(inbound)) {
    await acceptSamplePhoto(inbound, deps);
    return true;
  }
  const text = (inbound.commandText || inbound.text || '').trim();
  if (!text || text.startsWith('/')) return false;
  if (!pending.caption || !pending.imagePath) {
    await deps.sendMessage(inbound.chatId, SAMPLE_NEED_PHOTO_REPLY);
    return true;
  }
  const pick = getOpenGroupPickForAdmin(inbound.chatId, now);
  if (pick && resolveGroupChoice(text, pick.groups)) return false;
  const updated = updateSampleCaption(inbound.chatId, text, now);
  if (!updated) return false;
  await sendSamplePicker(inbound, text, deps);
  return true;
}

async function maybeHandlePickReply(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<boolean> {
  const text = (inbound.commandText || inbound.text || '').trim();
  if (!text || text.startsWith('/')) return false;
  const now = (deps.now ?? Date.now)();
  const pick = getOpenGroupPickForAdmin(inbound.chatId, now);
  if (!pick) return false;
  const group = resolveGroupChoice(text, pick.groups);
  if (!group) {
    await deps.sendMessage(
      inbound.chatId,
      'Không khớp nhóm. Bấm link trong tin trước, hoặc trả lời đúng số thứ tự.'
    );
    return true;
  }
  const index1 = pick.groups.findIndex((row) => row.official_chat_id === group.official_chat_id) + 1;
  const result = await completePickByIndex(
    pick.token,
    index1,
    {
      sendMessage: deps.sendMessage,
      insertTask: deps.insertTask ?? defaultInsertTask,
      ensureListening: deps.ensureListening,
    },
    now
  );
  if (!result.ok) {
    await deps.sendMessage(inbound.chatId, result.body);
  }
  return true;
}

async function handleTasksList(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps
): Promise<void> {
  const list = deps.listTasks ?? defaultListTasks;
  const rows = list();
  await deps.sendMessage(inbound.chatId, formatTasksListReply(rows));
}

async function handleDong(
  inbound: WebhookInbound,
  parsed: { shortCode: string },
  deps: TaskproofCommandDeps
): Promise<void> {
  const lookupTask = deps.lookupTask ?? defaultLookupTask;
  const doComplete = deps.completeTask ?? defaultCompleteTask;
  const code = parsed.shortCode;

  const task = lookupTask(code);
  if (!task) {
    await deps.sendMessage(
      inbound.chatId,
      `Không tìm thấy mã ${code}. Mã phải đúng 6 ký tự [A-Z0-9], không dùng UUID.`
    );
    return;
  }
  if (task.status !== 'collecting' && task.status !== 'overdue') {
    await deps.sendMessage(inbound.chatId, `Task ${code} đã đóng hoặc hủy trước đó.`);
    return;
  }

  const ok = doComplete(task.id);
  if (!ok) {
    await deps.sendMessage(inbound.chatId, `Không đóng được ${code}.`);
    return;
  }

  const kickReport = deps.kickReport ?? defaultKickReport;
  let reported = false;
  try {
    const results = await kickReport(task.id);
    reported = results.some((row) => row.reported && row.error !== 'already_reported');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TaskProof] /dong kick báo cáo ${code} lỗi:`, msg);
  }

  await deps.sendMessage(
    inbound.chatId,
    reported
      ? `Đã đóng task ${code}. Đã gửi báo cáo với minh chứng đã nộp.`
      : `Đã đóng task ${code}. Báo cáo chưa gửi được, sẽ thử lại sau.`
  );
  const maybeStop = deps.maybeStop ?? postMaybeStop;
  void Promise.resolve(maybeStop()).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProof] /dong maybe-stop:', msg);
  });
}

async function handleHuy(
  inbound: WebhookInbound,
  parsed: { shortCode: string },
  deps: TaskproofCommandDeps
): Promise<void> {
  const lookupTask = deps.lookupTask ?? defaultLookupTask;
  const doCancel = deps.cancelTask ?? defaultCancelTask;
  const code = parsed.shortCode;

  const task = lookupTask(code);
  if (!task) {
    await deps.sendMessage(
      inbound.chatId,
      `Không tìm thấy mã ${code}. Mã phải đúng 6 ký tự [A-Z0-9], không dùng UUID.`
    );
    return;
  }
  if (task.status !== 'collecting' && task.status !== 'overdue') {
    await deps.sendMessage(inbound.chatId, `Task ${code} đã đóng hoặc hủy trước đó.`);
    return;
  }

  const ok = doCancel(task.id);
  if (!ok) {
    await deps.sendMessage(inbound.chatId, `Không hủy được ${code}.`);
    return;
  }
  await deps.sendMessage(
    inbound.chatId,
    `Đã hủy task ${code}. Không gửi báo cáo. Worker sẽ dừng nếu không còn task liên kết mở.`
  );
  const maybeStop = deps.maybeStop ?? postMaybeStop;
  void Promise.resolve(maybeStop()).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProof] /huy maybe-stop:', msg);
  });
}

async function handleSuatask(
  inbound: WebhookInbound,
  parsed: Extract<ParseCommandResult, { ok: true; command: 'suatask' }>,
  deps: TaskproofCommandDeps
): Promise<void> {
  const lookupTask = deps.lookupTask ?? defaultLookupTask;
  const code = parsed.shortCode;
  const task = lookupTask(code);
  if (!task) {
    await deps.sendMessage(
      inbound.chatId,
      `Không tìm thấy mã ${code}. Mã phải đúng 6 ký tự [A-Z0-9], không dùng UUID.`
    );
    return;
  }
  try {
    const result = updateTaskConfig(task.id, {
      newActions: parsed.actions.length > 0 ? parsed.actions : undefined,
      newPostType: parsed.postType,
    });
    const actions = result.finalActions.map((action) => ACTION_LABELS[action]).join(', ');
    const kind = result.finalPostType === 'video' ? 'video' : 'ảnh';
    const lines = [
      `Đã sửa task ${code}: ${actions}. Loại bài: ${kind}.`,
      `Đủ việc: ${result.completedCount}. Còn thiếu: ${result.incompleteCount}.`,
    ];
    if (result.reopened) {
      lines.push('Chưa đủ số người và báo cáo chưa gửi. Task mở lại, đang thu.');
      try {
        const listen = await (deps.ensureListening ?? postEnsureListening)(task.id);
        if (listen.status >= 400) lines.push(loginHint(listen));
      } catch {
        lines.push('Chưa kết nối được worker. Kiểm tra lại trước khi thu ảnh.');
      }
    } else if (result.closed) {
      lines.push('Task đã đủ số người và được đóng.');
      try {
        await (deps.kickReport ?? defaultKickReport)(task.id);
      } catch {
        lines.push('Báo cáo chưa gửi được, sẽ thử lại sau.');
      }
      void (deps.maybeStop ?? postMaybeStop)().catch((err: unknown) => {
        console.warn('[TaskProof] /suatask maybe-stop:', err instanceof Error ? err.name : 'unknown');
      });
    }
    await deps.sendMessage(inbound.chatId, lines.join('\n'));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await deps.sendMessage(
      inbound.chatId,
      msg === 'Task not found' ? `Không tìm thấy mã ${code}.` : msg
    );
  }
}

async function handleEngine(
  inbound: WebhookInbound,
  parsed: Extract<ParseCommandResult, { ok: true; command: 'engine' }>,
  deps: TaskproofCommandDeps
): Promise<void> {
  const stored = getTaskproofSetting('taskproof_engine');
  const current = stored === 'sift' ? 'sift' : 'hybrid';
  if (!parsed.mode) {
    await deps.sendMessage(inbound.chatId, formatEngineReply(current, false));
    return;
  }
  const changed = current !== parsed.mode;
  setTaskproofSetting('taskproof_engine', parsed.mode);
  const notify = deps.postEngineMode ?? postEngineMode;
  let extra = '';
  try {
    const result = await notify(parsed.mode);
    if (result.status >= 400) {
      extra = '\nĐã lưu trên bot. Worker chưa nhận (sẽ áp dụng khi worker chạy).';
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[TaskProof] /engine worker:', msg);
    extra = '\nĐã lưu trên bot. Worker chưa nhận (sẽ áp dụng khi worker chạy).';
  }
  await deps.sendMessage(inbound.chatId, `${formatEngineReply(parsed.mode, changed)}${extra}`);
}

async function sendSafe(
  deps: TaskproofCommandDeps,
  chatId: string,
  text: string
): Promise<void> {
  try {
    await deps.sendMessage(chatId, text);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[TaskProof] Không gửi được phản hồi lệnh:', msg);
    throw err;
  }
}

/**
 * @returns true nếu đây là lệnh task-proof (kể cả khi parse lỗi) — webhook không đi tiếp /gui.
 */
export async function handleTaskproofCommand(
  inbound: WebhookInbound,
  deps: TaskproofCommandDeps = { sendMessage: defaultSendMessage }
): Promise<boolean> {
  const adminId = (deps.getAdminChatId ?? defaultAdminChatId)();
  const privateChat = isPrivateChat(inbound);
  const adminDm = isAdminDm(inbound, adminId);
  const parsed = parseTaskproofCommand(inbound);

  if (!parsed.found) {
    if (adminDm) {
      try {
        if (await maybeAnswerActions(inbound, deps)) return true;
        if (await maybeReviseSample(inbound, deps)) return true;
        if (await maybeHandlePickReply(inbound, deps)) return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[TaskProof] pick-reply lỗi:', msg);
      }
      return maybeHintPreviewCard(inbound, deps);
    }
    return false;
  }

  if (!inbound.chatId) return true;

  if (parsed.command === 'lienket') {
    if (privateChat) {
      await sendSafe(deps, inbound.chatId, LIENKET_IN_GROUP_HINT);
      return true;
    }
    if (inbound.chatType !== 'GROUP' || !adminId || inbound.senderId !== adminId) {
      await sendSafe(deps, inbound.chatId, 'Chỉ quản trị viên được liên kết nhóm.');
      return true;
    }
    if (!parsed.ok) {
      if (parsed.error) await sendSafe(deps, inbound.chatId, parsed.error);
      return true;
    }
    await handleLienket(inbound, parsed, deps);
    return true;
  }

  if (!adminDm) {
    if (privateChat) {
      await sendSafe(deps, inbound.chatId, PRIVATE_NOT_ADMIN_HINT);
      return true;
    }
    await sendSafe(deps, inbound.chatId, GROUP_COMMAND_HINT);
    return true;
  }

  if (!parsed.ok) {
    const reply = formatParseReply(inbound);
    if (reply) await sendSafe(deps, inbound.chatId, reply);
    return true;
  }

  switch (parsed.command) {
    case 'task':
      await handleTaskCreate(inbound, parsed, deps);
      return true;
    case 'tasks':
      await handleTasksList(inbound, deps);
      return true;
    case 'nhac':
      await handleNhac(inbound, parsed, deps);
      return true;
    case 'quet':
      await handleQuet(inbound, parsed, deps);
      return true;
    case 'huy':
      await handleHuy(inbound, parsed, deps);
      return true;
    case 'dong':
      await handleDong(inbound, parsed, deps);
      return true;
    case 'suatask':
      await handleSuatask(inbound, parsed, deps);
      return true;
    case 'engine':
      await handleEngine(inbound, parsed, deps);
      return true;
    default:
      return false;
  }
}
