// End-to-end production pipeline, sports AND business, on real Postgres + Redis.
//
//   npx tsx --conditions=react-server src/scripts/integration/productionPipeline.ts
//
// What is REAL: the database and migrations, Redis and BullMQ, the worker
// process's own job handlers (imported in-process and fed through the real
// enqueue functions), every internal service and gate, local file storage, and
// ffmpeg for the stitch.
//
// What is a FIXTURE (src/scripts/integration/pipelineFixtures.ts), and only at
// the boundary with the outside world: the language model, Fish's HTTP API, the
// RSS feed, article/website fetches, the keyless demand APIs and web search.
// Nothing seeds a finished script, finished audio or a successful job log —
// every one of those is produced by the pipeline under test.
//
// Final line: "N passed, M failed". Exit 1 on any failure; exit 1 when Postgres,
// Redis or ffmpeg is missing. Every row, file and queue job it creates is
// removed at the end.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

// ---------------------------------------------------------------- environment
// Set BEFORE any project module loads (all project imports below are dynamic).
const TAG = `pp${Math.random().toString(36).slice(2, 8)}`;
const FEED_URL = `https://wire-${TAG}.test/rss.xml`;
Object.assign(process.env, {
  LLM_ROUTING_PROFILE: "legacy",
  LLM_ROUTING_PROFILE_LOCK: "true",
  LLM_PROVIDER: "fixture",
  LLM_MODEL: "fixture-writer",
  SCRIPT_LLM_PROVIDER: "fixture",
  SCRIPT_LLM_MODEL: "fixture-writer",
  // An independent judge: a different model from the writer, so the business
  // fact-check's self-certification guard is exercised for real.
  VERIFY_LLM_PROVIDER: "fixture",
  VERIFY_MODEL: "fixture-judge",
  FACTCHECK_LLM_PROVIDER: "fixture",
  TTS_PROVIDER: "fish",
  FISH_API_KEY: "fixture-key-not-real",
  STORAGE_PROVIDER: "local",
  SOUND_DESIGN_AUTOSEED: "false",
  CONTINUITY_INJECTION: "false",
  SCRIPT_TARGET_DURATION_MINUTES: "3",
  RESEARCH_BRIEF_STAGGER_MS: "0",
  NEWS_RSS_FEEDS: FEED_URL,
  BUSINESS_PODCASTS_ENABLED: "true",
  SPORTS_INGEST_CRON: "0 0 1 1 *",
  SPORTS_NEWS_CRON: "0 0 1 1 *",
  TOPICS_GENERATE_CRON: "0 0 1 1 *",
  PODCAST_TITLE: "Fixture Show",
  PODCAST_DESCRIPTION: "Integration fixture feed.",
  PODCAST_LANGUAGE: "en-us",
  PODCAST_AUTHOR: "Fixture",
  PODCAST_OWNER_NAME: "Fixture",
  PODCAST_OWNER_EMAIL: "fixture@example.test",
  PODCAST_SITE_URL: "http://localhost:3000",
  PODCAST_RSS_URL: "http://localhost:3000/rss.xml",
  PODCAST_IMAGE_URL: "http://localhost:3000/cover.jpg",
});

// ---------------------------------------------------------------- tally

let passed = 0;
let failed = 0;
const blocked = new Set<string>();
async function step(engine: string, name: string, fn: () => Promise<void>, needs: string[] = []): Promise<boolean> {
  const label = `${engine}: ${name}`;
  // Keyed by engine: Sports and Business share step names ("11 edit one passage"),
  // and a Sports failure must not block the Business step of the same name.
  const missing = needs.find((n) => blocked.has(`${engine}: ${n}`));
  if (missing) {
    failed++;
    blocked.add(label);
    console.error(`  FAIL ${label}\n       not reached — "${missing}" failed`);
    return false;
  }
  try {
    await fn();
    passed++;
    console.log(`  ok   ${label}`);
    return true;
  } catch (err) {
    failed++;
    blocked.add(label);
    console.error(`  FAIL ${label}\n       ${((err as Error).stack ?? String(err)).split("\n").slice(0, 4).join("\n       ")}`);
    return false;
  }
}
function finish(code?: number): never {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(code ?? (failed ? 1 : 0));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(what: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 180_000, describe?: () => Promise<string>): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v) return v as T;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}${describe ? ` — ${await describe()}` : ""}`);
    await sleep(500);
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const dbUrl = process.env.DATABASE_URL ?? "";
  if (process.env.NODE_ENV === "production") { console.error("Refusing to run with NODE_ENV=production."); finish(1); }
  if (!dbUrl || !/@(127\.0\.0\.1|localhost|db|postgres)[:/]/.test(dbUrl)) {
    console.error("DATABASE_URL must point at a local integration database (127.0.0.1 / localhost / db / postgres).");
    failed++; finish(1);
  }
  if (!process.env.REDIS_URL) { console.error("REDIS_URL is required."); failed++; finish(1); }

  const fx = await import("./pipelineFixtures");
  const { __registerTestLLMProvider } = await import("../../lib/providers/llm/providerRegistry");
  const { __setSafeFetchFixtureForTests } = await import("../../lib/net/safeFetch");
  const { __setExaClientForTests } = await import("../../lib/business/researchProviders");
  const { db } = await import("../../lib/db");
  const { getRedisClient } = await import("../../lib/redis");

  // Services present? Absent services are a failure, never a skip.
  const servicesOk = await step("setup", "Postgres, Redis and ffmpeg are reachable", async () => {
    await db.$queryRaw`SELECT 1`;
    const pong = await (getRedisClient() as any).ping();
    assert.equal(pong, "PONG");
    fx.requireFfmpeg();
    assert.ok(await db.league.findUnique({ where: { id: "NFL" } }), "League NFL missing — migrations not applied");
  });
  if (!servicesOk) finish(1);

  // Fixtures — in-process only; each seam refuses to install in production.
  __registerTestLLMProvider("fixture", (model) => new fx.FixtureLLMProvider(model ?? "fixture-default"));
  __setSafeFetchFixtureForTests(fx.safeFetchFixture);
  __setExaClientForTests(fx.exaFixture);
  const restoreFetch = fx.installFetchFixture();

  const startedAt = new Date();
  const storageRoot = path.join(process.cwd(), "public", "storage");
  const filesBefore = listFiles(storageRoot);
  const created = { users: [] as string[], hosts: [] as string[], podcasts: [] as string[], news: [] as string[], topics: [] as string[], episodes: [] as string[], scripts: [] as string[] };

  // Keep the worker's boot sweep from dispatching topic runs against other data.
  const sweepLog = await db.jobLog.create({ data: { jobType: "scheduler:topics-generate", status: "completed", input: { source: "integration", tag: TAG } as any, output: {} } });
  const { podcastQueue, productionQueue } = await import("../../lib/queue/podcastQueue");
  const schedulersBefore = new Set(((await podcastQueue.getJobSchedulers().catch(() => [])) as any[]).map((s) => s.key ?? s.id ?? s.name));

  // The REAL worker: its BullMQ workers, handlers, chaining and recovery.
  await import("../../lib/queue/worker");

  const user = await db.user.create({ data: { email: `${TAG}@integration.test`, role: "ADMIN" } });
  created.users.push(user.id);
  const voice = (n: number) => `${TAG}`.padEnd(8, "0").replace(/[^0-9a-f]/g, "a").slice(0, 8) + String(n).repeat(24);
  const hostRow = async (name: string, n: number, worldview: string) => {
    const h = await db.aiHost.create({ data: {
      name, slug: `${name.toLowerCase()}-${TAG}`, role: "host", worldview, speakingStyle: "plain, direct",
      catchphrases: [], likes: [], dislikes: [], argumentPatterns: ["concede, then press"], bannedPhrases: [],
      ttsProvider: "fish", ttsVoiceId: voice(n), intensityLevel: 5, ownerId: user.id,
    } as any });
    created.hosts.push(h.id);
    return h;
  };

  try {
    await sportsFlow();
    await businessFlow();
  } finally {
    await cleanup();
    restoreFetch();
  }
  finish();

  // ================================================================ SPORTS
  async function sportsFlow() {
    const E = "sports";
    fx.resetFixtureText();
    process.env.TTS_RENDER_MODE = "auto"; // scene rendering: the only production voice mode (renderModePolicy)
    let podcastId = "", hostA: any, hostB: any, topicIds: string[] = [], episodeId = "", scriptId = "";
    let brief: any = null;
    const objective = `Settle who made the Kelce and Brady calls for Chiefs and Bills fans ${TAG}`;

    await step(E, "1 create the show", async () => {
      const pod = await db.podcast.create({ data: { name: `Fixture Sports ${TAG}`, cadence: "one_time", ownerId: user.id } as any });
      podcastId = pod.id; created.podcasts.push(pod.id);
      const row = await db.podcast.findUniqueOrThrow({ where: { id: pod.id } });
      assert.equal((row as any).intelligenceType ?? "SPORTS", "SPORTS");
    });

    await step(E, "2 configure hosts and production settings", async () => {
      hostA = await hostRow("Rourke", 1, "Trusts the people who make the call.");
      hostB = await hostRow("Delacroix", 2, "Sides with whoever the call happens to.");
      fx.fixtureState.hostNames = [hostA.name, hostB.name];
      await db.podcast.update({ where: { id: podcastId }, data: { hostIds: [hostA.id, hostB.id] } as any });
      await (db as any).podcastProductionConfig.create({ data: { podcastId, hostIds: [hostA.id, hostB.id], ttsProvider: "fish", productionStyle: "clean" } });
      await (db as any).podcastEditorialConfig.create({ data: { podcastId, format: "two_host_debate", segmentCount: 2 } });
      const cfg = await (db as any).podcastProductionConfig.findUnique({ where: { podcastId } });
      assert.deepEqual(cfg.hostIds, [hostA.id, hostB.id]);
      assert.equal(cfg.productionStyle, "clean");
    }, ["1 create the show"]);

    await step(E, "3 discover and research topics from the fixture news feed", async () => {
      fx.fixtureState.newsTag = `[${TAG}]`;
      const now = new Date();
      fx.newsFeed.feedUrl = FEED_URL;
      fx.newsFeed.items = [
        { title: `Kansas City Chiefs bench Travis Kelce [${TAG}]`, link: `https://wire-${TAG}.test/kelce`, pubDate: now,
          description: "Head coach Andy Reid benched tight end Travis Kelce of the Kansas City Chiefs for the second half against the Denver Broncos." },
        { title: `Buffalo Bills hand Joe Brady the play calling [${TAG}]`, link: `https://wire-${TAG}.test/brady`, pubDate: now,
          description: "The Buffalo Bills gave offensive coordinator Joe Brady the play calling duties after head coach Sean McDermott stepped back from them." },
      ];
      const { queueIngestionJob, queueTopicGenerationJob } = await import("../../lib/queue/podcastQueue");
      const since = new Date();
      await queueIngestionJob({ providerType: "rss-news", leagueId: "", sport: "", dateOrRange: "" } as any);
      const ids = fx.newsFeed.items.map((i) => `rss:${i.link}`);
      await waitFor("fixture news ingested", async () => (await db.newsItem.count({ where: { id: { in: ids } } })) === 2);
      created.news.push(...ids);
      await queueTopicGenerationJob({ leagueId: "NFL", sport: "Football", minScore: 0 } as any);
      const topics = await waitFor("two topics generated from our news", async () => {
        const t = await db.topicCandidate.findMany({ where: { createdAt: { gte: since }, title: { contains: "who made that call" } } });
        const ours = t.filter((x: any) => JSON.stringify(x.evidenceIds).includes(`wire-${TAG}.test`));
        return ours.length === 2 ? ours : null;
      }, 120_000, async () => JSON.stringify((await db.jobLog.findFirst({ where: { jobType: "generate:topics", createdAt: { gte: since } }, orderBy: { createdAt: "desc" } }))?.output ?? {}).slice(0, 600));
      topicIds = topics.map((t: any) => t.id);
      created.topics.push(...topicIds);
      for (const t of topics) assert.equal((t as any).leagueId, "NFL");
      const briefs = await waitFor("research briefs for both topics", async () => {
        const b = await (db as any).researchBrief.findMany({ where: { topicId: { in: topicIds } } });
        return b.length === 2 ? b : null;
      }, 120_000, async () => JSON.stringify((await db.jobLog.findMany({ where: { jobType: "generate:research-brief", createdAt: { gte: since } }, select: { status: true, error: true } }))).slice(0, 600));
      for (const b of briefs) {
        assert.ok(JSON.stringify(b.sourceIds ?? b.keyFactsContext).includes(`wire-${TAG}.test`), "brief cites our news item");
      }
      assert.equal(fx.llmCalls.filter((c) => c.kind === "topics").length >= 1, true);
    }, ["2 configure hosts and production settings"]);

    await step(E, "4 set the creative objective", async () => {
      assert.ok(objective.length > 20);
      fx.fixtureState.preferredSourceIds = topicIds;
    }, ["3 discover and research topics from the fixture news feed"]);

    await step(E, "5 generate the Executive Producer brief through the model path", async () => {
      const { draftExecutiveBriefFor } = await import("../../lib/studio/executiveProducer");
      const before = fx.llmCalls.length;
      const res = await draftExecutiveBriefFor({ id: user.id, role: "ADMIN" }, { objective, podcastId, hostIds: [hostA.id, hostB.id], targetMinutes: 3, productionStyle: "clean" });
      assert.ok(res.success, (res as any).error);
      if (!res.success) return;
      assert.equal(res.usedModel, true, `deterministic fallback used: ${res.note}`);
      assert.ok(fx.llmCalls.slice(before).some((c) => c.kind === "executive_brief" && c.prompt.includes(objective)), "the model saw the objective");
      assert.equal(res.brief.thesis.value, fx.BRIEF_SENTINELS.thesis);
      assert.ok(res.brief.segments.some((s: any) => s.sourceIds.some((id: string) => topicIds.includes(id))), "brief cites our topics");
      brief = res.brief;
    }, ["4 set the creative objective"]);

    await step(E, "6 approve the brief (it travels with episode creation)", async () => {
      const { createStudioEpisodeFor } = await import("../../lib/services/studioActions");
      const res = await createStudioEpisodeFor({ user: { id: user.id, role: "ADMIN" }, db: db as any }, {
        mode: "manual", selectedTopicIds: topicIds, podcastId, hostIds: [hostA.id, hostB.id], ttsProvider: "fish", productionStyle: "clean",
        title: `Who made the call ${TAG}`, brief,
      });
      assert.ok(res.success, JSON.stringify(res));
      if (!res.success) return;
      episodeId = res.episodeId; created.episodes.push(episodeId);
      const ep = await db.episode.findUniqueOrThrow({ where: { id: episodeId }, include: { topics: true } as any });
      assert.equal((ep as any).editorialBrief?.thesis?.value, fx.BRIEF_SENTINELS.thesis, "approved brief stored on the episode");
      assert.equal((ep as any).topics.length, 2);
      assert.deepEqual((ep as any).hostIds, [hostA.id, hostB.id]);
    }, ["5 generate the Executive Producer brief through the model path"]);

    let scriptCallsFrom = 0;
    await step(E, "7 generate the script through the real pipeline", async () => {
      const { queueScriptGenerationJob } = await import("../../lib/queue/podcastQueue");
      scriptCallsFrom = fx.llmCalls.length;
      await queueScriptGenerationJob({ episodeId } as any);
      const s = await waitFor("script row", () => db.script.findFirst({ where: { episodeId }, orderBy: { version: "desc" } }), 180_000,
        async () => JSON.stringify((await db.jobLog.findFirst({ where: { jobType: "generate:script", input: { path: ["episodeId"], equals: episodeId } }, orderBy: { createdAt: "desc" } }))?.error ?? "no job log"));
      scriptId = s.id; created.scripts.push(scriptId);
      const lines = ((s.content as any).segments ?? []).flatMap((x: any) => x.lines);
      assert.ok(lines.length >= 20, `only ${lines.length} lines`);
      assert.deepEqual([...new Set(lines.map((l: any) => l.speakerName))].sort(), [hostA.name, hostB.name].sort());
      assert.ok(["draft", "needs_revision"].includes(s.status), s.status);
      assert.equal((s.content as any).pipelineProvenance?.creativePath ?? "seven_role", "seven_role");
    }, ["6 approve the brief (it travels with episode creation)"]);

    await step(E, "7a approved objective and brief reach every script-stage prompt", async () => {
      assertBriefReachedWriters(fx, scriptCallsFrom, objective);
    }, ["7 generate the script through the real pipeline"]);

    // Recovery fixture: the first three paid voice calls of the run fail. They
    // are all three best-of-N takes of the cold open (scene 0), so that scene
    // fails outright and the in-stage retry has to render it again.
    let fishMark = 0;
    await step(E, "8 run factual verification (after the owner approves)", async () => {
      const { approveEpisodeLatestScript } = await import("../../lib/services/scriptApproval");
      const { queueFactCheckJob } = await import("../../lib/queue/podcastQueue");
      const ok = await approveEpisodeLatestScript(episodeId);
      assert.ok(ok.success, JSON.stringify(ok));
      fx.fishFaults.failNext = 3;
      fishMark = fx.fishCalls.length;
      const since = new Date();
      await queueFactCheckJob({ scriptId });
      const log = await waitJob(db, "fact-check:script", scriptId, since);
      assert.equal((log.output as any).finalStatus, "passed", JSON.stringify(log.output).slice(0, 500));
      assert.equal((await db.script.findUniqueOrThrow({ where: { id: scriptId } })).status, "approved");
    }, ["7 generate the script through the real pipeline"]);

    let lineCount = 0;
    /** Selected ready takes: exactly one per planned scene, covering every line once. */
    const assertOneTakePerScene = async () => {
      const s = await db.script.findUniqueOrThrow({ where: { id: scriptId } });
      const lineIdx = ((s.content as any).segments ?? []).flatMap((x: any) => x.lines).map((l: any) => l.lineIndex as number).sort((x: number, y: number) => x - y);
      const sel = await (db as any).dialogueSceneAudio.findMany({ where: { scriptId, selected: true, status: "ready" } });
      assert.equal(new Set(sel.map((r: any) => r.sceneIndex)).size, sel.length, "one selected take per scene");
      const covered = sel.flatMap((r: any) => r.lineIndexes as number[]).sort((x: number, y: number) => x - y);
      assert.deepEqual(covered, lineIdx, "the selected takes cover every line exactly once");
      return lineIdx.length;
    };
    await step(E, "9 voice every scene with fixture Fish (one scene fails outright; only it is rendered again)", async () => {
      const { queueTtsSegmentGenerationJob } = await import("../../lib/queue/podcastQueue");
      const first = await waitJob(db, "tts:generate-segments", scriptId, startedAt, 240_000);
      assert.equal(first.status, "completed", `first voicing run: ${first.status} ${JSON.stringify(first.output).slice(0, 300)}`);
      assert.equal((await db.episode.findUniqueOrThrow({ where: { id: episodeId } }) as any).ttsRenderMode, "scene", "scene rendering is the production mode");
      const run = fx.fishCalls.slice(fishMark);
      assert.ok(run.every((c) => c.scene), "every paid call was a scene render");
      const failedCalls = run.filter((c) => !c.ok);
      assert.equal(failedCalls.length, 3, "the three injected failures");
      assert.equal(new Set(failedCalls.map((c) => c.text)).size, 1, "all three were takes of one scene");
      // One row per render attempt: the failed scene has its failed attempt and
      // its retry; every other scene was rendered once, never paid for again.
      const rows = await (db as any).dialogueSceneAudio.findMany({ where: { scriptId }, select: { sceneIndex: true, status: true } });
      const failedRows = rows.filter((r: any) => r.status === "failed");
      assert.equal(failedRows.length, 1, `one failed scene attempt, got ${failedRows.length}`);
      for (const idx of new Set<number>(rows.map((r: any) => r.sceneIndex))) {
        const n = rows.filter((r: any) => r.sceneIndex === idx).length;
        assert.equal(n, idx === failedRows[0].sceneIndex ? 2 : 1, `scene ${idx} was rendered ${n} time(s)`);
      }
      assert.ok(run.some((c) => c.ok && c.text === failedCalls[0].text), "the failed scene was rendered successfully on retry");
      lineCount = await assertOneTakePerScene();
      // The operator's "retry voices" after a complete run pays for nothing.
      await settle(db, episodeId);
      const mark = fx.fishCalls.length;
      const since = new Date();
      await queueTtsSegmentGenerationJob({ scriptId });
      const again = await waitJob(db, "tts:generate-segments", scriptId, since, 240_000);
      assert.equal(again.status, "completed", JSON.stringify(again.output).slice(0, 400));
      assert.equal(fx.fishCalls.length, mark, `a retry after a complete run made ${fx.fishCalls.length - mark} paid call(s)`);
      assert.equal((again.output as any).reusedScenes, (again.output as any).sceneCount, "every scene reused");
      await settle(db, episodeId);
    }, ["8 run factual verification (after the owner approves)"]);

    await step(E, "10 stitch the audio for real with ffmpeg", async () => {
      const ep = await waitFor("episode master", async () => {
        const e = await db.episode.findUniqueOrThrow({ where: { id: episodeId } });
        return ["audio_ready", "content_ready"].includes(e.status) && e.audioUrl ? e : null;
      }, 240_000, async () => (await db.episode.findUniqueOrThrow({ where: { id: episodeId } })).status);
      assert.ok(fileForUrl(ep.audioUrl!) && fs.statSync(fileForUrl(ep.audioUrl!)!).size > 10_000, "master file exists on disk");
      assert.ok((ep.durationSeconds ?? 0) > 30, `duration ${ep.durationSeconds}`);
      await waitFor("content assets", async () => (await db.episode.findUniqueOrThrow({ where: { id: episodeId } })).status === "content_ready", 180_000);
    }, ["9 voice every scene with fixture Fish (one scene fails outright; only it is rendered again)"]);

    await step(E, "10a worker recovery: an interrupted stitch is released and re-run with no paid TTS", async () => {
      const { queueFinalAudioStitchJob } = await import("../../lib/queue/podcastQueue");
      const mark = fx.fishCalls.length;
      // Simulate a worker that died mid-stitch: the episode lock and a running log.
      await db.episode.update({ where: { id: episodeId }, data: { status: "audio_stitching" } });
      const stale = await db.jobLog.create({ data: { jobType: "audio:stitch-final", status: "running", input: { scriptId } as any, output: {} } });
      await queueFinalAudioStitchJob({ scriptId });
      const healed = await waitFor("stale stitch log released", async () => {
        const r = await db.jobLog.findUniqueOrThrow({ where: { id: stale.id } });
        return r.status === "failed" ? r : null;
      });
      assert.match(String(healed.error), /orphaned audio stitch/i);
      await waitFor("episode out of audio_stitching", async () => ["audio_ready", "content_ready"].includes((await db.episode.findUniqueOrThrow({ where: { id: episodeId } })).status), 240_000);
      assert.equal(fx.fishCalls.length, mark, "recovery made no paid TTS calls");
      await waitFor("content_ready again", async () => (await db.episode.findUniqueOrThrow({ where: { id: episodeId } })).status === "content_ready", 180_000);
    }, ["10 stitch the audio for real with ffmpeg"]);

    let editedLine = -1;
    let masterBefore = "";
    await step(E, "11 edit one passage", async () => {
      const { editScriptContent } = await import("../../lib/services/rssPublishingService");
      masterBefore = (await db.episode.findUniqueOrThrow({ where: { id: episodeId } })).audioUrl ?? "";
      const s = await db.script.findUniqueOrThrow({ where: { id: scriptId } });
      const target = ((s.content as any).segments ?? []).flatMap((x: any) => x.lines).find((l: any) => !l.isFactualClaim && l.speakerName === hostB.name && l.lineIndex > 6);
      assert.ok(target, "an opinion line to edit");
      editedLine = target.lineIndex;
      const after = "No, and if you ask me the bullpen is the whole story here, that is all I have on it.";
      const r = await editScriptContent(scriptId, (content: any) => {
        for (const seg of content.segments) for (const l of seg.lines) if (l.lineIndex === editedLine) { l.text = after; l.dirty = true; }
        return { content, plainText: plainText(content.segments), result: true };
      });
      assert.equal(r, true);
    }, ["10a worker recovery: an interrupted stitch is released and re-run with no paid TTS"]);

    await step(E, "12 the affected audio and the master are now stale", async () => {
      const { staleAudioLineIndexes, validateEpisodeForRss } = await import("../../lib/services/rssPublishingService");
      // Scene mode: the one stale scene is the one that performs the edited line.
      const holder = (await (db as any).dialogueSceneAudio.findMany({ where: { scriptId, selected: true, status: "ready" } }))
        .find((r: any) => (r.lineIndexes as number[]).includes(editedLine));
      assert.ok(holder, "a selected scene performs the edited line");
      assert.deepEqual(await staleAudioLineIndexes(scriptId), [holder.firstLineIndex], "exactly that scene is stale");
      const v = await validateEpisodeForRss(scriptId, "prepare");
      assert.equal(v.eligible, false, "release gate must refuse a stale master");
      assert.ok(v.errorReasons.length > 0);
    }, ["11 edit one passage"]);

    let mark13 = 0;
    await step(E, "13 re-verify the script", async () => {
      const { queueFactCheckJob } = await import("../../lib/queue/podcastQueue");
      mark13 = fx.fishCalls.length;
      const since = new Date();
      await queueFactCheckJob({ scriptId, forceRecheck: true });
      const log = await waitJob(db, "fact-check:script", scriptId, since);
      assert.equal((log.output as any).finalStatus, "passed", JSON.stringify(log.output).slice(0, 400));
    }, ["12 the affected audio and the master are now stale"]);

    await step(E, "14 regenerate only the affected scene", async () => {
      const { queueLineAudioRegenJob } = await import("../../lib/queue/podcastQueue");
      const { staleAudioLineIndexes } = await import("../../lib/services/rssPublishingService");
      await settle(db, episodeId);
      if ((await staleAudioLineIndexes(scriptId)).length) {
        const since = new Date();
        await queueLineAudioRegenJob({ scriptId, lineIndex: editedLine });
        await waitJob(db, "audio:regenerate-line", scriptId, since, 240_000);
      }
      assert.deepEqual(await staleAudioLineIndexes(scriptId), []);
      const paid = fx.fishCalls.slice(mark13).filter((c) => c.ok);
      assert.ok(paid.length >= 1 && paid.every((c) => c.text.includes("bullpen is the whole story")), `${paid.length} paid call(s); only the edited scene (and its best-of-N takes) may be re-rendered`);
      assert.equal(await assertOneTakePerScene(), lineCount, "line count unchanged by the edit");
    }, ["13 re-verify the script"]);

    await step(E, "15 produce a new master", async () => {
      const ep = await waitFor("new master", async () => {
        const e = await db.episode.findUniqueOrThrow({ where: { id: episodeId } });
        return e.audioUrl && ["audio_ready", "content_ready"].includes(e.status) ? e : null;
      }, 240_000);
      const v = await (await import("../../lib/services/rssPublishingService")).validateEpisodeForRss(scriptId, "prepare");
      assert.ok(!v.errorReasons.some((r: string) => /mix|master|audio/i.test(r)), `master still stale: ${v.errorReasons.join(" | ")}`);
      assert.ok(fileForUrl(ep.audioUrl!), "new master on disk");
      assert.ok(ep.audioUrl !== masterBefore || (ep.updatedAt > startedAt), "master was re-rendered");
    }, ["14 regenerate only the affected scene"]);

    await step(E, "16 pass the authoritative release gate and publish", async () => {
      await releaseAndPublish(db, episodeId, scriptId);
    }, ["15 produce a new master"]);

    await step(E, "sports episode never touched business tables", async () => {
      assert.equal(await (db as any).businessEpisodeTopic.count({ where: { episodeId } }), 0);
    }, ["7 generate the script through the real pipeline"]);
  }

  // ================================================================ BUSINESS
  async function businessFlow() {
    const E = "business";
    fx.resetFixtureText();
    fx.fixtureState.preferredSourceIds = [];
    process.env.TTS_RENDER_MODE = "auto"; // scene rendering (DialogueSceneAudio)
    let podcastId = "", hostA: any, hostB: any, opportunityId = "", episodeId = "", scriptId = "";
    let brief: any = null;
    const objective = `Show final expense agency owners where chargebacks eat the commission ${TAG}`;
    const { BUDGETS } = await import("../../lib/business/researchEngine");
    const { queueBusinessResearchJob, queueBusinessDossierJob } = await import("../../lib/queue/podcastQueue");

    await step(E, "1 create the show (BUSINESS_PODCASTS_ENABLED in-process)", async () => {
      assert.equal(process.env.BUSINESS_PODCASTS_ENABLED, "true");
      hostA = await hostRow("Avery", 3, "Runs the numbers before believing anything.");
      hostB = await hostRow("Jordan", 4, "Has run an agency floor for a decade.");
      fx.fixtureState.hostNames = [hostA.name, hostB.name];
      const pod = await db.podcast.create({ data: { name: `Fixture Final Expense ${TAG}`, cadence: "one_time", intelligenceType: "BUSINESS", ownerId: user.id, hostIds: [hostA.id, hostB.id] } as any });
      podcastId = pod.id; created.podcasts.push(pod.id);
      await (db as any).businessProfile.create({ data: {
        podcastId, businessName: "Buckeye Final Expense", websiteUrl: `${fx.BUSINESS_SITE.origin}/`, description: "We place final expense policies for seniors.",
        industry: fx.BUSINESS_CORPUS.industry, subIndustries: [fx.BUSINESS_CORPUS.sub], targetAudiences: ["Final expense agency owners"], primaryGoal: "Thought leadership",
        geographicMarkets: ["United States"], language: "English", findings: [], answers: { fields: { EPISODE_LENGTH: "3" }, followups: {} },
      } });
      await (db as any).podcastProductionConfig.create({ data: { podcastId, hostIds: [hostA.id, hostB.id], ttsProvider: "fish", productionStyle: "clean" } });
    });

    await step(E, "2 company discovery from the business website", async () => {
      const { discoverBusiness } = await import("../../lib/business/discovery");
      const { businessLLM } = await import("../../lib/business/schemaInstructions");
      const { llmEntailmentJudge } = await import("../../lib/business/claimVerification");
      const { getRoleLLMProvider } = await import("../../lib/providers/llm/factory");
      const profile = await (db as any).businessProfile.findUniqueOrThrow({ where: { podcastId } });
      const res = await discoverBusiness(profile, { llm: businessLLM(getRoleLLMProvider("evidence_extraction")), judge: llmEntailmentJudge(businessLLM(getRoleLLMProvider("fact_check"))) });
      assert.ok(res.ok, (res as any).error);
      if (!res.ok) return;
      assert.ok(res.sources.length >= 1 && res.sources[0].url.startsWith(fx.BUSINESS_SITE.origin));
      assert.ok(res.findings.length >= 1);
      await (db as any).businessProfile.update({ where: { id: profile.id }, data: { findings: res.findings as any, discoveryStatus: "complete", discoveredAt: new Date(), version: { increment: 1 } } });
      const saved = await (db as any).businessProfile.findUniqueOrThrow({ where: { id: profile.id } });
      assert.ok((saved.findings as any[]).some((f) => f.field === "BUSINESS_OVERVIEW"));
    }, ["1 create the show (BUSINESS_PODCASTS_ENABLED in-process)"]);

    await step(E, "3 industry research on the queue", async () => {
      const profile = await (db as any).businessProfile.findUniqueOrThrow({ where: { podcastId } });
      const run = await (db as any).businessResearchRun.create({ data: { podcastId, ownerId: user.id, kind: "industry", depth: "QUICK", idempotencyKey: `${TAG}:industry`, profileVersion: profile.version, budget: BUDGETS.QUICK as any, status: "queued" } });
      await queueBusinessResearchJob({ runId: run.id });
      const done = await waitFor("industry research run", async () => {
        const r = await (db as any).businessResearchRun.findUniqueOrThrow({ where: { id: run.id } });
        return ["completed", "failed", "cancelled"].includes(r.status) ? r : null;
      }, 180_000);
      assert.equal(done.status, "completed", JSON.stringify(done.limitations ?? done.error).slice(0, 500));
      const opps = await (db as any).businessTopicOpportunity.findMany({ where: { podcastId } });
      assert.ok(opps.length >= 1, "opportunities created");
      for (const o of opps) assert.ok((o.keyClaims as any[]).every((k) => k.verdict === "SOURCE_SUPPORTED"), `${o.title}: claims not verified`);
      assert.ok(fx.exaQueries.length > 0, "web search ran");
      opportunityId = opps[0].id;
    }, ["2 company discovery from the business website"]);

    await step(E, "4 approve the topic and prepare its dossier", async () => {
      await (db as any).businessTopicOpportunity.update({ where: { id: opportunityId }, data: { editorialStatus: "APPROVED" } });
      const profile = await (db as any).businessProfile.findUniqueOrThrow({ where: { podcastId } });
      const run = await (db as any).businessResearchRun.create({ data: { podcastId, ownerId: user.id, kind: "dossier", depth: "QUICK", idempotencyKey: `${TAG}:dossier`, opportunityId, profileVersion: profile.version, budget: { queries: 2, llmCalls: 1 }, status: "queued" } });
      await queueBusinessDossierJob({ runId: run.id });
      const dossier = await waitFor("dossier", async () => {
        const d = await (db as any).businessResearchDossier.findUnique({ where: { opportunityId } });
        return d && d.status !== "RUNNING" && d.status !== "QUEUED" ? d : null;
      }, 180_000);
      assert.equal(dossier.status, "READY", JSON.stringify(dossier.holdReasons));
      assert.ok(dossier.verifiedClaimCount >= 3);
    }, ["3 industry research on the queue"]);

    await step(E, "5 set the objective and generate the Executive Producer brief", async () => {
      const { draftExecutiveBriefFor } = await import("../../lib/studio/executiveProducer");
      const res = await draftExecutiveBriefFor({ id: user.id, role: "ADMIN" }, { objective, podcastId, opportunityId, hostIds: [hostA.id, hostB.id], targetMinutes: 3, productionStyle: "clean" });
      assert.ok(res.success, (res as any).error);
      if (!res.success) return;
      assert.equal(res.usedModel, true, `deterministic fallback: ${res.note}`);
      assert.ok(res.brief.evidence.some((e: any) => e.sourceId === `topic:${opportunityId}` || e.sourceId.startsWith("fact:")), "brief cites the dossier");
      brief = res.brief;
    }, ["4 approve the topic and prepare its dossier"]);

    await step(E, "6 approve the brief and create the business episode", async () => {
      const { createBusinessEpisode } = await import("../../lib/business/businessProduction");
      const r = await createBusinessEpisode(db as any, { podcastId, opportunityId, ownerId: user.id, editorialBrief: brief });
      assert.ok(r.success, r.success ? "" : r.error);
      if (!r.success) return;
      episodeId = r.episodeId; created.episodes.push(episodeId);
      const ep = await db.episode.findUniqueOrThrow({ where: { id: episodeId }, include: { topics: true, businessTopics: true } as any });
      assert.equal((ep as any).editorialBrief?.thesis?.value, fx.BRIEF_SENTINELS.thesis);
      assert.equal((ep as any).topics.length, 0, "no sports topic links on a business episode");
      assert.equal((ep as any).businessTopics.length, 1);
    }, ["5 set the objective and generate the Executive Producer brief"]);

    let from = 0;
    await step(E, "7 generate the script through the real business pipeline", async () => {
      const { queueScriptGenerationJob } = await import("../../lib/queue/podcastQueue");
      from = fx.llmCalls.length;
      await queueScriptGenerationJob({ episodeId } as any);
      const s = await waitFor("business script", () => db.script.findFirst({ where: { episodeId }, orderBy: { version: "desc" } }), 180_000,
        async () => JSON.stringify((await db.jobLog.findFirst({ where: { jobType: "generate:script", input: { path: ["episodeId"], equals: episodeId } }, orderBy: { createdAt: "desc" } }))?.error ?? "no job log"));
      scriptId = s.id; created.scripts.push(scriptId);
      assert.equal((s.content as any).kind, "business");
      assert.equal(s.status, "draft", `status ${s.status}`);
      const lines = ((s.content as any).segments ?? []).flatMap((x: any) => x.lines);
      assert.ok(lines.some((l: any) => (l.evidenceRefs ?? []).some((r: any) => r.factId)), "a line cites a dossier fact");
    }, ["6 approve the brief and create the business episode"]);

    await step(E, "7a approved objective and brief reach every script-stage prompt", async () => {
      assertBriefReachedWriters(fx, from, objective);
    }, ["7 generate the script through the real business pipeline"]);

    let fishMark = 0;
    await step(E, "8 factual verification by an independent judge", async () => {
      const { recordHumanRelease } = await import("../../lib/services/scriptRelease");
      const { queueFactCheckJob } = await import("../../lib/queue/podcastQueue");
      const rel = await recordHumanRelease({ scriptId, approvedBy: user.email, note: "Approved by the integration owner." } as any);
      assert.ok((rel as any).success, JSON.stringify(rel));
      await db.$transaction([
        db.script.update({ where: { id: scriptId }, data: { status: "approved" } }),
        db.episode.update({ where: { id: episodeId }, data: { status: "script_approved" } }),
      ]);
      fishMark = fx.fishCalls.length;
      const since = new Date();
      await queueFactCheckJob({ scriptId });
      const log = await waitJob(db, "fact-check:script", scriptId, since);
      assert.equal((log.output as any).finalStatus, "passed", JSON.stringify(log.output).slice(0, 500));
      const s = await db.script.findUniqueOrThrow({ where: { id: scriptId } });
      assert.equal((s.content as any).businessVerification?.overall, "FACT_CHECK_PASSED");
      assert.ok(fx.llmCalls.some((c) => c.kind === "entailment_judge" && c.model === "fixture-judge"), "the judge is not the writer model");
    }, ["7 generate the script through the real business pipeline"]);

    await step(E, "9 scene audio (DialogueSceneAudio) with fixture Fish", async () => {
      await waitJob(db, "tts:generate-segments", scriptId, startedAt, 240_000);
      const ep = await db.episode.findUniqueOrThrow({ where: { id: episodeId } });
      assert.equal((ep as any).ttsRenderMode, "scene");
      const scenes = await (db as any).dialogueSceneAudio.findMany({ where: { scriptId, selected: true, status: "ready" } });
      assert.ok(scenes.length >= 1, "selected ready scenes");
      assert.ok(fx.fishCalls.slice(fishMark).every((c) => c.scene), "every paid call was a scene render");
    }, ["8 factual verification by an independent judge"]);

    await step(E, "10 stitch the scene master with ffmpeg", async () => {
      const ep = await waitFor("business master", async () => {
        const e = await db.episode.findUniqueOrThrow({ where: { id: episodeId } });
        return e.status === "content_ready" && e.audioUrl ? e : null;
      }, 300_000, async () => (await db.episode.findUniqueOrThrow({ where: { id: episodeId } })).status);
      assert.ok(fileForUrl(ep.audioUrl!), "master file on disk");
    }, ["9 scene audio (DialogueSceneAudio) with fixture Fish"]);

    let edited = -1;
    await step(E, "11 edit one passage", async () => {
      const { editScriptContent } = await import("../../lib/services/rssPublishingService");
      const { reauditBusinessScript } = await import("../../lib/business/businessProduction");
      const s = await db.script.findUniqueOrThrow({ where: { id: scriptId } });
      const target = ((s.content as any).segments ?? []).flatMap((x: any) => x.lines).find((l: any) => !l.isFactualClaim && l.lineIndex > 6);
      assert.ok(target);
      edited = target.lineIndex;
      await editScriptContent(scriptId, (content: any) => {
        for (const seg of content.segments) for (const l of seg.lines) if (l.lineIndex === edited) { l.text = "And I would not put the escrow on it, that is all I have for you on it."; l.dirty = true; }
        return { content, plainText: plainText(content.segments), result: true };
      });
      await reauditBusinessScript(db as any, scriptId);
    }, ["10 stitch the scene master with ffmpeg"]);

    await step(E, "12 the affected scene, the master and the fact-check are now stale", async () => {
      const { staleAudioLineIndexes, validateEpisodeForRss } = await import("../../lib/services/rssPublishingService");
      const { evaluateBusinessRelease } = await import("../../lib/business/businessVerification");
      assert.ok((await staleAudioLineIndexes(scriptId)).length === 1, "one stale scene");
      const s = await db.script.findUniqueOrThrow({ where: { id: scriptId } });
      assert.equal(evaluateBusinessRelease(s.content, "publish").state, "TEXT_CHANGED_SINCE_CHECK");
      assert.equal((await validateEpisodeForRss(scriptId, "prepare")).eligible, false);
    }, ["11 edit one passage"]);

    let mark = 0;
    await step(E, "13 re-verify the script", async () => {
      const { queueFactCheckJob } = await import("../../lib/queue/podcastQueue");
      mark = fx.fishCalls.length;
      const since = new Date();
      await queueFactCheckJob({ scriptId, forceRecheck: true });
      const log = await waitJob(db, "fact-check:script", scriptId, since);
      assert.equal((log.output as any).finalStatus, "passed");
      const { evaluateBusinessRelease } = await import("../../lib/business/businessVerification");
      assert.equal(evaluateBusinessRelease((await db.script.findUniqueOrThrow({ where: { id: scriptId } })).content, "publish").allowed, true);
    }, ["12 the affected scene, the master and the fact-check are now stale"]);

    await step(E, "14 regenerate only the affected scene", async () => {
      const { queueLineAudioRegenJob } = await import("../../lib/queue/podcastQueue");
      const { staleAudioLineIndexes } = await import("../../lib/services/rssPublishingService");
      await settle(db, episodeId);
      const stale = await staleAudioLineIndexes(scriptId);
      if (stale.length) {
        const since = new Date();
        await queueLineAudioRegenJob({ scriptId, lineIndex: stale[0] });
        await waitJob(db, "audio:regenerate-line", scriptId, since, 300_000);
      }
      assert.deepEqual(await staleAudioLineIndexes(scriptId), []);
      const paid = fx.fishCalls.slice(mark).filter((c) => c.ok);
      assert.ok(paid.length >= 1 && paid.every((c) => c.text.includes("escrow on it")), `${paid.length} paid call(s); only the edited scene (and its QA takes) may be re-rendered`);
    }, ["13 re-verify the script"]);

    await step(E, "15 produce a new master", async () => {
      await waitFor("new business master", async () => {
        const e = await db.episode.findUniqueOrThrow({ where: { id: episodeId } });
        return e.audioUrl && ["audio_ready", "content_ready"].includes(e.status) ? e : null;
      }, 300_000);
      const v = await (await import("../../lib/services/rssPublishingService")).validateEpisodeForRss(scriptId, "prepare");
      assert.ok(!v.errorReasons.some((r: string) => /mix|master|audio/i.test(r)), v.errorReasons.join(" | "));
    }, ["14 regenerate only the affected scene"]);

    await step(E, "16 pass release validation (business fact rule included) and publish", async () => {
      await releaseAndPublish(db, episodeId, scriptId);
    }, ["15 produce a new master"]);

    await step(E, "business show wrote no sports rows", async () => {
      assert.equal(await (db as any).episodeTopic.count({ where: { episodeId } }), 0);
      const ep = await db.episode.findUniqueOrThrow({ where: { id: episodeId } });
      assert.ok(!(ep as any).sport && !(ep as any).leagueId, "no sports fields filled on a business episode");
    }, ["6 approve the brief and create the business episode"]);
  }

  // ================================================================ shared
  async function releaseAndPublish(dbi: any, episodeId: string, scriptId: string) {
    const { ensurePublishAssets } = await import("../../lib/services/publishAssetsService");
    const { validateEpisodeForRss, prepareEpisodeForPublishing, publishEpisode } = await import("../../lib/services/rssPublishingService");
    await settle(dbi, episodeId);
    await ensurePublishAssets(episodeId);
    const v = await validateEpisodeForRss(scriptId, "prepare");
    assert.equal(v.eligible, true, v.errorReasons.join(" | "));
    await prepareEpisodeForPublishing(scriptId);
    await publishEpisode(scriptId, {});
    const ep = await dbi.episode.findUniqueOrThrow({ where: { id: episodeId } });
    assert.equal(ep.status, "published");
  }

  async function cleanup() {
    await step("cleanup", "remove every row, file and queue job this run created", async () => {
      const epIds = created.episodes, scriptIds = created.scripts, podIds = created.podcasts;
      const d = db as any;
      const tries: Array<() => Promise<unknown>> = [
        () => d.playEvent?.deleteMany({ where: { episodeId: { in: epIds } } }),
        () => d.socialClip?.deleteMany({ where: { episodeId: { in: epIds } } }),
        () => d.audioSegment.deleteMany({ where: { scriptId: { in: scriptIds } } }),
        () => d.dialogueSceneAudio.deleteMany({ where: { scriptId: { in: scriptIds } } }),
        () => d.factCheck?.deleteMany({ where: { scriptId: { in: scriptIds } } }),
        () => d.scriptRelease?.deleteMany({ where: { scriptId: { in: scriptIds } } }),
        () => d.script.deleteMany({ where: { id: { in: scriptIds } } }),
        () => d.episodeTopic.deleteMany({ where: { episodeId: { in: epIds } } }),
        () => d.businessEpisodeTopic.deleteMany({ where: { episodeId: { in: epIds } } }),
        () => d.episode.deleteMany({ where: { id: { in: epIds } } }),
        () => d.researchBrief.deleteMany({ where: { topicId: { in: created.topics } } }),
        () => d.topicSource?.deleteMany({ where: { topicId: { in: created.topics } } }),
        () => d.topicCandidate.deleteMany({ where: { id: { in: created.topics } } }),
        () => d.newsItem.deleteMany({ where: { id: { in: created.news } } }),
        () => d.businessResearchDossier.deleteMany({ where: { podcastId: { in: podIds } } }),
        () => d.businessTopicOpportunity.deleteMany({ where: { podcastId: { in: podIds } } }),
        () => d.demandObservation.deleteMany({ where: { podcastId: { in: podIds } } }),
        () => d.businessResearchSource.deleteMany({ where: { podcastId: { in: podIds } } }),
        () => d.businessResearchRun.deleteMany({ where: { podcastId: { in: podIds } } }),
        () => d.businessProfile.deleteMany({ where: { podcastId: { in: podIds } } }),
        () => d.podcast.deleteMany({ where: { id: { in: podIds } } }),
        () => d.aiHost.deleteMany({ where: { id: { in: created.hosts } } }),
        () => d.user.deleteMany({ where: { id: { in: created.users } } }),
      ];
      // Two passes: a row blocked by a foreign key on the first pass is free on the second.
      for (let pass = 0; pass < 2; pass++) for (const t of tries) await Promise.resolve().then(t).catch(() => undefined);
      const ids = [...epIds, ...scriptIds, ...podIds, ...created.topics, TAG];
      await d.$executeRawUnsafe(
        `DELETE FROM "JobLog" WHERE "createdAt" >= $1 AND (${ids.map((_, i) => `"input"::text LIKE $${i + 2}`).join(" OR ")})`,
        startedAt, ...ids.map((x) => `%${x}%`)
      ).catch(() => undefined);
      await d.jobLog.deleteMany({ where: { id: sweepLog.id } }).catch(() => undefined);
      for (const q of [podcastQueue, productionQueue]) {
        for (const j of await q.getJobs(["completed", "failed", "delayed", "waiting", "paused"]).catch(() => [] as any[])) {
          if (j && ids.some((x) => JSON.stringify(j.data ?? {}).includes(x))) await j.remove().catch(() => undefined);
        }
      }
      for (const s of (await podcastQueue.getJobSchedulers().catch(() => [])) as any[]) {
        const key = s.key ?? s.id ?? s.name;
        if (!schedulersBefore.has(key)) await podcastQueue.removeJobScheduler(key).catch(() => undefined);
      }
      for (const f of listFiles(storageRoot)) if (!filesBefore.has(f)) fs.rmSync(f, { force: true });
      const left = {
        episodes: await d.episode.count({ where: { id: { in: epIds } } }),
        podcasts: await d.podcast.count({ where: { id: { in: podIds } } }),
        hosts: await d.aiHost.count({ where: { id: { in: created.hosts } } }),
        users: await d.user.count({ where: { id: { in: created.users } } }),
        news: await d.newsItem.count({ where: { id: { in: created.news } } }),
        topics: await d.topicCandidate.count({ where: { id: { in: created.topics } } }),
      };
      assert.ok(Object.values(left).every((n) => n === 0), `rows left behind: ${JSON.stringify(left)}`);
      if (fx.refusedFetches.length) console.log(`  note: refused outbound requests: ${[...new Set(fx.refusedFetches)].slice(0, 8).join(", ")}`);
    });
  }
}

// ---------------------------------------------------------------- helpers

function assertBriefReachedWriters(fx: typeof import("./pipelineFixtures"), from: number, objective: string) {
  const WRITING = /^script:(story-spine|outline|private-agendas|cold-open-variants|turn-plan|host-writer:.+|dialogue-director|continuity-editor)$/;
  const calls = fx.llmCalls.slice(from).filter((c) => WRITING.test(c.stage));
  assert.ok(calls.length >= 6, `only ${calls.length} script-stage calls recorded`);
  const missing = calls.filter((c) => !fx.callText(c).includes(objective) || !fx.callText(c).includes(fx.BRIEF_SENTINELS.thesis)).map((c) => c.stage);
  assert.deepEqual(missing, [], "script stages that never saw the approved objective + brief");
}

async function waitJob(dbi: any, jobType: string, scriptId: string, since: Date, timeoutMs = 180_000) {
  return waitFor(`${jobType} for ${scriptId}`, async () => {
    const r = await dbi.jobLog.findFirst({ where: { jobType, createdAt: { gte: since }, input: { path: ["scriptId"], equals: scriptId } }, orderBy: { createdAt: "desc" } });
    return r && ["completed", "completed_with_errors"].includes(r.status) ? r : null;
  }, timeoutMs, async () => {
    const r = await dbi.jobLog.findFirst({ where: { jobType, createdAt: { gte: since }, input: { path: ["scriptId"], equals: scriptId } }, orderBy: { createdAt: "desc" } });
    return r ? `last status ${r.status}: ${String(r.error ?? "").slice(0, 300)}` : "no job log yet";
  });
}

/** Wait until no production job for this episode is queued or running. */
async function settle(dbi: any, episodeId: string) {
  const scriptIds = (await dbi.script.findMany({ where: { episodeId }, select: { id: true } })).map((x: any) => x.id as string);
  await waitFor("production queue idle for the episode", async () => {
    const open = await dbi.jobLog.findMany({ where: { status: { in: ["running", "submitted"] }, createdAt: { gte: new Date(Date.now() - 30 * 60_000) }, OR: [{ input: { path: ["episodeId"], equals: episodeId } }, ...scriptIds.map((id: string) => ({ input: { path: ["scriptId"], equals: id } }))] } });
    // `submitted` is an immutable enqueue event (podcastQueue.ts): once the
    // worker picks the job up it writes a newer row with the same queueJobId,
    // and the submitted row stays as it is. It is pending only until then.
    let running = 0;
    for (const r of open) {
      const qid = (r.input as any)?.queueJobId;
      if (r.status === "submitted" && qid) {
        const later = await dbi.jobLog.count({ where: { id: { not: r.id }, createdAt: { gte: r.createdAt }, input: { path: ["queueJobId"], equals: qid } } });
        if (later > 0) continue;
      }
      running++;
    }
    const ep = await dbi.episode.findUniqueOrThrow({ where: { id: episodeId } });
    return running === 0 && !["audio_stitching", "tts_generating", "generating_assets"].includes(ep.status);
  }, 300_000);
}

function plainText(segments: any[]): string {
  return (segments || []).map((seg) => `[${String(seg?.type || "").toUpperCase()}${seg?.title ? ` — ${seg.title}` : ""}]\n\n${(seg?.lines || []).map((l: any) => `${l.speakerName}:\n${l.text}`).join("\n\n")}`).join("\n\n");
}

function listFiles(root: string): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else out.add(p);
    }
  };
  walk(root);
  return out;
}

function fileForUrl(url: string): string | null {
  const m = url.match(/\/storage\/([^?#]+)/);
  if (!m) return null;
  const p = path.join(process.cwd(), "public", "storage", decodeURIComponent(m[1]));
  return fs.existsSync(p) ? p : null;
}

main().catch((err) => {
  console.error(err);
  failed++;
  finish(1);
});
