# Performance and Leanness Audit — zalo_barobot

Read-only audit. No source, config, test or dependency file was changed. `AUDIT.md` is the only file created.

## 0. Context and architecture (Step 1)

The Context fields in the request were blank, so these are inferred from the code.

- **Purpose:** Military squad duty-schedule dispatcher. It also does two-site patrol reporting, inter-squad shift swaps (`doi`) and Facebook share-proof verification. It integrates Zalo (Official Bot Platform plus personal `zca-js`), Google Sheets, Gemini Vision / OpenCV SIFT, SQLite and an admin web dashboard.
- **Target environment:** One Railway container with about 512 MB RAM (stated in `src/taskproof/worker/geminiVerifier.ts:17` and `src/taskproof/worker/runtime.ts:625`). It runs Node 22 plus a Python 3.12 venv, with a persistent `/data` volume. Admins use the dashboard on desktop and mobile.
- **Expected scale:** Small unit. About 2–5 squads, 15–50 members per group, 3–5 daily schedules, 1–5 task-proof campaigns a day with 10–50 screenshots each, and 1–2 admin users.
- **Inferred pain points:** Memory headroom across three processes (supervisor, bot, worker) plus the optional Python SIFT daemon. The in-progress taskproof v2 Hybrid/Gemini migration (visible in the dirty git tree) and external API stability are the other two.

### Architecture

`src/supervisor.ts` runs two supervised processes that share one SQLite file (`/data/app.db`, WAL mode).

1. **Official Bot (`src/index.ts`, :3000)**
   - Express server: `/health`, Zalo webhook, `/internal/run-due-jobs`, worker callbacks and signed file URLs, Basic-Auth dashboard (`public/index.html`) and REST APIs.
   - A 1-minute `node-cron` tick. It is the only process that creates tables.
2. **Taskproof Worker (`src/taskproof/worker/index.ts`, 127.0.0.1:3001)**
   - `zca-js` session and QR login, group listener, member cache, `@mention` reminders and `/quet` history scan.
   - Proof verification runs in one of two modes. Hybrid (dHash + Gemini, the default) or SIFT (a persistent Python subprocess).

### Critical paths

1. **1-minute cron tick** (`scheduler.ts:runDueJobs`). Runs auto-sends, admin alerts, external-duty and patrol reminders, taskproof prune, stale-cancel, report and worker-health.
2. **Inbound Zalo webhook** (`POST /webhook/zalo`). Secret check, payload extraction, then taskproof commands, `doi`, `tuantra`, `/gui`.
3. **Proof ingestion and completion report.** `zca-js` message, then `ingestHybridProof` / `ingestProofImage`, then `kickReport`, then the bot's `sendPhoto` and `GET /internal/taskproof/file/:id`.
4. **Admin dashboard** (`public/index.html`) calling `/api/*`.

## 1. Executive summary

**Overall health: sound design, with real memory weight and several hang/crash hazards.** Process isolation between the bot and the `zca-js` worker is good. SSRF and path-traversal guards, SQLite WAL, the lazy SIFT lifecycle and `src/formatters/` are all in good shape. The weight and hazards come from rapid feature growth in `patrol`, `externalDuty` and taskproof v2.

All 401 tests pass (9.4 s). `tsc` is clean.

### Top 5 issues

1. **F-01 — `googleapis`.** It costs 213.7 MB on disk, +108.3 MB RSS and 844 ms of startup, and `tsc` parses 3.55M `.d.ts` lines using 1.55 GB. It is used for two REST calls (`src/sheets/sheetsClient.ts:9`).
2. **F-02 — Missing or prematurely cleared timeouts.** They can wedge the 2-slot worker queue and the global scheduler lock (`geminiVerifier.ts:240`, `imageFetch.ts:296`, `sheetsClient.ts`).
3. **F-03 — Redundant full-tab Google Sheets reads.** They happen before idempotency checks and once per line in multi-line `doi` commands.
4. **F-04 — Dashboard load and tab-switch cost.**
   - `tailwind.config` throws a `ReferenceError` on every load.
   - The render-blocking Tailwind Play CDN does runtime JIT over a 3,984-line page.
   - The Config tab fires 6 requests on open, 4 of which it does not use.
5. **F-05 / F-06 / F-07 — Worker stability under a 512 MB limit.**
   - An unhandled promise rejection in a timer callback can crash the worker (F-05).
   - Hybrid mode has check-then-act races (F-06).
   - Sync FS I/O and uncached `sharp` re-encoding sit inside Express handlers, and `computeDHash` decodes the image twice (F-07).

## 2. Baseline metrics

Node v22.21.0, npm 10.9.4. Linux sandbox with test data only. Nothing was built and no live service was called.

| Metric | Value | How measured |
|---|---|---|
| `src/` LOC | 21,390 (76 files). taskproof 12,086, patrol 3,082, externalDuty 1,651, channels 1,636, sheets 995, store 636, core 590, formatters 281 | `find … \| xargs wc -l` |
| `tests/` LOC | 11,672 (34 files, 401 tests) | same |
| `public/index.html` | 3,984 LOC, 172 KB | `wc -l`, `du` |
| `demo/match-pipeline/` | 2,120 LOC | `wc -l` |
| `scripts/` + `tools/` | 2,288 LOC | `wc -l` |
| Typecheck | 14.5 s cold wall, 9.7 s warm. 1,501 files, 3,556,094 `.d.ts` lines, 1.55 GB RAM | `npx tsc --noEmit [--extendedDiagnostics]` |
| Existing `dist/` | 964 KB (not rebuilt) | `du -sh` |
| Tests | 34 files, 401 passed. 9.44 s (10.4 s wall, 61 s CPU). import 69%, transform 19%, tests 11% | `npm test` |
| Lint | 6 s. 112 problems (76 errors, 36 warnings). All 76 errors are in `tools/proof-review/`. `src/` has 18 errors and 30 warnings | `npm run lint`, `npx eslint src/` |
| Dependencies | 9 prod + 11 dev direct. 350 locked packages (157 prod, 193 dev) | `package-lock.json` |
| `node_modules` | 450 MB. googleapis ~210 MB, `@img` 46 MB, better-sqlite3 27 MB, typescript 23 MB, zca-js 2.7 MB, axios 2.2 MB, js-yaml 1.6 MB, express 392 KB, node-cron 364 KB | `du -s` |
| Python venv | 257 MB (opencv-headless 153, numpy 70, pillow 22, pip 14) | `du` |
| SIFT pipeline import | 169 ms, 53.6 MB peak RSS | `python -c "import pipeline"` |

`require()` cost per dependency, measured with `node -e`:

| Package | Time | RSS |
|---|---|---|
| googleapis | 844.0 ms | +108.3 MB |
| zca-js | 133.4 ms | +7.8 MB |
| express | 69.3 ms | +6.5 MB |
| axios | 43.9 ms | +4.3 MB |
| sharp | 36.7 ms | +7.1 MB |
| js-yaml | 14.0 ms | +0.4 MB |
| better-sqlite3 | 4.9 ms | ~0 |
| node-cron | 3.2 ms | ~0 |
| dotenv | 0.9 ms | ~0 |
| **google-auth-library** (already installed, 832 KB) | 57.7 ms | +16.6 MB |

**Not measured:** live container RSS, Docker image size, browser FCP/LCP, and API latency (see section 6).

## 3. Findings

Sorted by priority. "Confirmed" means the cited code was read at the listed lines, or the number was measured. No runtime reproduction was done for race and crash findings.

| ID | Category | File:line | Problem | Evidence | Impact | Effort | Risk of fixing | Confidence |
|---|---|---|---|---|---|---|---|---|
| F-01 | Dependency / RAM | `src/sheets/sheetsClient.ts:9`, `package.json:30` | Full `googleapis` imported for two calls (`values.get`, `values.update`) | `node_modules/googleapis` is 213.7 MB. `require` takes 844 ms and +108.3 MB RSS (>21% of 512 MB). `tsc` parses 3.55M `.d.ts` lines. `google-auth-library` is 832 KB, 57.7 ms and +16.6 MB RSS | High | S | Low | Confirmed |
| F-02 | Network timeouts | `geminiVerifier.ts:240-250`; `imageFetch.ts:280-297,324`; `sheetsClient.ts:52`; `zcaAdapter.ts:217,517,660,688,702` | Missing or prematurely cleared timeouts can wedge worker slots or the scheduler lock | The Gemini `fetch` has no `AbortSignal`. `imageFetch.ts:296` clears its 20 s timer right after headers arrive, before `readLimitedBytes` (L324) streams up to 15 MB. The Google client has no timeout, and `runDueJobsInFlight` (`scheduler.ts:88`) is held while it waits. `zca-js` calls have no timeout. Ingest concurrency is 2 (`runtime.ts:626`) | High | S | Low | Confirmed |
| F-03 | Redundant API calls | `sendSchedule.ts:255-291`; `scheduler.ts:148-151`; `externalDuty/reminders.ts:57-79`; `externalDuty/service.ts:204-210,343-382` | Full-tab Sheets reads run before idempotency checks and once per line in `doi` | The cron tick calls `sendSchedule(isAutomated)` every minute during the 10-minute catch-up window. `buildScheduleMessage` (a Sheets read) runs at L255, before `hasSentToday` at L291. `buildPartnerNotice` (two sequential tab reads) runs at `reminders.ts:60`, before `getReminderMark` at L74, across the 5-minute grace window. `service.ts:210` calls `readSheetTab` inside the per-line loop, then writes one cell at a time | High | M | Low | Confirmed |
| F-04 | Frontend | `public/index.html:15-30, 2555-2617, 2869-2909, 3318-3320` | Broken Tailwind config, render-blocking runtime JIT, and tab-switch over-fetching | L16 assigns `tailwind.config` before the script at L30 loads, so it throws and the config is dropped. A 63-LOC `<style>` workaround at L2555-2617 duplicates earlier rules. The unpinned Play CDN compiles CSS at runtime. `selectTab('config')` (L2879-2881) fires 6 requests, 4 of them patrol endpoints the tab does not show. The dashboard tab re-hits Sheets previews on every switch. `saveConfig` awaits 3 fetches in sequence | High | M | Low–Med | Confirmed |
| F-05 | Crash risk | `hybridIngest.ts:575-578,583-618`; `runtime.ts:775-796` | Unhandled rejections in timer and background callbacks | `scheduleMissing` does `void notifyMissing(...)` with no catch around the DB read (L591) or `sendGroupMessage` (L617). The `.catch` in `enqueueScanHistory` can itself reject through `postScanResult`. Node 22 exits on unhandled rejections | High | S | Low | Confirmed |
| F-06 | Concurrency | `hybridIngest.ts:265-395`; `runtime.ts:626-630` | Check-then-act races at hybrid concurrency 2, and a slot blocked up to 180 s | Two ingests can both pass `existingHashes` (L265-292) and `usefulProofCount` / `readProgress` (L300, L341) during a 1–5 s Gemini call. That allows duplicate-image bypass and exceeding `GROUP_PROOF_CAP`. L384 awaits `kickReport` (180 s timeout, `callbacks.ts:61`) inside the 2-slot queue, while `proofIngest.ts:331` fires it without awaiting. L394 derives `closed` from a count, not from the atomic result | High | M | Medium | Confirmed |
| F-07 | Blocking I/O / memory | `http/internal.ts:93,97,108,112`; `records/reportJpeg.ts:12-24`; `worker/imageHash.ts:11-31`; `sampleCaption.ts:269-272,338-355` | Sync FS in handlers, uncached `sharp` re-encode, double decode, raw sample sent to Gemini, `sharp` cache untuned | Handlers call `existsSync` / `statSync` / `readFileSync` and re-encode with mozjpeg on every GET. `computeDHash` decodes and rotates the full image twice, before the duplicate check. `analyzeSamplePost` receives the raw buffer (up to 15 MB), labelled `image/jpeg`. No `sharp.cache()` or `concurrency()` anywhere | High | M | Low | Confirmed |
| F-08 | Container weight | `Dockerfile:22,32`; `.dockerignore:1-14` | Build tools stay in the runner image, and the Docker context includes the local venv | The runner installs `make g++ python3-pip` and never removes them. `.dockerignore` omits `demo/match-pipeline/.venv` (257 MB measured), `tools/`, `docs/`, `scripts/`, `.agents/`, `.grok/` | Med | S | Low | Confirmed |
| F-09 | Database indexes | `records/store.ts:63-65,163`; `records/report.ts:98-105`; `records/tasks.ts:216,231-246`; `externalDuty/repository.ts:42-54,298` | Missing indexes on per-minute and growing queries, plus one redundant index | `listUnreportedCompletedTasks` runs every minute and visits every `status='completed'` row. `listRecentTasks` sorts `created_at` with no index. `TASK_SELECT`'s correlated `COUNT(DISTINCT uid_from)` has no `(task_id, uid_from)` index. `external_duty_reports.message_id` is full-scanned. `idx_tasks_short_code` duplicates the UNIQUE autoindex | Med | S | Low | Confirmed |
| F-10 | Hot-path overhead | `externalDuty/service.ts:149-167`; `commands/payload.ts:137-140`; `worker/runtime.ts:552-607`; `channels/webhook.ts:31-50`; `store/index.ts:627` | Per-message DB work, eager JSON walk, sync log I/O | Every non-taskproof webhook text runs 2 SQLite queries and parses ~26 patrol members' alias JSON before the `doi` check. Non-editors typing "không" or "đúng" get swallowed (`handled: true`). `findCommandString` recurses over the whole payload even when `text` is set. The worker does 3 settings SELECTs plus an unconditional `observeMember` write on every mapped-group message. `appendWebhookLog` does `existsSync` + `statSync` + `appendFileSync` per request to `cwd/data/webhook.log`, which is not the `/data` volume on Railway | Med | S–M | Low | Confirmed |
| F-11 | Races / alert spam | `sampleCaption.ts:334-375`; `taskEditor.ts:96-106` vs `report.ts:271-279`; `externalDuty/repository.ts:385-395`; `supervisorPolicy.ts:53,118-139` | Cross-async clobbering, no TTL on pending confirmations, unthrottled alerts | L375 clears the pending row after an awaited Gemini call, so a newer `/task` can be wiped. `markReported` has no `AND status='completed'`, so a concurrent `/suatask` reopen loses its proof dir. `external_duty_pending.created_at` is never checked. The supervisor sends a worker-down alert on every crash-loop exit. `waitForHttpOk` has no per-request timeout | Med | S–M | Low | Confirmed |
| F-12 | DB transactions / N+1 | `channels/web.ts:87-105,288-303`; `patrol/service.ts:862-931`; `patrol/repository.ts:367-1064`; `http/webApi.ts:94-98`; `records/maps.ts:54-102`; `records/lifecycle.ts:194-209`; `records/settings.ts:204-243` | Multi-statement writes without transactions, and N+1 loops | `GET /api/recipients` runs a `getEffectiveScheduleConfig` (2 queries) for every recipient × schedule. `patrol/service.ts` queries each reporter twice (L862, L928). `patrol/repository.ts` has 6 non-transactional SELECT → INSERT/UPDATE → SELECT blocks. `PUT /api/taskproof/settings` commits up to 15 times. `saveGroupMap`, `deleteGroupMap`, `cancelTask` and `seedTaskproofSettings` have no `db.transaction()` | Med | M | Low | Confirmed |
| F-13 | Scheduler starvation / client churn | `records/report.ts:73-79,221-237,385`; `scheduler.ts:88,299`; `patrol/scheduler.ts:105`; `commands/handler.ts:114`; `http/internal.ts:46` | Serial photo uploads hold the global tick lock, and `ZaloClient` is created per call | Photos send sequentially at up to 2 × 15 s each with no total budget, inside `runDueJobsInFlight`. `new ZaloClient()` (an `axios.create`) is created per photo, per message, and per minute in the patrol tick | Med | S | Low | Confirmed |
| F-14 | SIFT-mode waste | `worker/session.ts:25-34`; `proofIngest.ts:137-148`; `imageMatch.ts:84-112,244-261`; `score_cli.py:99-117`; `pipeline.py:363,374` | Per-image sync session read, `PRAGMA` per submission, N× query SIFT | `loadSession` does `readFileSync` + `JSON.parse` per image. `submissionsHaveOrigin` runs `PRAGMA table_info`. With N open tasks the same query photo is written to a temp file, decoded, cropped and SIFT'd N times. `grid_check` computes an unused colour `warpAffine` and re-blurs the cached reference each call | Med | M | Low | Confirmed |
| F-15 | Frontend rendering | `public/index.html:1055-1152, 1524-1623, 2079-2144, 3682-3758` | Un-debounced roster filter, repeated `.find()`, duplicated DOM | `taskproofMemberQuery` has no debounce. Each tick calls the roster helpers twice each, and `isTaskproofExcluded` re-parses the exclude text per member. The Patrol template calls `patrolDailyStatuses.find` about 20 times. Leave-stats renders both a desktop table and mobile cards | Med | S | Low | Confirmed |
| F-16 | Leanness: duplication | `patrol/repository.ts` (1,100 LOC); `patrol/scheduler.ts:129-330`; `worker/proofIngest.ts` vs `hybridIngest.ts`; `worker/groupMap.ts` vs `records/maps.ts`; `env.ts:63` vs `internalAuth.ts:45` | About 900–1,100 LOC of structural duplication | `patrol/repository.ts` repeats the same upsert block 6 times and mirrors the daily and reporter tables. `patrol/scheduler.ts` has a ~100-line reminder loop pasted twice. `reminderSlotForNow` and `minutesOfDay` are identical in `patrol/scheduler.ts` and `externalDuty/reminders.ts`. The two ingest files share types, preamble, `writeProof` and `claim`. `groupMap.ts` re-implements `maps.ts`. Two HMAC signers. `dbOf` is copied 8 times | Med | M–L | Medium | Confirmed |
| F-17 | Leanness: dead prototypes / stale docs | `docs/demo_pipeline.py`; `demo/match-pipeline/{server.py,benchmark.py,static/}`; `scripts/eval_prompt.ts` vs `tools/proof-review/`; `eslint.config.mjs:8-16`; `README.md` | About 2,600 LOC of broken or duplicate prototypes, lint failing on `tools/`, stale docs | `server.py` uses `import cgi` (removed in Python 3.13) and a `/workspaces/...` path. `benchmark.py` (1,049 LOC) and `docs/demo_pipeline.py` have hardcoded sandbox paths. `tools/proof-review/eval-prompts.mjs` duplicates `scripts/eval_prompt.ts` with `/home/…` and `/tmp/…` paths. `npm run lint` fails with 76 errors in `tools/`. The README tells users to run `node getChatID.js` (the file is gone) and omits patrol, externalDuty, taskproof and the supervisor | Med | S | Low | Confirmed |
| F-18 | Leanness: deps / dead code | `package.json:26,32`; `core/zaloClient.ts:9`; `channels/scheduler.ts:12`; `worker/index.ts:52-66`; `worker/scanHistory.ts:102-143`; `commands/payload.ts:75` | Replaceable deps, dead exports, drifted regex, partial shutdown | `axios` (one `src/` file) can be replaced by native `fetch`. `node-cron` is used for one `* * * * *` ticker. Zero-caller symbols (repo-wide grep, including tests): `deleteSession`, `shouldScoreGroup`, `setWorkerRuntimeForTests`, `parseEngineMode`, `listTasksForOfficialChat`, `getTaskListRowById`, `taskproofTablesReady`, `previousAssignee`, setting `report_poll_interval_ms`, the unreachable branch at `pipeline.py:429-434`, and UI state `mobileMenuOpen`, `patrolStatus` and helper `readApiJson`. `COMMAND_IN_TEXT` omits `quet`, `suatask` and `engine`. SIGTERM does not stop the zca listener or timers. `/quet` does not stop after the task closes | Low | S–M | Low | Confirmed |

### Already in good shape

- `src/formatters/*`: 281 LOC, pure, shared helpers, tested.
- SSRF protection (`blockedIp.ts`, DNS-pinned sockets, host-scoped cookies, redirect cap, 15 MB streaming cap) in `imageFetch.ts`.
- `geminiKeyPool.ts` and the bounded `sampleJpegCache` (`SAMPLE_CACHE_MAX = 32`) with idle sweep.
- SQLite WAL, `busy_timeout = 5000` and `foreign_keys = ON` (`store/index.ts:124-128`).
- The `inFlightReports` de-duplication in `report.ts` and the `runDueJobsInFlight` guard. Overlapping cron ticks are not a bug.
- Lazy SIFT lifecycle: the Python process is never spawned in hybrid mode. `ReferenceCache` and `malloc_trim` are in place.
- `workerClient.ts` and `health.ts` already use `AbortSignal.timeout`.
- Frontend: no `setInterval`, no `console.log`, no secrets in storage. The `x-html` preview is escaped (`externalDuty/service.ts:474-490`).
- Memory hygiene is good. Every `Map` and `Set` is bounded or cleaned, and no timer leaks were found.

## 4. Suggested fixes (High and Medium)

**F-01.** Replace `googleapis` with `google-auth-library`, which is already installed as a dependency of googleapis. Call `https://sheets.googleapis.com/v4/spreadsheets/{id}/values/{range}` with native `fetch`. Use `GoogleAuth.getClient().getAccessToken()` for the bearer token, and pass `AbortSignal.timeout(15_000)`. Only `values.get` and `values.update` are needed, and `batchUpdate` can be added for F-03. Replace `googleapis` in `package.json` with `google-auth-library` as a direct dependency. Keep `readSheetTab` / `updateSheetCell` signatures unchanged so callers and tests are untouched.

**F-02.**
- Gemini: add `signal: AbortSignal.timeout(30_000)` to the `fetch` at `geminiVerifier.ts:240`. Call `response.body?.cancel()` on the 401/403/non-ok branches.
- imageFetch: move `clearTimeout(timer)` to after `readLimitedBytes(res)`, or keep the signal alive until the body is consumed.
- Sheets: covered by F-01's `fetch` timeout.
- zca-js: wrap `login`, `getGroupInfo`, `getGroupMembersInfo`, `sendGroupMessage` and `requestRecentGroup` in a small `withTimeout` helper (the one in `report.ts:167` can be shared).

**F-03.**
- `sendSchedule`: when `options.isAutomated`, check `hasSentToday(scheduleKey, chatId, lookupDate)` for all recipients before calling `buildScheduleMessage`. The lookup date can be computed without the sheet.
- `runExternalDutyReminders`: check `getReminderMark` for both slots first. Only call `buildPartnerNotice` if at least one slot is still pending. Read the two tabs with `Promise.all`.
- `handleDoiCommand` / `answerPendingChange`: read each squad's tab once and reuse the rows for every line. Write all cells with one `values.batchUpdate`.

**F-04.**
- Put the `tailwind.config` script after the CDN script, or delete it and the L2555-2617 workaround.
- For a real fix, build the CSS once with the Tailwind CLI and serve a static file. That removes the runtime JIT and the CDN dependency.
- `selectTab('config')` should only call `fetchConfig()` and `fetchExternalDuty()`.
- Skip a refetch when the tab was loaded in the last few seconds.
- Use `Promise.all` in `saveConfig`, `saveRecipientForm` and `executeDeleteRecipient`.
- Self-host or pin the fonts and Alpine.js, or add SRI hashes.

**F-05.**
- Wrap the body of `notifyMissing` in `try/catch` and log the error.
- Add `.catch` to the `void notifyMissing(...)` call.
- Wrap `postScanResult` inside the `enqueueScanHistory` `.catch` handler in its own `.catch`.
- As a safety net, register a `process.on('unhandledRejection')` logger in `worker/index.ts`.

**F-06.**
- Replace `await deps.kickReport(...)` at `hybridIngest.ts:384` with `void Promise.resolve(kick(...)).catch(...)`, as `proofIngest.ts:331` does.
- Serialize the duplicate-hash check, cap check and `recordPass` per task. A per-`taskId` promise chain does this, or re-run the checks inside the `db.transaction()` that inserts.
- Return `closed` from `closeTaskIfQuotaReached`.

**F-07.**
- `internal.ts`: switch to `fs/promises` and stream the file with `Content-Length` from `stat`. Skip `toReportJpeg` when the stored file is already a baseline JPEG ≤1280 px. All hybrid proofs are 768 px JPEGs.
- At startup set `sharp.cache({ memory: 20, files: 0 })` and `sharp.concurrency(1)`.
- `computeDHash`: decode once with a single `sharp(...).rotate()` pipeline and `.clone()` for the 9×8 hash. Compute the hash first, and only build the 768 px JPEG after the duplicate check.
- `analyzeSamplePost`: downscale the sample to 768 px JPEG (reuse `getCompressedSample`) before sending it to Gemini.

**F-08.** Remove `make g++ python3-pip` from the runner stage. Install only `python3`, `python3-venv`, `libglib2.0-0`, `libgomp1` and `tzdata`. Add these to `.dockerignore`: `demo/match-pipeline/.venv`, `tools`, `docs`, `scripts`, `.agents`, `.grok`, `*.md`.

**F-09.** Add these indexes and drop the duplicate.
- `CREATE INDEX idx_tasks_unreported ON tasks(created_at) WHERE status='completed' AND reported_at IS NULL`
- `CREATE INDEX idx_tasks_created ON tasks(created_at)`
- `CREATE INDEX idx_submissions_task_uid ON submissions(task_id, uid_from)`
- `CREATE INDEX idx_ext_reports_msg ON external_duty_reports(message_id)`
- Drop `idx_tasks_short_code`.

**F-10.**
- `handleDoiCommand`: test `parseConfirmWord` and the alias prefix cheaply first. Load patrol members only when the text looks like a `doi` command. Check `canEdit` before treating a confirm word as handled.
- `extractWebhookInbound`: use `text || caption || findCommandString(...)` so the recursion only runs when needed.
- Worker `handleZcaMessage`: cache the exclude-UID set per tick. Skip `observeMember` when the display name is unchanged.
- `webhook.log`: write to the `/data` volume, and use an async append stream or drop the per-request `existsSync` / `statSync`.

**F-11.**
- Re-read or check `pending` identity (`created_at`) before `clearSamplePending` at `sampleCaption.ts:375`.
- Add `AND status = 'completed'` to the `UPDATE` in `markReported`, and only delete the proof directory when it changes a row.
- Ignore pending `doi` rows older than e.g. 30 minutes in `getPendingChanges`, and delete them.
- Throttle `notifyWorkerDown` (for example once per 10 minutes). Add `AbortSignal.timeout` to the `fetch` in `waitForHttpOk`.

**F-12.**
- `GET /api/recipients`: compute effective recipients once per schedule and invert the map.
- `patrol/service.ts`: use the single `listPatrolReporterStatuses` call and reuse `reporterRows`.
- Rewrite the 6 SELECT-then-write blocks in `patrol/repository.ts` as `INSERT … ON CONFLICT DO UPDATE`, as `externalDuty/repository.ts` already does.
- Wrap `PUT /api/taskproof/settings`, `saveGroupMap`, `deleteGroupMap`, `cancelTask` and `seedTaskproofSettings` in `db.transaction()`.

**F-13.**
- Create one shared `ZaloClient` (or a lazy singleton) and reuse it in `report.ts`, `handler.ts`, `internal.ts`, `health.ts`, `notifyAdmin.ts` and `patrol/scheduler.ts`.
- Give `reportUnreportedCompletedTasks` an overall time budget. Alternatively, run the reports outside the `runDueJobsInFlight` section. The `report-now` kick already covers the fast path.

**F-14.**
- Cache the parsed session in memory, keyed by file mtime.
- Compute `submissionsHaveOrigin` once per DB handle.
- Send one request per query image with all candidate references. The Python process then extracts SIFT for the query once.
- Skip `warped_c` and the reference re-blur unless the demo overlay is requested. Cache the blurred reference in `ref`.
- Load `libc` once at module level.

**F-15.**
- Add `.debounce.200ms` to the roster search input.
- Precompute the exclude `Set` once per change, as a getter or a cached value.
- Look up each patrol site's daily status once and bind it to a local variable.
- Render only one of the desktop table or the mobile cards, selected by CSS or a `matchMedia` flag.

**F-16.**
- Do this incrementally and behind the existing tests.
- Move the shared reminder-slot helpers to one module.
- Extract a shared `writeProof` / `claim` / preamble used by both ingest paths.
- Make the worker use `records/maps.ts` (neither file imports `zca-js`).
- Have one HMAC signer, one `dbOf`, and one `new ZaloClient()` factory.
- Collapse `patrol/scheduler.ts`'s two reminder loops into one parameterised function.

**F-17.**
- Delete `docs/demo_pipeline.py`, `demo/match-pipeline/server.py`, `demo/match-pipeline/static/` and `benchmark.py`. Alternatively, move them to a clearly named `experiments/` folder.
- Do not touch `pipeline.py`, `score_cli.py` or `requirements.txt` without moving them, because the Dockerfile copies them.
- Keep one of `scripts/eval_prompt.ts` and `tools/proof-review/eval-prompts.mjs`.
- Add `tools/**` to the ESLint ignores or give it Node/browser globals.
- Rewrite the README architecture and `getChatID.js` sections. Archive `docs/incoming_feature_doc_en.md` (it describes the abandoned Tesseract design).

## 5. Phased action plan

**Phase 1 — quick wins (low risk, under a day)**
- F-01: swap `googleapis` for `google-auth-library` plus `fetch`.
- F-02: add timeouts.
- F-05: guard the unhandled rejections.
- F-04 part 1: fix the `tailwind.config` order and drop the extra patrol fetches on the Config tab.
- F-08: `.dockerignore` and runner-stage packages.
- F-09: add the four indexes and drop the duplicate.

**Phase 2 — hot-path and concurrency hardening (1–2 days)**
- F-03: reorder the idempotency checks before Sheets reads, read each tab once, and use `batchUpdate`.
- F-06: non-blocking `kickReport` and the per-task serialisation.
- F-07: `fs/promises`, `sharp` tuning, single decode, smaller Gemini sample.
- F-10: short-circuit `doi` and payload parsing, skip no-op writes, move `webhook.log`.
- F-11: sample and reopen races, `doi` pending TTL, alert throttle.
- F-13: shared `ZaloClient` and a time budget for photo reports.

**Phase 3 — structure, frontend polish, cleanup (2–3 days)**
- F-12: transactions and N+1 fixes.
- F-14: SIFT-mode hot-path fixes.
- F-15 and F-04 part 2: pre-built Tailwind CSS, debounced roster filter, de-duplicated Patrol lookups.
- F-16: consolidate duplicated modules.
- F-17 and F-18: remove or archive dead prototypes, fix the lint config, update the README. Optionally replace `axios` and `node-cron`, and prune the dead exports listed in F-18.

## 6. What was not checked, and why

1. **Production data (`data/`).** Not opened, per the rule against production data. Row counts, SQLite file size and fragmentation, WAL behaviour and proof-folder growth are unknown.
2. **Live services** (Google Sheets, Zalo, `zca-js` WebSocket, Gemini). Not called. Latency, rate-limit frequency and Zalo CDN behaviour are inferred from code.
3. **Docker build and runtime memory.** No container was built or run. The 512 MB budget analysis uses per-module `require()` RSS and code reading, not a live profile of supervisor + bot + worker + SIFT + libvips.
4. **Browser performance.** `public/index.html` was read statically. FCP/LCP, Tailwind JIT time and Alpine memory on a low-end phone were not measured.
5. **`npm run build`.** Not run, so the existing `dist/` stays unmodified. Only `tsc --noEmit` was used.
6. **Race and crash findings** (F-05, F-06, F-11) come from reading the code. They were not reproduced at runtime.
7. **Test coverage.** Not measured. Removing any "dead" export listed in F-18 needs a fresh check for dynamic references.
