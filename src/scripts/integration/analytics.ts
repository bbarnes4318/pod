// getOwnerAnalytics against a real PostgreSQL.
//
// Fixtures are generated deterministically; EXPECTED values are computed in
// plain TS from the fixture array (never from the service) and compared with
// what the Prisma groupBy aggregation returns.

import { getOwnerAnalytics } from "../../lib/services/analyticsService";
import { check as baseCheck, summarize, uid, prisma } from "./helpers";

let passed = 0, failed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  let ok = true;
  await baseCheck(name, async () => { try { await fn(); } catch (e) { ok = false; throw e; } });
  if (ok) passed++; else failed++;
}

const DAY = 24 * 60 * 60 * 1000;
const TODAY0 = Math.floor(Date.now() / DAY) * DAY; // 00:00 UTC today
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Ev = {
  episodeId: string; ownerId: string | null; kind: "download" | "play";
  source: "rss" | "direct" | "player"; clientHash: string;
  country: string | null; appBucket: string | null; at: Date; dayBucket: string;
};
type Ep = { id: string; title: string; showId: string; showName: string; status: string; publishedAt: Date | null };

const COUNTRIES: (string | null)[] = ["US", "GB", "DE", "FR", "CA", "AU", "BR", "IN", "JP", "MX", "ES", "IT", "NL", "SE", null];
const APPS: (string | null)[] = ["Apple Podcasts", "Spotify", "Web", "Overcast", null];
const SOURCES = ["rss", "direct", "player"] as const;
// Offsets (days ago) hit every window edge for 7/30 days; times hit both UTC day boundaries.
const OFFSETS = [0, 1, 2, 3, 5, 6, 7, 8, 13, 14, 20, 29, 30, 31, 45];
const TIMES = [0, 12 * 3600 * 1000, DAY - 1];

function makeEvents(eps: Ep[], ownerId: string | null, reps: number, tag: string): Ev[] {
  const out: Ev[] = [];
  let n = 0;
  for (let r = 0; r < reps; r++)
    for (const off of OFFSETS)
      for (const t of TIMES) {
        const ep = eps[n % eps.length];
        const atMs = TODAY0 - off * DAY + (off === 0 ? Math.min(t, 1000 * (n % 3600)) : t);
        out.push({
          episodeId: ep.id,
          ownerId: n % 11 === 0 ? null : ownerId, // legacy rows with no ownerId must still count
          kind: n % 3 === 0 ? "download" : "play",
          source: SOURCES[(n * 5) % 3],
          clientHash: `${tag}-${n}`,
          country: COUNTRIES[(n * 7 + (n >> 4)) % COUNTRIES.length],
          appBucket: APPS[(n * 3 + (n >> 3)) % APPS.length],
          at: new Date(atMs),
          dayBucket: isoDay(atMs),
        });
        n++;
      }
  return out;
}

function expectedFor(eps: Ep[], evs: Ev[], daysArg: number) {
  const days = Math.min(365, Math.max(7, daysArg));
  const start = TODAY0 - (days - 1) * DAY;
  const inr = evs.filter((e) => e.at.getTime() >= start);
  const dl = (l: Ev[]) => l.filter((e) => e.kind === "download").length;
  const daily: { date: string; downloads: number; plays: number }[] = [];
  for (let d = start; d <= TODAY0; d += DAY) {
    const l = inr.filter((e) => e.dayBucket === isoDay(d));
    daily.push({ date: isoDay(d), downloads: dl(l), plays: l.length - dl(l) });
  }
  const count = (key: (e: Ev) => string | null) => {
    const m = new Map<string, number>();
    for (const e of inr) { const k = key(e) || "Unknown"; m.set(k, (m.get(k) ?? 0) + 1); }
    return m;
  };
  const perEp = new Map<string, { downloads: number; plays: number }>();
  for (const ep of eps) {
    const l = inr.filter((e) => e.episodeId === ep.id);
    if (l.length) perEp.set(ep.id, { downloads: dl(l), plays: l.length - dl(l) });
  }
  return {
    days, daily, inr, perEp,
    totalDownloads: dl(inr), totalPlays: inr.length - dl(inr),
    country: count((e) => e.country), app: count((e) => e.appBucket), source: count((e) => e.source),
  };
}

function eq(actual: unknown, expected: unknown, what: string) {
  // String(): JSON.stringify(undefined) is undefined, which must report, not crash.
  const a = String(JSON.stringify(actual)), e = String(JSON.stringify(expected));
  if (a !== e) throw new Error(`${what}: expected ${e.slice(0, 600)} got ${a.slice(0, 600)}`);
}

/** Rows must be sorted by count desc; with a top-N cut, ties at the cut may pick either side. */
function checkBreakdown(rows: { count: number; [k: string]: any }[], keyName: string, exp: Map<string, number>, top: number | null, what: string) {
  const want = [...exp.entries()].sort((a, b) => b[1] - a[1]);
  const n = top === null ? want.length : Math.min(top, want.length);
  if (rows.length !== n) throw new Error(`${what}: expected ${n} rows, got ${rows.length}`);
  for (let i = 0; i < rows.length; i++) {
    if (exp.get(rows[i][keyName]) !== rows[i].count) throw new Error(`${what}: ${rows[i][keyName]} count ${rows[i].count} != ${exp.get(rows[i][keyName])}`);
    if (rows[i].count !== want[i][1]) throw new Error(`${what}: row ${i} not in descending order/top-N`);
  }
  if (new Set(rows.map((r) => r[keyName])).size !== rows.length) throw new Error(`${what}: duplicate keys`);
  const cut = n ? want[n - 1][1] : 0;
  for (const [k, c] of want) if (c > cut && !rows.some((r) => r[keyName] === k)) throw new Error(`${what}: ${k} (${c}) missing from top-N`);
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required for the analytics integration suite.");
    process.exit(2);
  }
  console.log("\nOwner analytics accuracy (real PostgreSQL)\n");
  const client = prisma();
  const tag = uid("an");
  const userIds: string[] = [], podcastIds: string[] = [], episodeIds: string[] = [];

  const mkUser = async (label: string) => {
    const u = await client.user.create({ data: { email: `${tag}-${label}@example.test` } });
    userIds.push(u.id);
    return u.id;
  };
  const mkShows = async (ownerId: string, names: string[]) => {
    const out: { id: string; name: string }[] = [];
    for (const name of names) {
      const p = await client.podcast.create({ data: { name: `${tag} ${name}`, cadence: "recurring", ownerId } });
      podcastIds.push(p.id);
      out.push({ id: p.id, name: p.name });
    }
    return out;
  };
  const mkEps = async (ownerId: string, shows: { id: string; name: string }[], perShow: number, label: string) => {
    const out: Ep[] = [];
    for (const s of shows)
      for (let i = 0; i < perShow; i++) {
        const published = i % 2 === 0;
        const publishedAt = published ? new Date(TODAY0 - (i + 3) * DAY) : null;
        const e = await client.episode.create({
          data: { title: `${label} ${s.name} ep${i}`, slug: uid(`${tag}-${label}`), status: published ? "published" : "draft", publishedAt, ownerId, podcastId: s.id },
        });
        episodeIds.push(e.id);
        out.push({ id: e.id, title: e.title, showId: s.id, showName: s.name, status: e.status, publishedAt });
      }
    return out;
  };
  const insert = async (evs: Ev[]) => {
    for (let i = 0; i < evs.length; i += 5000)
      await client.playEvent.createMany({
        data: evs.slice(i, i + 5000).map((e) => ({ ...e, ownerId: e.ownerId })),
      });
  };

  try {
    const A = await mkUser("a"), B = await mkUser("b"), EMPTY = await mkUser("empty"), S = await mkUser("scale");
    const showsA = await mkShows(A, ["alpha", "beta"]);
    const showsB = await mkShows(B, ["gamma"]);
    const epsA = await mkEps(A, showsA, 3, "A"); // 6 episodes; one has no events by construction below
    const epsB = await mkEps(B, showsB, 2, "B");
    // A silent episode: owner A has it but no events must exist for it.
    const silent = await client.episode.create({ data: { title: `${tag} silent`, slug: uid(`${tag}-silent`), status: "draft", ownerId: A, podcastId: showsA[0].id } });
    episodeIds.push(silent.id);
    const silentEp: Ep = { id: silent.id, title: silent.title, showId: showsA[0].id, showName: showsA[0].name, status: "draft", publishedAt: null };
    const allEpsA = [...epsA, silentEp];

    const evA = makeEvents(epsA, A, 4, `${tag}a`);
    const evB = makeEvents(epsB, B, 3, `${tag}b`).map((e, i) => ({ ...e, country: i % 2 ? "ZZ" : "KR", appBucket: "OtherApp", source: "player" as const }));
    // Dedup constraint sanity: all fixture tuples must be unique.
    const keys = new Set([...evA, ...evB].map((e) => `${e.episodeId}|${e.clientHash}|${e.dayBucket}|${e.kind}`));
    if (keys.size !== evA.length + evB.length) throw new Error("fixture violates the dedup unique constraint");
    await insert(evA);
    await insert(evB);

    await check("fixture covers window edges, both kinds, null country/app, all sources", () => {
      if (!evA.some((e) => e.country === null) || !evA.some((e) => e.appBucket === null)) throw new Error("no nulls");
      if (!evA.some((e) => e.kind === "download") || !evA.some((e) => e.kind === "play")) throw new Error("kinds");
      if (new Set(evA.map((e) => e.source)).size !== 3) throw new Error("sources");
      if (!evA.some((e) => e.at.getTime() === TODAY0 - 29 * DAY) || !evA.some((e) => e.at.getTime() === TODAY0 - 30 * DAY + DAY - 1)) throw new Error("edges");
    });

    for (const days of [30, 7, 14]) {
      const x = expectedFor(allEpsA, evA, days);
      const got = await getOwnerAnalytics(A, { days });
      await check(`days=${days}: totals, rangeDays, episodeCount`, () => {
        eq([got.totalDownloads, got.totalPlays, got.rangeDays, got.episodeCount], [x.totalDownloads, x.totalPlays, x.days, allEpsA.length], "totals");
        if (x.inr.length === 0) throw new Error("fixture bug: empty window");
      });
      await check(`days=${days}: daily series has one gapless UTC bucket per day and matches`, () => {
        eq(got.daily, x.daily, "daily");
        eq(got.daily.reduce((n, d) => n + d.downloads + d.plays, 0), x.inr.length, "daily sum vs total in-range events");
      });
      await check(`days=${days}: episode breakdown (counts, titles, order, publishedAt)`, () => {
        eq(got.byEpisode.length, x.perEp.size, "byEpisode length");
        let prev = Infinity;
        for (const r of got.byEpisode) {
          const ep = allEpsA.find((e) => e.id === r.episodeId)!;
          const w = x.perEp.get(r.episodeId);
          if (!ep || !w) throw new Error(`unexpected episode ${r.episodeId}`);
          eq([r.downloads, r.plays, r.title, r.publishedAt], [w.downloads, w.plays, ep.title, ep.publishedAt ? ep.publishedAt.toISOString() : null], "byEpisode row");
          if (r.downloads + r.plays > prev) throw new Error("byEpisode not sorted desc");
          prev = r.downloads + r.plays;
        }
      });
      await check(`days=${days}: country breakdown (null -> Unknown, top 12)`, () => checkBreakdown(got.byCountry, "country", x.country, 12, "byCountry"));
      await check(`days=${days}: app breakdown (null -> Unknown)`, () => checkBreakdown(got.byApp, "app", x.app, null, "byApp"));
      await check(`days=${days}: source breakdown`, () => checkBreakdown(got.bySource, "source", x.source, null, "bySource"));
      await check(`days=${days}: per-show sums of the episode list equal fixture (show filter data)`, () => {
        for (const s of showsA) {
          const rows = got.episodes.filter((e) => e.showId === s.id);
          const evs = x.inr.filter((e) => allEpsA.find((p) => p.id === e.episodeId)!.showId === s.id);
          eq([rows.reduce((n, r) => n + r.downloads, 0), rows.reduce((n, r) => n + r.plays, 0)],
            [evs.filter((e) => e.kind === "download").length, evs.filter((e) => e.kind === "play").length], `show ${s.name}`);
          if (rows.some((r) => r.showName !== s.name)) throw new Error("showName wrong");
        }
      });
    }

    await check("episodes list: every owned episode (incl. silent), lifetime counts, published flag", async () => {
      const got = await getOwnerAnalytics(A, { days: 7 });
      eq(got.episodes.length, allEpsA.length, "episodes length");
      for (const ep of allEpsA) {
        const r = got.episodes.find((e) => e.episodeId === ep.id);
        if (!r) throw new Error(`episode ${ep.title} missing`);
        const life = evA.filter((e) => e.episodeId === ep.id).length;
        eq([r.lifetimeEvents, r.published, r.title, r.showId], [life, ep.status === "published", ep.title, ep.showId], `episode ${ep.title}`);
      }
      const silentRow = got.episodes.find((e) => e.episodeId === silentEp.id)!;
      eq([silentRow.downloads, silentRow.plays, silentRow.lifetimeEvents], [0, 0, 0], "silent episode is a measured zero");
    });

    await check("lifetimeEvents and trackingSince ignore the period filter", async () => {
      const got = await getOwnerAnalytics(A, { days: 7 });
      const first = Math.min(...evA.map((e) => e.at.getTime()));
      eq([got.lifetimeEvents, got.trackingSince], [evA.length, new Date(first).toISOString()], "lifetime");
    });

    await check("range edge: first day 00:00:00.000 UTC included, the ms before it excluded", async () => {
      const days = 7;
      const start = TODAY0 - (days - 1) * DAY;
      const edgeEp = epsA[0];
      const mk = (at: number, h: string): Ev => ({ episodeId: edgeEp.id, ownerId: A, kind: "play", source: "rss", clientHash: `${tag}-edge-${h}`, country: "NO", appBucket: "Edge", at: new Date(at), dayBucket: isoDay(at) });
      const edge = [mk(start, "in"), mk(start - 1, "out")];
      const before = await getOwnerAnalytics(A, { days });
      await insert(edge);
      try {
        const after = await getOwnerAnalytics(A, { days });
        eq(after.totalPlays - before.totalPlays, 1, "only the in-window edge event counts");
        eq(after.daily[0].plays - before.daily[0].plays, 1, "lands in the first daily bucket");
        // byApp is uncapped; byCountry is top 12 and A already has 15 countries, so a count-1 country is cut there.
        eq(after.byApp.find((c) => c.app === "Edge")?.count, 1, "app Edge counted once");
      } finally {
        await client.playEvent.deleteMany({ where: { clientHash: { in: edge.map((e) => e.clientHash) } } });
      }
    });

    await check("days is clamped to [7, 365]", async () => {
      eq((await getOwnerAnalytics(A, { days: 1 })).rangeDays, 7, "min");
      eq((await getOwnerAnalytics(A, { days: 5000 })).rangeDays, 365, "max");
      eq((await getOwnerAnalytics(A)).rangeDays, 30, "default");
    });

    await check("365-day window includes every fixture event; daily has 365 buckets", async () => {
      const got = await getOwnerAnalytics(A, { days: 365 });
      eq(got.daily.length, 365, "buckets");
      eq(got.totalDownloads + got.totalPlays, evA.length, "all events");
    });

    await check("account isolation: B's events never appear for A, and vice versa", async () => {
      const a = await getOwnerAnalytics(A, { days: 365 });
      const b = await getOwnerAnalytics(B, { days: 365 });
      const bx = expectedFor(epsB, evB, 365);
      eq([b.totalDownloads, b.totalPlays, b.episodeCount, b.lifetimeEvents], [bx.totalDownloads, bx.totalPlays, epsB.length, evB.length], "B totals");
      eq(b.daily, bx.daily, "B daily");
      checkBreakdown(b.byCountry, "country", bx.country, 12, "B country");
      if (a.byCountry.some((c) => c.country === "KR" || c.country === "ZZ")) throw new Error("B country leaked into A");
      if (a.byApp.some((c) => c.app === "OtherApp")) throw new Error("B app leaked into A");
      const bIds = new Set(epsB.map((e) => e.id));
      if (a.byEpisode.some((e) => bIds.has(e.episodeId)) || a.episodes.some((e) => bIds.has(e.episodeId))) throw new Error("B episode leaked into A");
      if (b.byEpisode.some((e) => !bIds.has(e.episodeId)) || b.episodes.some((e) => !bIds.has(e.episodeId))) throw new Error("A episode leaked into B");
    });

    await check("owner scoping follows episode ownership, not PlayEvent.ownerId", async () => {
      // A row stamped with B's ownerId but on A's episode is still A's data (episode -> owner is the source of truth).
      const at = TODAY0 - DAY;
      const row: Ev = { episodeId: epsA[0].id, ownerId: B, kind: "download", source: "direct", clientHash: `${tag}-stray`, country: "NZ", appBucket: "Stray", at: new Date(at), dayBucket: isoDay(at) };
      await insert([row]);
      try {
        const a = await getOwnerAnalytics(A, { days: 30 });
        const b = await getOwnerAnalytics(B, { days: 30 });
        // byApp, not byCountry: A's byCountry is cut to the top 12 of 15 countries, so a count-1 row never shows there.
        eq(a.byApp.find((c) => c.app === "Stray")?.count, 1, "A sees it");
        eq(b.byApp.find((c) => c.app === "Stray"), undefined, "B does not");
        eq(b.byCountry.find((c) => c.country === "NZ"), undefined, "B does not (country)");
      } finally {
        await client.playEvent.deleteMany({ where: { clientHash: row.clientHash } });
      }
    });

    await check("empty dataset: new owner gets zeros, no fabricated rows", async () => {
      const got = await getOwnerAnalytics(EMPTY, { days: 30 });
      eq([got.totalDownloads, got.totalPlays, got.episodeCount, got.daily, got.byEpisode, got.byCountry, got.byApp, got.bySource, got.episodes, got.trackingSince, got.lifetimeEvents],
        [0, 0, 0, [], [], [], [], [], [], null, 0], "empty owner");
    });

    await check("owner with episodes but no events: zero-filled daily, measured zeros, null trackingSince", async () => {
      const lonely = await mkUser("lonely");
      const shows = await mkShows(lonely, ["solo"]);
      const eps = await mkEps(lonely, shows, 1, "L");
      const got = await getOwnerAnalytics(lonely, { days: 7 });
      eq(got.daily.length, 7, "7 buckets");
      if (got.daily.some((d) => d.downloads || d.plays)) throw new Error("non-zero bucket");
      eq([got.totalDownloads, got.totalPlays, got.byEpisode.length, got.byCountry.length, got.trackingSince, got.lifetimeEvents, got.episodes.length, got.episodes[0].episodeId],
        [0, 0, 0, 0, null, 0, 1, eps[0].id], "no events");
    });

    await check("scale: ~20k events aggregate exactly and within a generous time bound", async () => {
      const shows = await mkShows(S, ["scale"]);
      const eps = await mkEps(S, shows, 4, "S"); // 4 episodes
      const evs: Ev[] = [];
      const N = 20000;
      for (let n = 0; n < N; n++) {
        const off = n % 40; // 40 days, including 10 outside a 30-day window
        const atMs = TODAY0 - off * DAY + ((n * 7919) % (off === 0 ? 1 : DAY));
        evs.push({
          episodeId: eps[n % 4].id, ownerId: S, kind: n % 5 < 2 ? "download" : "play", source: SOURCES[n % 3],
          clientHash: `${tag}-s-${n}`, // unique per event, so the dedup constraint never collapses any
          country: COUNTRIES[(n * 13) % COUNTRIES.length], appBucket: APPS[(n * 17) % APPS.length],
          at: new Date(atMs), dayBucket: isoDay(atMs),
        });
      }
      await insert(evs);
      const x = expectedFor(eps, evs, 30);
      const t0 = Date.now();
      const got = await getOwnerAnalytics(S, { days: 30 });
      const ms = Date.now() - t0;
      console.log(`       scale: ${N} events, getOwnerAnalytics(30d) took ${ms} ms`);
      if (ms > 10000) throw new Error(`took ${ms} ms (> 10000)`);
      eq([got.totalDownloads, got.totalPlays, got.lifetimeEvents], [x.totalDownloads, x.totalPlays, N], "totals");
      eq(got.daily, x.daily, "daily");
      checkBreakdown(got.byCountry, "country", x.country, 12, "country");
      checkBreakdown(got.byApp, "app", x.app, null, "app");
      checkBreakdown(got.bySource, "source", x.source, null, "source");
      eq(got.byEpisode.map((r) => [r.episodeId, r.downloads, r.plays]).sort(), [...x.perEp.entries()].map(([id, v]) => [id, v.downloads, v.plays]).sort(), "episodes");
    });
  } finally {
    await client.playEvent.deleteMany({ where: { episodeId: { in: episodeIds } } });
    await client.episode.deleteMany({ where: { id: { in: episodeIds } } });
    await client.podcast.deleteMany({ where: { id: { in: podcastIds } } });
    await client.user.deleteMany({ where: { id: { in: userIds } } });
    await client.$disconnect();
  }
  console.log(`${passed} passed, ${failed} failed`);
  summarize("analytics");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
