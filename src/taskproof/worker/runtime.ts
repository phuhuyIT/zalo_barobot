/**
 * runtime.ts
 *
 * Trạng thái login worker (Step 5): session trước, QR bất đồng bộ.
 * ensure-listening trả về ngay khi cần QR — webhook không chờ quét.
 * Step 6: /lienket — pending + tin nhóm tiếp theo (zca threadId).
 * Step 7: cache thành viên + /nhac (mention / @all).
 * Step 8: listen/stop — chỉ online khi có task liên kết mở, cửa pending, hoặc QR.
 * Task chưa liên kết không giữ worker. Timer DEADLINE_CHECK_INTERVAL_MS nhắc tự động.
 * Step 9: ảnh nhóm đã map + task mở → đối chiếu với ảnh mẫu, ghi file, đóng khi đủ quota.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { parseActionsJson } from '../actionParser';
import { getProofDir, getPublicBaseUrl, getQrTmpDir, getSessionFilePath, QR_URL_TTL_MS } from '../env';
import { signedQueryString } from '../http/internalAuth';
import {
  countLinkedOpenSiftTasks,
  countLinkedOpenTasks,
  listDueAutoReminders,
  markOverdueTasks,
  shouldKeepWorkerOnline,
} from '../records/lifecycle';
import {
  getTaskproofExcludeUids,
  getTaskproofSetting,
  setTaskproofSetting,
} from '../records/settings';
import { peekWorkerDatabase } from '../records/store';
import { looksLikeTaskproofCommand } from '../commands/parser';
import { historyFetchCount, QUET_DEFAULT_COUNT, ScanHistorySummary } from '../quet';
import { decideLiveJobAlert, MAX_LIVE_RETRIES, MAX_LIVE_RETRY_DELAY_MS } from '../geminiAlertText';
import { deliverQr, postLoginResult, postLinkResult, postReportNow, postScanResult } from './callbacks';
import { dispatchJobFailureAlert } from './jobAlert';
import { conflictForPair, isMappedZcaGroup, shouldScoreZcaGroup, upsertGroupMap } from './groupMap';
import {
  botUidsFromDisplayNames,
  listCachedMembers,
  listLinkedOpenZcaGroups,
  observeMember,
  refreshMemberCache,
  stripMemberId,
} from './memberCache';
import {
  collectExcludeUids,
  computeMissing,
  MissingMember,
  planReminder,
  ReminderKind,
} from './reminders';
import {
  alreadyProcessedMessage,
  ingestProofImage,
  ProofIngestDeps,
  ProofIngestResult,
} from './proofIngest';
import { clearAllHybridTimers, ingestAdminProof, releaseIdleHybridState } from './hybridIngest';
import { downloadImageBytes } from './imageFetch';
import { ScoreImagePair, setSiftArmed, stopImageMatcher, warmImageMatcher } from './imageMatch';
import { prepareReportAttachments, ReportAlbumSubmissionInput } from './reportAlbum';
import { scanGroupHistoryForTask } from './scanHistory';
import { loadSession, saveSession, ZcaCredentials } from './session';
import { createZcaLoginPort, ZcaInboundMessage, ZcaLoginPort } from './zcaAdapter';

async function defaultKickReport(taskId: string): Promise<unknown> {
  try {
    const { status, json } = await postReportNow(taskId);
    if (status >= 400) {
      console.warn(
        `[TaskProofWorker] report-now ${taskId} HTTP ${status}`,
        typeof json.error === 'string' ? json.error : ''
      );
    }
    return json;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TaskProofWorker] report-now ${taskId} lỗi:`, msg);
    return undefined;
  }
}

export type ListenState =
  | 'listening'
  | 'reusing_session'
  | 'qr_required'
  | 'pending_link'
  | 'login_failed'
  | 'qr_timeout';

export interface ListenResult {
  httpStatus: number;
  state: ListenState;
  error?: string;
}

export interface RemindResult {
  httpStatus: number;
  reminded: boolean;
  kind?: ReminderKind;
  missing_count?: number;
  state?: ListenState;
  error?: string;
  task_id?: string;
}

export interface PendingLink {
  officialChatId: string;
  expiresAt: number;
}

export interface WorkerRuntimeDeps {
  loginPort?: ZcaLoginPort;
  db?: Database.Database | null;
  now?: () => number;
  getAdminChatId?: () => string;
  getPublicBaseUrl?: () => string;
  getQrTmpDir?: () => string;
  getSessionFilePath?: () => string;
  getQrTimeoutMs?: () => number;
  getLinkPendingMs?: () => number;
  deliverQr?: (imageUrl: string, expiresAt: number) => Promise<{ status: number; json: Record<string, unknown> }>;
  postLoginResult?: (ok: boolean, error?: string) => Promise<unknown>;
  postLinkResult?: (body: {
    official_chat_id: string;
    ok: boolean;
    zca_group_id?: string;
    display_name?: string;
    error?: string;
  }) => Promise<unknown>;
  scheduleTimeout?: (fn: () => void, ms: number) => () => void;
  scheduleInterval?: (fn: () => void, ms: number) => () => void;
  scoreImages?: ScoreImagePair;
  analyzeProof?: ProofIngestDeps['analyzeProof'];
  downloadImage?: (url: string) => Promise<Buffer | null>;
  getProofDir?: () => string;
  kickReport?: (taskId: string) => Promise<unknown>;
  postScanResult?: (body: {
    reply_chat_id: string;
    short_code: string;
    count: number;
    scanned: number;
    recorded: number;
    skipped: number;
    discarded: number;
    closed: boolean;
    truncated: boolean;
    error?: string;
  }) => Promise<unknown>;
}

export interface ScanHistoryResult extends ScanHistorySummary {
  httpStatus: number;
  state?: ListenState;
  task_id?: string;
}

export class WorkerRuntime {
  private loggedIn = false;
  private qrInFlight = false;
  private pendingLink: PendingLink | null = null;
  private readonly deps: Required<
    Pick<
      WorkerRuntimeDeps,
      | 'now'
      | 'getAdminChatId'
      | 'getPublicBaseUrl'
      | 'getQrTmpDir'
      | 'getSessionFilePath'
      | 'getQrTimeoutMs'
      | 'getLinkPendingMs'
      | 'deliverQr'
      | 'postLoginResult'
      | 'postLinkResult'
      | 'scheduleTimeout'
      | 'scheduleInterval'
    >
  > & {
    loginPort: ZcaLoginPort;
    db: Database.Database | null | undefined;
    scoreImages?: ScoreImagePair;
    analyzeProof?: ProofIngestDeps['analyzeProof'];
    downloadImage?: (url: string) => Promise<Buffer | null>;
    getProofDir: () => string;
    kickReport: (taskId: string) => Promise<unknown>;
    postScanResult: (body: {
      reply_chat_id: string;
      short_code: string;
      count: number;
      scanned: number;
      recorded: number;
      skipped: number;
      discarded: number;
      closed: boolean;
      truncated: boolean;
      error?: string;
    }) => Promise<unknown>;
  };

  private cancelPendingTimer: (() => void) | null = null;
  private cancelDeadlineTimer: (() => void) | null = null;
  private messageLoopStarted = false;
  private readonly scanInFlight = new Set<string>();
  private readonly refreshInFlight = new Set<string>();
  private readonly knownBotUids = new Map<string, string[]>();
  private listenLock: Promise<void> = Promise.resolve();
  private deadlineTickInFlight = false;
  private shuttingDown = false;
  private reportSendInFlight = 0;
  private ingestActive = 0;
  private readonly activeIngestUsers = new Set<string>();
  private readonly ingestPending: Array<{ userKey: string | null; run: () => Promise<void> }> = [];
  private readonly liveRetryTimers = new Map<string, { userKey: string | null; cancel: () => void }>();

  constructor(deps: WorkerRuntimeDeps = {}) {
    this.deps = {
      loginPort: deps.loginPort ?? createZcaLoginPort(),
      db: deps.db,
      now: deps.now ?? Date.now,
      getAdminChatId: deps.getAdminChatId ?? (() => getTaskproofSetting('admin_official_chat_id')),
      getPublicBaseUrl: deps.getPublicBaseUrl ?? getPublicBaseUrl,
      getQrTmpDir: deps.getQrTmpDir ?? getQrTmpDir,
      getSessionFilePath: deps.getSessionFilePath ?? getSessionFilePath,
      getQrTimeoutMs: deps.getQrTimeoutMs ?? (() => getTaskproofSetting('qr_login_timeout_ms')),
      getLinkPendingMs: deps.getLinkPendingMs ?? (() => getTaskproofSetting('link_pending_ms')),
      deliverQr: deps.deliverQr ?? deliverQr,
      postLoginResult: deps.postLoginResult ?? postLoginResult,
      postLinkResult: deps.postLinkResult ?? postLinkResult,
      scheduleTimeout:
        deps.scheduleTimeout ??
        ((fn, ms) => {
          const t = setTimeout(fn, ms);
          return () => clearTimeout(t);
        }),
      scheduleInterval:
        deps.scheduleInterval ??
        ((fn, ms) => {
          const t = setInterval(fn, ms);
          if (typeof t.unref === 'function') t.unref();
          return () => clearInterval(t);
        }),
      scoreImages: deps.scoreImages,
      analyzeProof: deps.analyzeProof,
      downloadImage: deps.downloadImage,
      getProofDir: deps.getProofDir ?? getProofDir,
      kickReport: deps.kickReport ?? defaultKickReport,
      postScanResult: deps.postScanResult ?? postScanResult,
    };
  }

  isLoggedIn(): boolean {
    return this.loggedIn;
  }

  isQrInFlight(): boolean {
    return this.qrInFlight;
  }

  hasPendingLink(): boolean {
    if (!this.pendingLink) return false;
    return this.deps.now() <= this.pendingLink.expiresAt;
  }

  countOpenLinkedTasks(): number {
    const db = this.db();
    if (!db) return 0;
    return countLinkedOpenTasks(db);
  }

  shouldStayOnline(): boolean {
    return shouldKeepWorkerOnline({
      linkedOpenCount: this.countOpenLinkedTasks(),
      pendingLink: this.hasPendingLink(),
      qrInFlight: this.qrInFlight,
      reportInFlight: this.reportSendInFlight > 0,
    });
  }

  status(): {
    logged_in: boolean;
    listening: boolean;
    open_task_count: number;
    pending_link: boolean;
  } {
    return {
      logged_in: this.loggedIn,
      listening: this.loggedIn && this.messageLoopStarted,
      open_task_count: this.countOpenLinkedTasks(),
      pending_link: this.hasPendingLink(),
    };
  }

  /**
   * Process 1 đã ghi taskproof_engine mặc định cho task mới.
   * Chỉ giữ SIFT Python daemon khi mặc định là sift hoặc còn task SIFT mở.
   */
  private needsSiftEngine(db: Database.Database): boolean {
    return (
      getTaskproofSetting('taskproof_engine', db) === 'sift' ||
      countLinkedOpenSiftTasks(db) > 0
    );
  }

  private async syncSiftDaemon(db: Database.Database, warmIfNeeded: boolean): Promise<void> {
    if (this.needsSiftEngine(db)) {
      setSiftArmed(true);
      if (warmIfNeeded) await warmImageMatcher();
    } else {
      setSiftArmed(false);
      await stopImageMatcher();
    }
  }

  async applyEngineMode(): Promise<{ mode: 'hybrid' | 'sift' }> {
    const db = this.db();
    if (!db) throw new Error('taskproof database is not ready');
    const mode = getTaskproofSetting('taskproof_engine', db) === 'sift' ? 'sift' : 'hybrid';
    await this.syncSiftDaemon(db, mode === 'sift');
    return { mode };
  }

  /**
   * Login nếu cần. Không await QR — trả qr_required ngay.
   * Serialize: hai /task cùng lúc không mở hai phiên QR.
   */
  async ensureListening(_taskId?: string): Promise<ListenResult> {
    const run = this.listenLock.then(() => this.ensureListeningBody(_taskId));
    this.listenLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private syncSiftArmedIfDbReady(): void {
    const db = this.db();
    if (!db) return;
    if (this.needsSiftEngine(db)) {
      setSiftArmed(true);
    } else {
      setSiftArmed(false);
      void stopImageMatcher();
    }
  }

  private async ensureListeningBody(_taskId?: string): Promise<ListenResult> {
    this.shuttingDown = false;
    this.syncSiftArmedIfDbReady();
    if (this.loggedIn) {
      this.startMessageLoop();
      this.startDeadlineTimer();
      this.refreshStaleLinkedCaches();
      return { httpStatus: 200, state: this.hasPendingLink() ? 'pending_link' : 'listening' };
    }
    if (this.qrInFlight) {
      return { httpStatus: 200, state: 'qr_required' };
    }

    const sessionPath = this.deps.getSessionFilePath();
    const saved = loadSession(sessionPath);
    if (saved) {
      try {
        await this.deps.loginPort.login(saved);
        this.loggedIn = true;
        this.persistOwnUid();
        this.startMessageLoop();
        this.startDeadlineTimer();
        this.refreshStaleLinkedCaches();
        return { httpStatus: 200, state: this.hasPendingLink() ? 'pending_link' : 'reusing_session' };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[TaskProofWorker] Session lưu không dùng được, chuyển sang QR:', msg);
      }
    }

    const adminChatId = this.deps.getAdminChatId();
    if (!adminChatId) {
      return {
        httpStatus: 409,
        state: 'login_failed',
        error: 'admin_official_chat_id is empty',
      };
    }
    const publicBase = this.deps.getPublicBaseUrl();
    if (!publicBase) {
      return {
        httpStatus: 409,
        state: 'login_failed',
        error: 'PUBLIC_BASE_URL is not configured',
      };
    }

    this.startQrLogin();
    return { httpStatus: 200, state: 'qr_required' };
  }

  private startQrLogin(): void {
    this.qrInFlight = true;
    const qrId = crypto.randomUUID().replace(/-/g, '');
    const qrPath = path.join(this.deps.getQrTmpDir(), `${qrId}.png`);
    const timeoutMs = this.deps.getQrTimeoutMs();
    const expiresAt = this.deps.now() + timeoutMs;
    const pathname = `/internal/taskproof/qr/${qrId}`;
    const base = this.deps.getPublicBaseUrl().replace(/\/$/, '');
    const imageUrl = `${base}${pathname}?${signedQueryString(pathname, QR_URL_TTL_MS)}`;

    void this.deps.loginPort
      .loginQR({
        qrPath,
        timeoutMs,
        onGenerated: async () => {
          const delivered = await this.deps.deliverQr(imageUrl, expiresAt);
          if (delivered.status >= 400) {
            const err =
              typeof delivered.json.error === 'string'
                ? delivered.json.error
                : 'deliver-qr failed';
            // Codespace github.dev hiện trang cảnh báo với Zalo — không abort,
            // giữ file PNG để admin quét trực tiếp.
            console.warn(
              `[TaskProofWorker] deliver-qr thất bại (${err}). Mở file QR: ${qrPath}`
            );
          }
        },
      })
      .then(async (creds: ZcaCredentials) => {
        saveSession(creds, this.deps.getSessionFilePath());
        this.loggedIn = true;
        this.qrInFlight = false;
        this.deleteQrFile(qrPath);
        this.persistOwnUid();
        this.startMessageLoop();
        this.startDeadlineTimer();
        this.refreshStaleLinkedCaches();
        try {
          await this.deps.postLoginResult(true);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn('[TaskProofWorker] postLoginResult sau QR thành công lỗi:', msg);
        }
      })
      .catch((err: unknown) => {
        this.qrInFlight = false;
        this.deleteQrFile(qrPath);
        const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
        const msg = err instanceof Error ? err.message : String(err);
        const state = code === 'qr_timeout' || msg === 'qr_timeout' ? 'qr_timeout' : 'login_failed';
        this.maybeStopListening();
        void Promise.resolve(
          this.deps.postLoginResult(false, state === 'qr_timeout' ? 'qr_timeout' : msg)
        ).catch((notifyErr: unknown) => {
          const text = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
          console.warn('[TaskProofWorker] postLoginResult thất bại:', text);
        });
      });
  }

  private deleteQrFile(qrPath: string): void {
    try {
      if (fs.existsSync(qrPath)) fs.unlinkSync(qrPath);
    } catch {
      // best-effort
    }
  }

  private db(): Database.Database | null {
    return this.deps.db === undefined ? peekWorkerDatabase() : this.deps.db;
  }

  private startMessageLoop(): void {
    if (this.messageLoopStarted) return;
    this.messageLoopStarted = true;
    this.deps.loginPort.startMessageLoop?.((msg) => {
      void this.handleZcaMessage(msg);
    });
  }

  /** Dừng toàn bộ listener và timer khi worker tắt. */
  shutdown(): void {
    this.shuttingDown = true;
    this.clearPendingTimer();
    this.pendingLink = null;
    this.stopDeadlineTimer();
    this.clearLiveRetries();
    clearAllHybridTimers();
    try {
      this.deps.loginPort.stopMessageLoop?.();
    } catch {
      // best-effort
    }
    try {
      this.deps.loginPort.logout?.();
    } catch {
      // best-effort
    }
    this.loggedIn = false;
    this.messageLoopStarted = false;
  }

  private clearLiveRetries(): void {
    for (const entry of this.liveRetryTimers.values()) {
      entry.cancel();
    }
    this.liveRetryTimers.clear();
  }

  private clearPendingTimer(): void {
    this.cancelPendingTimer?.();
    this.cancelPendingTimer = null;
  }

  private armPendingTimeout(officialChatId: string, ms: number): void {
    this.clearPendingTimer();
    this.cancelPendingTimer = this.deps.scheduleTimeout(() => {
      if (!this.pendingLink || this.pendingLink.officialChatId !== officialChatId) return;
      this.pendingLink = null;
      this.clearPendingTimer();
      void Promise.resolve(
        this.deps.postLinkResult({
          official_chat_id: officialChatId,
          ok: false,
          error: 'hết hạn 2 phút, không thấy tin nhóm. Gõ /lienket rồi gửi ok.',
        })
      ).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[TaskProofWorker] postLinkResult timeout lỗi:', msg);
      });
      this.maybeStopListening();
    }, ms);
  }

  /**
   * Không còn task liên kết mở / pending / QR → logout zca-js, dừng listener.
   * Không xóa session file — lần ensure-listening sau tái sử dụng.
   */
  maybeStopListening(): boolean {
    this.syncSiftArmedIfDbReady();
    if (this.shouldStayOnline()) return false;
    this.stopDeadlineTimer();
    this.clearLiveRetries();
    if (!this.loggedIn && !this.messageLoopStarted) return false;

    console.log('[TaskProofWorker] Không còn task liên kết mở — logout zca-js, dừng listener.');
    try {
      this.deps.loginPort.stopMessageLoop?.();
    } catch {
      // best-effort
    }
    try {
      this.deps.loginPort.logout?.();
    } catch {
      // best-effort
    }
    this.loggedIn = false;
    this.messageLoopStarted = false;
    return true;
  }

  private startDeadlineTimer(): void {
    if (this.cancelDeadlineTimer || !this.loggedIn) return;
    const db = this.db();
    const ms = db
      ? getTaskproofSetting('deadline_check_interval_ms', db)
      : getTaskproofSetting('deadline_check_interval_ms');
    this.cancelDeadlineTimer = this.deps.scheduleInterval(() => {
      void this.runDeadlineTick();
    }, ms);
  }

  private stopDeadlineTimer(): void {
    this.cancelDeadlineTimer?.();
    this.cancelDeadlineTimer = null;
  }

  /**
   * Tick DEADLINE_CHECK_INTERVAL_MS: lật overdue, nhắc tự động, rồi xét stop.
   * Lỗi một task không chặn các task còn lại.
   */
  async runDeadlineTick(): Promise<void> {
    if (this.deadlineTickInFlight) return;
    this.deadlineTickInFlight = true;
    try {
      if (!this.loggedIn) {
        this.maybeStopListening();
        return;
      }
      const db = this.db();
      if (!db) {
        this.maybeStopListening();
        return;
      }

      const now = this.deps.now();
      const flipped = markOverdueTasks(db, now);
      if (flipped > 0) {
        console.log(`[TaskProofWorker] ${flipped} task quá hạn → overdue (không đóng).`);
      }
      releaseIdleHybridState(db);

      const due = listDueAutoReminders(db, now, {
        maxAutoReminders: getTaskproofSetting('max_auto_reminders', db),
        reminderIntervalMs: getTaskproofSetting('reminder_interval_ms', db),
      });
      for (const task of due) {
        try {
          await this.deliverReminder(task.id, { forceRefresh: false, onlyWhenEmpty: true });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[TaskProofWorker] Auto-remind ${task.short_code} lỗi:`, msg);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[TaskProofWorker] Deadline tick lỗi:', msg);
    } finally {
      this.deadlineTickInFlight = false;
      this.maybeStopListening();
    }
  }

  /**
   * Ảnh / tin zca-js. Nhóm chưa map → không chấm.
   * Cửa /lienket A: tin nhóm không phải lệnh → lấy threadId.
   * Ảnh hợp lệ: xếp hàng đối chiếu (không chặn listener).
   * Thẻ xem trước web (chat.link): không phải minh chứng.
   */
  handleZcaMessage(msg: ZcaInboundMessage): {
    linked: boolean;
    proof: boolean;
    job?: Promise<ProofIngestResult>;
  } {
    const db = this.db();
    const excludeUids =
      db && msg.uidFrom && msg.uidFrom !== '0' ? getTaskproofExcludeUids(db) : undefined;
    const isExcluded = Boolean(
      msg.uidFrom === '0' || (excludeUids && msg.uidFrom && excludeUids.has(msg.uidFrom))
    );

    let groupMapped: boolean | null = null;
    if (db && msg.isGroup && msg.uidFrom && !isExcluded) {
      groupMapped = isMappedZcaGroup(db, msg.threadId);
      if (groupMapped) {
        observeMember(db, msg.threadId, msg.uidFrom, msg.displayName, this.deps.now());
      }
    }

    let linked = false;
    if (this.hasPendingLink() && msg.isGroup && !isSlashCommand(msg.text)) {
      this.completePendingLink(msg.threadId, msg.displayName);
      linked = true;
    }

    if (looksLikeTaskproofCommand(msg.text)) {
      return { linked, proof: false };
    }

    if (msg.isLinkCard) {
      console.log(
        `[TaskProofWorker] Bỏ thẻ xem trước msg=${msg.msgId || ''} group=${msg.threadId}`
      );
      return { linked, proof: false };
    }

    if (!msg.hasImage || !msg.isGroup) {
      return { linked, proof: false };
    }

    if (isExcluded) {
      console.log(
        `[TaskProofWorker] Bỏ ảnh từ bot hoặc self uid=${msg.uidFrom || ''} group=${msg.threadId}`
      );
      return { linked, proof: false };
    }

    const score = groupMapped === false ? false : Boolean(db && shouldScoreZcaGroup(db, msg.threadId));
    if (!score) {
      console.log(
        `[TaskProofWorker] Bỏ ảnh — nhóm chưa liên kết hoặc không có task mở: ${msg.threadId}`
      );
      return { linked, proof: false };
    }

    console.log(
      `[TaskProofWorker] Hàng đợi đối chiếu msg=${msg.msgId || ''} uid=${msg.uidFrom || ''} group=${msg.threadId} type=${msg.msgType || ''}`
    );
    const userKey = this.memberUserKey(msg.threadId, msg.uidFrom);
    const job = this.enqueueIngest(() => this.ingestProof(msg), userKey);
    return { linked, proof: true, job };
  }

  private memberUserKey(threadId: string, uidFrom?: string): string | null {
    const clean = stripMemberId(uidFrom || '');
    const group = (threadId || '').trim();
    return group && clean ? `${group}:${clean}` : null;
  }

  private hasPendingProofForMember(zcaGroupId: string, uidFrom: string): boolean {
    const key = this.memberUserKey(zcaGroupId, uidFrom);
    if (!key) return false;
    if (this.activeIngestUsers.has(key)) return true;
    if (this.ingestPending.some((item) => item.userKey === key)) return true;
    for (const entry of this.liveRetryTimers.values()) {
      if (entry.userKey === key) return true;
    }
    return false;
  }

  /** Ảnh admin tải trên dashboard. Cùng hàng đợi theo người với ảnh nhóm. */
  submitAdminProof(input: {
    taskId: string;
    uidFrom: string;
    displayName?: string;
    image: Buffer;
  }): Promise<ProofIngestResult> {
    const db = this.db();
    if (!db) return Promise.resolve({ outcome: 'skipped', reason: 'no_db' });
    const row = db
      .prepare(`SELECT zca_group_id FROM tasks WHERE id = ?`)
      .get(input.taskId) as { zca_group_id: string | null } | undefined;
    return this.enqueueIngest(
      async () => {
        const result = await ingestAdminProof(db, input, this.proofIngestDeps(db));
        if (result.outcome === 'recorded' && result.closed) {
          this.maybeStopListening();
        }
        return result;
      },
      this.memberUserKey(row?.zca_group_id || '', input.uidFrom)
    );
  }

  private enqueueIngest(
    job: () => Promise<ProofIngestResult>,
    userKey: string | null = null
  ): Promise<ProofIngestResult> {
    return new Promise((resolve) => {
      const run = async () => {
        try {
          resolve(await job());
        } catch (err: unknown) {
          const text = err instanceof Error ? err.message : String(err);
          resolve({ outcome: 'discarded', reason: text });
        }
      };
      this.ingestPending.push({ userKey, run });
      this.pumpIngest();
    });
  }

  /** SIFT một ảnh một lúc (~500MB/process). Hybrid gọi Gemini, tối đa 2 (tuần tự theo từng người). */
  private ingestLimit(): number {
    const db = this.db();
    if (!db) return 1;
    return this.needsSiftEngine(db) ? 1 : 2;
  }

  private pumpIngest(): void {
    const limit = this.ingestLimit();
    while (this.ingestActive < limit && this.ingestPending.length > 0) {
      const idx = this.ingestPending.findIndex(
        (item) => !item.userKey || !this.activeIngestUsers.has(item.userKey)
      );
      if (idx < 0) return;
      const [next] = this.ingestPending.splice(idx, 1);
      if (!next) return;
      this.ingestActive += 1;
      if (next.userKey) this.activeIngestUsers.add(next.userKey);
      void next.run().finally(() => {
        this.ingestActive -= 1;
        if (next.userKey) this.activeIngestUsers.delete(next.userKey);
        this.pumpIngest();
      });
    }
  }

  private proofIngestDeps(db: Database.Database): ProofIngestDeps {
    return {
      now: this.deps.now,
      scoreImages: this.deps.scoreImages,
      analyzeProof: this.deps.analyzeProof,
      downloadImage: this.deps.downloadImage,
      loadSession: () => loadSession(this.deps.getSessionFilePath()),
      proofDir: this.deps.getProofDir(),
      kickReport: this.deps.kickReport,
      excludeUids: getTaskproofExcludeUids(db),
      hasPendingProofForMember: (zcaGroupId, uidFrom) =>
        this.hasPendingProofForMember(zcaGroupId, uidFrom),
      sendGroupMention: async (zcaGroupId, uid, displayName, text) => {
        const send = this.deps.loginPort.sendGroupMessage;
        if (!send) return;
        const name = (displayName || uid).trim() || uid;
        const mention = `@${name}`;
        await send(zcaGroupId, {
          msg: `${mention} ${text}`,
          mentions: [{ uid, pos: 0, len: mention.length }],
        });
      },
    };
  }

  private scheduleLiveRetry(
    msg: ZcaInboundMessage,
    nextAttempt: number,
    info: { reason: 'fetch_failed' | 'image_match_failed'; retryAfterMs?: number }
  ): void {
    const msgId = (msg.msgId || '').trim();
    const threadId = (msg.threadId || '').trim();
    if (!threadId || !msgId) return;
    const delayMs =
      info.retryAfterMs !== undefined
        ? Math.max(2_000, Math.min(MAX_LIVE_RETRY_DELAY_MS, info.retryAfterMs + 500))
        : info.reason === 'fetch_failed'
          ? nextAttempt === 1
            ? 3_000
            : 8_000
          : nextAttempt === 1
            ? 4_000
            : 10_000;
    const retryKey = `${threadId}:${msgId}`;
    const existing = this.liveRetryTimers.get(retryKey);
    if (existing) existing.cancel();
    const userKey = this.memberUserKey(threadId, msg.uidFrom);
    console.log(
      `[TaskProofWorker] Hẹn thử lại msg=${msgId} uid=${msg.uidFrom || ''} sau ${delayMs}ms (lần ${nextAttempt + 1}/${MAX_LIVE_RETRIES + 1})`
    );
    const cancel = this.deps.scheduleTimeout(() => {
      this.liveRetryTimers.delete(retryKey);
      if (this.shuttingDown) return;
      const db = this.db();
      if (!db || !shouldScoreZcaGroup(db, threadId)) return;
      if (alreadyProcessedMessage(db, threadId, msgId)) return;
      void this.enqueueIngest(() => this.ingestProof(msg, nextAttempt), userKey);
    }, delayMs);
    this.liveRetryTimers.set(retryKey, { userKey, cancel });
  }

  private async ingestProof(
    msg: ZcaInboundMessage,
    retryAttempt = 0
  ): Promise<ProofIngestResult> {
    const db = this.db();
    if (!db) return { outcome: 'skipped', reason: 'no_db' };
    try {
      const retryState: {
        info: {
          reason: 'fetch_failed' | 'image_match_failed';
          retryAfterMs?: number;
        } | null;
      } = { info: null };
      const result = await ingestProofImage(
        db,
        {
          threadId: msg.threadId,
          msgId: msg.msgId || '',
          uidFrom: msg.uidFrom || '',
          displayName: msg.displayName,
          href: msg.href,
          thumb: msg.thumb,
        },
        {
          ...this.proofIngestDeps(db),
          onRetryableError: (info) => {
            retryState.info = info;
          },
        }
      );
      if (result.outcome === 'recorded') {
        console.log(
          `[TaskProofWorker] Ingest recorded ${result.shortCode || result.taskId} uid=${msg.uidFrom || ''} msg=${msg.msgId || ''} closed=${result.closed}`
        );
      } else {
        const reason = 'reason' in result ? result.reason : '';
        console.log(
          `[TaskProofWorker] Ingest ${result.outcome}${reason ? ` ${reason}` : ''} uid=${msg.uidFrom || ''} msg=${msg.msgId || ''}${retryAttempt > 0 ? ` attempt=${retryAttempt + 1}` : ''}`
        );
      }
      const failure = result.outcome === 'discarded' ? result.failure : undefined;
      const canSchedule =
        !this.shuttingDown &&
        Boolean((msg.threadId || '').trim() && (msg.msgId || '').trim()) &&
        shouldScoreZcaGroup(db, msg.threadId);
      const retryInfo = retryState.info;
      const decision = decideLiveJobAlert({
        failure,
        retryInfo,
        retryAttempt,
        canSchedule,
      });
      const retryAfterMs = retryInfo?.retryAfterMs;
      if (decision.scheduleRetry && retryInfo) {
        this.scheduleLiveRetry(msg, retryAttempt + 1, retryInfo);
      } else if (retryAfterMs !== undefined && retryAfterMs > MAX_LIVE_RETRY_DELAY_MS) {
        console.warn(
          `[TaskProofWorker] Bỏ retry tự động msg=${msg.msgId || ''} (chờ quá lâu: ${Math.ceil(retryAfterMs / 1000)}s)`
        );
      }
      if (decision.alert) await dispatchJobFailureAlert(decision.alert);
      if (result.outcome === 'recorded' && result.closed) {
        this.maybeStopListening();
      }
      return result;
    } catch (err: unknown) {
      const text = err instanceof Error ? err.message : String(err);
      console.error('[TaskProofWorker] Ingest minh chứng lỗi:', text);
      return { outcome: 'discarded', reason: text };
    }
  }

  /** Spec: zca_own_uid có thể tự điền sau getOwnId(). Không ghi đè uid số người dùng đã set. */
  private persistOwnUid(): void {
    const db = this.db();
    const own = (this.deps.loginPort.getOwnId?.() || '').trim();
    if (!db || !own) return;
    const current = (getTaskproofSetting('zca_own_uid', db) || '').trim();
    if (current === own) return;
    if (/^\d{6,}$/.test(current) && current !== own) return;
    try {
      setTaskproofSetting('zca_own_uid', own, db);
      console.log(`[TaskProofWorker] Ghi zca_own_uid=${own}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[TaskProofWorker] Không ghi được zca_own_uid:', msg);
    }
  }

  /**
   * /nhac: ensure-listening, refresh cache một lần, nhắc ngay (không throttle).
   */
  async remind(taskId: string): Promise<RemindResult> {
    const listen = await this.ensureListening(taskId);
    if (listen.httpStatus >= 400) {
      return {
        httpStatus: listen.httpStatus,
        reminded: false,
        state: listen.state,
        error: listen.error,
        task_id: taskId,
      };
    }
    if (!this.loggedIn) {
      return {
        httpStatus: 200,
        reminded: false,
        state: listen.state,
        task_id: taskId,
        error: listen.state === 'qr_required' ? 'qr_required' : 'not_logged_in',
      };
    }

    const result = await this.deliverReminder(taskId, { forceRefresh: true });
    return { ...result, state: result.state ?? listen.state };
  }

  /**
   * /quet: validate rồi chạy scan nền. HTTP trả 202 ngay — đối chiếu ảnh có thể lâu.
   */
  enqueueScanHistory(
    taskId: string,
    count: number,
    replyChatId: string
  ): { httpStatus: number; state: string; error?: string; count?: number; task_id?: string } {
    const prepared = this.prepareScanHistory(taskId);
    if (prepared.httpStatus >= 400) {
      return {
        httpStatus: prepared.httpStatus,
        state: prepared.error || 'error',
        error: prepared.error,
        task_id: taskId,
      };
    }
    if (this.scanInFlight.has(taskId)) {
      return {
        httpStatus: 409,
        state: 'already_scanning',
        error: 'already_scanning',
        task_id: taskId,
      };
    }
    this.scanInFlight.add(taskId);
    void this.scanHistory(taskId, count, replyChatId)
      .catch(async (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[TaskProofWorker] /quet lỗi:', msg);
        const chatId = replyChatId.trim();
        if (!chatId) return;
        try {
          await this.deps.postScanResult({
            reply_chat_id: chatId,
            short_code: prepared.shortCode || '',
            count,
            scanned: 0,
            recorded: 0,
            skipped: 0,
            discarded: 0,
            closed: false,
            truncated: false,
            error: msg,
          });
        } catch (notifyErr: unknown) {
          const notifyMsg = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
          console.warn('[TaskProofWorker] scan-result fallback lỗi:', notifyMsg);
        }
      })
      .finally(() => {
        this.scanInFlight.delete(taskId);
      });
    return {
      httpStatus: 202,
      state: 'scanning',
      count,
      task_id: taskId,
    };
  }

  /**
   * Quét lịch sử nhóm cho một task. Test gọi trực tiếp (không qua HTTP 202).
   */
  async scanHistory(
    taskId: string,
    count: number = QUET_DEFAULT_COUNT,
    replyChatId?: string
  ): Promise<ScanHistoryResult> {
    const fetchCount = historyFetchCount(count);
    const prepared = this.prepareScanHistory(taskId);
    if (prepared.httpStatus >= 400 || !prepared.task || !prepared.db) {
      const failed: ScanHistoryResult = {
        httpStatus: prepared.httpStatus,
        shortCode: prepared.shortCode || '',
        count: fetchCount,
        scanned: 0,
        recorded: 0,
        skipped: 0,
        discarded: 0,
        closed: false,
        truncated: false,
        error: prepared.error,
        task_id: taskId,
        state: prepared.state,
      };
      await this.maybePostScanResult(replyChatId || prepared.officialChatId, failed);
      return failed;
    }

    let messages: ZcaInboundMessage[];
    let more: number;
    try {
      const page = await this.deps.loginPort.getGroupChatHistory?.(prepared.task.zca_group_id, fetchCount);
      messages = page?.messages || [];
      more = page?.more || 0;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed: ScanHistoryResult = {
        httpStatus: 502,
        shortCode: prepared.task.short_code,
        count: fetchCount,
        scanned: 0,
        recorded: 0,
        skipped: 0,
        discarded: 0,
        closed: false,
        truncated: false,
        error: msg,
        task_id: taskId,
      };
      await this.maybePostScanResult(replyChatId || prepared.task.official_chat_id, failed);
      return failed;
    }

    const db = prepared.db;
    const deps = this.proofIngestDeps(db);
    const summary = await scanGroupHistoryForTask(
      db,
      {
        taskId,
        shortCode: prepared.task.short_code,
        zcaGroupId: prepared.task.zca_group_id,
        count: fetchCount,
        messages,
        more,
      },
      {
        ...deps,
        runIngest: (image) =>
          this.enqueueIngest(
            () =>
              ingestProofImage(db, image, deps, {
                onlyTaskId: taskId,
                ignoreProcessed: true,
                skipIfAlreadySubmitted: true,
              }),
            this.memberUserKey(image.threadId, image.uidFrom)
          ),
      }
    );
    const result: ScanHistoryResult = { ...summary, httpStatus: 200, task_id: taskId };
    await this.maybePostScanResult(replyChatId || prepared.task.official_chat_id, result);
    // After a successful scan, send a reminder to the group showing who hasn't submitted + post link
    if (!result.closed && result.recorded > 0) {
      try {
        await this.deliverReminder(taskId, { forceRefresh: false });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[TaskProofWorker] /quet auto-remind lỗi:', msg);
      }
    }
    if (result.closed) this.maybeStopListening();
    return result;
  }

  private prepareScanHistory(
    taskId: string
  ): {
    httpStatus: number;
    error?: string;
    state?: ListenState;
    db?: Database.Database;
    task?: {
      id: string;
      short_code: string;
      zca_group_id: string;
      official_chat_id: string;
      status: string;
    };
    shortCode?: string;
    officialChatId?: string;
  } {
    const db = this.db();
    if (!db) {
      return { httpStatus: 409, error: 'worker database is not open' };
    }
    if (!this.loggedIn) {
      return { httpStatus: 409, error: 'not_logged_in', state: 'login_failed' };
    }
    const task = db
      .prepare(
        `SELECT id, short_code, zca_group_id, official_chat_id, status FROM tasks WHERE id = ?`
      )
      .get(taskId) as
      | {
          id: string;
          short_code: string;
          zca_group_id: string | null;
          official_chat_id: string;
          status: string;
        }
      | undefined;
    if (!task) {
      return { httpStatus: 404, error: 'task not found' };
    }
    if (task.status !== 'collecting' && task.status !== 'overdue') {
      return { httpStatus: 409, error: `task is ${task.status}`, shortCode: task.short_code };
    }
    if (!task.zca_group_id) {
      return {
        httpStatus: 409,
        error: 'unlinked',
        shortCode: task.short_code,
        officialChatId: task.official_chat_id,
      };
    }
    return {
      httpStatus: 200,
      db,
      shortCode: task.short_code,
      officialChatId: task.official_chat_id,
      task: {
        id: task.id,
        short_code: task.short_code,
        zca_group_id: task.zca_group_id,
        official_chat_id: task.official_chat_id,
        status: task.status,
      },
    };
  }

  private async maybePostScanResult(
    replyChatId: string | undefined,
    summary: ScanHistoryResult
  ): Promise<void> {
    const chatId = (replyChatId || '').trim();
    if (!chatId) return;
    try {
      await this.deps.postScanResult({
        reply_chat_id: chatId,
        short_code: summary.shortCode,
        count: summary.count,
        scanned: summary.scanned,
        recorded: summary.recorded,
        skipped: summary.skipped,
        discarded: summary.discarded,
        closed: summary.closed,
        truncated: summary.truncated,
        error: summary.error,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[TaskProofWorker] scan-result gửi official bot lỗi:', msg);
    }
  }

  /**
   * Gửi đúng một tin nhắc. /nhac: forceRefresh. Timer: onlyWhenEmpty, có throttle ở shouldAutoRemind.
   */
  private async deliverReminder(
    taskId: string,
    opts: { forceRefresh: boolean; onlyWhenEmpty?: boolean }
  ): Promise<RemindResult> {
    const db = this.db();
    if (!db) {
      return {
        httpStatus: 409,
        reminded: false,
        error: 'worker database is not open',
        task_id: taskId,
      };
    }

    const task = db
      .prepare(
        `SELECT id, short_code, zca_group_id, status, link, required_actions, engine FROM tasks WHERE id = ?`
      )
      .get(taskId) as
      | {
          id: string;
          short_code: string;
          zca_group_id: string | null;
          status: string;
          link: string;
          required_actions: string;
          engine: string;
        }
      | undefined;

    if (!task) {
      return { httpStatus: 404, reminded: false, error: 'task not found', task_id: taskId };
    }
    if (task.status !== 'collecting' && task.status !== 'overdue') {
      return {
        httpStatus: 409,
        reminded: false,
        error: `task is ${task.status}`,
        task_id: taskId,
      };
    }
    if (!task.zca_group_id) {
      return {
        httpStatus: 409,
        reminded: false,
        error: 'unlinked',
        task_id: taskId,
      };
    }

    const configuredBot = stripMemberId(getTaskproofSetting('official_bot_uid', db) || '');
    const cachedBefore = listCachedMembers(db, task.zca_group_id);
    const configuredBotInGroup =
      Boolean(configuredBot) &&
      cachedBefore.some((member) => stripMemberId(member.user_id) === configuredBot);
    const learnBot = Boolean(configuredBot) && !configuredBotInGroup;
    const refresh = await refreshMemberCache({
      db,
      port: this.deps.loginPort,
      zcaGroupId: task.zca_group_id,
      now: this.deps.now(),
      forceRefresh: opts.forceRefresh || learnBot,
      onlyWhenEmpty: learnBot ? false : opts.onlyWhenEmpty,
    });

    const members = listCachedMembers(db, task.zca_group_id);
    const seenBots = [
      ...new Set(
        [
          ...refresh.botUids,
          ...(this.knownBotUids.get(task.zca_group_id) || []),
          ...botUidsFromDisplayNames(members),
        ]
          .map((id) => stripMemberId(id))
          .filter(Boolean)
      ),
    ];
    if (seenBots.length > 0) this.knownBotUids.set(task.zca_group_id, seenBots);
    const configuredIsBot = seenBots.some((id) => id === configuredBot);
    if (seenBots.length > 0 && !configuredIsBot && (!configuredBot || learnBot)) {
      try {
        setTaskproofSetting('official_bot_uid', seenBots[0], db);
        console.log(
          `[TaskProofWorker] Ghi official_bot_uid=${seenBots[0]} (uid cũ không phải thành viên nhóm)`
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[TaskProofWorker] Không ghi được official_bot_uid:', msg);
      }
    }

    const exclude = collectExcludeUids({
      officialBotUid: getTaskproofSetting('official_bot_uid', db),
      zcaOwnUid: getTaskproofSetting('zca_own_uid', db),
      liveOwnId: this.deps.loginPort.getOwnId?.(),
      extra: [...getTaskproofSetting('remind_exclude_uids', db), ...seenBots],
    });
    const cacheAvailable = members.some((member) => member.user_id && !exclude.has(member.user_id));
    const requiredActions = parseActionsJson(task.required_actions) ?? ['like'];
    const hybrid = task.engine !== 'sift';
    let missing: MissingMember[];
    if (hybrid) {
      const progressRows = db
        .prepare(
          `SELECT uid_from, has_liked, has_commented, has_shared, is_completed
           FROM task_member_progress
           WHERE task_id = ?`
        )
        .all(task.id) as Array<{
        uid_from: string;
        has_liked: number;
        has_commented: number;
        has_shared: number;
        is_completed: number;
      }>;
      const submitted = progressRows.filter((row) => row.is_completed === 1).map((row) => row.uid_from);
      const progressByUid = new Map<string, (typeof progressRows)[number]>();
      for (const row of progressRows) {
        progressByUid.set(row.uid_from, row);
        const stripped = stripMemberId(row.uid_from);
        if (stripped && !progressByUid.has(stripped)) progressByUid.set(stripped, row);
      }
      missing = computeMissing(members, submitted, exclude).map((member) => {
        const prog =
          progressByUid.get(member.user_id) ?? progressByUid.get(stripMemberId(member.user_id));
        const remaining = requiredActions.filter((action) => {
          if (action === 'like') return !(prog?.has_liked === 1);
          if (action === 'cmt') return !(prog?.has_commented === 1);
          return !(prog?.has_shared === 1);
        });
        return {
          ...member,
          missingActions: remaining.length > 0 ? remaining : requiredActions,
        };
      });
    } else {
      const submitted = (
        db
          .prepare(`SELECT uid_from FROM submissions WHERE task_id = ?`)
          .all(task.id) as Array<{ uid_from: string }>
      ).map((row) => row.uid_from);
      missing = computeMissing(members, submitted, exclude);
    }

    const plan = planReminder({
      missing,
      shortCode: task.short_code,
      maxMentions: getTaskproofSetting('max_mentions_per_message', db),
      maxTextLen: getTaskproofSetting('max_reminder_text_len', db),
      cacheAvailable,
      link: task.link,
      requiredActions,
    });

    if (plan.kind === 'none') {
      return {
        httpStatus: 200,
        reminded: false,
        kind: 'none',
        missing_count: 0,
        task_id: taskId,
      };
    }

    if (!this.deps.loginPort.sendGroupMessage) {
      return {
        httpStatus: 409,
        reminded: false,
        kind: plan.kind,
        missing_count: plan.missingCount,
        error: 'sendGroupMessage is not available',
        task_id: taskId,
      };
    }

    try {
      await this.deps.loginPort.sendGroupMessage(task.zca_group_id, {
        msg: plan.msg,
        mentions: plan.mentions.length > 0 ? plan.mentions : undefined,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[TaskProofWorker] Gửi nhắc thất bại:', msg);
      return {
        httpStatus: 502,
        reminded: false,
        kind: plan.kind,
        missing_count: plan.missingCount,
        error: msg,
        task_id: taskId,
      };
    }

    db.prepare(
      `UPDATE tasks SET reminded_at = ?, remind_count = remind_count + 1 WHERE id = ?`
    ).run(this.deps.now(), task.id);

    return {
      httpStatus: 200,
      reminded: true,
      kind: plan.kind,
      missing_count: plan.missingCount,
      task_id: taskId,
      error: refresh.ok ? undefined : 'member_cache_unavailable',
    };
  }

  /**
   * Web UI: tải lại tên thành viên của mọi nhóm đã map.
   * Không tự login — caller phải đang nghe (Đánh thức worker).
   */
  async refreshMappedMembers(): Promise<{
    httpStatus: number;
    refreshed: Array<{ zca_group_id: string; member_count: number; ok: boolean; warning?: string }>;
    error?: string;
  }> {
    if (!this.loggedIn) {
      return { httpStatus: 409, refreshed: [], error: 'not_listening' };
    }
    const db = this.db();
    if (!db) return { httpStatus: 503, refreshed: [], error: 'no_db' };
    const rows = db.prepare(`SELECT zca_group_id FROM group_id_map`).all() as Array<{
      zca_group_id: string;
    }>;
    const ids = [...new Set(rows.map((row) => row.zca_group_id).filter(Boolean))];
    const refreshed: Array<{ zca_group_id: string; member_count: number; ok: boolean; warning?: string }> =
      [];
    for (const zcaGroupId of ids) {
      const result = await refreshMemberCache({
        db,
        port: this.deps.loginPort,
        zcaGroupId,
        now: this.deps.now(),
        forceRefresh: true,
      });
      refreshed.push({
        zca_group_id: zcaGroupId,
        member_count: result.memberCount,
        ok: result.ok,
        warning: result.warning,
      });
    }
    return { httpStatus: 200, refreshed };
  }

  /** Listen: refresh cache già/trống, không chờ, không chặn webhook. */
  private refreshStaleLinkedCaches(): void {
    const db = this.db();
    if (!db || !this.loggedIn) return;
    const groups = listLinkedOpenZcaGroups(db);
    for (const zcaGroupId of groups) {
      if (this.refreshInFlight.has(zcaGroupId)) continue;
      this.refreshInFlight.add(zcaGroupId);
      void refreshMemberCache({
        db,
        port: this.deps.loginPort,
        zcaGroupId,
        now: this.deps.now(),
        forceRefresh: false,
      })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[TaskProofWorker] Refresh cache ${zcaGroupId} lỗi:`, msg);
        })
        .finally(() => {
          this.refreshInFlight.delete(zcaGroupId);
        });
    }
  }

  private notifyLinkResult(body: {
    official_chat_id: string;
    ok: boolean;
    zca_group_id?: string;
    display_name?: string;
    error?: string;
  }): void {
    void Promise.resolve(this.deps.postLinkResult(body)).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[TaskProofWorker] postLinkResult lỗi:', msg);
    });
  }

  private completePendingLink(zcaGroupId: string, displayName: string): void {
    const pending = this.pendingLink;
    if (!pending) return;
    const db = this.db();
    if (!db) {
      console.warn('[TaskProofWorker] /lienket A: chưa có DB');
      return;
    }
    const conflict = conflictForPair(db, pending.officialChatId, zcaGroupId);
    if (conflict) {
      this.pendingLink = null;
      this.clearPendingTimer();
      this.notifyLinkResult({
        official_chat_id: pending.officialChatId,
        ok: false,
        zca_group_id: zcaGroupId,
        error: conflict,
      });
      return;
    }
    const name = displayName || null;
    upsertGroupMap(db, pending.officialChatId, zcaGroupId, name, this.deps.now());
    this.pendingLink = null;
    this.clearPendingTimer();
    this.notifyLinkResult({
      official_chat_id: pending.officialChatId,
      ok: true,
      zca_group_id: zcaGroupId,
      display_name: displayName || zcaGroupId,
    });
  }

  linkGroup(officialChatId: string, zcaGroupId?: string): { httpStatus: number; body: Record<string, unknown> } {
    const official = officialChatId.trim();
    if (!official) {
      return { httpStatus: 400, body: { success: false, error: 'official_chat_id is required' } };
    }

    const zca = (zcaGroupId || '').trim();
    if (!zca) {
      const expiresAt = this.deps.now() + this.deps.getLinkPendingMs();
      this.pendingLink = { officialChatId: official, expiresAt };
      this.armPendingTimeout(official, this.deps.getLinkPendingMs());
      this.startMessageLoop();
      return {
        httpStatus: 200,
        body: { success: true, pending: true, expires_at: expiresAt },
      };
    }

    const db = this.db();
    if (!db) {
      return { httpStatus: 409, body: { success: false, error: 'worker database is not open' } };
    }

    const conflict = conflictForPair(db, official, zca);
    if (conflict) {
      return { httpStatus: 409, body: { success: false, error: conflict } };
    }

    upsertGroupMap(db, official, zca, null, this.deps.now());
    this.pendingLink = null;
    this.clearPendingTimer();
    return { httpStatus: 200, body: { success: true, official_chat_id: official, zca_group_id: zca } };
  }

  private async ensureLoggedInForReport(): Promise<{ ok: true } | { ok: false; error: string }> {
    const run = this.listenLock.then(async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      if (this.loggedIn) return { ok: true };
      if (this.qrInFlight) return { ok: false, error: 'zca_qr_in_flight' };
      const saved = loadSession(this.deps.getSessionFilePath());
      if (!saved) return { ok: false, error: 'zca_not_logged_in' };
      try {
        await this.deps.loginPort.login(saved);
        this.loggedIn = true;
        this.persistOwnUid();
        return { ok: true };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `zca_login_failed: ${msg}` };
      }
    });
    this.listenLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Gửi album ảnh minh chứng hoàn thành qua zca-js tới DM cá nhân admin (1 tin nhiều ảnh).
   * Tự login tạm từ session lưu nếu worker đang nghỉ sau khi đóng task cuối.
   */
  async sendReportAlbum(input: {
    taskId: string;
    userId: string;
    submissions: ReportAlbumSubmissionInput[];
  }): Promise<{
    httpStatus: number;
    ok: boolean;
    photos_sent: number;
    photos_skipped: number;
    batches: number;
    error?: string;
  }> {
    const taskId = (input.taskId || '').trim();
    const cleanUserId = stripMemberId(input.userId || '');
    if (!taskId || !cleanUserId || !Array.isArray(input.submissions) || input.submissions.length === 0) {
      return {
        httpStatus: 400,
        ok: false,
        photos_sent: 0,
        photos_skipped: 0,
        batches: 0,
        error: 'task_id, user_id and submissions are required',
      };
    }
    if (this.shuttingDown) {
      return {
        httpStatus: 503,
        ok: false,
        photos_sent: 0,
        photos_skipped: input.submissions.length,
        batches: 0,
        error: 'worker_shutting_down',
      };
    }

    this.reportSendInFlight += 1;
    try {
      if (!this.loggedIn) {
        const auth = await this.ensureLoggedInForReport();
        if (!auth.ok) {
          return {
            httpStatus: 503,
            ok: false,
            photos_sent: 0,
            photos_skipped: input.submissions.length,
            batches: 0,
            error: auth.error,
          };
        }
      }

      const sendUserImages = this.deps.loginPort.sendUserImages;
      if (!sendUserImages) {
        return {
          httpStatus: 503,
          ok: false,
          photos_sent: 0,
          photos_skipped: input.submissions.length,
          batches: 0,
          error: 'sendUserImages not supported',
        };
      }

      const downloadImage =
        this.deps.downloadImage ??
        ((url: string) => downloadImageBytes(url, { session: loadSession(this.deps.getSessionFilePath()) }));
      const prepared = await prepareReportAttachments(input.submissions, {
        proofDir: this.deps.getProofDir(),
        downloadImage,
      });

      if (prepared.attachments.length === 0) {
        return {
          httpStatus: 422,
          ok: false,
          photos_sent: 0,
          photos_skipped: input.submissions.length,
          batches: 0,
          error: 'no valid proof images',
        };
      }

      try {
        const sent = await sendUserImages(cleanUserId, prepared.attachments, '');
        return {
          httpStatus: 200,
          ok: true,
          photos_sent: sent.sent,
          photos_skipped: prepared.skipped,
          batches: sent.batches,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[TaskProofWorker] sendReportAlbum thất bại (task ${taskId}):`, msg);
        return {
          httpStatus: 502,
          ok: false,
          photos_sent: 0,
          photos_skipped: input.submissions.length,
          batches: 0,
          error: msg,
        };
      }
    } finally {
      this.reportSendInFlight = Math.max(0, this.reportSendInFlight - 1);
      this.maybeStopListening();
    }
  }
}

function isSlashCommand(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (looksLikeTaskproofCommand(trimmed)) return true;
  if (/^\/(gui|send|id|myid)\b/i.test(trimmed)) return true;
  if (/^tuantra\b/i.test(trimmed)) return true;
  return false;
}

let singleton: WorkerRuntime | null = null;

export function getWorkerRuntime(): WorkerRuntime {
  if (!singleton) singleton = new WorkerRuntime();
  return singleton;
}
