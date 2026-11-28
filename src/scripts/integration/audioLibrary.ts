// Owner audio library server query (queryAudioLibrary) against a real PostgreSQL.
// Run: DATABASE_URL=... npx tsx src/scripts/integration/audioLibrary.ts
//
// Seeds a realistically large library — two owners with 2,000 assets each,
// 1,000 shared system assets and 50 legacy_global assets — with messy, varied
// metadata (cue metadata in every state, energy/bpm tags, padded and empty
// values, unknown kinds, archived/failed/needs-review rows, show assignments,
// per-owner usage rows).
//
// The ORACLE is the previous client-side implementation: the whole library
// read through listAccessibleAudioAssets() and filtered with the same
// view-model + rules the browser used. Every server view must match it:
// totals, per-type counts, filter options, membership, sort order, and a full
// page walk with no duplicates and no gaps. Isolation is checked both ways.

import { listAccessibleAudioAssets } from "../../lib/services/audioAssetAccess";
import { queryAudioLibrary } from "../../lib/services/audioLibraryQuery";
import { parseAssetMetadata } from "../../lib/audio/assetMetadata";
import { BPMS, DURATIONS, KINDS, KIND_LABELS, NEEDS_RIGHTS, NOT_SET, PAGE_SIZE, parseLibraryParams, type LibraryParams } from "../../lib/audio/libraryParams";
import { prisma, uid } from "./helpers";

let passed = 0, failed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); }
  catch (err) { failed++; console.error(`  FAIL ${name}\n       ${(err as Error).message}`); }
}
function assert(c: unknown, m: string) { if (!c) throw new Error(m); }
const same = (a: unknown, b: unknown, m: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${m}\n       got  ${JSON.stringify(a).slice(0, 300)}\n       want ${JSON.stringify(b).slice(0, 300)}`);

const client = prisma();
type Row = Awaited<ReturnType<typeof listAccessibleAudioAssets>>[number];

// --- fixture -----------------------------------------------------------------
const ENERGY = ["urgent/driving", "dark/tense", "neutral", "upbeat", "cinematic"];
const GENRES = ["hip hop", "rock", "orchestral", "electronic"];
const MOODS = ["tense", "playful", "triumphant", "dark", "warm", ""];
const TAG_ENERGY = ["Upbeat", "driving force", "Tense", "underscore", "Epic", "bogus"];

function fixture(i: number, tag: string, base: number) {
  const name = `${tag} Asset ${String(i).padStart(5, "0")}${i % 500 === 0 ? " 50% off_now" : ""}`;
  const kind = i % 97 === 0 ? "mystery_kind" : KINDS[i % KINDS.length];
  const tags: string[] = [];
  if (i % 3 === 0) tags.push(`energy:${TAG_ENERGY[i % TAG_ENERGY.length]}`, `bpm:${90 + (i % 60)}`);
  if (i % 9 === 0) tags.push("energy:upbeat", "  ENERGY:bogus  "); // last energy tag wins, even when unrecognised
  if (i % 15 === 0) tags.push("bpm:fast"); // unparseable: the earlier bpm stays
  if (i % 10 === 0) tags.push("Drum");
  const state = ["unclassified", "suggested", "verified", "suggested"][i % 4];
  const cue: Record<string, unknown> = {};
  if (i % 4 !== 3) {
    cue.energy = i % 31 === 0 ? `  ${ENERGY[i % 5]}  ` : i % 37 === 0 ? "   " : ENERGY[i % 5];
    if (i % 6 !== 0) cue.genre = GENRES[i % 4];
    cue.bpm = i % 41 === 0 ? 0 : 80 + (i % 80);
    cue.moods = i % 5 === 0 ? [] : [MOODS[i % 6], MOODS[(i + 2) % 6], 7];
  }
  return {
    name, kind, tags,
    category: kind === "sfx" ? ["laugh", "crowd", "airhorn"][i % 3] : null,
    audioUrl: "http://unused.test/x", license: "x",
    durationMs: i % 13 === 0 ? null : i % 17 === 0 ? 0 : (i * 37) % 200_000,
    source: i % 2 ? "upload" : "seed",
    isArchived: i % 11 === 0,
    processingStatus: i % 19 === 0 ? "failed" : "ready",
    rightsStatus: i % 23 === 0 ? "pending" : "not_required",
    legacyScopeReviewRequired: i % 29 === 0,
    metadataState: state,
    cueMetadata: i % 43 === 0 ? (["not", "an", "object"] as object) : (cue as object),
    createdAt: new Date(base + Math.floor(i / 3) * 1000), // ties on purpose
  };
}

// --- oracle: the previous browser-side implementation ------------------------
type VM = { id: string; name: string; kind: string; isFixture: boolean; createdAt: number; dur: number | null; energy: string | null; bpm: number | null; genre: string | null; moods: string[]; source: string; used: number; row: Row; missing: boolean };

function vm(row: Row, usage: Map<string, number>, tag: string): VM {
  const c = (row.cueMetadata && typeof row.cueMetadata === "object" ? row.cueMetadata : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const cue = {
    energy: str(c.energy), genre: str(c.genre),
    bpm: typeof c.bpm === "number" && Number.isFinite(c.bpm) ? c.bpm : null,
    moods: Array.isArray(c.moods) ? c.moods.filter((m): m is string => typeof m === "string") : [],
  };
  const hasCue = row.metadataState !== "unclassified";
  const tags = Array.isArray(row.tags) ? (row.tags as string[]) : [];
  const t = parseAssetMetadata({ name: row.name, kind: row.kind, category: row.category, tags });
  const energy = (hasCue && cue.energy) || t.energyFamily || null;
  const bpm = (hasCue && cue.bpm) || t.bpm || null;
  const genre = (hasCue && cue.genre) || null;
  const moods = hasCue ? cue.moods : [];
  const dur = row.durationMs || null;
  return {
    id: row.id, name: row.name, kind: row.kind, isFixture: row.name.startsWith(tag), createdAt: row.createdAt.getTime(),
    dur, energy, bpm, genre, moods, source: row.source, used: usage.get(row.id) ?? 0, row,
    missing: !dur || !energy || !bpm || !genre || moods.length === 0,
  };
}

function inTab(r: VM, tab: LibraryParams["tab"]) {
  const a = r.row;
  switch (tab) {
    case "mine": return (a.scope === "owner_private" || a.scope === "podcast_private") && !a.isArchived;
    case "system": return a.scope === "shared_system" && !a.isArchived;
    case "archived": return a.isArchived;
    case "needs_rights": return NEEDS_RIGHTS.includes(a.rightsStatus) || a.legacyScopeReviewRequired;
    case "failed": return a.processingStatus === "failed";
    default: return !a.isArchived;
  }
}

function oracleFilter(r: VM, p: LibraryParams) {
  const needle = p.q.toLowerCase();
  const pick = <T,>(value: T | null, wanted: string, match: (v: T) => boolean) =>
    !wanted || (wanted === NOT_SET ? value == null : value != null && match(value));
  const inRange = (v: number, key: string, list: readonly { key: string; min: number | null; max: number | null }[]) => {
    const b = list.find((x) => x.key === key)!;
    return (b.min == null || v >= b.min) && (b.max == null || v < b.max);
  };
  const tags = Array.isArray(r.row.tags) ? (r.row.tags as string[]) : [];
  return inTab(r, p.tab) &&
    (!p.kind || r.kind === p.kind) &&
    (!needle || [r.name, r.row.category ?? "", KIND_LABELS[r.kind] ?? r.kind, ...tags, ...r.moods, r.genre ?? ""].some((s) => s.toLowerCase().includes(needle))) &&
    pick(r.energy, p.energy, (v) => v === p.energy) &&
    pick(r.genre, p.genre, (v) => v === p.genre) &&
    (!p.mood || (p.mood === NOT_SET ? r.moods.length === 0 : r.moods.includes(p.mood))) &&
    pick(r.bpm, p.bpm, (v) => inRange(v, p.bpm, BPMS)) &&
    pick(r.dur, p.duration, (v) => inRange(v, p.duration, DURATIONS)) &&
    (!p.source || r.source === p.source) &&
    (!p.show || (r.row.scope === "podcast_private" && r.row.podcastId === p.show)) &&
    (!p.missing || r.missing);
}

/** Primary sort key, as the old comparator used it (missing values last). */
function sortKey(r: VM, sort: LibraryParams["sort"]): number {
  const last = (v: number | null, dir: 1 | -1) => (v == null ? Infinity : v * dir);
  switch (sort) {
    case "type": return KINDS.indexOf(r.kind);
    case "newest": return -r.createdAt;
    case "shortest": return last(r.dur, 1);
    case "longest": return last(r.dur, -1);
    case "bpm": return last(r.bpm, 1);
    case "used": return -r.used;
    default: return 0;
  }
}

async function oracle(userId: string, tag: string) {
  const rows = await listAccessibleAudioAssets(client, { kind: "user", userId }, { includeArchived: true });
  const usageRows = await client.soundCueUsage.groupBy({ by: ["assetId"], where: { ownerId: userId }, _count: { assetId: true } });
  const usage = new Map(usageRows.map((u) => [u.assetId, u._count.assetId]));
  return rows.map((r) => vm(r, usage, tag));
}

async function walk(userId: string, p: LibraryParams) {
  const ids: string[] = [];
  const first = await queryAudioLibrary(client, userId, { ...p, page: 1 });
  for (let page = 1; page <= first.pageCount; page++) {
    const res = page === 1 ? first : await queryAudioLibrary(client, userId, { ...p, page });
    assert(res.total === first.total, `total stable across pages (${res.total} vs ${first.total})`);
    assert(res.items.length === (page < first.pageCount ? PAGE_SIZE : first.total - PAGE_SIZE * (first.pageCount - 1)), `page ${page} size`);
    ids.push(...res.items.map((i) => i.id));
  }
  return { ids, first };
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required for the audio library integration suite.");
    process.exit(2);
  }
  console.log("\nAudio library server query (real PostgreSQL)\n");
  const tag = uid("al");
  const base = Date.UTC(2026, 0, 1);
  const userIds: string[] = [], podcastIds: string[] = [], assetIds: string[] = [];

  try {
    const A = (await client.user.create({ data: { email: `${tag}-a@example.test` } })).id;
    const B = (await client.user.create({ data: { email: `${tag}-b@example.test` } })).id;
    userIds.push(A, B);
    const mkShow = async (ownerId: string, n: string) => {
      const p = await client.podcast.create({ data: { name: `${tag} ${n}`, cadence: "recurring", ownerId } });
      podcastIds.push(p.id);
      return p.id;
    };
    const [showA1, showA2, showB] = [await mkShow(A, "A1"), await mkShow(A, "A2"), await mkShow(B, "B")];

    // 2,000 + 2,000 owner assets, 1,000 system, 50 legacy (never visible to users).
    const data = [];
    for (let i = 0; i < 5050; i++) {
      const f = fixture(i, tag, base);
      if (i < 2000) data.push({ ...f, ...(i % 5 === 0 ? { scope: "podcast_private", podcastId: i % 10 === 0 ? showA1 : showA2 } : { scope: "owner_private" }), ownerId: A });
      else if (i < 4000) data.push({ ...f, ...(i % 5 === 0 ? { scope: "podcast_private", podcastId: showB } : { scope: "owner_private" }), ownerId: B });
      else if (i < 5000) data.push({ ...f, scope: "shared_system" });
      else data.push({ ...f, scope: "legacy_global", legacyScopeReviewRequired: true });
    }
    for (let i = 0; i < data.length; i += 1000) await client.audioAsset.createMany({ data: data.slice(i, i + 1000) });
    const seeded = await client.audioAsset.findMany({ where: { name: { startsWith: tag } }, select: { id: true, name: true, ownerId: true, scope: true } });
    assetIds.push(...seeded.map((s) => s.id));
    const idOf = (i: number) => seeded.find((s) => s.name.startsWith(`${tag} Asset ${String(i).padStart(5, "0")}`))!.id;

    // Usage: A uses some of its own + system assets; B hammers the SAME system
    // assets far more, which must never leak into A's counts or order.
    const usage: { episodeId: string; assetId: string; cueType: string; ownerId: string }[] = [];
    for (const i of [...Array(2000).keys()].filter((i) => i % 8 === 0).concat([...Array(1000).keys()].map((k) => 4000 + k).filter((i) => i % 8 === 0))) {
      for (let k = 0; k < 1 + (i % 4); k++) usage.push({ episodeId: `${tag}-ep`, assetId: idOf(i), cueType: "stinger", ownerId: A });
      if (i >= 4000) for (let k = 0; k < 9; k++) usage.push({ episodeId: `${tag}-ep`, assetId: idOf(i), cueType: "stinger", ownerId: B });
    }
    await client.soundCueUsage.createMany({ data: usage });
    console.log(`       seeded ${data.length} assets, ${usage.length} usage rows`);

    const oA = await oracle(A, tag);
    const oB = await oracle(B, tag);
    const P = (raw: Record<string, string> = {}) => parseLibraryParams(raw);

    async function matches(userId: string, o: VM[], p: LibraryParams, label: string) {
      const res = await queryAudioLibrary(client, userId, p);
      const want = o.filter((r) => oracleFilter(r, p));
      const tabRows = o.filter((r) => inTab(r, p.tab));
      assert(res.total === want.length, `${label}: total ${res.total}, want ${want.length}`);
      assert(res.tabTotal === tabRows.length, `${label}: tabTotal ${res.tabTotal}, want ${tabRows.length}`);
      const kc: Record<string, number> = {};
      for (const r of tabRows) kc[r.kind] = (kc[r.kind] ?? 0) + 1;
      same(Object.entries(res.kindCounts).sort(), Object.entries(kc).sort(), `${label}: kind counts`);
      const wantIds = new Set(want.map((r) => r.id));
      for (const it of res.items) assert(wantIds.has(it.id), `${label}: ${it.id} should not be listed`);
      return { res, want };
    }

    await check("filter options = values occurring in the actor's whole library", async () => {
      const res = await queryAudioLibrary(client, A, P());
      const uniq = (v: (string | null)[]) => [...new Set(v.filter((x): x is string => !!x))].sort();
      same([...res.options.energy].sort(), uniq(oA.map((r) => r.energy)), "energy");
      same([...res.options.genre].sort(), uniq(oA.map((r) => r.genre)), "genre");
      same([...res.options.mood].sort(), uniq(oA.flatMap((r) => r.moods)), "mood");
      same([...res.options.source].sort(), uniq(oA.map((r) => r.source)), "source");
    });

    await check("every tab matches the old client-side rules (both owners)", async () => {
      for (const tab of ["all", "mine", "system", "archived", "needs_rights", "failed"]) {
        await matches(A, oA, P({ tab }), `A ${tab}`);
        await matches(B, oB, P({ tab }), `B ${tab}`);
      }
    });

    await check("every filter, alone and combined, matches the oracle", async () => {
      const views: Record<string, string>[] = [
        { kind: "bed" }, { kind: "sfx" }, { kind: "highlight", tab: "archived" },
        { q: "drum" }, { q: "50% off_" }, { q: "theme" }, { q: "reaction" }, { q: "mystery" }, { q: "TENSE" }, { q: "rock" },
        { energy: NOT_SET }, { genre: NOT_SET }, { mood: NOT_SET }, { bpm: NOT_SET }, { duration: NOT_SET },
        ...ENERGY.map((energy) => ({ energy })), ...GENRES.map((genre) => ({ genre })), ...MOODS.filter(Boolean).map((mood) => ({ mood })),
        ...BPMS.map((b) => ({ bpm: b.key })), ...DURATIONS.map((d) => ({ duration: d.key })),
        { source: "seed" }, { source: "upload" }, { missing: "1" }, { show: showA1 }, { show: showA2 },
        { tab: "mine", kind: "bed", energy: "upbeat", bpm: "100to119" },
        { tab: "system", q: "asset 04", mood: "warm", duration: "30to120", missing: "1" },
        { tab: "needs_rights", genre: "rock", source: "upload" },
      ];
      for (const v of views) await matches(A, oA, P(v), `A ${JSON.stringify(v)}`);
    });

    await check("sorts follow the old comparator (missing values last, names ascending)", async () => {
      for (const sort of ["type", "name", "newest", "shortest", "longest", "bpm", "used"] as const) {
        for (const page of [1, 7]) {
          const res = await queryAudioLibrary(client, A, P({ sort, page: String(page) }));
          const byId = new Map(oA.map((r) => [r.id, r]));
          const rows = res.items.map((i) => byId.get(i.id)!);
          for (let k = 1; k < rows.length; k++) {
            const [x, y] = [rows[k - 1], rows[k]];
            const kx = sortKey(x, sort), ky = sortKey(y, sort);
            assert(kx <= ky, `${sort} p${page}: ${x.name} (${kx}) before ${y.name} (${ky})`);
            if (kx === ky && sort !== "newest" && x.isFixture && y.isFixture) assert(x.name <= y.name, `${sort} p${page}: name tie-break ${x.name} / ${y.name}`);
          }
          for (const it of res.items) assert(it.used === byId.get(it.id)!.used, `${sort}: used count is A's own (${it.used} vs ${byId.get(it.id)!.used})`);
        }
      }
    });

    await check("page walk: every row exactly once, no gaps, totals stable (3 views)", async () => {
      for (const [label, v] of [["all/type", {}], ["mine/used", { tab: "mine", sort: "used" }], ["bpm-sort, missing", { sort: "bpm", missing: "1" }]] as const) {
        const p = P(v as Record<string, string>);
        const { ids, first } = await walk(A, p);
        const want = oA.filter((r) => oracleFilter(r, p)).map((r) => r.id);
        assert(ids.length === first.total && first.total === want.length, `${label}: ${ids.length} walked, total ${first.total}, want ${want.length}`);
        assert(new Set(ids).size === ids.length, `${label}: duplicates across pages`);
        same([...ids].sort(), [...want].sort(), `${label}: walked set = oracle set`);
      }
    });

    await check("page past the end clamps to the last page; page < 1 to the first", async () => {
      const last = await queryAudioLibrary(client, A, P({ page: "99999" }));
      assert(last.page === last.pageCount && last.items.length > 0, `clamped to ${last.page}/${last.pageCount}`);
      const one = await queryAudioLibrary(client, A, P({ page: "-3" }));
      assert(one.page === 1, "page 1");
      const none = await queryAudioLibrary(client, A, P({ q: "no-such-asset-anywhere" }));
      assert(none.total === 0 && none.items.length === 0 && none.page === 1 && none.pageCount === 1, "empty result");
    });

    await check("isolation: neither owner ever sees the other's assets or legacy_global", async () => {
      const aIds = new Set(seeded.filter((s) => s.ownerId === A).map((s) => s.id));
      const bIds = new Set(seeded.filter((s) => s.ownerId === B).map((s) => s.id));
      const legacy = new Set(seeded.filter((s) => s.scope === "legacy_global").map((s) => s.id));
      for (const tab of ["all", "archived", "needs_rights"]) {
        const { ids: seenByB } = await walk(B, P({ tab }));
        assert(!seenByB.some((id) => aIds.has(id) || legacy.has(id)), `B/${tab} saw A's or legacy assets`);
        const { ids: seenByA } = await walk(A, P({ tab }));
        assert(!seenByA.some((id) => bIds.has(id) || legacy.has(id)), `A/${tab} saw B's or legacy assets`);
      }
    });

    await check("isolation: owner/show params cannot widen B's view", async () => {
      const attack = await queryAudioLibrary(client, B, parseLibraryParams({ ownerId: A, userId: A, tab: "mine" }));
      const plain = await queryAudioLibrary(client, B, P({ tab: "mine" }));
      same(attack.items, plain.items, "ownerId param ignored");
      const showOfA = await queryAudioLibrary(client, B, P({ show: showA1 }));
      assert(showOfA.total === 0, `B filtering by A's show sees ${showOfA.total}`);
      const ownShow = await queryAudioLibrary(client, B, P({ show: showB }));
      assert(ownShow.total > 0, "B's own show filter works");
    });

    await check("scale: one page query over the seeded library is fast", async () => {
      const t0 = Date.now();
      await queryAudioLibrary(client, A, P({ q: "asset", sort: "bpm", missing: "1", page: "3" }));
      const ms = Date.now() - t0;
      console.log(`       one filtered+sorted page took ${ms} ms`);
      assert(ms < 5000, `took ${ms} ms (> 5000)`);
    });
  } finally {
    await client.soundCueUsage.deleteMany({ where: { assetId: { in: assetIds } } });
    await client.audioAsset.deleteMany({ where: { id: { in: assetIds } } });
    await client.podcast.deleteMany({ where: { id: { in: podcastIds } } });
    await client.user.deleteMany({ where: { id: { in: userIds } } });
    await client.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
