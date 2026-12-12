import { describe, it, expect } from 'vitest';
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
      .prepare(`SELECT detected_like, verdict FROM submissions WHERE id = 'like-shot'`)
      .get() as { detected_like: number; verdict: string };
    expect(likeShot).toEqual({ detected_like: 0, verdict: 'PASS' });
    const progress = db
      .prepare(`SELECT has_liked, has_commented, is_completed FROM task_member_progress WHERE uid_from = 'u1'`)
      .get() as { has_liked: number; has_commented: number; is_completed: number };
    expect(progress).toEqual({ has_liked: 0, has_commented: 1, is_completed: 0 });

    const detail = getTaskProgressDetail('t1', db);
    const member = detail?.members.find((row) => row.user_id === 'u1');
    expect(member?.status).toBe('partial');
    expect(member?.missing_actions).toEqual(['like']);
    expect(member?.proofs).toHaveLength(2);
    expect(member?.proofs[0].detected_like).toBe(false);

    db.prepare(`UPDATE tasks SET status = 'completed' WHERE id = 't1'`).run();
    expect(getTaskProgressDetail('t1', db)?.members[0].proofs).toEqual([]);
    expect(undoCollectedProof(db, 't1', 'cmt-shot', 'cmt').ok).toBe(false);
    db.close();
  });

  it('drops a sift proof from the count without deleting the row', () => {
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
    expect(detail?.members[0].proofs[0].counted).toBe(false);
    db.close();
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
    db.close();
  });
});
