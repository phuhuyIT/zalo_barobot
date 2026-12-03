/**
 * Công tắc hybrid / sift. Process 1 ghi taskproof_settings.
 * Worker chỉ bật hoặc tắt tiến trình SIFT.
 */

export type VerificationEngineMode = 'hybrid' | 'sift';

export const SIFT_FALLBACK_NOTE = [
  'SIFT chỉ kiểm tra ảnh có đúng bài viết hay không.',
  'Không đánh giá Like, Bình luận, hay Chia sẻ.',
  'Task đang mở vẫn lưu yêu cầu hành động nhưng không kiểm tra.',
  'Một ảnh khớp là hoàn thành, kể cả thành viên mới gửi một trong hai ảnh.',
].join(' ');

export function formatEngineReply(mode: VerificationEngineMode, changed: boolean): string {
  const line = changed ? `Đã chuyển engine sang ${mode}.` : `Engine hiện tại: ${mode}.`;
  if (mode === 'sift' && changed) return `${line}\n${SIFT_FALLBACK_NOTE}`;
  return line;
}
