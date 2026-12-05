/**
 * Score the live Gemini proof prompt and a revised prompt against
 * data/proofs/annotations.json. Does not print the API key.
 *
 *   node /tmp/proof-prompt-eval.mjs gemini-3.5-flash-lite current,revised
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import sharp from 'sharp';

dotenv.config({ path: '/home/mjphuhuy/src/zalo_barobot/.env' });

const ROOT = '/home/mjphuhuy/src/zalo_barobot/data/proofs';
const ANNOTATIONS = path.join(ROOT, 'annotations.json');
const OUT = '/tmp/proof-prompt-results.jsonl';
const key = (process.env.GEMINI_API_KEY || '').trim();
if (!key) {
  console.error('GEMINI_API_KEY missing');
  process.exit(1);
}

const models = (process.argv[2] || 'gemini-3.5-flash-lite').split(',');
const prompts = (process.argv[3] || 'current,revised').split(',');
const limitImages = Number(process.env.LIMIT_IMAGES || 0);

function currentPrompt({ postType, referenceText, required }) {
  const postRule = postType === 'video'
    ? 'Video posts: ignore the center video frame. Match page name and caption.'
    : 'Match page name, caption, and the embedded image.';
  return [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE. It may be the original post, or that same post already sitting on a profile.',
    'Image 2 is the MEMBER PROOF.',
    postRule,
    `Reference caption: "${referenceText || ''}"`,
    'is_facebook_ui is true when Image 2 is a Facebook screen.',
    'is_same_post is true when Image 2 shows the same post as Image 1. A proof may be the original post, or that post embedded on a personal profile. Profile header, tabs, and the phone status bar do not make it a different post.',
    'has_shared is true ONLY when Image 2 shows this post on the member\'s own Facebook profile or personal timeline. Count it when their name is the profile header and the page post is embedded under that profile (Photos, Reels, Manage posts, or a personal wall). The words "shared" or "đã chia sẻ" are often missing. Do not require them. The Share button or a public share count on the original post is NOT has_shared. A like or a comment is not required on a share screenshot.',
    'has_liked is true ONLY when Image 2 shows this member already reacted on the original post: the reaction control is filled or active, or their name is in the reaction list. A public number next to the thumbs-up is everyone else\'s count and is NOT has_liked. An outline Like button is NOT has_liked. A personal-profile share screenshot usually does not show this.',
    'has_commented is true ONLY when Image 2 shows this member\'s own comment written on the original post. A public comment count is NOT has_commented. Like and comment may both appear in one screenshot of the original post.',
    'Set each flag independently. One screenshot does not have to prove every action.',
    required.length ? `This task requires: ${required.join(', ')}. Still set every flag from the screenshot.` : '',
    'confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean).join('\n');
}

function revisedPrompt({ postType, referenceText, required }) {
  const samePost = postType === 'video'
    ? 'For a video, ignore the paused picture. Soldiers, a port, a map, an aerial view, and a title card can all be the same video. Match the author Page and the caption.'
    : 'A different poster, or a different date printed on the poster, is a different post even on the same Page.';
  return [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE. It may be the original post, or that same post already sitting on a profile. Do not copy Image 1\'s reaction or Image 1\'s commenter onto Image 2.',
    'Image 2 is the MEMBER PROOF. The member is the person this screenshot belongs to, not the person in Image 1.',
    `Reference caption: "${referenceText || ''}"`,
    required.length ? `This task requires: ${required.join(', ')}. Still set every flag from Image 2.` : '',
    'is_facebook_ui is true when Image 2 is a Facebook screen, including dark mode, a cropped screen, or Vietnamese buttons (Thích, Bình luận, Chia sẻ).',
    'Find the author Page on the post card itself, next to the page avatar. On a profile screenshot that Page name is inside the embedded card. The large name at the top of the screen is the member, not the Page.',
    'is_same_post is true when that author Page and the caption or poster match Image 1. The member\'s profile header, Photos, Reels, Quản lý bài viết, and the phone status bar do not make it a different post.',
    'A different author Page is a different post, even when the photos show the same event.',
    samePost,
    'has_shared is true ONLY when Image 2 shows this same post on the member\'s own personal Facebook profile. Count it when their name is the profile header and the Page post is embedded under that profile (Bài viết, Ảnh, Photos, Reels, Quản lý bài viết, or Manage posts). The words "shared" or "đã chia sẻ" are often missing. Do not require them. The Share button or a public share count on the original post is NOT has_shared. If the screen is the original post itself, has_shared is false.',
    'The action row is [first thumb] [first number] [comment bubble] [number] [share arrow] [number], then tiny icons at the far right. left_icon is only that first thumb. solid-blue or solid-red means its interior is filled. gray-outline means the middle is hollow. A hollow thumb stays gray-outline even when a blue thumb and a red heart sit at the far right. Those far-right icons are other people. Use not-visible when that first thumb cannot be seen.',
    'has_liked is true only when Image 2 is the original post, not a personal profile, and left_icon is solid-blue or solid-red. gray-outline and not-visible mean has_liked false.',
    'has_commented is true when Image 2 is the original post and a comment under it is marked "Vừa xong" or "Just now". That comment counts even when its body is only a sticker, an emoji, or a heart picture, with no sentence. A comment count is not a comment. Older comments by other people do not count. On a personal profile screenshot, has_commented is false.',
    'Set each flag independently.',
    'confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean).join('\n');
}

function revised3Prompt({ postType, referenceText, required }) {
  const samePost = postType === 'video'
    ? 'For a video, ignore the paused picture. A title card, soldiers, a port, a map, or an aerial view can be the same video.'
    : 'A different poster, or a different date printed on the poster, is a different post.';
  return [
    'You verify one member screenshot against a Facebook post.',
    'Image 1 is the SAMPLE. Image 2 is the MEMBER PROOF. Judge Image 2. Do not copy Image 1\'s reaction or commenter.',
    `Reference caption: "${referenceText || ''}"`,
    required.length ? `This task requires: ${required.join(', ')}. Still set every flag from Image 2.` : '',
    'author_page is the Facebook Page name on the post card in Image 2, beside that card\'s avatar. On a profile this name is inside the nested card. The large name at the top of the screen is the member, not the Page.',
    'viewer_comment is the name on a comment marked "Vừa xong" or "Just now". Leave it empty when no such comment is visible.',
    'is_facebook_ui is true for a Facebook screen, including dark mode.',
    'is_same_post is true only when author_page is the same Page as Image 1 and the caption or poster matches. A different Page is a different post even when the caption and the photos are similar.',
    samePost,
    'The member name, tabs, scroll position, like count, and which comments are visible do not make a different post. If Image 2 is the same screen as Image 1, is_same_post is true.',
    'has_shared is true when Image 2 is the member\'s profile and this same post is nested under it. Profile signs are the member\'s name, tabs Tất cả / Ảnh / Reels, "Quản lý bài viết", or "Bạn đang nghĩ gì?". The words "shared" and "đã chia sẻ" are often missing. Do not require them. "Tạo quảng cáo" still counts as a profile share.',
    'has_shared is false when Image 2 is the Page\'s own post, or when is_same_post is false. The Share button and a public share count are not a share.',
    'The action row is [first thumb] [first number] [comment bubble] [number] [share arrow] [number], then tiny icons at the far right. left_icon is only that first thumb, the one before the first number.',
    'solid-blue means that first thumb\'s interior is filled blue. solid-red means its interior is filled red. gray-outline means the first thumb is hollow, gray, or white in the middle. A hollow thumb stays gray-outline even when a blue thumb and a red heart sit at the far right. Those far-right icons are other people.',
    'has_liked is true only when Image 2 is the original post, not a profile, and left_icon is solid-blue or solid-red.',
    'has_commented is true only on the original post when viewer_comment is not empty. The comment body may be a sticker, an emoji, or a heart picture, with no sentence. A heart in the comment list is a comment, not a Like. A comment count is not a comment. A "Trả lời" row above the post is not the viewer\'s comment. On a profile, has_commented is false.',
    'confidence is 0 to 1 for is_same_post. reject_reason is empty when is_same_post is true.',
    'Return JSON with author_page, viewer_comment, left_icon, is_facebook_ui, is_same_post, has_liked, has_commented, has_shared, confidence, reject_reason.',
  ].filter(Boolean).join('\n');
}

const promptFns = { current: currentPrompt, revised: revisedPrompt, revised2: revisedPrompt, revised3: revised3Prompt, revised4: revisedPrompt };

function imageProves(image, action) {
  if (!image?.is_same_post || !image?.is_facebook_ui) return false;
  const profile = image.role === 'personal_profile' || image.is_personal_profile === true;
  if (action === 'share') return profile && image.has_shared === true;
  if (action === 'like') return !profile && image.has_liked === true;
  if (action === 'cmt') return !profile && image.has_commented === true;
  return false;
}

function modelProves(pred, action) {
  if (!pred?.is_facebook_ui || !pred?.is_same_post) return false;
  if (action === 'share') return pred.has_shared === true;
  if (action === 'like') return pred.has_liked === true;
  if (action === 'cmt') return pred.has_commented === true;
  return false;
}

const data = JSON.parse(fs.readFileSync(ANNOTATIONS, 'utf8'));
const jobs = [];
for (const dataset of data.datasets) {
  const flat = [];
  for (const person of dataset.people) {
    for (const image of person.images || []) {
      flat.push({ dataset, person, image });
    }
  }
  const sample = flat.find((row) => row.image.role === 'original_post' && row.image.is_same_post && row.image.is_facebook_ui)
    || flat.find((row) => row.image.role === 'personal_profile' && row.image.is_same_post && row.image.has_shared);
  if (!sample) continue;
  for (const row of flat) {
    jobs.push({
      datasetId: dataset.id,
      postType: dataset.post_kind === 'video' ? 'video' : 'image',
      required: dataset.required_actions,
      referenceText: dataset.reference?.caption || '',
      personId: row.person.id,
      personName: row.person.display_name,
      file: row.image.file,
      sampleFile: sample.image.file,
      gt: row.image,
      gtMissing: row.person.missing || [],
    });
  }
}
const onlyDatasets = (process.env.ONLY_DATASETS || '').split(',').filter(Boolean);
const filtered = onlyDatasets.length ? jobs.filter((job) => onlyDatasets.includes(job.datasetId)) : jobs;
const selected = limitImages > 0 ? filtered.slice(0, limitImages) : filtered;
console.log(`jobs ${selected.length} sample-pairs across ${data.datasets.length} folders`);

const jpegCache = new Map();
async function jpegOf(datasetId, file) {
  const id = `${datasetId}/${file}`;
  if (jpegCache.has(id)) return jpegCache.get(id);
  const buf = await sharp(fs.readFileSync(path.join(ROOT, datasetId, file)), { failOn: 'none', animated: false })
    .rotate()
    .resize({ width: 768, withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
  jpegCache.set(id, buf);
  return buf;
}

function doneKeys() {
  const keys = new Set();
  if (!fs.existsSync(OUT)) return keys;
  for (const line of fs.readFileSync(OUT, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row.ok) keys.add(`${row.model}|${row.prompt}|${row.datasetId}|${row.file}`);
    } catch { /* skip broken line */ }
  }
  return keys;
}

function parseBody(body) {
  const parts = body?.candidates?.[0]?.content?.parts || [];
  for (const part of parts) {
    if (!part.text) continue;
    const text = part.text.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    try { return JSON.parse(text); } catch { /* next part */ }
  }
  return null;
}

async function callModel(model, prompt, sampleJpeg, proofJpeg) {
  const timeoutMs = model.includes('lite') ? 50000 : 90000;
  const payload = (temperature) => ({
    contents: [{
      parts: [
        { inlineData: { mimeType: 'image/jpeg', data: sampleJpeg.toString('base64') } },
        { inlineData: { mimeType: 'image/jpeg', data: proofJpeg.toString('base64') } },
        { text: prompt },
      ],
    }],
    generationConfig: {
      ...(temperature == null ? {} : { temperature }),
      responseMimeType: 'application/json',
    },
  });
  let allowTemperature = true;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let response;
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload(allowTemperature ? 0 : null)),
          signal: AbortSignal.timeout(timeoutMs),
        }
      );
    } catch (error) {
      if (attempt === 3) return { ok: false, error: error.name || 'network' };
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      continue;
    }
    if (response.status === 400 && allowTemperature) {
      allowTemperature = false;
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      if (attempt === 3) return { ok: false, error: `http ${response.status}` };
      const wait = Number(response.headers.get('retry-after') || 0) * 1000 || 20000 * attempt;
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    if (!response.ok) return { ok: false, error: `http ${response.status}` };
    const parsed = parseBody(await response.json());
    if (!parsed) return { ok: false, error: 'bad json' };
    return {
      ok: true,
      pred: {
        is_facebook_ui: parsed.is_facebook_ui === true,
        is_same_post: parsed.is_same_post === true,
        has_liked: parsed.has_liked === true,
        has_commented: parsed.has_commented === true,
        has_shared: parsed.has_shared === true,
        left_icon: parsed.left_icon || '',
      },
    };
  }
  return { ok: false, error: 'retries exhausted' };
}

const seen = doneKeys();
let cursor = 0;
let doneCount = 0;
let stops = new Set();
let streak = new Map();

async function worker() {
  while (cursor < runList.length) {
    const job = runList[cursor];
    cursor += 1;
    const tag = `${job.model}|${job.prompt}`;
    if (stops.has(tag)) continue;
    const id = `${tag}|${job.datasetId}|${job.file}`;
    if (seen.has(id)) continue;
    const sample = await jpegOf(job.datasetId, job.sampleFile);
    const proof = await jpegOf(job.datasetId, job.file);
    const text = promptFns[job.prompt](job);
    const result = await callModel(job.model, text, sample, proof);
    const row = {
      ...result,
      model: job.model,
      prompt: job.prompt,
      datasetId: job.datasetId,
      personId: job.personId,
      personName: job.personName,
      file: job.file,
      required: job.required,
      gtMissing: job.gtMissing,
      gtLike: imageProves(job.gt, 'like'),
      gtCmt: imageProves(job.gt, 'cmt'),
      gtShare: imageProves(job.gt, 'share'),
      gtSame: job.gt.is_same_post === true,
    };
    fs.appendFileSync(OUT, `${JSON.stringify(row)}\n`);
    doneCount += 1;
    if (doneCount % 20 === 0) console.log(`progress ${doneCount}`);
    if (!result.ok) {
      const count = (streak.get(tag) || 0) + 1;
      streak.set(tag, count);
      console.log(`ERROR ${tag} ${job.datasetId} ${job.file} ${result.error}`);
      if (count >= 4 && (result.error || '').startsWith('http')) {
        console.log(`pause ${tag} after ${result.error}`);
        streak.set(tag, 0);
        await new Promise((resolve) => setTimeout(resolve, 45000));
      }
    } else {
      streak.set(tag, 0);
    }
  }
}

const runList = [];
for (const model of models) {
  for (const prompt of prompts) {
    if (!promptFns[prompt]) throw new Error(`unknown prompt ${prompt}`);
    for (const job of selected) runList.push({ ...job, model, prompt });
  }
}
console.log(`to run ${runList.length}, already ok ${seen.size}`);
const workers = Math.max(1, Number(process.env.WORKERS || 2));
await Promise.all(Array.from({ length: workers }, () => worker()));
console.log('PASS complete');
