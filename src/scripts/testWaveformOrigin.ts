// Waveform reads: same-origin and the app's own storage origin are read;
// anything else is refused WITHOUT a request; failed fetches never throw.
// Run: npx tsx src/scripts/testWaveformOrigin.ts

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canReadAudio, readAudioForWaveform, trustedStorageOrigins } from "../lib/audioOrigin";

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}
function assert(c: unknown, msg: string): asserts c {
  if (!c) throw new Error(msg);
}

const PAGE = "https://podcast.hopwhistle.com";
const BUCKET = "https://take-machine-media.hel1.your-objectstorage.com";
const TRUSTED = [BUCKET];
const bytes = new Uint8Array([1, 2, 3]).buffer;

function fakeFetch(behaviour: "ok" | 404 | "cors" | "abort") {
  const calls: string[] = [];
  const inits: RequestInit[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push(String(url));
    inits.push(init);
    if (behaviour === "cors") throw new TypeError("Failed to fetch");
    if (behaviour === "abort") throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (behaviour === 404) return { ok: false, status: 404, arrayBuffer: async () => bytes } as Response;
    return { ok: true, status: 200, arrayBuffer: async () => bytes } as Response;
  }) as unknown as typeof fetch;
  return { impl, calls, inits };
}

(async () => {
  await check("trusted origin comes from S3_PUBLIC_BASE_URL (what storage writes URLs with)", () => {
    const o = trustedStorageOrigins({ S3_PUBLIC_BASE_URL: `${BUCKET}`, S3_ENDPOINT: "https://hel1.your-objectstorage.com" });
    assert(o.length === 1 && o[0] === BUCKET, JSON.stringify(o));
  });
  await check("falls back to S3_ENDPOINT only when there is no public base URL", () => {
    const o = trustedStorageOrigins({ S3_ENDPOINT: "https://hel1.your-objectstorage.com/" });
    assert(o[0] === "https://hel1.your-objectstorage.com", JSON.stringify(o));
  });
  await check("no storage configured / junk value = nothing trusted", () => {
    assert(trustedStorageOrigins({}).length === 0, "empty env");
    assert(trustedStorageOrigins({ S3_PUBLIC_BASE_URL: "not a url" }).length === 0, "junk");
    assert(trustedStorageOrigins({ S3_PUBLIC_BASE_URL: "javascript:alert(1)" }).length === 0, "non-http");
  });

  await check("same-origin audio (absolute and relative) is readable", async () => {
    assert(canReadAudio(`${PAGE}/api/audio/x.mp3`, PAGE, []), "absolute same-origin");
    assert(canReadAudio("/api/audio/x.mp3", PAGE, []), "relative same-origin");
    const f = fakeFetch("ok");
    const r = await readAudioForWaveform("/api/audio/x.mp3", { pageOrigin: PAGE, trusted: [], fetchImpl: f.impl });
    assert(r.ok && f.calls.length === 1, JSON.stringify(r));
  });

  await check("authorized bucket audio (with cache-bust query) is read", async () => {
    const url = `${BUCKET}/episodes/e1/final/master.mp3?v=123`;
    assert(canReadAudio(url, PAGE, TRUSTED), "bucket url should be trusted");
    const f = fakeFetch("ok");
    const r = await readAudioForWaveform(url, { pageOrigin: PAGE, trusted: TRUSTED, fetchImpl: f.impl });
    assert(r.ok && r.buf.byteLength === 3, JSON.stringify(r));
    assert(f.calls[0] === url, "fetched the exact url");
    // The bucket sends no Vary: Origin; a cached no-CORS copy from <audio> would fail this read.
    assert(f.inits[0]?.mode === "cors" && f.inits[0]?.cache === "no-store", "CORS read that bypasses the HTTP cache");
  });

  await check("unsupported origins are refused without any request", async () => {
    for (const url of [
      "https://evil.example/a.mp3",
      "https://hel1.your-objectstorage.com/other-bucket/a.mp3", // shared Hetzner host, not our bucket origin
      "https://take-machine-media.hel1.your-objectstorage.com.evil.example/a.mp3", // lookalike suffix
      "http://take-machine-media.hel1.your-objectstorage.com/a.mp3", // scheme differs = different origin
      "data:audio/mp3;base64,AAAA",
      "//evil.example/a.mp3", // protocol-relative
    ]) {
      assert(!canReadAudio(url, PAGE, TRUSTED), `should refuse ${url}`);
      const f = fakeFetch("ok");
      const r = await readAudioForWaveform(url, { pageOrigin: PAGE, trusted: TRUSTED, fetchImpl: f.impl });
      assert(!r.ok && f.calls.length === 0, `no request for ${url}`);
    }
    assert(!canReadAudio(`${BUCKET}/a.mp3`, PAGE, []), "bucket untrusted when not configured");
  });

  await check("failed fetches resolve to a reason, never throw", async () => {
    const url = `${BUCKET}/a.mp3`;
    const notFound = await readAudioForWaveform(url, { pageOrigin: PAGE, trusted: TRUSTED, fetchImpl: fakeFetch(404).impl });
    assert(!notFound.ok && /404/.test(notFound.reason), JSON.stringify(notFound));
    const cors = await readAudioForWaveform(url, { pageOrigin: PAGE, trusted: TRUSTED, fetchImpl: fakeFetch("cors").impl });
    assert(!cors.ok && /does not let the browser read/.test(cors.reason) && !cors.aborted, JSON.stringify(cors));
  });

  await check("a cancelled read is reported as aborted (render switch / Cancel)", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await readAudioForWaveform(`${BUCKET}/a.mp3`, { pageOrigin: PAGE, trusted: TRUSTED, signal: ac.signal, fetchImpl: fakeFetch("abort").impl });
    assert(!r.ok && r.aborted === true, JSON.stringify(r));
  });

  await check("both waveform components read through the trusted-origin gate", () => {
    const studio = join(__dirname, "..", "app", "studio");
    const player = readFileSync(join(studio, "episodes", "[id]", "StudioPlayer.tsx"), "utf8");
    const mix = readFileSync(join(studio, "MixWaveform.tsx"), "utf8");
    const page = readFileSync(join(studio, "episodes", "[id]", "page.tsx"), "utf8");
    for (const [name, src] of [["StudioPlayer", player], ["MixWaveform", mix]] as const) {
      assert(/readAudioForWaveform\(/.test(src), `${name} must use readAudioForWaveform`);
      assert(!/\bfetch\(/.test(src.replace(/readAudioForWaveform\(|sendBeacon|void fetch\("\/api\/analytics/g, "")), `${name} must not fetch audio directly`);
    }
    assert(/canReadAudio\(audioUrl, window\.location\.origin/.test(player), "player skips untrusted hosts before any request (D-19)");
    assert(/ac\.abort\(\)/.test(player), "player aborts the read when the url changes");
    assert(!/crossOrigin=/.test(player), "the <audio> element must stay without crossOrigin");
    assert(/trustedStorageOrigins\(\)/.test(page), "the episode page passes the server's storage origin");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
