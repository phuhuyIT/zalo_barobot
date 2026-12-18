/**
 * Đường dẫn minh chứng luôn nằm trong PROOF_DIR/<taskId>/<id>.jpg.
 * taskId và submission id chỉ gồm chữ, số, gạch.
 */

import { statSync } from 'node:fs';
import path from 'path';

/** Dashboard thay ảnh mẫu bằng rename, ngay cả khi đường dẫn giữ nguyên. */
export function sampleFileVersion(file: string): string | undefined {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}` : undefined;
}

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/;

function assertSegment(value: string, label: string): string {
  const id = (value || '').trim();
  if (!SAFE_SEGMENT.test(id)) throw new Error(`unsafe ${label}`);
  return id;
}

export function proofDirectory(proofDir: string, taskId: string): string {
  const id = assertSegment(taskId, 'task id');
  const root = path.resolve(proofDir);
  const dir = path.resolve(root, id);
  if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error('unsafe proof path');
  return dir;
}

export function proofJpegPath(proofDir: string, taskId: string, submissionId: string): string {
  const id = assertSegment(submissionId, 'submission id');
  return path.join(proofDirectory(proofDir, taskId), `${id}.jpg`);
}
