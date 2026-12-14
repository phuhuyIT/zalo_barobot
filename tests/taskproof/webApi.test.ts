import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Server } from 'http';
import { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import * as storeModule from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { taskproofWebRouter } from '../../src/taskproof/http/webApi';
import { getTaskproofSetting } from '../../src/taskproof/records/settings';
import { kickTaskCompletionReport } from '../../src/taskproof/records/report';
import { postAdminProof, postEngineMode, postRefreshMembers } from '../../src/taskproof/http/workerClient';
import { SIFT_FALLBACK_NOTE } from '../../src/taskproof/engineMode';
vi.mock('../../src/taskproof/http/workerClient', () => ({
  postEnsureListening: vi.fn().mockResolvedValue({ status: 200, state: 'listening', raw: {} }),
  postMaybeStop: vi.fn().mockResolvedValue({ status: 200, json: {} }),
  postRefreshMembers: vi.fn().mockResolvedValue({ status: 200, json: { refreshed: [] } }),
  postEngineMode: vi.fn().mockResolvedValue({ status: 200, json: { mode: 'sift' } }),
  postEvictSample: vi.fn().mockResolvedValue({ status: 200, json: { success: true } }),
  postAdminProof: vi.fn().mockResolvedValue({ status: 200, json: { outcome: 'recorded', closed: false } }),
}));

vi.mock('../../src/taskproof/records/report', () => ({
  kickTaskCompletionReport: vi.fn().mockResolvedValue([{ reported: true }]),
  reportUnreportedCompletedTasks: vi.fn().mockResolvedValue([]),
}));

describe('Task-proof Web UI API (Step 12)', () => {
  let server: Server;
  let baseUrl: string;
  let db: Database.Database;

  beforeEach(async () => {
    vi.mocked(kickTaskCompletionReport).mockClear();
    db = new Database(':memory:');
    storeModule.initTables(db);
    storeModule.setDatabase(db);
    initTaskproofTables(db);

    const app = express();
    app.use(express.json());
    app.use(taskproofWebRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    storeModule.setDatabase(null);
    db.close();
  });

  it('saves UI settings to DB without accepting secrets', async () => {
    const res = await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        default_required_count: 8,
        gemini_model: 'gemini-2.5-flash',
        remind_exclude_uids: 'uid_a, uid_b',
        INTERNAL_API_KEY: 'should-not-store',
        PUBLIC_BASE_URL: 'https://evil.example',
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.settings.default_required_count).toBe(8);
    expect(data.settings.gemini_model).toBe('gemini-2.5-flash');
    expect(data.settings.remind_exclude_uids).toEqual(['uid_a', 'uid_b']);
    expect(data.settings.INTERNAL_API_KEY).toBeUndefined();
    expect(getTaskproofSetting('default_required_count', db)).toBe(8);
    expect(getTaskproofSetting('gemini_model', db)).toBe('gemini-2.5-flash');

    const blankModel = await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gemini_model: '   ' }),
    });
    expect(blankModel.status).toBe(200);
    expect((await blankModel.json()).settings.gemini_model).toBe('gemini-3.5-flash-lite');
  });

  it('lists cached group members for the exclude buttons', async () => {
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at, linked_by_uid)
       VALUES ('off_1', 'zca-1', 'Nhom A', 1, NULL)`
    ).run();
    const insertMember = db.prepare(
      `INSERT INTO group_members_cache (zca_group_id, user_id, display_name, updated_at)
       VALUES (?, ?, ?, ?)`
    );
    insertMember.run('zca-1', 'uid_b', 'Binh', 2);
    insertMember.run('zca-1', 'uid_a', 'An', 2);
    insertMember.run('zca-orphan', 'uid_c', 'Chi', 1);

    const res = await fetch(`${baseUrl}/api/taskproof`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.members).toEqual([
      {
        zca_group_id: 'zca-1',
        official_chat_id: 'off_1',
        group_name: 'Nhom A',
        user_id: 'uid_a',
        display_name: 'An',
      },
      {
        zca_group_id: 'zca-1',
        official_chat_id: 'off_1',
        group_name: 'Nhom A',
        user_id: 'uid_b',
        display_name: 'Binh',
      },
      {
        zca_group_id: 'zca-orphan',
        official_chat_id: null,
        group_name: null,
        user_id: 'uid_c',
        display_name: 'Chi',
      },
    ]);
  });

  it('returns cached members after the worker refresh, and surfaces not_listening', async () => {
    vi.mocked(postRefreshMembers).mockResolvedValueOnce({
      status: 409,
      json: { success: false, error: 'not_listening', refreshed: [] },
    });
    const denied = await fetch(`${baseUrl}/api/taskproof/members/refresh`, { method: 'POST' });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ success: false, error: 'not_listening', members: [] });

    vi.mocked(postRefreshMembers).mockImplementationOnce(async () => {
      db.prepare(
        `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at, linked_by_uid)
         VALUES ('off_1', 'zca-1', 'Nhom A', 1, NULL)`
      ).run();
      db.prepare(
        `INSERT INTO group_members_cache (zca_group_id, user_id, display_name, updated_at)
         VALUES ('zca-1', 'uid_a', 'An', 1)`
      ).run();
      return { status: 200, json: { refreshed: [{ zca_group_id: 'zca-1', member_count: 1, ok: true }] } };
    });
    const res = await fetch(`${baseUrl}/api/taskproof/members/refresh`, { method: 'POST' });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.members).toEqual([
      {
        zca_group_id: 'zca-1',
        official_chat_id: 'off_1',
        group_name: 'Nhom A',
        user_id: 'uid_a',
        display_name: 'An',
      },
    ]);
  });

  it('rejects a cross-origin settings write', async () => {
    const cross = await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ default_required_count: 4 }),
    });
    expect(cross.status).toBe(403);
    expect(getTaskproofSetting('default_required_count', db)).not.toBe(4);

    const site = await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ default_required_count: 4 }),
    });
    expect(site.status).toBe(403);

    const read = await fetch(`${baseUrl}/api/taskproof/settings`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(read.status).toBe(200);
  });

  it('clamps numeric UI settings to safe ranges', async () => {
    const res = await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        default_required_count: 0,
        max_mentions_per_message: 99,
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.settings.default_required_count).toBe(1);
    expect(data.settings.max_mentions_per_message).toBe(20);
  });

  it('adds and deletes a group map, unlinking open tasks on delete', async () => {
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count)
       VALUES ('t1', 'MAP001', 'off_1', 'zca-old', 'https://x', 'c', 1, 1, 'collecting', 1, 0)`
    ).run();

    const added = await fetch(`${baseUrl}/api/taskproof/group-map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        official_chat_id: 'off_1',
        zca_group_id: 'zca-new',
        display_name: 'Nhom A',
      }),
    });
    expect(added.status).toBe(200);
    const addedJson = await added.json();
    expect(addedJson.maps[0].zca_group_id).toBe('zca-new');
    const linked = db.prepare(`SELECT zca_group_id FROM tasks WHERE id = 't1'`).get() as {
      zca_group_id: string;
    };
    expect(linked.zca_group_id).toBe('zca-new');

    const deleted = await fetch(`${baseUrl}/api/taskproof/group-map/${encodeURIComponent('off_1')}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    const after = db
      .prepare(`SELECT zca_group_id, status FROM tasks WHERE id = 't1'`)
      .get() as { zca_group_id: string | null; status: string };
    expect(after.zca_group_id).toBeNull();
    expect(after.status).toBe('collecting');
  });

  it('rejects a conflicting group map pair', async () => {
    await fetch(`${baseUrl}/api/taskproof/group-map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ official_chat_id: 'off_a', zca_group_id: 'zca-1' }),
    });
    const conflict = await fetch(`${baseUrl}/api/taskproof/group-map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ official_chat_id: 'off_b', zca_group_id: 'zca-1' }),
    });
    expect(conflict.status).toBe(409);
  });

  it('/dong and /huy use the same complete/cancel functions as chat commands', async () => {
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count)
       VALUES ('t1', 'DNG001', 'off', 'https://x', 'c', 1, 1, 'collecting', 1, 0),
              ('t2', 'HUY001', 'off', 'https://x', 'c', 1, 1, 'collecting', 1, 0)`
    ).run();

    const dong = await fetch(`${baseUrl}/api/taskproof/tasks/dng001/dong`, { method: 'POST' });
    expect(dong.status).toBe(200);
    expect(kickTaskCompletionReport).toHaveBeenCalledWith('t1');
    const dongRow = db.prepare(`SELECT status, reported_at FROM tasks WHERE id = 't1'`).get() as {
      status: string;
      reported_at: number | null;
    };
    expect(dongRow.status).toBe('completed');
    expect(dongRow.reported_at).toBeNull();

    const huy = await fetch(`${baseUrl}/api/taskproof/tasks/HUY001/huy`, { method: 'POST' });
    expect(huy.status).toBe(200);
    const huyRow = db.prepare(`SELECT status FROM tasks WHERE id = 't2'`).get() as { status: string };
    expect(huyRow.status).toBe('cancelled');
  });

  it('reads and switches the verification engine without the generic settings form', async () => {
    const before = await fetch(`${baseUrl}/api/taskproof/engine`);
    expect(await before.json()).toEqual({ mode: 'hybrid', notice: '' });

    const ignored = await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskproof_engine: 'sift', default_required_count: 4 }),
    });
    expect(ignored.status).toBe(200);
    expect(getTaskproofSetting('taskproof_engine', db)).toBe('hybrid');

    vi.mocked(postEngineMode).mockClear();
    const switched = await fetch(`${baseUrl}/api/taskproof/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'sift' }),
    });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({
      success: true,
      mode: 'sift',
      notice: SIFT_FALLBACK_NOTE,
    });
    expect(postEngineMode).toHaveBeenCalledWith('sift');
    expect(getTaskproofSetting('taskproof_engine', db)).toBe('sift');

    const bad = await fetch(`${baseUrl}/api/taskproof/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'opencv' }),
    });
    expect(bad.status).toBe(400);
  });

  it('includes engine state and task required_actions/post_type in GET /api/taskproof', async () => {
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count,
        required_actions, post_type)
       VALUES ('t1', 'ENG001', 'off', 'https://x', 'c', 3, 1, 'collecting', 1, 0, '["like","share"]', 'video')`
    ).run();

    const initialRes = await fetch(`${baseUrl}/api/taskproof`);
    expect(initialRes.status).toBe(200);
    const initialData = await initialRes.json();
    expect(initialData.engine).toEqual({ mode: 'hybrid', notice: '' });
    expect(initialData.tasks[0]).toMatchObject({
      short_code: 'ENG001',
      required_actions: '["like","share"]',
      post_type: 'video',
      submitted_count: 0,
    });

    await fetch(`${baseUrl}/api/taskproof/engine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'sift' }),
    });
    const siftRes = await fetch(`${baseUrl}/api/taskproof`);
    const siftData = await siftRes.json();
    expect(siftData.engine).toEqual({ mode: 'sift', notice: SIFT_FALLBACK_NOTE });
  });

  it('returns per-member action progress in GET /api/taskproof/tasks/:shortCode/progress', async () => {
    const notFound = await fetch(`${baseUrl}/api/taskproof/tasks/NOPE99/progress`);
    expect(notFound.status).toBe(404);

    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at, linked_by_uid)
       VALUES ('off_1', 'zca-1', 'Tiểu đội 1', 1, NULL)`
    ).run();

    await fetch(`${baseUrl}/api/taskproof/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        official_bot_uid: 'bot_official',
        zca_own_uid: 'zca_self',
        remind_exclude_uids: 'u_excluded',
      }),
    });

    const insertMember = db.prepare(
      `INSERT INTO group_members_cache (zca_group_id, user_id, display_name, updated_at)
       VALUES ('zca-1', ?, ?, 1)`
    );
    insertMember.run('u1', 'An');
    insertMember.run('u2', 'Bình');
    insertMember.run('u3', 'Chi');
    insertMember.run('u4', 'Dũng');
    insertMember.run('bot_official', 'Official');
    insertMember.run('zca_self', 'Sub account');
    insertMember.run('bot_named', 'Bot culi của Baro');
    insertMember.run('u_excluded', 'Excluded Member');

    // Hybrid task: ["like","share"]
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count,
        required_actions, post_type, engine)
       VALUES ('t-hyb', 'HYB100', 'off_1', 'zca-1', 'https://fb.com/1', 'cap', 4, 99999, 'collecting', 20, 0, '["like","share"]', 'video', 'hybrid')`
    ).run();
    db.prepare(
      `INSERT INTO task_member_progress
         (task_id, uid_from, display_name, has_liked, has_commented, has_shared, is_completed, updated_at, completed_at)
       VALUES
         ('t-hyb', 'u1', 'An', 0, 0, 1, 0, 10, NULL),
         ('t-hyb', 'u2', 'Bình', 0, 0, 1, 0, 11, NULL),
         ('t-hyb', 'u3', 'Chi', 1, 0, 1, 1, 12, 12)`
    ).run();

    const hybRes = await fetch(`${baseUrl}/api/taskproof/tasks/hyb100/progress`);
    expect(hybRes.status).toBe(200);
    const hyb = await hybRes.json();
    expect(hyb.success).toBe(true);
    expect(hyb.mode).toBe('hybrid');
    expect(hyb.required_actions).toEqual(['like', 'share']);
    expect(hyb.cache_available).toBe(true);
    expect(hyb.task).toMatchObject({
      short_code: 'HYB100',
      status: 'collecting',
      post_type: 'video',
      group_display_name: 'Tiểu đội 1',
    });
    expect(hyb.summary).toEqual({
      total: 4,
      done: 1,
      partial: 2,
      missing: 1,
      required_count: 4,
    });
    // Sorted: partial (An, Bình) -> missing (Dũng) -> done (Chi)
    expect(hyb.members.map((m: { user_id: string; status: string }) => [m.user_id, m.status])).toEqual([
      ['u1', 'partial'],
      ['u2', 'partial'],
      ['u4', 'missing'],
      ['u3', 'done'],
    ]);
    expect(hyb.members[0]).toMatchObject({
      user_id: 'u1',
      has_liked: false,
      has_shared: true,
      done_actions: ['share'],
      missing_actions: ['like'],
    });
    expect(hyb.members[3]).toMatchObject({
      user_id: 'u3',
      has_liked: true,
      has_shared: true,
      done_actions: ['like', 'share'],
      missing_actions: [],
    });

    // Legacy / SIFT completed task (no task_member_progress rows)
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count,
        required_actions, post_type, engine)
       VALUES ('t-sift', 'SFT100', 'off_1', 'zca-1', 'https://fb.com/2', 'cap', 4, 99999, 'completed', 10, 0, '["like"]', 'image', 'sift')`
    ).run();
    db.prepare(
      `INSERT INTO submissions (id, task_id, uid_from, display_name, image_url, match_score, created_at, proof_origin)
       VALUES ('s1', 't-sift', 'u1', 'An', 'https://img', 0.9, 5, 'group')`
    ).run();

    const siftRes = await fetch(`${baseUrl}/api/taskproof/tasks/SFT100/progress`);
    expect(siftRes.status).toBe(200);
    const sift = await siftRes.json();
    expect(sift.mode).toBe('sift');
    expect(sift.summary).toEqual({
      total: 4,
      done: 1,
      partial: 0,
      missing: 3,
      required_count: 4,
    });
    expect(sift.members.find((m: { user_id: string }) => m.user_id === 'u1')?.status).toBe('done');
    expect(sift.members.find((m: { user_id: string }) => m.user_id === 'u4')?.status).toBe('missing');
  });

  it('sends an admin photo to the worker and maps Gemini reasons', async () => {
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count, engine)
       VALUES ('t-add', 'ADD100', 'off', 'zca-1', 'https://x', 'c', 2, 1, 'collecting', 1, 0, 'hybrid')`
    ).run();

    vi.mocked(postAdminProof).mockResolvedValueOnce({
      status: 200,
      json: { outcome: 'recorded', closed: false },
    });
    const ok = await fetch(`${baseUrl}/api/taskproof/tasks/ADD100/members/u1/proofs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, display_name: 'Lan' }),
    });
    expect(ok.status).toBe(200);
    const okBody = await ok.json();
    expect(okBody.success).toBe(true);
    expect(okBody.outcome).toBe('recorded');
    expect(okBody.members).toEqual(expect.any(Array));
    expect(postAdminProof).toHaveBeenCalledWith({
      task_id: 't-add',
      uid_from: 'u1',
      display_name: 'Lan',
      image,
    });

    vi.mocked(postAdminProof).mockResolvedValueOnce({
      status: 409,
      json: { outcome: 'discarded', reason: 'no_new_action' },
    });
    const rejected = await fetch(`${baseUrl}/api/taskproof/tasks/ADD100/members/u1/proofs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image }),
    });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      success: false,
      error: 'Ảnh không bổ sung phần còn thiếu.',
    });

    vi.mocked(postAdminProof).mockRejectedValueOnce(new Error('worker down'));
    const down = await fetch(`${baseUrl}/api/taskproof/tasks/ADD100/members/u1/proofs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image }),
    });
    expect(down.status).toBe(503);

    const closed = await fetch(`${baseUrl}/api/taskproof/tasks/MISSING/members/u1/proofs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image }),
    });
    expect(closed.status).toBe(404);
  });

  it('surfaces sanitized Gemini failure details in admin proof errors', async () => {
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    db.prepare(
      `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
        link, reference_text, required_count, deadline, status, created_at, remind_count, engine)
       VALUES ('t-add2', 'ADD200', 'off', 'zca-1', 'https://x', 'c', 2, 1, 'collecting', 1, 0, 'hybrid')`
    ).run();

    vi.mocked(postAdminProof).mockResolvedValueOnce({
      status: 503,
      json: {
        outcome: 'discarded',
        reason: 'image_match_failed',
        failure: {
          kind: 'gemini',
          sentence: 'Key AIzaSySECRETKEY1234567890 bị từ chối (HTTP 403): API key not valid.',
        },
      },
    });
    const res = await fetch(`${baseUrl}/api/taskproof/tasks/ADD200/members/u1/proofs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image }),
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.reason).toBe('image_match_failed');
    expect(body.error).toContain('API key not valid.');
    expect(body.error).not.toContain('AIzaSySECRETKEY1234567890');
  });

  it('returns 404 cleanly when streaming a proof or sample file that cannot open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-stream-'));
    const previousDir = process.env.PROOF_DIR;
    process.env.PROOF_DIR = dir;
    try {
      const taskDir = path.join(dir, 't-stream');
      const unreadableSubDir = path.join(taskDir, 'sub-dir.jpg');
      const unreadableSampleDir = path.join(taskDir, 'sample.jpg');
      // Directories pass fs.existsSync but emit EISDIR on fs.createReadStream
      fs.mkdirSync(unreadableSubDir, { recursive: true });
      fs.mkdirSync(unreadableSampleDir, { recursive: true });
      db.prepare(
        `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
          link, reference_text, required_count, deadline, status, created_at, remind_count,
          engine, sample_stored_path)
         VALUES ('t-stream', 'STR100', 'off', 'zca-1', 'https://x', 'c', 2, 1, 'collecting', 1, 0, 'hybrid', ?)`
      ).run(unreadableSampleDir);
      db.prepare(
        `INSERT INTO submissions (
           id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at, proof_origin, verdict
         ) VALUES ('sub-dir', 't-stream', 'u1', 'An', 'https://img', ?, 1, 1, 'group', 'PASS')`
      ).run(unreadableSubDir);

      const proofRes = await fetch(`${baseUrl}/api/taskproof/tasks/STR100/proofs/sub-dir`);
      expect(proofRes.status).toBe(404);
      const sampleRes = await fetch(`${baseUrl}/api/taskproof/tasks/STR100/sample`);
      expect(sampleRes.status).toBe(404);
    } finally {
      if (previousDir === undefined) delete process.env.PROOF_DIR;
      else process.env.PROOF_DIR = previousDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
