// Paid AI resource protection: fail-closed limits, lock ownership, renewal,
// expiry, concurrency, retries, quota, and coverage of every paid action.
// Pure (in-memory store, no Redis). Run: npm run test:resource-protection
import fs from "node:fs";
import path from "node:path";
import {
  ADMIN_RATE_LIMITS, LOCK_LOST_MESSAGE, PAID_KINDS, PAID_UNAVAILABLE_MESSAGE,
  chargePaidCall, consumeRateLimit, createMemoryLimiterStore, lockRefusal, withInFlightLock,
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

  // ---- lock loss stops further paid calls ----
  await check("signal aborts when another request takes over the lock, and a call loop stops", async () => {
    const redis = createMemoryLimiterStore();
    let providerCalls = 0;
    const r = await withInFlightLock("lost", 1500, async (signal) => {
      for (let i = 0; i < 10; i++) {
        if (signal.aborted) break;
        providerCalls++;
        if (i === 0) redis.data.set("inflight:lost", { v: "someone-else", exp: Date.now() + 60_000 }); // our lock expired and was re-taken
        await sleep(300);
      }
      return signal.aborted;
    }, { redis });
    assert(r.ok && r.value === true, "signal must be aborted after ownership is lost");
    assert(providerCalls <= 5, `loop must stop soon after the next renewal (made ${providerCalls} calls)`);
    assert(redis.data.get("inflight:lost")?.v === "someone-else", "the new holder's lock is untouched");
  });
  await check("signal aborts when renewal fails (Redis down mid-call)", async () => {
    const redis = createMemoryLimiterStore();
    const good = redis.eval.bind(redis);
    const r = await withInFlightLock("down", 1500, async (signal) => {
      redis.eval = async () => { throw new Error("down"); };
      await sleep(1300);
      return signal.aborted;
    }, { redis });
    redis.eval = good;
    assert(r.ok && r.value === true, "renewal failure must abort the signal");
  });
  await check("signal stays clear while renewals succeed", async () => {
    const redis = createMemoryLimiterStore();
    const r = await withInFlightLock("fine", 1500, async (signal) => { await sleep(2200); return signal.aborted; }, { redis });
    assert(r.ok && r.value === false, "healthy lock must not abort");
  });
  await check("audition line-by-line voicing checks the lock signal before each provider call", async () => {
    const s = fs.readFileSync(path.join(process.cwd(), "src/app/studio/hosts/chemistryActions.ts"), "utf8");
    assert(/withInFlightLock\(`audition-voice:[^)]*\(signal\) => voiceFor\([^)]*signal\)/.test(s), "voiceChemistryScene must pass the lock signal to voiceFor");
    const loop = s.slice(s.indexOf("for (const [i, l] of clean.lines.entries())"));
    assert(loop.indexOf("signal?.aborted") >= 0 && loop.indexOf("signal?.aborted") < loop.indexOf("synthesizeSpeech("), "loop must check signal before synthesizeSpeech");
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
    // The brief logic lives in lib (so it is not itself an exported server action);
    // the lock that wraps it is asserted on the action below.
    ["lib/studio/executiveProducer.ts", "draftExecutiveBriefFor", "briefDraft", "generateStructuredOutput"],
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
  await check("proposeExecutiveBrief runs the brief draft under the per-user in-flight lock", async () => {
    const body = fnBody("app/studio/create/producerActions.ts", "proposeExecutiveBrief");
    const auth = body.indexOf("currentUser()");
    const lock = body.indexOf("withInFlightLock(`brief:${user.id}`");
    assert(auth >= 0 && lock > auth, "auth, then the brief:<user> lock");
    assert(body.indexOf("draftExecutiveBriefFor(", lock) > lock, "draftExecutiveBriefFor must run inside the lock");
  });

  // ---- Lost lock stops model requests, including the structured repair ----
  {
    process.env.ANTHROPIC_API_KEY ??= "sk-ant-test-key-not-real";
    const { AnthropicLLMProvider } = await import("../lib/providers/llm/anthropic");
    const realFetch = globalThis.fetch;
    // Every reply fails `validate`, so without the lock check the provider would
    // send its one repair request. Each reply takes `delayMs` to arrive.
    const fakeAnthropic = (delayMs: number) => {
      const calls = { n: 0 };
      globalThis.fetch = (async () => {
        calls.n++;
        await sleep(delayMs);
        return new Response(JSON.stringify({ content: [{ type: "text", text: '{"stats":{}}' }], stop_reason: "end_turn", usage: {} }), { status: 200 });
      }) as typeof fetch;
      return calls;
    };
    const ask = () => new AnthropicLLMProvider("claude-sonnet-5").generateStructuredOutput({
      prompt: "x", validate: (v: any) => (Array.isArray(v?.stats) ? null : "stats must be an array"),
    });
    try {
      await check("lock lost DURING the first request: the structured repair is never sent, outcome is 'lost'", async () => {
        const calls = fakeAnthropic(1300); // maxHoldMs 0 -> lock lost at the first renewal tick (1s)
        // The caller swallows the error into its own message, as the real actions do.
        const r = await withInFlightLock("repair", 1000, () => ask().catch(() => ({ success: false })), { redis: createMemoryLimiterStore(), maxHoldMs: 0 });
        assert(calls.n === 1, `expected 1 HTTP request, got ${calls.n}`);
        assert(!r.ok && r.reason === "lost", `expected lost, got ${JSON.stringify(r)}`);
        assert(lockRefusal("lost", "busy") === LOCK_LOST_MESSAGE, "lost has its own recovery message");
      });
      await check("lock lost BEFORE the call: no request at all", async () => {
        const calls = fakeAnthropic(0);
        const r = await withInFlightLock("before", 1000, async () => { await sleep(1200); return ask(); }, { redis: createMemoryLimiterStore(), maxHoldMs: 0 });
        assert(calls.n === 0 && !r.ok && r.reason === "lost", `calls=${calls.n} r=${JSON.stringify(r)}`);
      });
      await check("lock held: bounded repair still runs (2 requests) and its error is unchanged", async () => {
        const calls = fakeAnthropic(0);
        let msg = "";
        const r = await withInFlightLock("held", 1000, () => ask().catch((e) => { msg = (e as Error).message; return "failed"; }), { redis: createMemoryLimiterStore() });
        assert(calls.n === 2, `expected first try + one repair, got ${calls.n}`);
        assert(r.ok && /after one repair/.test(msg), `r=${JSON.stringify(r)} msg=${msg}`);
      });
      await check("outside any lock nothing changes: repair runs", async () => {
        const calls = fakeAnthropic(0);
        await ask().catch(() => {});
        assert(calls.n === 2, `got ${calls.n}`);
      });
      await check("a 429 back-off ends as soon as the lock is lost, without retrying", async () => {
        let n = 0;
        globalThis.fetch = (async () => { n++; return new Response("busy", { status: 429, headers: { "retry-after": "30" } }); }) as typeof fetch;
        const t = Date.now();
        const r = await withInFlightLock("backoff", 1000, () => ask().catch(() => "x"), { redis: createMemoryLimiterStore(), maxHoldMs: 0 });
        assert(n === 1 && !r.ok && r.reason === "lost", `n=${n} r=${JSON.stringify(r)}`);
        assert(Date.now() - t < 5000, "must not sit out the 30s retry-after");
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    await check("the role router stops its fallback chain on a lost lock", async () => {
      const src = fs.readFileSync(path.join(process.cwd(), "src/lib/providers/llm/routing.ts"), "utf8");
      assert(/assertPaidCallAllowed\(\);\s*\n\s*const candidate = this\.plan\.candidates\[i\]/.test(src), "check before each candidate");
      assert(/catch \(err\) \{\s*\n\s*if \(isPaidCallAborted\(err\)\) throw err;/.test(src), "an abort is never treated as a fallback-eligible failure");
    });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
