// Paid-call protection against a REAL Redis, across REAL processes.
//
// testResourceProtection.ts proves rateLimit.ts against an in-memory store.
// That says nothing about real SET NX / Lua / PEXPIRE semantics, real
// timeouts, or several web instances racing. This suite runs the production
// code path (rateLimit.ts + the shared ioredis client from REDIS_URL) in
// separate child processes (redisProtectionChild.ts), and uses CLIENT PAUSE /
// SIGKILL to simulate an outage and a crashed instance.
//
// Every key is namespaced by a per-run id and deleted at the end.
// Run: npx tsx --conditions=react-server src/scripts/integration/redisProtection.ts

import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import IORedis from "ioredis";
import {
  ADMIN_RATE_LIMITS, PAID_UNAVAILABLE_MESSAGE,
  chargePaidCall, consumeRateLimit, withInFlightLock,
} from "../../lib/rateLimit";
import { getRedisClient } from "../../lib/redis";
import { uid } from "./helpers";

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${(e as Error).message}`); }
}
const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const RUN = uid("itest");
const CHILD = path.join(__dirname, "redisProtectionChild.ts");
const children = new Set<ChildProcess>();

type Msg = { t: string; pid: number; at: number; [k: string]: any };
interface Child { proc: ChildProcess; msgs: Msg[]; waitFor: (t: string, timeoutMs?: number) => Promise<Msg>; go: () => void }

function spawnChild(cfg: Record<string, unknown>): Child {
  const proc = fork(CHILD, [JSON.stringify(cfg)], {
    execArgv: ["--conditions=react-server", "--import", "tsx"],
    env: process.env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  children.add(proc);
  proc.on("exit", () => children.delete(proc));
  const msgs: Msg[] = [];
  const waiters: { t: string; resolve: (m: Msg) => void }[] = [];
  proc.on("message", (m: Msg) => {
    msgs.push(m);
    for (const w of waiters.filter((w) => w.t === m.t)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const waitFor = (t: string, timeoutMs = 20_000) => {
    const seen = msgs.find((m) => m.t === t);
    if (seen) return Promise.resolve(seen);
    return new Promise<Msg>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child ${proc.pid} sent no "${t}" within ${timeoutMs}ms (got: ${msgs.map((m) => m.t).join(",") || "nothing"})`)), timeoutMs);
      waiters.push({ t, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      proc.once("exit", () => { const late = msgs.find((m) => m.t === t); if (late) { clearTimeout(timer); resolve(late); } });
    });
  };
  return { proc, msgs, waitFor, go: () => proc.send({ t: "go" }) };
}

/** Spawn several, wait until each is connected, then release them together. */
async function race(cfgs: Record<string, unknown>[]): Promise<Child[]> {
  const cs = cfgs.map(spawnChild);
  await Promise.all(cs.map((c) => c.waitFor("ready", 30_000)));
  for (const c of cs) c.go();
  return cs;
}
async function start(cfg: Record<string, unknown>): Promise<Child> { return (await race([cfg]))[0]; }
/** Spawn and connect now, release later: keeps tsx start-up time out of ttl-sensitive windows. */
async function ready(cfg: Record<string, unknown>): Promise<Child> { const c = spawnChild(cfg); await c.waitFor("ready", 30_000); return c; }

async function main() {
  const url = (process.env.REDIS_URL || "").trim();
  if (!url) {
    console.error("REDIS_URL is not set: the real-Redis protection suite cannot run. This is a FAILURE, not a pass.");
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  if (process.env.E2E_TEST_MODE === "1") {
    console.error("E2E_TEST_MODE=1 swaps Redis for an in-memory store; unset it for this suite.");
    console.log("\n0 passed, 1 failed");
    process.exit(1);
  }
  // The controller: inspects keys and simulates outages. Not the code under test.
  const ctl = new IORedis(url, { maxRetriesPerRequest: null });
  const lockKey = (name: string) => `${RUN}:${name}`;
  const raw = (name: string) => `inflight:${lockKey(name)}`;

  console.log(`\nPaid-call protection on real Redis (run ${RUN})\n`);

  try {
    // ---- concurrency ----
    await check("8 processes race for the same lock: exactly one acquires, 7 are busy", async () => {
      const cs = await race(Array.from({ length: 8 }, () => ({ mode: "lock", key: lockKey("race"), ttlMs: 3000, holdMs: 1500 })));
      const results = await Promise.all(cs.map((c) => c.waitFor("result")));
      const ok = results.filter((r) => r.ok);
      const busy = results.filter((r) => !r.ok && r.reason === "busy");
      assert(ok.length === 1, `expected 1 holder, got ${ok.length}`);
      assert(busy.length === 7, `expected 7 busy, got ${busy.length} (${results.map((r) => r.reason).join(",")})`);
      assert(ok[0].calls > 0, "the holder ran its calls");
    });

    await check("duplicate production job: two processes, same paid action key: one runs and is charged once, the other is busy", async () => {
      const identity = `${RUN}-dup`;
      const cs = await race([0, 1].map(() => ({ mode: "lock", key: lockKey("dup-job"), ttlMs: 3000, holdMs: 1000, charge: "scriptRegenerate", identity })));
      const results = await Promise.all(cs.map((c) => c.waitFor("result")));
      assert(results.filter((r) => r.ok).length === 1 && results.filter((r) => r.reason === "busy").length === 1, `got ${JSON.stringify(results.map((r) => [r.ok, r.reason]))}`);
      const keys = await ctl.keys(`ratelimit:scriptRegenerate:${identity}:*`);
      assert(keys.length === 1 && Number(await ctl.get(keys[0])) === 1, "exactly one unit charged");
    });

    // ---- quota ----
    await check("paid quota counts across processes: 4 processes x 2 charges of scriptRegenerate (limit 6) -> 6 allowed, 2 refused", async () => {
      const identity = `${RUN}-quota`;
      const { limit } = ADMIN_RATE_LIMITS.scriptRegenerate;
      assert(limit === 6, `test assumes limit 6, is ${limit}`);
      // ponytail: a run straddling the hourly bucket boundary splits the count; it would fail loudly, not pass wrongly.
      const cs = await race(Array.from({ length: 4 }, () => ({ mode: "charge", kind: "scriptRegenerate", identity, count: 2 })));
      const all = (await Promise.all(cs.map((c) => c.waitFor("charges")))).flatMap((m) => m.results as (string | null)[]);
      const allowed = all.filter((r) => r === null).length;
      const refused = all.filter((r) => r && /hourly limit/.test(r)).length;
      assert(allowed === limit && refused === 2, `allowed ${allowed}, refused ${refused}: ${JSON.stringify(all)}`);
      assert((await chargePaidCall("scriptRegenerate", identity)) !== null, "the next call from this process is refused too");
    });

    // ---- ownership ----
    await check("ownership: after A's lock expires and B takes it, A can't renew or release B's lock, and A stops its calls", async () => {
      const name = "owner";
      const a = await start({ mode: "lock", key: lockKey(name), ttlMs: 1500, holdMs: 6000 });
      await a.waitFor("acquired");
      const tokenA = await ctl.get(raw(name));
      assert(tokenA, "A's lock exists");
      const b = await ready({ mode: "lock", key: lockKey(name), ttlMs: 30_000, holdMs: 5000 });
      await ctl.del(raw(name)); // A's lock expires (e.g. a stalled process)...
      b.go(); // ...and B takes it before A's next renewal
      await b.waitFor("acquired");
      const tokenB = await ctl.get(raw(name));
      assert(tokenB && tokenB !== tokenA, "B holds the lock with its own token");
      const aborted = await a.waitFor("aborted", 4000); // A's next renewal (every 1s) finds B's token
      const resA = await a.waitFor("result");
      assert(/another request/.test(aborted.reason), `A lost the lock for the right reason: ${aborted.reason}`);
      assert(resA.callsAfterAbort === 0, `A made ${resA.callsAfterAbort} provider calls after losing the lock`);
      assert(resA.calls < 20, `A stopped early (made ${resA.calls} of ~30 calls)`);
      await sleep(500); // A's release has landed by now
      assert((await ctl.get(raw(name))) === tokenB, "A's release did not delete B's lock");
      const pttl = await ctl.pttl(raw(name));
      assert(pttl > 20_000, `A's renewal did not shorten B's lock (pttl ${pttl})`);
      await b.waitFor("result");
    });

    // ---- renewal / long calls ----
    await check("a call that hangs past its ttl (slow provider) stays exclusive while renewal works", async () => {
      const name = "slow";
      const probes = await Promise.all([0, 1, 2].map(() => ready({ mode: "lock", key: lockKey(name), ttlMs: 1500, holdMs: 100 })));
      const a = await start({ mode: "lock", key: lockKey(name), ttlMs: 1500, holdMs: 5000 });
      await a.waitFor("acquired");
      const token = await ctl.get(raw(name));
      for (const [i, at] of [1200, 2400, 3600].entries()) {
        await sleep(1200);
        assert((await ctl.get(raw(name))) === token, `still A's lock at ~${at}ms (ttl 1500)`);
        probes[i].go();
        const rb = await probes[i].waitFor("result");
        assert(!rb.ok && rb.reason === "busy", `a second process is refused at ~${at}ms`);
      }
      const ra = await a.waitFor("result");
      assert(ra.ok && !ra.aborted, "healthy renewal never aborts the call");
      await sleep(300);
      assert((await ctl.exists(raw(name))) === 0, "released on completion");
    });

    await check("SIGKILLed holder: lock stays until ttl, then a new process gets in", async () => {
      const name = "killed";
      const ttl = 2000;
      const a = await start({ mode: "lock", key: lockKey(name), ttlMs: ttl, holdMs: 60_000 });
      const b = await ready({ mode: "lock", key: lockKey(name), ttlMs: ttl, holdMs: 100 });
      const c = await ready({ mode: "lock", key: lockKey(name), ttlMs: ttl, holdMs: 100 });
      await a.waitFor("acquired");
      a.proc.kill("SIGKILL");
      const killedAt = Date.now();
      b.go();
      assert((await b.waitFor("result")).reason === "busy", "busy right after the kill");
      while ((await ctl.exists(raw(name))) && Date.now() - killedAt < ttl + 3000) await sleep(100);
      const freedAfter = Date.now() - killedAt;
      assert(freedAfter <= ttl + 1500, `lock expired ${freedAfter}ms after the kill (ttl ${ttl})`);
      c.go();
      assert((await c.waitFor("result")).ok, "a new holder acquires after expiry");
    });

    // ---- renewal failure: Redis unreachable mid-call ----
    await check("renewal fails mid-call (CLIENT PAUSE): the holder's signal aborts and it makes no further provider calls", async () => {
      const name = "pause-mid";
      const a = await start({ mode: "lock", key: lockKey(name), ttlMs: 3000, holdMs: 8000 });
      await a.waitFor("acquired");
      await sleep(300);
      const pausedAt = Date.now();
      await ctl.call("CLIENT", "PAUSE", "3000", "ALL");
      const aborted = await a.waitFor("aborted", 6000);
      const r = await a.waitFor("result", 10_000);
      assert(aborted.at - pausedAt <= 2500, `aborted ${aborted.at - pausedAt}ms after Redis stopped answering (renew every 1s, 1s timeout)`);
      assert(/timed out|failed/.test(aborted.reason), `reason: ${aborted.reason}`);
      assert(r.callsAfterAbort === 0, `${r.callsAfterAbort} provider calls after losing protection`);
      const lastCall = Math.max(0, ...a.msgs.filter((m) => m.t === "call").map((m) => m.at));
      assert(lastCall <= aborted.at + 250, "no call started after the abort");
      assert(r.calls < 25, `stopped early (${r.calls} of ~40 calls)`);
      await sleep(3500); // pause over
    });

    await check("renewal recovers from a dropped connection (CLIENT KILL): outcome is abort-and-stop or keep-and-continue, never both", async () => {
      const name = "kill-conn";
      const clientName = `${RUN}-killconn`;
      const a = await start({ mode: "lock", key: lockKey(name), ttlMs: 3000, holdMs: 4000, name: clientName });
      await a.waitFor("acquired");
      await ctl.call("CLIENT", "KILL", "SKIPME", "yes", "ID", String(await clientIdByName(ctl, clientName)));
      const r = await a.waitFor("result", 10_000);
      // ioredis reconnects and replays; either renewal succeeded (no abort, all
      // calls made) or it was refused/timed out (abort, then no further calls).
      if (r.aborted) assert(r.callsAfterAbort === 0, "aborted, then kept calling");
      else assert(r.calls >= 15, `not aborted, so the full call ran (${r.calls})`);
      console.log(`       (outcome: ${r.aborted ? "aborted and stopped" : "reconnected and kept the lock"})`);
    });

    // ---- outage and recovery ----
    await check("Redis unavailable (CLIENT PAUSE): paid limit refuses within ~1s, admin limit fails open, lock is unavailable; all recover after", async () => {
      const id = `${RUN}-outage`;
      // Warm the shared client so the pause hits a live connection.
      await getRedisClient().ping();
      await ctl.call("CLIENT", "PAUSE", "4000", "ALL");
      const t0 = Date.now();
      const paid = await chargePaidCall("briefDraft", id);
      const paidMs = Date.now() - t0;
      assert(paid === PAID_UNAVAILABLE_MESSAGE, `paid call refused as unavailable, got ${paid}`);
      assert(paidMs < 1800, `refused in ${paidMs}ms (timeout is 1s)`);
      const admin = await consumeRateLimit("customTopicCreate", id);
      assert(admin.allowed && admin.degraded, "admin limit fails open");
      let ran = false;
      const lock = await withInFlightLock(lockKey("outage"), 3000, async () => { ran = true; });
      assert(!lock.ok && lock.reason === "unavailable" && !ran, "lock refuses and fn never runs");
      while (Date.now() - t0 < 4300) await sleep(100);
      assert((await chargePaidCall("briefDraft", id)) === null, "paid calls work again after Redis recovers");
      const after = await withInFlightLock(lockKey("outage"), 3000, async () => "ran");
      assert(after.ok && after.value === "ran", "locks work again after Redis recovers");
    });
  } finally {
    for (const c of children) c.kill("SIGKILL");
    await ctl.call("CLIENT", "UNPAUSE").catch(() => {});
    let n = 0;
    for (const pattern of [`inflight:${RUN}:*`, `ratelimit:*:${RUN}-*`]) {
      let cursor = "0";
      do {
        const [next, keys] = await ctl.scan(cursor, "MATCH", pattern, "COUNT", 500);
        cursor = next;
        if (keys.length) n += await ctl.del(...keys);
      } while (cursor !== "0");
    }
    console.log(`\n  cleaned up ${n} test keys`);
    await ctl.quit().catch(() => {});
    await getRedisClient().quit().catch(() => {});
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

async function clientIdByName(ctl: IORedis, name: string): Promise<number> {
  const list = String(await ctl.call("CLIENT", "LIST"));
  const line = list.split("\n").find((l) => l.includes(` name=${name} `));
  if (!line) throw new Error(`no Redis client named ${name}`);
  return Number(/id=(\d+)/.exec(line)![1]);
}

main().catch((e) => {
  console.error(e);
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
