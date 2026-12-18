import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { configureSqliteConnection, initTables } from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import {
  formatAdminReportedNotice,
  kickTaskCompletionReport,
  listSubmissionsForTask,
  listUnreportedCompletedTasks,
  reportUnreportedCompletedTasks,
  resetReportInFlightForTests,
} from '../../src/taskproof/records/report';
import { completeTask } from '../../src/taskproof/records/lifecycle';

function openDb(): Database.Database {
  const db = new Database(':memory:');
  configureSqliteConnection(db);
  initTables(db);
  initTaskproofTables(db);
  return db;
}

function insertTask(
  db: Database.Database,
  opts: {
    id: string;
    code: string;
    status?: string;
    reportedAt?: number | null;
    official?: string;
  }
): void {
  db.prepare(
    `INSERT INTO tasks (id, short_code, official_chat_id, zca_group_id,
      link, reference_text, required_count, deadline, status, created_at, remind_count, reported_at)
     VALUES (?, ?, ?, 'zca-1', 'https://post.example/a', 'Caption demo', 2, 1, ?, 1, 0, ?)`
  ).run(
    opts.id,
    opts.code,
    opts.official || 'off_group',
    opts.status || 'completed',
    opts.reportedAt === undefined ? null : opts.reportedAt
  );
}

function insertSub(
  db: Database.Database,
  opts: { id: string; taskId: string; uid: string; name: string; storedPath: string; imageUrl?: string }
): void {
  db.prepare(
    `INSERT INTO submissions (id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0.91, 1)`
  ).run(opts.id, opts.taskId, opts.uid, opts.name, opts.imageUrl || 'https://cdn.example/img.jpg', opts.storedPath);
}

describe('T6 completion report (multi-image zca-js album)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    resetReportInFlightForTests();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends multiple proof images in 1 album call to normalized admin_zca_uid and notifies official admin DM', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't-multi');
    fs.mkdirSync(taskDir, { recursive: true });

    insertTask(db, { id: 't-multi', code: 'MUL001', official: 'off_group' });
    for (let i = 1; i <= 3; i += 1) {
      const p = path.join(taskDir, `s${i}.jpg`);
      const buf = await sharp({
        create: {
          width: 400,
          height: 700,
          channels: 3,
          background: { r: 40 * i, g: 100, b: 220 - 30 * i },
        },
      })
        .jpeg()
        .toBuffer();
      fs.writeFileSync(p, buf);
      insertSub(db, {
        id: `sm${i}`,
        taskId: 't-multi',
        uid: `u${i}`,
        name: `User ${i}`,
        storedPath: p,
        imageUrl: `https://cdn.example/s${i}.jpg`,
      });
    }

    const sendReportAlbum = vi.fn().mockResolvedValue({
      ok: true,
      photosSent: 3,
      photosSkipped: 0,
      batches: 1,
    });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 2026,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '99887766_0',
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      taskId: 't-multi',
      shortCode: 'MUL001',
      reported: true,
      photosSent: 3,
      photosSkipped: 0,
      destination: 'admin_zca_dm',
    });
    expect(sendReportAlbum).toHaveBeenCalledTimes(1);
    expect(sendReportAlbum).toHaveBeenCalledWith({
      taskId: 't-multi',
      userId: '99887766',
      submissions: expect.arrayContaining([
        expect.objectContaining({ id: 'sm1' }),
        expect.objectContaining({ id: 'sm2' }),
        expect.objectContaining({ id: 'sm3' }),
      ]),
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', 'Đã báo cáo task MUL001.');
    expect(sendMessage.mock.calls.some((call) => call[0] === 'off_group' || call[0] === 'report_group')).toBe(
      false
    );

    const row = db
      .prepare(`SELECT reported_at, status FROM tasks WHERE id = 't-multi'`)
      .get() as { reported_at: number; status: string };
    expect(row.status).toBe('completed');
    expect(row.reported_at).toBe(2026);
    expect(fs.existsSync(taskDir)).toBe(false);
    db.close();
  });

  it('records partial skips returned by the worker while still marking reported', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't-partial');
    fs.mkdirSync(taskDir, { recursive: true });

    insertTask(db, { id: 't-partial', code: 'PRT001' });
    insertSub(db, { id: 'dead1', taskId: 't-partial', uid: 'u1', name: 'A', storedPath: path.join(taskDir, 'missing.jpg') });
    insertSub(db, { id: 'ok2', taskId: 't-partial', uid: 'u2', name: 'B', storedPath: path.join(taskDir, 's2.jpg') });

    const sendReportAlbum = vi.fn().mockResolvedValue({
      ok: true,
      photosSent: 1,
      photosSkipped: 1,
      batches: 1,
    });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 999,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '555',
    });

    expect(results[0]).toMatchObject({
      reported: true,
      photosSent: 1,
      photosSkipped: 1,
      destination: 'admin_zca_dm',
    });
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', 'Đã báo cáo task PRT001.');
    expect(fs.existsSync(taskDir)).toBe(false);
    db.close();
  });

  it('leaves proofs on disk and reported_at null when sendReportAlbum fails or rejects', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't-retry');
    fs.mkdirSync(taskDir, { recursive: true });

    insertTask(db, { id: 't-retry', code: 'RTY001' });
    const p1 = path.join(taskDir, 's1.jpg');
    fs.writeFileSync(p1, Buffer.from('img1'));
    insertSub(db, { id: 'sr1', taskId: 't-retry', uid: 'u1', name: 'One', storedPath: p1 });
    insertSub(db, { id: 'sr2', taskId: 't-retry', uid: 'u2', name: 'Two', storedPath: p1 });

    const sendReportAlbum = vi.fn().mockRejectedValue(new Error('worker offline'));
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 88,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '555',
    });

    expect(results[0].reported).toBe(false);
    expect(results[0].destination).toBeNull();
    expect(results[0].error).toBe('worker offline');
    expect(sendReportAlbum).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();

    const row = db.prepare(`SELECT reported_at FROM tasks WHERE id = 't-retry'`).get() as {
      reported_at: number | null;
    };
    expect(row.reported_at).toBeNull();
    expect(fs.existsSync(p1)).toBe(true);
    db.close();
  });

  it('does not report when admin_zca_uid is empty for tasks with submissions', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    insertTask(db, { id: 't-nozca', code: 'NOZCA1', official: 'off_group' });
    insertSub(db, {
      id: 's-nozca',
      taskId: 't-nozca',
      uid: 'u1',
      name: 'A',
      storedPath: path.join(proofRoot, 'missing.jpg'),
      imageUrl: 'https://cdn.example/a.jpg',
    });
    const sendReportAlbum = vi.fn();
    const sendMessage = vi.fn();
    const results = await reportUnreportedCompletedTasks(db, {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 11,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '  ',
    });
    expect(results[0].reported).toBe(false);
    expect(results[0].destination).toBeNull();
    expect(results[0].error).toBe('no admin zca uid');
    expect(sendReportAlbum).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    const row = db.prepare(`SELECT reported_at FROM tasks WHERE id = 't-nozca'`).get() as {
      reported_at: number | null;
    };
    expect(row.reported_at).toBeNull();
    db.close();
  });

  it('still reports a 0-submission /dong task to admin_official_chat_id and fails if admin_official_chat_id is empty', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    insertTask(db, { id: 't-empty-fail', code: 'EMP001' });

    const sendReportAlbum = vi.fn();
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const missingChat = await reportUnreportedCompletedTasks(db, {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 12,
      getAdminChatId: () => '  ',
      getAdminZcaUid: () => '555',
    });
    expect(missingChat[0]).toMatchObject({
      taskId: 't-empty-fail',
      reported: false,
      destination: null,
      error: 'no admin chat id',
    });
    expect(sendMessage).not.toHaveBeenCalled();

    sendMessage.mockRejectedValueOnce(new Error('offline'));
    const failed = await reportUnreportedCompletedTasks(db, {
      sendMessage, proofDir: proofRoot, getAdminChatId: () => 'admin_dm',
    });
    expect(failed[0]).toMatchObject({ reported: false, error: 'admin notification failed' });
    expect(db.prepare("SELECT reported_at FROM tasks WHERE id = 't-empty-fail'").get())
      .toEqual({ reported_at: null });

    const ok = await reportUnreportedCompletedTasks(db, {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 13,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '',
    });
    expect(ok[0]).toMatchObject({
      taskId: 't-empty-fail',
      reported: true,
      photosSent: 0,
      photosSkipped: 0,
      destination: 'admin_dm',
    });
    expect(sendReportAlbum).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', 'Đã báo cáo task EMP001.');
    db.close();
  });

  it('does not pick cancelled tasks even if reported_at is null', () => {
    const db = openDb();
    insertTask(db, { id: 'c1', code: 'CAN001', status: 'cancelled', reportedAt: null });
    insertTask(db, { id: 'ok', code: 'OK0001', status: 'completed', reportedAt: null });
    const rows = listUnreportedCompletedTasks(db);
    expect(rows.map((r) => r.short_code)).toEqual(['OK0001']);
    db.close();
  });

  it('/dong feeds the report queue without deleting proofs yet', () => {
    const db = openDb();
    insertTask(db, { id: 't3', code: 'DNG001', status: 'collecting' });
    expect(completeTask(db, 't3')).toBe(true);
    const queued = listUnreportedCompletedTasks(db);
    expect(queued.map((r) => r.short_code)).toEqual(['DNG001']);
    db.close();
  });

  it('kickTaskCompletionReport only sends the closed task', async () => {
    const db = openDb();
    insertTask(db, { id: 't-a', code: 'KCK001' });
    insertTask(db, { id: 't-b', code: 'KCK002' });
    const sendReportAlbum = vi.fn();
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });
    const results = await kickTaskCompletionReport('t-a', db, {
      sendReportAlbum,
      sendMessage,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 7,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '555',
    });
    expect(results).toHaveLength(1);
    expect(results[0].shortCode).toBe('KCK001');
    expect(results[0].destination).toBe('admin_dm');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', formatAdminReportedNotice('KCK001'));
    const leftover = listUnreportedCompletedTasks(db);
    expect(leftover.map((r) => r.short_code)).toEqual(['KCK002']);
    db.close();
  });

  it('does not double-send when kick and poll overlap', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    insertTask(db, { id: 't-dup', code: 'DUP001' });
    insertSub(db, {
      id: 's-dup',
      taskId: 't-dup',
      uid: 'u1',
      name: 'An',
      storedPath: path.join(proofRoot, 's-dup.jpg'),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sendReportAlbum = vi.fn(async () => {
      await gate;
      return { ok: true, photosSent: 1, photosSkipped: 0, batches: 1 };
    });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });
    const deps = {
      sendReportAlbum,
      sendMessage,
      proofDir: proofRoot,
      now: () => 8,
      getAdminChatId: () => 'admin_dm',
      getAdminZcaUid: () => '555',
    };
    const first = reportUnreportedCompletedTasks(db, { ...deps, taskId: 't-dup' });
    const second = reportUnreportedCompletedTasks(db, { ...deps, taskId: 't-dup' });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(sendReportAlbum).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(a[0].reported).toBe(true);
    expect(b[0].reported).toBe(true);
    db.close();
  });

  it('notifies the admin with the short code only', () => {
    expect(formatAdminReportedNotice('ABC123')).toBe('Đã báo cáo task ABC123.');
  });

  it('sends both PASS group proofs for a completed hybrid member and skips the rest', () => {
    const db = openDb();
    insertTask(db, { id: 't-hyb', code: 'HYB001' });
    insertSub(db, { id: 'like', taskId: 't-hyb', uid: 'u1', name: 'An', storedPath: '/p/like.jpg' });
    insertSub(db, { id: 'share', taskId: 't-hyb', uid: 'u1', name: 'An', storedPath: '/p/share.jpg' });
    insertSub(db, { id: 'blank', taskId: 't-hyb', uid: 'u1', name: 'An', storedPath: '/p/blank.jpg' });
    db.prepare(`UPDATE tasks SET required_actions = ? WHERE id = 't-hyb'`).run('["like","share"]');
    db.prepare(
      `UPDATE submissions SET verdict = 'PASS', created_at = 2, detected_share = 1 WHERE id = 'share'`
    ).run();
    db.prepare(
      `UPDATE submissions SET verdict = 'PASS', created_at = 1, detected_like = 1 WHERE id = 'like'`
    ).run();
    db.prepare(`UPDATE submissions SET verdict = 'PASS', created_at = 3 WHERE id = 'blank'`).run();
    insertSub(db, { id: 'other', taskId: 't-hyb', uid: 'u2', name: 'Binh', storedPath: '/p/other.jpg' });
    db.prepare(`UPDATE submissions SET verdict = 'PASS' WHERE id = 'other'`).run();
    insertSub(db, { id: 'sample', taskId: 't-hyb', uid: 'u1', name: 'An', storedPath: '/p/sample.jpg' });
    db.prepare(`UPDATE submissions SET proof_origin = 'sample' WHERE id = 'sample'`).run();
    db.prepare(
      `INSERT INTO task_member_progress
         (task_id, uid_from, display_name, has_liked, has_commented, has_shared, is_completed, updated_at, completed_at)
       VALUES ('t-hyb', 'u1', 'An', 1, 0, 1, 1, 3, 3),
              ('t-hyb', 'u2', 'Binh', 1, 0, 0, 0, 3, NULL)`
    ).run();

    const rows = listSubmissionsForTask('t-hyb', db);
    expect(rows.map((row) => row.id)).toEqual(['like', 'share']);
    db.close();
  });
});
