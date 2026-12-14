/**
 * Đổi ảnh mẫu hoặc ảnh đã thu khi việc còn mở.
 * Ảnh thành viên giữ nguyên Like / bình luận / chia sẻ.
 * File chỉ ghi trong PROOF_DIR/<taskId>/.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { getProofDir } from '../env';
import { sniffImageKind } from '../imageKind';
import { proofDirectory, proofJpegPath } from './proofPath';
import { compressProofJpeg, computeDHashOnly } from '../worker/imageHash';

const MAX_IMAGE_CHARS = 2_000_000;

export type ReplaceImageResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

interface OpenTaskRow {
  id: string;
  status: string;
  sample_stored_path: string | null;
}

export function decodeImagePayload(raw: unknown): { ok: true; image: Buffer } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'Chưa có ảnh.' };
  const trimmed = raw.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  if (trimmed.length > MAX_IMAGE_CHARS || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return { ok: false, error: 'Ảnh không đọc được.' };
  }
  const image = Buffer.from(trimmed, 'base64');
  if (image.length < 16) return { ok: false, error: 'Ảnh không đọc được.' };
  return { ok: true, image };
}

export function readableSamplePath(taskId: string, storedPath: string | null | undefined): string | null {
  if (!storedPath) return null;
  const resolved = jailedPath(taskId, storedPath);
  if (!resolved || !fs.existsSync(resolved)) return null;
  return resolved;
}

export async function replaceTaskSampleImage(
  db: Database.Database,
  taskId: string,
  image: Buffer
): Promise<ReplaceImageResult> {
  const task = loadOpenTask(db, taskId);
  if (!task.ok) return task;
  const jpeg = await toStoredJpeg(image);
  if (!jpeg) return { ok: false, status: 400, error: 'Ảnh phải là JPEG, PNG hoặc WebP.' };

  let dest: string;
  try {
    dest = path.join(proofDirectory(getProofDir(), task.task.id), 'sample.jpg');
  } catch {
    return { ok: false, status: 400, error: 'Mã việc không hợp lệ.' };
  }
  writeJpegAtomic(dest, jpeg);
  db.prepare(`UPDATE tasks SET sample_stored_path = ?, sample_meta = NULL WHERE id = ?`).run(
    dest,
    task.task.id
  );
  db.prepare(
    `UPDATE submissions SET stored_path = ? WHERE task_id = ? AND proof_origin = 'sample'`
  ).run(dest, task.task.id);
  return { ok: true };
}

export async function replaceSubmissionImage(
  db: Database.Database,
  taskId: string,
  submissionId: string,
  image: Buffer
): Promise<ReplaceImageResult> {
  const task = loadOpenTask(db, taskId);
  if (!task.ok) return task;
  const row = db
    .prepare(
      `SELECT id, stored_path, proof_origin, verdict
       FROM submissions WHERE id = ? AND task_id = ?`
    )
    .get(submissionId, task.task.id) as
    | { id: string; stored_path: string | null; proof_origin: string | null; verdict: string | null }
    | undefined;
  if (!row || row.proof_origin === 'sample' || row.verdict === 'UNDO') {
    return { ok: false, status: 404, error: 'Không tìm thấy ảnh đã thu.' };
  }
  const jpeg = await toStoredJpeg(image);
  if (!jpeg) return { ok: false, status: 400, error: 'Ảnh phải là JPEG, PNG hoặc WebP.' };

  const current = row.stored_path ? jailedPath(task.task.id, row.stored_path) : null;
  let dest = current;
  if (!dest) {
    try {
      dest = proofJpegPath(getProofDir(), task.task.id, row.id);
    } catch {
      return { ok: false, status: 400, error: 'Mã ảnh không hợp lệ.' };
    }
  }
  writeJpegAtomic(dest, jpeg);
  let hash: string | null;
  try {
    hash = await computeDHashOnly(jpeg);
  } catch {
    hash = null;
  }
  db.prepare(`UPDATE submissions SET stored_path = ?, phash = COALESCE(?, phash) WHERE id = ? AND task_id = ?`).run(
    dest,
    hash,
    row.id,
    task.task.id
  );
  return { ok: true };
}

function loadOpenTask(
  db: Database.Database,
  taskId: string
): { ok: true; task: OpenTaskRow } | { ok: false; status: number; error: string } {
  const task = db
    .prepare(`SELECT id, status, sample_stored_path FROM tasks WHERE id = ?`)
    .get(taskId) as OpenTaskRow | undefined;
  if (!task) return { ok: false, status: 404, error: 'Không tìm thấy việc.' };
  if (task.status !== 'collecting' && task.status !== 'overdue') {
    return { ok: false, status: 409, error: 'Chỉ đổi ảnh khi việc còn đang thu hoặc quá hạn.' };
  }
  return { ok: true, task };
}

function jailedPath(taskId: string, storedPath: string): string | null {
  let root: string;
  try {
    root = proofDirectory(getProofDir(), taskId);
  } catch {
    return null;
  }
  const resolved = path.resolve(storedPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

async function toStoredJpeg(image: Buffer): Promise<Buffer | null> {
  if (!sniffImageKind(image)) return null;
  try {
    const jpeg = await compressProofJpeg(image);
    if (!jpeg.length || !sniffImageKind(jpeg)) return null;
    return jpeg;
  } catch {
    return null;
  }
}

function writeJpegAtomic(dest: string, jpeg: Buffer): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, jpeg);
    fs.renameSync(tmp, dest);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}
