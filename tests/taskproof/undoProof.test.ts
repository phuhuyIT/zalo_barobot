import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initTables } from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { undoCollectedProof, undoMemberAction } from '../../src/taskproof/records/undoProof';
import { getTaskProgressDetail } from '../../src/taskproof/records/taskProgress';
import { countDistinctSubmitters } from '../../src/taskproof/records/lifecycle';

function openDb(): Database.Database {
  const db = new Database(':memory:');
  initTables(db);
  initTaskproofTables(db);
  return db;
}

describe('undo a collected proof action', () => {
  it('clears one wrong action and keeps the image while the task is open', () => {
    const db = openDb();
    db.prepare(
      `INSERT INTO tasks (
         id, short_code, official_chat_id, link, reference_text, required_count,
         deadline, status, created_at, engine, required_actions
       ) VALUES ('t1', 'ABC123', 'off', 'https://x', 'cap', 1, 100, 'collecting', 1, 'hybrid', ?)`
    ).run(JSON.stringify(['like', 'cmt']));
    db.prepare(
      `INSERT INTO task_member_progress (
         task_id, uid_from, display_name, has_liked, has_commented, has_shared,
         is_completed, updated_at, completed_at
       ) VALUES ('t1', 'u1', 'An', 1, 1, 0, 1, 10, 10)`
    ).run();
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
         proof_origin, detected_like, detected_cmt, detected_share, verdict
       ) VALUES ('like-shot', 't1', 'u1', 'An', 'https://img', '/tmp/a.jpg', 1, 1, 'group', 1, 0, 0, 'PASS')`
    ).run();
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
         proof_origin, detected_like, detected_cmt, detected_share, verdict
       ) VALUES ('cmt-shot', 't1', 'u1', 'An', 'https://img', '/tmp/b.jpg', 1, 2, 'group', 0, 1, 0, 'PASS')`
    ).run();

    const undone = undoCollectedProof(db, 't1', 'like-shot', 'like');
    expect(undone.ok).toBe(true);
    const likeShot = db
      .prepare(`SELECT detected_like, verdict, stored_path FROM submissions WHERE id = 'like-shot'`)
      .get() as { detected_like: number; verdict: string; stored_path: string | null };
    expect(likeShot).toEqual({ detected_like: 0, verdict: 'UNDO', stored_path: null });
    const progress = db
      .prepare(`SELECT has_liked, has_commented, is_completed FROM task_member_progress WHERE uid_from = 'u1'`)
      .get() as { has_liked: number; has_commented: number; is_completed: number };
    expect(progress).toEqual({ has_liked: 0, has_commented: 1, is_completed: 0 });

    const detail = getTaskProgressDetail('t1', db);
    const member = detail?.members.find((row) => row.user_id === 'u1');
    expect(member?.status).toBe('partial');
    expect(member?.missing_actions).toEqual(['like']);
    expect(member?.proofs.map((proof) => proof.id)).toEqual(['cmt-shot']);

    db.prepare(`UPDATE tasks SET status = 'completed' WHERE id = 't1'`).run();
    expect(getTaskProgressDetail('t1', db)?.members[0].proofs).toEqual([]);
    expect(undoCollectedProof(db, 't1', 'cmt-shot', 'cmt').ok).toBe(false);
    db.close();
  });

  it('drops a sift proof from the count and from the open-task list', () => {
    const db = openDb();
    db.prepare(
      `INSERT INTO tasks (
         id, short_code, official_chat_id, link, reference_text, required_count,
         deadline, status, created_at, engine
       ) VALUES ('t1', 'ABC123', 'off', 'https://x', 'cap', 1, 100, 'collecting', 1, 'sift')`
    ).run();
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, match_score, created_at, proof_origin
       ) VALUES ('shot', 't1', 'u1', 'An', 'https://img', 1, 1, 'group')`
    ).run();
    expect(countDistinctSubmitters(db, 't1')).toBe(1);
    expect(undoCollectedProof(db, 't1', 'shot', 'submit').ok).toBe(true);
    expect(countDistinctSubmitters(db, 't1')).toBe(0);
    const row = db.prepare(`SELECT verdict FROM submissions WHERE id = 'shot'`).get() as { verdict: string };
    expect(row.verdict).toBe('UNDO');
    const detail = getTaskProgressDetail('t1', db);
    expect(detail?.members[0].status).toBe('missing');
    expect(detail?.members[0].proofs).toEqual([]);
    db.close();
  });

  it('deletes the jpeg once that image no longer credits an action', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-undo-'));
    const previous = process.env.PROOF_DIR;
    process.env.PROOF_DIR = dir;
    const db = openDb();
    try {
      db.prepare(
        `INSERT INTO tasks (
           id, short_code, official_chat_id, link, reference_text, required_count,
           deadline, status, created_at, engine, required_actions
         ) VALUES ('t1', 'ABC123', 'off', 'https://x', 'cap', 1, 100, 'collecting', 1, 'hybrid', ?)`
      ).run(JSON.stringify(['like', 'cmt']));
      db.prepare(
        `INSERT INTO task_member_progress (
           task_id, uid_from, display_name, has_liked, has_commented, has_shared,
           is_completed, updated_at, completed_at
         ) VALUES ('t1', 'u1', 'An', 1, 1, 0, 1, 10, 10)`
      ).run();
      const likeFile = path.join(dir, 't1', 'like-shot.jpg');
      const bothFile = path.join(dir, 't1', 'both-shot.jpg');
      fs.mkdirSync(path.dirname(likeFile), { recursive: true });
      fs.writeFileSync(likeFile, Buffer.from([0xff, 0xd8, 0xff]));
      fs.writeFileSync(bothFile, Buffer.from([0xff, 0xd8, 0xff]));
      const insert = db.prepare(
        `INSERT INTO submissions (
           id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
           proof_origin, detected_like, detected_cmt, detected_share, verdict
         ) VALUES (?, 't1', 'u1', 'An', 'https://img', ?, 1, ?, 'group', ?, ?, 0, 'PASS')`
      );
      insert.run('like-shot', likeFile, 1, 1, 0);
      insert.run('both-shot', bothFile, 2, 1, 1);

      expect(undoCollectedProof(db, 't1', 'like-shot', 'like').ok).toBe(true);
      expect(fs.existsSync(likeFile)).toBe(false);
      expect(undoCollectedProof(db, 't1', 'both-shot', 'like').ok).toBe(true);
      expect(fs.existsSync(bothFile)).toBe(true);
      const kept = db
        .prepare(`SELECT detected_cmt, stored_path, verdict FROM submissions WHERE id = 'both-shot'`)
        .get() as { detected_cmt: number; stored_path: string; verdict: string };
      expect(kept).toEqual({ detected_cmt: 1, stored_path: bothFile, verdict: 'PASS' });
      const detail = getTaskProgressDetail('t1', db);
      expect(detail?.members[0].proofs.map((proof) => proof.id)).toEqual(['both-shot']);
    } finally {
      db.close();
      if (previous === undefined) delete process.env.PROOF_DIR;
      else process.env.PROOF_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the action done until every crediting image is undone', () => {
    const db = openDb();
    db.prepare(
      `INSERT INTO tasks (
         id, short_code, official_chat_id, link, reference_text, required_count,
         deadline, status, created_at, engine, required_actions
       ) VALUES ('t1', 'ABC123', 'off', 'https://x', 'cap', 1, 100, 'collecting', 1, 'hybrid', ?)`
    ).run(JSON.stringify(['like', 'cmt']));
    db.prepare(
      `INSERT INTO task_member_progress (
         task_id, uid_from, display_name, has_liked, has_commented, has_shared,
         is_completed, updated_at, completed_at
       ) VALUES ('t1', 'u1_0', 'An', 1, 1, 0, 1, 10, 10)`
    ).run();
    const insert = db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, match_score, created_at,
         proof_origin, detected_like, detected_cmt, detected_share, verdict
       ) VALUES (?, 't1', 'u1', 'An', 'https://img', 1, ?, 'group', 1, 1, 0, 'PASS')`
    );
    insert.run('shot-a', 1);
    insert.run('shot-b', 2);

    expect(undoMemberAction(db, 't1', 'u1_0', 'like').ok).toBe(true);
    const afterFirst = db
      .prepare(`SELECT has_liked, has_commented, is_completed FROM task_member_progress WHERE uid_from = 'u1_0'`)
      .get() as { has_liked: number; has_commented: number; is_completed: number };
    expect(afterFirst).toEqual({ has_liked: 1, has_commented: 1, is_completed: 1 });
    const flags = db
      .prepare(`SELECT id, detected_like FROM submissions ORDER BY created_at DESC`)
      .all() as Array<{ id: string; detected_like: number }>;
    expect(flags).toEqual([
      { id: 'shot-b', detected_like: 0 },
      { id: 'shot-a', detected_like: 1 },
    ]);

    expect(undoMemberAction(db, 't1', 'u1_0', 'like').ok).toBe(true);
    const afterSecond = db
      .prepare(`SELECT has_liked, has_commented, is_completed FROM task_member_progress WHERE uid_from = 'u1_0'`)
      .get() as { has_liked: number; has_commented: number; is_completed: number };
    expect(afterSecond).toEqual({ has_liked: 0, has_commented: 1, is_completed: 0 });
    const detail = getTaskProgressDetail('t1', db);
    const member = detail?.members.find((row) => row.display_name === 'An');
    expect(member?.done_actions).toEqual(['cmt']);
    expect(member?.proofs.filter((proof) => proof.detected_cmt)).toHaveLength(2);
    expect(undoMemberAction(db, 't1', 'u1_0', 'drop').ok).toBe(false);
    db.close();
  });

  it('drops every credit on one image and keeps the same action on another image', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-drop-'));
    const previous = process.env.PROOF_DIR;
    process.env.PROOF_DIR = dir;
    const db = openDb();
    try {
      db.prepare(
        `INSERT INTO tasks (
           id, short_code, official_chat_id, link, reference_text, required_count,
           deadline, status, created_at, engine, required_actions
         ) VALUES ('t1', 'ABC123', 'off', 'https://x', 'cap', 1, 100, 'collecting', 1, 'hybrid', ?)`
      ).run(JSON.stringify(['like', 'cmt']));
      db.prepare(
        `INSERT INTO task_member_progress (
           task_id, uid_from, display_name, has_liked, has_commented, has_shared,
           is_completed, updated_at, completed_at
         ) VALUES ('t1', 'u1', 'An', 1, 1, 0, 1, 10, 10)`
      ).run();
      const bothFile = path.join(dir, 't1', 'both-shot.jpg');
      const likeFile = path.join(dir, 't1', 'like-shot.jpg');
      fs.mkdirSync(path.dirname(bothFile), { recursive: true });
      fs.writeFileSync(bothFile, Buffer.from([0xff, 0xd8, 0xff]));
      fs.writeFileSync(likeFile, Buffer.from([0xff, 0xd8, 0xff]));
      db.prepare(
        `INSERT INTO submissions (
           id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
           proof_origin, detected_like, detected_cmt, detected_share, verdict
         ) VALUES ('both-shot', 't1', 'u1', 'An', 'https://img', ?, 1, 1, 'group', 1, 1, 0, 'PASS')`
      ).run(bothFile);
      db.prepare(
        `INSERT INTO submissions (
           id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at,
           proof_origin, detected_like, detected_cmt, detected_share, verdict
         ) VALUES ('like-shot', 't1', 'u1', 'An', 'https://img', ?, 1, 2, 'group', 1, 0, 0, 'PASS')`
      ).run(likeFile);

      expect(undoCollectedProof(db, 't1', 'both-shot', 'drop').ok).toBe(true);
      expect(fs.existsSync(bothFile)).toBe(false);
      const dropped = db
        .prepare(`SELECT verdict, stored_path, detected_like, detected_cmt FROM submissions WHERE id = 'both-shot'`)
        .get() as { verdict: string; stored_path: string | null; detected_like: number; detected_cmt: number };
      expect(dropped).toEqual({ verdict: 'UNDO', stored_path: null, detected_like: 0, detected_cmt: 0 });
      const progress = db
        .prepare(`SELECT has_liked, has_commented, is_completed FROM task_member_progress WHERE uid_from = 'u1'`)
        .get() as { has_liked: number; has_commented: number; is_completed: number };
      expect(progress).toEqual({ has_liked: 1, has_commented: 0, is_completed: 0 });
      expect(getTaskProgressDetail('t1', db)?.members[0].proofs.map((proof) => proof.id)).toEqual(['like-shot']);
      expect(fs.existsSync(likeFile)).toBe(true);
    } finally {
      db.close();
      if (previous === undefined) delete process.env.PROOF_DIR;
      else process.env.PROOF_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
