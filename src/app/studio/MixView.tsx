"use client";

// Step 5 — mix / timeline view. A dialogue lane (per-line blocks, host-coloured,
// sized by REAL AudioSegment.durationMs), the music-bed lane from the real
// sound-design plan, cue markers from the persisted ProductionPlan, a
// play/scrub control with the active region highlighted in orange, per-line
// re-voice (line-level regen — one line of TTS, not a full re-render), and a
// cheap table-read preview. All audio is real; nothing is mocked.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { getMixView, regenerateLineAudio, tableReadEpisode } from "../app/create/actions";
import type { MixVM, MixLineVM, MixMeasuredVM, MixRenderVM } from "@/lib/services/mixView";
import MixWaveform from "./MixWaveform";

const dash = (v: number | null, unit: string, digits = 1) => (v === null ? "not measured" : `${v.toFixed(digits)} ${unit}`);

/** Measured by ffmpeg on the rendered master; shown apart from any heuristic. */
function MeasuredPanel({ m, hasMaster }: { m: MixMeasuredVM | null; hasMaster: boolean }) {
  if (!m)
    return (
      <p className="stageHint mixMeasured" role="note">
        {hasMaster
          ? "No measurements on file for the mix playing here. Re-mix the episode to measure loudness and peaks on a fresh render."
          : "No measurements yet. Loudness and peaks are measured when the mix is rendered."}
      </p>
    );
  return (
    <section className="mixMeasured" aria-label="Measured audio quality">
      <h3 className="sectionTitle mixSectionTitle">Measured on the master</h3>
      <dl className="mixMeasuredGrid">
        <div><dt>Loudness</dt><dd>{dash(m.integratedLufs, "LUFS")}</dd></div>
        <div><dt>True peak</dt><dd>{dash(m.truePeakDb, "dBFS")}</dd></div>
        <div><dt>Loudness range</dt><dd>{dash(m.loudnessRangeLu, "LU")}</dd></div>
        <div><dt>Longest silence</dt><dd>{dash(m.maxSilenceGapSec, "s")}</dd></div>
      </dl>
      {m.checks.length > 0 && (
        <ul className="mixMeasuredChecks">
          {m.checks.map((c) => (
            <li key={c.name} title={c.detail}>
              <span className={`statusPill statusPill--${c.status === "pass" ? "ok" : c.status === "warning" ? "warn" : "err"}`}>{c.status}</span> {c.name}: {c.value}
            </li>
          ))}
        </ul>
      )}
      <p className="stageHint m-0">Measured by ffmpeg when this mix was rendered ({new Date(m.measuredAt).toLocaleString()}). Line positions on the timeline above are approximate; these numbers are not.</p>
    </section>
  );
}
import PanelSkeleton from "./PanelSkeleton";

const RENDER_MODE: Record<string, string> = {
  initial: "First mix", reproduce: "Reproduced", remix_episode_profile: "Re-mix", remix_current_podcast: "Re-mix (show's current sound)", legacy: "Mix",
};

/** Every finished render, newest first, each with ITS OWN measurements. */
function RenderHistory({ renders, pending }: { renders: MixRenderVM[]; pending: boolean }) {
  if (renders.length === 0) return null;
  return (
    <section className="mixRenders" aria-label="Renders of this episode">
      <h3 className="sectionTitle mixSectionTitle">Renders</h3>
      {pending && (
        <p className="createAlert mb-2" role="note">
          A newer render exists than the one playing here. The episode keeps its current file until it is re-published, so the newer mix is not live yet.
        </p>
      )}
      <ul className="mixRenderList">
        {renders.map((r) => (
          <li key={r.renderVersion} className={r.isCurrent ? "mixRender mixRender-current" : "mixRender"}>
            <span className="mixRenderName">v{r.renderVersion} · {RENDER_MODE[r.renderMode] ?? r.renderMode}{r.productionStyle ? ` · ${r.productionStyle}` : ""}</span>
            {r.isCurrent && <span className="statusPill statusPill--ok">playing</span>}
            <span className="stageHint m-0">
              {r.completedAt ? new Date(r.completedAt).toLocaleString() : "time not recorded"}
              {" · "}
              {r.measured ? `${dash(r.measured.integratedLufs, "LUFS")}, peak ${dash(r.measured.truePeakDb, "dBFS")}` : "not measured"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const VOICING_NOTE: Record<MixVM["voicing"], string> = {
  none: "No line has been voiced yet.",
  lines: "Voiced line by line: each line is its own recording.",
  scenes: "Voiced as performed scenes: the hosts recorded each scene together, so turns and cut-ins are real. Re-voicing a line re-records its whole scene.",
  mixed: "Partly performed scenes, partly single-line recordings.",
};

const fmt = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export default function MixView({ episodeId, initialVm, trustedAudioOrigins }: { episodeId: string; initialVm?: MixVM; trustedAudioOrigins?: string[] }) {
  const [vm, setVm] = useState<MixVM | null>(initialVm ?? null);
  const [loading, setLoading] = useState(!initialVm);
  const [note, setNote] = useState<string | null>(null);
  const [busyLine, setBusyLine] = useState<number | null>(null);
  const [polling, setPolling] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [posMs, setPosMs] = useState(0);
  const [playing, setPlaying] = useState(false);

  // Separate element for playing individual line clips (table read / per-line
  // preview) — these are the raw AudioSegment.audioUrl files, not the mix.
  const clipRef = useRef<HTMLAudioElement | null>(null);
  const clipQueue = useRef<string[]>([]);
  const [clipUrl, setClipUrl] = useState<string | null>(null);
  const [tableRange, setTableRange] = useState<{ start: number; end: number } | null>(null);

  const playClips = useCallback((urls: string[]) => {
    const list = urls.filter(Boolean);
    if (list.length === 0) return;
    clipQueue.current = list.slice(1);
    setClipUrl(list[0]);
  }, []);
  const onClipEnded = () => {
    const next = clipQueue.current.shift();
    if (next) setClipUrl(next);
    else setClipUrl(null);
  };
  useEffect(() => {
    if (clipUrl && clipRef.current) {
      clipRef.current.src = clipUrl;
      clipRef.current.play().catch(() => {});
    }
  }, [clipUrl]);

  const refresh = useCallback(async () => {
    try {
      const next = (await getMixView(episodeId)) as MixVM;
      setVm(next);
    } catch {
      /* keep last */
    } finally {
      setLoading(false);
    }
  }, [episodeId]);

  useEffect(() => {
    if (!initialVm) refresh();
  }, [initialVm, refresh]);

  // While a regen/table-read job runs, poll for the refreshed mix — capped so
  // it never polls forever (jobs finish in well under 2 minutes).
  const pollCount = useRef(0);
  useEffect(() => {
    if (!polling) return;
    pollCount.current = 0;
    const id = setInterval(() => {
      pollCount.current += 1;
      refresh();
      if (pollCount.current >= 40) setPolling(false); // ~2 min
    }, 3000);
    return () => clearInterval(id);
  }, [polling, refresh]);

  if (loading && !vm) return <PanelSkeleton label="Loading the mix" rows={5} />;
  if (!vm || !vm.ok) return <div className="emptyNote">{vm?.error || "No mix available yet."}</div>;
  if (vm.segments.length === 0) return <div className="emptyNote">No script yet — the mix appears once the debate is written.</div>;

  // Seat-indexed colours (Prompt 7): seats 0-3 -> the four host tokens.
  const SEAT_COLORS = ["var(--host-a)", "var(--host-b)", "var(--host-c)", "var(--host-d)"];
  const colorFor = (speaker: string) => {
    const s = speaker.trim().toLowerCase();
    const seat = vm.cast.findIndex((h) => h.name.toLowerCase() === s);
    return seat >= 0 ? SEAT_COLORS[Math.min(seat, SEAT_COLORS.length - 1)] : "var(--text-muted)";
  };

  const allLines: MixLineVM[] = vm.segments.flatMap((s) => s.lines);
  const activeLine = allLines.find((l) => posMs >= l.startMs && posMs < l.startMs + l.durationMs) || null;

  const onTimeUpdate = () => {
    const a = audioRef.current;
    if (!a || !vm.durationSeconds) return;
    // Map the real audio position onto our approximate line timeline.
    setPosMs((a.currentTime / a.duration) * vm.totalMs);
  };
  const seekTo = (ms: number) => {
    const a = audioRef.current;
    if (!a || !a.duration) return;
    a.currentTime = (ms / vm.totalMs) * a.duration;
    setPosMs(ms);
  };
  const togglePlay = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) { a.play(); setPlaying(true); } else { a.pause(); setPlaying(false); }
  };

  const revoice = async (lineIndex: number, tone?: "spicier" | "calmer") => {
    setBusyLine(lineIndex);
    setNote(null);
    try {
      const res: any = await regenerateLineAudio(episodeId, lineIndex, tone ? { tone } : undefined);
      if (res?.success === false) setNote(res.error || "Couldn't re-voice that line.");
      else {
        const sc = vm.scenes.find((s) => lineIndex >= s.firstLineIndex && lineIndex <= s.lastLineIndex);
        setNote(sc
          ? `Re-recording scene ${sc.sceneIndex + 1} (lines ${sc.firstLineIndex + 1}–${sc.lastLineIndex + 1}) and re-mixing. The other scenes are reused as they are.`
          : `Re-voicing line #${lineIndex + 1} and re-splicing the mix — only this line is re-synthesized.`);
        setPolling(true);
      }
    } finally {
      setBusyLine(null);
    }
  };

  const startTableRead = async () => {
    // A "few key lines": the first up-to-6 lines of the first non-intro segment.
    const seg = vm.segments.find((s) => s.type === "topic") || vm.segments[0];
    const idxs = seg.lines.slice(0, 6).map((l) => l.lineIndex);
    if (idxs.length === 0) return;
    setNote(null);
    const start = Math.min(...idxs), end = Math.max(...idxs);
    const res: any = await tableReadEpisode(episodeId, start, end);
    if (res?.success === false) setNote(res.error || "Couldn't start the table read.");
    else {
      setTableRange({ start, end });
      setNote("Table read queued — synthesizing a short exchange so you can hear the vibe. Hit ▶ Play table read when it's ready.");
      setPolling(true);
    }
  };

  // Lines in the requested table-read range that are now voiced.
  const tableLines = tableRange
    ? vm.segments.flatMap((s) => s.lines).filter((l) => l.lineIndex >= tableRange.start && l.lineIndex <= tableRange.end && l.audioUrl)
    : [];
  const sceneOf = (l: MixLineVM) => (l.sceneIndex === null ? null : vm.scenes.find((s) => s.sceneIndex === l.sceneIndex) ?? null);
  const anyApprox = allLines.some((l) => l.approx);
  const tableReady = tableRange && tableLines.length === tableRange.end - tableRange.start + 1;

  const scale = (ms: number) => `${(ms / vm.totalMs) * 100}%`;

  return (
    <div className="mixView">
      {note && <div className="createAlert mb-4" role="status">{note}</div>}

      {/* Transport */}
      <div className="mixTransport">
        {vm.episodeAudioUrl ? (
          <>
            <button className="mixPlay" onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>{playing ? "⏸" : "▶"}</button>
            <div className="mixScrub" onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              seekTo(((e.clientX - r.left) / r.width) * vm.totalMs);
            }}>
              <div className="mixScrubFill" style={{ "--at": scale(posMs) } as React.CSSProperties} />
              <div className="mixPlayhead" style={{ "--at": scale(posMs) } as React.CSSProperties} />
            </div>
            <span className="mixClock">{fmt(posMs)} / {fmt(vm.totalMs)}</span>
            <audio ref={audioRef} src={vm.episodeAudioUrl} onTimeUpdate={onTimeUpdate} onEnded={() => setPlaying(false)} preload="metadata" className="u-hidden" />
          </>
        ) : (
          <div className="stageHint m-0">No stitched mix yet — run a table read below, or voice + mix the episode.</div>
        )}
        {tableReady ? (
          <button className="btnPrimary mixTableReadBtn" onClick={() => playClips(tableLines.map((l) => l.audioUrl!).filter(Boolean))}>▶ Play table read</button>
        ) : (
          <button className="btnGhost mixTableReadBtn" onClick={startTableRead}>🎧 Table read (first exchange)</button>
        )}
        <audio ref={clipRef} onEnded={onClipEnded} preload="none" className="u-hidden" />
      </div>

      <p className="stageHint mb-2" data-testid="mix-voicing">
        {VOICING_NOTE[vm.voicing]}
        {vm.scenes.length > 0 && ` ${vm.scenes.length} scene${vm.scenes.length === 1 ? "" : "s"} selected.`}
        {anyApprox && " Positions on the timeline are approximate where exact timings were not recorded."}
      </p>
      {vm.staleLines > 0 && (
        <p className="createAlert mb-2" role="alert" data-testid="mix-stale">
          {vm.staleLines} line{vm.staleLines === 1 ? " was" : "s were"} edited after being voiced. The recording{vm.staleLines === 1 ? "" : "s"} still say{vm.staleLines === 1 ? "s" : ""} the old words: re-voice {vm.staleLines === 1 ? "it" : "them"} before publishing.
        </p>
      )}

      {/* Timeline */}
      <div className="mixTimeline">
        {vm.episodeAudioUrl && (
          <>
            <div className="mixLaneLabel">Master</div>
            <div className="mixWaveLane">
              <MixWaveform url={vm.episodeAudioUrl} trustedOrigins={trustedAudioOrigins} atFraction={posMs / vm.totalMs} onSeek={(f) => seekTo(f * vm.totalMs)} />
            </div>
          </>
        )}
        {vm.scenes.length > 0 && (
          <>
            <div className="mixLaneLabel">Scenes</div>
            <div className="mixLane mixSceneLane">
              {vm.scenes.map((s) => (
                <div
                  key={s.sceneIndex}
                  className="mixBlock mixSceneBlock"
                  style={{ "--at": scale(s.startMs), "--len": `calc(${scale(s.durationMs)} - 2px)` } as React.CSSProperties}
                  title={`Scene ${s.sceneIndex + 1}: lines ${s.firstLineIndex + 1}–${s.lastLineIndex + 1}, ${fmt(s.durationMs)} recorded${s.candidates > 1 ? `, ${s.candidates} takes` : ""} (${s.engine})${s.timingStatus === "timing_unavailable" ? ", line timings estimated" : ""}`}
                  onClick={() => seekTo(s.startMs)}
                />
              ))}
            </div>
          </>
        )}
        {/* Dialogue lane */}
        <div className="mixLaneLabel">Dialogue</div>
        <div className="mixLane mixDialogueLane">
          {allLines.map((l) => {
            const active = activeLine?.lineIndex === l.lineIndex;
            return (
              <div
                key={l.lineIndex}
                className={`mixBlock${active ? " mixBlock-active" : ""}${!l.hasAudio ? " mixBlock-unvoiced" : ""}${l.dirty ? " mixBlock-dirty" : ""}`}
                style={{ "--at": scale(l.startMs), "--len": `calc(${scale(l.durationMs)} - 2px)`, "--speaker-color": colorFor(l.speaker) } as React.CSSProperties}
                title={`${l.approx ? "≈ " : ""}${fmt(l.startMs)} ${l.speaker}: ${l.textShort}${l.hasAudio ? (l.voicedBy === "scene" ? ` (in scene ${(l.sceneIndex ?? 0) + 1})` : "") : " (not voiced)"}${l.dirty && l.hasAudio ? " (edited since voiced)" : ""}`}
                onClick={() => seekTo(l.startMs)}
              >
                <span className="mixBlockBar" style={{ "--speaker-color": colorFor(l.speaker) } as React.CSSProperties} />
              </div>
            );
          })}
        </div>

        {/* Music-bed lane */}
        <div className="mixLaneLabel">Music bed</div>
        <div className="mixLane mixBedLane">
          {vm.bed.present ? (
            <div className="mixBedBlock u-full">
              <span className="mixBedText">Ducked music bed · {vm.bed.style} mix{vm.bed.sfxDensity ? ` · SFX ${vm.bed.sfxDensity}` : ""}</span>
            </div>
          ) : (
            <div className="mixBedEmpty">No music bed ({vm.bed.style || "clean"} mix)</div>
          )}
          {/* Cue markers from the real ProductionPlan */}
          {vm.cues.map((c, i) => (
            <span key={i} className={`mixCue mixCue-${c.type}`} style={{ "--at": scale(c.startMs) } as React.CSSProperties} title={`${c.type}: ${c.label}`} />
          ))}
        </div>
      </div>

      <MeasuredPanel m={vm.measured} hasMaster={!!vm.episodeAudioUrl} />
      <RenderHistory renders={vm.renders} pending={vm.newerRenderPending} />

      {vm.cues.length > 0 && (
        <div className="mixCueLegend">
          {vm.cues.length} sound-design cue{vm.cues.length === 1 ? "" : "s"} from the mix plan (stingers, reactions, bed).
        </div>
      )}

      {/* Per-line re-voice list */}
      <div className="mixLineList">
        <div className="sectionTitle mixSectionTitle">{vm.voicing === "scenes" ? "Lines — re-voice a scene" : "Lines — re-voice individually"}</div>
        {!vm.fullyVoiced && (
          <div className="stageHint mb-3">
            Re-voicing re-splices the finished mix, so it needs every line voiced first. Blocks above show which lines aren&apos;t voiced yet.
          </div>
        )}
        {vm.segments.map((seg, si) => (
          <div key={si} className="mixSeg">
            <div className="chip chipAccent mb-2">{seg.title}</div>
            {seg.lines.map((l) => (
              <div key={l.lineIndex} className={`mixLineRow${activeLine?.lineIndex === l.lineIndex ? " mixLineRow-active" : ""}`}>
                <span className="mixLineSpeaker" style={{ "--speaker-color": colorFor(l.speaker) } as React.CSSProperties}>{l.speaker}</span>
                <span className="mixLineText" onClick={() => seekTo(l.startMs)} role="button" tabIndex={0}>{l.textShort}</span>
                {l.audioUrl ? (
                  <button className="tMini" title="Play this line's clip" aria-label={`Play line ${l.lineIndex + 1}`} onClick={() => playClips([l.audioUrl!])}>▶</button>
                ) : l.voicedBy === "scene" ? (
                  <button className="chip" title="Performed inside a scene recording; plays from the master" disabled={!vm.episodeAudioUrl} onClick={() => { seekTo(l.startMs); const a = audioRef.current; if (a?.paused) { a.play().catch(() => {}); setPlaying(true); } }}>scene {(l.sceneIndex ?? 0) + 1}</button>
                ) : (
                  <span className="chip" title="Not synthesized yet">unvoiced</span>
                )}
                {l.dirty && l.hasAudio && <span className="chip chipWarn" title="The text changed after this was recorded">edited</span>}
                <div className="mixLineActions">
                  <button className="tMini" disabled={busyLine === l.lineIndex || !vm.fullyVoiced} onClick={() => revoice(l.lineIndex, "spicier")}>🌶 Spicier</button>
                  <button className="tMini" disabled={busyLine === l.lineIndex || !vm.fullyVoiced} onClick={() => revoice(l.lineIndex, "calmer")}>🧊 Calmer</button>
                  <button
                    className="tMini" disabled={busyLine === l.lineIndex || !vm.fullyVoiced} aria-busy={busyLine === l.lineIndex} onClick={() => revoice(l.lineIndex)}
                    title={sceneOf(l) ? `Re-records scene ${sceneOf(l)!.sceneIndex + 1} (lines ${sceneOf(l)!.firstLineIndex + 1}–${sceneOf(l)!.lastLineIndex + 1}) and re-mixes` : "Re-records this line and re-mixes"}
                  >
                    {busyLine === l.lineIndex ? (<><span className="btnSpin" aria-hidden="true" />Re-voicing…</>) : sceneOf(l) ? "↻ Re-voice scene" : "↻ Re-voice"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
