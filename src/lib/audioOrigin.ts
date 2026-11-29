// Which audio URLs the browser may read (fetch + decode) to draw a waveform.
//
// Playback never needs this: <audio src> plays cross-origin without CORS. A
// waveform does, because the bytes are read by script. We read only from:
//   - the page's own origin, and
//   - the storage origin the app itself writes masters to (S3_PUBLIC_BASE_URL,
//     else S3_ENDPOINT — the same choice providers/storage/s3.ts makes), whose
//     bucket CORS allows this site.
// Anything else is refused without a request: no arbitrary external fetches.

/** Server side: the origin(s) stored audio URLs are built on. Pass to client components. */
export function trustedStorageOrigins(env: Record<string, string | undefined> = process.env): string[] {
  const base = env.S3_PUBLIC_BASE_URL || env.S3_ENDPOINT || env.AWS_ENDPOINT;
  const origin = base ? originOf(base) : null;
  return origin ? [origin] : [];
}

function originOf(url: string, base?: string): string | null {
  try {
    const u = new URL(url, base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** True when `url` is same-origin with the page or on a trusted storage origin. */
export function canReadAudio(url: string, pageOrigin: string, trusted: readonly string[]): boolean {
  const origin = originOf(url, pageOrigin);
  return !!origin && (origin === pageOrigin || trusted.includes(origin));
}

export type AudioReadResult = { ok: true; buf: ArrayBuffer } | { ok: false; reason: string; aborted?: boolean };

/** Fetch audio bytes for a waveform, refusing untrusted origins. Never throws. */
export async function readAudioForWaveform(
  url: string,
  opts: { pageOrigin: string; trusted: readonly string[]; signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<AudioReadResult> {
  if (!canReadAudio(url, opts.pageOrigin, opts.trusted)) return { ok: false, reason: "the audio is not on a trusted storage host" };
  try {
    // no-store: the <audio> element fetches the same URL without an Origin
    // header, and the bucket sends no `Vary: Origin`, so a cached copy has no
    // Access-Control-Allow-Origin and would fail this CORS read.
    const res = await (opts.fetchImpl ?? fetch)(url, { mode: "cors", cache: "no-store", signal: opts.signal });
    if (!res.ok) return { ok: false, reason: `the audio file answered ${res.status}` };
    return { ok: true, buf: await res.arrayBuffer() };
  } catch (e) {
    const err = e as { name?: string; message?: string } | null;
    if (opts.signal?.aborted || err?.name === "AbortError") return { ok: false, reason: "cancelled", aborted: true };
    return { ok: false, reason: err?.name === "TypeError" ? "the audio host does not let the browser read the file" : err?.message || "the audio could not be read" };
  }
}
