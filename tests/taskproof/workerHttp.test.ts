import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { AddressInfo } from 'net';
import { createWorkerApp, startWorkerHttp } from '../../src/taskproof/worker/http';
import { WORKER_BIND_HOST } from '../../src/taskproof/env';
import { WorkerRuntime } from '../../src/taskproof/worker/runtime';
import { saveSession } from '../../src/taskproof/worker/session';
import { ZcaLoginPort } from '../../src/taskproof/worker/zcaAdapter';

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walkTsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('task-proof worker HTTP (Step 5)', () => {
  const originalKey = process.env.INTERNAL_API_KEY;

  beforeEach(() => {
    process.env.INTERNAL_API_KEY = 'test-internal-key';
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = originalKey;
  });

  it('binds 127.0.0.1 only and serves /health without auth', async () => {
    const server = await startWorkerHttp(createWorkerApp(), 0, WORKER_BIND_HOST);
    const addr = server.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');

    const res = await fetch(`http://127.0.0.1:${addr.port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.process).toBe('taskproof-worker');

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('refuses to bind a public address', async () => {
    await expect(startWorkerHttp(createWorkerApp(), 0, '0.0.0.0')).rejects.toThrow(/loopback/);
  });

  it('worker must not CREATE TABLE or import zaloClient; official bot must not import zca-js', () => {
    const workerDir = path.resolve(__dirname, '../../src/taskproof/worker');
    for (const file of walkTsFiles(workerDir)) {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      expect(code, file).not.toMatch(/CREATE TABLE/i);
      expect(code, file).not.toMatch(/initTaskproofTables/);
      expect(code, file).not.toMatch(/zaloClient/);
    }

    const officialRoots = [
      path.resolve(__dirname, '../../src/index.ts'),
      path.resolve(__dirname, '../../src/channels'),
      path.resolve(__dirname, '../../src/core'),
      path.resolve(__dirname, '../../src/taskproof'),
    ];
    const skip = `${path.sep}worker${path.sep}`;
    for (const root of officialRoots) {
      const files = root.endsWith('.ts') ? [root] : walkTsFiles(root);
      for (const file of files) {
        if (file.includes(skip)) continue;
        const code = stripComments(fs.readFileSync(file, 'utf8'));
        expect(code, file).not.toMatch(/['"]zca-js['"]/);
      }
    }
  });

  it('requires INTERNAL_API_KEY for /internal/taskproof/status', async () => {
    const runtime = new WorkerRuntime({
      loginPort: { login: async () => undefined, loginQR: async () => ({ cookie: [], imei: 'x', userAgent: 'y' }) },
      db: null,
    });
    const server = await startWorkerHttp(createWorkerApp({ runtime }), 0, WORKER_BIND_HOST);
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    const denied = await fetch(`${base}/internal/taskproof/status`);
    expect(denied.status).toBe(403);

    const ok = await fetch(`${base}/internal/taskproof/status`, {
      headers: { 'x-internal-key': 'test-internal-key' },
    });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({
      logged_in: false,
      listening: false,
      open_task_count: 0,
      pending_link: false,
    });

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('ensure-listening is authenticated and returns explicit login states', async () => {
    const runtime = new WorkerRuntime({
      loginPort: { login: async () => undefined, loginQR: async () => ({ cookie: [], imei: 'x', userAgent: 'y' }) } as ZcaLoginPort,
      db: null,
      getAdminChatId: () => '',
      getPublicBaseUrl: () => 'https://example.test',
      getSessionFilePath: () => path.join(os.tmpdir(), 'no-session.json'),
    });
    const server = await startWorkerHttp(createWorkerApp({ runtime }), 0, WORKER_BIND_HOST);
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    const denied = await fetch(`${base}/internal/taskproof/ensure-listening`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(denied.status).toBe(403);

    const failed = await fetch(`${base}/internal/taskproof/ensure-listening`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-key': 'test-internal-key' },
      body: '{}',
    });
    expect(failed.status).toBe(409);
    expect(await failed.json()).toMatchObject({ state: 'login_failed' });

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('admin-proof requires the internal key and accepts a body over 100kb', async () => {
    const runtime = new WorkerRuntime({
      loginPort: { login: async () => undefined, loginQR: async () => ({ cookie: [], imei: 'x', userAgent: 'y' }) },
      db: null,
    });
    const server = await startWorkerHttp(createWorkerApp({ runtime }), 0, WORKER_BIND_HOST);
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { 'Content-Type': 'application/json', 'x-internal-key': 'test-internal-key' };

    const denied = await fetch(`${base}/internal/taskproof/admin-proof`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 't1', uid_from: 'u1', image: 'AAAA' }),
    });
    expect(denied.status).toBe(403);

    const missing = await fetch(`${base}/internal/taskproof/admin-proof`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(missing.status).toBe(400);

    const bad = await fetch(`${base}/internal/taskproof/admin-proof`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ task_id: 't1', uid_from: 'u1', image: 'not an image' }),
    });
    expect(bad.status).toBe(400);

    const oversizedForOldLimit = await fetch(`${base}/internal/taskproof/admin-proof`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ task_id: 't1', uid_from: 'u1', image: 'A'.repeat(150_000) }),
    });
    expect(oversizedForOldLimit.status).toBe(503);
    expect(await oversizedForOldLimit.json()).toMatchObject({ reason: 'no_db' });

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('evict-sample requires the internal key and a task id', async () => {
    const server = await startWorkerHttp(createWorkerApp(), 0, WORKER_BIND_HOST);
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    const denied = await fetch(`${base}/internal/taskproof/evict-sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 'task-1' }),
    });
    expect(denied.status).toBe(403);

    const missing = await fetch(`${base}/internal/taskproof/evict-sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-key': 'test-internal-key' },
      body: '{}',
    });
    expect(missing.status).toBe(400);

    const ok = await fetch(`${base}/internal/taskproof/evict-sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-key': 'test-internal-key' },
      body: JSON.stringify({ task_id: 'task-1' }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ success: true });

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('scan-history requires INTERNAL_API_KEY', async () => {
    const runtime = new WorkerRuntime({
      loginPort: { login: async () => undefined, loginQR: async () => ({ cookie: [], imei: 'x', userAgent: 'y' }) },
      db: null,
    });
    const server = await startWorkerHttp(createWorkerApp({ runtime }), 0, WORKER_BIND_HOST);
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;

    const denied = await fetch(`${base}/internal/taskproof/scan-history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 't1' }),
    });
    expect(denied.status).toBe(403);

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('send-report-album enforces auth, logs in temporarily if needed, sends multiple original images in 1 call, and logs out', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-whttp-album-'));
    try {
      const taskDir = path.join(tmp, 'proofs', 't1');
      fs.mkdirSync(taskDir, { recursive: true });
      const img1 = await sharp({
        create: { width: 120, height: 180, channels: 3, background: { r: 30, g: 90, b: 200 } },
      })
        .jpeg()
        .toBuffer();
      const img2 = await sharp({
        create: { width: 160, height: 120, channels: 3, background: { r: 200, g: 50, b: 50 } },
      })
        .png()
        .toBuffer();
      const p1 = path.join(taskDir, 's1.jpg');
      const p2 = path.join(taskDir, 's2.png');
      fs.writeFileSync(p1, img1);
      fs.writeFileSync(p2, img2);

      const sessionPath = path.join(tmp, 'missing-session.json');
      const login = vi.fn().mockResolvedValue(undefined);
      const logout = vi.fn();
      const sendUserImages = vi.fn().mockResolvedValue({ sent: 2, batches: 1 });
      const runtime = new WorkerRuntime({
        loginPort: {
          login,
          loginQR: async () => ({ cookie: [], imei: 'x', userAgent: 'y' }),
          logout,
          sendUserImages,
        } as unknown as ZcaLoginPort,
        db: null,
        getSessionFilePath: () => sessionPath,
        getProofDir: () => path.join(tmp, 'proofs'),
      });
      const server = await startWorkerHttp(createWorkerApp({ runtime }), 0, WORKER_BIND_HOST);
      const addr = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${addr.port}`;

      const denied = await fetch(`${base}/internal/taskproof/send-report-album`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: 't1', user_id: '555', submissions: [] }),
      });
      expect(denied.status).toBe(403);

      const authHeaders = { 'Content-Type': 'application/json', 'x-internal-key': 'test-internal-key' };
      const badBody = await fetch(`${base}/internal/taskproof/send-report-album`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ task_id: 't1', user_id: '555', submissions: [] }),
      });
      expect(badBody.status).toBe(400);

      const payload = {
        task_id: 't1',
        user_id: '555_0',
        submissions: [
          { id: 's1', stored_path: p1, image_url: '' },
          { id: 's2', stored_path: p2, image_url: '' },
        ],
      };

      const noSession = await fetch(`${base}/internal/taskproof/send-report-album`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      expect(noSession.status).toBe(503);
      expect(await noSession.json()).toMatchObject({ ok: false, error: 'zca_not_logged_in' });

      saveSession({ cookie: [], imei: 'i', userAgent: 'ua' }, sessionPath);
      const ok = await fetch(`${base}/internal/taskproof/send-report-album`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        success: true,
        ok: true,
        photos_sent: 2,
        photos_skipped: 0,
        batches: 1,
      });

      expect(login).toHaveBeenCalledTimes(1);
      expect(sendUserImages).toHaveBeenCalledTimes(1);
      const [calledUid, attachments, msg] = sendUserImages.mock.calls[0];
      expect(calledUid).toBe('555');
      expect(msg).toBe('');
      expect(attachments).toHaveLength(2);
      expect(attachments[0].data.equals(img1)).toBe(true);
      expect(attachments[1].data.equals(img2)).toBe(true);
      // Since no open linked tasks exist, worker logs out again right after delivery.
      expect(logout).toHaveBeenCalledTimes(1);
      expect(runtime.isLoggedIn()).toBe(false);

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
