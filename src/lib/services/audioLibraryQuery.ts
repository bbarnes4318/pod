// Server-side filter / sort / page for the owner audio library (/studio/audio).
//
// Why SQL and not a Prisma `where`: the library filters and sorts on EFFECTIVE
// metadata — energy and BPM come from the reviewed cue metadata when the asset
// has it, else from its own `energy:` / `bpm:` tags (see
// src/lib/audio/assetMetadata.ts), and "used" is a count from another table.
// A Prisma where cannot express "JSON field, trimmed, else last matching tag".
// So the derivation lives in ONE SQL CTE below, mirroring parseAssetMetadata +
// the library's view-model exactly, and every query reads from it.
//
// Ownership: the actor's user id comes from the SESSION (the caller), never
// from the view params. Every query is built on the visibility CTE, which is
// the SQL twin of visibleAssetWhere() for a user actor: shared system assets +
// the user's own private ones, never legacy_global, never another owner's.
// Rows are then loaded through Prisma with visibleAssetWhere() again.
//
// ponytail: effective fields are derived per query (a JSON/tag parse over the
// actor's visible rows). Fine for tens of thousands of assets; if a library
// grows past that, store them as generated columns and index them.

import { Prisma, type PrismaClient } from "@prisma/client";
import { BPMS, DURATIONS, KINDS, KIND_LABELS, NEEDS_RIGHTS, NOT_SET, PAGE_SIZE, type LibraryParams } from "@/lib/audio/libraryParams";

type DbLike = PrismaClient | Prisma.TransactionClient;

const trim = (expr: string) => `regexp_replace(${expr}, '^[[:space:]]+|[[:space:]]+$', '', 'g')`;

/** The actor's visible rows plus their effective metadata. */
function effCte(userId: string): Prisma.Sql {
  if (!userId) throw new Error("audio library query needs a session user id");
  return Prisma.sql`WITH eff AS (
  SELECT a."id", a."name", a."kind", a."category", a."source", a."scope", a."isArchived",
         a."rightsStatus", a."legacyScopeReviewRequired", a."processingStatus", a."podcastId",
         a."createdAt", a."tags", NULLIF(a."durationMs", 0) AS dur,
         CASE WHEN cm.has_cue AND cm.cue_energy IS NOT NULL THEN cm.cue_energy ELSE tg.tag_energy END AS energy,
         COALESCE(CASE WHEN cm.has_cue THEN cm.cue_bpm END, NULLIF(tg.tag_bpm, 0)) AS bpm,
         CASE WHEN cm.has_cue THEN cm.cue_genre END AS genre,
         CASE WHEN cm.has_cue THEN cm.cue_moods ELSE '{}'::text[] END AS moods
  FROM "AudioAsset" a
  CROSS JOIN LATERAL (
    SELECT a."metadataState" <> 'unclassified' AS has_cue,
      CASE WHEN jsonb_typeof(c->'energy') = 'string' THEN NULLIF(${Prisma.raw(trim("c->>'energy'"))}, '') END AS cue_energy,
      CASE WHEN jsonb_typeof(c->'genre') = 'string' THEN NULLIF(${Prisma.raw(trim("c->>'genre'"))}, '') END AS cue_genre,
      CASE WHEN jsonb_typeof(c->'bpm') = 'number' THEN NULLIF((c->>'bpm')::numeric, 0) END AS cue_bpm,
      CASE WHEN jsonb_typeof(c->'moods') = 'array'
        THEN ARRAY(SELECT m #>> '{}' FROM jsonb_array_elements(c->'moods') m WHERE jsonb_typeof(m) = 'string')
        ELSE '{}'::text[] END AS cue_moods
    FROM (SELECT CASE WHEN jsonb_typeof(a."cueMetadata") = 'object' THEN a."cueMetadata" ELSE '{}'::jsonb END AS c) x
  ) cm
  CROSS JOIN LATERAL (
    SELECT array_agg(${Prisma.raw(trim("lower(t.v)"))} ORDER BY t.i) AS tl
    FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(a."tags") = 'array' THEN a."tags" ELSE '[]'::jsonb END) WITH ORDINALITY t(v, i)
  ) tn
  CROSS JOIN LATERAL (
    SELECT
      (SELECT CASE
          WHEN r LIKE 'urgent%' OR r LIKE 'driving%' THEN 'urgent/driving'
          WHEN r LIKE 'dark%' OR r LIKE 'tense%' THEN 'dark/tense'
          WHEN r LIKE 'neutral%' OR r LIKE 'underscore%' THEN 'neutral'
          WHEN r LIKE 'upbeat%' OR r LIKE 'happy%' THEN 'upbeat'
          WHEN r LIKE 'cinematic%' OR r LIKE 'epic%' THEN 'cinematic'
        END
       FROM (SELECT ${Prisma.raw(trim("substr(u.v, 8)"))} AS r FROM unnest(tn.tl) WITH ORDINALITY u(v, i)
             WHERE u.v LIKE 'energy:%' ORDER BY u.i DESC LIMIT 1) last_energy) AS tag_energy,
      (SELECT substring(u.v from '^bpm:[[:space:]]*([+-]?[0-9]+)')::numeric FROM unnest(tn.tl) WITH ORDINALITY u(v, i)
        WHERE u.v ~ '^bpm:[[:space:]]*[+-]?[0-9]' ORDER BY u.i DESC LIMIT 1) AS tag_bpm
  ) tg
  WHERE (a."scope" = 'shared_system' OR (a."scope" IN ('owner_private', 'podcast_private') AND a."ownerId" = ${userId}))
)`;
}

function tabSql(tab: LibraryParams["tab"]): Prisma.Sql {
  switch (tab) {
    case "mine": return Prisma.sql`e."scope" IN ('owner_private', 'podcast_private') AND NOT e."isArchived"`;
    case "system": return Prisma.sql`e."scope" = 'shared_system' AND NOT e."isArchived"`;
    case "archived": return Prisma.sql`e."isArchived"`;
    case "needs_rights": return Prisma.sql`(e."rightsStatus" IN (${Prisma.join(NEEDS_RIGHTS)}) OR e."legacyScopeReviewRequired")`;
    case "failed": return Prisma.sql`e."processingStatus" = 'failed'`;
    default: return Prisma.sql`NOT e."isArchived"`;
  }
}

function rangeSql(col: string, wanted: string, buckets: readonly { key: string; min: number | null; max: number | null }[]): Prisma.Sql | null {
  if (!wanted) return null;
  if (wanted === NOT_SET) return Prisma.sql`${Prisma.raw(col)} IS NULL`;
  const b = buckets.find((x) => x.key === wanted);
  if (!b) return null;
  const parts = [Prisma.sql`${Prisma.raw(col)} IS NOT NULL`];
  if (b.min != null) parts.push(Prisma.sql`${Prisma.raw(col)} >= ${b.min}`);
  if (b.max != null) parts.push(Prisma.sql`${Prisma.raw(col)} < ${b.max}`);
  return Prisma.join(parts, " AND ");
}

const likeEscape = (s: string) => s.replace(/[!%_]/g, (c) => `!${c}`);

/** Every filter as one SQL boolean over `e` (an eff row). */
export function buildWhere(p: LibraryParams): Prisma.Sql {
  const parts: Prisma.Sql[] = [tabSql(p.tab)];
  if (p.kind) parts.push(Prisma.sql`e."kind" = ${p.kind}`);
  const needle = p.q.toLowerCase();
  if (needle) {
    const pat = `%${likeEscape(needle)}%`;
    const labelKinds = KINDS.filter((k) => KIND_LABELS[k].toLowerCase().includes(needle));
    parts.push(Prisma.sql`(e."name" ILIKE ${pat} ESCAPE '!' OR e."category" ILIKE ${pat} ESCAPE '!'
      OR e.genre ILIKE ${pat} ESCAPE '!'
      OR EXISTS (SELECT 1 FROM unnest(e.moods) m WHERE m ILIKE ${pat} ESCAPE '!')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(e."tags") = 'array' THEN e."tags" ELSE '[]'::jsonb END) t WHERE t ILIKE ${pat} ESCAPE '!')
      ${labelKinds.length ? Prisma.sql`OR e."kind" IN (${Prisma.join(labelKinds)})` : Prisma.empty}
      OR (e."kind" NOT IN (${Prisma.join(KINDS)}) AND e."kind" ILIKE ${pat} ESCAPE '!'))`);
  }
  for (const col of ["energy", "genre"] as const) {
    const v = p[col];
    if (v) parts.push(v === NOT_SET ? Prisma.sql`e.${Prisma.raw(col)} IS NULL` : Prisma.sql`e.${Prisma.raw(col)} = ${v}`);
  }
  if (p.mood) parts.push(p.mood === NOT_SET ? Prisma.sql`cardinality(e.moods) = 0` : Prisma.sql`${p.mood} = ANY(e.moods)`);
  const bpm = rangeSql("e.bpm", p.bpm, BPMS);
  if (bpm) parts.push(bpm);
  const dur = rangeSql("e.dur", p.duration, DURATIONS);
  if (dur) parts.push(dur);
  if (p.source) parts.push(Prisma.sql`e."source" = ${p.source}`);
  if (p.show) parts.push(Prisma.sql`e."scope" = 'podcast_private' AND e."podcastId" = ${p.show}`);
  if (p.missing) parts.push(Prisma.sql`(e.dur IS NULL OR e.energy IS NULL OR e.bpm IS NULL OR e.genre IS NULL OR cardinality(e.moods) = 0)`);
  return Prisma.join(parts.map((s) => Prisma.sql`(${s})`), " AND ");
}

/** Sort as ORDER BY. Rows without the sorted value go last; `id` makes every
 *  order total, so OFFSET pages never repeat or skip a row. */
export function buildOrderBy(sort: LibraryParams["sort"]): Prisma.Sql {
  const tail = Prisma.sql`e."name" ASC, e."id" ASC`;
  switch (sort) {
    case "name": return tail;
    case "newest": return Prisma.sql`e."createdAt" DESC, e."id" ASC`;
    case "shortest": return Prisma.sql`e.dur ASC NULLS LAST, ${tail}`;
    case "longest": return Prisma.sql`e.dur DESC NULLS LAST, ${tail}`;
    case "bpm": return Prisma.sql`e.bpm ASC NULLS LAST, ${tail}`;
    case "used": return Prisma.sql`COALESCE(u.n, 0) DESC, ${tail}`;
    default: return Prisma.sql`COALESCE(array_position(ARRAY[${Prisma.join(KINDS)}]::text[], e."kind"), 0) ASC, ${tail}`;
  }
}

export function clampPage(page: number, total: number): number {
  const last = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return Math.min(last, Math.max(1, Math.floor(page) || 1));
}

export function buildAudioLibraryQuery(userId: string, p: LibraryParams) {
  const eff = effCte(userId);
  const where = buildWhere(p);
  const orderBy = buildOrderBy(p.sort);
  return {
    where,
    orderBy,
    count: Prisma.sql`${eff} SELECT count(*)::int AS n FROM eff e WHERE ${where}`,
    /** Per-kind counts for the current tab only (the type buttons). */
    kindCounts: Prisma.sql`${eff} SELECT e."kind" AS kind, count(*)::int AS n FROM eff e WHERE ${tabSql(p.tab)} GROUP BY e."kind"`,
    /** Filter options = values that occur anywhere in this actor's library. */
    options: Prisma.sql`${eff} SELECT
      ARRAY(SELECT DISTINCT energy FROM eff WHERE energy IS NOT NULL ORDER BY 1) AS energy,
      ARRAY(SELECT DISTINCT genre FROM eff WHERE genre IS NOT NULL ORDER BY 1) AS genre,
      ARRAY(SELECT DISTINCT m FROM eff, unnest(eff.moods) m WHERE m <> '' ORDER BY 1) AS mood,
      ARRAY(SELECT DISTINCT "source" FROM eff WHERE "source" <> '' ORDER BY 1) AS source`,
    list: (page: number) => Prisma.sql`${eff}
      SELECT e."id" AS id, COALESCE(u.n, 0)::int AS used FROM eff e
      LEFT JOIN (SELECT "assetId", count(*) AS n FROM "SoundCueUsage" WHERE "ownerId" = ${userId} GROUP BY "assetId") u ON u."assetId" = e."id"
      WHERE ${where} ORDER BY ${orderBy} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
  };
}

export interface AudioLibraryPage {
  items: Array<{ id: string; used: number }>;
  total: number; // rows matching every filter
  tabTotal: number; // rows in the current tab, before the other filters
  kindCounts: Record<string, number>;
  options: { energy: string[]; genre: string[]; mood: string[]; source: string[] };
  page: number; // clamped
  pageCount: number;
}

export async function queryAudioLibrary(dbi: DbLike, userId: string, p: LibraryParams): Promise<AudioLibraryPage> {
  const q = buildAudioLibraryQuery(userId, p);
  const [countRows, kindRows, optionRows] = await Promise.all([
    dbi.$queryRaw<{ n: number }[]>(q.count),
    dbi.$queryRaw<{ kind: string; n: number }[]>(q.kindCounts),
    dbi.$queryRaw<AudioLibraryPage["options"][]>(q.options),
  ]);
  const total = countRows[0]?.n ?? 0;
  const page = clampPage(p.page, total);
  const items = total ? await dbi.$queryRaw<{ id: string; used: number }[]>(q.list(page)) : [];
  const kindCounts = Object.fromEntries(kindRows.map((r) => [r.kind, r.n]));
  return {
    items,
    total,
    tabTotal: kindRows.reduce((s, r) => s + r.n, 0),
    kindCounts,
    options: optionRows[0] ?? { energy: [], genre: [], mood: [], source: [] },
    page,
    pageCount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
  };
}
