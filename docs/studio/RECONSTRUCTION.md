# Studio reconstruction — manifest

Branch `ui/studio-reconstruction`, cut from `origin/main` @ `fd6b2c4`.
This file is the durable record: what was wrong, what the new structure is,
what has been built, what has **not**, and how to continue. Update it with
every milestone. Continue from here; do not restart the design.

---

## 00. Production verification and closeout (2026-11-29) — read this first

Branch `closeout/production-verification`, rebased on `main` @ `799e355` (#183). Production was verified on `6454478` (#182); #183 merged afterwards and deploys with or before this branch.
Supersedes the "Production verification", "Known limits", cost and "Owner
actions" parts of section 0 below. Everything here was checked read-only.

### Production (verified 2026-11-29 01:30 UTC)

| Check | Result | How |
| --- | --- | --- |
| Web commit | `6454478` (= `main`, #182) | `/api/readiness` `commit`; container image tag |
| Worker commit | `6454478` | worker container image tag + its boot log `BUILD COMMIT` |
| Deploy rows | web + worker `finished` 01:21:57 for `6454478`; both containers up | coolify-db queue + `docker ps` (SSH, read-only) |
| Database / Redis | pass / pass (worker log: Redis configured, schedulers registered, no orphaned jobs) | readiness, worker log |
| Migrations | **47 found, "Database schema is up to date!"** | `npx prisma migrate status` inside the web container |
| ffmpeg / ffprobe | pass | readiness |
| Test seams (`E2E_TEST_MODE`) | disabled | readiness `test_seams` |
| Storage | S3 config present; bucket CORS correct (below) | readiness, S3 API |
| Model routing | `legacy`, 18 roles ready: Sonnet 5 for writing roles, **Opus 5** for verification, rewrite, fact-check, judges | readiness `llm_role_routing` |
| Warnings | optional `LLM_MODEL_VERIFICATION` unset; `FISH_MODEL` unset on **web** only (worker `s2.1-pro-free`; web code defaults to the same model) | readiness, container env names |

Migration check fixed on this branch: readiness used to report only the newest
applied row. It now **fails** naming any required migration
(`MIGRATION_CHECKPOINTS`, which CI keeps equal to `prisma/migrations`) that is
not applied, even if a later one is. Test: `testDeploymentContract` 25/25.

### Waveform storage

- Bucket `take-machine-media` **now has a CORS rule**, applied outside this
  repo since the last check: origin `https://podcast.hopwhistle.com` only,
  GET/HEAD, header `Range`, max age 3600. That is the narrowest rule that
  works. Nothing was changed by this session.
- Checked: the app origin gets `Access-Control-Allow-Origin`; a foreign
  origin (`evil.example.com`) gets none; preflight with `Range` passes. In a
  real browser on `https://podcast.hopwhistle.com`, a CORS `fetch` of a bucket
  MP3 returned `type: cors`, status 200, and `decodeAudioData` decoded it. This is the
  waveform's exact read path.
- #183 (merged meanwhile) lets both the episode player and the Mix view
  decode audio from the trusted storage origin (`src/lib/audioOrigin.ts`).
- Fixed on this branch: the bucket sends no `Vary: Origin`, so the copy the
  `<audio>` element caches (fetched without Origin) carries no CORS header and
  could fail the waveform's read. The shared `readAudioForWaveform` now fetches
  with `cache: "no-store"` (`testWaveformOrigin` 9/9 asserts it).
- **Not verified:** clicking through seek and render switching in the logged-in
  Studio (needs the owner's sign-in; Playwright covered these with fixtures).
- Noticed: the production bucket holds `audio-assets/owners/e2e-user-a/...`
  objects, i.e. test-harness uploads (tiny, private paths). The local `.env`
  points at the production bucket.

### Resource protection: closed

`withInFlightLock` now carries its lock-loss signal in AsyncLocalStorage
(`providers/llm/paidCallSignal.ts`). Before **every** model HTTP request
(first try, network/429 retries, the structured-output repair) the Anthropic
and OpenAI-compatible providers check it. The role router checks it before each
fallback model and never treats it as a fallback failure. Retry back-off ends
the moment the lock is lost. A request already in flight finishes (it is paid
for either way). If any request was refused, the lock returns a new `lost`
outcome with its own message ("…no further AI calls were made and nothing was
saved. Try again in a minute."), even when the caller had turned the error into
its own text. No extra model requests; the bounded repair is unchanged when the
lock is held.

Tests (`testResourceProtection`, 38/38, fake fetch): lost during the first request → 1
request, not 2, outcome `lost`; lost before the call → 0 requests; lock held →
first try + repair = 2 requests, same error; no lock → unchanged; a 429 with
`retry-after: 30` ends in < 5 s with 1 request; router guard present. With the
guard disabled, the first two fail ("got 2"). Also ran:
`testAnthropicStructuredSchema` ok, `testAnthropicRequestTimeout` ok,
`tsc --noEmit` exit 0. CI: pending, to be run on the server.

### Live-provider acceptance run: prepared, **not authorised, not run**

Configured prices (prod env `LLM_PRICE_*`) match Anthropic's published rates:
Opus 5 $5 in / $25 out, Sonnet 5 $2 / $10 per million tokens.

| Stage | Provider | Conservative max |
| --- | --- | --- |
| Sports 5-min episode: brief, seven-role script (Sonnet), verification + fact-check + judges (Opus), possible rewrite | Anthropic | $2.00 |
| Business: discovery + research at QUICK depth (code estimate $0.75 incl. ≤3 Exa searches at ~$0.008), dossier, brief, script, independent fact-check | Anthropic + Exa | $2.90 |
| Second brief (regenerate one section) | Anthropic | $0.10 |
| Chemistry audition write | Anthropic | $0.10 |
| One affected-line regeneration | Fish only | — |
| Retry headroom | | $0.90 |
| **Model total** | | **≤ $6.00** (expected $3–5) |
| Fish scenes: 2 × ~4,500 chars × up to 2 takes + ~2,000 audition + 1 line | Fish `s2.1-pro-free` | ≈ 20,000 chars |

Credits checked read-only (balances only; no secret was printed):
- **Fish (prod key): $3.19 API credit, `has_credit: true`.** A 250,000-unit
  package (249,370 left) shows `finished_at` 2026-11-23, so treat it as
  ended. The app has no Fish price set; check Fish's per-character rate for
  `s2.1-pro-free` on the Fish dashboard. At ≤ $150 per million characters,
  20,000 characters fit in $3.19.
- **Anthropic: the prod key is valid** (`GET /v1/models` 200). The balance
  can't be read with an API key. Check it in the Anthropic Console.

How spend is tracked and limited:
- Tracked: every model call writes an `[LLMCost]` line and the job's
  `llmCost` ledger (per stage, priced with the rates above). Business research
  records `estProviderCostUsd` for Exa. Fish characters are the scene text
  lengths.
- Limited: the app has **no dollar cap**, only per-user rate limits, one
  in-flight call per action, and per-call request budgets. The run would go
  one step at a time, adding up the ledger after each step and stopping before
  any step that could cross $6. The only hard cap is a spend limit in the
  Anthropic Console (owner sets it; recommended $10 for the day).
- Expensive stages: script generation (seven roles), Opus verification /
  fact-check / judges, a rewrite pass if a judge rejects, business research,
  Fish multi-take scenes.
- Running it means writing to production (a private test show, episodes, audio)
  and signing in to Studio. Both need the owner. Nothing is published:
  test episodes stay unpublished and out of RSS.

### Remaining limitations

- Live provider run, its costs, recordings and the audio quality review: not done (needs authorisation).
- Seek/render switching in the logged-in Studio against production storage: not clicked through.
- The app has no dollar spend cap of its own.
- Fish voice calls (auditions) stop on lock loss through their own signal checks; a TTS request already in flight finishes.

### Owner actions

1. Merge this PR. If it is a draft, click **Ready for review**, then
   **Merge**. Web and worker redeploy by themselves. No migration, no new
   variable.
2. After about 5 minutes, open https://podcast.hopwhistle.com/api/readiness:
   `commit` = the merge commit, and `migrations` says
   `All 47 required migrations applied`.
3. Optional: in Coolify → **take-machine-web** → Environment Variables, add
   `FISH_MODEL` = `s2.1-pro-free` (same as the worker), then **Redeploy**
   web. This only clears a readiness warning.
4. To authorise the live run, reply with a model budget (suggested **$6**)
   and confirm Fish usage up to ~20,000 characters. Before that, set an
   Anthropic Console spend limit and check the balance there.
5. Optional cleanup: the `audio-assets/owners/e2e-user-a/` test files in the
   production bucket can be deleted from the Hetzner console.

### Rollback

Revert the merge commit on `main` (GitHub → the merged PR → **Revert** →
merge the revert PR). Both services redeploy the previous code. No migration,
data or storage change is involved, so nothing else needs undoing.

---

## 0. Closeout status (2026-11-28) — superseded in part by section 00

Branch `feat/final-closeout` from `main` @ `33ac863` (#180). This section
supersedes "Part 6 acceptance record" below. **Final tested commit: `0dcb4e7`**
(CI full and Playwright both ran on it; later commits change only this
document). The integrated run happened in a cloud session on 2026-11-28/29:
see "Integrated results" for every result line, and "Defects found by the
integrated run" for what it caught.

Legend as before. **Unit** = tsx ran (owner's machine, no services). **DB /
Redis** = ran against real PostgreSQL 16 / Redis 7 in CI. **Browser** =
Playwright ran. Fixture = deterministic stand-ins at the provider boundary
only; **no live model, Fish or research provider was called anywhere in this
section.**

### Capability matrix

| Capability | Impl | Unit (ran) | DB / Redis suite | Browser | Live |
| --- | --- | --- | --- | --- | --- |
| Audio library: server-side filter/sort/page, URL state, show filter | yes | `testAudioLibraryQuery` 15/15 | `integration-audio-library` **9 passed, 0 failed** (5,050 assets, every page walked) | Playwright suites pass (see results); screenshots at 1440/768/390 | n/a |
| Quick Start sound-style + team recommendations, persisted and inherited | yes | `testShowQuickStart` 10/10 | — | `studio-closeout.spec` **pass** (it used to skip itself every run: the harness had no migration-seeded team; fixed) | — |
| Show sound style inherited by every episode route (**bug fixed**: shows' style was never read; Create always forced "light") | yes | `testEpisodeCreation` 24/24 | via pipeline suite | — | — |
| Approved brief in Research + Rundown (banner, per-story notes, segment objectives, order check) | yes | `testStudioRundown` 41/41, `testExecutiveBrief` pass | via pipeline suite | `studio-closeout.spec` **pass**; 390px tray layout fixed (see defects) | — |
| **Brief reaches the seven-role writers (bug fixed)**: `compactCreativeSystemPrompt` cut the brief from all 12 script-stage prompts, sports and business | yes | `testSevenRolePipeline` 18/18; fixture run showed 12/12 prompts missing → 0 | pipeline suite step 7a **pass**, sports and business | — | — |
| AI Producer / Guided / Manual: open workspace survives reload | yes | `testStudioRundown` | — | `studio-closeout.spec` **pass** | — |
| Mobile: sticky primary action < 860px, 44px tap targets (create, quick start) | yes (CSS) | — | — | screenshots at 390/768 of create, quick start, rundown: sticky action shown, no horizontal overflow; tray controls wrap under 560px (fixed) | — |
| Full Sports pipeline, 16 steps (show → topics → brief → script → fact-check → TTS w/ injected failure → stitch → orphan recovery → edit → stale → re-verify → 1-line regen → new master → release gate → publish) | n/a | fixture model tuned against real `runSevenRolePipeline` | `integration-production-pipeline` **pass** (Sports 16/16 + 10a, on the production scene path; see defects) | — | — |
| Full Business pipeline (discovery → research → dossier → brief → script → independent fact-check → scene audio → stale scene → regen → publish) | n/a | as above | same suite **pass** (Business 16/16) — whole suite **39 passed, 0 failed** | — | — |
| Paid-call protection: lock-loss now **aborts** the callback (**gap fixed**: audition voicing kept calling Fish after losing its lock) | yes | `testResourceProtection` 32/32 | `integration-redis-protection` **9 passed, 0 failed** (child processes, CLIENT PAUSE/KILL, SIGKILL); found the late-lock defect | — | — |
| Analytics accuracy (**bug fixed**: totals counted part of an extra day the daily chart omitted) | yes | — | `integration-analytics` **32/32 checks passed** (incl. 20k-event scale, ~25 ms) | — | — |
| Final-master navigation uses real clip offsets (intro, break room, inserts) recorded by the stitcher; older renders stay marked approximate | yes | `testAudioWorkspace` 15/15 | — | — | — |
| Readiness: `test_seams` (fails if `E2E_TEST_MODE` in production) and `migrations` (latest applied name) | yes | tsc | CI `image` step **PASS** (built and booted, `/api/readiness` database pass) | — | — |

Known limits kept honest: LLM providers' internal structured-output repair
retry takes no abort signal (one locked call can still make its own second
request). Analytics has no show filter in the product; per-show sums are
asserted. Audio-library derived fields are computed per query (fine to tens of
thousands of assets; `ponytail:` note names the upgrade).

### Integrated results

Cloud session, Linux, Node 20.20.2, Docker 29 (PostgreSQL 16 / Redis 7),
image built with `CI_BUILD_CA_BUNDLE` for the session's proxy, Playwright
1.61.1 against the container's Chromium (build 1243 linked as 1228 outside the
repository, as in Part 6). Redis 7 on `localhost:6379` for the Playwright dev
server.

| What | Commit | Result line |
| --- | --- | --- |
| `bash scripts/ci/run.sh full`, first run (the new suites had never executed) | `5c7f260` | `full: FAIL  52 passed, 3 failed, 0 blocked` — `integration-analytics` 29/32, `integration-redis-protection` 8 passed 1 failed, `integration-production-pipeline` 24 passed 15 failed |
| `bash scripts/ci/run.sh full`, after the fixes | `871b28a` | `full: PASS  55 passed, 0 failed, 0 blocked in 13m19s` (exit 0) |
| `bash scripts/ci/run.sh full`, final | `0dcb4e7` | `full: PASS  55 passed, 0 failed, 0 blocked in 10m42s` (exit 0; image built and booted) |
| — per suite, final: `audio-library-query` · `integration-analytics` · `integration-audio-library` · `integration-redis-protection` · `integration-production-pipeline` | `0dcb4e7` | `15 passed, 0 failed` · `analytics: 32/32 checks passed` · `9 passed, 0 failed` · `9 passed, 0 failed` · `39 passed, 0 failed` |
| Playwright, assertion suites (everything except `studio-screenshots`), 3 widths — first pass | `871b28a` (fixes hot-reloaded mid-run) | `375 passed, 3 failed, 237 skipped` (2× brief drafting crash, 1× rundown overrides assertion; both fixed) |
| Playwright, same, clean | `85e0d86` | `379 passed, 0 failed, 236 skipped` |
| Playwright, same, final | `0dcb4e7` | `379 passed, 0 failed, 236 skipped` (10.3m, exit 0) |
| Screenshots of changed screens only: create, shows-new, shows-detail, episode-detail, audio (charcoal + light) and two states (Quick Start proposal, rundown with brief), 1440/768/390 → `docs/ux-audit/final-acceptance/` | `9cb4087` | `36 passed`; no capture wider than its viewport. `docs/screenshots/studio-rundown/*` are re-written by `studio-rundown.spec` itself; committed from the final run |

Skips are the suites' own desktop-only guards on tablet/mobile. No test was
skipped, weakened or deleted; one assertion was extended (`studio-rundown`
now also expects `sound: false` in the draft's overrides record).

### Defects found by the integrated run (all fixed on this branch)

| # | Defect | Effect in production | Found by | Fix |
| --- | --- | --- | --- | --- |
| 1 | `withInFlightLock`: a `SET NX` that timed out during a Redis stall still landed afterwards, holding the lock with a token nobody owned | the action (brief, audition, regen…) stays locked for the full ttl after any Redis blip | `integration-redis-protection` (reproduced without the fix) | release that token when the late SET lands (`8035381`) |
| 2 | Scene audio: a normal re-voice after an edit selected the new take without unselecting the old one | two takes for one scene; the stitcher refuses the master ("30/26 lines, duplicates") on every retry, episode stuck | pipeline, business step 14 | unselect other takes in the same transaction (`8035381`) |
| 3 | Scene audio: the dispatcher's in-stage retry of failed scenes never ran (`generateDialogueScenes` threw first) | stage logged failed, BullMQ re-ran the whole job | pipeline, sports step 9 | dispatcher gets the partial summary (`8035381`) |
| 4 | Business fact-check never stored per-line hashes (`checkedLines`) | once any line was edited, a business episode could never publish, even after a passing re-check | pipeline, business step 16 | record them on both business fact-check results (`871b28a`) |
| 5 | `producerActions.ts` (`"use server"`) re-exported types, which Next compiles as runtime references | every "Draft the production brief" click failed ("ProposeBriefInput is not defined") — introduced by this PR's `5c7f260` | Playwright `executive-producer.spec` | import types from `executiveProducer` (`7de4311`) |
| 6 | Rundown tray at 390px: four 44px controls left the title ~50px wide | one word per line on phones — introduced by this PR's tap targets | 390px screenshot | controls wrap under the story below 560px (`9cb4087`) |

Test-side corrections (not product): analytics asserted single events through
the top-12-capped country list; the pipeline suite's step dependencies were
keyed by bare name (a Sports failure blocked the same-named Business step);
its Sports fixture script was 29 lines, under the fact-check's 40-line floor;
its Sports voicing used the dev-only per-line mode (scene rendering is the only
production mode, `renderModePolicy.ts`), so it now runs the scene path with a
whole-scene failure that must be retried in-stage; `settle()` waited on
`submitted` enqueue rows that are immutable by design; `studio-closeout`'s
Quick Start test skipped itself because `prisma db push` seeds no league teams.

### Test-count reconciliation (454 → 376)

`npx playwright test --list` today: **735 tests in 23 files** (245 × 3
projects). `studio-screenshots.spec` is 129 of them. The 454-pass run
(`3b217b4`) was the **whole** suite including screenshot captures
(705 = 735 − the 30 tests of the three specs added later). The 376-pass runs
were "every suite **except** screenshots": 735 − 129 = **606 = 376 + 230
skipped**, and screenshots ran separately with `SHOT_PHASE` (202 passed). The
skips are desktop-only `test.skip` on tablet/mobile. No assertion suite is
excluded. `studio-closeout.spec` adds 3 desktop tests (9 listed): 615 = 606 + 9, and the clean run's `379 passed, 236 skipped` = 376 + 3 passed, 230 + 6 skipped.

### Production verification (read-only, 2026-11-28, public endpoints only)

- `/api/readiness`: ready, **commit `4d027a2` (#179)** — #180 (`33ac863`) is
  not deployed on web. Database pass, Redis pass, ffmpeg/ffprobe pass, S3
  config pass, routing 18 ready. Warning: optional `LLM_MODEL_VERIFICATION`,
  `FISH_MODEL` unset.
- Worker commit, migration status and `E2E_TEST_MODE`: not visible publicly.
  After this PR deploys, `/api/readiness` shows `test_seams` and `migrations`.
- **Waveform CORS is not configured.** A master's bucket URL answers GET
  without `Access-Control-Allow-Origin`, and the CORS preflight returns 403. The
  waveform will show "Waveform unavailable" in production; playback is
  unaffected. Owner action below. Nothing was changed.

### Minimal live-provider acceptance run (needs authorisation; not executed)

Two short episodes (~5 min each), one chemistry audition, one brief each.

| Step | Proves |
| --- | --- |
| Sports show → brief (model) → approve → script → fact-check → Fish scene audio → stitch → edit one line → regen → release gate | EP model, sports script, verification, Fish scenes, stitching, provenance, release |
| Business show → discovery + research + dossier → brief → script → independent fact-check → scene audio → release | business engine end to end |
| Chemistry audition for the two hosts (write + voice as one scene) | personality-driven audition |

Cost estimate (measure from the per-stage `llmCost` ledger on the run; rates
from `LLM_PRICE_*`):
- **Model charges: about $3–5 total.** Basis: the ledger measured $1.71 for a
  full-length episode script (v12); a 5-minute episode ≈ $0.8–1.2 including
  fact-check; business research + dossier ≈ $0.3; brief and audition writing
  ≈ $0.05 each. Cap the run at $6.
- **Fish charges: about 20,000 characters** (≈4,500 per episode × up to 2
  takes per scene, ~2,000 for the audition, plus one regenerated line). The app
  has no Fish rate configured; at Fish's published API rate (verify on the Fish
  dashboard before running) this is well under $1.

### Owner actions

1. Merge this PR (if it is a draft, click **Ready for review**, then **Merge**).
   Web and worker redeploy automatically. No migration, no new variable.
2. Open https://podcast.hopwhistle.com/api/readiness and check: `commit` is the
   merge commit, `test_seams` is `pass`, `migrations` says
   `Latest applied: 20261127000000_episode_editorial_brief` (or newer).
3. Waveform CORS (optional, only if you want the waveform in production): in the
   Hetzner Object Storage console for bucket `take-machine-media`, add a CORS
   rule allowing origin `https://podcast.hopwhistle.com`, methods GET and HEAD,
   header `Range`, max age 3600.
4. When ready, authorise the live run above with a budget (suggested cap $6
   models + Fish characters as estimated).

## Part 6 acceptance record (superseded by section 0)

**This section is the only current status.** Everything below the "Historical"
marker describes a branch or PR at the time it was written; where it says
"open", "draft" or "not merged", that was then. All of #160–#178 are merged.

### Authoritative acceptance matrix

Base: `main` @ `4d027a2` (#179, Part 6, squash-merged as these checks
started). The checks below ran on branch `studio/final-acceptance` after merging
`main` @ `73e4195` (#178) into it as `143fa95`, whose tree is **identical** to
`4d027a2`; `main` was then merged into the branch again with no content change.
The commits named below are on the branch. #178 had already fixed the
Playwright reds listed further down.

Legend — **Impl** = code exists · **Unit** = tsx unit/source checks ran and
passed · **DB** = ran against real PostgreSQL · **Browser** = Playwright ran ·
**Live** = real model/voice provider called. "—" means not run.
Browser runs use deterministic fixtures and E2E stubs; **no live LLM, TTS or
research provider was called anywhere in this table.**

| Capability | Impl | Unit | DB | Browser | Live |
| --- | --- | --- | --- | --- | --- |
| Release integrity (immutable audio, script lock, publish gate) | yes | 54/54 | CI `integration-release-integrity` PASS | `release-integrity.spec` pass (in full runs) | — |
| AI Executive Producer (draft, per-section, deterministic fallback, saved with episode) | yes | pass | via Playwright (real Postgres) | `executive-producer.spec` 3/3 + `studio-acceptance` brief 2/2 | — |
| Chemistry audition (write, voice, recover failed lines, cast onto show) | yes | 28/28 | via Playwright (cast written and read back) | `chemistry-audition.spec` 4/4 (writer and voices stubbed) | — |
| Scene-aware audio workspace (waveform, measurements per render, render history, stale lines) | yes | 14/14 | via Playwright | `audio-workspace.spec` 3/3 + `studio-acceptance` mix 4/4 | — |
| Paid-call protection (Part 6: fail closed, owned locks, every paid action metered) | yes | 27/27 (`resource-protection`, also in CI) | — (Redis behaviour unit-tested with fakes) | exercised by every paid action above (in-process store) | — |
| Analytics aggregated in the database (Part 6) | yes | tsc only | **no analytics DB test exists** | analytics page renders (screenshots, a11y) | — |
| Audio library server-side pagination | **no** (client filtering, 40-row reveal) | — | — | — | — |
| Quick Start sound/team recommendations, distinct creation modes, mobile pass | **no** | — | — | — | — |
| Research / Rundown tied to the approved brief | partial (brief shown on episode; Rundown does not yet render it) | — | — | — | — |

### Checks run (cloud session, 2026-11-28, Part 6 acceptance)

Node 20.20.2, Docker 29 (Postgres 16 / Redis 7 pulled via `mirror.gcr.io`;
Docker Hub rate-limited), image built with `CI_BUILD_CA_BUNDLE` for the
session's proxy. Playwright 1.61.1 against the container's Chromium build
(linked as build 1228 outside the repository). A Redis 7 container was running
on `localhost:6379` for the Playwright dev server.

| What | Commit | Result line |
| --- | --- | --- |
| `bash scripts/ci/run.sh full` (incl. `resource-protection`, migrate-from-empty, all integration suites, production build, Docker image built and booted) | `143fa95` | `full: PASS  50 passed, 0 failed, 0 blocked` (exit 0) |
| `bash scripts/ci/run.sh full`, final head | `086a191` | `full: PASS  50 passed, 0 failed, 0 blocked` (exit 0) |
| Known reds via tsx directly: `testScriptQueueTracking`, `test:business-engine`, `test:honest-controls` (D-04), `test:resource-protection` | `143fa95` | `8 passed, 0 failed` · `96 passed, 0 failed` · `9 passed, 0 failed` · `27 passed, 0 failed` |
| Playwright, every suite except screenshots, 3 widths — run 1 | `f1c718d` | `376 passed, 0 failed, 230 skipped` |
| Playwright, same — run 2 | `f1c718d` | `376 passed, 0 failed, 230 skipped` |
| Playwright, same — run 3, final head (after the layout fixes) | `086a191` | `376 passed, 0 failed, 230 skipped` |
| Re-run after layout fixes: studio-rundown, studio-chrome, studio-acceptance, executive-producer, studio-a11y, show-format | `086a191` tree | `197 passed, 0 failed, 64 skipped` |
| axe (`studio-a11y`: 17 routes × charcoal + light × 3 widths) | every run above | `102 passed, 0 failed` (no serious/critical violations) |
| Screenshots, every Studio route at 1920/1440/1280/768/390 in charcoal **and** light, plus states (`docs/ux-audit/final-acceptance/`) | `086a191` tree | `202 passed, 13 skipped` (states that don't exist at a width); after fixes no capture wider than its viewport |

Skips are desktop-only tests on the tablet/mobile projects (`test.skip` by
project), not disabled tests. No test was skipped, weakened or deleted.

**The known reds.** All were already green before any change here:
`script-queue-tracking`, `business-engine`, `testHonestControls` D-04 pass
(above), and the Playwright reds (`studio-chrome` "first interactive control
within 160px" ×3, `sound-branding` "Test 51", the flaky tests) were fixed by
#178 (product layout fixes and test-isolation restores) and pass in all three
full runs here. No flaky test was seen in any run.

**New Playwright specs (desktop project, deterministic):**
- `executive-producer.spec.ts` — no brief without a goal; draft labels its
  source ("Built from research on file, no AI model" — the harness pins every
  model role to the stub, which is the real no-model product path); edit a
  section, drop one, redraft one section alone while the others stay; brief
  autosaves with the draft, survives a reload, can be removed; editing host
  assignments keeps the same hosts in the same order.
- `chemistry-audition.spec.ts` — write → read transcript and measurements →
  voice as one scene → keep two takes; mixed engines voice line by line, two
  armed failures recovered by "Voice the 2 missing lines" (only those lines
  sent); a host without a real voice is refused by name; three hosts can't be
  cast; a pair is cast onto a show (database read back).
- `audio-workspace.spec.ts` — stale line (edited after recording) flagged on
  the line and above the timeline; re-voicing a scene line names the scene and
  its lines and is accepted by the server; a partly voiced episode can't be
  re-voiced.

**New E2E seam** (inert unless `E2E_TEST_MODE=1`, like the existing Fish and
research seams): the audition writer and voices return deterministic output,
and `POST /api/e2e/audition-voice-failures` arms failed lines for the next
line-by-line voicing. Auth, ownership, shape checks, premium-voice rule,
metering and locks all still run. The harness's dev server no longer inherits
provider keys, base URLs or routing from the calling shell.

**Defects found and fixed:**
- Chemistry audition marked a stub-engine host as having a voice, then the
  server refused to voice it. The UI now uses the server's rule.
- Hosts at 768: topbar 3px wider than the screen; account menu off the edge,
  title pushed out. Tablet band now shows New episode as "+" when the page has
  its own actions.
- Create at 1280: approach cards ~125px wide, text broke after every word. They
  stack as rows when the chooser is under 520px (container query).

**Not covered here:** fixture end-to-end Sports and Business production runs
(the worker pipeline from script to mixed audio) were not run; live LLM/TTS
acceptance still needs an authorised budget; bucket CORS for the waveform is
unverified; no analytics database test exists (the `groupBy` rewrite is
type-checked and renders, nothing asserts its numbers on real rows).

### Part 6 — final acceptance (branch `studio/final-acceptance`, from `main` @ `22056cd`)

The "Checks run" column is what ran on the owner's machine (`tsc --noEmit`
and tsx unit checks). CI full, Playwright and screenshots then ran in a cloud
session: see **Checks run (cloud session, 2026-11-28, Part 6 acceptance)** above.

| Area | What changed | Checks run |
| --- | --- | --- |
| Paid calls fail closed | `lib/rateLimit.ts` now has two policies. Admin limits still fail open. Every **paid** kind (`PAID_KINDS`) fails closed: if Redis can't answer within 1s, the call is refused with "AI generation is briefly unavailable… nothing was charged". No request hangs. Free fallbacks (the deterministic brief) are never metered, so they keep working. | `test:resource-protection` |
| Lock correctness | `withInFlightLock`: unique token per acquisition; release and renewal are atomic Lua compare-and-act, so an expired holder can never delete a newer lock; renewed every ttl/3 while the call runs (cap 10 min), then expires on its own; Redis timeout/throw = refuse, never run; shared across web instances (Redis). Returns `{ok}` / `{reason: "busy"\|"unavailable"}`. | expiry, renewal, dead-process recovery, concurrency, retry-after-error all tested |
| Cost coverage | Metered before the provider call: brief drafts, audition writing, audition voicing (**per character**), Quick Start (+ one in flight), passage revision (+ one in flight), whole-script regeneration, table reads / line re-voice / stale-line re-voice (**per line**), voice previews (**per character**, text capped at 500), voice design takes, voice save/clone (+ one in flight per host). Limits in `ADMIN_RATE_LIMITS`. Episode production stays capped by the plan's monthly episode count (unchanged). | source checks assert each action charges before its provider call |
| E2E harness | With `E2E_TEST_MODE=1` the limiter uses an in-process store, because the Playwright harness may run without Redis and paid calls now fail closed. Production never uses it. | — |
| Analytics | `getOwnerAnalytics` aggregates daily/episode/country/app/source with `groupBy` in the database, so work scales with groups, not listens. Output shape unchanged. | tsc only; no analytics DB test exists |

Idempotency: duplicate submissions are blocked by the in-flight lock; a retry
after a finished call runs again and is charged again (no result cache — the
results are large audio data URLs). Quota is not refunded when the provider
fails.

### What the owner must do after merging Part 6

Nothing to do after merging. No migration, no new environment variable. One
behaviour change to know: if Redis is down, paid AI buttons now show "briefly
unavailable" instead of running unmetered.

### Deployment contract (read-only review, not executed)

- Migration `20261127000000_episode_editorial_brief` (from #174) has its
  checkpoint in `migrationCheckpoints.ts`. Confirm it applied: Coolify →
  take-machine-web → **Terminal** → `npx prisma migrate status` → expect
  "Database schema is up to date!". If it lists that migration as pending,
  paste the output back before running `npx prisma migrate deploy`.
- Redis: now required for paid AI actions (they refuse without it). Already
  required by the worker queue.
- Waveform CORS: masters are public-bucket URLs. If the waveform says
  "Waveform unavailable", add this bucket CORS rule (narrowest):
  `[{"AllowedOrigins":["https://podcast.hopwhistle.com"],"AllowedMethods":["GET","HEAD"],"AllowedHeaders":["Range"],"MaxAgeSeconds":3600}]`.
  Not verified against the real bucket. Playback works without it.
- Rollback: revert the merge commit on `main`; Coolify redeploys web and
  worker. Part 6 has no schema change, so rollback needs no database step.

### What is still to do (in order), and where

1. ~~Server / cloud session: CI full, known reds, Playwright twice, new specs,
   screenshots~~ — done 2026-11-28 (above). Still open from that item: fixture
   end-to-end Sports and Business runs, and an analytics test on real rows.
2. Audio library server-side pagination (move the filter in
   `AudioLibrary.tsx` into the server action and page there).
3. P4 polish: Quick Start sound/team recommendations, Rundown showing the
   approved brief, distinct AI/Guided/Manual modes, mobile fixes found in the
   screenshot pass.
4. Live provider acceptance — needs an authorised budget. Rough cost of one
   pass: one Sports and one Business episode (Opus script + Sonnet stages +
   Fish voicing of ~15 min each) plus one audition and one brief: a few
   dollars in model calls and roughly 25k–30k Fish characters. Measure from
   the per-stage cost ledger on the first run rather than trusting this guess.

---

## Historical (before Part 6)

### Part 5 and earlier

#### Part 5 — final polish (merged as #177)

#173–#176 are merged; `main` = `86ee0f3`. This branch fixes defects found in
them. The table's "Checks run" column is what ran on the owner's machine
(`tsc` and tsx unit checks). Integrated validation then ran in a cloud session,
recorded under **Checks run (cloud session, 2026-11-28)** below.

#### Checks run (cloud session, 2026-11-28)

**Merge state:** #177 was squash-merged as `22056cd` at its `e8aa0ba` content,
before the browser fixes below were pushed. Those fixes, the new acceptance
spec and this record arrive in a follow-up PR from branch
`claude/awesome-hawking-1qqb0e`, whose tree is identical to the tested `3b217b4`
plus this document.

No live LLM, TTS or research provider was called anywhere below. Fixtures and
stubs are not live-provider validation.

| What | Commit | Result line |
| --- | --- | --- |
| `bash scripts/ci/run.sh full` (Node 20.20.2, Docker, image built and booted) | `e8aa0ba` | `full: PASS  49 passed, 0 failed, 0 blocked` |
| `bash scripts/ci/run.sh fast` (after the fixes below) | `3b217b4` | `fast: PASS  48 passed, 0 failed, 0 blocked` |
| Known red `script-queue-tracking`, `business-engine` on `origin/main` @ `86ee0f3` (tsx directly, not through run.sh) | `86ee0f3` | `8 passed, 0 failed` and `96 passed, 0 failed`: **no longer red on main**; also pass on this branch |
| Playwright, whole suite, before fixes | `e8aa0ba` | `439 passed, 9 failed, 239 skipped` |
| Playwright, whole suite, after fixes (incl. 6 new acceptance tests) | `3b217b4` | `454 passed, 0 failed, 251 skipped` (skips are desktop-only tests on tablet/mobile) |
| axe (`studio-a11y`, 16 routes × charcoal + light × 3 widths) | both runs | `102 passed, 0 failed` (no serious/critical violations) |

The 9 failures and what was done:

| Test | Class | Cause and fix |
| --- | --- | --- |
| `sound-branding` "Blocker 1: Save is clickable" (desktop, tablet) | Product defect | The save/validation message was at the top of a long page; Save is in a sticky footer at the bottom, so the result was off screen. Message moved into the footer beside Save (`SoundBranding.tsx`). |
| `sound-branding` "Test 51" (desktop) | Test isolation | `audio-asset-isolation` saves the shared show with intro/outro off; Test 51 relied on the default (on). It now sets its precondition and restores the previous values afterwards. |
| `studio-chrome` "New show" (all three widths) | Layout | Heading + two-line explanation + label sat above the first field (234/226/253px). Quick start now asks "Quick start: what is the show?" with the field directly under it and the explanation below as its description. |
| `studio-chrome` "Home" (mobile, 310px > documented 240px) | Layout | A real long episode title wraps the briefing headline to three lines. On phones the action now sits under the headline and the explanation under the action (CSS order; reading order unchanged). |
| `studio-chrome` "Episode detail" (tablet, mobile) | Test isolation | `production-chain` (desktop only) approves the shared "awaiting approval" fixture and never restored it, so later widths measured a different page. It now restores the fixture afterwards. |

New Playwright coverage (`tests/e2e/studio-acceptance.spec.ts`, desktop,
deterministic fixtures): approved Executive Producer brief stored on the created
episode; a brief citing a story not in the episode and a host not seated is
refused, nothing is created, the draft and brief are kept; scene-voiced
episode shows as voiced scene by scene; measurements only from the playing
render, newer render listed as not live; no measurement borrowed when the
playing file has none; waveform read from the playing render's file and
re-read for the new file when the render changes (across a reload).

**Not covered:** the audition "Voice the N missing lines" recovery in a browser.
Voicing calls the TTS provider on the server and there is no test seam for it
(unlike Fish voice design), so a browser test needs either a live TTS call or
a new seam in product code; unit coverage only (`test:chemistry-audition`).
The waveform URL changing *without* a reload (after a re-voice poll) is not
browser-tested. Bucket CORS still unverified. Live LLM/TTS runs still need an
authorised budget.

Environment notes for whoever repeats this: Docker Hub rate-limited the
container (pulls via `mirror.gcr.io`); the image build needed
`CI_BUILD_CA_BUNDLE` for the session's proxy; the project pins Playwright
1.61.1 (Chromium build 1228) while the container had build 1243, linked
locally. None of this changed the repository.

| Area | What changed | Checks run |
| --- | --- | --- |
| P1 brief persistence | Sports and business write the approved brief **inside the episode's own transaction**, after checking it fits the hosts and topics actually written (`briefMismatches`). A mismatch or failed write creates nothing; the draft and brief are kept. The old separate `episode.update` (which could leave an episode without its brief) is gone. | `test:executive-brief` (incl. match check) pass |
| P1 cost controls | Brief drafts, audition writes and audition voicing: one call in flight per user (Redis `SET NX` lock, `withInFlightLock`), hourly per-user ceilings (`briefDraft` 30, `auditionWrite` 15, `auditionVoice` 10 in `lib/rateLimit.ts`), premium-voice plan rule on audition voicing. The deterministic brief is free and not counted. | lock unit-checked with a fake Redis |
| P2 audio workspace | Mix view reads `DialogueSceneAudio` as well as `AudioSegment`: scene-voiced lines are voiced; scenes sit at their real length; provider timing maps give exact positions, otherwise marked approximate. Measurements and the cue sheet come only from the job whose output file **is** the played file. Render history (each render with its own measurements) and a "newer render not live" notice. Stale lines flagged. Scene episodes say "Re-voice scene (lines a–b)". Waveform: keyed to its URL, aborted on change/unmount, redraws on resize, retry/cancel, full keyboard. Episode page chapters use the same real timing; re-mix allowed for scene-voiced episodes. | `test:audio-workspace` 14/14, `test:release-integrity` 54/54 |
| P3 auditions | Partial line-by-line voicing can be recovered: "Voice the N missing lines" re-voices only those (and pays only for those). | `test:chemistry-audition` 28/28 |

**Waveform CORS.** Masters are public-bucket URLs (the player already streams
them). The waveform's `fetch` needs the bucket to send CORS for **GET from
`https://podcast.hopwhistle.com` only**. Not verified against the real bucket
(no access from here). Narrowest rule, if it is missing:
`[{"AllowedOrigins":["https://podcast.hopwhistle.com"],"AllowedMethods":["GET","HEAD"],"AllowedHeaders":["Range"],"MaxAgeSeconds":3600}]`.
Without it the panel says "Waveform unavailable" and playback still works.

**Not done in Part 5** (P5, P6 except auditions, and P7 are done above):
P4 product polish (library pagination, analytics queries, Quick Start recs,
mobile), P8 screenshots at five widths in both
themes, P9 fixture end-to-end runs. Live LLM/TTS runs need an authorised budget.
Older provider actions (`auditionHostVoice`, `designHostVoice`, `cloneHostVoice`
in `studio/hosts/actions.ts`) still have no per-user rate limit.

### Part 4 — final completion (four draft PRs, none merged, none verified)

`main` = `575e69d` (#171 and #172 merged). Each PR below branches from it and
stands alone. **Nothing in Part 4 has been run in a browser, against a
database, in CI, or against a live model or Fish.** Only tsx unit checks and
`tsc` ran, locally, with no database.

| PR | Branch | Priority | What it is | Checks run |
| --- | --- | --- | --- | --- |
| #173 | `release/immutable-artifacts` | P0 follow-up | Content-addressed audio keys; row lock on every Script.content write (admin save is optimistic with a content hash); re-mixing a published episode no longer replaces the public audio. Only a gated re-publish promotes it. | `test:release-integrity` 54/54, `test:business-engine` 96/96. Three new DB checks written, **not run**. |
| #174 | `studio/executive-producer` | P1 | AI Executive Producer: model drafts a reasoned brief (role `script_outline`); each section can be kept, edited, redrafted or dropped; deterministic fallback labelled as such; brief stored on `Episode.editorialBrief` and injected into both script engines. Sports and business. | `test:executive-brief` passes. **Has a migration.** No live model call. |
| #175 | `studio/chemistry-audition` | P3 | Chemistry audition: 2–3 hosts plus a subject and style; the model writes a scene from stored traits, Fish voices it; up to three takes side by side; cast the pair onto a show. Measurements only, no score. | `test:chemistry-audition` 28/28. No live call. |
| #176 | `studio/audio-workspace` | P2 (part) | Real decoded waveform of the master; ffmpeg-measured loudness/peak panel kept apart from estimates; render lookup scoped by script in the query; `content-visibility` for long line lists. | `test:audio-workspace` 7/7. Bucket CORS unknown. |

**Capability matrix (honest):**

| Capability | State |
| --- | --- |
| Immutable recordings and masters | Built (#173), unit-checked only |
| Script edit concurrency, including admin | Built (#173), unit-checked only |
| Published audio immutable until re-publish | Built (#173), unit-checked only |
| AI Executive Producer, per-section control | Built (#174), no live model run |
| Brief reaches script generation | Built (#174), source-checked |
| Waveform / measured loudness | Built (#176); waveform depends on bucket CORS |
| Chapters, per-cue mix controls, multi-version compare in the mix | **Not built** |
| Chemistry audition | Built (#175), no live run |
| P4 UX (Quick Start recs, RundownBuilder split, distinct creation modes, library pagination, analytics queries, mobile) | **Not started** |
| P5 browser failures, P6 integrated validation, P7 end-to-end, P8 review | **Not run.** Need the server or a cloud session (standing rule 1); live steps need an authorised budget. |

Slip to record: during Part 4, `testBookendRenderGate` and
`testPostTtsRenderGate` were run locally by mistake. They start an embedded
Postgres; both failed on a Prisma-client mismatch. Do not run them
on the owner's machine.

### Part 3 status as of 2026-11-27 evening (historical)

#### Current status (2026-11-27, evening)

**Part 2 is merged.** PRs #164 to #170 all merged into `main` on 2026-11-27;
`main` is at `bb69ac931b20dfa5b2145f97a24c8c37bbf87914`. Merging deployed web and
worker. The table in section 0a is the record of what each PR was when it was
written; the "Open" in its State column is history, not the present.

**Merged is not verified.** What section 0a says Part 2 never had is still true
of `main` today: no browser, no CI run, no database, no Playwright, no live
provider. Nothing below should be read as "it works".

### Part 3 — finishing and proving (in progress)

| Priority | State |
| --- | --- |
| 0 Release integrity | **Built and validated in a cloud session, on branch `release/integrity-gate` (draft PR #171), not merged.** On commit `386650f`: CI `full` = **FAIL**, `44 passed, 2 failed, 0 blocked`; both failures (`script-queue-tracking`, `business-engine`) fail identically on `main`. Database test on real PostgreSQL: `19/19 checks passed` (it found and fixed one defect: a waiting edit timed out after 5s). Browser spec: `21 passed`. No audio was voiced or mixed, no provider called. See `docs/studio/RELEASE_INTEGRITY.md`. |
| 1 Real AI Producer (model-assisted planning) | Not started. Today's "AI Producer" is the deterministic ranker from #165. |
| 2 Professional audio workspace | Not started. `MixView` and `StudioPlayer` are as Part 1/2 left them. |
| 3 Talent chemistry audition | Not started. |
| 4 Remaining creative details | Not started. |
| 5 Browser and database validation of integrated `main` | **Not run.** Standing rule 1: not on the owner's machine. Needs the server or a cloud session. |
| 6 End-to-end workflow acceptance (sports, business, talent, recovery, security) | Not run. Live provider steps also need an authorised budget. |
| 7 Independent product review of the rendered app | Not run (depends on 5). |

Known red on `main`, found while working on Priority 0 and **not** caused by it:
`npx tsx --conditions=react-server src/scripts/testHonestControls.ts` reports
`7 passed, 2 failed` (both `D-04`, the created-episode screen). It is not in
`scripts/ci/run.sh`, so CI would not have caught it.

Also red on `main` at `bb69ac9` (run in a cloud session, 2026-11-28), so local CI
cannot pass on any branch until they are fixed:

- CI `script-queue-tracking`: `7 passed, 1 failed` ("Studio hands the exact
  newly-created episode id to startDebate").
- CI `business-engine`: `95 passed, 1 failed` ("a broken-JSON reply from Claude
  is asked for once more", M2 live run 5).
- Playwright: `studio-chrome` "New show: first interactive control is within
  160px of the top" (all three widths) and `sound-branding` "Test 51"
  (desktop). Five more tests in those two suites failed intermittently on the
  branch (a different set on each run); neither suite's pages are changed by
  Priority 0.

## 0a. Part 2 as written (2026-11-27, before merge) — historical

Part 1 (PR #160, sections 1 to 11 below) built the foundation. Part 2 built the
workflows as seven pull requests. **All seven are now merged** (see section 0);
when this section was written none was, and none had been seen in a browser.

| PR | Branch | Priority | State |
| --- | --- | --- | --- |
| #164 | `studio/arch-limits` | 6 Architectural limits | Open. tsc clean, unit checks pass. |
| #165 | `studio/creation` | 1 Episode creation | Open. tsc clean, unit checks pass. |
| #166 | `studio/workspace` | 2 Episode workspace | Open. tsc clean, unit check passes (fake model). Needs CI `full`. |
| #167 | `studio/talent` | 3 Talent Studio | Open. tsc clean, unit checks pass. |
| #168 | `studio/shows-intel` | 4 Shows and editorial intelligence | Open. tsc clean, unit checks pass (fake model). |
| #169 | `studio/library` | 5 Audio, publishing, analytics, mobile | Open. tsc clean, unit check passes. |
| (this) | `studio/validation-fixes` | 7 Validation | `show-format` assertion fixed; axe in both themes; this document. |

`studio/integration` is all seven merged together (no conflicts), for validation
only. It is not for merging.

### What every PR has NOT had

- **No browser.** No page of Part 2 has been rendered. Layout, both themes, phone
  width, focus order and every interaction are unverified. There are **no new
  screenshots**; `docs/ux-audit/after/` is still Part 1.
- **No CI.** `bash scripts/ci/run.sh` has not run on any Part 2 branch. Standing
  rule 1 forbids running it on the owner's machine. CI: pending, to be run on
  the server.
- **No database.** Every new Prisma query (batched progress, desk counts and
  paging, episode library counts, analytics, publishing) is type-checked only.
- **No Playwright.** Existing test ids were kept by reading the specs, not by
  running them.
- **No live provider.** No LLM or TTS call was made. The two new model calls
  (passage revision, show Quick Start) were exercised with FAKE model replies.
  A complete live Sports or Business episode has not been produced; that needs
  the owner's explicit go-ahead and a budget.

### What did run (owner's machine, Node, no services)

On `studio/integration` (all branches together):

| Command | Result line |
| --- | --- |
| `npx tsc --noEmit -p .` | no output, exit 0 |
| `npx tsx src/scripts/testAnthropicStructuredSchema.ts` (fake fetch) | `ok  anthropic structured output: native JSON format, validator honoured, one repair, schema-only 400 fallback, truncation, request budget` |
| `npx tsx src/scripts/testDeskStages.ts` | `ok  desk stages: database filter and row label agree on 15 combinations` |
| `npx tsx src/scripts/testProductionPlan.ts` | `ok  production plan: deterministic, eligible-only, objective-led, honest about shortfalls` |
| `npx tsx src/scripts/testCastingFit.ts` | `8 passed, 0 failed` |
| `npx tsx src/scripts/testAnalyticsInsights.ts` | `6 passed, 0 failed` |
| `npx tsx src/scripts/testShowQuickStart.ts` (fake model) | `6 passed, 0 failed` |
| `testPassageRevision` (react-server, fake model) | `ok  passage revision + quality report (fake model): lines kept, new figures flagged, bad reply discarded, stale audio found` |
| `testStudioRundown` (react-server) | `36 passed, 0 failed` |
| `testHostStudioCapabilities` (react-server) | `12 passed, 0 failed` |
| `testShowForgeCapabilities` (react-server) | `10 passed, 0 failed` |
| `testBusinessIntelligence` (react-server) | `29 passed, 0 failed` |

### Priority 1 — Episode creation (#165)

**Implemented**
- Three approaches over ONE rundown, chosen on the Show step:
  - **AI Producer**: a creative objective becomes a complete proposed production
    (stories, order, lead, hosts, sound), each pick with the stored facts behind
    it. Swap, remove, or take any part into Manual.
  - **Guided**: four decisions in turn (lead story, companions, hosts, sound),
    each with a recommendation from the research.
  - **Manual**: the full builder, behaviour unchanged.
- All three write the same state and create through `createStudioEpisode`, so a
  proposal is what gets made and switching approach loses nothing.
- One entry for Sports and Business: business shows are in the same show chooser
  and open their approved research with the existing Generate button.
- Show hosts, length and preferences are inherited as before; the draft now also
  remembers the approach and the objective (existing draft JSON, no migration).
- `RundownBuilder.tsx` 1,166 → about 900 lines; pieces in `create/parts.tsx`,
  approaches in `create/ApproachPanels.tsx`, rules in `lib/studio/productionPlan.ts`.

**Remains / limits**
- Recommendations are deterministic (heat, evidence counts, word overlap with
  the objective). No model ranks the proposal. Marked `ponytail:` with the
  upgrade path.
- The objective steers story choice only; script generation has no input for it.
- The step panels (Topics, Hosts, Production) are still inline in the builder.

### Priority 2 — Episode workspace (#166)

**Implemented**
- **AI passage revision**: tick up to 12 consecutive lines, give an instruction,
  preview before/after, accept / try again / change instruction. The model may
  only reword the given lines (validated); figures not in the original passage
  are flagged before accepting. Service: `lib/services/passageRevision.ts`.
- **Invalidation**: an accepted revision is written like a hand edit (lines
  marked for fact re-check, business script re-audited). Recorded lines whose
  text changed are detected as stale; publishing is refused while any exist;
  one-click re-voice.
- **One quality inspector** on Overview (`lib/services/qualityInspector.ts`):
  must-fix versus worth-a-look, read from the real gates, each item opening the
  stage and the script line (`#line-N`).
- **Script and player**: play from any line; the spoken line is marked.
- Fix: a re-voiced line's audio row now stores the text it was voiced from.

**Remains / limits**
- Stale-audio detection covers per-line voicing only, not scene-voiced episodes.
- Re-voice is one queue job per line, 12 per click.
- The mix view and waveform were not rebuilt into one timeline composition;
  the Research and Rundown stages are unchanged from Part 1.
- Line positions in the audio are approximate (the mix view's own timeline).

### Priority 3 — Talent Studio (#167)

**Implemented**: casting-card library with voice preview; sectioned profile;
five-step workflow (Identity, Personality, Performance, Voice, Final review)
over the same fields and actions; deterministic personality recommendations and
complementary casting with the facts shown (`lib/hosts/castingFit.ts`);
`CharacterStudio.tsx` split into modules. No server action changed.

**Remains / limits**: no personality "chemistry read" exists in the backend, so
two-host audition links to the existing blind voice comparison. Recommendations
are rules, not a model. Voices are compared by stored id only. A voice with no
provenance now blocks Final review until one is chosen.

### Priority 4 — Shows and editorial intelligence (#168)

**Implemented**: AI Quick Start for shows (proposal with reasons, accepted
through the existing create action); business show page as Overview / Discover /
Investigate / Approve / Produce with a computed next step and old `?tab=` links
kept; sports evidence inspector on the desk (`?take=`); search results open the
selected host, take, topic or episode stage.

**Remains / limits**: Quick Start has never run against the real model. It does
not propose sound style or teams (the create action does not accept them).

### Priority 5 — Audio, publishing, analytics, mobile (#169)

**Implemented**: episode artwork grid beside the table, with database counts,
query-side search and paging; publishing as a per-episode release checklist from
the real gate; analytics that says "no data" instead of 0 and states the numbers
behind each takeaway; audio library with type tabs, search, metadata filters and
preview; a phone tab bar. Fixed: `/studio/publish` listed every account's
finished episodes (now owner-scoped); analytics bars drew at zero height.

**Remains / limits**: publishing reads the gate per episode (8 per page); the
episode table reads script data for 24 rows; analytics loads its range into
memory and lists 50 episodes; the audio library filters in the browser.

### Priority 6 — Architectural limits (#164)

**Implemented**
- Production activity: one batched read, six queries per page of 24 instead of
  about ten per episode; exact in-flight and ready counts; paging in the
  activity menu; a failed read is "Not read" and is never counted as running.
  The 40-episode and 8-episode ceilings are gone.
- Editorial desk (business): counts and stage filters run in the database, list
  paged at 50, a linked topic opens off-page. Ownership unchanged.
- Claude structured output: request budget per call (default 6; the stacked
  retries allowed 24 or more), truncation raises the cap once then fails
  clearly, fallback only for a schema 400 and remembered, schema conversion no
  longer drops fields named like constraints, logs carry no reply text.

**Remains / limits**: the batched read still loads each in-flight episode's
script JSON (for the line count and the release gates).
`ANTHROPIC_STRUCTURED_MAX_REQUESTS` is optional; unset means 6.

### Priority 7 — Validation

**Done**: `show-format` asserted configuration snapshot `version` 3; the writer
stamps 5, or 6 with a diversity context. The test now asserts the writer's
current versions from the module's own constants, and still asserts the cast is
frozen. axe now runs in charcoal and light. Neither has been run yet.

**Not done**: browser tests at the five widths, screenshots, rendered
inspection, `full` build, deployment readiness, live Sports and Business
episodes. All need the server or a cloud session; the live episodes also need
the owner's approval and a budget.

### Merge order and after merging

Any order works; the branches were merged together without conflicts. If GitHub
reports a conflict after an earlier one lands, it will be a one-line overlap.
None has a migration or a new required environment variable.

---

## 1. Honest status (Part 1, as merged in #160)

| | |
| --- | --- |
| Built | Workstream A (foundation) and B (creator headquarters) in full; the business half of C; the structural part of D; a first pass of E. |
| Not built | See section 7. The largest gaps are AI-assisted script revision, the three-mode episode creation, the Talent creation workflow, and the audio workspace. |
| Verified by | Local CI `fast` (exit 0), ten Playwright suites, screenshots at five widths in both themes, and a hands-on browser pass. All run in a cloud session on 2026-11-27, against the seeded test app. Section 8 has every command and result line. |
| Still failing | `show-format`: 1 of 2 desktop tests fails (expects configuration snapshot `version` 3, the pipeline writes 5). The spec and `src/lib` are byte-identical to `main`, so this is not from this branch; it was left alone because the snapshot belongs to the generation pipeline. |
| **Not verified** | Anything that needs a live provider: script generation, fact-check, voices (TTS), mix, show notes, voice design, business research runs. No LLM or TTS call was made. The tests use seeded database rows and silent audio. Production data, real cover art and long real titles have not been seen in the new layout. `full` CI (Docker image build and boot) was not run: this branch does not touch `prisma/`, the worker, the `Dockerfile`, `package.json` or startup code. |
| CI | `══ fast: PASS ══  43 passed, 0 failed, 0 blocked in 2m48s` on commit `619b13f` (Node 20.20.2). |

The browser acceptance criteria are met **for seeded data**: screenshots at
five widths, zero serious or critical axe violations on 16 routes at three
widths in the charcoal theme, and no capture wider than its viewport. Axe was
not run in the light theme; that theme was checked by eye at 1440 only.

---

## 2. Product audit (before)

Read from the code on `main`, not from a running app.

1. **Two homes, neither a home.** `/studio` was "The Board", a sports take
   browser. A business creator landed on a sports page. Nothing on it said
   what was in production, what was stuck, or what needed a decision.
2. **Sports owned the navigation.** "Sports desk" was a top-level nav group;
   business research had no place outside an individual show's six tabs.
3. **No way to answer "what should I make next?" for business.** Topics were
   only visible per show, in unranked cards, mixed with rejected ones.
4. **Audio stopped at the page edge.** The only player lived on the episode
   page. No list could play anything; leaving the page stopped playback.
5. **Production was invisible unless you were looking at it.** State existed
   only on the one episode's console.
6. **Search found pages, not work.** The palette listed navigation only.
7. **Creators were sent to the ops console.** The episode overview linked
   `/admin/rss`, `/admin/final-audio`, `/admin/scripts`; the create flow
   linked `/app/podcasts/:id` for show settings.
8. **Identity was a generic light SaaS skin** (indigo on grey-white, Inter
   only, pills and cards on every page).
9. **Three privacy holes** (fixed here, see section 6):
   - `/studio/episodes/[id]` rendered any episode to any signed-in account.
   - `/app/episodes/[id]` rendered any episode to anyone, signed in or not.
   - `/app` Discover listed every episode with audio, whatever its owner or
     stage.

---

## 3. Information architecture (after)

Primary navigation, each named for a job:

| Destination | Route | Also lights up for |
| --- | --- | --- |
| Home | `/studio` | |
| Shows | `/studio/shows` | `/studio/shows/*` |
| Editorial desk | `/studio/desk` | `/studio/takes` |
| Episodes | `/studio/episodes` | `/studio/create` |
| Talent | `/studio/hosts` | `/studio/auditions` |
| Audio library | `/studio/audio` | |
| Publishing | `/studio/publish` | |
| Analytics | `/studio/analytics` | |

Utility (sidebar foot + account menu): Plan & usage, Settings, theme.
"Your shows" is a second sidebar section, on every page.

Global: **New episode** (topbar, `N`), **New show** (`+` beside "Your shows",
Shows page, palette), search (`Ctrl/⌘ K` or `/`), `G` then a letter to jump
(`H S D E T A P`), production activity (topbar), player dock (bottom).

Sports and Business are equal: one Editorial desk with two sides; the side
that opens follows the shows the viewer has.

---

## 4. Design system

Source of truth: the token block at the top of `src/app/studio/studio.css`,
plus `src/app/studio/control-room.css` for everything this branch added.
`docs/studio-design.md` still describes the chrome, spacing, copy and
enforcement rules, which are unchanged.

- **Two themes, one token set.** Charcoal (default) and Paper (light).
  `data-theme` on `.studioShell`, chosen by the `tm_theme` cookie, read on
  the server so the first byte of HTML is already the right theme.
- **One accent: the tally lamp** (`--accent`). Primary action, selection,
  live state. Nothing else.
- **Type.** Inter for work. Newsreader (`--font-editorial`) only where the
  product speaks as an editor: the Home briefing, a show's name, a topic's
  headline.
- **Shape.** Radius 4 / 6 / 8 / 10. Pills are status only.
- **Contrast.** Every text token was computed against every surface step in
  both themes; all pairs are ≥ 4.5:1 (lowest: `--text-subtle` on
  `--surface-3`, 4.83 dark / 4.94 light). axe-verified in the charcoal theme
  (section 8); the light theme is computed only.
- **Show art.** A show without a cover gets its initials on a token field,
  hue chosen by a stable hash of its id (`showHue`, `showInitials` in
  `src/app/studio/lib.ts`).
- **A production as one line** (`.prodRow`): lamp + state word + headline.
  State is never colour alone.

New shared components:

| Component | File | Purpose |
| --- | --- | --- |
| `StudioAudioProvider`, `PlayButton` | `StudioAudio.tsx` | One player for the Studio; survives navigation. |
| `ActivityMenu`, `ProductionRow` | `ActivityMenu.tsx` | Production state from every page. |
| `getStudioProductions` | `productions.ts` | The single read behind Home and the activity menu. |
| `searchStudio`, `getStudioActivity` | `searchActions.ts` | Owner-scoped search and activity. |
| `BusinessDesk` | `desk/BusinessDesk.tsx` | Ranked research board + evidence inspector. |

---

## 5. What was built, by workstream

### A — Product foundation (done)
- New token set and two themes; theme toggle; editorial typeface.
- Shell: flat eight-item nav, "Your shows", utility area, operator-only ops
  link, keyboard shortcuts, recents.
- Command palette: searches owned shows, episodes, talent, sports takes and
  business topics on the server; recents; shortcut hints.
- Studio-wide player dock. It yields when the episode page's own waveform
  player starts, so two things never play at once. While open it adds its own
  height to the page's bottom padding and lifts the episode action bar.
- Production activity menu, polling every 30s while the tab is visible.

### B — Creator headquarters (done)
- **Home** (`/studio`): one briefing (a fixed priority rule over real state),
  Needs you, In production, Ready to release (with play), Worth making next,
  Your shows. First-time creators get the five-step path instead.
- **Shows**: mastheads with art, purpose, cadence, last activity, New episode.
- **Show headquarters (sports)**: masthead, playable episode catalog,
  storyline board, side rail (next beat, hosts, sound and release, quality).
- **Show headquarters (business)**: masthead, pipeline-ordered sections.
- "New episode" from a show opens the rundown **inside that show**
  (`/studio/create?show=<id>`), on the Topics step.

### C — Editorial intelligence (business side done; sports side moved)
- `/studio/desk`: the sports board, unchanged in behaviour, moved off Home.
- `/studio/desk?desk=business`: every open topic across the viewer's
  business shows, ranked by the stored opportunity score, filterable by
  pipeline stage (Discover / Investigate / Approve / Produce) and by show.
  The inspector separates **measured** signals (sources cited, demand
  strength, verified claims, achieved information advantage) from
  **estimates** (opportunity score, potential advantage, confidence,
  evidence quality), lists key claims with verdicts and source links, lists
  weaknesses, and carries the existing approve / research / produce buttons.

### D — Episode production (structure done; editor not)
- Episode tabs are lifecycle stages with done / current / not-started lamps:
  Overview, Rundown, Script, Audio and mix, Release. The page opens on the
  stage that needs the visitor.
- New Rundown stage (segments from the real script).
- Promo clip lives in Release.
- Ownership check on the page (see section 6).

### E — Talent and audio (first pass)
- "Hosts" is "Talent"; voice auditions sit under it.
- Play buttons in the episode library, Home and the show catalog.

### F — Distribution and refinement (not started)

---

## 6. Route migration and compatibility

| Route | Before | Now |
| --- | --- | --- |
| `/studio` | The Board (sports) | Home |
| `/studio/desk` | did not exist | Editorial desk (sports board; `?desk=business` for research) |
| `/studio?league=…&conf=…&team=…` | Board drill-down | Redirects to `/studio/desk` with the same query. |
| `/studio/takes` | Takes | Unchanged; breadcrumb to the desk. |
| `/studio/hosts` | Hosts | Talent (same URL). |
| `/studio/create?show=<id>` | ignored | Starts the rundown inside that show. |
| `/studio/episodes/[id]#promote` | Promote tab | Opens Release (alias). |
| `/app/create`, `/app/podcasts*` | redirects into Studio | Unchanged. |
| `/app` (Discover) | every episode with audio | Published episodes only. |
| `/app/episodes/[id]` | any episode by id | Published, or the viewer's own. |
| `/app/episodes` | viewer's episodes (listening list) | **Kept.** Owner-scoped, read-only. Two e2e specs depend on it. |
| `/app/login`, `/app/signup`, `/rss*`, `/api/episodes/[id]/download` | | Unchanged. |
| `/admin/*` | operator console | Unchanged. Linked from Studio for operators only. |

No routes were deleted. No database migration. No environment variable.

---

## 7. Remaining work after Part 1 (superseded by section 0 where they differ)

Ordered by dependency. Nothing below has been started unless it says so.

**Must happen before merge**
Items 1 to 4 of the original list (CI, Playwright, five-width screenshots,
both themes) are done; see section 8. What is left:
1. Decide what to do about `show-format` (failing on `main` too; see section 1).
2. Run axe with the `tm_theme=light` cookie. Not done.
3. One real episode through the whole pipeline on the deployed app, to see
   real titles, real audio and a real business dossier in the new layout.

**Known rough edges seen in the screenshots, not fixed**
- Business show page at 390px: the show's name is squeezed out of the topbar by
  "Run discovery" (the crumb and subbar still say where you are).
- Editorial desk, business side, below 1100px: the inspector sits above the
  list. Deliberate (tapping a row reloads to the top), but worth a second look.
- The Audio library is skinned, not redesigned.

**Workstream B**
- Show creation: Quick start (AI recommends a whole configuration from a
  sentence) beside the existing Show Forge. Needs a new server action over
  the existing LLM routing; Show Forge is the Custom path.
- Business show Overview: fold "Deeper context" and the checklist into the
  masthead layout.

**Workstream C**
- Sports desk: give takes the same inspector (the research brief exists on
  `TopicCandidate.researchBrief`).

**Workstream D**
- Episode creation in three named modes. The existing `mode`
  (manual / automatic / hybrid) maps onto Manual / AI Producer / Guided;
  this is presentation over `RundownBuilder`, which should be split into
  per-step modules while doing it. `studio-rundown.spec.ts` is the contract.
- Business episodes are created from the desk, not from `/studio/create`.
  The create flow should offer the viewer's business shows and hand off.
- Script editor: select a passage and ask for a revision. **No such service
  exists**; it needs a new server action that calls the script model, shows
  a preview, and on accept goes through the same save path as a manual edit
  so verification and audio are invalidated exactly as they are today.
- Quality control view: one list of release blockers versus warnings,
  linking to the line. The data is in `getEpisodeTranscriptVM().gate`,
  `evaluateDownstreamBlock` and `businessVerification`.

**Workstream E**
- Talent library as casting cards with voice preview; the creation workflow
  in Identity / Personality / Performance / Voice / Review steps over the
  existing `CharacterStudio` fields.
- Audio workspace: `MixView` and `StudioPlayer` in one timeline composition.

**Workstream F**
- Episode library: artwork grid view beside the table.
- Publishing as a release checklist (`getPublishState().publishBlockers`).
- Analytics: distinguish "no data yet" from zero.
- A mobile bottom bar. Today the phone layout is the desktop one with the
  nav in a drawer.

---

## 8. What was actually run

### 8a. Cloud validation, 2026-11-27 (final code commit `619b13f`)

Linux container, Node 20.20.2, Docker for CI's PostgreSQL 16 and Redis 7,
Playwright 1.61.1 with Chromium. The app under test is `next dev` on port 3311
with a throwaway seeded PostgreSQL (`tests/e2e/global-setup.ts`). **No LLM,
TTS, research or payment provider was called by anything below.**

| Command | Result line |
| --- | --- |
| `bash scripts/ci/run.sh fast` (first run, commit `ef9a168`) | `══ fast: PASS ══  43 passed, 0 failed, 0 blocked in 2m49s` |
| `bash scripts/ci/run.sh fast` (final, commit `619b13f`) | `══ fast: PASS ══  43 passed, 0 failed, 0 blocked in 2m48s`, exit 0 |
| `npm run build` | Ran as CI's `build` step in a clean export: `PASS build (45s)` |

Playwright, one suite at a time, `npx playwright test tests/e2e/<suite>.spec.ts --trace off`.
Final result on the final code unless noted. "Skipped" is the suites' own
desktop-only guard on the tablet and phone projects, not something switched off.

| Suite | Final | First run on this branch |
| --- | --- | --- |
| `studio-tokens` | 12 passed | 12 passed |
| `studio-chrome` | 60 passed | 57 passed, 3 failed (Home first-control budget) |
| `studio-a11y` | 54 passed | 52 passed, 2 failed (focus probe landed on Next's dev badge) |
| `studio-board` | 27 passed | 27 passed |
| `studio-rundown` | 24 passed, 42 skipped | same |
| `owner-isolation` | 10 passed, 20 skipped | 8 passed, 2 failed (test read the page too early) |
| `sound-diversity` | 11 passed, 22 skipped | 2 passed, 9 failed (waited for the wrong shell; fails on `main` too) |
| `player-bar-overlap` | 2 passed, 4 skipped | same (run before the last CSS commits; it tests `/app`, which they do not touch) |
| `audio-asset-isolation` | 5 passed, 10 skipped | same (as above) |
| `show-format` | **1 passed, 1 failed**, 4 skipped | same. Not fixed; see section 1 |
| `studio-screenshots` (`SHOT_PHASE=after BUSINESS_PODCASTS_ENABLED=1`) | 126 passed, 89 skipped | 126 captures; `overflow.json` listed 3 pages wider than their viewport, now none |

**Bugs found and fixed in the product**
- `/studio?league=NFL` did redirect, but late: Home's skeleton flashed and the
  browser logged a React error. Now a real HTTP 307 from `src/proxy.ts`.
- Phone topbar: page actions pushed the title out and the business show page
  scrolled sideways (483px in a 390px viewport).
- Two "New episode" buttons side by side in a show page's topbar.
- Command palette results overlapped each other at 390px.
- Audio library: bare browser controls on charcoal, sideways scroll at 390 and
  1280, and (once it scrolled inside itself) a table the keyboard could not reach.

**Assertions changed, and why**
- `studio-chrome`: Home is a documented exception to the 160px first-control
  budget, held at 240px (measured 186 / 214 / 236). Home opens on a sentence
  and then its button; the button cannot come first. Intentional new design.
- `studio-a11y`: the focus-ring probe ignores `<nextjs-portal>`, Next's
  dev-mode badge, which is not in a production build.
- `owner-isolation`: the six open-by-URL tests now wait for the not-found page
  instead of reading the body once. Stricter, not looser: the new episode leak
  checks could previously pass on a half-loaded page.
- `sound-diversity`: waits for the Studio shell instead of the `/app` player
  bar, which the sound page stopped rendering in when it moved into the Studio.

**Harness changes** (no test logic)
- `global-setup.ts`: makes the throwaway database directory usable when the
  run is root (embedded PostgreSQL drops privileges and could not start).
- `playwright.config.ts`: 1920x1080 and 1280x800 projects, only when
  `SHOT_PHASE` is set, so the assertion suites still run three widths.
- `studio-screenshots.spec.ts`: adds its own business show, research topics and
  a finished episode (the shared seed has none), a light-theme pass, UI-state
  captures, and the overflow report.

**Screenshots** (`docs/ux-audit/after/`, 129 files): 19 routes at 1920, 1440,
1280, 768 and 390 in charcoal; the same 19 at 1440 in light; and
`state-*` for the collapsed sidebar, activity menu, phone drawer, command
palette and player dock. Looked at: every phone capture of the pages this
branch built, the tablet set for Home, desk, show and episode, the light set
for Home, desk and episode, and all `state-*`. Not every one of the 129 was
opened; the overflow report covers all of them for sideways scroll.

**By hand in the browser** (a scripted Chromium session, results read back)
- Ctrl+K: "overtime" returns The Overtime Show; "awaiting" returns the
  episode and Enter opens it; another account's rows never appear. Pass.
- `G` then `S` / `D` / `E` land on Shows, Editorial desk, Episodes. Pass.
- Theme toggle: sets `tm_theme`, the server's HTML already carries
  `data-theme="light"` on reload (so no flash), toggles back. Pass.
- Play from the Episodes list, navigate to Shows, then Home: still playing,
  position advancing (2.4s, 4.5s, 6.1s). Pass.
- Starting the episode page's own player pauses the dock. Pass. The action bar
  sits directly above the dock (775-836 and 836-900 of 900), no overlap.
- `/studio/create?show=<id>` opens on step 2, Topics, inside that show. Pass.
- `/studio?league=NFL`: failed cleanly at first (see bugs); passes after the fix.
- The seeded script-draft episode opens on the Script stage. Pass.

### 8b. Before the cloud run (owner's machine, no browser)

| Check | Result |
| --- | --- |
| `npx tsc --noEmit -p .` | clean (no output) |
| `testTopicFreshnessAutomation` | PASS |
| `testShowForgeDiscoverability` | 16 passed, 0 failed (was failing on `main`: it asserted the copy "Build a show", which `main` no longer has; the assertion now checks the "New show" action) |
| `testShowForgeCapabilities` | 10 passed, 0 failed |
| `testBusinessIntelligence` | 29 passed, 0 failed |
| `testHostStudioCapabilities` | 12 passed, 0 failed |
| `testProductionChain` | 14 passed, 0 failed |
| `testHonestControls` | 9 passed, 0 failed |

### 8c. Never run

| Check | Why |
| --- | --- |
| Live LLM / TTS / research | Needs provider credit. Not attempted, not faked. |
| `bash scripts/ci/run.sh full` | Not required for this change (see section 1). |
| axe in the light theme | Not done. |
| lint (`npm run lint`) on its own | Not run separately. |

---

## 9. Capability preservation

Nothing in `src/lib`, `prisma/`, the worker, the queue, prompts or providers
was changed. Every server action keeps its signature.

| Capability | Touched? | Where it is now |
| --- | --- | --- |
| Sports intelligence, take board | Moved | `/studio/desk` |
| Business research, dossiers, approval | Presentation added | Show page (unchanged) + desk |
| Topic lifecycle, freshness window | No | |
| Show configuration, Show Forge | No | Show page disclosure, `/studio/shows/new` |
| Host personality, voice design, provenance | Renamed only | Talent |
| TTS providers, model routing | No | |
| Script generation, fact-check | No | Episode, Script stage |
| Editorial gate, release gate, publish gate | No | Episode Overview and Release |
| Sound design, mix, line regeneration | No | Episode, Audio and mix |
| Continuity, listener learning | No | |
| Queue contracts, job logs | Read only | Home, activity menu |
| Auth, ownership | **Tightened** | Three reads now enforce it |
| Existing episodes, shows, RSS, audio URLs | No | |

---

## 10. Deploy and rollback

- No migration, no new environment variable, no worker change.
- Merging to `main` deploys web and worker automatically.
- After deploy, `/api/readiness` shows the commit.
- **Rollback:** revert the merge commit and let it deploy. Nothing to undo in
  the database. A `tm_theme` cookie left in a browser is ignored by the old
  code.
- One behaviour change users will notice immediately: `/studio` is Home, and
  the sports board is under "Editorial desk".

---

## 11. Decisions worth knowing

- **Charcoal is the default theme.** The brief asked for a production
  aesthetic; the light theme is one click away and remembered.
- **The briefing is a rule, not a model.** Same state, same advice, every
  word read from a row. An LLM-written briefing would be slower, cost money
  on every page view, and could say something untrue.
- **Home reads full progress for at most 8 in-flight episodes** (about ten
  queries each). Marked `ponytail:` in `productions.ts` with the upgrade
  path.
- **`/app/episodes` stays.** It is an owner-scoped listening list, and two
  specs that cannot be run here depend on it.
- **Competitive study was not done in a browser.** The structural choices
  (command palette and `G` chords, a persistent player dock, a list-plus-
  inspector research board, lifecycle stages as the episode's navigation)
  come from general knowledge of Linear, Spotify for Creators, Descript and
  NotebookLM, not from fresh inspection of them.
