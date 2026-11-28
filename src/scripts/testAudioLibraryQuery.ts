// Audio library server query: pure query-building checks. No database.
// Run: npx tsx src/scripts/testAudioLibraryQuery.ts
//
// Proves the URL params -> SQL mapping (filters -> WHERE, sort -> ORDER BY),
// page clamping, and that owner scoping cannot be bypassed through params.
// The real-Postgres behaviour is proven by src/scripts/integration/audioLibrary.ts.

import { buildAudioLibraryQuery, buildOrderBy, buildWhere, clampPage } from "../lib/services/audioLibraryQuery";
import { DEFAULT_PARAMS, NOT_SET, PAGE_SIZE, parseLibraryParams, toLibrarySearch } from "../lib/audio/libraryParams";

let passed = 0, failed = 0;
function check(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (err) { failed++; console.error(`  FAIL ${name}\n       ${(err as Error).message}`); }
}
function assert(c: unknown, m: string) { if (!c) throw new Error(m); }
const p = (raw: Record<string, string | string[]>) => parseLibraryParams(raw);

// --- params ---------------------------------------------------------------
check("empty params = defaults; clean URL", () => {
  assert(JSON.stringify(p({})) === JSON.stringify(DEFAULT_PARAMS), "defaults");
  assert(toLibrarySearch(p({})) === "", "no query string for defaults");
});
check("bad values fall back to defaults", () => {
  const r = p({ tab: "everything", kind: "nuke", bpm: "fast", duration: "1h", sort: "random()", missing: "yes" });
  assert(r.tab === "all" && r.kind === "" && r.bpm === "" && r.duration === "" && r.sort === "type" && r.missing === false, JSON.stringify(r));
});
check("valid values survive + round-trip through the URL", () => {
  const raw = { tab: "mine", kind: "bed", q: "drum", energy: "upbeat", genre: NOT_SET, mood: "tense", bpm: "100to119", duration: NOT_SET, source: "seed", show: "pod-1", missing: "1", sort: "bpm", page: "3" };
  const r = p(raw);
  assert(r.tab === "mine" && r.kind === "bed" && r.bpm === "100to119" && r.duration === NOT_SET && r.missing && r.sort === "bpm" && r.page === 3, JSON.stringify(r));
  const again = parseLibraryParams(new URLSearchParams(toLibrarySearch(r).slice(1)));
  assert(JSON.stringify(again) === JSON.stringify(r), "round trip");
});
check("page is clamped to [1, 100000] and integer", () => {
  for (const [v, want] of [["0", 1], ["-5", 1], ["abc", 1], ["2.9", 2], ["1e9", 100_000], ["", 1]] as const) {
    assert(p({ page: v }).page === want, `page ${v} -> ${p({ page: v }).page}, want ${want}`);
  }
});
check("array values take the first; text is trimmed and bounded", () => {
  const r = p({ q: ["  a  ", "b"], energy: "x".repeat(500) });
  assert(r.q === "a" && r.energy.length === 200, JSON.stringify(r));
});
check("owner keys in params are ignored", () => {
  const r = p({ ownerId: "victim", userId: "victim", scope: "legacy_global" }) as unknown as Record<string, unknown>;
  assert(Object.keys(r).sort().join() === Object.keys(DEFAULT_PARAMS).sort().join(), "no extra keys");
  assert(!JSON.stringify(r).includes("victim"), "no victim id");
});

// --- clampPage --------------------------------------------------------------
check("clampPage clamps to the last page", () => {
  assert(clampPage(5, 0) === 1, "empty -> 1");
  assert(clampPage(3, PAGE_SIZE * 2 + 1) === 3, "in range");
  assert(clampPage(4, PAGE_SIZE * 2 + 1) === 3, "past end -> last");
  assert(clampPage(0, 100) === 1 && clampPage(NaN, 100) === 1, "below 1 -> 1");
});

// --- WHERE ------------------------------------------------------------------
check("tabs map to the same rules the UI used", () => {
  const w = (tab: string) => buildWhere(p({ tab })).sql;
  assert(w("all").includes(`NOT e."isArchived"`), "all hides archived");
  assert(w("mine").includes(`'owner_private', 'podcast_private'`) && w("mine").includes("NOT e.\"isArchived\""), "mine");
  assert(w("system").includes(`e."scope" = 'shared_system'`), "system");
  assert(w("archived") === `(e."isArchived")`, "archived");
  const nr = buildWhere(p({ tab: "needs_rights" }));
  assert(nr.sql.includes("legacyScopeReviewRequired") && ["pending", "rejected", "expired", "revoked"].every((s) => nr.values.includes(s)), "needs_rights");
  assert(w("failed").includes(`'failed'`), "failed");
});
check("filters become bound parameters, never inlined text", () => {
  const w = buildWhere(p({ kind: "bed", energy: "upbeat'; DROP TABLE x;--", source: "seed", show: "pod-9", mood: "tense" }));
  assert(!w.sql.includes("DROP TABLE"), "value not inlined");
  for (const v of ["bed", "upbeat'; DROP TABLE x;--", "seed", "pod-9", "tense"]) assert(w.values.includes(v), `value ${v} bound`);
  assert(w.sql.includes(`e."podcastId" = ?`) && w.sql.includes("'podcast_private'"), "show = podcast_private for that show");
});
check("not-set and range buckets", () => {
  const w = buildWhere(p({ energy: NOT_SET, genre: NOT_SET, mood: NOT_SET, bpm: "100to119", duration: NOT_SET }));
  assert(w.sql.includes("e.energy IS NULL") && w.sql.includes("e.genre IS NULL") && w.sql.includes("cardinality(e.moods) = 0"), "not set");
  assert(w.sql.includes("e.bpm >= ?") && w.sql.includes("e.bpm < ?") && w.values.includes(100) && w.values.includes(120), "bpm range");
  assert(w.sql.includes("e.dur IS NULL"), "duration not set");
  const open = buildWhere(p({ bpm: "gte135", duration: "lt5" }));
  assert(open.sql.includes("e.bpm >= ?") && !open.sql.includes("e.bpm < ?") && open.sql.includes("e.dur < ?") && !open.sql.includes("e.dur >= ?"), "open-ended buckets");
});
check("search escapes LIKE wildcards and matches kind labels", () => {
  const w = buildWhere(p({ q: "50%_Off!" }));
  assert(w.values.includes("%50!%!_off!!%"), `escaped pattern, got ${JSON.stringify(w.values)}`);
  const t = buildWhere(p({ q: "theme" }));
  assert(t.values.includes("theme_intro") && t.values.includes("theme_outro") && t.sql.includes(`e."kind" IN (?,?)`), "label match -> kinds");
  assert(!buildWhere(p({ q: "zzz" })).sql.includes(`OR e."kind" IN`), "no label match -> no IN ()");
});
check("missing-only checks every metadata field", () => {
  const w = buildWhere(p({ missing: "1" })).sql;
  for (const f of ["e.dur IS NULL", "e.energy IS NULL", "e.bpm IS NULL", "e.genre IS NULL", "cardinality(e.moods) = 0"]) assert(w.includes(f), f);
});

// --- ORDER BY ---------------------------------------------------------------
check("every sort is total (ends in id) and puts missing values last", () => {
  for (const s of ["type", "name", "newest", "shortest", "longest", "bpm", "used"] as const) {
    const o = buildOrderBy(s).sql;
    assert(/e\."id" ASC$/.test(o), `${s} ends with id: ${o}`);
  }
  assert(buildOrderBy("shortest").sql.startsWith("e.dur ASC NULLS LAST"), "shortest");
  assert(buildOrderBy("longest").sql.startsWith("e.dur DESC NULLS LAST"), "longest");
  assert(buildOrderBy("bpm").sql.startsWith("e.bpm ASC NULLS LAST"), "bpm");
  assert(buildOrderBy("newest").sql.startsWith(`e."createdAt" DESC`), "newest");
  assert(buildOrderBy("used").sql.startsWith("COALESCE(u.n, 0) DESC"), "used");
  assert(buildOrderBy("type").sql.includes("array_position"), "type order");
});

// --- owner scoping ----------------------------------------------------------
check("owner scoping comes from the session id and cannot be bypassed via params", () => {
  const attack = parseLibraryParams({ ownerId: "user-B", userId: "user-B", show: "pod-of-B", tab: "mine", q: "' OR 1=1 --" });
  const q = buildAudioLibraryQuery("user-A", attack);
  const scope = `(a."scope" = 'shared_system' OR (a."scope" IN ('owner_private', 'podcast_private') AND a."ownerId" = ?))`;
  for (const [name, s] of [["count", q.count], ["kindCounts", q.kindCounts], ["options", q.options], ["list", q.list(2)]] as const) {
    assert(s.sql.includes(scope), `${name} carries the visibility clause`);
    assert(s.values.includes("user-A"), `${name} binds the session user`);
    assert(!s.values.includes("user-B"), `${name} never binds the param owner`);
    assert(s.sql.includes(`FROM "AudioAsset" a`) && (s.sql.match(/FROM "AudioAsset"/g) ?? []).length === 1, `${name} reads assets only through the scoped CTE`);
  }
  assert(q.list(1).sql.includes(`"SoundCueUsage" WHERE "ownerId" = ?`), "usage counts are this owner's only");
  assert(!q.count.sql.includes("legacy_global"), "never legacy_global");
  let threw = false;
  try { buildAudioLibraryQuery("", attack); } catch { threw = true; }
  assert(threw, "no session id -> refuses to build");
});
check("list pages with LIMIT/OFFSET", () => {
  const l = buildAudioLibraryQuery("u", DEFAULT_PARAMS).list(3);
  assert(l.sql.includes("LIMIT ? OFFSET ?") && l.values.includes(PAGE_SIZE) && l.values.includes(PAGE_SIZE * 2), "page 3 offset");
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
