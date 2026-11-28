// Episode analytics (Step 9b) — IAB-style download/listen tracking.
//
// PRIVACY-FIRST: we never store a raw IP or any PII. From the request we derive
//   • clientHash = sha256(ip + user-agent + daily salt), truncated — used ONLY
//     to dedup; the IP itself is dropped and never persisted.
//   • appBucket  = a coarse client label parsed from the user-agent.
//   • country    = a 2-letter ISO code, ONLY when the edge/proxy supplies a geo
//     header (Cloudflare cf-ipcountry / Vercel x-vercel-ip-country / x-geo-*).
//     No GeoIP database, no IP → location lookup on our side. Null when unknown.
//
// IAB DEDUP: a @@unique on (episodeId, clientHash, dayBucket, kind) makes the DB
// collapse repeat requests from the same client for the same episode within a
// UTC-day window (podcast apps re-requesting via HTTP Range, browser re-fetches)
// into a single counted event. The first request of the day wins; duplicates
// hit the unique constraint and are silently ignored.

import crypto from "node:crypto";
import { db } from "@/lib/db";
import type { EpisodeStat } from "@/lib/analytics/insights";

export type EventKind = "download" | "play";
export type EventSource = "rss" | "direct" | "player";

/** Rotating daily salt so a client hash can't be correlated across days. */
function dayBucketUtc(d = new Date()): string {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}
function clientHash(ip: string, ua: string, dayBucket: string): string {
  const salt = process.env.ANALYTICS_HASH_SALT || "take-machine-analytics";
  return crypto.createHash("sha256").update(`${ip}|${ua}|${dayBucket}|${salt}`).digest("hex").slice(0, 32);
}

/** Coarse client/app bucket from the user-agent — no fingerprinting. */
export function appBucketForUa(ua: string): string {
  const s = ua || "";
  if (/AppleCoreMedia|itunespodcast|Podcasts\/|iTunes/i.test(s)) return "Apple Podcasts";
  if (/Spotify/i.test(s)) return "Spotify";
  if (/Overcast/i.test(s)) return "Overcast";
  if (/Pocket ?Casts/i.test(s)) return "Pocket Casts";
  if (/Castbox/i.test(s)) return "Castbox";
  if (/Podcast ?Addict/i.test(s)) return "Podcast Addict";
  if (/Amazon ?Music|AmazonMusic/i.test(s)) return "Amazon Music";
  if (/Google|gPodder/i.test(s)) return "Google";
  if (/Android/i.test(s)) return "Android app";
  if (/iPhone|iPad|iOS/i.test(s)) return "iOS app";
  if (/Mozilla|Chrome|Safari|Firefox|Edge|Web/i.test(s)) return "Web";
  if (!s) return "Unknown";
  return "Other";
}

/** Extract privacy-safe request metadata. The raw IP is used only to compute
 *  the hash locally and is never returned or stored. */
function extractMeta(headers: Headers, dayBucket: string): { clientHash: string; country: string | null; appBucket: string } {
  const ua = headers.get("user-agent") || "";
  const fwd = headers.get("x-forwarded-for") || "";
  const ip = (fwd.split(",")[0] || "").trim() || headers.get("x-real-ip") || headers.get("x-client-ip") || "0.0.0.0";
  const rawCountry =
    headers.get("cf-ipcountry") ||
    headers.get("x-vercel-ip-country") ||
    headers.get("x-geo-country") ||
    headers.get("x-country-code") ||
    null;
  const country = rawCountry && /^[A-Za-z]{2}$/.test(rawCountry) && rawCountry.toUpperCase() !== "XX"
    ? rawCountry.toUpperCase()
    : null;
  return { clientHash: clientHash(ip, ua, dayBucket), country, appBucket: appBucketForUa(ua) };
}

/**
 * Record one download/listen event, IAB-deduped. Safe to await inline in a
 * route — never throws (a duplicate or any error is swallowed so tracking can
 * never break the audio path).
 */
export async function recordPlayEvent(params: {
  episodeId: string;
  kind: EventKind;
  source: EventSource;
  headers: Headers;
}): Promise<void> {
  try {
    const ep = await db.episode.findUnique({ where: { id: params.episodeId }, select: { ownerId: true } });
    if (!ep) return; // unknown episode — nothing to attribute
    const dayBucket = dayBucketUtc();
    const meta = extractMeta(params.headers, dayBucket);
    await db.playEvent.create({
      data: {
        episodeId: params.episodeId,
        ownerId: ep.ownerId,
        kind: params.kind,
        source: params.source,
        clientHash: meta.clientHash,
        country: meta.country,
        appBucket: meta.appBucket,
        dayBucket,
      },
    });
  } catch {
    // Unique-constraint hit = an IAB duplicate within the window → ignore.
    // Any other error must not affect the audio response either.
  }
}

/* ------------------------------------------------------------------ */
/* Owner-scoped aggregation for the analytics view.                    */
/* ------------------------------------------------------------------ */

export interface AnalyticsSummary {
  totalDownloads: number;
  totalPlays: number;
  episodeCount: number;
  daily: { date: string; downloads: number; plays: number }[];
  byEpisode: { episodeId: string; title: string; downloads: number; plays: number; publishedAt: string | null }[];
  byCountry: { country: string; count: number }[];
  byApp: { app: string; count: number }[];
  rangeDays: number;
  /** How the audio was requested: "rss" | "direct" | "player". In the period. */
  bySource: { source: string; count: number }[];
  /** EVERY episode the owner has, with or without events, so the screen can
   *  tell "no tracking data" apart from a measured zero. */
  episodes: EpisodeStat[];
  /** ISO timestamp of the first event ever recorded for this owner's episodes;
   *  null when nothing has ever been recorded. */
  trackingSince: string | null;
  /** Every event ever recorded for this owner's episodes, any period. */
  lifetimeEvents: number;
}

/**
 * All analytics for ONE owner, scoped server-side to episodes they own. Returns
 * real counts only — an owner with no events gets zeros, never fabricated data.
 */
export async function getOwnerAnalytics(ownerId: string, opts?: { days?: number }): Promise<AnalyticsSummary> {
  const days = Math.min(365, Math.max(7, opts?.days ?? 30));
  // Window = the `days` UTC calendar days ending today, from 00:00 UTC of the
  // first day. A rolling now-minus-N-days cut would count part of an extra day
  // in the totals that has no bucket in `daily`.
  const DAY_MS = 24 * 60 * 60 * 1000;
  const since = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - (days - 1) * DAY_MS);

  // Owner's episodes are the only rows we ever read events for.
  const episodes = await db.episode.findMany({
    where: { ownerId },
    select: { id: true, title: true, publishedAt: true, status: true, podcastId: true, podcast: { select: { name: true } } },
  });
  const epIds = episodes.map((e) => e.id);
  const titleById = new Map(episodes.map((e) => [e.id, e.title]));
  const publishedById = new Map(episodes.map((e) => [e.id, e.publishedAt ? e.publishedAt.toISOString() : null]));

  const empty: AnalyticsSummary = {
    totalDownloads: 0, totalPlays: 0, episodeCount: episodes.length,
    daily: [], byEpisode: [], byCountry: [], byApp: [], rangeDays: days,
    bySource: [], episodes: [], trackingSince: null, lifetimeEvents: 0,
  };
  if (epIds.length === 0) return empty;

  // Every breakdown is aggregated in the database: the work here is
  // proportional to the number of groups (days, episodes, countries), not to
  // the number of listens.
  const where = { episodeId: { in: epIds }, at: { gte: since } };
  const [byDayKind, byEpKind, byCountryRows, byAppRows, bySourceRows, lifetime] = await Promise.all([
    db.playEvent.groupBy({ by: ["dayBucket", "kind"], where, _count: { _all: true } }),
    db.playEvent.groupBy({ by: ["episodeId", "kind"], where, _count: { _all: true } }),
    db.playEvent.groupBy({ by: ["country"], where, _count: { _all: true } }),
    db.playEvent.groupBy({ by: ["appBucket"], where, _count: { _all: true } }),
    db.playEvent.groupBy({ by: ["source"], where, _count: { _all: true } }),
    // All-time count and first event per episode. This is what separates
    // "nothing was ever recorded" from "zero this period".
    db.playEvent.groupBy({ by: ["episodeId"], where: { episodeId: { in: epIds } }, _count: { _all: true }, _min: { at: true } }),
  ]);
  const lifetimeById = new Map(lifetime.map((l) => [l.episodeId, l._count._all]));
  const firstAt = lifetime.map((l) => l._min.at).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

  // Daily series (fill every day in range so the chart has no gaps).
  const dailyMap = new Map<string, { downloads: number; plays: number }>();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    dailyMap.set(d, { downloads: 0, plays: 0 });
  }
  let totalDownloads = 0;
  let totalPlays = 0;
  for (const r of byDayKind) {
    const n = r._count._all;
    const isDl = r.kind === "download";
    if (isDl) totalDownloads += n; else totalPlays += n;
    const day = dailyMap.get(r.dayBucket);
    if (day) { if (isDl) day.downloads += n; else day.plays += n; }
  }
  const epAgg = new Map<string, { downloads: number; plays: number }>();
  for (const r of byEpKind) {
    const ep = epAgg.get(r.episodeId) ?? { downloads: 0, plays: 0 };
    if (r.kind === "download") ep.downloads += r._count._all; else ep.plays += r._count._all;
    epAgg.set(r.episodeId, ep);
  }
  const tally = (rows: { _count: { _all: number } }[], key: (r: any) => string | null) => {
    const m = new Map<string, number>();
    for (const r of rows) { const k = key(r) || "Unknown"; m.set(k, (m.get(k) ?? 0) + r._count._all); }
    return m;
  };
  const countryAgg = tally(byCountryRows, (r) => r.country);
  const appAgg = tally(byAppRows, (r) => r.appBucket);
  const sourceAgg = tally(bySourceRows, (r) => r.source);

  return {
    totalDownloads,
    totalPlays,
    episodeCount: episodes.length,
    rangeDays: days,
    daily: [...dailyMap.entries()].map(([date, v]) => ({ date, ...v })),
    byEpisode: [...epAgg.entries()]
      .map(([episodeId, v]) => ({ episodeId, title: titleById.get(episodeId) || "Untitled", publishedAt: publishedById.get(episodeId) ?? null, ...v }))
      .sort((a, b) => b.downloads + b.plays - (a.downloads + a.plays)),
    byCountry: [...countryAgg.entries()].map(([country, count]) => ({ country, count })).sort((a, b) => b.count - a.count).slice(0, 12),
    byApp: [...appAgg.entries()].map(([app, count]) => ({ app, count })).sort((a, b) => b.count - a.count),
    bySource: [...sourceAgg.entries()].map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count),
    episodes: episodes.map((e) => ({
      episodeId: e.id,
      title: e.title,
      showId: e.podcastId,
      showName: e.podcast?.name ?? null,
      published: e.status === "published",
      publishedAt: e.publishedAt ? e.publishedAt.toISOString() : null,
      downloads: epAgg.get(e.id)?.downloads ?? 0,
      plays: epAgg.get(e.id)?.plays ?? 0,
      lifetimeEvents: lifetimeById.get(e.id) ?? 0,
    })),
    trackingSince: firstAt ? firstAt.toISOString() : null,
    lifetimeEvents: lifetime.reduce((n, l) => n + l._count._all, 0),
  };
}
