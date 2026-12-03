# Technical Specification: TaskProof v2 (Hybrid Vision Pipeline + Hot-Swappable Dual-Engine Switch)

## 0. Instructions for the AI Coding Agent (Pre-Implementation Audit Protocol)

**STOP AND AUDIT FIRST:** Before modifying any source files, inspect the existing repository (`zalo_barobot`) to verify compatibility with this specification. Specifically, read and cross-check:
1. `package.json` & `Dockerfile` (check Node.js version, TypeScript build setup, existing dependencies like `better-sqlite3`, `sharp`/`jimp`, and Python OpenCV setup).
2. `src/supervisor.ts` (check how Process 1, Process 2, and `demo/match-pipeline/score_cli.py` are spawned and monitored).
3. Database initialization & migration files (check how `/data/app.db` tables `tasks`, `submissions`, `runtime_config`, and `processed_messages` are created/migrated).
4. Process 1 (`:3000`) command routers (`src/index.ts`, `src/channels/web.ts`, and any `src/taskproof/**` command/report handlers).
5. Process 2 (`:3001`) worker files (`src/taskproof/worker/runtime.ts`, `src/taskproof/worker/proofIngest.ts`, `src/taskproof/worker/reminders.ts`, and the SIFT IPC client).

**Deliverable from Audit:** Report any mismatches in file paths, function signatures, database column types, or `zca-js` message payload structures before generating implementation diffs.

The audit ran against this repo. **Section 0.A is the binding contract.** Where a code sample in sections 2–6 disagrees with 0.A, follow 0.A.

## 0.A Binding resolutions (approved after audit)

### 0.A.1 Where the code actually lives
- Supervisor (`src/supervisor.ts`) spawns only the official bot (`src/index.ts`, port 3000) and the worker (`src/taskproof/worker/index.ts`, `127.0.0.1:3001`). It waits for the bot `/health` before starting the worker. It does not spawn `score_cli.py`.
- The SIFT daemon is started lazily inside `src/taskproof/worker/imageMatch.ts` (`IMAGE_MATCH_PYTHON`, `IMAGE_MATCH_SCRIPT`, args `--serve`). `killChild()` already sends SIGTERM, then SIGKILL after 1s. Hybrid mode calls that stop. SIFT mode keeps the lazy start. Scoring stays one image at a time while SIFT is the active engine.
- Manager commands stay in the admin 1-1 chat. The webhook enters through `src/channels/webhook.ts` into `src/taskproof/commands/`. The linked group only receives member proofs and reminder mentions.
- Dashboard routes stay on `src/taskproof/http/webApi.ts`, mounted from `src/index.ts`. Do not add task-proof routes to `src/channels/web.ts`.
- Worker routes stay under `/internal/taskproof/*` and keep `x-internal-key`. Engine changes are `POST /internal/taskproof/engine-mode`. Completion stays `POST /internal/taskproof/report-now`. There is no `/engine-mode` and no `/task-completed`.
- Only the official bot migrates SQLite, inside `initTaskproofTables`. The worker only asserts tables exist.
- `runtime_config` is the schedule table. Do not store the engine flag there. Do not add `system_settings`. The flag is `taskproof_settings` key `taskproof_engine` (`hybrid` | `sift`), seeded to `hybrid`, overridable by `TASKPROOF_ENGINE` only when the row is missing. Process 1 writes the row. It then notifies the worker. The worker reads the row and starts or stops SIFT. It does not write the setting.
- `processed_messages` stays `(zca_group_id, msg_id, created_at)`. A failed score still does not claim the message.
- Proof files stay at `PROOF_DIR/<taskId>/<submissionId>.jpg`.
- Incoming proofs stay `{ threadId, msgId, uidFrom, displayName, href, thumb }`. The worker downloads the bytes. There is no `imageBuffer` on the Zalo event.
- `required_count` stays the member quota (default 12). `required_actions` is a separate JSON list. A member counts toward quota in hybrid mode only when `task_member_progress.is_completed = 1`.
- Facebook URL checks stay in `src/taskproof/commands/facebookUrl.ts`. Extend that file with canonical form, `mbasic.`, and `/share/r/`. Duplicate block is per `official_chat_id` of the linked group. A `completed` task still blocks the same canonical post until it is cancelled.
- `p-limit` is not a dependency. `tsconfig.json` emits CommonJS, and `p-limit` v5 is ESM-only. Gemini calls use a local cap of 2. SIFT stays serial.
- `analyzeSamplePost` takes one JPEG. Video upgrade uses the model's `is_video_post` only when `post_type_locked = 0`.
- `verdict` is nullable. Existing rows stay `NULL`. Do not default the column to `'PASS'`.
- Reminder exclusion (official bot uid, zca own uid, `remind_exclude_uids`, live bot uids) stays in both engines. Hybrid excludes members with `is_completed = 1` instead of "any submissions row".
- `/suatask` may edit `required_actions` and `post_type` on `collecting`, `overdue`, or `completed`. Recalculate `task_member_progress`. If the completed-member count drops below `required_count`, set the task back to `collecting` and clear `reported_at` only when it is still null. Do not un-send a report that already went out.

### 0.A.2 `submissions` rebuild
`UNIQUE(task_id, uid_from)` is an inline table constraint in `CREATE TABLE submissions`. SQLite cannot drop that with `ALTER TABLE`. `initTaskproofTables` reads `sqlite_master.sql` for `submissions`. When that SQL contains `UNIQUE(task_id, uid_from)`:

1. Add `proof_origin` first if that column is missing (`TEXT NOT NULL DEFAULT 'group'`).
2. Inside one transaction: `CREATE TABLE submissions_new` with the v2 columns and **no** unique on `(task_id, uid_from)`, `INSERT INTO submissions_new ... SELECT` every existing column, `DROP TABLE submissions`, `ALTER TABLE submissions_new RENAME TO submissions`, recreate `idx_submissions_task` and `idx_submissions_task_phash`.
3. Copied rows keep their ids. New columns on copied rows: `phash NULL`, `detected_* = 0`, `verdict NULL`.

`foreign_keys` stays ON. `submissions` references `tasks`. Nothing references `submissions`, so the drop is safe. Fresh databases create the v2 table directly and skip the rebuild.

After the unique constraint is gone, `INSERT ... ON CONFLICT(task_id, uid_from)` throws. The SIFT writer must not use that clause. It keeps today's one-group-proof-per-member rule in application code: find the existing group row and `UPDATE` it by `id`, otherwise `INSERT`. A `proof_origin = 'sample'` row is still not overwritten. Hybrid may store two `proof_origin = 'group'` rows for the same member (like/comment shot, then share shot).

### 0.A.3 Report photos (not a stitched collage)
`src/taskproof/records/report.ts` sends one Zalo photo per submission row to the admin 1-1 chat. `reportJpeg.ts` only re-encodes each file. Do not build a composite JPEG.

Choose the row set from **that task's** progress, not from the engine toggle currently in settings. A task can be completed under hybrid and reported after a later switch to SIFT.

- If `task_member_progress` has any row for the task: send `proof_origin = 'group'` rows whose member has `is_completed = 1` and whose `verdict` is `'PASS'` or `NULL`. Exclude `sample`, `FAIL`, and `REVIEW`. Order by `uid_from`, then `created_at`, so the one or two shots for a member stay together. Send every such row.
- If the task has no progress rows (legacy and SIFT): keep the current query, including the `sample` row. That row is the admin's counted proof today. Filtering those tasks by `is_completed = 1` yields an empty list. `photosLanded(0, …)` would then mark the task reported and delete the proof files.

### 0.A.4 1-1 wizard fast path
`/task`, the action reply, the sample photo, `/suatask`, and `/engine` all stay in the admin 1-1 chat. The task row is still inserted only after the sample image is accepted. Group pick (`task_group_picks`) still runs when more than one group is linked.

`task_sample_pending` and `task_group_picks` gain `required_actions` (JSON or NULL), `post_type`, and `post_type_locked`. NULL actions means "not chosen yet".

- `/task <url> full` or `/task <url> like cmt` stores the actions on the pending row (and on the group pick, if the picker is shown) and does **not** ask what to do. The next prompt is the existing sample-photo ask.
- `/task <url>` with no action keyword still asks: `Bài này cần làm những gì?`
- `/task <url> video` with no action keyword still asks for actions, and stores `post_type = video` with the lock set.
- A photo attached to the same message as a fast-path `/task` still skips the wait, matching today's sample handling.
- Labeled fields (`SoLuong`, `HanChot`, `BaoCao`, `Caption`) keep their current meaning. Action words are not those labels.

### 0.A.5 SIFT switch notice
`/engine` with no argument shows the current mode and does not warn. `/engine sift` and `POST /api/taskproof/engine` with `mode: "sift"` reply with the new mode plus this meaning: SIFT only checks that the screenshot is the same post. It does not judge Like, Comment, or Share. While SIFT is active, an open task's `required_actions` are stored and not enforced. One matching group proof completes that member, including a member who already sent only the first of two hybrid shots. `/engine hybrid` does not include that warning. The dashboard POST returns the same text in the JSON body.

---

## 1. Context, Problems Solved & Hardware Constraints

### 1.1 Runtime Constraints
- **Platform:** Railway Free Tier (**512 MB RAM hard limit**, single Docker container).
- **Current Topology:** 1 Supervisor + 2 Node.js processes (`:3000` Official Bot, `:3001` `zca-js` Worker) + 1 Python OpenCV SIFT daemon (`score_cli.py`), consuming ~320–420 MB RSS RAM at idle.
- **Memory Rule:** Do **NOT** add local ML/OCR runtimes (PyTorch, PaddleOCR, Tesseract). All new image processing in Node.js must use `sharp` (C++ `libvips`). Gemini calls use a local cap of 2 (see 0.A.1). Do not add the `p-limit` package.

### 1.2 Functional Limitations Addressed
1. **Video Posts:** SIFT keypoint matching fails on Facebook Video/Reels screenshots because 60–70% of the frame changes depending on playback timestamp.
2. **Multi-Action Tasks (`like`, `cmt`, `share`):** SIFT cannot verify UI semantic states (blue active Like button, user comment presence, or personal wall Share card). Furthermore, `like`/`cmt` happen on the original post screen (1 screenshot), while `share` happens on the user's profile wall (a 2nd screenshot).
3. **Interactive Task Creation & Live Editing:** Managers need both fast single-line `/task` creation and an interactive step-by-step prompt if parameters are omitted, duplicate Facebook URL prevention per group, automatic 3-layer `image` vs `video` detection, and `/suatask` to modify required actions mid-task with retroactive progress recalculation.
4. **Hot-Swappable Backup Engine:** The legacy Python SIFT pipeline must remain intact in the codebase and act as a runtime toggle switch (`hybrid` vs `sift`) for instant fallback without redeploying.

---

## 2. Dual-Engine Toggle Architecture (`hybrid` vs `sift`)

Both verification engines are encapsulated behind a unified `IVerificationEngine` interface and controlled by a shared runtime state stored in SQLite (`/data/app.db`).

```mermaid
flowchart TD
    ADMIN["Admin Chat (/engine) or Web Dashboard"] -->|"Update setting"| P1["Process 1 (:3000)"]
    P1 -->|"1. UPSERT runtime_config.taskproof_engine"| DB[("SQLite /data/app.db")]
    P1 -->|"2. POST http://127.0.0.1:3001/engine-mode"| P2["Process 2 Worker (:3001)"]
    
    P2 --> SWITCH{"Active Engine Mode"}
    SWITCH -->|"hybrid (Default)"| HYB["HybridEngine (pHash + Gemini Vision)<br/>• Kills idle score_cli.py (~120MB RAM freed)<br/>• Supports Video, Like/Cmt/Share, 1-2 proofs"]
    SWITCH -->|"sift (Backup)"| SIFT["LegacySiftEngine (score_cli.py)<br/>• Lazy-spawns Python SIFT daemon on demand<br/>• Routes to existing SIFT IPC pipeline"]
```

### 2.1 Memory-Safe Lifecycle Rules for the Toggle Switch
Section 0.A.1 replaces this storage choice.

- **Source of Truth:** `taskproof_settings` key `taskproof_engine` (`'hybrid' | 'sift'`). If that row is missing, use `process.env.TASKPROOF_ENGINE`, then `'hybrid'`.
- **When `hybrid` is active:** The Python SIFT child process (`score_cli.py`) **must NOT stay running idle**. When switching from `sift` $\rightarrow$ `hybrid`, Process 2 sends `SIGTERM` to `score_cli.py` to reclaim ~120 MB RAM for Railway stability.
- **When `sift` is active:** Process 2 lazily spawns `python3 demo/match-pipeline/score_cli.py --serve` on first proof or upon receiving `POST /engine-mode { "mode": "sift" }`, and routes incoming proofs through the existing SIFT matcher.
- **Chat & Dashboard Controls:**
  - Command: `/engine` (shows current mode), `/engine hybrid`, `/engine sift`.
  - Web API (`src/channels/web.ts`): `GET /api/taskproof/engine` and `POST /api/taskproof/engine` `{ "mode": "hybrid" | "sift" }`.

---

## 3. Idempotent SQLite Schema Migration (`/data/app.db`)

Section 0.A.2 replaces the `submissions` changes below. `verdict` is nullable. Do not add `DEFAULT 'PASS'`. The inline `UNIQUE(task_id, uid_from)` is removed by the table rebuild, not by `ALTER TABLE`.

Execute the other migrations on bot startup (checking `PRAGMA table_info(...)` before `ALTER TABLE` so existing deployments upgrade with zero downtime or data loss):

```sql
-- 1. Extend tasks table (backward compatible with legacy SIFT)
ALTER TABLE tasks ADD COLUMN canonical_link TEXT;
ALTER TABLE tasks ADD COLUMN post_type TEXT NOT NULL DEFAULT 'image'; -- 'image' | 'video'
ALTER TABLE tasks ADD COLUMN post_type_locked INTEGER NOT NULL DEFAULT 0; -- 1 if explicitly set by manager
ALTER TABLE tasks ADD COLUMN required_actions TEXT NOT NULL DEFAULT '["like"]'; -- JSON array of 'like' | 'cmt' | 'share'
ALTER TABLE tasks ADD COLUMN sample_meta TEXT; -- JSON: { page_name, caption_excerpt, is_video_post }

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_unique_post_per_group
ON tasks(official_chat_id, canonical_link)
WHERE status != 'cancelled' AND canonical_link IS NOT NULL;

-- 2. Extend submissions table
ALTER TABLE submissions ADD COLUMN phash TEXT;
ALTER TABLE submissions ADD COLUMN detected_like INTEGER NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN detected_cmt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN detected_share INTEGER NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN verdict TEXT; -- NULL legacy, or 'PASS' | 'FAIL' | 'REVIEW'

CREATE INDEX IF NOT EXISTS idx_submissions_task_phash ON submissions(task_id, phash);

-- 3. New table: Per-member cumulative progress for 1-image or 2-image tasks
CREATE TABLE IF NOT EXISTS task_member_progress (
    task_id TEXT NOT NULL,
    uid_from TEXT NOT NULL,
    display_name TEXT,
    has_liked INTEGER NOT NULL DEFAULT 0,
    has_commented INTEGER NOT NULL DEFAULT 0,
    has_shared INTEGER NOT NULL DEFAULT 0,
    is_completed INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    PRIMARY KEY (task_id, uid_from),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
```

---

## 4. Process 1 (`:3000`) — Task Management, Commands & Reporting

### 4.1 Facebook URL Canonicalizer & Duplicate Blocker (`src/taskproof/linkGuard.ts`)
Prevents creating duplicate tasks for the same Facebook post within the same group (`official_chat_id`), even when tracking query parameters (`mibextid`, `rdid`, `__cft__`) or subdomains (`m.`, `www.`, `mbasic.`) differ. Also detects video URLs automatically.

```typescript
import Database from 'better-sqlite3';

const KEEP_QUERY_PARAMS = new Set(['story_fbid', 'id', 'v', 'fbid', 'set']);

export function normalizeFacebookUrl(rawUrl: string): {
  canonicalUrl: string;
  isVideoUrl: boolean;
} {
  const url = new URL(rawUrl.trim());
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|mbasic\.|web\.)/, '');
  const pathname = url.pathname.replace(/\/+$/, '');

  const cleanParams = new URLSearchParams();
  for (const [key, value] of Array.from(url.searchParams.entries()).sort()) {
    if (KEEP_QUERY_PARAMS.has(key)) {
      cleanParams.set(key, value);
    }
  }

  const queryString = cleanParams.toString();
  const canonicalUrl = `${host}${pathname}${queryString ? `?${queryString}` : ''}`;

  const isVideoUrl =
    host === 'fb.watch' ||
    /\/(reel|reels|videos|watch|share\/v|share\/r)(\/|$)/i.test(pathname);

  return { canonicalUrl, isVideoUrl };
}

export function findDuplicatePostTask(
  db: Database.Database,
  officialChatId: string,
  canonicalUrl: string
): { id: string; short_code: string; status: string; required_actions: string } | null {
  return (
    (db
      .prepare(
        `SELECT id, short_code, status, required_actions
         FROM tasks
         WHERE official_chat_id = ?
           AND canonical_link = ?
           AND status != 'cancelled'
         LIMIT 1`
      )
      .get(officialChatId, canonicalUrl) as
      | { id: string; short_code: string; status: string; required_actions: string }
      | undefined) ?? null
  );
}
```

### 4.2 Action & Media Type Parser (`src/taskproof/actionParser.ts`)
Supports both explicit flags and natural Vietnamese keywords. Explicit flags always override auto-detection.

```typescript
export type ActionType = 'like' | 'cmt' | 'share';

export interface ParsedTaskSpec {
  actions: ActionType[];
  postType?: 'image' | 'video'; // undefined = let system auto-detect from URL + sample image
}

export function parseTaskSpec(input: string): ParsedTaskSpec {
  const normalized = input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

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

  return {
    actions: Array.from(actionSet),
    postType,
  };
}
```

### 4.3 Interactive `/task` Creation Flow (`src/taskproof/taskWizard.ts`)
1. **Step 1 (`/task [URL] ...`):**
   - Normalize URL via `normalizeFacebookUrl(url)`. Check `findDuplicatePostTask()`; if found, reject immediately with the existing `#short_code` and status.
   - Parse actions and media type via `parseTaskSpec(commandText)`.
   - Determine initial `post_type`: if `spec.postType` is defined, set `post_type = spec.postType` and `post_type_locked = 1`. Otherwise, if `isVideoUrl === true`, set `post_type = 'video'`, else `'image'` (`post_type_locked = 0`).
   - **Branch A (Actions provided in command):** Save task (`status = 'awaiting_sample'` if no image attached yet, or proceed directly to Sample Analysis if image was attached).
   - **Branch B (Actions omitted):** Save draft task with `status = 'awaiting_actions'` and prompt manager:
     > `📋 Nháp task #CODE. Bài này cần làm những gì? (Gõ tự do, vd: like, like cmt, full, hoặc kèm video/anh)`
2. **Step 2 (Manager replies with actions, e.g., `like cmt share` or `full video`):**
   - Match active draft task (`status = 'awaiting_actions'`) in that chat.
   - Parse reply with `parseTaskSpec(replyText)`. Update `required_actions` and `post_type` (locking `post_type_locked = 1` if explicitly stated).
   - If `sample_stored_path` is already present, run Sample Analysis immediately and set `status = 'collecting'`. Otherwise set `status = 'awaiting_sample'` and ask for 1 sample screenshot.
   Section 0.A.4 replaces the in-group draft statuses. The pending row lives in `task_sample_pending` until the sample is accepted.
3. **Step 3 (Sample Analysis — Hybrid Mode Only):**
   - Call `analyzeSamplePost(sampleJpeg)` using Gemini Vision to extract `page_name`, `caption_excerpt`, and `is_video_post`.
   - If `post_type_locked === 0` and `meta.is_video_post === true`, automatically upgrade `post_type = 'video'`.
   - Set `status = 'collecting'` and notify Worker via `POST http://127.0.0.1:3001/ensure-listening`.

### 4.4 Live Task Editor `/suatask` (`src/taskproof/taskEditor.ts`)
Allows changing `required_actions` and/or `post_type` while a task is `collecting` or `completed`, and **automatically recalculates** `task_member_progress.is_completed` for all members who already submitted proofs.

```typescript
import Database from 'better-sqlite3';
import { ActionType } from './actionParser';

export function updateTaskConfig(
  db: Database.Database,
  taskId: string,
  updates: {
    newActions?: ActionType[];
    newPostType?: 'image' | 'video';
  }
) {
  const runTx = db.transaction(() => {
    const task = db
      .prepare(`SELECT id, required_actions, post_type, required_count FROM tasks WHERE id = ?`)
      .get(taskId) as
      | { id: string; required_actions: string; post_type: 'image' | 'video'; required_count: number }
      | undefined;

    if (!task) throw new Error('Task not found');

    const finalActions: ActionType[] =
      updates.newActions && updates.newActions.length > 0
        ? updates.newActions
        : JSON.parse(task.required_actions);

    const finalPostType = updates.newPostType ?? task.post_type;
    const lockFlag = updates.newPostType ? 1 : 0;

    db.prepare(
      `UPDATE tasks
       SET required_actions = ?,
           post_type = ?,
           post_type_locked = CASE WHEN ? = 1 THEN 1 ELSE post_type_locked END
       WHERE id = ?`
    ).run(JSON.stringify(finalActions), finalPostType, lockFlag, taskId);

    const needLike = finalActions.includes('like') ? 1 : 0;
    const needCmt = finalActions.includes('cmt') ? 1 : 0;
    const needShare = finalActions.includes('share') ? 1 : 0;
    const now = Date.now();

    db.prepare(
      `UPDATE task_member_progress
       SET is_completed = CASE
             WHEN has_liked >= ? AND has_commented >= ? AND has_shared >= ? THEN 1
             ELSE 0
           END,
           completed_at = CASE
             WHEN has_liked >= ? AND has_commented >= ? AND has_shared >= ? THEN COALESCE(completed_at, ?)
             ELSE NULL
           END,
           updated_at = ?
       WHERE task_id = ?`
    ).run(needLike, needCmt, needShare, needLike, needCmt, needShare, now, now, taskId);

    const stats = db
      .prepare(
        `SELECT
           COUNT(*) as total_submitters,
           SUM(CASE WHEN is_completed = 1 THEN 1 ELSE 0 END) as completed_count
         FROM task_member_progress
         WHERE task_id = ?`
      )
      .get(taskId) as { total_submitters: number; completed_count: number };

    return {
      finalActions,
      finalPostType,
      completedCount: stats.completed_count ?? 0,
      incompleteCount: (stats.total_submitters ?? 0) - (stats.completed_count ?? 0),
    };
  });

  return runTx();
}
```

### 4.5 Completion report photos (`POST /internal/taskproof/report-now`)
Section 0.A.3 replaces this section. The report sends one photo per row. It does not build a composite JPEG. Row selection follows whether **that task** has `task_member_progress` rows, not the engine toggle.

---

## 5. Process 2 (`:3001` Worker) — Verification Engines & Ingestion

### 5.1 Local Perceptual Hash & Compression (`src/taskproof/worker/imageHash.ts`)
Computes a 64-bit `dHash` (resilient to Zalo re-compression and minor status-bar cropping) and produces a `768px` JPEG buffer (`~70 KB`) ready for Gemini Vision.

```typescript
import sharp from 'sharp';

export async function computeDHash(imageBuffer: Buffer): Promise<{
  hashHex: string;
  resizedJpeg: Buffer;
}> {
  const { data } = await sharp(imageBuffer)
    .resize(9, 8, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let bits = 0n;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const idx = row * 9 + col;
      bits = (bits << 1n) | (data[idx] > data[idx + 1] ? 1n : 0n);
    }
  }
  const hashHex = bits.toString(16).padStart(16, '0');

  const resizedJpeg = await sharp(imageBuffer)
    .resize({ width: 768, withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();

  return { hashHex, resizedJpeg };
}

export function hammingDistance(hexA: string, hexB: string): number {
  let xor = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}
```

### 5.2 Gemini Vision Analyzer (`src/taskproof/worker/geminiVerifier.ts`)
Always extracts all 3 action booleans (`has_liked`, `has_commented`, `has_shared`) in a single call so retroactive `/suatask` edits work without re-querying the API.

```typescript
import fs from 'node:fs/promises';
import sharp from 'sharp';
import { GoogleGenAI, Type, Schema } from '@google/genai';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
const sampleJpegCache = new Map<string, Buffer>();

export function evictSampleCache(taskId: string) {
  sampleJpegCache.delete(taskId);
}

export async function getCompressedSample(taskId: string, sampleStoredPath: string): Promise<Buffer> {
  const cached = sampleJpegCache.get(taskId);
  if (cached) return cached;

  const rawBuffer = await fs.readFile(sampleStoredPath);
  const compressed = await sharp(rawBuffer)
    .resize({ width: 768, withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();

  sampleJpegCache.set(taskId, compressed);
  return compressed;
}

export interface ProofAnalysis {
  is_facebook_ui: boolean;
  is_same_post: boolean;
  has_liked: boolean;
  has_commented: boolean;
  has_shared: boolean;
  confidence: number;
  reject_reason: string;
}

const analysisSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    is_facebook_ui: {
      type: Type.BOOLEAN,
      description: 'True if Image 2 is a screenshot of Facebook mobile app or web browser.',
    },
    is_same_post: {
      type: Type.BOOLEAN,
      description: 'True if Image 2 shows the exact same Facebook post as Image 1 (either directly or embedded inside a personal wall Share card).',
    },
    has_liked: {
      type: Type.BOOLEAN,
      description: 'True if the Like button is highlighted blue or an active reaction icon (Heart, Care, etc.) is selected on the post.',
    },
    has_commented: {
      type: Type.BOOLEAN,
      description: 'True if a user comment is visible beneath the post.',
    },
    has_shared: {
      type: Type.BOOLEAN,
      description: 'True if Image 2 shows a profile/group feed where the user shared this post (with a share header or nested original post card).',
    },
    confidence: {
      type: Type.NUMBER,
      description: 'Confidence score from 0.0 to 1.0.',
    },
    reject_reason: {
      type: Type.STRING,
      description: 'Short Vietnamese explanation if is_same_post is false.',
    },
  },
  required: [
    'is_facebook_ui',
    'is_same_post',
    'has_liked',
    'has_commented',
    'has_shared',
    'confidence',
    'reject_reason',
  ],
};

const sampleSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    page_name: { type: Type.STRING },
    caption_excerpt: { type: Type.STRING },
    is_video_post: {
      type: Type.BOOLEAN,
      description: 'True if the post contains a video player, Play button, duration bar, or Reels UI.',
    },
  },
  required: ['page_name', 'caption_excerpt', 'is_video_post'],
};

async function callWithRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt > maxRetries) throw err;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
}

export async function analyzeSamplePost(sampleJpeg: Buffer) {
  return callWithRetry(async () => {
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: [
        { inlineData: { mimeType: 'image/jpeg', data: sampleJpeg.toString('base64') } },
        'Extract the Facebook Page/Author name, first 150 chars of caption, and determine whether this post is a video/Reels post.',
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: sampleSchema,
        temperature: 0,
      },
    });
    return JSON.parse(response.text!) as {
      page_name: string;
      caption_excerpt: string;
      is_video_post: boolean;
    };
  });
}

export async function analyzeProofAgainstSample(params: {
  sampleJpeg: Buffer;
  proofJpeg: Buffer;
  postType: 'image' | 'video';
  referenceText: string;
}): Promise<ProofAnalysis> {
  const postRule =
    params.postType === 'video'
      ? 'VIDEO POST RULE: The video frame in the center will differ depending on playback timestamp. Ignore the center video frame; match strictly by Page Avatar, Page Name, and Caption text above the video.'
      : 'IMAGE POST RULE: Match Page Name, Caption, and the embedded image content inside the post.';

  const prompt = [
    'You are a Facebook task-proof verification engine.',
    'Image 1 is the SAMPLE screenshot of the target post. Image 2 is the MEMBER SUBMISSION screenshot.',
    postRule,
    `Reference caption: "${params.referenceText || ''}"`,
    'Inspect Image 2 and return the status of all 3 actions (has_liked, has_commented, has_shared) regardless of whether Image 2 is the original post screen or a shared profile post screen.',
  ].join('\n');

  return callWithRetry(async () => {
    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: [
        { inlineData: { mimeType: 'image/jpeg', data: params.sampleJpeg.toString('base64') } },
        { inlineData: { mimeType: 'image/jpeg', data: params.proofJpeg.toString('base64') } },
        prompt,
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: analysisSchema,
        temperature: 0.1,
      },
    });

    return JSON.parse(response.text!) as ProofAnalysis;
  });
}
```

### 5.3 Engine Toggle Controller (`src/taskproof/worker/engineSwitch.ts`)
Section 0.A.1 replaces the `system_settings` read and write in the sample below. The class reads `taskproof_settings` and only starts or stops the SIFT child.

Manages hot-swapping between `'hybrid'` and `'sift'` and controls the Python child process lifecycle so RAM stays low.

```typescript
import Database from 'better-sqlite3';

export type VerificationEngineMode = 'hybrid' | 'sift';

export class EngineSwitchManager {
  private currentMode: VerificationEngineMode;

  constructor(
    private db: Database.Database,
    private hooks: {
      startSiftDaemon: () => Promise<void>;
      stopSiftDaemon: () => Promise<void>;
    }
  ) {
    this.currentMode = this.readModeFromDb();
  }

  public readModeFromDb(): VerificationEngineMode {
    const row = this.db
      .prepare(`SELECT value FROM system_settings WHERE key = 'taskproof_engine'`)
      .get() as { value: string } | undefined;

    const raw = row?.value || process.env.TASKPROOF_ENGINE || 'hybrid';
    return raw === 'sift' ? 'sift' : 'hybrid';
  }

  public getMode(): VerificationEngineMode {
    return this.currentMode;
  }

  public async setMode(newMode: VerificationEngineMode): Promise<VerificationEngineMode> {
    this.db
      .prepare(
        `INSERT INTO system_settings (key, value, updated_at)
         VALUES ('taskproof_engine', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(newMode, Date.now());

    this.currentMode = newMode;

    if (newMode === 'hybrid') {
      // Reclaim ~120MB RAM by stopping idle Python OpenCV daemon
      await this.hooks.stopSiftDaemon();
    } else {
      // Lazy-start Python SIFT daemon for backup pipeline
      await this.hooks.startSiftDaemon();
    }

    return this.currentMode;
  }
}
```
*(Superseded by 0.A.1: store `taskproof_engine` in `taskproof_settings`. Do not create `system_settings`. The worker does not write this row.)*

### 5.4 Dual-Mode Proof Ingestion (`src/taskproof/worker/proofIngest.ts`)
Dispatches to `legacySiftIngest()` when `engineSwitch.getMode() === 'sift'`, and executes the new `pHash + Gemini Vision + Multi-Proof Aggregator` pipeline when `'hybrid'`.

```typescript
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import pLimit from 'p-limit';
import { computeDHash, hammingDistance } from './imageHash';
import {
  getCompressedSample,
  analyzeProofAgainstSample,
  evictSampleCache,
} from './geminiVerifier';
import { EngineSwitchManager } from './engineSwitch';
import { ActionType } from '../actionParser';

const PROOFS_DIR = '/data/proofs';
const BOT_INTERNAL_URL = 'http://127.0.0.1:3000';
const concurrencyLimit = pLimit(2);
const missingActionTimers = new Map<string, NodeJS.Timeout>();

const ACTION_LABELS: Record<ActionType, string> = {
  like: 'Like/Cảm xúc',
  cmt: 'Bình luận',
  share: 'Chia sẻ (Share)',
};

export interface IncomingGroupImage {
  messageId: string;
  zcaGroupId: string;
  uidFrom: string;
  displayName: string;
  imageUrl: string;
  imageBuffer: Buffer;
}

export interface IngestDeps {
  db: Database.Database;
  engineSwitch: EngineSwitchManager;
  runLegacySiftIngest: (msg: IncomingGroupImage) => Promise<void>;
  sendGroupMention: (zcaGroupId: string, uid: string, displayName: string, text: string) => Promise<void>;
}

export async function handleIncomingProofImage(
  msg: IncomingGroupImage,
  deps: IngestDeps
): Promise<void> {
  // Hot-swap toggle check: route to legacy Python SIFT pipeline if backup mode is active
  if (deps.engineSwitch.getMode() === 'sift') {
    return deps.runLegacySiftIngest(msg);
  }

  const { db, sendGroupMention } = deps;

  // 1. Deduplicate incoming Zalo message ID
  const dedup = db
    .prepare(`INSERT OR IGNORE INTO processed_messages (message_id, processed_at) VALUES (?, ?)`)
    .run(msg.messageId, Date.now());
  if (dedup.changes === 0) return;

  // 2. Find collecting tasks in this group that this member has NOT completed yet
  const candidateTasks = db
    .prepare(
      `SELECT t.id, t.short_code, t.post_type, t.reference_text, t.required_actions,
              t.required_count, t.sample_stored_path
       FROM tasks t
       LEFT JOIN task_member_progress p
         ON p.task_id = t.id AND p.uid_from = ?
       WHERE t.zca_group_id = ?
         AND t.status = 'collecting'
         AND t.sample_stored_path IS NOT NULL
         AND COALESCE(p.is_completed, 0) = 0
       ORDER BY t.created_at DESC`
    )
    .all(msg.uidFrom, msg.zcaGroupId) as Array<{
    id: string;
    short_code: string;
    post_type: 'image' | 'video';
    reference_text: string;
    required_actions: string;
    required_count: number;
    sample_stored_path: string;
  }>;

  if (candidateTasks.length === 0) return;

  // 3. Compute 64-bit dHash & compress to 768px JPEG
  let hashHex: string;
  let proofJpeg: Buffer;
  try {
    const processed = await computeDHash(msg.imageBuffer);
    hashHex = processed.hashHex;
    proofJpeg = processed.resizedJpeg;
  } catch {
    return;
  }

  // 4. Local anti-cheat: block duplicate screenshots across different members (0 API tokens)
  const taskIds = candidateTasks.map((t) => t.id);
  const placeholders = taskIds.map(() => '?').join(',');
  const existingHashes = db
    .prepare(
      `SELECT task_id, uid_from, display_name, phash
       FROM submissions
       WHERE task_id IN (${placeholders}) AND phash IS NOT NULL`
    )
    .all(...taskIds) as Array<{
    task_id: string;
    uid_from: string;
    display_name: string;
    phash: string;
  }>;

  for (const row of existingHashes) {
    if (hammingDistance(hashHex, row.phash) <= 5) {
      if (row.uid_from === msg.uidFrom) return; // Same user resent identical image -> ignore silently
      await sendGroupMention(
        msg.zcaGroupId,
        msg.uidFrom,
        msg.displayName,
        `⚠️ Ảnh này trùng với ảnh đã nộp trước đó của ${row.display_name}. Vui lòng tự chụp màn hình bài làm của mình nhé!`
      );
      return;
    }
  }

  // 5. Semantic verification via Gemini Vision (max 2 concurrent requests)
  await concurrencyLimit(async () => {
    for (const task of candidateTasks) {
      let analysis;
      try {
        const sampleJpeg = await getCompressedSample(task.id, task.sample_stored_path);
        analysis = await analyzeProofAgainstSample({
          sampleJpeg,
          proofJpeg,
          postType: task.post_type,
          referenceText: task.reference_text,
        });
      } catch {
        await saveReviewSubmission(db, msg, task.id, hashHex, proofJpeg);
        return;
      }

      if (!analysis.is_facebook_ui) return;
      if (!analysis.is_same_post) continue;

      await processMatchedSubmission(db, msg, task, hashHex, proofJpeg, analysis, sendGroupMention);
      return;
    }
  });
}

async function processMatchedSubmission(
  db: Database.Database,
  msg: IncomingGroupImage,
  task: {
    id: string;
    short_code: string;
    required_actions: string;
    required_count: number;
  },
  hashHex: string,
  proofJpeg: Buffer,
  analysis: {
    has_liked: boolean;
    has_commented: boolean;
    has_shared: boolean;
    confidence: number;
  },
  sendGroupMention: IngestDeps['sendGroupMention']
) {
  await fs.mkdir(PROOFS_DIR, { recursive: true });
  const submissionId = crypto.randomUUID();
  const storedPath = path.join(PROOFS_DIR, `${task.id}_${msg.uidFrom}_${submissionId.slice(0, 8)}.jpg`);
  await fs.writeFile(storedPath, proofJpeg);

  const requiredActions = JSON.parse(task.required_actions) as ActionType[];
  const needLike = requiredActions.includes('like') ? 1 : 0;
  const needCmt = requiredActions.includes('cmt') ? 1 : 0;
  const needShare = requiredActions.includes('share') ? 1 : 0;
  const now = Date.now();

  const txResult = db.transaction(() => {
    db.prepare(
      `INSERT INTO submissions (
         id, task_id, uid_from, display_name, image_url, stored_path,
         match_score, created_at, proof_origin, phash,
         detected_like, detected_cmt, detected_share, verdict
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'group', ?, ?, ?, ?, 'PASS')`
    ).run(
      submissionId,
      task.id,
      msg.uidFrom,
      msg.displayName,
      msg.imageUrl,
      storedPath,
      analysis.confidence,
      now,
      hashHex,
      analysis.has_liked ? 1 : 0,
      analysis.has_commented ? 1 : 0,
      analysis.has_shared ? 1 : 0
    );

    const prev = db
      .prepare(
        `SELECT has_liked, has_commented, has_shared
         FROM task_member_progress WHERE task_id = ? AND uid_from = ?`
      )
      .get(task.id, msg.uidFrom) as
      | { has_liked: number; has_commented: number; has_shared: number }
      | undefined;

    const liked = Math.max(prev?.has_liked ?? 0, analysis.has_liked ? 1 : 0);
    const cmt = Math.max(prev?.has_commented ?? 0, analysis.has_commented ? 1 : 0);
    const shared = Math.max(prev?.has_shared ?? 0, analysis.has_shared ? 1 : 0);
    const isCompleted = liked >= needLike && cmt >= needCmt && shared >= needShare ? 1 : 0;

    db.prepare(
      `INSERT INTO task_member_progress (
         task_id, uid_from, display_name, has_liked, has_commented, has_shared,
         is_completed, updated_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, uid_from) DO UPDATE SET
         display_name = excluded.display_name,
         has_liked = excluded.has_liked,
         has_commented = excluded.has_commented,
         has_shared = excluded.has_shared,
         is_completed = excluded.is_completed,
         updated_at = excluded.updated_at,
         completed_at = COALESCE(task_member_progress.completed_at, excluded.completed_at)`
    ).run(
      task.id,
      msg.uidFrom,
      msg.displayName,
      liked,
      cmt,
      shared,
      isCompleted,
      now,
      isCompleted ? now : null
    );

    const countRow = db
      .prepare(`SELECT COUNT(*) as cnt FROM task_member_progress WHERE task_id = ? AND is_completed = 1`)
      .get(task.id) as { cnt: number };

    return { isCompleted, totalCompleted: countRow.cnt };
  })();

  const timerKey = `${task.id}:${msg.uidFrom}`;

  if (txResult.isCompleted === 1) {
    if (missingActionTimers.has(timerKey)) {
      clearTimeout(missingActionTimers.get(timerKey)!);
      missingActionTimers.delete(timerKey);
    }

    if (txResult.totalCompleted >= task.required_count) {
      evictSampleCache(task.id);
      await fetch(`${BOT_INTERNAL_URL}/task-completed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id }),
      }).catch(() => {});
    }
    return;
  }

  // Debounce 15s for 2-image tasks (e.g., member sends Like+Cmt screenshot first, then Share screenshot 3s later)
  if (missingActionTimers.has(timerKey)) {
    clearTimeout(missingActionTimers.get(timerKey)!);
  }

  const timer = setTimeout(async () => {
    missingActionTimers.delete(timerKey);

    const latest = db
      .prepare(
        `SELECT p.has_liked, p.has_commented, p.has_shared, p.is_completed, t.required_actions, t.short_code
         FROM task_member_progress p
         JOIN tasks t ON t.id = p.task_id
         WHERE p.task_id = ? AND p.uid_from = ? AND t.status = 'collecting'`
      )
      .get(task.id, msg.uidFrom) as
      | {
          has_liked: number;
          has_commented: number;
          has_shared: number;
          is_completed: number;
          required_actions: string;
          short_code: string;
        }
      | undefined;

    if (!latest || latest.is_completed === 1) return;

    const reqs = JSON.parse(latest.required_actions) as ActionType[];
    const missing: string[] = [];
    if (reqs.includes('like') && !latest.has_liked) missing.push(ACTION_LABELS.like);
    if (reqs.includes('cmt') && !latest.has_commented) missing.push(ACTION_LABELS.cmt);
    if (reqs.includes('share') && !latest.has_shared) missing.push(ACTION_LABELS.share);

    if (missing.length > 0) {
      await sendGroupMention(
        msg.zcaGroupId,
        msg.uidFrom,
        msg.displayName,
        `📌 Task #${latest.short_code} đã ghi nhận ảnh vừa gửi, nhưng còn thiếu: **${missing.join(', ')}**. Bổ sung giúp nhé!`
      );
    }
  }, 15_000);

  missingActionTimers.set(timerKey, timer);
}

async function saveReviewSubmission(
  db: Database.Database,
  msg: IncomingGroupImage,
  taskId: string,
  hashHex: string,
  proofJpeg: Buffer
) {
  await fs.mkdir(PROOFS_DIR, { recursive: true });
  const id = crypto.randomUUID();
  const storedPath = path.join(PROOFS_DIR, `review_${taskId}_${id.slice(0, 8)}.jpg`);
  await fs.writeFile(storedPath, proofJpeg);

  db.prepare(
    `INSERT INTO submissions (
       id, task_id, uid_from, display_name, image_url, stored_path,
       match_score, created_at, proof_origin, phash, verdict
     ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'group', ?, 'REVIEW')`
  ).run(id, taskId, msg.uidFrom, msg.displayName, msg.imageUrl, storedPath, Date.now(), hashHex);
}
```

### 5.5 Dual-Mode Reminder Query (`src/taskproof/worker/reminders.ts`)
Update the unsubmitted-member calculation for `/nhac` so it respects the active engine mode:
- **In `'hybrid'` mode:** Exclude only members who have `is_completed = 1` in `task_member_progress` for that `task_id`. Members who submitted 1/2 required proofs (e.g., missing `share`) remain in the `@mention` reminder list.
- **In `'sift'` mode:** Keep the legacy query excluding `uid_from` present in `submissions` for that `task_id`.

```typescript
export function getUnsubmittedMembers(
  db: Database.Database,
  taskId: string,
  zcaGroupId: string,
  engineMode: 'hybrid' | 'sift'
): Array<{ user_id: string; display_name: string }> {
  if (engineMode === 'hybrid') {
    return db
      .prepare(
        `SELECT m.user_id, m.display_name
         FROM group_members_cache m
         WHERE m.zca_group_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM task_member_progress p
             WHERE p.task_id = ? AND p.uid_from = m.user_id AND p.is_completed = 1
           )`
      )
      .all(zcaGroupId, taskId) as Array<{ user_id: string; display_name: string }>;
  }

  return db
    .prepare(
      `SELECT m.user_id, m.display_name
       FROM group_members_cache m
       WHERE m.zca_group_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM submissions s
           WHERE s.task_id = ? AND s.uid_from = m.user_id
         )`
    )
    .all(zcaGroupId, taskId) as Array<{ user_id: string; display_name: string }>;
}
```

---

## 6. Dependencies, Environment & Verification Checklist

### 6.1 Dependencies & Environment Variables
- **NPM Packages (`package.json`):**
  - `@google/genai` (official Gemini SDK supporting structured JSON `responseSchema`)
  - `sharp` (ensure Alpine/Debian Linux Docker build supports `sharp` prebuilt binaries)
  - Do not add `p-limit`. Audit result: `"module": "commonjs"`. Use a local Gemini cap of 2.
- **Keep in `Dockerfile`:** Keep `python3`, `opencv-python-headless`, `numpy`, and `demo/match-pipeline/score_cli.py` so the `'sift'` backup switch remains functional.
- **Environment Variables:**
  - `GEMINI_API_KEY`: Required for `'hybrid'` mode.
  - `TASKPROOF_ENGINE`: Optional default (`hybrid` | `sift`, defaults to `hybrid`).

### 6.2 Post-Implementation Verification Plan
1. **Audit & Typecheck:** Run `npm run build` (`tsc`) and verify zero type errors.
2. **Toggle Switch Test:**
   - Start container with `TASKPROOF_ENGINE=hybrid`; confirm via `ps aux` that `score_cli.py` is **not** consuming RAM.
   - Run `/engine sift` (or `POST /api/taskproof/engine`); confirm `score_cli.py` spawns and processes a test proof via SIFT.
   - Switch back via `/engine hybrid`; confirm `score_cli.py` terminates cleanly and RSS RAM drops back below ~350 MB.
3. **Duplicate Link Guard Test:** Send `/task https://www.facebook.com/page/posts/123?mibextid=abc` twice in the same group; confirm the second attempt is blocked with a reference to the existing `#short_code`.
4. **Interactive Wizard & Auto-Video Detection:** Send `/task https://fb.watch/xyz/` without actions $\rightarrow$ reply `like cmt` $\rightarrow$ upload sample screenshot $\rightarrow$ verify `post_type` resolves to `'video'`.
5. **Multi-Action & `/suatask` Test:** Create a `like` task, have a user submit a screenshot containing both Like + Comment, then run `/suatask #CODE like cmt share` and verify the user transitions to incomplete (`missing: Chia sẻ (Share)`) until they submit their wall share screenshot.