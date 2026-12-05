/**
 * Local review server for data/proofs annotations.
 * Binds to 127.0.0.1 only. Does not start the bot or call Gemini.
 *
 *   node tools/proof-review/server.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PROOFS = path.join(ROOT, 'data/proofs');
const ANNOTATIONS = path.join(PROOFS, 'annotations.json');
const PREVIOUS = path.join(PROOFS, 'annotations.prev.json');
const PUBLIC = path.join(__dirname, 'public');
const HOST = '127.0.0.1';
const START_PORT = Number(process.env.PROOF_REVIEW_PORT || 4317);

const DATASETS = new Set([
  'post_like_share_cmt',
  'like_share_cmt_post_2',
  'share_post',
  'share_post_2',
  'share_post_3',
  'share_video_post',
  'share_video_post_2',
  'share_video_post_3',
]);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function send(res, status, body, type = 'text/plain; charset=utf-8', cache = 'no-store') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache });
  res.end(body);
}

function proofFile(urlPath) {
  let rel = urlPath.replace(/^\/media\//, '');
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (rel.includes('\0')) return null;
  const parts = rel.split('/').filter(Boolean);
  if (parts.length < 2 || parts.some((part) => part === '..' || part === '.')) return null;
  if (!DATASETS.has(parts[0])) return null;
  const full = path.resolve(PROOFS, ...parts);
  const root = path.resolve(PROOFS, parts[0]) + path.sep;
  if (!full.startsWith(root)) return null;
  return full;
}

function readAnnotations() {
  if (!fs.existsSync(ANNOTATIONS)) {
    return { version: 1, updated_at: null, datasets: [] };
  }
  return JSON.parse(fs.readFileSync(ANNOTATIONS, 'utf8'));
}

function writeAnnotations(payload) {
  if (!payload || !Array.isArray(payload.datasets)) {
    throw new Error('annotations.datasets must be an array');
  }
  for (const dataset of payload.datasets) {
    if (!DATASETS.has(dataset.id)) throw new Error(`unknown dataset ${dataset.id}`);
  }
  payload.version = 1;
  payload.updated_at = new Date().toISOString();
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  if (fs.existsSync(ANNOTATIONS)) fs.copyFileSync(ANNOTATIONS, PREVIOUS);
  const tmp = `${ANNOTATIONS}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, ANNOTATIONS);
  return payload.updated_at;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}`);
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), TYPES['.html']);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/app.js') {
    send(res, 200, fs.readFileSync(path.join(PUBLIC, 'app.js')), TYPES['.js']);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/rollup.js') {
    send(res, 200, fs.readFileSync(path.join(__dirname, 'rollup.js')), TYPES['.js']);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/annotations') {
    try {
      send(res, 200, JSON.stringify(readAnnotations()), TYPES['.json']);
    } catch (error) {
      send(res, 500, error.message);
    }
    return;
  }
  if (req.method === 'PUT' && url.pathname === '/api/annotations') {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8_000_000) {
        send(res, 413, 'annotations too large');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const updatedAt = writeAnnotations(payload);
        send(res, 200, JSON.stringify({ ok: true, updated_at: updatedAt }), TYPES['.json']);
      } catch (error) {
        send(res, 400, error.message);
      }
    });
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
    const file = proofFile(url.pathname);
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      send(res, 404, 'not found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    send(res, 200, fs.readFileSync(file), TYPES[ext] || 'application/octet-stream', 'public, max-age=3600');
    return;
  }
  send(res, 404, 'not found');
});

function listen(port) {
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE' && port < START_PORT + 8) {
      listen(port + 1);
      return;
    }
    console.error(error.message);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    console.log(`proof review at http://${HOST}:${port}`);
  });
}

listen(START_PORT);
