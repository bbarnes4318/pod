"use client";

// Reusable multi-topic picker for the rundown builder (Studio now; Admin later).
// Search + Sport/League/Status/Readiness filters, editorial topic cards with
// talkability, readiness, evidence/source counts, scoped usage, a clear
// unavailability reason (never hidden), a research-brief preview, and
// keyboard-accessible multi-select. Only ELIGIBLE topics can be added; an
// ineligible card explains why but cannot be selected.

import React, { useMemo, useState } from "react";
import type { StudioTopicVM, TopicReadiness } from "@/lib/services/studioTopicPool";

const READINESS_LABEL: Record<TopicReadiness, string> = {
  ready: "Ready",
  needs_research: "Needs research",
  not_approved: "Not approved",
  weak_evidence: "Weak evidence",
};
const READINESS_CLASS: Record<TopicReadiness, string> = {
  ready: "chipSuccess",
  needs_research: "chipAccent",
  not_approved: "",
  weak_evidence: "",
};

/** Short chip labels for the shared eligibility WARNING codes (non-blocking). */
const WARNING_LABEL: Record<string, string> = {
  below_automatic_threshold: "below auto threshold",
  filter_mismatch: "outside auto filters",
  recently_used: "recently used",
  already_selected: "in this rundown",
  research_queued: "research queued",
  research_in_progress: "researching",
  research_failed: "research failed",
};

/** An authorized action a card may offer (Admin supplies these; Studio doesn't).
 *  The picker renders them but knows nothing about who may run them — the
 *  server re-checks authorization on every call. */
export interface TopicCardAction {
  /** Matches an EligibilityAction code from the shared contract. */
  code: string;
  label: string;
  run: (topicId: string) => void | Promise<void>;
}

export interface TopicRundownPickerProps {
  topics: StudioTopicVM[];
  selectedIds: string[];
  /** Toggle selection. The parent enforces max-count + mode rules and may reject. */
  onToggle: (id: string) => void;
  /** True in automatic mode — selection is disabled (the backend picks topics). */
  selectionDisabled?: boolean;
  /** Podcast is selected → usage labels say "this show". */
  podcastScoped?: boolean;
  /** Announce to screen readers (added/blocked). */
  announce?: (msg: string) => void;
  /**
   * EXTENSION POINT for authorized surfaces. Given a topic, return the actions
   * to offer. Only actions the SHARED contract already lists in
   * `t.eligibility.actions` are rendered, so a surface cannot invent authority
   * the eligibility service didn't grant. Studio passes nothing and is
   * unchanged.
   */
  cardActions?: (t: StudioTopicVM) => TopicCardAction[];
  /** Ids with an action currently in flight — renders a busy/disabled state. */
  pendingActionIds?: string[];
  /**
   * Opt-in density. The default single-column list is what Admin uses and is
   * unchanged; Studio's create flow now has a wide workspace column to fill, so
   * it asks for a grid. Opt-in rather than a rewrite, because the two surfaces
   * genuinely want different things from the same component.
   */
  dense?: boolean;
  /**
   * Opt-in pagination. Undefined = render everything, exactly as before. With a
   * page size the list pages instead of running to an unbounded scroll — the
   * pool can be hundreds of takes and every card carries a checkbox, so an
   * unpaged list is also an unpaged tab order.
   */
  pageSize?: number;
  /** The approved production brief's note per topic id ("" = cited without a
   *  note). Shown on that topic's card. Absent = no brief, nothing shown. */
  briefNotes?: Record<string, string>;
}

export default function TopicRundownPicker({
  topics,
  selectedIds,
  onToggle,
  selectionDisabled,
  podcastScoped,
  announce,
  cardActions,
  pendingActionIds,
  dense,
  pageSize,
  briefNotes,
}: TopicRundownPickerProps) {
  const [query, setQuery] = useState("");
  const [sport, setSport] = useState("");
  const [league, setLeague] = useState("");
  const [status, setStatus] = useState("");
  const [readiness, setReadiness] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const sports = useMemo(() => [...new Set(topics.map((t) => t.sport).filter(Boolean))].sort(), [topics]);
  const leagues = useMemo(() => [...new Set(topics.map((t) => t.leagueId).filter(Boolean) as string[])].sort(), [topics]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return topics.filter((t) => {
      if (q && !(`${t.title} ${t.summary ?? ""}`.toLowerCase().includes(q))) return false;
      if (sport && t.sport !== sport) return false;
      if (league && t.leagueId !== league) return false;
      if (status && t.status !== status) return false;
      if (readiness && t.readiness !== readiness) return false;
      return true;
    });
  }, [topics, query, sport, league, status, readiness]);

  // Paging is derived, never stored beyond the page number — so a filter change
  // that shortens the list can't strand the user on a page that no longer
  // exists. Without a pageSize this is a single page containing everything.
  const [page, setPage] = useState(0);
  const pageCount = pageSize ? Math.max(1, Math.ceil(filtered.length / pageSize)) : 1;
  const safePage = Math.min(page, pageCount - 1);
  const visible = pageSize ? filtered.slice(safePage * pageSize, safePage * pageSize + pageSize) : filtered;

  const selectedSet = new Set(selectedIds);
  const pending = new Set(pendingActionIds ?? []);

  /** Offer only actions the SHARED contract granted this actor for this topic.
   *  A surface can't widen authority by supplying extra buttons. */
  const actionsFor = (t: StudioTopicVM): TopicCardAction[] => {
    if (!cardActions) return [];
    const granted = new Set(t.eligibility.actions);
    return cardActions(t).filter((a) => granted.has(a.code as never));
  };

  const handleToggle = (t: StudioTopicVM) => {
    if (selectionDisabled) return;
    if (!t.eligible && !selectedSet.has(t.id)) {
      announce?.(`${t.title} can't be added: ${t.unavailableReason ?? "ineligible"}`);
      return;
    }
    onToggle(t.id);
  };

  return (
    <div>
      {/* -------- Filters (BOARD DISPLAY ONLY) -------- */}
      <p className="stageHint" style={{ margin: "0 0 0.4rem" }} data-testid="board-filter-note">
        These filter what you SEE on the board. In Automatic/Hybrid, backend selection is driven by <strong>Selection preferences</strong> above — not by this search.
      </p>
      <div className="rundownFilters">
        <input
          type="search"
          className="input"
          placeholder="Search takes by title or summary…"
          aria-label="Search topics by title or summary"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          // flex-basis still asks for 220px, but min-width:0 lets it shrink
          // rather than force the page to scroll sideways in a narrow column
          // (e.g. beside /admin's fixed 248px sidebar on a phone).
          style={{ flex: "1 1 220px", minWidth: 0 }}
        />
        <select className="input" aria-label="Filter by sport" value={sport} onChange={(e) => setSport(e.target.value)}>
          <option value="">All sports</option>
          {sports.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        {leagues.length > 0 && (
          <select className="input" aria-label="Filter by league" value={league} onChange={(e) => setLeague(e.target.value)}>
            <option value="">All leagues</option>
            {leagues.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        )}
        <select className="input" aria-label="Filter by editorial status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          <option value="approved">Approved</option>
          <option value="pending">Pending</option>
        </select>
        <select className="input" aria-label="Filter by readiness" value={readiness} onChange={(e) => setReadiness(e.target.value)}>
          <option value="">Any readiness</option>
          <option value="ready">Ready</option>
          <option value="needs_research">Needs research</option>
          <option value="weak_evidence">Weak evidence</option>
          <option value="not_approved">Not approved</option>
        </select>
      </div>

      {selectionDisabled && (
        <p className="stageHint" role="note" style={{ marginBottom: "0.6rem" }}>
          Automatic mode — the studio picks the strongest eligible topics when you create the episode. The board below is a preview; selection is off.
        </p>
      )}

      {/* -------- Cards -------- */}
      {filtered.length === 0 ? (
        <div className="emptyNote">No takes match these filters.</div>
      ) : (
        <ul className={`rundownPickerList${dense ? " rundownPickerList--dense" : ""}`} style={{ listStyle: "none", padding: 0, margin: 0, display: dense ? "grid" : "flex", flexDirection: dense ? undefined : "column", gap: "0.6rem" }}>
          {visible.map((t) => {
            const selected = selectedSet.has(t.id);
            const canSelect = t.eligible || selected;
            const expanded = expandedId === t.id;
            return (
              // An unusable card is marked by its BORDER, not by fading it. The
              // old `opacity: 0.72` dropped every chip on the card to 4.04:1 —
              // under the AA floor — so the card explaining WHY a take cannot be
              // used was the hardest one on the page to read. The checkbox is
              // already disabled and the readiness chip already says why; a
              // dashed edge is the third signal and it costs no contrast.
              <li key={t.id} className="studioCard" style={{ padding: "0.85rem 1rem", borderStyle: canSelect ? undefined : "dashed" }}>
                <div style={{ display: "flex", gap: "0.85rem", alignItems: "flex-start" }}>
                  <input
                    type="checkbox"
                    data-testid={`pick-${t.id}`}
                    checked={selected}
                    disabled={selectionDisabled || !canSelect}
                    onChange={() => handleToggle(t)}
                    aria-label={`Add ${t.title} to the rundown`}
                    style={{ marginTop: 4, width: 18, height: 18, flexShrink: 0 }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="epMeta" style={{ marginBottom: "0.3rem", display: "flex", gap: "0.4rem", flexWrap: "wrap", alignItems: "center" }}>
                      <span className="scoreBadge" title="Talkability">{t.talkability}</span>
                      <span className="chip">{t.sport}</span>
                      {t.leagueId && <span className="chip">{t.leagueId}</span>}
                      <span className={`chip ${READINESS_CLASS[t.readiness]}`}>{READINESS_LABEL[t.readiness]}</span>
                      <span className="chip" title="Debate score">Debate {Math.round(t.debateScore)}</span>
                      <span className="chip" title="Evidence items · brief sources">{t.evidenceCount} ev · {t.sourceCount} src</span>
                      {t.usedByYouCount > 0 && <span className="chip">Used by you {t.usedByYouCount}×</span>}
                      {podcastScoped && (t.usedByShowCount ?? 0) > 0 && (
                        <span className="chip">Used by this show {t.usedByShowCount}×</span>
                      )}
                      {podcastScoped && t.lastUsedByShow && (
                        <span className="chip" title="Last used by this show">Last used {relTime(t.lastUsedByShow)}</span>
                      )}
                    </div>
                    <div className="epTitle" style={{ fontSize: "1rem" }}>{t.title}</div>
                    {t.summary && (
                      <div style={{ fontSize: "0.82rem", color: "var(--text-secondary)", marginTop: "0.25rem", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                        {t.summary}
                      </div>
                    )}
                    {briefNotes && t.id in briefNotes && (
                      <p className="briefNote" data-testid={`brief-evidence-${t.id}`}>
                        <span className="briefTag">In your brief</span> {briefNotes[t.id] || "Named as evidence to use."}
                      </p>
                    )}
                    {/* Blocking reason — the precise one from the shared contract,
                        never a generic "Unavailable". */}
                    {!t.eligible && t.unavailableReason && (
                      <p role="note" data-testid={`blocked-${t.id}`} data-code={t.eligibility.blockingReasons[0]?.code}
                        style={{ margin: "0.4rem 0 0", fontSize: "0.78rem", color: "var(--warning-color, #b45309)" }}>
                        ⚠ {t.unavailableReason}
                      </p>
                    )}
                    {/* Non-blocking warnings — notably "below the automatic
                        threshold", which explains why the auto-picker would skip
                        this topic WITHOUT preventing a manual pick. */}
                    {t.eligibility.warnings.length > 0 && (
                      <div style={{ display: "flex", gap: "0.3rem", flexWrap: "wrap", marginTop: "0.35rem" }}>
                        {t.eligibility.warnings.map((w, i) => (
                          <span key={i} className="chip" data-testid={`warn-${t.id}-${w.code}`} title={w.message}
                            style={{ color: "var(--warning-color, #b45309)" }}>
                            {WARNING_LABEL[w.code] ?? w.code.replace(/_/g, " ")}
                          </span>
                        ))}
                      </div>
                    )}
                    <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", alignItems: "center", marginTop: "0.4rem" }}>
                      {t.brief && (
                        <button
                          type="button"
                          className="advLink"
                          data-testid={`preview-${t.id}`}
                          aria-expanded={expanded}
                          onClick={() => setExpandedId(expanded ? null : t.id)}
                        >
                          {expanded ? "Hide research" : "Review research"}
                        </button>
                      )}
                      {/* Authorized actions (Admin). Only actions the SHARED
                          eligibility contract granted for THIS topic are
                          offered — no surface-invented buttons, and nothing
                          that does nothing. */}
                      {actionsFor(t).map((a) => {
                        const busy = pending.has(t.id);
                        return (
                          <button
                            key={a.code}
                            type="button"
                            className="advLink"
                            data-testid={`action-${a.code}-${t.id}`}
                            disabled={busy}
                            aria-busy={busy}
                            onClick={() => void a.run(t.id)}
                          >
                            {busy ? "Working…" : a.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
                {expanded && t.brief && <ResearchPreview brief={t.brief} />}
              </li>
            );
          })}
        </ul>
      )}

      {pageSize && pageCount > 1 && (
        <nav className="pickerPager" aria-label="Take pages">
          <button
            type="button" className="btnGhost" data-testid="picker-prev"
            disabled={safePage === 0} onClick={() => setPage(safePage - 1)}
          >
            Previous
          </button>
          <span className="pickerPagerCount" data-testid="picker-page">
            {safePage * pageSize + 1}–{Math.min(filtered.length, (safePage + 1) * pageSize)} of {filtered.length}
          </span>
          <button
            type="button" className="btnGhost" data-testid="picker-next"
            disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)}
          >
            Next
          </button>
        </nav>
      )}
    </div>
  );
}

function PreviewRow({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div style={{ marginTop: "0.5rem" }}>
      <span className="briefTag">{label}</span>
      <span style={{ fontSize: "0.84rem" }}>{value}</span>
    </div>
  );
}

function ResearchPreview({ brief }: { brief: NonNullable<StudioTopicVM["brief"]> }) {
  const Row = PreviewRow;
  return (
    <div className="briefBlock" style={{ marginTop: "0.7rem", borderTop: "1px solid var(--border-color, #333)", paddingTop: "0.7rem" }}>
      <Row label="Main angle" value={brief.mainAngle} />
      <Row label="Contrarian" value={brief.contrarianAngle} />
      <Row label="Why now" value={brief.whyMattersNow} />
      <Row label="Host A" value={brief.argumentForHostA} />
      <Row label="Host B" value={brief.argumentForHostB} />
      <Row label="Debate Q" value={brief.strongestDebateQuestion} />
      <Row label="Injury" value={brief.injuryContext} />
      <Row label="Odds" value={brief.oddsContext} />
      {brief.keyFacts.length > 0 && (
        <div style={{ marginTop: "0.5rem" }}>
          <span className="briefTag">Key facts</span>
          <ul className="briefPoints">{brief.keyFacts.map((f, i) => <li key={i}>{f}</li>)}</ul>
        </div>
      )}
      {brief.stats.length > 0 && (
        <div style={{ marginTop: "0.5rem" }}>
          <span className="briefTag">Stats</span>
          <ul className="briefPoints">{brief.stats.map((s, i) => <li key={i}>{s}</li>)}</ul>
        </div>
      )}
      {brief.talkingPoints.length > 0 && (
        <div style={{ marginTop: "0.5rem" }}>
          <span className="briefTag">Talking points</span>
          <ul className="briefPoints">{brief.talkingPoints.map((p, i) => <li key={i}>{p}</li>)}</ul>
        </div>
      )}
      {brief.sourceRefs.length > 0 && (
        <div style={{ marginTop: "0.5rem" }}>
          <span className="briefTag">Sources</span>
          <span style={{ fontSize: "0.78rem", color: "var(--text-secondary)" }}>{brief.sourceRefs.join(", ")}</span>
        </div>
      )}
      {brief.flaggedClaimCount > 0 && (
        <p role="note" style={{ marginTop: "0.5rem", fontSize: "0.78rem", color: "var(--warning-color, #b45309)" }}>
          ⚠ {brief.flaggedClaimCount} moderated/flagged claim{brief.flaggedClaimCount === 1 ? "" : "s"} withheld from this preview.
        </p>
      )}
    </div>
  );
}

function relTime(iso: string): string {
  const then = new Date(iso).getTime();
  const days = Math.floor((Date.now() - then) / (1000 * 60 * 60 * 24));
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}
