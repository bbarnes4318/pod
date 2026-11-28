// Audio library view parameters: the ONE parse of the URL search params that
// both the server query (audioLibraryQuery.ts) and the client UI use, so the
// URL is the source of truth and state survives a reload.
//
// Client-safe: no Prisma, no Node imports. Owner identity is NEVER a view
// parameter: the session decides whose library is read (see the query module).

export const LIBRARY_TABS = ["all", "mine", "system", "archived", "needs_rights", "failed"] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];
export const TAB_LABELS: Record<LibraryTab, string> = {
  all: "All",
  mine: "My Library",
  system: "System Library",
  archived: "Archived",
  needs_rights: "Needs Rights Review",
  failed: "Failed",
};

export const KINDS = ["theme_intro", "theme_outro", "bed", "stinger", "sfx", "highlight"];
export const KIND_LABELS: Record<string, string> = {
  theme_intro: "Intro theme",
  theme_outro: "Outro theme",
  bed: "Music bed",
  stinger: "Stinger",
  sfx: "Reaction SFX",
  highlight: "Highlight",
};
export const NEEDS_RIGHTS = ["pending", "rejected", "expired", "revoked"];

/** Half-open ranges [min, max); null = unbounded. */
export const DURATIONS = [
  { key: "lt5", label: "Under 5s", min: null, max: 5_000 },
  { key: "5to30", label: "5s to 30s", min: 5_000, max: 30_000 },
  { key: "30to120", label: "30s to 2m", min: 30_000, max: 120_000 },
  { key: "gt120", label: "Over 2m", min: 120_000, max: null },
] as const;
export const BPMS = [
  { key: "lt100", label: "Under 100", min: null, max: 100 },
  { key: "100to119", label: "100 to 119", min: 100, max: 120 },
  { key: "120to134", label: "120 to 134", min: 120, max: 135 },
  { key: "gte135", label: "135 and over", min: 135, max: null },
] as const;
export const SORTS = [
  { key: "type", label: "Type, then name" },
  { key: "name", label: "Name" },
  { key: "newest", label: "Newest first" },
  { key: "shortest", label: "Shortest first" },
  { key: "longest", label: "Longest first" },
  { key: "bpm", label: "BPM, slowest first" },
  { key: "used", label: "Most used by you" },
] as const;
export type LibrarySort = (typeof SORTS)[number]["key"];

export const NOT_SET = "__not_set";
export const PAGE_SIZE = 40;
const MAX_PAGE = 100_000;
const MAX_TEXT = 200;

export interface LibraryParams {
  tab: LibraryTab;
  kind: string; // "" = any
  q: string;
  energy: string; // "" | NOT_SET | value
  genre: string;
  mood: string;
  bpm: string; // "" | NOT_SET | BPMS key
  duration: string; // "" | NOT_SET | DURATIONS key
  source: string; // "" | value
  show: string; // "" | Podcast.id (still owner-scoped by the query)
  missing: boolean;
  sort: LibrarySort;
  page: number; // 1-based; the query clamps it to the last page
}

export const DEFAULT_PARAMS: LibraryParams = {
  tab: "all", kind: "", q: "", energy: "", genre: "", mood: "", bpm: "", duration: "",
  source: "", show: "", missing: false, sort: "type", page: 1,
};

type RawParams = Record<string, string | string[] | undefined> | URLSearchParams;

/** Unknown keys (ownerId, userId, scope…) are ignored; bad values fall back to the default. */
export function parseLibraryParams(raw: RawParams): LibraryParams {
  const get = (k: string): string => {
    const v = raw instanceof URLSearchParams ? raw.get(k) : raw[k];
    return (Array.isArray(v) ? v[0] : v ?? "").trim().slice(0, MAX_TEXT);
  };
  const oneOf = (v: string, allowed: readonly string[]) => (allowed.includes(v) ? v : "");
  const bucket = (v: string, list: readonly { key: string }[]) => (v === NOT_SET ? v : oneOf(v, list.map((b) => b.key)));
  const page = Math.floor(Number(get("page")));
  const sort = get("sort");
  return {
    tab: (oneOf(get("tab"), LIBRARY_TABS) || "all") as LibraryTab,
    kind: oneOf(get("kind"), KINDS),
    q: get("q"),
    energy: get("energy"),
    genre: get("genre"),
    mood: get("mood"),
    bpm: bucket(get("bpm"), BPMS),
    duration: bucket(get("duration"), DURATIONS),
    source: get("source"),
    show: get("show"),
    missing: get("missing") === "1",
    sort: (oneOf(sort, SORTS.map((s) => s.key)) || "type") as LibrarySort,
    page: Number.isFinite(page) ? Math.min(MAX_PAGE, Math.max(1, page)) : 1,
  };
}

/** Query string for `p`, omitting defaults (so a clean view has a clean URL). */
export function toLibrarySearch(p: LibraryParams): string {
  const out = new URLSearchParams();
  for (const k of Object.keys(DEFAULT_PARAMS) as (keyof LibraryParams)[]) {
    const v = p[k];
    if (v === DEFAULT_PARAMS[k]) continue;
    out.set(k, typeof v === "boolean" ? "1" : String(v));
  }
  const s = out.toString();
  return s ? `?${s}` : "";
}
