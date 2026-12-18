import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { configureSqliteConnection, initTables, setDatabase } from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import {
  completePickByIndex,
  createGroupPick,
  formatGroupTaskPost,
  formatPickerMessage,
  getOpenGroupPickForAdmin,
  placeTaskInGroup,
  resolveGroupChoice,
} from '../../src/taskproof/groupPick';
import { createTaskproofInternalRouter } from '../../src/taskproof/http/internal';
import { saveAwaitingSample, writeAcceptedSample } from '../../src/taskproof/sampleCaption';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function openDb(): Database.Database {
  const db = new Database(':memory:');
  configureSqliteConnection(db);
  initTables(db);
  initTaskproofTables(db);
  return db;
}

const GROUPS = [
  { official_chat_id: 'g_a', zca_group_id: 'z_a', display_name: 'Nhóm A' },
  { official_chat_id: 'g_b', zca_group_id: 'z_b', display_name: 'Nhóm B' },
];

const FIELDS = {
  link: 'https://example.com/share',
  caption: 'Caption here',
  requiredCount: 2,
  deadlineUtcMs: Date.UTC(2026, 8, 19, 11, 0, 0),
};

describe('task-proof 1-1 group picker', () => {
  let db: Database.Database;
  let proofDir: string;

  function prepareSample() {
    saveAwaitingSample({ adminChatId: 'admin_dm', link: FIELDS.link, requiredCount: 2, deadline: 0 });
    writeAcceptedSample('admin_dm', SAMPLE_PNG, FIELDS.caption, 'https://example.com/image');
  }

  beforeEach(() => {
    proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-'));
    vi.stubEnv('PROOF_DIR', proofDir);
    db = openDb();
    setDatabase(db);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(proofDir, { recursive: true, force: true });
    setDatabase(null);
    db.close();
  });

  it('formats picker links and resolves a numeric reply', () => {
    const pick = createGroupPick(
      {
        adminChatId: 'admin_dm',
        fields: FIELDS,
        groups: GROUPS,
        token: 'abc123tokentokenabc123tokentoken',
        now: 1_000,
      },
      db
    );
    const text = formatPickerMessage(pick, 'https://public.example');
    expect(text).toContain('Nhóm A');
    expect(text).toContain('Nhóm B');
    expect(text).toContain('https://public.example/taskproof/pick/abc123tokentokenabc123tokentoken/1');
    expect(text).toContain('https://public.example/taskproof/pick/abc123tokentokenabc123tokentoken/2');
    expect(resolveGroupChoice('2', GROUPS)?.official_chat_id).toBe('g_b');
    expect(resolveGroupChoice('Nhóm A', GROUPS)?.official_chat_id).toBe('g_a');
    expect(resolveGroupChoice('9', GROUPS)).toBeNull();
  });

  it('rolls back task creation if the reference is missing', async () => {
    const pick = createGroupPick({ adminChatId: 'admin_dm', fields: FIELDS, groups: GROUPS }, db);
    const sendMessage = vi.fn();
    const result = await completePickByIndex(pick.token, 1, { sendMessage });
    expect(result.ok).toBe(false);
    expect(db.prepare('SELECT id FROM tasks').all()).toEqual([]);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getOpenGroupPickForAdmin('admin_dm')?.token).toBe(pick.token);
  });

  it('posts the share link into the chosen group', async () => {
    prepareSample();
    const sendMessage = vi.fn().mockResolvedValue({});
    const created = await placeTaskInGroup(FIELDS, GROUPS[0], 'admin_dm', {
      sendMessage,
      insertTask: () => ({
        id: 'uuid-1',
        short_code: 'ABC123',
        official_chat_id: 'g_a',
        zca_group_id: 'z_a',
        required_count: 2,
        deadline: FIELDS.deadlineUtcMs,
        status: 'collecting',
        engine: 'hybrid' as const,
      }),
      ensureListening: async () => ({ status: 200, state: 'listening', raw: {} }),
    });
    expect(created.short_code).toBe('ABC123');
    expect(sendMessage.mock.calls[0][0]).toBe('g_a');
    expect(sendMessage.mock.calls[0][1]).toBe(
      'https://example.com/share\n👍 Thích\n📸 Gửi ảnh bài gốc đã thích.'
    );
    expect(sendMessage.mock.calls[0][1]).toBe(formatGroupTaskPost(created, FIELDS));
    expect(sendMessage.mock.calls[1][0]).toBe('admin_dm');
  });

  it('GET pick URL previews without consuming; POST creates the task', async () => {
    prepareSample();
    db.prepare(
      `INSERT INTO group_id_map (official_chat_id, zca_group_id, display_name, linked_at)
       VALUES ('g_a', 'z_a', 'Nhóm A', 1)`
    ).run();
    const pick = createGroupPick(
      {
        adminChatId: 'admin_dm',
        fields: FIELDS,
        groups: GROUPS,
        token: 'deadbeefdeadbeefdeadbeefdeadbeef',
      },
      db
    );
    const sendMessage = vi.fn().mockResolvedValue({});
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(
      createTaskproofInternalRouter({
        sendMessage,
        ensureListening: async () => ({ status: 200, state: 'listening', raw: {} }),
      })
    );
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const preview = await fetch(
      `http://127.0.0.1:${port}/taskproof/pick/${pick.token}/1`
    );
    const previewHtml = await preview.text();
    expect(preview.status).toBe(200);
    expect(previewHtml).toMatch(/Xác nhận gửi nhiệm vụ/);
    expect(previewHtml).toMatch(/Gửi nhiệm vụ/);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getOpenGroupPickForAdmin('admin_dm', Date.now(), db)?.token).toBe(pick.token);

    const res = await fetch(`http://127.0.0.1:${port}/taskproof/pick/${pick.token}/1`, {
      method: 'POST',
    });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toMatch(/Đã gửi/i);
    expect(html).toMatch(/ABC123|Nhiệm vụ|[A-Z0-9]{6}/);
    expect(sendMessage.mock.calls[0][0]).toBe('g_a');
    expect(sendMessage.mock.calls[0][1]).toContain('https://example.com/share');
    expect(getOpenGroupPickForAdmin('admin_dm', Date.now(), db)).toBeNull();

    const again = await fetch(`http://127.0.0.1:${port}/taskproof/pick/${pick.token}/1`, {
      method: 'POST',
    });
    expect(again.status).toBe(409);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('completePickByIndex rejects a stale index', async () => {
    const pick = createGroupPick(
      {
        adminChatId: 'admin_dm',
        fields: FIELDS,
        groups: GROUPS,
        now: 1_000,
      },
      db
    );
    const result = await completePickByIndex(
      pick.token,
      9,
      { sendMessage: async () => ({}) },
      1_500,
      db
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(400);
  });
});
