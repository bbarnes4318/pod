"use client";

// Audio library: browse, filter, sort, preview and manage sound assets.
//
// Filtering, sorting and paging happen on the SERVER
// (src/lib/services/audioLibraryQuery.ts). The URL holds the view — tab,
// filters, sort and page — so it survives a reload and can be shared; this
// component renders one page and rewrites the URL.
//
// Previews play in the Studio player through the AUTHORIZED
// /api/audio-assets/<id>/preview route — never a storage URL. Every rule
// (who sees what, who may archive) is server-side; this surface presents it.
//
// Metadata is shown exactly as stored. A field an asset does not carry reads
// "not set"; it is never hidden and never guessed. Energy and BPM can come
// from two stored places, and the row says which: the reviewed cue metadata
// (verified or suggested), or the asset's own `energy:` / `bpm:` tags.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import type { SafeAudioAssetDto } from "@/lib/services/audioAssetAccess";
import type { AudioLibraryPage } from "@/lib/services/audioLibraryQuery";
import { parseAssetMetadata } from "@/lib/audio/assetMetadata";
import {
  BPMS, DEFAULT_PARAMS, DURATIONS, KINDS, KIND_LABELS, LIBRARY_TABS, NEEDS_RIGHTS, NOT_SET, PAGE_SIZE, SORTS, TAB_LABELS,
  toLibrarySearch, type LibraryParams,
} from "@/lib/audio/libraryParams";
import { archiveMyAudioAsset, restoreMyAudioAsset, uploadMyAudioAsset, type AssetMetaDto } from "./actions";
import { useStudioAudio } from "../StudioAudio";
import { Icon } from "../StudioIcons";

const SFX_CATEGORIES = ["laugh", "crowd", "airhorn", "buzzer", "rimshot", "whoosh", "impact"];

function fmtDuration(ms: number | null): string {
  if (!ms) return "";
  const s = Math.round(ms / 1000);
  if (s < 1) return `${ms}ms`;
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

type SelectKey = "energy" | "genre" | "mood" | "bpm" | "duration" | "source" | "show";

export default function AudioLibrary(props: {
  initialAssets: SafeAudioAssetDto[];
  podcasts: Array<{ id: string; name: string }>;
  usage: Record<string, number>;
  meta: Record<string, AssetMetaDto>;
  paging: Omit<AudioLibraryPage, "items">;
  params: LibraryParams;
}) {
  const { paging } = props;
  const router = useRouter();
  const [navigating, startNav] = useTransition();
  // Shows the requested view at once while the server renders it.
  const [view, setView] = useOptimistic<LibraryParams>({ ...props.params, page: paging.page });
  const [q, setQ] = useState(props.params.q);
  const [syncedQ, setSyncedQ] = useState(props.params.q);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [status, setStatus] = useState<string>("");
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement | null>(null);
  const [uploadScope, setUploadScope] = useState<"owner_private" | "podcast_private">("owner_private");
  const [uploadKind, setUploadKind] = useState("stinger");
  const player = useStudioAudio();

  // The URL's search text changed (back/forward, a shared link): show it,
  // unless the person is typing in the box — then their text wins.
  if (props.params.q !== syncedQ) {
    setSyncedQ(props.params.q);
    const typing = typeof document !== "undefined" && document.activeElement?.getAttribute("type") === "search";
    if (!typing) setQ(props.params.q);
  }

  /** Change the view. Anything but a page change starts again at page 1. */
  const go = (patch: Partial<LibraryParams>) => {
    const next: LibraryParams = { ...view, page: 1, ...patch };
    startNav(() => {
      setView(next);
      router.replace(`/studio/audio${toLibrarySearch(next)}`, { scroll: false });
    });
  };
  const onSearch = (value: string) => {
    setQ(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => go({ q: value.trim() }), 300);
  };

  // One view-model per asset: the DTO plus its stored metadata, resolved once.
  const rows = useMemo(() => props.initialAssets.map((a) => {
    const cue = props.meta[a.id];
    const hasCue = !!cue && cue.state !== "unclassified";
    const tags = parseAssetMetadata({ name: a.name, kind: a.kind, category: a.category, tags: a.tags });
    const cueLabel = cue?.state === "verified" ? "verified" : "suggested";
    const energyValue = (hasCue && cue.energy) || tags.energyFamily || null;
    const bpmValue = (hasCue && cue.bpm) || tags.bpm || null;
    const fields = {
      energy: energyValue,
      energyFrom: energyValue ? (hasCue && cue.energy ? cueLabel : "tag") : null,
      bpm: bpmValue,
      bpmFrom: bpmValue ? (hasCue && cue.bpm ? cueLabel : "tag") : null,
      genre: (hasCue && cue.genre) || null,
      moods: hasCue ? cue.moods : [],
      source: cue?.source ?? null,
    };
    const missing = [
      !a.durationMs && "duration",
      !fields.energy && "energy",
      !fields.bpm && "BPM",
      !fields.genre && "genre",
      fields.moods.length === 0 && "mood",
    ].filter(Boolean) as string[];
    return { a, ...fields, cueState: cue?.state ?? "unclassified", cueLabel, missing, used: props.usage[a.id] ?? 0 };
  }), [props.initialAssets, props.meta, props.usage]);

  const showNames = useMemo(() => new Map(props.podcasts.map((p) => [p.id, p.name])), [props.podcasts]);
  const filtersOn = !!(view.kind || view.q || view.energy || view.genre || view.mood || view.bpm || view.duration || view.source || view.show || view.missing);
  const clearFilters = () => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    setQ("");
    go({ ...DEFAULT_PARAMS, tab: view.tab, sort: view.sort });
  };
  const pageHref = (page: number) => `/studio/audio${toLibrarySearch({ ...view, page })}`;
  const first = paging.total ? (paging.page - 1) * PAGE_SIZE + 1 : 0;
  const last = Math.min(paging.total, paging.page * PAGE_SIZE);

  const onUpload = (formData: FormData) => {
    setStatus("Uploading and validating…");
    startTransition(async () => {
      const res = await uploadMyAudioAsset(formData);
      if (res.success) {
        setStatus("Upload complete — the asset is ready.");
        formRef.current?.reset();
      } else {
        setStatus(res.error ?? "Upload failed.");
      }
    });
  };

  const select = (label: string, key: SelectKey, opts: { value: string; label: string }[], withNotSet = true) => (
    <label>
      {label}
      <select className="select" value={view[key]} onChange={(e) => go({ [key]: e.target.value })}>
        <option value="">Any</option>
        {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        {withNotSet && <option value={NOT_SET}>Not set</option>}
      </select>
    </label>
  );

  return (
    <div data-testid="audio-library" className="mam">
      <div className="mamMain">
        {/* Screen-reader-visible processing/status line; also visible text. */}
        <p aria-live="polite" role="status" data-testid="library-status" className="alStatus">
          {pending ? "Working…" : navigating ? "Loading…" : status}
        </p>

        <nav aria-label="Library filters" className="alChipRow">
          {LIBRARY_TABS.map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => go({ tab: f })}
              aria-pressed={view.tab === f}
              data-testid={`filter-${f}`}
            >
              {TAB_LABELS[f]}
            </button>
          ))}
          <a href="#audio-upload" className="mamJump">Upload audio</a>
        </nav>

        <div className="mamTypes" role="group" aria-label="Asset type">
          <button type="button" aria-pressed={view.kind === ""} onClick={() => go({ kind: "" })}>
            All types <span className="mamCount">{paging.tabTotal}</span>
          </button>
          {KINDS.map((k) => (
            <button key={k} type="button" aria-pressed={view.kind === k} onClick={() => go({ kind: k })}>
              {KIND_LABELS[k]} <span className="mamCount">{paging.kindCounts[k] ?? 0}</span>
            </button>
          ))}
        </div>

        <div className="mamFilters" role="search" aria-label="Search and filter assets">
          <label className="mamSearch">
            Search
            <input className="input" type="search" value={q} onChange={(e) => onSearch(e.target.value)} placeholder="Name, tag, mood or genre" />
          </label>
          {select("Energy", "energy", paging.options.energy.map((v) => ({ value: v, label: v })))}
          {select("BPM", "bpm", BPMS.map((b) => ({ value: b.key, label: b.label })))}
          {select("Genre", "genre", paging.options.genre.map((v) => ({ value: v, label: v })))}
          {select("Mood", "mood", paging.options.mood.map((v) => ({ value: v, label: v })))}
          {select("Duration", "duration", DURATIONS.map((d) => ({ value: d.key, label: d.label })))}
          {select("Source", "source", paging.options.source.map((v) => ({ value: v, label: v })), false)}
          {props.podcasts.length > 0 && select("Show", "show", props.podcasts.map((p) => ({ value: p.id, label: p.name })), false)}
          <label>
            Sort by
            <select className="select" value={view.sort} onChange={(e) => go({ sort: e.target.value as LibraryParams["sort"] })}>
              {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
          </label>
          <label className="mamCheck">
            <input type="checkbox" checked={view.missing} onChange={(e) => go({ missing: e.target.checked })} />
            Only assets missing metadata
          </label>
        </div>

        <p className="mamSummary">
          {paging.total.toLocaleString()} of {paging.tabTotal.toLocaleString()} asset{paging.tabTotal === 1 ? "" : "s"}
          {paging.total > PAGE_SIZE && <> · showing {first.toLocaleString()}–{last.toLocaleString()}</>}
          {filtersOn && <> · <button type="button" className="mamLink" onClick={clearFilters}>Clear filters</button></>}
        </p>

        {/* A list, not a table: nothing scrolls sideways, every control is a
            native button in tab order, and each row restacks on a phone. */}
        <ul className="mamList" data-testid="asset-table" aria-label="Audio assets">
          {rows.length === 0 && (
            <li className="mamEmpty" data-testid="empty-state">
              {filtersOn ? "No asset matches these filters." : "Nothing here yet."}
            </li>
          )}
          {rows.map(({ a, energy: e, energyFrom, bpm: b, bpmFrom, genre: g, moods, source: src, missing, used }) => {
            const trackId = `asset-${a.id}`;
            const playing = player.track?.id === trackId && player.playing;
            const needsRights = NEEDS_RIGHTS.includes(a.rightsStatus) || a.legacyScopeReviewRequired;
            const kindLabel = `${KIND_LABELS[a.kind] ?? a.kind}${a.category ? ` · ${a.category}` : ""}`;
            const dur = fmtDuration(a.durationMs);
            const showName = a.scope === "podcast_private" && a.podcastId ? showNames.get(a.podcastId) : undefined;
            return (
              <li key={a.id} data-testid={`asset-${a.id}`} className="mamRow" data-archived={a.isArchived ? "true" : undefined}>
                <button
                  type="button"
                  className="playBtn mamPlay"
                  data-playing={playing ? "true" : "false"}
                  aria-pressed={playing}
                  aria-label={playing ? `Stop preview of ${a.name}` : `Preview ${a.name}`}
                  data-testid={`preview-${a.id}`}
                  disabled={a.processingStatus !== "ready"}
                  // The authorized preview route — never a storage URL.
                  onClick={() => player.toggle({ id: trackId, src: a.previewPath, title: a.name, subtitle: kindLabel })}
                >
                  {playing ? Icon.pause : Icon.play}
                </button>

                <div className="mamWhat">
                  <span className="mamName">{a.name}{a.isArchived ? " (archived)" : ""}</span>
                  <span className="mamSub">
                    {kindLabel} · {showName ? `Show: ${showName}` : a.scopeLabel} · {dur || <em className="mamUnset">duration not set</em>}
                  </span>
                </div>

                <dl className="mamMeta">
                  <div><dt>Energy</dt><dd>{e ? <>{e} <span className="mamFrom">{energyFrom}</span></> : <em className="mamUnset">not set</em>}</dd></div>
                  <div><dt>BPM</dt><dd>{b ? <>{b} <span className="mamFrom">{bpmFrom}</span></> : <em className="mamUnset">not set</em>}</dd></div>
                  <div><dt>Genre</dt><dd>{g ?? <em className="mamUnset">not set</em>}</dd></div>
                  <div><dt>Mood</dt><dd>{moods.length ? moods.join(", ") : <em className="mamUnset">not set</em>}</dd></div>
                  <div><dt>Source</dt><dd>{src ?? <em className="mamUnset">not set</em>}</dd></div>
                  <div><dt>Licence</dt><dd>{a.licenseStatus}</dd></div>
                  <div>
                    <dt>Rights</dt>
                    <dd>{a.rightsStatus}{needsRights && <strong> — needs review</strong>}</dd>
                  </div>
                  <div><dt>Used by you</dt><dd>{used} time{used === 1 ? "" : "s"}</dd></div>
                  {a.processingStatus !== "ready" && <div><dt>Status</dt><dd>{a.processingStatus}</dd></div>}
                </dl>

                {(a.tags.length > 0 || missing.length > 0) && (
                  <div className="mamTags">
                    {a.tags.map((t) => <span key={t} className="mamTag">{t}</span>)}
                    {missing.length > 0 && <span className="mamMissing">Missing: {missing.join(", ")}</span>}
                  </div>
                )}

                <div className="mamActions">
                  {a.scope !== "shared_system" && !a.isArchived && (
                    <button type="button" disabled={pending} data-testid={`archive-${a.id}`}
                      onClick={() => startTransition(async () => { const r = await archiveMyAudioAsset(a.id); setStatus(r.success ? "Archived." : r.error ?? "Failed."); })}>
                      Archive
                    </button>
                  )}
                  {a.scope !== "shared_system" && a.isArchived && (
                    <button type="button" disabled={pending} data-testid={`restore-${a.id}`}
                      onClick={() => startTransition(async () => { const r = await restoreMyAudioAsset(a.id); setStatus(r.success ? "Restored." : r.error ?? "Failed."); })}>
                      Restore
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {paging.pageCount > 1 && (
          <nav aria-label="Pages" className="mamPager" data-testid="library-pager">
            {paging.page > 1
              ? <Link href={pageHref(paging.page - 1)} scroll={false} className="mamMore" data-testid="page-prev">Previous {PAGE_SIZE}</Link>
              : <span />}
            <span aria-current="page">Page {paging.page.toLocaleString()} of {paging.pageCount.toLocaleString()}</span>
            {paging.page < paging.pageCount
              ? <Link href={pageHref(paging.page + 1)} scroll={false} className="mamMore" data-testid="page-next">Next {Math.min(PAGE_SIZE, paging.total - last)}</Link>
              : <span />}
          </nav>
        )}
      </div>

      <section aria-label="Upload a new asset" className="alUpload mamUpload" id="audio-upload">
        <h2 className="mt-0">Upload audio</h2>
        <form ref={formRef} action={onUpload} data-testid="upload-form">
          <div className="alFieldGrid">
            <label>Name <input name="name" required maxLength={200} data-testid="upload-name" /></label>
            <label>Kind{" "}
              <select name="kind" value={uploadKind} onChange={(e) => setUploadKind(e.target.value)} data-testid="upload-kind">
                {KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
              </select>
            </label>
            {uploadKind === "sfx" && (
              <label>SFX category{" "}
                <select name="category" data-testid="upload-category">
                  {SFX_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
            )}
            <label>Scope{" "}
              <select name="scope" value={uploadScope} onChange={(e) => setUploadScope(e.target.value as never)} data-testid="upload-scope">
                <option value="owner_private">My library (all my shows)</option>
                <option value="podcast_private">One show only</option>
              </select>
            </label>
            {uploadScope === "podcast_private" && (
              <label>Show{" "}
                <select name="podcastId" data-testid="upload-podcast">
                  {props.podcasts.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            )}
            <label>License name <input name="licenseName" placeholder="e.g. Original recording" data-testid="upload-license" /></label>
            <label>License status{" "}
              <select name="licenseStatus" defaultValue="original">
                {["original", "licensed", "public_domain", "cc0"].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label>Tags (comma-separated) <input name="tags" /></label>
            <label>Audio file <input type="file" name="file" accept="audio/*" required data-testid="upload-file" /></label>
            <label>Rights document (PDF/PNG/JPEG, optional) <input type="file" name="rightsDocument" accept=".pdf,.png,.jpg,.jpeg" /></label>
          </div>
          <label className="alBlockField">
            <input type="checkbox" name="rightsConfirmed" value="true" data-testid="upload-rights" />{" "}
            I confirm I hold the rights to use this audio in podcast production.
          </label>
          <label className="alBlockField">Rights notes <input name="rightsNotes" className="u-full" /></label>
          <button type="submit" disabled={pending} data-testid="upload-submit">Upload</button>
        </form>
      </section>
    </div>
  );
}
