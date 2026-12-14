import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { configureSqliteConnection, initTables } from '../../src/store';
import { initTaskproofTables } from '../../src/taskproof/records/store';
import { reportCollagePath } from '../../src/taskproof/records/proofPath';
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

describe('T6 completion report (Step 10)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    resetReportInFlightForTests();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips a dead image and still reports the rest', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't1');
    fs.mkdirSync(taskDir, { recursive: true });
    const livePath = path.join(taskDir, 's2.jpg');
    const tinyJpeg = await sharp({
      create: { width: 100, height: 180, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(livePath, tinyJpeg);

    insertTask(db, { id: 't1', code: 'REP001' });
    insertSub(db, {
      id: 'dead1',
      taskId: 't1',
      uid: 'u1',
      name: 'A',
      storedPath: path.join(taskDir, 's1.jpg'),
      imageUrl: 'http://cdn.example/dead.jpg',
    });
    insertSub(db, {
      id: 'ok2',
      taskId: 't1',
      uid: 'u2',
      name: 'B',
      storedPath: livePath,
      imageUrl: 'https://cdn.example/b.jpg',
    });

    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      proofFileUrl: (id) => `https://public.example/internal/taskproof/file/${id}?key=k`,
      reportCollageUrl: (id) => `https://public.example/internal/taskproof/report/${id}?sig=s`,
      downloadImage: async () => null,
      proofDir: proofRoot,
      now: () => 999,
      getAdminChatId: () => 'admin_dm',
    });

    expect(results).toHaveLength(1);
    expect(results[0].reported).toBe(true);
    expect(results[0].photosSkipped).toBe(1);
    expect(results[0].photosSent).toBe(1);
    expect(results[0].destination).toBe('admin_dm');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', 'Đã báo cáo task REP001.');
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendPhoto).toHaveBeenCalledWith(
      'admin_dm',
      'https://public.example/internal/taskproof/report/t1?sig=s'
    );

    const row = db
      .prepare(`SELECT reported_at, status FROM tasks WHERE id = 't1'`)
      .get() as { reported_at: number; status: string };
    expect(row.status).toBe('completed');
    expect(row.reported_at).toBe(999);
    expect(fs.existsSync(taskDir)).toBe(false);
    db.close();
  });

  it('stitches multiple local proof JPEGs into 1 collage and sends 1 photo message', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't-multi');
    fs.mkdirSync(taskDir, { recursive: true });

    insertTask(db, { id: 't-multi', code: 'MUL001' });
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

    let capturedCollageBytes: Buffer | null = null;
    const sendPhoto = vi.fn(async () => {
      const collageFile = reportCollagePath(proofRoot, 't-multi');
      expect(fs.existsSync(collageFile)).toBe(true);
      capturedCollageBytes = fs.readFileSync(collageFile);
      return { messageId: 'p-collage' };
    });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      reportCollageUrl: (id) => `https://public.example/internal/taskproof/report/${id}?sig=ok`,
      proofDir: proofRoot,
      now: () => 2026,
      getAdminChatId: () => 'admin_dm',
    });

    expect(results).toHaveLength(1);
    expect(results[0].reported).toBe(true);
    expect(results[0].photosSent).toBe(3);
    expect(results[0].photosSkipped).toBe(0);
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendPhoto).toHaveBeenCalledWith(
      'admin_dm',
      'https://public.example/internal/taskproof/report/t-multi?sig=ok'
    );
    expect(capturedCollageBytes).not.toBeNull();
    const meta = await sharp(capturedCollageBytes!).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.isProgressive).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', 'Đã báo cáo task MUL001.');
    expect(fs.existsSync(taskDir)).toBe(false);
    db.close();
  });

  it('downloads missing local proofs via downloadImage fallback and combines into 1 collage', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't-dl');
    fs.mkdirSync(taskDir, { recursive: true });

    const localBuf = await sharp({
      create: { width: 360, height: 640, channels: 3, background: { r: 200, g: 50, b: 50 } },
    })
      .jpeg()
      .toBuffer();
    const remoteBuf = await sharp({
      create: { width: 360, height: 640, channels: 3, background: { r: 50, g: 50, b: 200 } },
    })
      .jpeg()
      .toBuffer();

    const localPath = path.join(taskDir, 'local.jpg');
    fs.writeFileSync(localPath, localBuf);

    insertTask(db, { id: 't-dl', code: 'DL0001' });
    insertSub(db, {
      id: 's-loc',
      taskId: 't-dl',
      uid: 'u1',
      name: 'One',
      storedPath: localPath,
      imageUrl: 'https://cdn.example/loc.jpg',
    });
    insertSub(db, {
      id: 's-rem',
      taskId: 't-dl',
      uid: 'u2',
      name: 'Two',
      storedPath: path.join(taskDir, 'missing-on-disk.jpg'),
      imageUrl: 'https://cdn.example/rem.jpg',
    });

    const downloadImage = vi.fn().mockResolvedValue(remoteBuf);
    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      downloadImage,
      reportCollageUrl: (id) => `https://public.example/internal/taskproof/report/${id}?sig=dl`,
      proofDir: proofRoot,
      now: () => 55,
      getAdminChatId: () => 'admin_dm',
    });

    expect(results[0].reported).toBe(true);
    expect(results[0].photosSent).toBe(2);
    expect(results[0].photosSkipped).toBe(0);
    expect(downloadImage).toHaveBeenCalledTimes(1);
    expect(downloadImage).toHaveBeenCalledWith('https://cdn.example/rem.jpg');
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendPhoto).toHaveBeenCalledWith(
      'admin_dm',
      'https://public.example/internal/taskproof/report/t-dl?sig=dl'
    );
    expect(sendMessage).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('leaves proofs on disk and reported_at null when collage sendPhoto rejects', async () => {
    const db = openDb();
    const proofRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-'));
    dirs.push(proofRoot);
    const taskDir = path.join(proofRoot, 't-retry');
    fs.mkdirSync(taskDir, { recursive: true });

    insertTask(db, { id: 't-retry', code: 'RTY001' });
    for (let i = 1; i <= 2; i += 1) {
      const p = path.join(taskDir, `s${i}.jpg`);
      const buf = await sharp({
        create: { width: 200, height: 300, channels: 3, background: { r: 90, g: 90 * i, b: 40 } },
      })
        .jpeg()
        .toBuffer();
      fs.writeFileSync(p, buf);
      insertSub(db, {
        id: `sr${i}`,
        taskId: 't-retry',
        uid: `u${i}`,
        name: `User ${i}`,
        storedPath: p,
        imageUrl: `https://cdn.example/r${i}.jpg`,
      });
    }

    const sendPhoto = vi.fn().mockRejectedValue(new Error('network error'));
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      reportCollageUrl: (id) => `https://public.example/internal/taskproof/report/${id}?sig=rt`,
      proofDir: proofRoot,
      now: () => 88,
      getAdminChatId: () => 'admin_dm',
    });

    expect(results[0].reported).toBe(false);
    expect(results[0].destination).toBeNull();
    expect(results[0].error).toBe('admin photo send failed');
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();

    const row = db.prepare(`SELECT reported_at FROM tasks WHERE id = 't-retry'`).get() as {
      reported_at: number | null;
    };
    expect(row.reported_at).toBeNull();
    expect(fs.existsSync(path.join(taskDir, 's1.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 's2.jpg'))).toBe(true);
    db.close();
  });

  it('sends proof photos to the admin 1-1 chat and not a group', async () => {
    const db = openDb();
    insertTask(db, { id: 't2', code: 'FB001', official: 'off_group' });
    insertSub(db, {
      id: 's-fb',
      taskId: 't2',
      uid: 'u1',
      name: 'A',
      storedPath: '/tmp/missing.jpg',
      imageUrl: 'http://cdn.example/not-https.jpg',
    });

    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });

    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      proofFileUrl: (id) => `https://public.example/file/${id}`,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 50,
      getAdminChatId: () => 'admin_dm',
    });

    expect(results[0].reported).toBe(true);
    expect(results[0].destination).toBe('admin_dm');
    expect(sendPhoto).toHaveBeenCalledTimes(1);
    expect(sendPhoto).toHaveBeenCalledWith('admin_dm', 'https://public.example/file/s-fb');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('admin_dm', 'Đã báo cáo task FB001.');
    expect(sendPhoto.mock.calls.some((call) => call[0] === 'off_group' || call[0] === 'report_group')).toBe(
      false
    );
    expect(sendMessage.mock.calls.some((call) => call[0] === 'off_group' || call[0] === 'report_group')).toBe(
      false
    );
    db.close();
  });

  it('does not report when admin_official_chat_id is empty', async () => {
    const db = openDb();
    insertTask(db, { id: 't-noadmin', code: 'NOADM1', official: 'off_group' });
    insertSub(db, {
      id: 's-noadmin',
      taskId: 't-noadmin',
      uid: 'u1',
      name: 'A',
      storedPath: '/tmp/missing.jpg',
      imageUrl: 'https://cdn.example/a.jpg',
    });
    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });
    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      proofFileUrl: (id) => `https://public.example/file/${id}`,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 11,
      getAdminChatId: () => '  ',
    });
    expect(results[0].reported).toBe(false);
    expect(results[0].destination).toBeNull();
    expect(results[0].error).toBe('no admin chat id');
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    const row = db.prepare(`SELECT reported_at FROM tasks WHERE id = 't-noadmin'`).get() as {
      reported_at: number | null;
    };
    expect(row.reported_at).toBeNull();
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
    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });
    const results = await kickTaskCompletionReport('t-a', db, {
      sendPhoto,
      sendMessage,
      proofFileUrl: (id) => `https://public.example/file/${id}`,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 7,
      getAdminChatId: () => 'admin_dm',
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
    insertTask(db, { id: 't-dup', code: 'DUP001' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn(async () => {
      await gate;
      return { messageId: 'm' };
    });
    const deps = {
      sendPhoto,
      sendMessage,
      proofFileUrl: (id: string) => `https://public.example/file/${id}`,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 8,
      getAdminChatId: () => 'admin_dm',
    };
    const first = reportUnreportedCompletedTasks(db, { ...deps, taskId: 't-dup' });
    const second = reportUnreportedCompletedTasks(db, { ...deps, taskId: 't-dup' });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(a[0].reported).toBe(true);
    expect(b[0].reported).toBe(true);
    db.close();
  });

  it('notifies the admin with the short code only', () => {
    expect(formatAdminReportedNotice('ABC123')).toBe('Đã báo cáo task ABC123.');
  });

  it('does not mark reported or text anyone when every photo send fails', async () => {
    const db = openDb();
    insertTask(db, { id: 't-fail', code: 'FL0001' });
    insertSub(db, {
      id: 's-fail',
      taskId: 't-fail',
      uid: 'u1',
      name: 'A',
      storedPath: '/tmp/missing.jpg',
      imageUrl: 'http://cdn.example/not-https.jpg',
    });
    const sendPhoto = vi.fn().mockRejectedValue(new Error('invalid photo URL'));
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });
    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      proofFileUrl: (id) => `https://public.example/file/${id}`,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 3,
      getAdminChatId: () => 'admin_dm',
    });
    expect(results[0].reported).toBe(false);
    expect(results[0].destination).toBeNull();
    expect(results[0].error).toBe('admin photo send failed');
    expect(sendPhoto.mock.calls.every((call) => call[0] === 'admin_dm')).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
    const row = db.prepare(`SELECT reported_at FROM tasks WHERE id = 't-fail'`).get() as {
      reported_at: number | null;
    };
    expect(row.reported_at).toBeNull();
    db.close();
  });

  it('prefers image_url from Zalo CDN when available to avoid disk/token race conditions', async () => {
    const db = openDb();
    insertTask(db, { id: 't-cdn', code: 'CDN001' });
    insertSub(db, {
      id: 's-cdn',
      taskId: 't-cdn',
      uid: 'u1',
      name: 'A',
      storedPath: '/tmp/missing.jpg',
      imageUrl: 'https://photo-stal-1.zdn.vn/gr/jpg/123/img.jpg',
    });
    const sendPhoto = vi.fn().mockResolvedValue({ messageId: 'p' });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: 'm' });
    const proofFileUrl = vi.fn((id: string) => `https://public.example/file/${id}`);
    const results = await reportUnreportedCompletedTasks(db, {
      sendPhoto,
      sendMessage,
      proofFileUrl,
      proofDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-proof-')),
      now: () => 10,
      getAdminChatId: () => 'admin_dm',
    });
    expect(results[0].reported).toBe(true);
    expect(sendPhoto).toHaveBeenCalledWith('admin_dm', 'https://photo-stal-1.zdn.vn/gr/jpg/123/img.jpg');
    // Ensure proofFileUrl was not used when CDN URL succeeded
    expect(proofFileUrl).not.toHaveBeenCalled();
    db.close();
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
