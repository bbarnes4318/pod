// Paid AI resource protection: fail-closed limits, lock ownership, renewal,
// expiry, concurrency, retries, quota, and coverage of every paid action.
// Pure (in-memory store, no Redis). Run: npm run test:resource-protection
import fs from "node:fs";
import path from "node:path";
import {
  ADMIN_RATE_LIMITS, PAID_KINDS, PAID_UNAVAILABLE_MESSAGE,
  chargePaidCall, consumeRateLimit, createMemoryLimiterStore, withInFlightLock,
} from "../lib/rateLimit";

let passed = 0;
let failed = 0;
const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${(e as Error).message}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const neverSettles = { incrby: () => new Promise<number>(() => {}), expire: async () => 1, ttl: async () => 60, set: () => new Promise(() => {}), eval: () => new Promise(() => {}) };
const throws = { incrby: async () => { throw new Error("down"); }, expire: async () => 1, ttl: async () => 60, set: async () => { throw new Error("down"); }, eval: async () => { throw new Error("down"); } };

async function main() {
  // ---- Redis outage ----
  await check("paid limit FAILS CLOSED when Redis hangs, within the timeout", async () => {
    const t = Date.now();
    const r = await consumeRateLimit("briefDraft", "u", { redis: neverSettles as any });
    assert(!r.allowed && r.degraded, "paid call must be refused when the limiter can't answer");
    assert(Date.now() - t < 3000, "must not hang");
  });
  await check("paid limit fails closed when Redis throws, with the unavailable message", async () => {
    const msg = await chargePaidCall("voicePreview", "u", 100, { redis: throws as any });
    assert(msg === PAID_UNAVAILABLE_MESSAGE, `got ${msg}`);
  });
  await check("admin limits still FAIL OPEN on outage", async () => {
    const r = await consumeRateLimit("customTopicCreate", "op", { redis: throws as any });
    assert(r.allowed && r.degraded, "admin limit must let an authorized operator through");
  });
  await check("lock refuses (unavailable) and never runs fn when Redis hangs", async () => {
    let ran = false;
    const t = Date.now();
    const r = await withInFlightLock("k", 1000, async () => { ran = true; }, { redis: neverSettles as any });
    assert(!r.ok && r.reason === "unavailable" && !ran, "fn must not run");
    assert(Date.now() - t < 3000, "must not hang");
  });
  await check("lock refuses (unavailable) when Redis throws", async () => {
    const r = await withInFlightLock("k", 1000, async () => 1, { redis: throws as any });
    assert(!r.ok && r.reason === "unavailable", "fail closed");
  });

  // ---- lock correctness ----
  await check("concurrent duplicate is refused as busy; fn runs once", async () => {
    const redis = createMemoryLimiterStore();
    let calls = 0;
    let release!: () => void;
    const first = withInFlightLock("dup", 1000, () => new Promise<string>((r) => { calls++; release = () => r("done"); }), { redis });
    await sleep(5);
    const second = await withInFlightLock("dup", 1000, async () => { calls++; return "x"; }, { redis });
    assert(!second.ok && second.reason === "busy" && calls === 1, "second must be busy without running");
    release();
    const done = await first;
    assert(done.ok && done.value === "done", "first completes");
    await sleep(5);
    const third = await withInFlightLock("dup", 1000, async () => "again", { redis });
    assert(third.ok, "a retry after completion runs (lock released)");
  });
  await check("each acquisition uses a unique token", async () => {
    const redis = createMemoryLimiterStore();
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) await withInFlightLock("tok", 1000, async () => { seen.push(redis.data.get("inflight:tok")!.v); }, { redis });
    assert(new Set(seen).size === 3, "tokens must differ");
  });
  await check("an expired holder can NOT delete the next holder's lock", async () => {
    const redis = createMemoryLimiterStore();
    let releaseA!: () => void;
    const a = withInFlightLock("exp", 1000, () => new Promise<void>((r) => { releaseA = r; }), { redis, maxHoldMs: 0 });
    await sleep(5);
    // Simulate A's lock expiring (process stall), then B acquiring.
    redis.data.get("inflight:exp")!.exp = Date.now() - 1;
    let releaseB!: () => void;
    const b = withInFlightLock("exp", 1000, () => new Promise<void>((r) => { releaseB = r; }), { redis });
    await sleep(5);
    releaseA();
    await a;
    await sleep(5);
    const c = await withInFlightLock("exp", 1000, async () => 1, { redis });
    assert(!c.ok && c.reason === "busy", "B's lock must survive A's late release");
    releaseB();
    await b;
  });
  await check("lock is renewed while the call runs past its TTL", async () => {
    const redis = createMemoryLimiterStore();
    let release!: () => void;
    const a = withInFlightLock("renew", 1500, () => new Promise<void>((r) => { release = r; }), { redis });
    await sleep(2200); // > ttl; renewals every 1s keep it alive
    const b = await withInFlightLock("renew", 1500, async () => 1, { redis });
    assert(!b.ok && b.reason === "busy", "renewed lock must still be held");
    release();
    await a;
  });
  await check("a dead process's lock expires on its own (recovery)", async () => {
    const redis = createMemoryLimiterStore();
    await redis.set("inflight:dead", "someone-else", "PX", 50, "NX");
    await sleep(80);
    const r = await withInFlightLock("dead", 1000, async () => "ok", { redis });
    assert(r.ok, "lock must be acquirable after TTL");
  });
  await check("a failing call still releases its lock", async () => {
    const redis = createMemoryLimiterStore();
    await withInFlightLock("boom", 1000, async () => { throw new Error("provider down"); }, { redis }).catch(() => {});
    await sleep(5);
    const r = await withInFlightLock("boom", 1000, async () => 1, { redis });
    assert(r.ok, "lock released after provider error, so a retry works");
  });

  // ---- quota ----
  await check("hourly paid quota refuses once exceeded, with retry guidance", async () => {
    const redis = createMemoryLimiterStore();
    const { limit } = ADMIN_RATE_LIMITS.scriptRegenerate;
    for (let i = 0; i < limit; i++) assert((await chargePaidCall("scriptRegenerate", "u", 1, { redis })) === null, "within limit");
    const msg = await chargePaidCall("scriptRegenerate", "u", 1, { redis });
    assert(msg && /hourly limit/.test(msg), `expected hourly-limit message, got ${msg}`);
    assert((await chargePaidCall("scriptRegenerate", "other", 1, { redis })) === null, "quota is per user");
  });
  await check("character-metered quota charges by size", async () => {
    const redis = createMemoryLimiterStore();
    const { limit } = ADMIN_RATE_LIMITS.auditionVoice;
    assert((await chargePaidCall("auditionVoice", "u", limit - 10, { redis })) === null, "large scene fits");
    assert((await chargePaidCall("auditionVoice", "u", 50, { redis })) !== null, "next 50 chars exceed the budget");
  });
  await check("every paid kind is marked paid", async () => {
    for (const k of ["briefDraft", "auditionWrite", "auditionVoice", "quickStart", "passageRevision", "scriptRegenerate", "voicePreview", "voiceDesign", "voiceModel", "lineRevoice"] as const) {
      assert(PAID_KINDS.has(k), `${k} must be paid`);
    }
    assert(!PAID_KINDS.has("customTopicCreate"), "admin kinds are not paid");
  });

  // ---- coverage: every customer-facing paid action is metered before the provider call ----
  const src = (p: string) => fs.readFileSync(path.join(process.cwd(), "src", p), "utf8");
  const fnBody = (file: string, name: string) => {
    const s = src(file);
    const i = s.search(new RegExp(`(export )?async function ${name}\\b`));
    assert(i >= 0, `${name} not found in ${file}`);
    const next = s.slice(i + 10).search(/\n(export )?async function /);
    return s.slice(i, next < 0 ? undefined : i + 10 + next);
  };
  const covered: [string, string, string, string?][] = [
    ["app/studio/create/producerActions.ts", "proposeFor", "briefDraft", "generateStructuredOutput"],
    ["app/studio/hosts/chemistryActions.ts", "writeFor", "auditionWrite", "generateStructuredOutput"],
    ["app/studio/hosts/chemistryActions.ts", "voiceFor", "auditionVoice", "synthesizeDialogueScene"],
    ["app/studio/shows/new/quickStartActions.ts", "recommendFor", "quickStart", "generateStructuredOutput"],
    ["app/app/create/actions.ts", "proposePassageRevision", "passageRevision", "proposeRevision(llm"],
    ["app/app/create/actions.ts", "regenerateEpisodeScript", "scriptRegenerate", "queueScriptGenerationJob"],
    ["app/app/create/actions.ts", "tableReadEpisode", "lineRevoice", "queueTtsSegmentGenerationJob"],
    ["app/app/create/actions.ts", "regenerateLineAudio", "lineRevoice", "queueLineAudioRegenJob"],
    ["app/app/create/actions.ts", "revoiceStaleLines", "lineRevoice", "queueLineAudioRegenJob"],
    ["app/studio/hosts/actions.ts", "auditionHostVoice", "voicePreview", "synthesizeSpeech"],
    ["app/studio/hosts/actions.ts", "designHostVoice", "voiceDesign", "designFishVoice"],
    ["app/studio/hosts/actions.ts", "saveDesignedHostVoice", "voiceModel"],
    ["app/studio/hosts/actions.ts", "cloneHostVoice", "voiceModel"],
  ];
  for (const [file, name, kind, provider] of covered) {
    await check(`${name} charges ${kind} before calling the provider`, async () => {
      const body = fnBody(file, name);
      const at = body.indexOf(`chargePaidCall("${kind}"`);
      assert(at >= 0, `no chargePaidCall("${kind}") in ${name}`);
      if (provider) { const call = provider.includes("(") ? provider : `${provider}(`; assert(body.indexOf(call) > at, `${provider} must come after the charge`); }
    });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
