import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareReportAttachments,
  prepareZcaImageAttachment,
} from '../../src/taskproof/worker/reportAlbum';
import {
  reportAlbumBatchSize,
  reportAlbumSendTimeoutMs,
  REPORT_ALBUM_TIMEOUT_CAP_MS,
  sendOneProofAlbum,
} from '../../src/taskproof/reportSendPlan';
import { chunkAttachments } from '../../src/taskproof/worker/zcaAdapter';

describe('reportAlbum & zca multi-image batching', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves original JPEG, PNG, and WebP buffers untouched when unrotated', async () => {
    const jpeg = await sharp({
      create: { width: 120, height: 240, channels: 3, background: { r: 10, g: 80, b: 160 } },
    })
      .jpeg({ quality: 92 })
      .toBuffer();
    const png = await sharp({
      create: { width: 90, height: 150, channels: 4, background: { r: 20, g: 200, b: 90, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const webp = await sharp({
      create: { width: 80, height: 80, channels: 3, background: { r: 220, g: 40, b: 40 } },
    })
      .webp()
      .toBuffer();

    const aJpg = await prepareZcaImageAttachment(jpeg, 0);
    const aPng = await prepareZcaImageAttachment(png, 1);
    const aWebp = await prepareZcaImageAttachment(webp, 2);

    expect(aJpg).not.toBeNull();
    expect(aJpg!.filename).toBe('proof-1.jpg');
    expect(aJpg!.data.equals(jpeg)).toBe(true);
    expect(aJpg!.metadata).toEqual({ totalSize: jpeg.length, width: 120, height: 240 });

    expect(aPng).not.toBeNull();
    expect(aPng!.filename).toBe('proof-2.png');
    expect(aPng!.data.equals(png)).toBe(true);
    expect(aPng!.metadata).toEqual({ totalSize: png.length, width: 90, height: 150 });

    expect(aWebp).not.toBeNull();
    expect(aWebp!.filename).toBe('proof-3.webp');
    expect(aWebp!.data.equals(webp)).toBe(true);
    expect(aWebp!.metadata).toEqual({ totalSize: webp.length, width: 80, height: 80 });
  });

  it('auto-rotates EXIF-oriented images into baseline JPEG and rejects corrupt buffers', async () => {
    const rotated = await sharp({
      create: { width: 100, height: 60, channels: 3, background: { r: 40, g: 50, b: 60 } },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const prepared = await prepareZcaImageAttachment(rotated, 0);
    expect(prepared).not.toBeNull();
    expect(prepared!.filename).toBe('proof-1.jpg');
    expect(prepared!.metadata.width).toBe(60);
    expect(prepared!.metadata.height).toBe(100);
    const outMeta = await sharp(prepared!.data).metadata();
    expect(outMeta.isProgressive).toBe(false);

    expect(await prepareZcaImageAttachment(Buffer.from('not-an-image'), 0)).toBeNull();
    expect(await prepareZcaImageAttachment(Buffer.alloc(0), 0)).toBeNull();
  });

  it('reads jailed local files, blocks path traversal, falls back to downloadImage, and skips dead items', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-album-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-outside-'));
    dirs.push(root, outsideDir);

    const localJpg = await sharp({
      create: { width: 110, height: 110, channels: 3, background: { r: 15, g: 90, b: 200 } },
    })
      .jpeg()
      .toBuffer();
    const remoteJpg = await sharp({
      create: { width: 140, height: 220, channels: 3, background: { r: 200, g: 90, b: 15 } },
    })
      .jpeg()
      .toBuffer();

    const taskDir = path.join(root, 't1');
    fs.mkdirSync(taskDir, { recursive: true });
    const localPath = path.join(taskDir, 's1.jpg');
    fs.writeFileSync(localPath, localJpg);

    const secretPath = path.join(outsideDir, 'secret.jpg');
    fs.writeFileSync(secretPath, localJpg);

    const downloadImage = vi.fn(async (url: string) => {
      if (url === 'https://cdn.example/s2.jpg') return remoteJpg;
      return null;
    });

    const result = await prepareReportAttachments(
      [
        { id: 's1', stored_path: localPath, image_url: 'https://cdn.example/s1.jpg' },
        { id: 's2', stored_path: path.join(taskDir, 'missing.jpg'), image_url: 'https://cdn.example/s2.jpg' },
        { id: 's3-trav', stored_path: secretPath, image_url: 'http://insecure.example/x.jpg' },
        { id: 's4-corrupt', stored_path: null, image_url: 'https://cdn.example/dead.jpg' },
      ],
      { proofDir: root, downloadImage }
    );

    expect(downloadImage).toHaveBeenCalledTimes(2);
    expect(downloadImage).toHaveBeenCalledWith('https://cdn.example/s2.jpg');
    expect(downloadImage).toHaveBeenCalledWith('https://cdn.example/dead.jpg');
    expect(result.skipped).toBe(2);
    expect(result.attachments).toHaveLength(2);
    expect(result.attachments[0].data.equals(localJpg)).toBe(true);
    expect(result.attachments[1].data.equals(remoteJpg)).toBe(true);
  });

  it('chunks attachments cleanly according to maxPerBatch', () => {
    expect(chunkAttachments([], 9)).toEqual([]);
    expect(chunkAttachments([1, 2, 3], 9)).toEqual([[1, 2, 3]]);
    expect(chunkAttachments([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('keeps every proof in one album and retries a photo Zalo did not accept', async () => {
    expect(reportAlbumBatchSize(50)).toBe(50);
    expect(reportAlbumBatchSize(undefined)).toBe(9);
    expect(chunkAttachments(Array.from({ length: 18 }, (_, i) => i), reportAlbumBatchSize(50))).toEqual([
      Array.from({ length: 18 }, (_, i) => i),
    ]);
    expect(reportAlbumSendTimeoutMs(18)).toBe(25_000 * 18 + 30_000);
    expect(reportAlbumSendTimeoutMs(10_000)).toBe(REPORT_ALBUM_TIMEOUT_CAP_MS);

    const posts: Array<{ index: number; total: number; groupLayoutId: string; clientId: string }> = [];
    let flakes = 0;
    const result = await sendOneProofAlbum({
      attachments: Array.from({ length: 18 }, (_, i) => i),
      msg: '',
      gapMs: 0,
      attempts: 2,
      now: () => 1_000,
      sleep: async () => {},
      upload: async (id) => ({ photoId: String(id) }),
      postPhoto: async (photo) => {
        if (photo.index === 10 && flakes === 0) {
          flakes += 1;
          throw new Error('not in album');
        }
        posts.push({
          index: photo.index,
          total: photo.total,
          groupLayoutId: photo.groupLayoutId,
          clientId: photo.clientId,
        });
      },
    });

    expect(result).toEqual({ sent: 18, batches: 1 });
    expect(new Set(posts.map((post) => post.groupLayoutId))).toEqual(new Set(['1000']));
    expect(posts.map((post) => post.index)).toEqual(Array.from({ length: 18 }, (_, i) => i));
    expect(posts.every((post) => post.total === 18)).toBe(true);
    expect(posts[10].clientId).not.toBe('1010');
  });

  it('stops the album when a photo still fails after its retries', async () => {
    const postPhoto = vi.fn(async () => {
      throw new Error('still down');
    });
    await expect(
      sendOneProofAlbum({
        attachments: [1, 2],
        gapMs: 0,
        attempts: 2,
        sleep: async () => {},
        upload: async (id) => ({ photoId: String(id) }),
        postPhoto,
      })
    ).rejects.toThrow('still down');
    expect(postPhoto).toHaveBeenCalledTimes(2);
  });
});
