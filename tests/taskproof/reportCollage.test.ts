import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  buildReportCollage,
  computeCollageLayout,
  MAX_COLLAGE_EDGE,
} from '../../src/taskproof/records/reportCollage';

async function makeTestImage(
  width: number,
  height: number,
  color: { r: number; g: number; b: number; alpha?: number },
  format: 'jpeg' | 'png' = 'jpeg'
): Promise<Buffer> {
  const base = sharp({
    create: {
      width,
      height,
      channels: format === 'png' ? 4 : 3,
      background: color,
    },
  });
  return format === 'png' ? base.png().toBuffer() : base.jpeg({ quality: 85 }).toBuffer();
}

describe('computeCollageLayout', () => {
  it('keeps canvas dimensions within maxEdge and avoids overlapping tiles', () => {
    for (const count of [2, 3, 4, 5, 6, 9, 13, 26]) {
      const layout = computeCollageLayout(count, 9 / 16);
      expect(layout.canvasW).toBeLessThanOrEqual(MAX_COLLAGE_EDGE);
      expect(layout.canvasH).toBeLessThanOrEqual(MAX_COLLAGE_EDGE);
      expect(layout.positions).toHaveLength(count);
      expect(layout.cellW).toBeGreaterThan(0);
      expect(layout.cellH).toBeGreaterThan(0);

      for (let i = 0; i < count; i += 1) {
        const a = layout.positions[i];
        expect(a.left).toBeGreaterThanOrEqual(0);
        expect(a.top).toBeGreaterThanOrEqual(0);
        expect(a.left + layout.cellW).toBeLessThanOrEqual(layout.canvasW);
        expect(a.top + layout.cellH).toBeLessThanOrEqual(layout.canvasH);
        for (let j = i + 1; j < count; j += 1) {
          const b = layout.positions[j];
          const overlapX = a.left < b.left + layout.cellW && b.left < a.left + layout.cellW;
          const overlapY = a.top < b.top + layout.cellH && b.top < a.top + layout.cellH;
          expect(overlapX && overlapY).toBe(false);
        }
      }
    }
  });

  it('picks balanced grids for portrait screenshots and centers partial last rows', () => {
    const two = computeCollageLayout(2, 9 / 16);
    expect(two.cols).toBe(2);
    expect(two.rows).toBe(1);

    const four = computeCollageLayout(4, 9 / 16);
    expect(four.cols).toBe(2);
    expect(four.rows).toBe(2);

    const six = computeCollageLayout(6, 9 / 16);
    expect(six.cols).toBe(3);
    expect(six.rows).toBe(2);

    const five = computeCollageLayout(5, 9 / 16);
    expect(five.cols).toBe(3);
    expect(five.rows).toBe(2);
    // Last row (indices 3, 4) should be horizontally symmetric in the canvas
    const row2LeftMargin = five.positions[3].left;
    const row2RightMargin = five.canvasW - (five.positions[4].left + five.cellW);
    expect(Math.abs(row2LeftMargin - row2RightMargin)).toBeLessThanOrEqual(1);
  });
});

describe('buildReportCollage', () => {
  it('returns null for an empty array or all-corrupt inputs', async () => {
    expect(await buildReportCollage([])).toBeNull();
    expect(await buildReportCollage([Buffer.from('not-an-image'), Buffer.alloc(0)])).toBeNull();
  });

  it('returns a baseline JPEG for a single valid image', async () => {
    const img = await makeTestImage(720, 1280, { r: 30, g: 120, b: 220 });
    const result = await buildReportCollage([img]);
    expect(result).not.toBeNull();
    expect(result!.included).toBe(1);
    expect(result!.skipped).toBe(0);

    const meta = await sharp(result!.buffer).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.isProgressive).toBe(false);
  });

  it('combines mixed portrait, landscape, and PNG images into one baseline JPEG collage', async () => {
    const images = [
      await makeTestImage(900, 1600, { r: 255, g: 80, b: 80 }),
      await makeTestImage(1600, 900, { r: 80, g: 200, b: 120 }),
      await makeTestImage(800, 1200, { r: 60, g: 140, b: 240, alpha: 0.8 }, 'png'),
      await makeTestImage(720, 1440, { r: 220, g: 180, b: 40 }),
    ];

    const result = await buildReportCollage(images);
    expect(result).not.toBeNull();
    expect(result!.included).toBe(4);
    expect(result!.skipped).toBe(0);
    expect(result!.width).toBeLessThanOrEqual(MAX_COLLAGE_EDGE);
    expect(result!.height).toBeLessThanOrEqual(MAX_COLLAGE_EDGE);

    const meta = await sharp(result!.buffer).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.isProgressive).toBe(false);
    expect(meta.width).toBe(result!.width);
    expect(meta.height).toBe(result!.height);
  });

  it('skips corrupt buffers and still produces a collage from valid ones', async () => {
    const validA = await makeTestImage(540, 960, { r: 10, g: 20, b: 30 });
    const validB = await makeTestImage(540, 960, { r: 200, g: 100, b: 50 });
    const corrupt = Buffer.from('corrupt-image-bytes');

    const result = await buildReportCollage([validA, corrupt, validB]);
    expect(result).not.toBeNull();
    expect(result!.included).toBe(2);
    expect(result!.skipped).toBe(1);

    const meta = await sharp(result!.buffer).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.isProgressive).toBe(false);
  });
});
