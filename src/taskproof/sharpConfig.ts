import sharp from 'sharp';

let configured = false;

/** Giới hạn cache và luồng libvips cho container 512MB RAM. */
export function configureSharpLimits(): void {
  if (configured) return;
  configured = true;
  sharp.cache({ memory: 20, files: 0 });
  sharp.concurrency(1);
}
