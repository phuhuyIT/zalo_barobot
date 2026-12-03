/** Prompt for one member proof against the admin sample. The eval script imports this too. */

export interface ProofPromptInput {
  postType: 'image' | 'video';
  referenceText: string;
  requiredActions?: Array<'like' | 'cmt' | 'share'>;
  expectedPageName?: string;
}

export function buildProofPrompt(params: ProofPromptInput): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const asked = (params.requiredActions ?? []).join(', ');
  return [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE post. Do not copy Image 1\'s reaction or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the member.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    asked ? `This task requires: ${asked}. Still set every flag independently from Image 2.` : '',
    'is_facebook_ui is true when Image 2 is a Facebook screen (including dark mode, cropped views, or Vietnamese UI: Thích, Bình luận, Chia sẻ).',
    'First, read the author Page name directly above the post timestamp (inside the embedded card if shared) into detected_page_name. The personal name at the top of a profile is the member, not the Page.',
    'is_same_post is true ONLY when detected_page_name matches Image 1 / Expected author Page (allow trailing truncation ending in "..." when the visible prefix matches, but a different page reposting identical content is FALSE) AND the post content matches Image 1 (prefix before "... xem thêm" / "... More" counts).',
    postRule,
    'has_shared is true ONLY when Image 2 shows this post shared on an individual person\'s personal Facebook profile or personal timeline (an individual human name as the profile header above tabs like Tất cả, Bài viết, Ảnh, Photos, Reels, Quản lý bài viết, or as the outer personal post author wrapping the embedded Page card). If the outer account or top header is an organization/Fanpage name rather than an individual human name, or Image 2 is the original Page post itself, has_shared is FALSE. Do not require the word "shared"/"đã chia sẻ".',
    'Set left_icon from the single icon immediately LEFT of the like count number on Image 2 (or the Thích/Like button itself if highlighted): solid-blue, solid-red, gray-outline, or not-visible. Only count solid-blue or solid-red when the icon interior is completely filled with blue or red color; an unfilled/hollow outline thumb whose interior matches the light or dark background is ALWAYS gray-outline. Ignore colored reaction badges to the right of the number or at the far right of the row.',
    'has_liked is true only when Image 2 is the original post (not a shared profile post) and left_icon is solid-blue or solid-red.',
    'has_commented is true when Image 2 is the original post and shows a posted comment below the post (small round avatar + bold person\'s name + ANY content: text, standalone sticker without a gray bubble, heart, or emoji, usually with "Vừa xong", "Just now", "1 phút", or "Thích · Phản hồi" / "Thích · Trả lời"). Do NOT count an empty "Viết bình luận..." / "Write a comment..." input box or a comment count alone. On a shared profile screenshot, has_commented is FALSE.',
    'Set each flag independently. confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with detected_page_name, left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ]
    .filter(Boolean)
    .join('\n');
}
