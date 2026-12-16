/**
 * zcaAdapter.ts
 *
 * Bọc zca-js. Chỉ worker process được import file này.
 * Official bot không được import zca-js.
 */

import fs from 'fs';
import path from 'path';
import {
  Zalo,
  LoginQRCallbackEventType,
  ThreadType,
  GroupMessage,
  type Credentials,
  type API,
  type Message,
} from 'zca-js';
import { HISTORY_API_MAX_COUNT, parseZcaTs } from '../quet';
import {
  reportAlbumBatchSize,
  sendOneProofAlbum,
  UploadedProofPhoto,
} from '../reportSendPlan';
import { withTimeout } from '../asyncTimeout';
import { isImageHref } from './imageFetch';
import { ZcaCredentials } from './session';

const ZCA_LOGIN_TIMEOUT_MS = 30_000;
const ZCA_CALL_TIMEOUT_MS = 15_000;

export interface QrLoginOpts {
  qrPath: string;
  timeoutMs: number;
  onGenerated: (info: { abort: () => void }) => Promise<void>;
}

export interface ZcaInboundMessage {
  threadId: string;
  isGroup: boolean;
  text: string;
  displayName: string;
  hasImage: boolean;
  isLinkCard?: boolean;
  shareHref?: string;
  msgId?: string;
  uidFrom?: string;
  href?: string;
  thumb?: string;
  contentType?: string;
  msgType?: string;
  ts?: number;
}

export interface ZcaHistoryPage {
  more: number;
  messages: ZcaInboundMessage[];
}

export interface ZcaMention {
  pos: number;
  uid: string;
  len: number;
}

export interface ZcaGroupInfoSnapshot {
  groupId: string;
  name: string;
  memberIds: string[];
  currentMems: Array<{ id: string; dName: string; accountType?: number }>;
  totalMember: number;
  hasMoreMember: boolean;
  memVerList: string[];
  adminIds: string[];
  creatorId: string;
  lockViewMember: boolean;
}

export interface ZcaMemberProfile {
  id: string;
  displayName: string;
  /** Zalo profile type. 0 = người, 1 = OA/bot. */
  accountType?: number;
}

export interface ZcaImageAttachment {
  data: Buffer;
  filename: `${string}.${string}`;
  metadata: {
    totalSize: number;
    width: number;
    height: number;
  };
}

export interface ZcaLoginPort {
  login(credentials: ZcaCredentials): Promise<void>;
  loginQR(opts: QrLoginOpts): Promise<ZcaCredentials>;
  startMessageLoop?(handler: (msg: ZcaInboundMessage) => void): void;
  stopMessageLoop?(): void;
  logout?(): void;
  getOwnId?(): string;
  getGroupInfo?(groupId: string): Promise<ZcaGroupInfoSnapshot | null>;
  getGroupMembersInfo?(ids: string[]): Promise<ZcaMemberProfile[]>;
  sendGroupMessage?(
    threadId: string,
    content: { msg: string; mentions?: ZcaMention[] }
  ): Promise<void>;
  sendUserImages?(
    userId: string,
    attachments: ZcaImageAttachment[],
    msg?: string
  ): Promise<{ sent: number; batches: number }>;
  getGroupChatHistory?(groupId: string, count?: number): Promise<ZcaHistoryPage>;
}

const DEFAULT_MAX_IMAGES_PER_MESSAGE = 9;

export function chunkAttachments<T>(items: T[], maxPerBatch: number): T[][] {
  if (items.length === 0) return [];
  const size = Number.isFinite(maxPerBatch) && maxPerBatch >= 1
    ? Math.floor(maxPerBatch)
    : DEFAULT_MAX_IMAGES_PER_MESSAGE;
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

type RecentHistoryApi = API & {
  fetchRecentGroup?: (props: { groupId: string; count: number }) => Promise<unknown>;
};

type HistoryUtils = {
  makeURL: (baseURL: string, params?: Record<string, string | number>, apiVersion?: boolean) => string;
  encodeAES: (data: string) => string | null;
  request: (url: string, options?: { method?: string; body?: URLSearchParams }) => Promise<Response>;
  resolve: (res: Response, cb?: (result: { data: unknown }) => unknown) => Promise<unknown>;
};

const HARDCODED_CM_HOST = 'https://tt-group-cm.chat.zalo.me';
const HISTORY_GLOBAL_MSG_ID = 10000000000000000;

export function recentGroupHosts(map: {
  group_cloud_message?: string[];
  group?: string[];
}): string[] {
  const hosts: string[] = [];
  const push = (raw: string) => {
    const clean = (raw || '').replace(/\/$/, '');
    if (clean && !hosts.includes(clean)) hosts.push(clean);
  };
  if (map.group_cloud_message?.[0]) push(map.group_cloud_message[0]);
  const groupHost = (map.group?.[0] || '').replace(/\/$/, '');
  if (groupHost.includes('tt-group-wpa')) {
    push(groupHost.replace('tt-group-wpa', 'tt-group-cm'));
  }
  push(HARDCODED_CM_HOST);
  return hosts;
}

export function capHistoryCount(count: number): number {
  const n = Number(count);
  if (!Number.isFinite(n) || n < 1) return 50;
  return Math.min(HISTORY_API_MAX_COUNT, Math.max(1, Math.floor(n)));
}

/** Payload zlapi getRecentGroup — getrecentv2 không nhận count > 50. */
export function buildRecentGroupParams(
  groupId: string,
  count: number,
  imei: string
): Record<string, unknown> {
  return {
    groupId: String(groupId),
    globalMsgId: HISTORY_GLOBAL_MSG_ID,
    count: capHistoryCount(count),
    msgIds: [],
    imei,
    src: 1,
  };
}

export function formatHistoryApiError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
  const detail =
    code !== undefined && code !== null && String(code) !== ''
      ? `#${code} ${msg}`
      : msg;
  return `Zalo không trả lịch sử nhóm (${detail}). Thử /nhac để người đã gửi ảnh gửi lại.`;
}

export function unwrapHistoryPayload(raw: unknown): { groupMsgs: unknown[]; more: number } {
  let data: unknown = raw;
  for (let i = 0; i < 4; i++) {
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        break;
      }
      continue;
    }
    if (!data || typeof data !== 'object') break;
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.groupMsgs)) {
      return { groupMsgs: rec.groupMsgs, more: Number(rec.more || 0) };
    }
    if (Array.isArray(rec.msgs)) {
      return { groupMsgs: rec.msgs, more: Number(rec.more || 0) };
    }
    if (rec.data !== undefined) {
      data = rec.data;
      continue;
    }
    break;
  }
  return { groupMsgs: [], more: 0 };
}

function mapHistoryMessages(groupId: string, ownUid: string, raw: unknown): ZcaHistoryPage {
  const { groupMsgs, more } = unwrapHistoryPayload(raw);
  const cleanOwnUid = String(ownUid || '').trim();
  const messages = groupMsgs.flatMap((item) => {
    const list = normalizeZcaInboundList(
      new GroupMessage(cleanOwnUid, item as ConstructorParameters<typeof GroupMessage>[1])
    );
    for (const inbound of list) {
      if (!inbound.threadId) inbound.threadId = groupId;
      if (inbound.uidFrom === '0' && cleanOwnUid) {
        inbound.uidFrom = cleanOwnUid;
      }
    }
    return list;
  });
  return { more, messages };
}

async function requestRecentGroup(
  utils: HistoryUtils,
  ctx: { imei: string },
  host: string,
  groupId: string,
  count: number,
  method: 'GET' | 'POST'
): Promise<unknown> {
  const encryptedParams = utils.encodeAES(
    JSON.stringify(buildRecentGroupParams(groupId, count, ctx.imei))
  );
  if (!encryptedParams) throw new Error('Failed to encrypt params');
  const query: Record<string, string | number> = { nretry: 0 };
  if (method === 'GET') query.params = encryptedParams;
  const url = utils.makeURL(`${host}/api/cm/getrecentv2`, query);
  const response = await withTimeout(
    utils.request(
      url,
      method === 'POST'
        ? { method: 'POST', body: new URLSearchParams({ params: encryptedParams }) }
        : { method: 'GET' }
    ),
    ZCA_CALL_TIMEOUT_MS,
    'getrecentv2 timeout'
  );
  return utils.resolve(response);
}

function wireRecentHistoryApi(api: RecentHistoryApi): void {
  if (api.fetchRecentGroup) return;
  api.custom('fetchRecentGroup', async ({ ctx, utils, props }) => {
    const groupId = String(props.groupId || '');
    const count = capHistoryCount(Number(props.count) || 50);
    const hosts = recentGroupHosts(
      api.zpwServiceMap as { group_cloud_message?: string[]; group?: string[] }
    );
    const attempts: Array<{ host: string; method: 'GET' | 'POST' }> = [
      ...hosts.map((host) => ({ host, method: 'GET' as const })),
      { host: hosts[hosts.length - 1] || HARDCODED_CM_HOST, method: 'POST' },
    ];
    let lastErr: unknown;
    const seen = new Set<string>();
    for (const attempt of attempts) {
      const key = `${attempt.method} ${attempt.host}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        return await requestRecentGroup(
          utils as HistoryUtils,
          ctx,
          attempt.host,
          groupId,
          count,
          attempt.method
        );
      } catch (err: unknown) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : '';
        console.error(
          '[TaskProofWorker] getrecentv2 lỗi:',
          attempt.method,
          attempt.host,
          'count=',
          count,
          code || '',
          msg
        );
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'getrecentv2 failed'));
  });
}

function fetchOldGroupMessagesViaWs(
  api: API,
  groupId: string,
  timeoutMs = 8000
): Promise<ZcaHistoryPage> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      api.listener.off('old_messages', onOld);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error('websocket timeout')));
    }, timeoutMs);
    const onOld = (messages: Message[], type: ThreadType) => {
      if (type !== ThreadType.Group) return;
      const mapped = messages
        .filter((m) => String(m.threadId || '') === String(groupId))
        .flatMap((m) => normalizeZcaInboundList(m));
      if (mapped.length === 0 && messages.length > 0) return;
      finish(() => resolve({ more: 0, messages: mapped }));
    };
    api.listener.on('old_messages', onOld);
    api.listener.requestOldMessages(ThreadType.Group);
  });
}

function credsFromContext(api: { getContext: () => unknown }): ZcaCredentials | null {
  const ctx = api.getContext() as {
    cookie?: { toJSON?: () => { cookies?: unknown } | undefined };
    imei?: string;
    userAgent?: string;
  };
  if (!ctx?.imei || !ctx.userAgent) return null;
  const serialized = ctx.cookie?.toJSON?.();
  return {
    cookie: serialized?.cookies ?? ctx.cookie,
    imei: ctx.imei,
    userAgent: ctx.userAgent,
  };
}

function asIdList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch {
      // comma / space separated
    }
    return trimmed.split(/[,\s]+/).filter(Boolean);
  }
  return [];
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function mediaFromRecord(rec: Record<string, unknown>): {
  href: string;
  thumb: string;
  contentType: string;
} {
  let href = firstNonEmptyString(
    rec.href,
    rec.url,
    rec.normalUrl,
    rec.hdUrl,
    rec.rawUrl,
    rec.imageUrl,
    rec.oriUrl,
    rec.originUrl
  );
  let thumb = firstNonEmptyString(
    rec.thumb,
    rec.thumbUrl,
    rec.previewUrl,
    rec.oriUrl,
    rec.originUrl
  );
  const contentType = typeof rec.type === 'string' ? rec.type : '';
  const paramsRaw = rec.params;
  let params: Record<string, unknown> | null = null;
  if (paramsRaw && typeof paramsRaw === 'object' && !Array.isArray(paramsRaw)) {
    params = paramsRaw as Record<string, unknown>;
  } else if (typeof paramsRaw === 'string' && paramsRaw.trim().startsWith('{')) {
    try {
      params = JSON.parse(paramsRaw) as Record<string, unknown>;
    } catch {
      // params không phải JSON ảnh
    }
  }
  if (params) {
    href =
      href ||
      firstNonEmptyString(
        params.href,
        params.url,
        params.normalUrl,
        params.hdUrl,
        params.rawUrl,
        params.imageUrl,
        params.originUrl,
        params.oriUrl
      );
    thumb =
      thumb ||
      firstNonEmptyString(
        params.thumb,
        params.thumbUrl,
        params.previewUrl,
        params.originUrl,
        params.oriUrl
      );
  }
  return { href, thumb, contentType };
}

function extractMediaList(content: unknown): Array<{ href: string; thumb: string; contentType: string }> {
  let data: unknown = content;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        // text không phải JSON
      }
    }
  }
  if (Array.isArray(data)) {
    const items: Array<{ href: string; thumb: string; contentType: string }> = [];
    for (const item of data) {
      if (item && typeof item === 'object') {
        const media = mediaFromRecord(item as Record<string, unknown>);
        if (media.href || media.thumb) items.push(media);
      }
    }
    return items;
  }
  if (data && typeof data === 'object') {
    const media = mediaFromRecord(data as Record<string, unknown>);
    return media.href || media.thumb ? [media] : [];
  }
  return [];
}

function validMsgId(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const trimmed = String(value).trim();
  if (!trimmed || trimmed === '0') return '';
  return trimmed;
}

export type ZcaRawInboundMessage = {
  type: number;
  threadId: string;
  data: {
    content?: unknown;
    dName?: string;
    msgId?: string;
    realMsgId?: string;
    cliMsgId?: string | number;
    uidFrom?: string;
    msgType?: string;
    ts?: string | number;
  };
};

function buildInboundMessage(
  message: ZcaRawInboundMessage,
  media: { href: string; thumb: string; contentType: string },
  msgId: string
): ZcaInboundMessage {
  const content = message.data.content;
  const isJsonContent = typeof content === 'string' && /^\s*[[{]/.test(content);
  const text = typeof content === 'string' && !isJsonContent ? content : '';
  const href = media.href;
  const thumb = media.thumb;
  const contentType = media.contentType;
  const msgType = message.data.msgType || '';
  const isGif = /gif/i.test(contentType) || /gif/i.test(msgType) || /\.gif(\?|#|$)/i.test(href);
  const isLinkType =
    /^(chat\.link|chat\.recommended)$/i.test(msgType) ||
    /^(recommend|link|share)$/i.test(contentType);
  const isPhotoType = !isLinkType && (/(?:photo|image)/i.test(msgType) || /(?:photo|image)/i.test(contentType));
  const hrefLooksLikeImage = isImageHref(href) || isImageHref(thumb);
  const isLinkCard =
    !isGif &&
    Boolean(href || thumb) &&
    (isLinkType ||
      (!isPhotoType && !hrefLooksLikeImage && !/^https?:\/\/(?:photo-|fsh-)/i.test(href || thumb)));
  const hasImage = Boolean((href || thumb) && !isGif && !isLinkCard);
  const rawUid =
    message.data.uidFrom ??
    (message.data as Record<string, unknown>).userId ??
    (message.data as Record<string, unknown>).fromUid ??
    (message.data as Record<string, unknown>).src ??
    '';
  const uidFrom = String(rawUid || '').trim();
  return {
    threadId: message.threadId,
    isGroup: message.type === ThreadType.Group,
    text,
    displayName: message.data.dName || '',
    hasImage,
    isLinkCard,
    shareHref: isLinkCard ? href : undefined,
    msgId,
    uidFrom,
    href: href || undefined,
    thumb: thumb || undefined,
    contentType: contentType || undefined,
    msgType: msgType || undefined,
    ts: parseZcaTs(message.data.ts) || undefined,
  };
}

export function normalizeZcaInboundList(message: ZcaRawInboundMessage): ZcaInboundMessage[] {
  const mediaList = extractMediaList(message.data.content);
  if (mediaList.length === 0) {
    const fallback = mediaFromRecord(message.data as Record<string, unknown>);
    if (fallback.href || fallback.thumb) {
      mediaList.push(fallback);
    }
  }
  const dataRec = message.data as Record<string, unknown>;
  const baseMsgId =
    validMsgId(message.data.msgId) ||
    validMsgId(message.data.realMsgId) ||
    validMsgId(dataRec.cliMsgId);
  if (mediaList.length === 0) {
    return [buildInboundMessage(message, { href: '', thumb: '', contentType: '' }, baseMsgId)];
  }
  return mediaList.map((media, index) =>
    buildInboundMessage(
      message,
      media,
      index === 0 ? baseMsgId : baseMsgId ? `${baseMsgId}#${index}` : ''
    )
  );
}

export function normalizeZcaInbound(message: ZcaRawInboundMessage): ZcaInboundMessage {
  return normalizeZcaInboundList(message)[0];
}

const PROOF_PHOTO_TIMEOUT_MS = 45_000;

type ZcaCallUtils = {
  makeURL: (baseURL: string, params?: Record<string, string | number>, apiVersion?: boolean) => string;
  encodeAES: (data: string) => string | null;
  request: (url: string, options?: { method?: string; body?: URLSearchParams }) => Promise<Response>;
  resolve: (res: Response) => Promise<unknown>;
};

interface ProofPhotoPost {
  userId: string;
  fileServiceUrl: string;
  uploaded: UploadedProofPhoto;
  index: number;
  total: number;
  groupLayoutId: string;
  desc: string;
  clientId: string;
}

interface ProofUploadRow {
  fileType?: string;
  photoId?: string | number;
  width?: number;
  height?: number;
  totalSize?: number;
  normalUrl?: string;
  hdUrl?: string;
  thumbUrl?: string;
}

interface ProofAlbumApi {
  custom: (
    name: string,
    callback: (args: { utils: ZcaCallUtils; props: ProofPhotoPost }) => Promise<unknown>
  ) => void;
  taskproofPostProofPhoto?: (props: ProofPhotoPost) => Promise<unknown>;
  uploadAttachment: (
    sources: ZcaImageAttachment[],
    threadId: string,
    type: ThreadType
  ) => Promise<Array<ProofUploadRow | undefined>>;
  zpwServiceMap?: { file?: string[] };
}

function proofAlbumApi(api: API): ProofAlbumApi {
  return api as unknown as ProofAlbumApi;
}

const proofPosters = new WeakMap<API, (props: ProofPhotoPost) => Promise<unknown>>();

async function uploadProofPhoto(
  api: API,
  userId: string,
  attachment: ZcaImageAttachment
): Promise<UploadedProofPhoto> {
  const rows = await withTimeout(
    proofAlbumApi(api).uploadAttachment([attachment], userId, ThreadType.User),
    PROOF_PHOTO_TIMEOUT_MS,
    'zca upload proof photo timeout'
  );
  const row = rows?.[0];
  const photoId = row?.photoId == null ? '' : String(row.photoId);
  if (!row || row.fileType !== 'image' || !photoId || photoId === '-1' || !row.normalUrl) {
    throw new Error('proof photo upload was not accepted');
  }
  return {
    photoId,
    width: Number(row.width || attachment.metadata.width || 0),
    height: Number(row.height || attachment.metadata.height || 0),
    totalSize: Number(row.totalSize || attachment.metadata.totalSize || 0),
    normalUrl: row.normalUrl,
    hdUrl: row.hdUrl || row.normalUrl,
    thumbUrl: row.thumbUrl || row.normalUrl,
  };
}

function installedProofPoster(
  api: ProofAlbumApi
): ((props: ProofPhotoPost) => Promise<unknown>) | undefined {
  const fn = api.taskproofPostProofPhoto;
  return typeof fn === 'function' ? fn : undefined;
}

function proofPhotoPoster(api: API): (props: ProofPhotoPost) => Promise<unknown> {
  const cached = proofPosters.get(api);
  if (cached) return cached;
  const tagged = proofAlbumApi(api);
  if (!installedProofPoster(tagged)) {
    try {
      tagged.custom('taskproofPostProofPhoto', ({ utils, props }) => postProofPhotoRequest(utils, props));
    } catch (err) {
      if (!installedProofPoster(tagged)) throw err;
    }
  }
  const installed = installedProofPoster(tagged);
  if (!installed) throw new Error('proof album sender was not installed');
  const poster = installed.bind(tagged);
  proofPosters.set(api, poster);
  return poster;
}

async function postProofPhoto(
  api: API,
  userId: string,
  photo: {
    uploaded: UploadedProofPhoto;
    index: number;
    total: number;
    groupLayoutId: string;
    desc: string;
    clientId: string;
  }
): Promise<unknown> {
  const fileServiceUrl = proofAlbumApi(api).zpwServiceMap?.file?.[0] || '';
  if (!fileServiceUrl) throw new Error('zca file service is missing');
  return withTimeout(
    proofPhotoPoster(api)({ userId, fileServiceUrl, ...photo }),
    PROOF_PHOTO_TIMEOUT_MS,
    'zca send proof photo timeout'
  );
}

async function postProofPhotoRequest(utils: ZcaCallUtils, props: ProofPhotoPost): Promise<unknown> {
  const params: Record<string, string | number> = {
    photoId: props.uploaded.photoId,
    clientId: props.clientId,
    desc: props.desc,
    width: props.uploaded.width,
    height: props.uploaded.height,
    toid: String(props.userId),
    rawUrl: props.uploaded.normalUrl,
    hdUrl: props.uploaded.hdUrl,
    thumbUrl: props.uploaded.thumbUrl,
    normalUrl: props.uploaded.normalUrl,
    hdSize: String(props.uploaded.totalSize),
    zsource: -1,
    ttl: 0,
    jcp: '{"convertible":"jxl"}',
  };
  if (props.total > 1) {
    params.groupLayoutId = props.groupLayoutId;
    params.isGroupLayout = 1;
    params.idInGroup = props.index;
    params.totalItemInGroup = props.total;
    params.extMsgProp = JSON.stringify({ groupMediaMsg: { groupLayoutId: props.groupLayoutId } });
  }
  const encrypted = utils.encodeAES(JSON.stringify(params));
  if (!encrypted) throw new Error('failed to encrypt proof photo');
  const body = new URLSearchParams();
  body.append('params', encrypted);
  const url = utils.makeURL(`${props.fileServiceUrl}/api/message/photo_original/send?`, { nretry: '0' });
  const response = await utils.request(url, { method: 'POST', body });
  const data = await utils.resolve(response);
  if (data == null || data === '') throw new Error('proof photo was not accepted');
  return data;
}

export function createZcaLoginPort(): ZcaLoginPort {
  let activeApi: API | null = null;
  let loopHandler: ((msg: ZcaInboundMessage) => void) | null = null;
  let wired = false;

  const wireListener = (api: API) => {
    if (!loopHandler || wired) return;
    wired = true;
    api.listener.on('message', (message) => {
      try {
        for (const inbound of normalizeZcaInboundList(message)) {
          loopHandler?.(inbound);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[TaskProofWorker] Lỗi xử lý tin zca-js:', msg);
      }
    });
    api.listener.start({ retryOnClose: true });
  };

  return {
    async login(credentials: ZcaCredentials): Promise<void> {
      const zalo = new Zalo();
      activeApi = await withTimeout(
        zalo.login(credentials as Credentials),
        ZCA_LOGIN_TIMEOUT_MS,
        'zca login timeout'
      );
      wireRecentHistoryApi(activeApi);
      wireListener(activeApi);
    },

    async loginQR(opts: QrLoginOpts): Promise<ZcaCredentials> {
      const zalo = new Zalo();
      fs.mkdirSync(path.dirname(opts.qrPath), { recursive: true });

      const qrCtl: { abort: (() => void) | null } = { abort: null };
      let gotCreds: ZcaCredentials | null = null;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;

      const dropApi = (api: API | null) => {
        if (!api) return;
        try {
          api.listener.stop();
        } catch {
          // best-effort
        }
        if (activeApi === api) activeApi = null;
      };

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          qrCtl.abort?.();
          dropApi(activeApi);
          reject(Object.assign(new Error('qr_timeout'), { code: 'qr_timeout' }));
        }, opts.timeoutMs);
      });

      // zca-js không await callback — lỗi trong async callback phải reject
      // promise của mình, không để unhandledRejection giết worker.
      let rejectCallback: ((err: Error) => void) | null = null;
      const callbackFailed = new Promise<never>((_, reject) => {
        rejectCallback = reject;
      });

      const loginPromise = zalo
        .loginQR({ qrPath: opts.qrPath }, (event) => {
          void (async () => {
            if (event.type === LoginQRCallbackEventType.QRCodeGenerated) {
              await event.actions.saveToFile(opts.qrPath);
              qrCtl.abort = () => {
                try {
                  event.actions.abort();
                } catch {
                  // abort best-effort
                }
              };
              await opts.onGenerated({ abort: qrCtl.abort });
            } else if (event.type === LoginQRCallbackEventType.GotLoginInfo) {
              gotCreds = {
                cookie: event.data.cookie,
                imei: event.data.imei,
                userAgent: event.data.userAgent,
              };
            } else if (
              event.type === LoginQRCallbackEventType.QRCodeExpired ||
              event.type === LoginQRCallbackEventType.QRCodeDeclined
            ) {
              try {
                event.actions.abort();
              } catch {
                // spec: không auto-retry
              }
            }
          })().catch((err: unknown) => {
            qrCtl.abort?.();
            const wrapped = err instanceof Error ? err : new Error(String(err));
            rejectCallback?.(wrapped);
          });
        })
        .then((api) => {
          if (timedOut) {
            dropApi(api);
            return { api: null as API | null, creds: null as ZcaCredentials | null };
          }
          const fromCtx = credsFromContext(api);
          return { api, creds: gotCreds || fromCtx };
        });

      try {
        const result = (await Promise.race([loginPromise, timeoutPromise, callbackFailed])) as {
          api: API | null;
          creds: ZcaCredentials | null;
        };
        if (!result?.api || !result.creds) throw new Error('QR login finished without credentials');
        activeApi = result.api;
        wireRecentHistoryApi(result.api);
        wireListener(result.api);
        return result.creds;
      } catch (err) {
        try {
          qrCtl.abort?.();
        } catch {
          // best-effort
        }
        dropApi(activeApi);
        throw err;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    },

    startMessageLoop(handler: (msg: ZcaInboundMessage) => void): void {
      loopHandler = handler;
      if (activeApi) wireListener(activeApi);
    },

    stopMessageLoop(): void {
      loopHandler = null;
      try {
        activeApi?.listener.stop();
      } catch {
        // best-effort
      }
      wired = false;
    },

    logout(): void {
      loopHandler = null;
      try {
        activeApi?.listener.stop();
      } catch {
        // best-effort
      }
      activeApi = null;
      wired = false;
    },

    getOwnId(): string {
      try {
        return activeApi?.getOwnId() || '';
      } catch {
        return '';
      }
    },

    async getGroupInfo(groupId: string): Promise<ZcaGroupInfoSnapshot | null> {
      if (!activeApi) return null;
      const res = await withTimeout(
        activeApi.getGroupInfo(groupId),
        ZCA_CALL_TIMEOUT_MS,
        'zca getGroupInfo timeout'
      );
      const map = res?.gridInfoMap || {};
      const info = map[groupId] || Object.values(map)[0];
      if (!info) return null;
      const extra = info as typeof info & {
        memVerList?: unknown;
        setting?: { lockViewMember?: number };
      };
      return {
        groupId: info.groupId || groupId,
        name: info.name || '',
        memberIds: asIdList(info.memberIds),
        currentMems: (info.currentMems || []).map((m) => ({
          id: String(m.id),
          dName: m.dName || '',
          accountType: typeof m.type === 'number' ? m.type : undefined,
        })),
        totalMember: Number(info.totalMember || 0),
        hasMoreMember: Boolean(info.hasMoreMember),
        memVerList: asIdList(extra.memVerList),
        adminIds: asIdList(info.adminIds),
        creatorId: info.creatorId ? String(info.creatorId) : '',
        lockViewMember: Number(extra.setting?.lockViewMember || 0) === 1,
      };
    },

    async getGroupMembersInfo(ids: string[]): Promise<ZcaMemberProfile[]> {
      if (!activeApi || ids.length === 0) return [];
      const res = await withTimeout(
        activeApi.getGroupMembersInfo(ids),
        ZCA_CALL_TIMEOUT_MS,
        'zca getGroupMembersInfo timeout'
      );
      const profiles = res?.profiles || {};
      return Object.values(profiles).map((p) => ({
        id: String(p.id),
        displayName: p.displayName || p.zaloName || String(p.id),
        accountType: typeof p.type === 'number' ? p.type : undefined,
      }));
    },

    async sendGroupMessage(
      threadId: string,
      content: { msg: string; mentions?: ZcaMention[] }
    ): Promise<void> {
      if (!activeApi) throw new Error('zca-js is not logged in');
      await withTimeout(
        activeApi.sendMessage(
          { msg: content.msg, mentions: content.mentions },
          threadId,
          ThreadType.Group
        ),
        ZCA_CALL_TIMEOUT_MS,
        'zca sendGroupMessage timeout'
      );
    },

    async sendUserImages(
      userId: string,
      attachments: ZcaImageAttachment[],
      msg = ''
    ): Promise<{ sent: number; batches: number }> {
      const api = activeApi;
      if (!api) throw new Error('zca-js is not logged in');
      if (attachments.length === 0) return { sent: 0, batches: 0 };
      const ctx = api.getContext() as {
        settings?: { features?: { sharefile?: { max_file?: number } } };
      };
      const chunks = chunkAttachments(attachments, reportAlbumBatchSize(ctx?.settings?.features?.sharefile?.max_file));
      for (let i = 0; i < chunks.length; i += 1) {
        await sendOneProofAlbum({
          attachments: chunks[i],
          msg: i === 0 ? msg : '',
          upload: (attachment) => uploadProofPhoto(api, userId, attachment),
          postPhoto: (photo) => postProofPhoto(api, userId, photo),
        });
      }
      return { sent: attachments.length, batches: chunks.length };
    },

    async getGroupChatHistory(groupId: string, count = 50): Promise<ZcaHistoryPage> {
      if (!activeApi) return { more: 0, messages: [] };
      // zca-js getGroupChatHistory (/api/group/history) 404 trên Zalo hiện tại.
      wireRecentHistoryApi(activeApi);
      const fetchRecent = (activeApi as RecentHistoryApi).fetchRecentGroup;
      if (!fetchRecent) {
        throw new Error('fetchRecentGroup is not available');
      }
      try {
        const raw = await fetchRecent({ groupId, count: capHistoryCount(count) });
        return mapHistoryMessages(groupId, activeApi.getOwnId() || '', raw);
      } catch (err: unknown) {
        console.error('[TaskProofWorker] getrecentv2 hết cách HTTP, thử websocket:', formatHistoryApiError(err));
        try {
          return await fetchOldGroupMessagesViaWs(activeApi, groupId);
        } catch (wsErr: unknown) {
          const wsMsg = wsErr instanceof Error ? wsErr.message : String(wsErr);
          console.error('[TaskProofWorker] websocket history lỗi:', wsMsg);
          throw new Error(formatHistoryApiError(err), { cause: wsErr });
        }
      }
    },
  };
}
