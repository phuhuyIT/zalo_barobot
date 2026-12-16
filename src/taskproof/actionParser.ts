/**
 * Việc cần làm trên một task: like, cmt, share.
 * Cờ viết tắt và chữ Việt không dấu. Không đụng Caption / SoLuong / HanChot.
 */

export type ActionType = 'like' | 'cmt' | 'share';

export interface ParsedTaskSpec {
  actions: ActionType[];
  /** undefined = chưa nói ảnh hay video. */
  postType?: 'image' | 'video';
  /** undefined = dùng mặc định hiện tại khi tạo task. */
  engine?: 'hybrid' | 'sift';
}

export const ACTION_LABELS: Record<ActionType, string> = {
  like: 'Like/Cảm xúc',
  cmt: 'Bình luận',
  share: 'Chia sẻ (Share)',
};

const MEMBER_ACTIONS: Record<ActionType, string> = {
  like: '👍 Thích',
  cmt: '💬 Bình luận',
  share: '🔁 Chia sẻ',
};

function uniqueActions(actions: ActionType[]): ActionType[] {
  return actions.filter((action, index) => actions.indexOf(action) === index);
}

export function memberActions(actions: ActionType[]): string {
  return uniqueActions(actions).map((action) => MEMBER_ACTIONS[action]).join('  ');
}

export function memberProofGuide(actions: ActionType[]): string {
  const lines = [memberActions(actions)];
  if (actions.includes('like') && actions.includes('cmt')) {
    lines.push('📸 Gửi ảnh bài gốc thấy rõ lượt thích và bình luận của bạn.');
  } else if (actions.includes('cmt')) {
    lines.push('📸 Gửi ảnh bài gốc có bình luận của bạn.');
  } else if (actions.includes('like')) {
    lines.push('📸 Gửi ảnh bài gốc đã thích.');
  }
  if (actions.includes('share')) lines.push('📸 Gửi ảnh bài đã chia sẻ trên trang cá nhân.');
  return lines.join('\n');
}

export function formatMissingProofReply(input: {
  link: string;
  required: ActionType[];
  hasLiked: boolean;
  hasCommented: boolean;
  hasShared: boolean;
}): string | null {
  const has: Record<ActionType, boolean> = {
    like: input.hasLiked,
    cmt: input.hasCommented,
    share: input.hasShared,
  };
  const required = uniqueActions(input.required);
  const missing = required.filter((action) => !has[action]);
  if (missing.length === 0) return null;
  return `⚠️ Còn thiếu\n${input.link}\n${memberProofGuide(missing)}`;
}

export function parseTaskSpec(input: string): ParsedTaskSpec {
  const normalized = (input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/https?:\/\/\S+/g, ' ');

  let postType: 'image' | 'video' | undefined;
  if (/\b(video|reel|reels|clip)\b/.test(normalized)) {
    postType = 'video';
  } else if (/\b(anh|image|photo|hinh)\b/.test(normalized)) {
    postType = 'image';
  }

  const actionSet = new Set<ActionType>();
  if (/\b(full|all|tat ca|ca 3|ba)\b/.test(normalized)) {
    actionSet.add('like');
    actionSet.add('cmt');
    actionSet.add('share');
  } else {
    if (/\b(like|thich|cam xuc|tim)\b/.test(normalized)) actionSet.add('like');
    if (/\b(cmt|comment|binh luan|bl)\b/.test(normalized)) actionSet.add('cmt');
    if (/\b(share|chia se|cs)\b/.test(normalized)) actionSet.add('share');
  }

  let engine: 'hybrid' | 'sift' | undefined;
  if (/\bsift\b/.test(normalized)) {
    engine = 'sift';
  } else if (/\bhybrid\b/.test(normalized)) {
    engine = 'hybrid';
  }

  return {
    actions: Array.from(actionSet),
    postType,
    ...(engine ? { engine } : {}),
  };
}

export function parseActionsJson(raw: string | null | undefined): ActionType[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const actions = parsed.filter(
      (item): item is ActionType => item === 'like' || item === 'cmt' || item === 'share'
    );
    return actions.length > 0 ? actions : null;
  } catch {
    return null;
  }
}
