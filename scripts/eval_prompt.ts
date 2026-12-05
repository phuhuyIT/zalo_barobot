/**
 * Score a proof prompt against data/proofs/annotations.json.
 *
 *   npx tsx scripts/eval_prompt.ts production
 *   npx tsx scripts/eval_prompt.ts hollow --stratified
 *   npx tsx scripts/eval_prompt.ts report
 *
 * Results append to data/proofs/prompt-eval.jsonl. A finished call is not repeated.
 * The two byte-identical Đăng Hiếu profile shots are scored, then excluded from the
 * clean metrics because the two folders label that same file in opposite ways.
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import sharp from 'sharp';
import {
  defaultGeminiKeyPool,
  getGeminiApiKeys,
  maskGeminiKey,
  parseGeminiRateLimit,
} from '../src/taskproof/worker/geminiKeyPool';
import {
  analyzeSamplePost,
  normalizeProofAnalysis,
  type ProofAnalysis,
} from '../src/taskproof/worker/geminiVerifier';
import { buildProofPrompt, type ProofPromptInput } from '../src/taskproof/worker/proofPrompt';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const ROOT = path.resolve(process.cwd(), 'data/proofs');
const ANNOTATIONS = path.join(ROOT, 'annotations.json');
const OUT = path.join(ROOT, 'prompt-eval.jsonl');
const MODEL = process.env.EVAL_MODEL || 'gemini-3.5-flash-lite';

/** Same bytes, opposite share labels. Do not train a rule on this pair. */
const CONFLICT = new Set([
  'post_like_share_cmt|person4/2aOboRC6J5jSFgM4at0qOJqQbnkj0nyCoSdPD4RU.jpg',
  'like_share_cmt_post_2|person_10/a216e277ca894ad71398.jpg',
]);

type Action = 'like' | 'cmt' | 'share';

interface Job {
  datasetId: string;
  postType: 'image' | 'video';
  required: Action[];
  referenceText: string;
  expectedPageName: string;
  personId: string;
  personName: string;
  file: string;
  sampleFile: string;
  gtSame: boolean;
  gtLike: boolean;
  gtCmt: boolean;
  gtShare: boolean;
  gtMissing: string[];
}

interface Pred {
  is_facebook_ui: boolean;
  is_same_post: boolean;
  has_liked: boolean;
  has_commented: boolean;
  has_shared: boolean;
  left_icon: string;
  detected_page_name?: string;
  screen_type?: string;
  matched_commenter?: string;
  confidence?: number;
  action_confidence?: number;
}

interface Row {
  ok: boolean;
  error?: string;
  model: string;
  prompt: string;
  datasetId: string;
  personId: string;
  personName: string;
  file: string;
  required: Action[];
  gtMissing: string[];
  gtSame: boolean;
  gtLike: boolean;
  gtCmt: boolean;
  gtShare: boolean;
  pred?: Pred;
  ms?: number;
  promptTokens?: number;
  outputTokens?: number;
}

function provesImage(image: { role?: string; is_same_post?: boolean; is_facebook_ui?: boolean; has_liked?: boolean; has_commented?: boolean; has_shared?: boolean }, action: Action): boolean {
  if (!image.is_same_post || image.is_facebook_ui === false) return false;
  const profile = image.role === 'personal_profile';
  if (action === 'share') return profile && image.has_shared === true;
  if (action === 'like') return !profile && image.has_liked === true;
  if (action === 'cmt') return !profile && image.has_commented === true;
  return false;
}

function provesPred(row: Row, action: Action): boolean {
  const pred = row.pred;
  if (!row.ok || !pred?.is_facebook_ui || !pred.is_same_post) return false;
  if (action === 'like') return pred.has_liked;
  if (action === 'cmt') return pred.has_commented;
  return pred.has_shared;
}

function hollowPrompt(input: ProofPromptInput): string {
  return buildProofPrompt(input).replace(
    'Any blue or red fill in that one icon is solid, not gray. ',
    'A hollow gray or white thumb is gray-outline. Do not call it solid because a blue thumb or red heart sits farther right. ',
  );
}

function userPrompt(params: ProofPromptInput): string {
  const postRule =
    params.postType === 'video'
      ? 'This is a VIDEO post: ignore the paused video frame completely (different timestamps show different frames). Match ONLY the embedded author Page and the caption opening (if the sample has no caption, match the author Page and video/channel context).'
      : 'Match the author Page and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE. It may be the original post, or that same post already embedded on a profile. Do not copy Image 1\'s reaction or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF belonging to the submitting member, not the person in Image 1.',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen, including dark mode, cropped views, or Vietnamese UI (Thích, Bình luận, Chia sẻ).',
    'Locate the author Page name and avatar on the post card itself. On a profile screenshot, that Page name sits inside the embedded card; the large name at the top of the screen is the member, not the Page.',
    'is_same_post is true when that author Page and post content match Image 1. A truncated caption prefix ending in "... xem thêm" or "... More" counts as a match. Profile headers, tabs (Bài viết, Ảnh, Photos, Reels, Quản lý bài viết, Manage posts), and phone status bars do not make it a different post. A different author Page is always a different post, even when covering the same event.',
    postRule,
    'has_shared is true ONLY when Image 2 shows a post shared onto the member\'s own personal Facebook profile (member name as profile header with tabs or as the outer post author above an embedded Page card). The words "shared" or "đã chia sẻ" are often absent—do not require them. If Image 2 is the original Page post itself, has_shared is false.',
    'Set left_icon from the single icon immediately LEFT of the reaction count on Image 2 (or the Thích/Like action button itself if colored): solid-blue, solid-red, gray-outline, or not-visible. Any blue or red fill is solid, not gray. Ignore reaction summary icons at the far right of the row, hearts next to "Trả lời"/Reply on comments, and navigation bar icons.',
    'has_liked is true ONLY when Image 2 is the original post (not a personal profile share) and left_icon is solid-blue or solid-red.',
    'has_commented is true ONLY when Image 2 is the original post and shows a posted comment from the viewer (often marked "Vừa xong" or "Just now", including sticker-only, emoji-only, or heart-only comments). Do NOT count an empty comment input box ("Viết bình luận..." / "Write a comment..."), comment counts, or other people\'s comments. On a personal profile share, has_commented is false.',
    'Evaluate is_facebook_ui, is_same_post, has_liked, has_commented, and has_shared independently.',
    'confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ];
  return promptLines.join('\n');
}

function user2Prompt(params: ProofPromptInput & { expectedPageName?: string }): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE post. Do not copy Image 1\'s reaction state or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the member.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui: true if Image 2 is a Facebook screen (including dark mode, cropped screens, or Vietnamese UI: Thích, Bình luận, Chia sẻ).',
    'Locate the author Page name directly above the post timestamp (inside the embedded post card if viewed on a profile). The large name at the very top of a personal profile is the member, not the Page.',
    'is_same_post: true ONLY when the author Page name matches Image 1 / Expected author Page (allow trailing truncation like "Bình Dư...", but a different or local ward page copying the same post is FALSE) AND the post content matches Image 1 (prefix before "... xem thêm" / "... More" counts).',
    postRule,
    'has_shared: true ONLY when Image 2 shows the post shared onto a personal Facebook profile whose account name is DIFFERENT from the author Page (e.g., member personal profile header with tabs or an outer personal post header wrapping an embedded Page card). If Image 2 is viewing the author Page itself—even with "Quản lý bài viết" or Page tabs at the top—has_shared is FALSE. "shared"/"đã chia sẻ" text is often missing; do not require it.',
    'action_bar_like: inspect the "Thích" / "Like" button on the bottom action bar ("Thích | Bình luận | Chia sẻ") of the original post on Image 2. Set to "colored" ONLY if that action button text/icon itself is highlighted blue or displays a colored reaction (red heart, etc.); otherwise "gray" or "not-visible". IMPORTANT: Ignore the tiny reaction badge immediately left of the total like count number (e.g., blue thumb next to "33" shows other people\'s likes, NOT the viewer\'s).',
    'has_liked: true ONLY when Image 2 is the original post (not a profile share and not viewing the Page feed without opening the post) AND action_bar_like is "colored".',
    'has_commented: true ONLY when Image 2 is the original post and shows a posted comment row below the action bar (small user avatar + bold commenter name + text, emoji, heart, OR standalone sticker without a gray text bubble, usually with "Vừa xong", "Just now", or "1 phút" and "Thích · Trả lời"). Do NOT count an empty "Viết bình luận..." / "Write a comment..." input box, comment counts, or other people\'s comments. On a profile share, has_commented is false.',
    'Evaluate is_facebook_ui, is_same_post, has_liked, has_commented, and has_shared independently.',
    'confidence: 0 to 1 for is_same_post. reject_reason: short Vietnamese explanation when is_same_post is false, otherwise empty.',
    'Return JSON with action_bar_like, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean);
  return promptLines.join('\n');
}

function user3Prompt(params: ProofPromptInput & { expectedPageName?: string }): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (different timestamps show different frames). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE. It may be the original post, or that same post already sitting on a profile. Do not copy Image 1\'s reaction or Image 1\'s commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF. The member is the person this screenshot belongs to, not the person in Image 1.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen, including dark mode, a cropped screen, or Vietnamese buttons (Thích, Bình luận, Chia sẻ).',
    'Find the author Page on the post card itself, next to the page avatar (directly above the post timestamp). On a profile screenshot that Page name is inside the embedded card. The large name at the top of the screen is the member, not the Page.',
    'is_same_post is true ONLY when that author Page matches Image 1 / Expected author Page (allow trailing truncation like "Bình Dư...", but a different or local ward page reposting the same content is FALSE) AND the caption or poster matches Image 1 (prefix before "... xem thêm" / "... More" counts). Profile headers, tabs, and phone status bars do not make it a different post.',
    postRule,
    'has_shared is true ONLY when Image 2 shows this post on the member\'s own personal Facebook profile, where the top profile header name is DIFFERENT from the author Page name. Count it when their personal name is the profile header and the Page post is embedded under that profile (Bài viết, Ảnh, Photos, Reels, Quản lý bài viết, or Manage posts), or wrapped under an outer personal post header. If the top header name is the author Page itself (viewing the Page feed), has_shared is false. The words "shared" or "đã chia sẻ" are often missing—do not require them. If the screen is the original post itself, has_shared is false.',
    'Set left_icon from the single icon immediately LEFT of the like number on Image 2 (or the Thích/Like button itself if highlighted): solid-blue, solid-red, gray-outline, or not-visible. Only count solid-blue or solid-red when that icon is filled with blue or red color; a white or light-gray outline icon in dark mode is gray-outline. Ignore reaction icons at the far right end of the row (e.g. a blue thumb and red heart cluster at the far right are other people) and ignore small hearts next to "Trả lời"/Reply.',
    'has_liked is true only when Image 2 is the original post, not a personal profile share, and left_icon is solid-blue or solid-red. gray-outline and not-visible mean has_liked false.',
    'has_commented is true when Image 2 is the original post and shows the viewer\'s own posted comment below the post (small avatar + bold name + text, emoji, heart, OR standalone sticker without a gray chat bubble, often showing "Vừa xong", "Just now", or "Thích · Trả lời"). Do NOT count an empty "Viết bình luận..." / "Write a comment..." input box, a comment count alone, or other people\'s comments. On a personal profile screenshot, has_commented is false.',
    'Set each flag independently.',
    'confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean);
  return promptLines.join('\n');
}

function user4Prompt(params: ProofPromptInput & { expectedPageName?: string }): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE. It may be the original post, or that same post already sitting on a profile. Do not copy Image 1\'s reaction or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the member.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen, including dark mode, cropped screens, or Vietnamese buttons (Thích, Bình luận, Chia sẻ).',
    'First, locate the author Page name directly above the post timestamp (inside the nested inner card if Image 2 is a shared post) and write it into detected_page_name. The large name at the top of a personal profile is the member, not the Page.',
    'is_same_post is true ONLY when detected_page_name matches Image 1 / Expected author Page (allow trailing truncation like "Bình Dư...", but a different or local ward page reposting identical text/photos—such as "Quân sự Tân Khánh" instead of "Bình Dương"—is ALWAYS FALSE) AND the caption or poster matches Image 1 (prefix before "... xem thêm" / "... More" counts).',
    postRule,
    'has_shared is true ONLY when Image 2 shows this post shared by a personal account whose name is DIFFERENT from detected_page_name, in EITHER layout: (A) Personal profile header with the member\'s name at the top (above tabs like Bài viết, Ảnh, Photos, Reels, Quản lý bài viết) and the Page post below; OR (B) Shared post card where a personal name appears as the outer post author (often with "Vừa xong"/"Just now"/"1 phút" or "đã chia sẻ") wrapping the nested Page card inside. If Image 2 is viewing a Fanpage itself (top header name matches detected_page_name, or shows "Trang ·", "người theo dõi"/"followers", or a "Theo dõi"/"Follow" button), has_shared is FALSE. If Image 2 is the original post itself, has_shared is FALSE.',
    'Set left_icon from the single icon immediately LEFT of the reaction count on Image 2 (or the Thích/Like button itself if highlighted): solid-blue, solid-red, gray-outline, or not-visible. A hollow/unfilled outline thumb—including a bright white or silver outline thumb on a dark-mode background—is ALWAYS gray-outline, NOT solid-blue. Only solid filled blue or solid filled red counts. Ignore reaction icons at the far right end of the row (e.g. a blue thumb and red heart cluster at the far right are other people) and ignore small hearts next to "Trả lời"/Reply.',
    'has_liked is true only when Image 2 is the original post, not a personal profile/shared card, and left_icon is solid-blue or solid-red. gray-outline and not-visible mean has_liked false.',
    'has_commented is true when Image 2 is the original post and displays a posted comment row below the post action/reaction bar (usually directly above the "Viết bình luận..." / "Write a comment..." input box). A posted comment row has a small circular user avatar + bold commenter name with ANY of: typed text, a standalone sticker/graphic (without a gray bubble), a heart/emoji, or an image, typically followed by "Vừa xong", "Just now", "1 phút", "2 phút", or "Thích · Trả lời". Do NOT count an empty "Viết bình luận..." input box with no posted comment row above it, or a comment count number alone. On a shared post/profile screenshot, has_commented is FALSE.',
    'Set each flag independently.',
    'confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with detected_page_name, left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean);
  return promptLines.join('\n');
}

function user5Prompt(params: ProofPromptInput & { expectedPageName?: string }): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE post. Do not copy Image 1\'s reaction or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the member.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen (including dark mode, cropped views, or Vietnamese UI: Thích, Bình luận, Chia sẻ).',
    'First, read the author Page name directly above the post timestamp (inside the embedded card if shared) into detected_page_name. The personal name at the top of a profile is the member, not the Page.',
    'is_same_post is true ONLY when detected_page_name matches Image 1 / Expected author Page (allow trailing truncation like "Bình Dư...", but a different or local page reposting identical content—such as "Quân sự Tân Khánh" instead of "Bình Dương"—is FALSE) AND the post content matches Image 1 (prefix before "... xem thêm" / "... More" counts).',
    postRule,
    'has_shared is true ONLY when Image 2 shows this post shared on an individual person\'s personal Facebook profile or personal timeline (an individual human name as the profile header above tabs like Tất cả, Bài viết, Ảnh, Photos, Reels, Quản lý bài viết, or as the outer personal post author wrapping the embedded Page card). If the outer account or top header is an organization/Fanpage name (e.g., "Quân sự...", "Ban CHQS...", "Tuổi Trẻ...", "Cục...") or Image 2 is the original Page post itself, has_shared is FALSE. Do not require the word "shared"/"đã chia sẻ".',
    'Set left_icon from the single icon immediately LEFT of the like count number on Image 2 (or the Thích/Like button itself if highlighted): solid-blue, solid-red, gray-outline, or not-visible. Only count solid-blue or solid-red when the icon interior is completely filled with blue or red color; an unfilled/hollow outline thumb whose interior matches the light or dark background is ALWAYS gray-outline. Ignore colored reaction badges to the right of the number or at the far right of the row.',
    'has_liked is true only when Image 2 is the original post (not a shared profile post) and left_icon is solid-blue or solid-red.',
    'has_commented is true when Image 2 is the original post and shows a posted comment below the post (small round avatar + bold person\'s name + ANY content: text, standalone sticker without a gray bubble, heart, or emoji, usually with "Vừa xong", "Just now", "1 phút", or "Thích · Phản hồi" / "Thích · Trả lời"). Do NOT count an empty "Viết bình luận..." / "Write a comment..." input box or a comment count alone. On a shared profile screenshot, has_commented is FALSE.',
    'Set each flag independently. confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with detected_page_name, left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean);
  return promptLines.join('\n');
}

function user6Prompt(params: ProofPromptInput & { expectedPageName?: string }): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE post. Do not copy Image 1\'s reaction or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the member.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen (including dark mode, cropped views, or Vietnamese UI: Thích, Bình luận, Chia sẻ).',
    'First, read the author Page name directly above the post timestamp (inside the nested embedded card if shared) into detected_page_name. The personal name at the top of a profile is the member, not the Page.',
    'is_same_post is true ONLY when detected_page_name matches Expected author Page / Image 1 (trailing truncation like "..." counts, but a different page or local ward page reposting the same content is ALWAYS FALSE) AND the post content matches Image 1 (prefix before "... xem thêm" / "... More" counts).',
    postRule,
    'has_shared is true ONLY when Image 2 shows this post shared on an individual person\'s personal Facebook profile or personal timeline: either a personal human name as the profile header above profile tabs (Tất cả, Bài viết, Ảnh, Photos, Reels, Quản lý bài viết) with the Page post below, OR a personal human name as the outer post author wrapping the nested Page card. If Image 2 is the original Page post itself, OR if the outer/top account is an organization/Fanpage/unit rather than an individual human name (e.g. shows "Trang ·", followers count, "Theo dõi"/"Follow" on that outer account, or an institutional/media/military unit name), has_shared is FALSE. Do not require the word "shared"/"đã chia sẻ".',
    'Set left_icon from the single icon immediately LEFT of the like count number on Image 2 (or the Thích/Like button on the bottom action bar if no count is visible): solid-blue, solid-red, gray-outline, or not-visible. Inspect ONLY that single icon next to the count: solid-blue or solid-red means its interior is completely filled with blue or red; an unfilled/hollow outline thumb (gray, white, or dark-mode outline) whose interior matches the background is ALWAYS gray-outline. Ignore colored reaction badges at the far right of the count row and ignore blue "Theo dõi"/"Follow" links.',
    'has_liked is true ONLY when Image 2 is the original post (has_shared is false) and left_icon is solid-blue or solid-red.',
    'If has_shared is true (any profile/shared screenshot), has_commented is ALWAYS FALSE. Otherwise, has_commented is true when Image 2 shows a posted comment row below the post: small round avatar + bold commenter name (often with "Vừa xong", "Just now", "1 phút") + ANY visible reply below the name (typed text, a single heart emoji ❤️, any emoji, or a standalone sticker without a gray bubble, usually above "Thích" / "Trả lời" / "Reply"). Do NOT count an empty "Viết bình luận..." / "Write a comment..." input box or a comment count number alone.',
    'Set each flag independently. confidence is 0 to 1 for is_same_post. action_confidence is 0 to 1 for how clearly the action flags (has_liked, has_commented, has_shared) are visible on Image 2. reject_reason is empty when is_same_post is true.',
    'Return JSON with detected_page_name, left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, action_confidence, reject_reason.',
  ].filter(Boolean);
  return promptLines.join('\n');
}

function user7Prompt(params: ProofPromptInput & { expectedPageName?: string }): string {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST: Ignore the paused video frame completely (timestamps vary). Match ONLY the author Page name and the caption opening (if the sample has no caption, match the author Page and video context).'
      : 'IMAGE POST: Match the author Page name and the caption or embedded poster/photos against Image 1.';
  const promptLines = [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE post. Do not copy Image 1\'s reaction or commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF submitted by the member.',
    params.expectedPageName ? `Expected author Page: "${params.expectedPageName}"` : '',
    `Reference caption: "${params.referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen (including dark mode, cropped views, or Vietnamese UI: Thích, Bình luận, Chia sẻ).',
    'First, read the author Page name directly above the post timestamp (inside the embedded card if shared) into detected_page_name. The personal name at the top of a profile is the member, not the Page.',
    'is_same_post is true ONLY when detected_page_name matches Image 1 / Expected author Page (allow trailing truncation with "...", but a different page reposting identical content is FALSE) AND the post content matches Image 1 (prefix before "... xem thêm" / "... More" counts).',
    postRule,
    'has_shared is true ONLY when Image 2 shows this post shared on an individual person\'s personal Facebook profile or personal timeline (an individual human name as the profile header above tabs like Tất cả, Bài viết, Ảnh, Photos, Reels, Quản lý bài viết, or as the outer personal post author wrapping the embedded Page card). If the outer account or top header is an organization/Fanpage name rather than an individual human name, or Image 2 is the original Page post itself, has_shared is FALSE. Do not require the word "shared"/"đã chia sẻ".',
    'Set left_icon from the single icon immediately LEFT of the like count number on Image 2 (or the Thích/Like button itself if highlighted): solid-blue, solid-red, gray-outline, or not-visible. Only count solid-blue or solid-red when the icon interior is completely filled with blue or red color; an unfilled/hollow outline thumb whose interior matches the light or dark background is ALWAYS gray-outline. Ignore colored reaction badges to the right of the number or at the far right of the row.',
    'has_liked is true only when Image 2 is the original post (not a shared profile post) and left_icon is solid-blue or solid-red.',
    'has_commented is true when Image 2 is the original post and shows a posted comment below the post (small round avatar + bold person\'s name + ANY content: text, standalone sticker without a gray bubble, heart, or emoji, usually with "Vừa xong", "Just now", "1 phút", or "Thích · Phản hồi" / "Thích · Trả lời"). Do NOT count an empty "Viết bình luận..." / "Write a comment..." input box or a comment count alone. On a shared profile screenshot, has_commented is FALSE.',
    'Set each flag independently. confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with detected_page_name, left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean);
  return promptLines.join('\n');
}

function prodV5Prompt(params: ProofPromptInput): string {
  const base = buildProofPrompt(params);
  const oldShared =
    '   - "shared_post" when Image 2 shows an individual person sharing/embedding the Page post on their own profile or timeline (either a personal profile header/tabs above the post, OR an outer personal post header wrapping a bordered inner Page card). If the top/outer account is an organization/Fanpage or the same Page as the post, it is NOT "shared_post". Do not require "shared" / "đã chia sẻ".';
  const newShared =
    '   - "shared_post" when Image 2 shows an individual person sharing/embedding the Page post on their own profile or timeline (either a personal profile header with tabs above the post, OR an outer personal account avatar + person\'s name wrapping a bordered inner Page card). If the top/outer account is an organization/Fanpage or the same Page as the post, OR if Image 2 only has a feed context banner like "Từ tin nhắn của bạn." / "From your message" / "Được đề xuất cho bạn" above the Page\'s own post without a personal account sharing it, it is NOT "shared_post". Do not require "shared" / "đã chia sẻ".';
  const oldOrig =
    '   - "original_post" when Image 2 shows the Page\'s own post directly (feed view, post detail, or post with comments open).';
  const newOrig =
    '   - "original_post" when Image 2 shows the Page\'s own post directly (feed view, post detail, opened from a message/link, or post with comments open).';
  if (!base.includes(oldShared) || !base.includes(oldOrig)) {
    throw new Error('prodV5Prompt: buildProofPrompt lines did not match expected text');
  }
  return base.replace(oldShared, newShared).replace(oldOrig, newOrig);
}

function buildLikeOnlyPrompt(): string {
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

const promptFns: Record<string, (input: ProofPromptInput & { expectedPageName?: string }) => string> = {
  production: buildProofPrompt,
  prod_v2: buildProofPrompt,
  prod_v3: buildProofPrompt,
  prod_v4: buildProofPrompt,
  prod_v5: prodV5Prompt,
  hollow: hollowPrompt,
  user: userPrompt,
  user2: user2Prompt,
  user3: user3Prompt,
  user4: user4Prompt,
  user5: user5Prompt,
  user6: user6Prompt,
  user7: user7Prompt,
};

function loadJobs(stratified: boolean): Job[] {
  const data = JSON.parse(fs.readFileSync(ANNOTATIONS, 'utf8')) as {
    datasets: Array<{
      id: string;
      post_kind: string;
      required_actions: Action[];
      reference?: { caption?: string; page?: string };
      people: Array<{ id: string; display_name: string; missing?: string[]; images?: Array<Record<string, unknown>> }>;
    }>;
  };
  const jobs: Job[] = [];
  for (const dataset of data.datasets) {
    const flat: Job[] = [];
    for (const person of dataset.people) {
      for (const image of person.images || []) {
        const file = String(image.file || '');
        flat.push({
          datasetId: dataset.id,
          postType: dataset.post_kind === 'video' ? 'video' : 'image',
          required: dataset.required_actions,
          referenceText: dataset.reference?.caption || '',
          expectedPageName: dataset.reference?.page || '',
          personId: person.id,
          personName: person.display_name,
          file,
          sampleFile: '',
          gtSame: image.is_same_post === true,
          gtLike: provesImage(image, 'like'),
          gtCmt: provesImage(image, 'cmt'),
          gtShare: provesImage(image, 'share'),
          gtMissing: person.missing || [],
        });
      }
    }
    const sample = flat.find((row) => row.gtLike || row.gtCmt) || flat.find((row) => row.gtShare);
    if (!sample) continue;
    for (const row of flat) row.sampleFile = sample.file;
    const picked = stratified ? stratify(flat) : flat;
    jobs.push(...picked);
  }
  return jobs;
}

function stratify(rows: Job[]): Job[] {
  const chosen = new Set<string>();
  const take = (row: Job) => chosen.add(row.file);
  for (const row of rows) {
    if (!row.gtShare || row.gtLike || row.gtCmt) take(row);
  }
  let shares = 0;
  for (const row of rows) {
    if (shares >= 2) break;
    if (row.gtShare && !chosen.has(row.file)) {
      take(row);
      shares += 1;
    }
  }
  return rows.filter((row) => chosen.has(row.file));
}

const jpegCache = new Map<string, Buffer>();
async function jpegOf(datasetId: string, file: string): Promise<Buffer> {
  const id = `${datasetId}/${file}`;
  const cached = jpegCache.get(id);
  if (cached) return cached;
  const buf = await sharp(fs.readFileSync(path.join(ROOT, datasetId, file)), { failOn: 'none', animated: false })
    .rotate()
    .resize({ width: 768, withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
  jpegCache.set(id, buf);
  return buf;
}

function readRows(): Row[] {
  if (!fs.existsSync(OUT)) return [];
  const rows: Row[] = [];
  for (const line of fs.readFileSync(OUT, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line) as Row); } catch { /* ignore a torn line */ }
  }
  return rows;
}

function doneKeys(): Set<string> {
  const keys = new Set<string>();
  for (const row of readRows()) {
    if (row.ok) keys.add(`${row.model}|${row.prompt}|${row.datasetId}|${row.file}`);
  }
  return keys;
}

function triedKeys(): Set<string> {
  const keys = new Set<string>();
  for (const row of readRows()) keys.add(`${row.model}|${row.prompt}|${row.datasetId}|${row.file}`);
  return keys;
}

function parseBody(body: { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }): Record<string, unknown> | null {
  for (const part of body.candidates?.[0]?.content?.parts || []) {
    if (!part.text) continue;
    const text = part.text.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    try { return JSON.parse(text) as Record<string, unknown>; } catch { /* next */ }
  }
  return null;
}

const VALID_LEFT_ICONS = new Set(['solid-blue', 'solid-red', 'gray-outline', 'not-visible']);

async function callGeminiJson(parts: unknown[]): Promise<
  | { ok: true; parsed: Record<string, unknown>; ms: number; promptTokens?: number; outputTokens?: number }
  | { ok: false; error: string; ms: number }
> {
  const keyCount = getGeminiApiKeys().length;
  if (keyCount === 0) return { ok: false, error: 'missing key', ms: 0 };
  const started = Date.now();
  let allowTemperature = true;
  const maxAttempts = Math.max(3, keyCount + 2);
  let serverErrors = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const acquired = defaultGeminiKeyPool.acquireKey();
    if (acquired.key === null) {
      if (acquired.reason === 'missing') return { ok: false, error: 'missing key', ms: Date.now() - started };
      if (acquired.reason === 'disabled') return { ok: false, error: 'all_keys_disabled', ms: Date.now() - started };
      const waitMs = acquired.retryAfterMs ?? 60_000;
      if (waitMs <= 90_000 && attempt < maxAttempts) {
        console.log(`all keys in short cooldown (${Math.ceil(waitMs / 1000)}s), waiting...`);
        await new Promise((resolve) => setTimeout(resolve, Math.max(1000, waitMs + 1000)));
        continue;
      }
      return {
        ok: false,
        error: `all_keys_quota_exhausted (${Math.ceil(waitMs / 1000)}s)`,
        ms: Date.now() - started,
      };
    }

    let response: Response;
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(acquired.key)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: {
              ...(allowTemperature ? { temperature: 0 } : {}),
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(MODEL.includes('lite') ? 50000 : 90000),
        },
      );
    } catch (error) {
      serverErrors += 1;
      if (serverErrors >= 3 || attempt === maxAttempts) {
        return { ok: false, error: error instanceof Error ? error.name : 'network', ms: Date.now() - started };
      }
      await new Promise((resolve) => setTimeout(resolve, 2000 * serverErrors));
      continue;
    }
    if (response.status === 400 && allowTemperature) {
      allowTemperature = false;
      continue;
    }
    if (response.status === 429) {
      const bodyText = await response.text().catch(() => '');
      const { cooldownMs } = parseGeminiRateLimit(bodyText, response.headers.get('retry-after'));
      defaultGeminiKeyPool.markRateLimited(acquired.key, cooldownMs);
      console.log(`key ${maskGeminiKey(acquired.key)} hit 429 (cooldown ${Math.ceil(cooldownMs / 1000)}s), rotating`);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      defaultGeminiKeyPool.markInvalid(acquired.key);
      console.log(`key ${maskGeminiKey(acquired.key)} rejected (${response.status}), rotating`);
      continue;
    }
    if (response.status >= 500) {
      serverErrors += 1;
      if (serverErrors >= 3 || attempt === maxAttempts) {
        return { ok: false, error: `http ${response.status}`, ms: Date.now() - started };
      }
      const wait = Number(response.headers.get('retry-after') || 0) * 1000 || 20000 * serverErrors;
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    if (!response.ok) return { ok: false, error: `http ${response.status}`, ms: Date.now() - started };
    const body = await response.json() as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
    const parsed = parseBody(body);
    if (!parsed) return { ok: false, error: 'bad json', ms: Date.now() - started };
    return {
      ok: true,
      parsed,
      ms: Date.now() - started,
      promptTokens: body.usageMetadata?.promptTokenCount,
      outputTokens: body.usageMetadata?.candidatesTokenCount,
    };
  }
  return { ok: false, error: 'retries', ms: Date.now() - started };
}

async function callModel(
  prompt: string,
  sampleJpeg: Buffer,
  proofJpeg: Buffer,
  refineLike = false,
): Promise<{ ok: true; pred: Pred; ms: number; promptTokens?: number; outputTokens?: number } | { ok: false; error: string; ms: number }> {
  const proofPart = { inlineData: { mimeType: 'image/jpeg', data: proofJpeg.toString('base64') } };
  const first = await callGeminiJson([
    { inlineData: { mimeType: 'image/jpeg', data: sampleJpeg.toString('base64') } },
    proofPart,
    { text: prompt },
  ]);
  if (!first.ok) return first;

  const parsed = first.parsed;
  let normalized = normalizeProofAnalysis({
    ...(parsed as Partial<ProofAnalysis>),
    left_icon: String(parsed.left_icon || parsed.action_bar_like || ''),
  });
  let totalMs = first.ms;
  let totalPromptTokens = first.promptTokens;
  let totalOutputTokens = first.outputTokens;

  if (
    refineLike &&
    normalized.is_facebook_ui &&
    normalized.is_same_post &&
    normalized.screen_type === 'original_post'
  ) {
    const second = await callGeminiJson([proofPart, { text: buildLikeOnlyPrompt() }]);
    totalMs += second.ms;
    if (!second.ok) {
      if (second.error.startsWith('all_keys_')) {
        return { ok: false, error: second.error, ms: totalMs };
      }
    } else {
      if (second.promptTokens !== undefined) {
        totalPromptTokens = (totalPromptTokens ?? 0) + second.promptTokens;
      }
      if (second.outputTokens !== undefined) {
        totalOutputTokens = (totalOutputTokens ?? 0) + second.outputTokens;
      }
      const rawLeftIcon = String(second.parsed.left_icon || '').trim().toLowerCase();
      if (VALID_LEFT_ICONS.has(rawLeftIcon)) {
        normalized = normalizeProofAnalysis({
          ...normalized,
          left_icon: rawLeftIcon,
        });
      }
    }
  }

  return {
    ok: true,
    ms: totalMs,
    promptTokens: totalPromptTokens,
    outputTokens: totalOutputTokens,
    pred: {
      is_facebook_ui: normalized.is_facebook_ui,
      is_same_post: normalized.is_same_post,
      has_liked: normalized.has_liked,
      has_commented: normalized.has_commented,
      has_shared: normalized.has_shared,
      left_icon: normalized.left_icon || '',
      ...(normalized.detected_page_name ? { detected_page_name: normalized.detected_page_name } : {}),
      ...(normalized.screen_type ? { screen_type: normalized.screen_type } : {}),
      ...(normalized.matched_commenter ? { matched_commenter: normalized.matched_commenter } : {}),
      confidence: normalized.confidence,
      ...(typeof parsed.action_confidence === 'number' ? { action_confidence: parsed.action_confidence } : {}),
    },
  };
}

function prf(list: Row[], positive: (row: Row) => boolean, truth: (row: Row) => boolean) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const row of list) {
    const pred = positive(row);
    const gt = truth(row);
    if (pred && gt) tp += 1;
    else if (pred && !gt) fp += 1;
    else if (!pred && gt) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { tp, fp, fn, tn, precision, recall, f1 };
}

function peopleScore(list: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of list) {
    const id = `${row.datasetId}|${row.personId}`;
    const bucket = groups.get(id) || [];
    bucket.push(row);
    groups.set(id, bucket);
  }
  let hit = 0;
  const misses: string[] = [];
  for (const photos of groups.values()) {
    const required = photos[0].required || [];
    const bad: string[] = [];
    for (const action of required) {
      const gt = !(photos[0].gtMissing || []).includes(action);
      const pred = photos.some((row) => provesPred(row, action));
      if (gt !== pred) bad.push(`${action}:${gt ? 'missed' : 'extra'}`);
    }
    if (bad.length === 0) hit += 1;
    else misses.push(`${photos[0].personName} ${photos[0].datasetId} ${bad.join(',')}`);
  }
  return { hit, total: groups.size, misses };
}

function report() {
  if (!fs.existsSync(OUT)) {
    console.log('no results yet');
    return;
  }
  const latest = new Map<string, Row>();
  for (const line of fs.readFileSync(OUT, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Row;
    latest.set(`${row.model}|${row.prompt}|${row.datasetId}|${row.file}`, row);
  }
  const byPrompt = new Map<string, Row[]>();
  for (const row of latest.values()) {
    const key = `${row.model}|${row.prompt}`;
    const bucket = byPrompt.get(key) || [];
    bucket.push(row);
    byPrompt.set(key, bucket);
  }
  for (const [key, rows] of byPrompt) {
    const ok = rows.filter((row) => row.ok);
    const clean = ok.filter((row) => !CONFLICT.has(`${row.datasetId}|${row.file}`));
    const fields: Array<[string, (row: Row) => boolean, (row: Row) => boolean]> = [
      ['same', (row) => row.pred?.is_same_post === true, (row) => row.gtSame],
      ['like', (row) => provesPred(row, 'like'), (row) => row.gtLike],
      ['cmt', (row) => provesPred(row, 'cmt'), (row) => row.gtCmt],
      ['share', (row) => provesPred(row, 'share'), (row) => row.gtShare],
    ];
    const people = peopleScore(clean);
    const tokens = ok.filter((row) => row.promptTokens);
    const mean = (values: number[]) => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0;
    console.log(`\n${key}  ok ${ok.length}/${rows.length}  clean images ${clean.length}  people ${people.hit}/${people.total}`);
    console.log(`latency ms avg ${mean(ok.map((row) => row.ms || 0))}  prompt tokens avg ${mean(tokens.map((row) => row.promptTokens || 0))}  output tokens avg ${mean(tokens.map((row) => row.outputTokens || 0))}`);
    for (const [name, pred, truth] of fields) {
      const score = prf(clean, pred, truth);
      console.log(`${name}  P ${(score.precision * 100).toFixed(1)}  R ${(score.recall * 100).toFixed(1)}  F1 ${(score.f1 * 100).toFixed(1)}  tp ${score.tp} fp ${score.fp} fn ${score.fn}`);
    }
    for (const line of people.misses) console.log(`  ${line}`);
  }
}

async function run(promptName: string, stratified: boolean) {
  const build = promptFns[promptName];
  if (!build) throw new Error(`unknown prompt ${promptName}`);
  const limit = Number(process.env.LIMIT || 0);
  let jobs = loadJobs(stratified);
  if (limit > 0) jobs = jobs.slice(0, limit);
  const seen = doneKeys();
  const tried = triedKeys();
  const pending = jobs.filter((job) => !seen.has(`${MODEL}|${promptName}|${job.datasetId}|${job.file}`));
  pending.sort((a, b) => {
    const aTried = tried.has(`${MODEL}|${promptName}|${a.datasetId}|${a.file}`) ? 1 : 0;
    const bTried = tried.has(`${MODEL}|${promptName}|${b.datasetId}|${b.file}`) ? 1 : 0;
    return aTried - bTried;
  });
  console.log(`jobs ${jobs.length} pending ${pending.length} model ${MODEL} prompt ${promptName} keys ${getGeminiApiKeys().length}${stratified ? ' stratified' : ''}`);
  let streak = 0;
  let wrote = 0;
  for (const job of pending) {
    const id = `${MODEL}|${promptName}|${job.datasetId}|${job.file}`;
    const rawName = (job.personName || '').trim();
    const senderName =
      rawName && rawName !== 'Không rõ' && !/^person_?\d+$/i.test(rawName) ? rawName : undefined;
    const text = build({
      postType: job.postType,
      referenceText: job.referenceText,
      requiredActions: job.required,
      expectedPageName: job.expectedPageName,
      ...(senderName ? { senderName } : {}),
    });
    const result = await callModel(
      text,
      await jpegOf(job.datasetId, job.sampleFile),
      await jpegOf(job.datasetId, job.file),
      promptName === 'prod_v5',
    );
    if (!result.ok && result.error.startsWith('all_keys_')) {
      console.log(`STOPPED ${job.datasetId} ${job.file}: ${result.error}`);
      break;
    }
    const row: Row = { ...job, ...result, model: MODEL, prompt: promptName };
    fs.appendFileSync(OUT, `${JSON.stringify(row)}\n`);
    wrote += 1;
    if (!result.ok) {
      streak += 1;
      console.log(`ERROR ${job.datasetId} ${job.file} ${result.error}`);
      if (streak >= 3 && (result.error || '').startsWith('http')) {
        console.log('pausing 45s after repeated quota or server errors');
        streak = 0;
        await new Promise((resolve) => setTimeout(resolve, 45000));
      }
    } else {
      streak = 0;
      if (wrote % 10 === 0) console.log(`progress ${wrote}`);
    }
  }
  console.log('PASS complete');
  report();
}

async function runTestData(promptName: string) {
  const build = promptFns[promptName];
  if (!build) throw new Error(`unknown prompt ${promptName}`);
  const refineLike = promptName === 'prod_v5';
  const baseDir = path.join(ROOT, 'testData/like_share_test');
  const samplePath = path.join(baseDir, 'sample person/2aOboRGvHlnz7gPebnCLXZ5cYot9EvNlpbzbPu64.jpg');
  const compressJpeg = async (filePath: string) =>
    sharp(fs.readFileSync(filePath), { failOn: 'none', animated: false })
      .rotate()
      .resize({ width: 768, withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();

  const sampleJpeg = await compressJpeg(samplePath);
  const sampleMeta = await analyzeSamplePost(sampleJpeg);
  const postType: 'image' | 'video' = sampleMeta.is_video_post ? 'video' : 'image';
  const expectedPageName = sampleMeta.page_name || 'Quân sự Tân Khánh - Vững bước tiến lên';
  const referenceText = sampleMeta.caption_excerpt || '';
  console.log(`testdata sampleMeta: ${JSON.stringify(sampleMeta)}  prompt=${promptName}  refineLike=${refineLike}`);

  const personDirs = fs
    .readdirSync(baseDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('person'))
    .map((entry) => entry.name)
    .sort();

  const promptText = build({
    postType,
    referenceText,
    requiredActions: ['like', 'share'],
    expectedPageName,
  });

  let peoplePassed = 0;
  for (const personDir of personDirs) {
    const files = fs
      .readdirSync(path.join(baseDir, personDir))
      .filter((name) => /\.(jpe?g|png)$/i.test(name))
      .sort();
    let liked = false;
    let shared = false;
    for (const file of files) {
      const proofJpeg = await compressJpeg(path.join(baseDir, personDir, file));
      const res = await callModel(promptText, sampleJpeg, proofJpeg, refineLike);
      if (!res.ok) {
        console.log(`${personDir} ${file} ERROR ${res.error}`);
        continue;
      }
      const p = res.pred;
      if (p.is_facebook_ui && p.is_same_post && p.has_liked) liked = true;
      if (p.is_facebook_ui && p.is_same_post && p.has_shared) shared = true;
      console.log(
        `${personDir} ${file.slice(-10)} screen=${p.screen_type} icon=${p.left_icon} same=${p.is_same_post} like=${p.has_liked} share=${p.has_shared} ms=${res.ms}`,
      );
    }
    const ok = liked && shared;
    if (ok) peoplePassed += 1;
    console.log(`=> ${personDir}: ${ok ? 'PASS' : 'FAIL'} (liked=${liked}, shared=${shared})`);
  }
  console.log(`testdata people: ${peoplePassed}/${personDirs.length} passed`);

  const repeatTargets: Array<[string, string]> = [
    ['person4_misslike', 'person4_misslike/2aOboRGvL1qNgsGoJFjP41fZeXYRRdoyD2wGN4We.jpg'],
    ['person7', 'person7/2aOboRGvJwfP9SnfI0oVPlslzbS9DFvD8jbXXZ3I.jpg'],
    ['person1', 'person1/2aOboRGwUNf1cAxJuJFq8yaBygzyARdx9HHLC0Yq.jpg'],
  ];
  for (const [label, rel] of repeatTargets) {
    const proofJpeg = await compressJpeg(path.join(baseDir, rel));
    let passCount = 0;
    const outcomes: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const res = await callModel(promptText, sampleJpeg, proofJpeg, refineLike);
      if (!res.ok) {
        outcomes.push(`ERR:${res.error}`);
        continue;
      }
      const p = res.pred;
      if (p.is_facebook_ui && p.is_same_post && p.has_liked) passCount += 1;
      outcomes.push(`${p.screen_type}/${p.left_icon}/like=${p.has_liked}`);
    }
    console.log(`repeatability ${label}: ${passCount}/3 passed [${outcomes.join(', ')}]`);
  }
}

const command = process.argv[2] || 'report';
if (command === 'report') report();
else if (process.argv.includes('--testdata')) void runTestData(command);
else void run(command, process.argv.includes('--stratified'));
