/**
 * Một album Zalo (một groupLayoutId).
 * zca-js đăng mọi ảnh của album cùng lúc. Zalo trả thành công nhưng bỏ bớt ảnh
 * khi album lớn. Ta tải và gửi từng ảnh theo thứ tự, cùng một album, và chỉ tính
 * ảnh khi Zalo nhận đúng ô đó.
 */

export const REPORT_ALBUM_PART_GAP_MS = 200;
export const REPORT_ALBUM_PART_ATTEMPTS = 3;
export const REPORT_ALBUM_TIMEOUT_CAP_MS = 15 * 60_000;
const FALLBACK_ALBUM_SIZE = 9;

export interface UploadedProofPhoto {
  photoId: string;
  width: number;
  height: number;
  totalSize: number;
  normalUrl: string;
  hdUrl: string;
  thumbUrl: string;
}

export interface ProofAlbumPhotoPost<TUploaded> {
  uploaded: TUploaded;
  index: number;
  total: number;
  groupLayoutId: string;
  desc: string;
  clientId: string;
}

/** sharefile.max_file là trần của Zalo. Không có trần thì giữ 9 ảnh mỗi album. */
export function reportAlbumBatchSize(serverMaxFile: unknown): number {
  const server = Number(serverMaxFile);
  if (Number.isFinite(server) && server >= 1) return Math.floor(server);
  return FALLBACK_ALBUM_SIZE;
}

/** Thời gian official bot chờ worker gửi hết ảnh, theo số ảnh. */
export function reportAlbumSendTimeoutMs(photoCount: number): number {
  const count = Number(photoCount);
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  return Math.min(REPORT_ALBUM_TIMEOUT_CAP_MS, 25_000 * n + 30_000);
}

/** Worker gọi report-now phải dài hơn lần gửi album dài nhất. */
export const REPORT_NOW_TIMEOUT_MS = REPORT_ALBUM_TIMEOUT_CAP_MS + 60_000;

export async function sendOneProofAlbum<T, TUploaded>(input: {
  attachments: T[];
  msg?: string;
  upload: (attachment: T) => Promise<TUploaded>;
  postPhoto: (photo: ProofAlbumPhotoPost<TUploaded>) => Promise<unknown>;
  gapMs?: number;
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<{ sent: number; batches: number }> {
  const attachments = input.attachments;
  if (attachments.length === 0) return { sent: 0, batches: 0 };

  const gapMs = input.gapMs ?? REPORT_ALBUM_PART_GAP_MS;
  const attempts = Math.max(1, input.attempts ?? REPORT_ALBUM_PART_ATTEMPTS);
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const base = input.now?.() ?? Date.now();
  const groupLayoutId = String(base);
  const total = attachments.length;
  const desc = input.msg ?? '';

  const uploaded: TUploaded[] = [];
  for (const attachment of attachments) {
    uploaded.push(await withAttempts(attempts, gapMs, sleep, () => input.upload(attachment)));
  }

  for (let index = 0; index < uploaded.length; index += 1) {
    await withAttempts(attempts, gapMs, sleep, (attempt) =>
      input.postPhoto({
        uploaded: uploaded[index],
        index,
        total,
        groupLayoutId,
        desc,
        clientId: String(base + index + (attempt - 1) * total),
      })
    );
    if (index < uploaded.length - 1 && gapMs > 0) await sleep(gapMs);
  }

  return { sent: total, batches: 1 };
}

async function withAttempts<T>(
  attempts: number,
  gapMs: number,
  sleep: (ms: number) => Promise<void>,
  run: (attempt: number) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run(attempt);
    } catch (err) {
      lastError = err;
      if (attempt < attempts && gapMs > 0) await sleep(gapMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('proof photo was not accepted');
}
