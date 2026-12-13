import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { configureSqliteConnection, initTables } from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { setTaskproofSetting } from '../../src/taskproof/records/settings';
import { ingestAdminProof } from '../../src/taskproof/worker/hybridIngest';
import { ProofAnalysis } from '../../src/taskproof/worker/geminiVerifier';
import { WorkerRuntime } from '../../src/taskproof/worker/runtime';
import { ZcaLoginPort } from '../../src/taskproof/worker/zcaAdapter';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function likeAnalysis(overrides: Partial<ProofAnalysis> = {}): ProofAnalysis {
  return {
    is_facebook_ui: true,
    is_same_post: true,
    has_liked: true,
    has_commented: false,
    has_shared: false,
    confidence: 0.91,
    reject_reason: '',
    ...overrides,
  };
}

function openDb(): Database.Database {
  const db = new Database(':memory:');
  configureSqliteConnection(db);
  initTables(db);
  initTaskproofTables(db);
  return db;
}

function seedTask(
  db: Database.Database,
  proofDir: string,
  opts: { required?: number; actions?: string; status?: string; engine?: string } = {}
): void {
  const samplePath = path.join(proofDir, 'task-1', 'sample.jpg');
  fs.mkdirSync(path.dirname(samplePath), { recursive: true });
  fs.writeFileSync(samplePath, PNG);
  db.prepare(
    `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
      link, reference_text, required_count, deadline, status, created_at, engine,
      required_actions, post_type, sample_stored_path)
     VALUES ('task-1', 'ADD100', 'off', 'zgr-1', 'https://x', 'caption', ?, 999999, ?, 10, ?, ?, 'image', ?)`
  ).run(
    opts.required ?? 4,
    opts.status ?? 'collecting',
    opts.engine ?? 'hybrid',
    opts.actions ?? '["like"]',
    samplePath
  );
}

describe('admin proof upload', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function proofDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-admin-'));
    dirs.push(dir);
    return dir;
  }

  it('records a Gemini pass for a member with no earlier photo and does not mention the group', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir, { actions: '["like","cmt"]' });
    const mention = vi.fn();
    const analyze = vi.fn(async () => likeAnalysis());
    const result = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u1', displayName: 'Lan', image: PNG },
      { now: () => 500, proofDir: dir, newId: () => 'sub-1', analyzeProof: analyze, sendGroupMention: mention }
    );

    expect(result).toMatchObject({
      outcome: 'recorded',
      taskId: 'task-1',
      submissionId: 'sub-1',
      closed: false,
    });
    expect(mention).not.toHaveBeenCalled();
    expect((db.prepare(`SELECT COUNT(*) AS n FROM processed_messages`).get() as { n: number }).n).toBe(0);
    const row = db.prepare(`SELECT image_url, detected_like, verdict FROM submissions WHERE id = 'sub-1'`).get() as {
      image_url: string;
      detected_like: number;
      verdict: string;
    };
    expect(row).toEqual({ image_url: 'admin-upload', detected_like: 1, verdict: 'PASS' });
    expect(fs.existsSync(path.join(dir, 'task-1', 'sub-1.jpg'))).toBe(true);
    const progress = db.prepare(`SELECT has_liked, is_completed FROM task_member_progress WHERE uid_from = 'u1'`).get() as {
      has_liked: number;
      is_completed: number;
    };
    expect(progress).toEqual({ has_liked: 1, is_completed: 0 });
    db.close();
  });

  it('drops a photo that adds no missing action and stays quiet in the group', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir);
    db.prepare(
      `INSERT INTO task_member_progress
         (task_id, uid_from, display_name, has_liked, has_commented, has_shared, is_completed, updated_at)
       VALUES ('task-1', 'u1', 'Lan', 1, 0, 0, 0, 1)`
    ).run();
    const mention = vi.fn();
    const result = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u1', displayName: 'Lan', image: PNG },
      {
        proofDir: dir,
        analyzeProof: async () => likeAnalysis(),
        sendGroupMention: mention,
      }
    );
    expect(result).toEqual({ outcome: 'discarded', reason: 'no_new_action' });
    expect(mention).not.toHaveBeenCalled();
    expect((db.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE proof_origin = 'group'`).get() as { n: number }).n).toBe(0);
    db.close();
  });

  it('does not call Gemini when the member is already done', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir);
    db.prepare(
      `INSERT INTO task_member_progress
         (task_id, uid_from, display_name, has_liked, has_commented, has_shared, is_completed, updated_at, completed_at)
       VALUES ('task-1', 'u1', 'Lan', 1, 0, 0, 1, 1, 1)`
    ).run();
    const analyze = vi.fn();
    const result = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u1', image: PNG },
      { proofDir: dir, analyzeProof: analyze }
    );
    expect(result).toEqual({ outcome: 'skipped', reason: 'member_completed' });
    expect(analyze).not.toHaveBeenCalled();
    db.close();
  });

  it('rejects a repeat of the same pixels and a photo that is not the post', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir, { actions: '["like","cmt"]' });
    const analyze = vi.fn(async () => likeAnalysis());
    const deps = { proofDir: dir, newId: () => 'sub-1', analyzeProof: analyze, now: () => 500 };
    const first = await ingestAdminProof(db, { taskId: 'task-1', uidFrom: 'u1', image: PNG }, deps);
    expect(first.outcome).toBe('recorded');
    const dup = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u1', image: PNG },
      { ...deps, newId: () => 'sub-2' }
    );
    expect(dup).toEqual({ outcome: 'skipped', reason: 'already_submitted' });
    expect(analyze).toHaveBeenCalledOnce();

    const other = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u2', image: PNG },
      { ...deps, newId: () => 'sub-3', analyzeProof: async () => likeAnalysis({ is_same_post: false }) }
    );
    expect(other).toEqual({ outcome: 'discarded', reason: 'below_threshold' });
    db.close();
  });

  it('closes the task when the new photo fills the quota, without a group mention', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir, { required: 1 });
    const mention = vi.fn();
    const kickReport = vi.fn().mockResolvedValue(undefined);
    const result = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u1', displayName: 'Lan', image: PNG },
      {
        proofDir: dir,
        newId: () => 'sub-1',
        analyzeProof: async () => likeAnalysis(),
        sendGroupMention: mention,
        kickReport,
      }
    );
    expect(result).toMatchObject({ outcome: 'recorded', closed: true });
    expect(mention).not.toHaveBeenCalled();
    expect(kickReport).toHaveBeenCalledWith('task-1');
    const task = db.prepare(`SELECT status FROM tasks WHERE id = 'task-1'`).get() as { status: string };
    expect(task.status).toBe('completed');
    db.close();
  });

  it('skips excluded members and tasks that are not open hybrid work', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir);
    setTaskproofSetting('remind_exclude_uids', ['u9'], db);
    const excluded = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u9', image: PNG },
      { proofDir: dir, analyzeProof: async () => likeAnalysis() }
    );
    expect(excluded).toEqual({ outcome: 'skipped', reason: 'excluded_sender' });

    db.prepare(`UPDATE tasks SET engine = 'sift' WHERE id = 'task-1'`).run();
    const sift = await ingestAdminProof(
      db,
      { taskId: 'task-1', uidFrom: 'u1', image: PNG },
      { proofDir: dir, analyzeProof: async () => likeAnalysis() }
    );
    expect(sift).toEqual({ outcome: 'skipped', reason: 'not_hybrid' });
    db.close();
  });

  it('queues the photo on the worker runtime', async () => {
    const db = openDb();
    const dir = proofDir();
    seedTask(db, dir);
    const runtime = new WorkerRuntime({
      db,
      loginPort: { login: async () => undefined } as ZcaLoginPort,
      analyzeProof: async () => likeAnalysis(),
      getProofDir: () => dir,
      now: () => 800,
    });
    const result = await runtime.submitAdminProof({
      taskId: 'task-1',
      uidFrom: 'u1',
      displayName: 'Lan',
      image: PNG,
    });
    expect(result.outcome).toBe('recorded');
    expect((db.prepare(`SELECT image_url FROM submissions WHERE proof_origin = 'group'`).get() as { image_url: string }).image_url).toBe(
      'admin-upload'
    );
    db.close();
  });
});
