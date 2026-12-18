import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { configureSqliteConnection, initTables, setDatabase } from '../../src/store';
import { formatMissingProofReply, memberProofGuide, parseTaskSpec } from '../../src/taskproof/actionParser';
import { extractWebhookInbound, handleTaskproofCommand } from '../../src/taskproof/commands';
import { formatEngineReply, SIFT_FALLBACK_NOTE } from '../../src/taskproof/engineMode';
import { completePickByIndex, createGroupPick } from '../../src/taskproof/groupPick';
import { cancelTask } from '../../src/taskproof/records/lifecycle';
import { getTaskproofSetting, setTaskproofSetting } from '../../src/taskproof/records/settings';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { updateTaskConfig } from '../../src/taskproof/records/taskEditor';
import { DuplicateTaskError, insertNewTask } from '../../src/taskproof/records/tasks';
import { _resetHybridTimersForTests } from '../../src/taskproof/worker/hybridIngest';
import { computeDHash, hammingDistance } from '../../src/taskproof/worker/imageHash';
import { ingestProofImage } from '../../src/taskproof/worker/proofIngest';
import { WorkerRuntime } from '../../src/taskproof/worker/runtime';
import { saveSession } from '../../src/taskproof/worker/session';
import { ZcaLoginPort } from '../../src/taskproof/worker/zcaAdapter';
import {
  GeminiQuotaExhaustedError,
  isPageNameMatch,
  normalizeProofAnalysis,
  ProofAnalysis,
  resolveGeminiModel,
} from '../../src/taskproof/worker/geminiVerifier';

const FB = 'https://www.facebook.com/page/posts/99';

function openDb(): Database.Database {
  const db = new Database(':memory:');
  configureSqliteConnection(db);
  initTables(db);
  initTaskproofTables(db);
  setDatabase(db);
  return db;
}

function adminMessage(text: string) {
  const inbound = extractWebhookInbound({
    message: {
      text,
      chat: { id: 'admin_dm', chat_type: 'PRIVATE' },
      from: { id: 'admin_dm' },
      message_id: 'm1',
    },
  });
  if (!inbound) throw new Error('expected inbound');
  return inbound;
}

async function pngFrom(paint: (x: number, y: number) => number): Promise<Buffer> {
  const width = 32;
  const height = 32;
  const raw = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw[y * width + x] = paint(x, y);
  }
  return sharp(raw, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

function analysis(partial: Partial<ProofAnalysis>): ProofAnalysis {
  return {
    is_facebook_ui: true,
    is_same_post: true,
    has_liked: false,
    has_commented: false,
    has_shared: false,
    confidence: 0.9,
    reject_reason: '',
    ...partial,
  };
}

describe('task-proof v2 wizard, editor, and hybrid ingest', () => {
  const dbs: Database.Database[] = [];
  const dirs: string[] = [];

  afterEach(() => {
    _resetHybridTimersForTests();
    setDatabase(null);
    for (const db of dbs) db.close();
    dbs.length = 0;
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  it('/quet waits for later proofs and reminds only members still missing actions', async () => {
    const db = openDb();
    dbs.push(db);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-quet-delay-'));
    dirs.push(dir);
    const session = path.join(dir, 'session.json');
    saveSession({ cookie: [], imei: 'i', userAgent: 'ua' }, session);
    db.prepare(`INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
                VALUES ('off', 'zgr-1', 'Group', 1)`).run();
    const task = insertNewTask({
      officialChatId: 'off', link: FB, referenceText: 'cap', requiredCount: 2,
      deadlineUtcMs: 99_000, requiredActions: ['like', 'share'], engine: 'hybrid',
    }, db);
    const sample = path.join(dir, 'sample.png');
    const like = await pngFrom((x) => x < 16 ? 20 : 220);
    const share = await pngFrom((x, y) => (x + y) % 2 ? 20 : 220);
    fs.writeFileSync(sample, like);
    db.prepare('UPDATE tasks SET sample_stored_path = ? WHERE id = ?').run(sample, task.id);
    const sent = vi.fn().mockResolvedValue(undefined);
    const posted = vi.fn().mockResolvedValue({});
    const photos = ['u1', 'u2', 'u2', 'u1'].map((uidFrom, index) => ({
      uidFrom, threadId: 'zgr-1', isGroup: true, hasImage: true, text: '',
      displayName: uidFrom === 'u1' ? 'An' : 'Binh', ts: 100 + index,
      msgId: 'm' + index, href: 'https://cdn.example/' + index,
    }));
    const results = [analysis({ has_liked: true }), analysis({}),
      analysis({ has_liked: true }), analysis({ has_shared: true })];
    const runtime = new WorkerRuntime({
      db, getProofDir: () => dir, getSessionFilePath: () => session,
      now: () => 5_000, scheduleInterval: () => () => undefined,
      loginPort: {
        login: async () => undefined,
        loginQR: async () => ({ cookie: [], imei: 'i', userAgent: 'ua' }),
        getGroupChatHistory: async () => ({ messages: photos, more: 0 }),
        sendGroupMessage: sent,
      },
      postScanResult: posted,
      downloadImage: async (url) => url.endsWith('3') ? share : like,
      analyzeProof: async () => {
        await vi.advanceTimersByTimeAsync(20_000);
        const next = results.shift();
        if (!next) throw new Error('Unexpected image');
        return next;
      },
    });
    await runtime.ensureListening();
    vi.useFakeTimers();
    try {
      const result = await runtime.scanHistory(task.id, 10, 'off');
      expect(result).toMatchObject({ recorded: 3, discarded: 1, closed: false });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent).toHaveBeenCalledOnce();
      expect(posted).toHaveBeenCalledBefore(sent);
      expect(sent.mock.calls[0][1].mentions.map((m: { uid: string }) => m.uid)).toEqual(['u2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses action words and keeps a locked video without actions', () => {
    expect(parseTaskSpec('Like cmt')).toEqual({ actions: ['like', 'cmt'], postType: undefined });
    expect(parseTaskSpec('full video').actions).toEqual(['like', 'cmt', 'share']);
    expect(parseTaskSpec('full video').postType).toBe('video');
    expect(parseTaskSpec('ảnh').actions).toEqual([]);
    expect(parseTaskSpec('https://www.facebook.com/share/v/abc/').actions).toEqual([]);
    expect(parseTaskSpec('https://www.facebook.com/reel/1').postType).toBeUndefined();
    expect(formatEngineReply('sift', true)).toContain(SIFT_FALLBACK_NOTE);
    expect(formatEngineReply('sift', false)).toBe('Engine mặc định hiện tại cho task mới: sift.');
    expect(formatEngineReply('hybrid', true)).toBe('Đã đặt engine mặc định cho task mới sang hybrid.');
  });

  it('blocks a second task for the same Facebook post until it is cancelled', () => {
    const db = openDb();
    dbs.push(db);
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zca-1', 'Nhom', 1)`
    ).run();
    const input = {
      officialChatId: 'off',
      link: FB,
      referenceText: 'cap',
      deadlineUtcMs: 10,
      now: 1,
    };
    const first = insertNewTask(input, db);
    expect(() => insertNewTask({ ...input, now: 2 }, db)).toThrow(DuplicateTaskError);
    db.prepare(`UPDATE tasks SET status = 'completed' WHERE id = ?`).run(first.id);
    expect(() => insertNewTask({ ...input, now: 3 }, db)).toThrow(DuplicateTaskError);
    db.prepare(`UPDATE tasks SET status = 'cancelled' WHERE id = ?`).run(first.id);
    const again = insertNewTask({ ...input, now: 4 }, db);
    expect(again.id).not.toBe(first.id);
    const other = insertNewTask(
      { ...input, link: 'https://example.com/not-facebook', now: 5 },
      db
    );
    const secondOther = insertNewTask(
      { ...input, link: 'https://example.com/not-facebook', now: 6 },
      db
    );
    expect(secondOther.short_code).not.toBe(other.short_code);
  });

  it('tells the admin about a duplicate and does not consume a group pick', async () => {
    const db = openDb();
    dbs.push(db);
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('g_a', 'z_a', 'Nhóm A', 1)`
    ).run();
    insertNewTask(
      {
        officialChatId: 'g_a',
        link: 'https://m.facebook.com/page/posts/55',
        referenceText: 'a',
        deadlineUtcMs: 10,
        requiredActions: ['like'],
        now: 1,
      },
      db
    );
    const pick = createGroupPick(
      {
        adminChatId: 'admin_dm',
        fields: {
          link: 'https://www.facebook.com/page/posts/55',
          caption: 'a',
          requiredCount: 1,
          deadlineUtcMs: 10,
          actions: ['like'],
          postType: 'image',
          postTypeLocked: false,
        },
        groups: [{ official_chat_id: 'g_a', zca_group_id: 'z_a', display_name: 'Nhóm A' }],
        now: 1_000,
      },
      db
    );
    const result = await completePickByIndex(
      pick.token,
      1,
      {
        sendMessage: async () => undefined,
        ensureListening: async () => ({ status: 200, state: 'listening', raw: {} }),
      },
      2_000,
      db
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.body).toContain('Bài này đã có task');
    const stored = db
      .prepare(`SELECT consumed_at FROM task_group_picks WHERE token = ?`)
      .get(pick.token) as { consumed_at: number | null };
    expect(stored.consumed_at).toBeNull();
    expect(cancelTask(db, 'missing')).toBe(false);
  });

  it('reopens a completed task from /suatask only before the report is sent', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('admin_official_chat_id', 'admin_dm', db);
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://example.com/post',
        referenceText: 'cap',
        requiredCount: 1,
        deadlineUtcMs: 10,
        requiredActions: ['like'],
        now: 1,
      },
      db
    );
    db.prepare(`UPDATE tasks SET status = 'completed' WHERE id = ?`).run(created.id);
    db.prepare(
      `INSERT INTO task_member_progress
         (task_id, uid_from, display_name, has_liked, has_commented, has_shared, is_completed, updated_at, completed_at)
       VALUES (?, 'u1', 'An', 1, 0, 0, 1, 1, 1)`
    ).run(created.id);
    const sendMessage = vi.fn().mockResolvedValue({});
    const ensureListening = vi.fn().mockResolvedValue({ status: 200, state: 'listening' });
    await handleTaskproofCommand(adminMessage(`/suatask ${created.short_code} like cmt`), {
      ensureListening,
      sendMessage,
      getAdminChatId: () => 'admin_dm',
    });
    const reply = String(sendMessage.mock.calls.at(-1)?.[1]);
    expect(reply).toContain('mở lại');
    const reopened = db.prepare(`SELECT status, reported_at FROM tasks WHERE id = ?`).get(created.id) as {
      status: string;
      reported_at: number | null;
    };
    expect(reopened).toEqual({ status: 'collecting', reported_at: null });
    expect(ensureListening).toHaveBeenCalledWith(created.id);

    const kickReport = vi.fn().mockResolvedValue([]);
    const maybeStop = vi.fn().mockResolvedValue({});
    await handleTaskproofCommand(adminMessage(`/suatask ${created.short_code} like`), {
      sendMessage, kickReport, maybeStop, getAdminChatId: () => 'admin_dm',
    });
    expect(kickReport).toHaveBeenCalledWith(created.id);
    expect(maybeStop).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT status, close_reason FROM tasks WHERE id = ?').get(created.id))
      .toEqual({ status: 'completed', close_reason: 'quota' });

    db.prepare(`UPDATE tasks SET status = 'completed', reported_at = 50 WHERE id = ?`).run(created.id);
    db.prepare(
      `UPDATE task_member_progress
       SET has_liked = 1, has_commented = 1, has_shared = 0, is_completed = 1
       WHERE task_id = ?`
    ).run(created.id);
    sendMessage.mockClear();
    await handleTaskproofCommand(adminMessage(`/suatask ${created.short_code} like share`), {
      sendMessage,
      getAdminChatId: () => 'admin_dm',
    });
    const stayed = String(sendMessage.mock.calls.at(-1)?.[1]);
    expect(stayed).not.toContain('mở lại');
    const row = db.prepare(`SELECT status, reported_at FROM tasks WHERE id = ?`).get(created.id) as {
      status: string;
      reported_at: number | null;
    };
    expect(row).toEqual({ status: 'completed', reported_at: 50 });
    const edited = updateTaskConfig(created.id, { newPostType: 'video' }, db);
    expect(edited.finalPostType).toBe('video');
    expect(edited.reopened).toBe(false);
  });

  it('switches /engine and warns only when the mode actually becomes sift', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('admin_official_chat_id', 'admin_dm', db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const sendMessage = vi.fn().mockResolvedValue({});
    const postEngineMode = vi.fn().mockResolvedValue({ status: 200, json: { mode: 'sift' } });
    const deps = { sendMessage, getAdminChatId: () => 'admin_dm', postEngineMode };
    await handleTaskproofCommand(adminMessage('/engine'), deps);
    expect(String(sendMessage.mock.calls[0][1])).toBe('Engine mặc định hiện tại cho task mới: hybrid.');
    expect(postEngineMode).not.toHaveBeenCalled();

    await handleTaskproofCommand(adminMessage('/engine sift'), deps);
    expect(String(sendMessage.mock.calls[1][1])).toContain(SIFT_FALLBACK_NOTE);
    expect(postEngineMode).toHaveBeenCalledWith('sift');
    expect(getTaskproofSetting('taskproof_engine', db)).toBe('sift');

    sendMessage.mockClear();
    await handleTaskproofCommand(adminMessage('/engine sift'), deps);
    expect(String(sendMessage.mock.calls[0][1])).toBe('Engine mặc định hiện tại cho task mới: sift.');

    await handleTaskproofCommand(adminMessage('/engine hybrid'), deps);
    expect(String(sendMessage.mock.calls[1][1])).toBe('Đã đặt engine mặc định cho task mới sang hybrid.');
    expect(String(sendMessage.mock.calls[1][1])).not.toContain('Không đánh giá');
  });

  it('locks engine per task at creation, supports dual open engines, and allows same post in another group', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('admin_official_chat_id', 'admin_dm', db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    expect(resolveGeminiModel()).toBe('gemini-3.5-flash-lite');
    setTaskproofSetting('gemini_model', 'gemini-2.5-flash', db);
    expect(resolveGeminiModel()).toBe('gemini-2.5-flash');

    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-per-task-'));
    dirs.push(proofDir);
    const sample = await pngFrom((x) => (x < 8 ? 20 : 220));
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, sample);

    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('g1', 'z1', 'Nhom 1', 1), ('g2', 'z2', 'Nhom 2', 1)`
    ).run();

    // Create a SIFT task explicitly while default is hybrid, and a Hybrid task in the same group
    const siftTask = insertNewTask(
      {
        officialChatId: 'g1',
        link: 'https://www.facebook.com/page/posts/sift-1',
        referenceText: 'sift',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        engine: 'sift',
        now: 1,
      },
      db
    );
    const hybTask = insertNewTask(
      {
        officialChatId: 'g1',
        link: 'https://www.facebook.com/page/posts/hyb-1',
        referenceText: 'hyb',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        requiredActions: ['like'],
        engine: 'hybrid',
        now: 2,
      },
      db
    );
    // Same post allowed in a different group g2
    const otherGroupTask = insertNewTask(
      {
        officialChatId: 'g2',
        link: 'https://m.facebook.com/page/posts/hyb-1?mibextid=xyz',
        referenceText: 'hyb2',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        now: 3,
      },
      db
    );
    expect(siftTask.engine).toBe('sift');
    expect(hybTask.engine).toBe('hybrid');
    expect(otherGroupTask.engine).toBe('hybrid');

    // Switch default to sift; existing hybrid task keeps engine='hybrid'
    setTaskproofSetting('taskproof_engine', 'sift', db);
    db.prepare(`UPDATE tasks SET sample_stored_path = ? WHERE id IN (?, ?)`).run(
      samplePath,
      siftTask.id,
      hybTask.id
    );

    const photo = await pngFrom((x, y) => ((x + y) % 2 === 0 ? 15 : 210));
    const analyzeProof = vi.fn(async () => analysis({ is_same_post: false }));
    const scoreImages = vi.fn(async () => ({ score: 0.95, decision: 'PASS' as const }));

    // Image misses hybrid task, falls through to open SIFT task in same group
    const res = await ingestProofImage(
      db,
      { threadId: 'z1', msgId: 'm-dual', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/x.png' },
      { proofDir, downloadImage: async () => photo, analyzeProof, scoreImages }
    );
    expect(analyzeProof).toHaveBeenCalledOnce();
    expect(scoreImages).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ outcome: 'recorded', taskId: siftTask.id, closed: true });
  });

  it('records hybrid progress, mentions a copied image, and leaves a Gemini failure unclaimed', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hybrid-'));
    dirs.push(proofDir);
    const sample = await pngFrom((x) => (x < 8 ? 20 : 220));
    const own = await pngFrom((x, y) => ((x + y) % 2 === 0 ? 0 : 255));
    const copy = sample;
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, sample);
    const hashes = await Promise.all([computeDHash(sample), computeDHash(own)]);
    expect(hammingDistance(hashes[0].hashHex, hashes[1].hashHex)).toBeGreaterThan(5);

    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zgr-1', 'Nhom', 1)`
    ).run();
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: FB,
        referenceText: 'cap',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        requiredActions: ['like', 'cmt'],
        now: 1,
      },
      db
    );
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1' WHERE id = ?`).run(
      samplePath,
      created.id
    );

    const mentions: string[] = [];
    let current = sample;
    const queue: ProofAnalysis[] = [
      analysis({ has_liked: true }),
      analysis({ has_liked: true }),
      analysis({ has_liked: true, has_commented: true }),
    ];
    const deps = {
      now: () => 5_000,
      proofDir,
      downloadImage: async () => current,
      analyzeProof: vi.fn(async () => {
        const next = queue.shift();
        if (!next) throw new Error('gemini down');
        return next;
      }),
      sendGroupMention: async (_group: string, _uid: string, _name: string, text: string) => {
        mentions.push(text);
      },
      kickReport: vi.fn().mockResolvedValue([]),
    };

    const stale = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm1', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/a.png' },
      {
        ...deps,
        analyzeProof: async () => {
          updateTaskConfig(created.id, { newActions: ['like'] }, db);
          return analysis({ has_liked: true });
        },
      }
    );
    expect(stale).toMatchObject({ outcome: 'skipped', reason: 'task_not_open' });
    expect(db.prepare('SELECT id FROM submissions').all()).toEqual([]);
    expect(db.prepare('SELECT msg_id FROM processed_messages').all()).toEqual([]);
    updateTaskConfig(created.id, { newActions: ['like', 'cmt'] }, db);

    const first = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm1', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/a.png' },
      deps
    );
    expect(first.outcome).toBe('recorded');
    const progress = db
      .prepare(`SELECT has_liked, has_commented, is_completed FROM task_member_progress WHERE task_id = ?`)
      .get(created.id) as { has_liked: number; has_commented: number; is_completed: number };
    expect(progress).toEqual({ has_liked: 1, has_commented: 0, is_completed: 0 });

    // Same user resending identical image is silently skipped (saves Gemini tokens)
    current = copy;
    const sameUserResend = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm-resend', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/resend.png' },
      deps
    );
    expect(sameUserResend).toEqual({ outcome: 'skipped', reason: 'already_submitted' });
    const claimedResend = db
      .prepare(`SELECT 1 AS ok FROM processed_messages WHERE msg_id = 'm-resend'`)
      .get() as { ok: number } | undefined;
    expect(claimedResend?.ok).toBe(1);
    expect(mentions).toHaveLength(0);

    // Different member sending visually identical image is NOT blocked as duplicate_image
    const otherUserSameBytes = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm-other', uidFrom: 'u2', displayName: 'Binh', href: 'https://cdn.example/copy.png' },
      deps
    );
    expect(otherUserSameBytes.outcome).toBe('recorded');
    expect(mentions.some((text) => text.includes('trùng'))).toBe(false);

    current = own;
    const second = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm2', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/b.png' },
      deps
    );
    expect(second).toMatchObject({ outcome: 'recorded', closed: true });
    const done = db.prepare(`SELECT status FROM tasks WHERE id = ?`).get(created.id) as { status: string };
    expect(done.status).toBe('completed');
    const proofs = db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions WHERE task_id = ? AND uid_from = 'u1' AND proof_origin = 'group'`
      )
      .get(created.id) as { n: number };
    expect(proofs.n).toBe(2);

    const created2 = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://www.facebook.com/page/posts/100',
        referenceText: 'other',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        now: 2,
      },
      db
    );
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1' WHERE id = ?`).run(
      samplePath,
      created2.id
    );
    const failed = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm-fail', uidFrom: 'u3', displayName: 'Chi', href: 'https://cdn.example/c.png' },
      deps
    );
    expect(failed).toMatchObject({ outcome: 'discarded', reason: 'image_match_failed' });
    const claimedFail = db
      .prepare(`SELECT 1 AS ok FROM processed_messages WHERE msg_id = 'm-fail'`)
      .get() as { ok: number } | undefined;
    expect(claimedFail).toBeUndefined();
  });

  it('claims an undecodable image so the live listener does not retry it', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-bad-'));
    dirs.push(proofDir);
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, await pngFrom((x) => x));
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zgr-1', 'Nhom', 1)`
    ).run();
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://www.facebook.com/page/posts/400',
        referenceText: 'cap',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        now: 1,
      },
      db
    );
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1' WHERE id = ?`).run(
      samplePath,
      created.id
    );
    const result = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'bad-1', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/bad.png' },
      {
        proofDir,
        downloadImage: async () => Buffer.from('this is not an image'),
        analyzeProof: async () => {
          throw new Error('should not call gemini');
        },
      }
    );
    expect(result).toMatchObject({ outcome: 'discarded', reason: 'malformed_image' });
    const claimed = db
      .prepare(`SELECT 1 AS ok FROM processed_messages WHERE msg_id = 'bad-1'`)
      .get() as { ok: number } | undefined;
    expect(claimed?.ok).toBe(1);
  });

  it('names only the actions still missing, and says which photo to send', () => {
    expect(memberProofGuide(['like', 'cmt'])).toBe(
      '👍 Thích  💬 Bình luận\n📸 Gửi ảnh bài gốc thấy rõ lượt thích và bình luận của bạn.'
    );
    const guide = memberProofGuide(['like', 'share']);
    expect(guide).toContain('ảnh bài gốc');
    expect(guide).toContain('trang cá nhân');
    expect(guide).not.toContain('Bình luận');
    const reply = formatMissingProofReply({
      link: 'https://example.com/post',
      required: ['like', 'share'],
      hasLiked: false,
      hasCommented: false,
      hasShared: true,
    });
    expect(reply).toBe('⚠️ Còn thiếu\nhttps://example.com/post\n👍 Thích\n📸 Gửi ảnh bài gốc đã thích.');
  });

  it('does not keep a photo that adds none of the required actions, and ignores blank rows for the cap', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-none-'));
    dirs.push(proofDir);
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, await pngFrom((x) => (x < 8 ? 10 : 200)));
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zgr-1', 'Nhom', 1)`
    ).run();
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://www.facebook.com/page/posts/500',
        referenceText: 'cap',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        requiredActions: ['like', 'share'],
        now: 1,
      },
      db
    );
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1' WHERE id = ?`).run(
      samplePath,
      created.id
    );
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
         proof_origin, detected_like, detected_cmt, detected_share, verdict
       ) VALUES ('blank-1', ?, 'u1', 'An', 'https://cdn.example/old.jpg', '/tmp/old.jpg', 1, 1,
         'group', 0, 0, 0, 'PASS')`
    ).run(created.id);
    const mentions: string[] = [];
    const photo = await pngFrom((x, y) => ((x + y) % 2 === 0 ? 30 : 180));
    const result = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm-none', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/none.png' },
      {
        proofDir,
        downloadImage: async () => photo,
        analyzeProof: async () => analysis({}),
        sendGroupMention: async (_group, _uid, _name, text) => {
          mentions.push(text);
        },
      }
    );
    expect(result).toMatchObject({ outcome: 'discarded', reason: 'no_new_action' });
    expect(mentions[0]).toContain('⚠️ Còn thiếu\nhttps://www.facebook.com/page/posts/500\n👍 Thích  🔁 Chia sẻ');
    const stored = db
      .prepare(`SELECT COUNT(*) AS n FROM submissions WHERE task_id = ? AND id != 'blank-1'`)
      .get(created.id) as { n: number };
    expect(stored.n).toBe(0);
    const liked = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm-like', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/like.png' },
      {
        proofDir,
        now: () => 9_000,
        downloadImage: async () => photo,
        analyzeProof: async () => analysis({ has_liked: true }),
      }
    );
    expect(liked.outcome).toBe('recorded');
  });

  it('normalizes Gemini contradictions and passes expectedPageName from sample_meta', async () => {
    expect(
      normalizeProofAnalysis({
        is_facebook_ui: false,
        is_same_post: true,
        has_liked: false,
        has_commented: false,
        has_shared: true,
        left_icon: 'gray-outline',
      })
    ).toMatchObject({ is_facebook_ui: true, has_shared: true, has_liked: false, has_commented: false });

    expect(
      normalizeProofAnalysis({
        is_facebook_ui: true,
        is_same_post: true,
        has_liked: false,
        has_commented: true,
        has_shared: false,
        left_icon: 'solid-red',
      })
    ).toMatchObject({ has_liked: true, has_commented: true });

    expect(
      normalizeProofAnalysis({
        is_facebook_ui: true,
        is_same_post: true,
        has_liked: true,
        has_commented: true,
        has_shared: true,
        left_icon: 'solid-blue',
      })
    ).toMatchObject({ has_shared: true, has_liked: false, has_commented: false });

    expect(
      normalizeProofAnalysis({
        is_facebook_ui: true,
        is_same_post: true,
        screen_type: 'original_post',
        matched_commenter: 'Đăng Khoa',
        has_liked: false,
        has_commented: false,
        has_shared: false,
        left_icon: 'gray-outline',
      })
    ).toMatchObject({ has_commented: true, has_shared: false, has_liked: false, matched_commenter: 'Đăng Khoa' });

    expect(
      normalizeProofAnalysis({
        is_facebook_ui: true,
        is_same_post: true,
        screen_type: 'shared_post',
        matched_commenter: 'An',
        has_liked: false,
        has_commented: false,
        has_shared: false,
        left_icon: 'solid-blue',
      })
    ).toMatchObject({ has_shared: true, has_liked: false, has_commented: false });

    expect(
      normalizeProofAnalysis({
        is_facebook_ui: true,
        is_same_post: true,
        screen_type: 'original_post',
        matched_commenter: '',
        has_liked: false,
        has_commented: true,
        has_shared: false,
        left_icon: 'gray-outline',
      })
    ).toMatchObject({ has_commented: false, has_shared: false });

    expect(isPageNameMatch('Ban CHQS phường Tân Khán...', 'Ban CHQS phường Tân Khánh - TP. Hồ Chí Minh')).toBe(true);
    expect(isPageNameMatch('Quân sự Tân Khánh', 'BÌNH DƯƠNG QUÊ TÔI')).toBe(false);

    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-page-'));
    dirs.push(proofDir);
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, await pngFrom((x) => (x < 8 ? 15 : 210)));
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zgr-1', 'Nhom', 1)`
    ).run();
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://www.facebook.com/page/posts/777',
        referenceText: 'fallback cap',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        requiredActions: ['share'],
        now: 1,
      },
      db
    );
    db.prepare(
      `UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1', sample_meta = ? WHERE id = ?`
    ).run(
      samplePath,
      JSON.stringify({ page_name: 'Quân sự Tân Khánh - Vững bước tiến lên', caption_excerpt: 'Nhân kỷ niệm' }),
      created.id
    );

    const photo = await pngFrom((x, y) => ((x + y) % 2 === 0 ? 40 : 190));
    const analyzeProof = vi.fn(async () => analysis({ has_shared: true }));
    const res = await ingestProofImage(
      db,
      { threadId: 'zgr-1', msgId: 'm-page', uidFrom: 'u1', displayName: 'An', href: 'https://cdn.example/s.png' },
      { proofDir, downloadImage: async () => photo, analyzeProof }
    );
    expect(res.outcome).toBe('recorded');
    expect(analyzeProof).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedPageName: 'Quân sự Tân Khánh - Vững bước tiến lên',
        referenceText: 'Nhân kỷ niệm',
        senderName: 'An',
      })
    );
  });

  it('serializes same-user simultaneous multi-image bursts and resolves displayName from cache', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-burst-'));
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-burst-sess-'));
    dirs.push(proofDir, sessionDir);
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, await pngFrom((x) => (x < 8 ? 20 : 220)));
    saveSession({ cookie: [], imei: 'i', userAgent: 'ua' }, path.join(sessionDir, 'zca-session.json'));

    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zgr-1', 'Nhom', 1)`
    ).run();
    db.prepare(
      `INSERT INTO group_members_cache (zca_group_id, user_id, display_name, updated_at)
       VALUES ('zgr-1', 'u1', 'Nguyễn Văn An', 100)`
    ).run();
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://www.facebook.com/page/posts/888',
        referenceText: 'cap',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        requiredActions: ['like', 'cmt', 'share'],
        now: 1,
      },
      db
    );
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1' WHERE id = ?`).run(
      samplePath,
      created.id
    );

    const imgLike = await pngFrom((x, y) => ((x >> 2) + (y >> 2)) % 2 === 0 ? 10 : 240);
    const imgCmt = await pngFrom((x) => (x < 16 ? 30 : 220));
    const imgShare = await pngFrom((x, y) => (x < 10 ? 220 : y < 16 ? 20 : 180));
    const imgOtherUser = await pngFrom((x, y) => (x + y < 32 ? 25 : 230));

    const activeByUser = new Map<string, number>();
    let maxSameUserActive = 0;
    let totalActive = 0;
    let maxTotalActive = 0;
    let releaseU1First!: () => void;
    const u1FirstGate = new Promise<void>((r) => {
      releaseU1First = r;
    });
    const startedUrls: string[] = [];

    const runtime = new WorkerRuntime({
      db,
      loginPort: {
        login: async () => undefined,
        loginQR: async () => ({ cookie: [], imei: 'i', userAgent: 'ua' }),
        logout: () => undefined,
        stopMessageLoop: () => undefined,
        startMessageLoop: () => undefined,
      } as unknown as ZcaLoginPort,
      now: () => 5_000,
      getSessionFilePath: () => path.join(sessionDir, 'zca-session.json'),
      getAdminChatId: () => 'admin',
      getPublicBaseUrl: () => 'https://example.test',
      getProofDir: () => proofDir,
      scheduleInterval: () => () => undefined,
      kickReport: vi.fn().mockResolvedValue(undefined),
      downloadImage: async (url) => {
        startedUrls.push(url);
        if (url.includes('u1-1')) await u1FirstGate;
        if (url.includes('u1-1')) return imgLike;
        if (url.includes('u1-2')) return imgCmt;
        if (url.includes('u1-3')) return imgShare;
        return imgOtherUser;
      },
      analyzeProof: vi.fn(async (params) => {
        totalActive += 1;
        maxTotalActive = Math.max(maxTotalActive, totalActive);
        const sender = params.senderName || '';
        const prev = activeByUser.get(sender) || 0;
        activeByUser.set(sender, prev + 1);
        maxSameUserActive = Math.max(maxSameUserActive, prev + 1);
        await new Promise((r) => setTimeout(r, 10));
        activeByUser.set(sender, (activeByUser.get(sender) || 1) - 1);
        totalActive -= 1;
        if (sender === 'Nguyễn Văn An') {
          const idx = startedUrls.filter((u) => u.includes('u1-')).length;
          if (idx === 1) return analysis({ has_liked: true });
          if (idx === 2) return analysis({ has_commented: true });
          return analysis({ has_shared: true });
        }
        return analysis({ has_liked: true });
      }),
    });
    await runtime.ensureListening();

    const msg = (id: string, uid: string, name: string, url: string) =>
      runtime.handleZcaMessage({
        threadId: 'zgr-1',
        isGroup: true,
        text: '',
        displayName: name,
        hasImage: true,
        msgId: id,
        uidFrom: uid,
        href: url,
      });

    const j1 = msg('m-u1-1', 'u1', '', 'https://cdn.example/u1-1.jpg');
    const j2 = msg('m-u1-2', 'u1', '', 'https://cdn.example/u1-2.jpg');
    const j3 = msg('m-u1-3', 'u1', '', 'https://cdn.example/u1-3.jpg');
    const jOther = msg('m-u2-1', 'u2', 'Binh', 'https://cdn.example/u2-1.jpg');

    await vi.waitFor(() => expect(startedUrls).toContain('https://cdn.example/u2-1.jpg'));
    expect(startedUrls).not.toContain('https://cdn.example/u1-2.jpg');
    expect(startedUrls).not.toContain('https://cdn.example/u1-3.jpg');

    releaseU1First();
    const results = await Promise.all([j1.job, j2.job, j3.job, jOther.job]);
    expect(maxSameUserActive).toBe(1);
    expect(maxTotalActive).toBe(2);
    expect(results[0]).toMatchObject({ outcome: 'recorded', closed: false });
    expect(results[1]).toMatchObject({ outcome: 'recorded', closed: false });
    expect(results[2]).toMatchObject({ outcome: 'recorded', closed: true });

    const progress = db
      .prepare(
        `SELECT display_name, has_liked, has_commented, has_shared, is_completed
         FROM task_member_progress WHERE task_id = ? AND uid_from = 'u1'`
      )
      .get(created.id);
    expect(progress).toEqual({
      display_name: 'Nguyễn Văn An',
      has_liked: 1,
      has_commented: 1,
      has_shared: 1,
      is_completed: 1,
    });
  });

  it('retries transient fetch_failed and Gemini 429 on live multi-image bursts without /quet', async () => {
    const db = openDb();
    dbs.push(db);
    setTaskproofSetting('taskproof_engine', 'hybrid', db);
    const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-retry-'));
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-retry-sess-'));
    dirs.push(proofDir, sessionDir);
    const samplePath = path.join(proofDir, 'sample.png');
    fs.writeFileSync(samplePath, await pngFrom((x) => (x < 8 ? 20 : 220)));
    saveSession({ cookie: [], imei: 'i', userAgent: 'ua' }, path.join(sessionDir, 'zca-session.json'));

    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('off', 'zgr-1', 'Nhom', 1)`
    ).run();
    const created = insertNewTask(
      {
        officialChatId: 'off',
        link: 'https://www.facebook.com/page/posts/999',
        referenceText: 'cap',
        requiredCount: 1,
        deadlineUtcMs: 99_000,
        requiredActions: ['like', 'share'],
        now: 1,
      },
      db
    );
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, zca_group_id = 'zgr-1' WHERE id = ?`).run(
      samplePath,
      created.id
    );

    const img1 = await pngFrom((x, y) => ((x >> 2) + (y >> 2)) % 2 === 0 ? 10 : 240);
    const img2 = await pngFrom((x) => (x < 16 ? 240 : 20));
    let img2FetchCount = 0;
    let img2GeminiCount = 0;
    const scheduled: Array<{ fn: () => void; ms: number }> = [];

    const runtime = new WorkerRuntime({
      db,
      loginPort: {
        login: async () => undefined,
        loginQR: async () => ({ cookie: [], imei: 'i', userAgent: 'ua' }),
        logout: () => undefined,
        stopMessageLoop: () => undefined,
        startMessageLoop: () => undefined,
      } as unknown as ZcaLoginPort,
      now: () => 5_000,
      getSessionFilePath: () => path.join(sessionDir, 'zca-session.json'),
      getAdminChatId: () => 'admin',
      getPublicBaseUrl: () => 'https://example.test',
      getProofDir: () => proofDir,
      scheduleInterval: () => () => undefined,
      scheduleTimeout: (fn, ms) => {
        const entry = { fn, ms };
        scheduled.push(entry);
        return () => {
          const i = scheduled.indexOf(entry);
          if (i >= 0) scheduled.splice(i, 1);
        };
      },
      kickReport: vi.fn().mockResolvedValue(undefined),
      downloadImage: async (url) => {
        if (url.includes('img1')) return img1;
        img2FetchCount += 1;
        if (img2FetchCount === 1) return null;
        return img2;
      },
      analyzeProof: vi.fn(async () => {
        if (img2FetchCount === 0) return analysis({ has_liked: true });
        img2GeminiCount += 1;
        if (img2GeminiCount === 1) throw new GeminiQuotaExhaustedError('429 rate limit', 15_000);
        return analysis({ has_shared: true });
      }),
    });
    await runtime.ensureListening();

    const first = runtime.handleZcaMessage({
      threadId: 'zgr-1',
      isGroup: true,
      text: '',
      displayName: 'An',
      hasImage: true,
      msgId: 'm-1',
      uidFrom: 'u1',
      href: 'https://cdn.example/img1.jpg',
    });
    const second = runtime.handleZcaMessage({
      threadId: 'zgr-1',
      isGroup: true,
      text: '',
      displayName: 'An',
      hasImage: true,
      msgId: 'm-2',
      uidFrom: 'u1',
      href: 'https://cdn.example/img2.jpg',
    });

    expect(await first.job).toMatchObject({ outcome: 'recorded', closed: false });
    expect(await second.job).toMatchObject({ outcome: 'discarded', reason: 'fetch_failed' });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(3_000);

    scheduled.shift()?.fn();
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    expect(scheduled[0].ms).toBe(15_500);

    scheduled.shift()?.fn();
    await vi.waitFor(() => {
      const row = db.prepare(`SELECT status FROM tasks WHERE id = ?`).get(created.id) as { status: string };
      expect(row.status).toBe('completed');
    });
    const progress = db
      .prepare(
        `SELECT has_liked, has_shared, is_completed FROM task_member_progress WHERE task_id = ? AND uid_from = 'u1'`
      )
      .get(created.id);
    expect(progress).toEqual({ has_liked: 1, has_shared: 1, is_completed: 1 });
  });
});
