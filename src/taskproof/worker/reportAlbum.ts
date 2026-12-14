/**
 * reportAlbum.ts
 *
 * Đọc và chuẩn hóa từng ảnh minh chứng (giữ nguyên từng ảnh gốc thay vì ghép collage)
 * để worker gửi qua zca-js thành 1 tin nhắn nhiều ảnh (album) tới admin cá nhân.
 */

import fsp from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { configureSharpLimits } from '../sharpConfig';
import { ZcaImageAttachment } from './zcaAdapter';

configureSharpLimits();

export const MAX_SINGLE_IMAGE_BYTES = 15 * 1024 * 1024;
const OVERSIZED_MAX_EDGE = 2560;

export interface ReportAlbumSubmissionInput {
  id: string;
  stored_path: string | null;
  image_url: string;
}

export interface PreparedReportAttachments {
  attachments: ZcaImageAttachment[];
  skipped: number;
}

const DIRECT_FORMAT_EXT = new Map<string, 'jpg' | 'png' | 'webp'>([
  ['jpeg', 'jpg'],
  ['png', 'png'],
  ['webp', 'webp'],
]);

function isHttpsUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

function resolveInsideRoot(rootDir: string, filePath: string): string | null {
  if (!filePath || !rootDir) return null;
  const root = path.resolve(rootDir);
  const resolved = path.resolve(filePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

/**
 * Chuẩn hóa một ảnh đơn lẻ thành AttachmentSource cho zca-js.
 * Giữ nguyên buffer gốc với JPEG/PNG/WebP không xoay EXIF và dưới ngưỡng dung lượng.
 */
export async function prepareZcaImageAttachment(
  raw: Buffer,
  index: number
): Promise<ZcaImageAttachment | null> {
  if (!raw || raw.length === 0) return null;

  const meta = await sharp(raw)
    .metadata()
    .catch(() => null);
  if (!meta) return null;

  const directExt = meta.format ? DIRECT_FORMAT_EXT.get(meta.format) : undefined;
  const width = Number(meta.width || 0);
  const height = Number(meta.height || 0);
  const unrotated = meta.orientation === undefined || meta.orientation === 1;

  if (directExt && width > 0 && height > 0 && unrotated && raw.length <= MAX_SINGLE_IMAGE_BYTES) {
    return {
      data: raw,
      filename: `proof-${index + 1}.${directExt}`,
      metadata: {
        totalSize: raw.length,
        width,
        height,
      },
    };
  }

  try {
    let encoded = await sharp(raw)
      .rotate()
      .jpeg({ quality: 90, progressive: false, chromaSubsampling: '4:2:0' })
      .toBuffer({ resolveWithObject: true });

    if (encoded.data.length > MAX_SINGLE_IMAGE_BYTES) {
      encoded = await sharp(raw)
        .rotate()
        .resize({
          width: OVERSIZED_MAX_EDGE,
          height: OVERSIZED_MAX_EDGE,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality: 82, progressive: false, chromaSubsampling: '4:2:0' })
        .toBuffer({ resolveWithObject: true });
    }

    const outWidth = Number(encoded.info.width || 0);
    const outHeight = Number(encoded.info.height || 0);
    if (encoded.data.length === 0 || outWidth <= 0 || outHeight <= 0) return null;

    return {
      data: encoded.data,
      filename: `proof-${index + 1}.jpg`,
      metadata: {
        totalSize: encoded.data.length,
        width: outWidth,
        height: outHeight,
      },
    };
  } catch {
    return null;
  }
}

async function loadSubmissionBytes(
  sub: ReportAlbumSubmissionInput,
  proofDir: string,
  downloadImage: (url: string) => Promise<Buffer | null>
): Promise<Buffer | null> {
  if (sub.stored_path) {
    const jailed = resolveInsideRoot(proofDir, sub.stored_path);
    if (jailed) {
      try {
        const stat = await fsp.stat(jailed);
        if (stat.isFile()) {
          const buf = await fsp.readFile(jailed);
          if (buf.length > 0) return buf;
        }
      } catch {
        // file đã mất hoặc chưa ghi kịp — thử tải lại từ CDN nếu có
      }
    }
  }
  if (isHttpsUrl(sub.image_url)) {
    try {
      const buf = await downloadImage(sub.image_url);
      if (buf && buf.length > 0) return buf;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Đọc tuần tự từng ảnh minh chứng (tránh tốn RAM trên container 512MB)
 * và trả danh sách attachment để gửi trong 1 album zca-js.
 */
export async function prepareReportAttachments(
  submissions: ReportAlbumSubmissionInput[],
  deps: {
    proofDir: string;
    downloadImage: (url: string) => Promise<Buffer | null>;
  }
): Promise<PreparedReportAttachments> {
  const attachments: ZcaImageAttachment[] = [];
  let skipped = 0;

  for (const sub of submissions) {
    const raw = await loadSubmissionBytes(sub, deps.proofDir, deps.downloadImage);
    if (!raw) {
      skipped += 1;
      console.warn(`[TaskProofWorker] Bỏ qua ảnh báo cáo thiếu bytes ${sub.id}`);
      continue;
    }
    const prepared = await prepareZcaImageAttachment(raw, attachments.length);
    if (!prepared) {
      skipped += 1;
      console.warn(`[TaskProofWorker] Bỏ qua ảnh báo cáo hỏng ${sub.id}`);
      continue;
    }
    attachments.push(prepared);
  }

  return { attachments, skipped };
}
