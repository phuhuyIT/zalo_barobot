/**
 * reportCollage.ts
 *
 * Ghép tất cả ảnh minh chứng của 1 task thành 1 ảnh JPEG duy nhất
 * vì Zalo Bot sendPhoto chỉ hỗ trợ gửi 1 ảnh mỗi tin nhắn.
 */

import sharp from 'sharp';
import { configureSharpLimits } from '../sharpConfig';
import { toReportJpeg } from './reportJpeg';

configureSharpLimits();

export const MAX_COLLAGE_EDGE = 2048;
export const MAX_COLLAGE_BYTES = 1_800_000;
const CANVAS_BG = '#e2e8f0';
const CELL_BG = '#ffffff';
const DEFAULT_ASPECT_RATIO = 0.5625; // 9:16 portrait screenshot

export interface CollageLayout {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  gap: number;
  canvasW: number;
  canvasH: number;
  positions: Array<{ left: number; top: number }>;
}

export interface CollageResult {
  buffer: Buffer;
  included: number;
  skipped: number;
  width: number;
  height: number;
}

interface InspectedImage {
  buf: Buffer;
  aspectRatio: number;
}

function clampAspectRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return DEFAULT_ASPECT_RATIO;
  return Math.min(1.8, Math.max(0.45, ratio));
}

function chooseGap(count: number): number {
  if (count > 25) return 4;
  if (count > 12) return 8;
  return 12;
}

function buildPositions(
  count: number,
  cols: number,
  rows: number,
  cellW: number,
  cellH: number,
  gap: number,
  canvasW: number
): Array<{ left: number; top: number }> {
  const positions: Array<{ left: number; top: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const itemsInRow = row === rows - 1 ? count - row * cols : cols;
    const rowWidth = itemsInRow * cellW + (itemsInRow - 1) * gap;
    const rowStartX = Math.floor((canvasW - rowWidth) / 2);
    positions.push({
      left: rowStartX + col * (cellW + gap),
      top: gap + row * (cellH + gap),
    });
  }
  return positions;
}

/** Computes a balanced grid layout within maxEdge that maximizes individual tile area. */
export function computeCollageLayout(
  count: number,
  tileAspectRatio: number,
  maxEdge: number = MAX_COLLAGE_EDGE
): CollageLayout {
  const safeCount = Math.max(1, Math.floor(count));
  const ratio = clampAspectRatio(tileAspectRatio);
  const gap = chooseGap(safeCount);

  interface Candidate {
    cols: number;
    rows: number;
    cellW: number;
    cellH: number;
    canvasW: number;
    canvasH: number;
    area: number;
    emptySlots: number;
    squarenessDiff: number;
  }

  let best: Candidate | null = null;
  for (let cols = 1; cols <= safeCount; cols += 1) {
    const rows = Math.ceil(safeCount / cols);
    const maxCellW = Math.floor((maxEdge - gap * (cols + 1)) / cols);
    const maxCellH = Math.floor((maxEdge - gap * (rows + 1)) / rows);
    if (maxCellW < 16 || maxCellH < 16) continue;

    let cellW: number;
    let cellH: number;
    if (maxCellW / ratio <= maxCellH) {
      cellW = maxCellW;
      cellH = Math.min(maxCellH, Math.max(1, Math.round(maxCellW / ratio)));
    } else {
      cellH = maxCellH;
      cellW = Math.min(maxCellW, Math.max(1, Math.round(maxCellH * ratio)));
    }

    const canvasW = cols * cellW + (cols + 1) * gap;
    const canvasH = rows * cellH + (rows + 1) * gap;
    const candidate: Candidate = {
      cols,
      rows,
      cellW,
      cellH,
      canvasW,
      canvasH,
      area: cellW * cellH,
      emptySlots: cols * rows - safeCount,
      squarenessDiff: Math.abs(Math.log(canvasW / canvasH)),
    };

    if (!best) {
      best = candidate;
      continue;
    }

    const areaThreshold = best.area * 0.99;
    if (candidate.area > best.area * 1.01) {
      best = candidate;
    } else if (candidate.area >= areaThreshold) {
      if (
        candidate.emptySlots < best.emptySlots ||
        (candidate.emptySlots === best.emptySlots &&
          (candidate.squarenessDiff < best.squarenessDiff ||
            (candidate.squarenessDiff === best.squarenessDiff && candidate.area > best.area)))
      ) {
        best = candidate;
      }
    }
  }

  if (!best) {
    const cols = Math.ceil(Math.sqrt(safeCount));
    const rows = Math.ceil(safeCount / cols);
    const fallbackGap = 2;
    const cellW = Math.max(1, Math.floor((maxEdge - fallbackGap * (cols + 1)) / cols));
    const cellH = Math.max(1, Math.floor((maxEdge - fallbackGap * (rows + 1)) / rows));
    const canvasW = cols * cellW + (cols + 1) * fallbackGap;
    const canvasH = rows * cellH + (rows + 1) * fallbackGap;
    return {
      cols,
      rows,
      cellW,
      cellH,
      gap: fallbackGap,
      canvasW,
      canvasH,
      positions: buildPositions(safeCount, cols, rows, cellW, cellH, fallbackGap, canvasW),
    };
  }

  return {
    cols: best.cols,
    rows: best.rows,
    cellW: best.cellW,
    cellH: best.cellH,
    gap,
    canvasW: best.canvasW,
    canvasH: best.canvasH,
    positions: buildPositions(
      safeCount,
      best.cols,
      best.rows,
      best.cellW,
      best.cellH,
      gap,
      best.canvasW
    ),
  };
}

function medianAspectRatio(items: InspectedImage[]): number {
  const sorted = items.map((item) => item.aspectRatio).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

async function inspectImage(buf: Buffer): Promise<InspectedImage | null> {
  if (!buf || buf.length === 0) return null;
  const meta = await sharp(buf, { failOn: 'none', animated: false })
    .metadata()
    .catch(() => null);
  if (!meta || !meta.width || !meta.height) return null;
  const rotated = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  const width = rotated ? meta.height : meta.width;
  const height = rotated ? meta.width : meta.height;
  if (width <= 0 || height <= 0) return null;
  return { buf, aspectRatio: width / height };
}

async function encodeSingleResult(
  buf: Buffer,
  skipped: number
): Promise<CollageResult | null> {
  try {
    const out = await toReportJpeg(buf);
    const meta = await sharp(out, { failOn: 'none', animated: false }).metadata();
    return {
      buffer: out,
      included: 1,
      skipped,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
    };
  } catch {
    return null;
  }
}

async function enforceMaxCollageBytes(
  initial: Buffer,
  canvasW: number,
  canvasH: number
): Promise<{ buffer: Buffer; width: number; height: number }> {
  let out = initial;
  let width = canvasW;
  let height = canvasH;

  if (out.length > MAX_COLLAGE_BYTES) {
    out = await sharp(out, { failOn: 'none', animated: false })
      .jpeg({ quality: 68, progressive: false, chromaSubsampling: '4:2:0' })
      .toBuffer();
  }

  if (out.length > MAX_COLLAGE_BYTES) {
    out = await sharp(out, { failOn: 'none', animated: false })
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 70, progressive: false, chromaSubsampling: '4:2:0' })
      .toBuffer();
    const meta = await sharp(out, { failOn: 'none', animated: false })
      .metadata()
      .catch(() => null);
    if (meta?.width && meta?.height) {
      width = meta.width;
      height = meta.height;
    }
  }

  return { buffer: out, width, height };
}

/** Stitches multiple image buffers into one baseline JPEG collage suitable for Zalo sendPhoto. */
export async function buildReportCollage(images: Buffer[]): Promise<CollageResult | null> {
  if (images.length === 0) return null;

  const valid: InspectedImage[] = [];
  let skipped = 0;
  for (const buf of images) {
    const inspected = await inspectImage(buf);
    if (inspected) valid.push(inspected);
    else skipped += 1;
  }

  if (valid.length === 0) return null;
  if (valid.length === 1) {
    return encodeSingleResult(valid[0].buf, skipped);
  }

  while (valid.length >= 2) {
    const layout = computeCollageLayout(valid.length, medianAspectRatio(valid));
    const tiles: Buffer[] = [];
    let failedIndex = -1;

    for (let i = 0; i < valid.length; i += 1) {
      try {
        const tile = await sharp(valid[i].buf, { failOn: 'none', animated: false })
          .rotate()
          .resize({
            width: layout.cellW,
            height: layout.cellH,
            fit: 'contain',
            background: CELL_BG,
          })
          .flatten({ background: CELL_BG })
          .jpeg({ quality: 92, progressive: false })
          .toBuffer();
        tiles.push(tile);
      } catch {
        failedIndex = i;
        break;
      }
    }

    if (failedIndex >= 0) {
      valid.splice(failedIndex, 1);
      skipped += 1;
      continue;
    }

    const composites = tiles.map((input, idx) => ({
      input,
      left: layout.positions[idx].left,
      top: layout.positions[idx].top,
    }));

    const rawCanvas = await sharp({
      create: {
        width: layout.canvasW,
        height: layout.canvasH,
        channels: 3,
        background: CANVAS_BG,
      },
    })
      .composite(composites)
      .jpeg({ quality: 80, progressive: false, chromaSubsampling: '4:2:0' })
      .toBuffer();

    const sized = await enforceMaxCollageBytes(rawCanvas, layout.canvasW, layout.canvasH);
    return {
      buffer: sized.buffer,
      included: valid.length,
      skipped,
      width: sized.width,
      height: sized.height,
    };
  }

  if (valid.length === 1) {
    return encodeSingleResult(valid[0].buf, skipped);
  }
  return null;
}
