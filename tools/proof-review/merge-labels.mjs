/**
 * Fill data/proofs/annotations.json from /tmp/proof-labels/*.json.
 * Keeps a dataset that is already in the file unless FORCE=1.
 *   node tools/proof-review/merge-labels.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyRollup } from './rollup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROOFS = path.join(ROOT, 'data/proofs');
const ANNOTATIONS = path.join(PROOFS, 'annotations.json');
const LABEL_DIR = '/tmp/proof-labels';

export const DATASETS = [
  { id: 'post_like_share_cmt', title: 'Like + Comment + Share', post_kind: 'image', required_actions: ['like', 'cmt', 'share'] },
  { id: 'like_share_cmt_post_2', title: 'Like + Comment + Share (set 2)', post_kind: 'image', required_actions: ['like', 'cmt', 'share'] },
  { id: 'share_post', title: 'Share (set 1)', post_kind: 'image', required_actions: ['share'] },
  { id: 'share_post_2', title: 'Share (set 2)', post_kind: 'image', required_actions: ['share'] },
  { id: 'share_post_3', title: 'Share (set 3)', post_kind: 'image', required_actions: ['share'] },
  { id: 'share_video_post', title: 'Share a video (set 1)', post_kind: 'video', required_actions: ['share'] },
  { id: 'share_video_post_2', title: 'Share a video (set 2)', post_kind: 'video', required_actions: ['share'] },
  { id: 'share_video_post_3', title: 'Share a video (set 3)', post_kind: 'video', required_actions: ['share'] },
];

function walkImages(dir, base, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walkImages(full, base, out);
    else if (/\.jpe?g$/i.test(name)) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function emptyPersonDirs(dir) {
  if (!fs.existsSync(dir)) return [];
  const empty = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!name.startsWith('person') || !fs.statSync(full).isDirectory()) continue;
    const images = walkImages(full, full);
    if (images.length === 0) empty.push(name);
  }
  return empty;
}

function personId(file) {
  const parts = file.split('/');
  if (parts.length > 1 && parts[0].startsWith('person')) return parts[0];
  return parts[parts.length - 1].replace(/\.jpe?g$/i, '');
}

function blankImage(file) {
  return {
    file,
    role: 'other',
    is_same_post: false,
    is_facebook_ui: false,
    is_personal_profile: false,
    has_liked: false,
    has_commented: false,
    has_shared: false,
    like_icon: 'not-visible',
    uncertain: true,
    evidence: 'No draft label for this file.',
  };
}

function normalizeImage(raw, file) {
  const role = ['personal_profile', 'original_post', 'other'].includes(raw.role) ? raw.role : 'other';
  return {
    file,
    role,
    is_same_post: raw.is_same_post === true,
    is_facebook_ui: raw.is_facebook_ui !== false,
    is_personal_profile: role === 'personal_profile',
    has_liked: raw.has_liked === true,
    has_commented: raw.has_commented === true,
    has_shared: raw.has_shared === true,
    like_icon: raw.like_icon || 'not-visible',
    uncertain: raw.uncertain === true,
    evidence: String(raw.evidence || '').slice(0, 500),
  };
}

function loadLabels() {
  const byDataset = new Map();
  if (!fs.existsSync(LABEL_DIR)) return byDataset;
  for (const name of fs.readdirSync(LABEL_DIR)) {
    if (!name.endsWith('.json')) continue;
    const payload = JSON.parse(fs.readFileSync(path.join(LABEL_DIR, name), 'utf8'));
    if (!payload?.dataset) continue;
    const bucket = byDataset.get(payload.dataset) || { images: new Map(), reference: null, files: [] };
    bucket.files.push(name);
    if (payload.reference) {
      bucket.reference = bucket.reference || { page: '', caption: '', note: '' };
      for (const key of ['page', 'caption', 'note']) {
        const incoming = payload.reference[key] || '';
        const current = bucket.reference[key] || '';
        if (!incoming || current.includes(incoming)) continue;
        bucket.reference[key] = !current || incoming.includes(current) ? incoming : `${current} ${incoming}`;
      }
    }
    for (const image of payload.images || []) {
      const file = String(image.file || '').replaceAll('\\', '/');
      if (!file || bucket.images.has(file)) continue;
      bucket.images.set(file, { ...image, file });
    }
    byDataset.set(payload.dataset, bucket);
  }
  return byDataset;
}

function buildDataset(spec, labels) {
  const base = path.join(PROOFS, spec.id);
  const files = walkImages(base, base).sort();
  const groups = new Map();
  for (const file of files) {
    const id = personId(file);
    const raw = labels?.images.get(file);
    const image = raw ? normalizeImage(raw, file) : blankImage(file);
    const group = groups.get(id) || { id, display_name: '', images: [], names: [] };
    group.images.push(image);
    if (raw?.display_name) group.names.push(String(raw.display_name));
    groups.set(id, group);
  }
  for (const id of emptyPersonDirs(base)) {
    if (!groups.has(id)) groups.set(id, { id, display_name: '', images: [], names: [] });
  }
  const people = [...groups.values()].map((group) => {
    const counts = new Map();
    for (const name of group.names) counts.set(name, (counts.get(name) || 0) + 1);
    const display = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || group.id;
    return {
      id: group.id,
      display_name: display,
      review_status: 'needs_review',
      notes: group.images.some((image) => image.uncertain) ? 'At least one photo is marked uncertain.' : '',
      override: null,
      draft_source: 'screenshot_draft',
      images: group.images,
    };
  }).sort((a, b) => a.display_name.localeCompare(b.display_name, 'vi'));
  return {
    ...spec,
    reference: {
      page: labels?.reference?.page || '',
      caption: labels?.reference?.caption || '',
      note: labels?.reference?.note || '',
    },
    people,
  };
}

function main() {
  const existing = fs.existsSync(ANNOTATIONS) ? JSON.parse(fs.readFileSync(ANNOTATIONS, 'utf8')) : { version: 1, datasets: [] };
  const force = process.env.FORCE === '1';
  const labels = loadLabels();
  const kept = new Map((existing.datasets || []).map((dataset) => [dataset.id, dataset]));
  const datasets = DATASETS.map((spec) => {
    if (kept.has(spec.id) && !force) return kept.get(spec.id);
    return buildDataset(spec, labels.get(spec.id));
  });
  const payload = applyRollup({ version: 1, updated_at: new Date().toISOString(), datasets });
  fs.writeFileSync(ANNOTATIONS, `${JSON.stringify(payload, null, 2)}\n`);
  for (const dataset of payload.datasets) {
    const done = dataset.people.filter((person) => person.done).length;
    const missingLabels = dataset.people.reduce((sum, person) => sum + person.images.filter((image) => image.evidence === 'No draft label for this file.').length, 0);
    console.log(`${dataset.id}\t${done}/${dataset.people.length} done\tunlabeled_images=${missingLabels}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
