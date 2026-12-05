/** Prompt for one member proof against the admin sample. The eval script imports this too. */

export interface ProofPromptInput {
  postType: 'image' | 'video';
  referenceText: string;
  requiredActions?: Array<'like' | 'cmt' | 'share'>;
  expectedPageName?: string;
  senderName?: string;
}

export function buildProofPrompt(params: ProofPromptInput): string {
  const postRule =
    params.postType === 'video'
      ? '   - VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY by Page name, caption opening, and video context.'
      : '   - IMAGE POST: Match by Page name, caption, and embedded photos/poster.';
  const sender = (params.senderName || '').trim();
  return [
    'You verify a Facebook task-proof screenshot.',
    'Image 1 is the SAMPLE of the target post. Do not copy Image 1\'s reactions or comments onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the group member.',
    ...(params.expectedPageName ? [`Expected author Page: "${params.expectedPageName}"`] : []),
    ...(sender ? [`Submitting member: "${sender}"`] : []),
    `Reference caption: "${params.referenceText || ''}"`,
    '',
    'Inspect ONLY Image 2 and fill these fields in order:',
    '1. detected_page_name: the Facebook Page name directly above the post timestamp (inside the bordered inner card if shared onto a personal profile). Do not put the personal profile owner\'s name here. Leave "" only if no Facebook post header is visible.',
    '2. sharer_name: if Image 2 shows an individual person sharing/embedding the Page post on their own personal profile or timeline (either a personal profile header above tabs, OR an outer personal post header with avatar + person\'s name wrapping a bordered inner Page card), write that individual person\'s name. Leave "" if Image 2 is the Page\'s own post directly (even if a banner like "Từ tin nhắn của bạn." or a toast like "Đã đăng!" appears at top) or if the outer account is an organization/Fanpage.',
    '3. screen_type:',
    '   - "shared_post" if sharer_name is non-empty (do not require "shared" / "đã chia sẻ").',
    '   - "original_post" if sharer_name is "" and Image 2 shows the Page\'s own post directly (feed view, post detail, or post with comments open).',
    '   - "other" otherwise.',
    '4. left_icon: inspect ONLY the post\'s Like/Reaction action button on Image 2 — it appears in one of two Facebook layouts:',
    '   - Compact bar: the single leftmost icon immediately left of the first count number ([icon] [count]  [comment] [count]  [share] [count]).',
    '   - Classic button bar: the leftmost Thích / Like button ([icon] Thích  |  Bình luận  |  Chia sẻ).',
    '   Ignore small overlapping colored reaction-summary circles at the far right of the row or on a separate reaction-count line. Return:',
    '   - "solid-blue" when that Like button/thumb is filled solid blue (or blue Thích/Like text + blue thumb)',
    '   - "solid-red" when that Like button shows a solid red heart or another filled colored reaction',
    '   - "gray-outline" when that Like thumb is hollow/unfilled (gray outline on light mode, or white/light-gray outline on dark mode)',
    '   - "not-visible" only if no post action bar is visible on Image 2',
    '5. matched_commenter: look at posted comment rows below the action bar (avatar + bold author name + text, emoji, heart, or standalone sticker; ignore empty "Viết bình luận..." / "Write a comment..." input boxes and comment counts).',
    '   - Return the commenter\'s name if a comment\'s author name is reasonably similar to Submitting member (ignore accents, word order, shortened/partial name, or minor spelling differences).',
    '   - Otherwise, if Submitting member is absent or uses a different alias, return the author name ONLY if that comment is marked "Vừa xong" / "Just now".',
    '   - Return "" if screen_type is not "original_post" or no qualifying comment is visible.',
    '6. is_facebook_ui: true if Image 2 is a Facebook mobile or web screen (light or dark mode, any language, cropped or full).',
    '7. is_same_post: true ONLY if detected_page_name matches Image 1 / Expected author Page (allow trailing "..." truncation if the visible prefix matches; a different Page reposting the same content is false) AND the post content matches Image 1 (a truncated caption ending in "... xem thêm" / "... More" counts).',
    postRule,
    '8. has_liked: true ONLY if screen_type is "original_post" and left_icon is "solid-blue" or "solid-red".',
    '9. has_commented: true ONLY if screen_type is "original_post" and matched_commenter is non-empty.',
    '10. has_shared: true ONLY if screen_type is "shared_post" and is_same_post is true.',
    '11. confidence: 0.0 to 1.0 for is_same_post. reject_reason: short Vietnamese reason if is_same_post is false, else "".',
    '',
    'Return JSON with keys in this exact order: detected_page_name, sharer_name, screen_type, left_icon, matched_commenter, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

/** Focused single-image prompt for verifying the Like button interior fill on an original post. */
export function buildLikeCheckPrompt(): string {
  return [
    'Inspect the Facebook post action bar in this screenshot (directly below the post photo/video/text).',
    'Locate ONLY the leftmost Like/Reaction button:',
    '- Compact bar: the single icon immediately left of the first count number ([icon] [count]  [comment] [count]  [share] [count]).',
    '- Classic button bar: the leftmost Thích / Like button ([icon] Thích  |  Bình luận  |  Chia sẻ).',
    'Ignore small overlapping circular reaction badges on the far right of the row, and ignore any colored emoji picker strip below the action bar.',
    'Check the INTERIOR fill of that single leftmost thumb/reaction icon:',
    '- Is its interior completely filled solid blue, filled solid red/orange/yellow, or is it an unfilled hollow outline whose interior matches the light or dark background?',
    'Return JSON with exact keys: icon_interior (short phrase like "solid blue filled thumb" or "hollow white outline thumb" or "hollow gray outline thumb"), left_icon ("solid-blue" | "solid-red" | "gray-outline" | "not-visible").',
  ].join('\n');
}
