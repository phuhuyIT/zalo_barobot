/**
 * session.ts
 *
 * Lưu cookie / imei / user-agent sau login QR hoặc session (T8).
 * Thử file session trước; chỉ QR khi file hỏng / login fail.
 * Cache theo mtime/size để tránh đọc & parse lại trên mỗi ảnh minh chứng.
 */

import fs from 'fs';
import path from 'path';
import { getSessionFilePath } from '../env';

export interface ZcaCredentials {
  cookie: unknown;
  imei: string;
  userAgent: string;
}

let cachedSession: {
  filePath: string;
  mtimeMs: number;
  size: number;
  creds: ZcaCredentials;
} | null = null;

export function isValidCredentials(value: unknown): value is ZcaCredentials {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return Boolean(rec.cookie) && typeof rec.imei === 'string' && typeof rec.userAgent === 'string';
}

export function loadSession(filePath: string = getSessionFilePath()): ZcaCredentials | null {
  try {
    const stat = fs.statSync(filePath);
    if (
      cachedSession &&
      cachedSession.filePath === filePath &&
      cachedSession.mtimeMs === stat.mtimeMs &&
      cachedSession.size === stat.size
    ) {
      return cachedSession.creds;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isValidCredentials(parsed)) return null;
    cachedSession = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, creds: parsed };
    return parsed;
  } catch {
    if (cachedSession?.filePath === filePath) cachedSession = null;
    return null;
  }
}

export function saveSession(creds: ZcaCredentials, filePath: string = getSessionFilePath()): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(creds, null, 2), 'utf8');
  try {
    const stat = fs.statSync(filePath);
    cachedSession = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, creds };
  } catch {
    cachedSession = null;
  }
}
