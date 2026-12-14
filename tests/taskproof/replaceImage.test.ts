import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Server } from 'http';
import { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { initTables, setDatabase } from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { getTaskProgressDetail } from '../../src/taskproof/records/taskProgress';
import { replaceSubmissionImage, replaceTaskSampleImage } from '../../src/taskproof/records/replaceImage';
import { taskproofWebRouter } from '../../src/taskproof/http/webApi';
import { postEvictSample } from '../../src/taskproof/http/workerClient';
import { sniffImageKind } from '../../src/taskproof/imageKind';

vi.mock('../../src/taskproof/http/workerClient', () => ({
  postEnsureListening: vi.fn(),
  postMaybeStop: vi.fn(),
  postRefreshMembers: vi.fn(),
  postEngineMode: vi.fn(),
  postEvictSample: vi.fn().mockResolvedValue({ status: 200, json: { success: true } }),
  postAdminProof: vi.fn(),
}));

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function openDb(): Database.Database {
  const db = new Database(':memory:');
  initTables(db);
  initTaskproofTables(db);
  setDatabase(db);
  return db;
}

function insertTask(db: Database.Database, status = 'collecting'): void {
  db.prepare(
    `INSERT INTO tasks (
       id, short_code, official_chat_id, link, reference_text, required_count,
       deadline, status, created_at, engine, required_actions
     ) VALUES ('task-1', 'ABC123', 'off', 'https://x', 'cap', 1, 100, ?, 1, 'hybrid', ?)`
  ).run(status, JSON.stringify(['like', 'cmt']));
}

describe('replace task images from the dashboard', () => {
  let proofDir = '';
  const previousProofDir = process.env.PROOF_DIR;

  beforeEach(() => {
    proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-replace-'));
    process.env.PROOF_DIR = proofDir;
    vi.mocked(postEvictSample).mockClear();
    vi.mocked(postEvictSample).mockResolvedValue({ status: 200, json: { success: true } });
  });

  afterEach(() => {
    setDatabase(null);
    if (previousProofDir === undefined) delete process.env.PROOF_DIR;
    else process.env.PROOF_DIR = previousProofDir;
    fs.rmSync(proofDir, { recursive: true, force: true });
  });

  it('stores a new sample jpeg and points the admin sample row at it', async () => {
    const db = openDb();
    insertTask(db);
    const oldSample = path.join(proofDir, 'task-1', 'old-sample.jpg');
    fs.mkdirSync(path.dirname(oldSample), { recursive: true });
    fs.writeFileSync(oldSample, Buffer.from('old'));
    db.prepare(`UPDATE tasks SET sample_stored_path = ?, sample_meta = ? WHERE id = 'task-1'`).run(
      oldSample,
      JSON.stringify({ page_name: 'Old Page', caption_excerpt: 'Old caption', is_video_post: false })
    );
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at, proof_origin
       ) VALUES ('sample-row', 'task-1', 'admin', 'Admin', 'sample://admin', ?, 1, 1, 'sample')`
    ).run(oldSample);

    const replaced = await replaceTaskSampleImage(db, 'task-1', PNG);
    expect(replaced).toEqual({ ok: true });
    const task = db.prepare(`SELECT sample_stored_path, sample_meta FROM tasks WHERE id = 'task-1'`).get() as {
      sample_stored_path: string;
      sample_meta: string | null;
    };
    expect(task.sample_stored_path).toBe(path.join(proofDir, 'task-1', 'sample.jpg'));
    expect(task.sample_meta).toBeNull();
    expect(sniffImageKind(fs.readFileSync(task.sample_stored_path))).toBe('jpeg');
    const sampleRow = db.prepare(`SELECT stored_path FROM submissions WHERE id = 'sample-row'`).get() as {
      stored_path: string;
    };
    expect(sampleRow.stored_path).toBe(task.sample_stored_path);
    expect(getTaskProgressDetail('task-1', db)?.task.has_sample).toBe(true);
    db.close();
  });

  it('refuses a closed task and a non-image', async () => {
    const db = openDb();
    insertTask(db, 'completed');
    expect(await replaceTaskSampleImage(db, 'task-1', PNG)).toMatchObject({ ok: false, status: 409 });
    db.prepare(`UPDATE tasks SET status = 'collecting' WHERE id = 'task-1'`).run();
    expect(await replaceTaskSampleImage(db, 'task-1', Buffer.from('GIF89a not an image'))).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(fs.existsSync(path.join(proofDir, 'task-1', 'sample.jpg'))).toBe(false);
    db.close();
  });

  it('replaces a collected proof without clearing its credits', async () => {
    const db = openDb();
    insertTask(db);
    const outside = path.join(os.tmpdir(), `outside-${process.pid}.jpg`);
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
         proof_origin, detected_like, detected_cmt, detected_share, verdict, phash
       ) VALUES ('shot-1', 'task-1', 'u1', 'An', 'https://img', ?, 1, 1, 'group', 1, 0, 0, 'PASS', 'aaaaaaaaaaaaaaaa')`
    ).run(outside);

    const replaced = await replaceSubmissionImage(db, 'task-1', 'shot-1', PNG);
    expect(replaced).toEqual({ ok: true });
    const row = db
      .prepare(`SELECT stored_path, detected_like, detected_cmt, verdict, phash FROM submissions WHERE id = 'shot-1'`)
      .get() as {
      stored_path: string;
      detected_like: number;
      detected_cmt: number;
      verdict: string;
      phash: string;
    };
    expect(row.detected_like).toBe(1);
    expect(row.detected_cmt).toBe(0);
    expect(row.verdict).toBe('PASS');
    expect(row.phash).not.toBe('aaaaaaaaaaaaaaaa');
    expect(row.stored_path.startsWith(path.join(proofDir, 'task-1'))).toBe(true);
    expect(sniffImageKind(fs.readFileSync(row.stored_path))).toBe('jpeg');
    expect(fs.existsSync(outside)).toBe(false);

    db.prepare(`UPDATE submissions SET verdict = 'UNDO' WHERE id = 'shot-1'`).run();
    expect(await replaceSubmissionImage(db, 'task-1', 'shot-1', PNG)).toMatchObject({ ok: false, status: 404 });
    db.close();
  });

  it('serves the replaced sample and proof over the dashboard API', async () => {
    const db = openDb();
    insertTask(db);
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
         proof_origin, detected_like, verdict
       ) VALUES ('shot-1', 'task-1', 'u1', 'An', 'https://img', '/tmp/missing.jpg', 1, 1, 'group', 1, 'PASS')`
    ).run();

    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(taskproofWebRouter);
    const server = await new Promise<Server>((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const body = JSON.stringify({ image: PNG.toString('base64') });

    const sample = await fetch(`${base}/api/taskproof/tasks/ABC123/sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(sample.status).toBe(200);
    const sampleJson = await sample.json();
    expect(sampleJson.success).toBe(true);
    expect(sampleJson.cache_cleared).toBe(true);
    expect(sampleJson.task.has_sample).toBe(true);
    expect(postEvictSample).toHaveBeenCalledWith('task-1');

    const sampleFile = await fetch(`${base}/api/taskproof/tasks/ABC123/sample`);
    expect(sampleFile.status).toBe(200);
    expect(sampleFile.headers.get('cache-control')).toBe('private, no-store');
    expect(sniffImageKind(Buffer.from(await sampleFile.arrayBuffer()))).toBe('jpeg');

    const proof = await fetch(`${base}/api/taskproof/tasks/abc123/proofs/shot-1/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(proof.status).toBe(200);
    const proofJson = await proof.json();
    expect(proofJson.members.some((member: { proofs: Array<{ id: string }> }) =>
      member.proofs.some((item) => item.id === 'shot-1')
    )).toBe(true);

    const proofFile = await fetch(`${base}/api/taskproof/tasks/ABC123/proofs/shot-1`);
    expect(proofFile.status).toBe(200);
    expect(sniffImageKind(Buffer.from(await proofFile.arrayBuffer()))).toBe('jpeg');

    vi.mocked(postEvictSample).mockRejectedValueOnce(new Error('worker down'));
    const again = await fetch(`${base}/api/taskproof/tasks/ABC123/sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(again.status).toBe(200);
    expect((await again.json()).cache_cleared).toBe(false);

    const missing = await fetch(`${base}/api/taskproof/tasks/ABC123/sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: 'not-base64' }),
    });
    expect(missing.status).toBe(400);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });
});
