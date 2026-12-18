/**
 * sampleCaption.ts
 *
 * /task <link Facebook> không còn lấy caption từ preview Facebook.
 * Admin gửi một ảnh trong chat 1-1. Caption là chữ đã gõ, hoặc "Ảnh mẫu".
 * Khi task được tạo, ảnh đó luôn được lưu làm mẫu đối chiếu.
 * Ảnh còn được tính là minh chứng của admin_zca_uid. Tên lấy từ
 * cache thành viên nếu có; uid đã cấu hình vẫn được tính khi cache trống.
 * Ảnh mẫu không bị ảnh nhóm gửi sau của cùng uid ghi đè.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { getDatabase } from '../store';
import { getProofDir } from './env';
import { sniffImageKind } from './imageKind';
import { ActionType, memberProofGuide, parseActionsJson } from './actionParser';
import { closeTaskIfQuotaReached } from './records/lifecycle';
import { kickTaskCompletionReport } from './records/report';
import { getTaskproofSetting } from './records/settings';
import { analyzeSamplePost, geminiApiKey } from './worker/geminiVerifier';
import { downloadImageBytes } from './worker/imageFetch';
import { compressProofJpeg } from './worker/imageHash';
import { stripMemberId } from './worker/memberCache';

export const SAMPLE_TTL_MS = 10 * 60 * 1000;

export const SAMPLE_CAPTION_FALLBACK = 'Ảnh mẫu';

export const ACTIONS_ASK_REPLY =
  'Bài này cần làm những gì? (Gõ tự do, vd: like, like cmt, full, hoặc kèm video/anh)';

export const SAMPLE_ASK_REPLY = [
  'Gửi một ảnh chụp đúng bài gốc vào chat này.',
  'Chỉ một ảnh mẫu để đối chiếu. Ảnh này không thay cho minh chứng của thành viên.',
].join('\n');

/** Admin gửi một ảnh bài gốc. Kèm hướng dẫn ảnh thành viên phải nộp theo việc đã chọn. */
export function sampleAskReply(
  actions: ActionType[] | null,
  engine?: 'hybrid' | 'sift' | null
): string {
  if (engine === 'sift' || !actions || actions.length === 0) return SAMPLE_ASK_REPLY;
  return `${SAMPLE_ASK_REPLY}\n\n${memberProofGuide(actions)}`;
}

export const SAMPLE_NEED_PHOTO_REPLY = 'Cần một ảnh chụp bài, không phải tin chữ. Gửi ảnh vào chat này.';

export const SAMPLE_BAD_IMAGE_REPLY = 'Chỉ nhận JPEG, PNG hoặc WebP.';

export const SAMPLE_DOWNLOAD_FAIL_REPLY = 'Không tải được ảnh. Gửi lại.';

export interface SamplePending {
  adminChatId: string;
  link: string;
  requiredCount: number | null;
  deadline: number;
  caption: string;
  imagePath: string;
  photoUrl: string;
  createdAt: number;
  expiresAt: number;
  requiredActions: ActionType[] | null;
  postType: 'image' | 'video' | null;
  postTypeLocked: boolean;
  engine: 'hybrid' | 'sift' | null;
}

interface SampleRow {
  admin_chat_id: string;
  link: string;
  required_count: number | null;
  deadline: number;
  caption: string;
  image_path: string;
  photo_url: string;
  created_at: number;
  expires_at: number;
  required_actions: string | null;
  post_type: string | null;
  post_type_locked: number;
  engine: string | null;
}

function dbOf(database?: Database.Database): Database.Database {
  return database || getDatabase();
}

function mapRow(row: SampleRow): SamplePending {
  const engine = row.engine === 'sift' || row.engine === 'hybrid' ? row.engine : null;
  return {
    adminChatId: row.admin_chat_id,
    link: row.link,
    requiredCount: row.required_count,
    deadline: row.deadline,
    caption: row.caption || '',
    imagePath: row.image_path || '',
    photoUrl: row.photo_url || '',
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    requiredActions: parseActionsJson(row.required_actions),
    postType: row.post_type === 'video' || row.post_type === 'image' ? row.post_type : null,
    postTypeLocked: row.post_type_locked === 1,
    engine,
  };
}

const SELECT_PENDING = `SELECT admin_chat_id, link, required_count, deadline,
            caption, image_path, photo_url, created_at, expires_at,
            required_actions, post_type, post_type_locked, engine
     FROM task_sample_pending WHERE admin_chat_id = ?`;

function deleteFile(filePath: string): void {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // file tạm — thiếu file không chặn lệnh
  }
}

export function clearSamplePending(
  adminChatId: string,
  database?: Database.Database,
  expectedCreatedAt?: number
): void {
  const db = dbOf(database);
  const row = db.prepare(SELECT_PENDING).get(adminChatId) as SampleRow | undefined;
  if (!row) return;
  if (expectedCreatedAt !== undefined && row.created_at !== expectedCreatedAt) return;
  if (row.image_path) deleteFile(row.image_path);
  db.prepare(`DELETE FROM task_sample_pending WHERE admin_chat_id = ?`).run(adminChatId);
}

function sampleFilePath(adminChatId: string): string {
  const safe = (adminChatId || 'admin').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return path.join(getProofDir(), '_sample', `${safe}.bin`);
}

export function saveAwaitingSample(
  input: {
    adminChatId: string;
    link: string;
    caption?: string;
    requiredCount: number | null;
    deadline: number;
    now?: number;
    requiredActions?: ActionType[] | null;
    postType?: 'image' | 'video' | null;
    postTypeLocked?: boolean;
    engine?: 'hybrid' | 'sift' | null;
  },
  database?: Database.Database
): SamplePending {
  const db = dbOf(database);
  clearSamplePending(input.adminChatId, db);
  const now = input.now ?? Date.now();
  const expiresAt = now + SAMPLE_TTL_MS;
  const actions =
    input.requiredActions && input.requiredActions.length > 0
      ? JSON.stringify(input.requiredActions)
      : null;
  const engine = input.engine === 'sift' || input.engine === 'hybrid' ? input.engine : null;
  db.prepare(
    `INSERT INTO task_sample_pending (
       admin_chat_id, link, required_count, deadline,
       caption, image_path, photo_url, created_at, expires_at,
       required_actions, post_type, post_type_locked, engine
     ) VALUES (?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)`
  ).run(
    input.adminChatId,
    input.link,
    input.requiredCount,
    input.deadline > 0 ? input.deadline : 0,
    input.caption || '',
    now,
    expiresAt,
    actions,
    input.postType || null,
    input.postTypeLocked ? 1 : 0,
    engine
  );
  return {
    adminChatId: input.adminChatId,
    link: input.link,
    requiredCount: input.requiredCount,
    deadline: input.deadline > 0 ? input.deadline : 0,
    caption: input.caption || '',
    imagePath: '',
    photoUrl: '',
    createdAt: now,
    expiresAt,
    requiredActions: input.requiredActions && input.requiredActions.length > 0 ? input.requiredActions : null,
    postType: input.postType || null,
    postTypeLocked: Boolean(input.postTypeLocked),
    engine,
  };
}

export function updatePendingActions(
  adminChatId: string,
  actions: ActionType[],
  postType: 'image' | 'video' | null,
  postTypeLocked: boolean,
  now: number = Date.now(),
  database?: Database.Database,
  engine?: 'hybrid' | 'sift' | null
): SamplePending | null {
  const db = dbOf(database);
  const pending = getOpenSample(adminChatId, now, db);
  if (!pending) return null;
  const expiresAt = now + SAMPLE_TTL_MS;
  const locked = postTypeLocked || pending.postTypeLocked;
  const nextType = postTypeLocked && postType ? postType : pending.postType || postType;
  const nextEngine =
    engine === 'sift' || engine === 'hybrid' ? engine : pending.engine;
  db.prepare(
    `UPDATE task_sample_pending
     SET required_actions = ?, post_type = ?, post_type_locked = ?, engine = ?, expires_at = ?
     WHERE admin_chat_id = ?`
  ).run(
    JSON.stringify(actions),
    nextType,
    locked ? 1 : 0,
    nextEngine,
    expiresAt,
    adminChatId
  );
  return getOpenSample(adminChatId, now, db);
}

export function getOpenSample(
  adminChatId: string,
  now: number = Date.now(),
  database?: Database.Database
): SamplePending | null {
  const db = dbOf(database);
  const row = db.prepare(SELECT_PENDING).get(adminChatId) as SampleRow | undefined;
  if (!row) return null;
  if (row.expires_at <= now) {
    clearSamplePending(adminChatId, db);
    return null;
  }
  return mapRow(row);
}

export function updateSampleCaption(
  adminChatId: string,
  caption: string,
  now: number = Date.now(),
  database?: Database.Database
): SamplePending | null {
  const db = dbOf(database);
  const pending = getOpenSample(adminChatId, now, db);
  if (!pending || !pending.imagePath) return null;
  const text = caption.trim();
  if (!text) return null;
  const expiresAt = now + SAMPLE_TTL_MS;
  db.prepare(
    `UPDATE task_sample_pending SET caption = ?, expires_at = ? WHERE admin_chat_id = ?`
  ).run(text, expiresAt, adminChatId);
  return { ...pending, caption: text, expiresAt };
}

export function writeAcceptedSample(
  adminChatId: string,
  image: Buffer,
  caption: string,
  photoUrl: string,
  now: number = Date.now(),
  database?: Database.Database
): SamplePending | null {
  const db = dbOf(database);
  const pending = getOpenSample(adminChatId, now, db);
  if (!pending) return null;
  const text = caption.trim();
  if (!text) return null;
  const dest = sampleFilePath(adminChatId);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.next`;
  fs.writeFileSync(tmp, image);
  fs.renameSync(tmp, dest);
  if (pending.imagePath && pending.imagePath !== dest) deleteFile(pending.imagePath);
  const expiresAt = now + SAMPLE_TTL_MS;
  db.prepare(
    `UPDATE task_sample_pending
     SET caption = ?, image_path = ?, photo_url = ?, expires_at = ?
     WHERE admin_chat_id = ?`
  ).run(text, dest, photoUrl || '', expiresAt, adminChatId);
  return { ...pending, caption: text, imagePath: dest, photoUrl: photoUrl || '', expiresAt };
}

export async function downloadSampleImage(
  url: string,
  download: (url: string) => Promise<Buffer | null> = (raw) => downloadImageBytes(raw)
): Promise<{ ok: true; image: Buffer } | { ok: false; reply: string }> {
  const buf = await download(url);
  if (!buf || buf.length === 0) return { ok: false, reply: SAMPLE_DOWNLOAD_FAIL_REPLY };
  if (!sniffImageKind(buf)) return { ok: false, reply: SAMPLE_BAD_IMAGE_REPLY };
  return { ok: true, image: buf };
}

interface CachedMemberRow {
  user_id: string;
  display_name: string;
}

export function resolveAdminMember(
  zcaGroupId: string,
  database?: Database.Database
): { userId: string; displayName: string } | null {
  const configured = stripMemberId(getTaskproofSetting('admin_zca_uid', database));
  if (!configured) return null;
  if (!zcaGroupId) return { userId: configured, displayName: configured };
  const rows = dbOf(database)
    .prepare(
      `SELECT user_id, display_name FROM group_members_cache WHERE zca_group_id = ?`
    )
    .all(zcaGroupId) as CachedMemberRow[];
  const hit = rows.find(
    (row) => row.user_id === configured || stripMemberId(row.user_id) === configured
  );
  if (!hit) return { userId: configured, displayName: configured };
  const userId = stripMemberId(hit.user_id) || hit.user_id;
  return { userId, displayName: (hit.display_name || '').trim() || userId };
}

export class SampleStorageError extends Error {}

/** Lưu mẫu trước khi giao dịch tạo task kết thúc. */
export function storeTaskSample(
  db: Database.Database,
  adminChatId: string,
  taskId: string,
  link: string,
  now: number
) {
  const pending = getOpenSample(adminChatId, now, db);
  if (!pending?.imagePath || pending.link !== link) {
    throw new SampleStorageError('Thiếu ảnh mẫu hoặc ảnh đã hết hạn. Gõ /task lại.');
  }
  try {
    const image = fs.readFileSync(pending.imagePath);
    if (!sniffImageKind(image)) throw new SampleStorageError('Ảnh mẫu không hợp lệ.');
    const dir = path.join(getProofDir(), taskId);
    fs.mkdirSync(dir, { recursive: true });
    const storedPath = path.join(dir, 'sample.jpg');
    fs.writeFileSync(storedPath, image);
    db.prepare('UPDATE tasks SET sample_stored_path = ? WHERE id = ?').run(storedPath, taskId);
    return { pending, image, storedPath };
  } catch (error) {
    throw new SampleStorageError('Không lưu được ảnh mẫu. Vui lòng gửi lại ảnh.', { cause: error });
  }
}

export async function recordAdminSampleProof(
  input: {
    adminChatId: string;
    taskId: string;
    zcaGroupId: string;
    sample: ReturnType<typeof storeTaskSample>;
    now?: number;
  },
  database?: Database.Database
): Promise<string> {
  const db = dbOf(database);
  const now = input.now ?? Date.now();
  const { pending, image, storedPath } = input.sample;
  const pendingCreatedAt = pending.createdAt;
  const taskMeta = db
    .prepare(`SELECT post_type_locked, engine FROM tasks WHERE id = ?`)
    .get(input.taskId) as { post_type_locked: number; engine: string } | undefined;
  const isHybrid = (taskMeta?.engine || getTaskproofSetting('taskproof_engine', db)) !== 'sift';
  if (isHybrid && geminiApiKey()) {
    try {
      const sampleJpeg = await compressProofJpeg(image).catch(() => image);
      const model = getTaskproofSetting('gemini_model', db);
      const meta = await analyzeSamplePost(sampleJpeg, model);
      if (taskMeta && taskMeta.post_type_locked === 0 && meta.is_video_post) {
        db.prepare(`UPDATE tasks SET post_type = 'video', sample_meta = ? WHERE id = ?`).run(
          JSON.stringify(meta),
          input.taskId
        );
      } else {
        db.prepare(`UPDATE tasks SET sample_meta = ? WHERE id = ?`).run(JSON.stringify(meta), input.taskId);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[TaskProof] Không đọc được ảnh mẫu bằng Gemini:', msg);
    }
  }
  if (isHybrid) {
    clearSamplePending(input.adminChatId, db, pendingCreatedAt);
    return 'Đã lưu ảnh mẫu để đối chiếu minh chứng.';
  }

  const member = resolveAdminMember(input.zcaGroupId, db);
  const photoUrl = pending.photoUrl || 'sample://admin';
  clearSamplePending(input.adminChatId, db, pendingCreatedAt);
  if (!member) {
    return [
      'Đã lưu ảnh mẫu để đối chiếu minh chứng.',
      'Chưa tính ảnh đó cho admin. Đặt UID thành viên nhóm vào ô "Admin zca UID" trên Web UI nếu muốn tính.',
    ].join(' ');
  }

  const submissionId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO submissions
       (id, task_id, uid_from, display_name, image_url, stored_path, match_score, created_at, proof_origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sample')`
  ).run(
    submissionId,
    input.taskId,
    member.userId,
    member.displayName,
    photoUrl,
    storedPath,
    1,
    now
  );

  const closed = closeTaskIfQuotaReached(db, input.taskId);
  if (closed) {
    try {
      await kickTaskCompletionReport(input.taskId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[TaskProof] kick báo cáo sau ảnh mẫu lỗi:', msg);
    }
  }
  return `Đã tính ảnh mẫu là minh chứng của ${member.displayName}.`;
}
