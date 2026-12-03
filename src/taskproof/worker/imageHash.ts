/**
 * dHash 64-bit và JPEG 768px cho Gemini. Không thêm runtime ML.
 */

import sharp from 'sharp';
import { configureSharpLimits } from '../sharpConfig';

configureSharpLimits();

function dhashFromRaw(data: Buffer): string {
  let bits = 0n;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const idx = row * 9 + col;
      bits = (bits << 1n) | (data[idx] > data[idx + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export async function computeDHashOnly(imageBuffer: Buffer): Promise<string> {
  const { data } = await sharp(imageBuffer, { failOn: 'none', animated: false })
    .rotate()
    .resize(9, 8, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return dhashFromRaw(data);
}

export async function compressProofJpeg(imageBuffer: Buffer): Promise<Buffer> {
  return sharp(imageBuffer, { failOn: 'none', animated: false })
    .rotate()
    .resize({ width: 768, withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
}

export async function computeDHash(imageBuffer: Buffer): Promise<{
  hashHex: string;
  resizedJpeg: Buffer;
}> {
  const rotated = sharp(imageBuffer, { failOn: 'none', animated: false }).rotate();
  const [{ data }, resizedJpeg] = await Promise.all([
    rotated.clone().resize(9, 8, { fit: 'fill' }).grayscale().raw().toBuffer({ resolveWithObject: true }),
    rotated.clone().resize({ width: 768, withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer(),
  ]);
  return { hashHex: dhashFromRaw(data), resizedJpeg };
}

export function hammingDistance(hexA: string, hexB: string): number {
  let xor = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}
