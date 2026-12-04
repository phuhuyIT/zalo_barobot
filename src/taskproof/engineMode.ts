/**
 * Công tắc hybrid / sift. Process 1 ghi taskproof_settings.
 * Worker chỉ bật hoặc tắt tiến trình SIFT.
 */

export type VerificationEngineMode = 'hybrid' | 'sift';

export const SIFT_FALLBACK_NOTE = [
  'Mặc định cho task mới là SIFT.',
  'SIFT chỉ kiểm tra ảnh có đúng bài viết hay không, không đánh giá Like, Bình luận, hay Chia sẻ.',
  'Task đã tạo trước đó vẫn giữ nguyên engine lúc tạo.',
].join(' ');

export function formatEngineReply(mode: VerificationEngineMode, changed: boolean): string {
  const line = changed
    ? `Đã đặt engine mặc định cho task mới sang ${mode}.`
    : `Engine mặc định hiện tại cho task mới: ${mode}.`;
  if (mode === 'sift' && changed) return `${line}\n${SIFT_FALLBACK_NOTE}`;
  return line;
}
