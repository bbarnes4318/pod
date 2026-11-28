// Executive brief: normalisation, fallback labelling, section merge, prompt block.
// Pure. Run: npx tsx src/scripts/testExecutiveBrief.ts
import { briefMismatches, briefRundownGuide, briefPromptBlock, deterministicBrief, mergeSection, normalizeBrief, readBrief, validateBriefShape, type BriefContext } from "../lib/studio/executiveBrief";

const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
const ctx: BriefContext = {
  objective: "Why small businesses overpay for telecom", showName: "Margin", showDescription: "A business show", kind: "business",
  hosts: [{ id: "h1", name: "Ana", role: "analyst" }, { id: "h2", name: "Ben", role: "skeptic" }],
  sources: [{ id: "s1", title: "Telecom pricing dossier", summary: "Contracts auto-renew at list price." }], targetMinutes: 14, productionStyle: "light",
};
const raw = {
  title: { value: "The telecom tax", rationale: "x" }, positioning: { value: "p", rationale: "" }, audience: { value: "a", rationale: "" }, angle: { value: "a", rationale: "" },
  thesis: { value: "t", rationale: "" }, hook: { value: "h", rationale: "" }, researchNeeds: ["n"],
  evidence: [{ sourceId: "s1", use: "core" }, { sourceId: "INVENTED", use: "made up" }],
  segments: [{ title: "Seg", goal: "g", sourceIds: ["s1", "nope"] }],
  hostAssignments: [{ hostId: "h1", perspective: "for", role: "" }, { hostId: "ghost", perspective: "x", role: "" }],
  counterarguments: [], disagreements: [], insiderInsights: [], takeaways: ["t"], conclusion: { value: "c", rationale: "" },
  targetMinutes: 400, productionStyle: "loud", soundDirection: { value: "s", rationale: "" },
};
const b = normalizeBrief(raw, ctx, { source: "model", model: "m" });
assert(b.evidence.length === 1 && b.evidence[0].sourceId === "s1", "invented evidence dropped");
assert(b.segments[0].sourceIds.join() === "s1", "invented segment source dropped");
assert(b.hostAssignments.length === 1, "unknown host dropped");
assert(b.targetMinutes === 60 && b.productionStyle === "light", "clamped to context");
assert(validateBriefShape(raw) === null && validateBriefShape({}) !== null, "shape check");
const d = deterministicBrief(ctx);
assert(d.source === "deterministic" && d.model === null, "fallback labelled deterministic");
const merged = mergeSection({ ...b, rejected: ["hook"] }, { ...d, hook: { value: "new hook", rationale: "" } }, "hook");
assert(merged.hook.value === "new hook" && merged.thesis.value === "t" && !merged.rejected.includes("hook"), "mergeSection replaces one section only");
const block = briefPromptBlock({ ...b, rejected: ["takeaways"] }, { hostName: (id) => (id === "h1" ? "Ana" : undefined), sourceTitle: () => "Telecom pricing dossier" });
assert(block.includes("Central thesis: t") && block.includes("Ana") && !block.includes("What the listener should leave with"), "prompt block honours rejections");
assert(readBrief({ junk: true }) === null && readBrief(b)?.title.value === "The telecom tax", "readBrief");
console.log("ok  executive brief self-check");

// ---- the brief must describe the episode actually being created ----
{
  const fit = briefMismatches(b, { hostIds: ["h1", "h2"], sourceIds: ["s1"] });
  assert(fit.length === 0, "a brief that matches the cast and topics passes");
  const wrongHost = briefMismatches(b, { hostIds: ["h2", "h3"], sourceIds: ["s1"] }, { host: (id) => (id === "h1" ? "Ana" : undefined) });
  assert(wrongHost.length === 1 && wrongHost[0].includes("Ana"), "a host the brief assigns who is not seated is reported by name");
  const missingStory = briefMismatches(b, { hostIds: ["h1"], sourceIds: [] }, { source: () => "Telecom pricing dossier" });
  assert(missingStory.length === 1 && missingStory[0].includes("Telecom pricing dossier"), "a cited story the episode does not carry is reported once (evidence + segment deduped)");
  const dropped = briefMismatches({ ...b, rejected: ["hostAssignments", "evidence", "segments"] }, { hostIds: [], sourceIds: [] });
  assert(dropped.length === 0, "rejected sections are not checked (the writers never see them)");
  console.log("ok  brief/episode match check");
}

// ---- the approved brief laid over the rundown (Research / Rundown in context) ----
{
  const plan = {
    ...b,
    objective: "Who won the deadline",
    evidence: [{ sourceId: "s1", use: "The lead's numbers" }, { sourceId: "s3", use: "" }],
    segments: [
      { title: "Cold open", goal: "Land the thesis", sourceIds: ["s1"] },
      { title: "The loser", goal: "Make the case against", sourceIds: ["s2"] },
      { title: "Off the board", goal: "Not in this rundown", sourceIds: ["s9"] },
    ],
    hostAssignments: [{ hostId: "h1", perspective: "Buyers won", role: "optimist" }],
  };
  assert(briefRundownGuide(null, ["s1"]) === null, "no brief = nothing to show");
  const g = briefRundownGuide(plan, ["s1", "s2", "s4"])!;
  assert(g.objective === "Who won the deadline" && g.angle === plan.angle.value, "goal and angle at the top");
  assert(g.evidence.s1 === "The lead's numbers" && g.evidence.s3 === "", "evidence notes keyed by story");
  assert(g.placed[0]?.title === "Cold open" && g.placed[0].part === 1 && g.placed[0].of === 2, "segment objective on its story's row");
  assert(g.placed[1]?.title === "The loser" && g.placed[1].part === 2 && g.placed[2] === null, "a row with no segment gets none (never placed by position)");
  assert(g.unplaced.length === 1 && g.unplaced[0].title === "Off the board" && !g.outOfOrder, "a segment whose story is absent is reported, not guessed");
  assert(g.hosts.length === 1 && g.hosts[0].perspective === "Buyers won", "host positions carried");
  const swapped = briefRundownGuide(plan, ["s2", "s1"])!;
  assert(swapped.outOfOrder && swapped.placed[0]?.title === "The loser" && swapped.placed[0].part === 1, "rundown order drives the progression and a reorder is flagged");
  const dropped = briefRundownGuide({ ...plan, rejected: ["segments", "evidence", "angle", "hostAssignments"] }, ["s1"])!;
  assert(dropped.placed[0] === null && Object.keys(dropped.evidence).length === 0 && dropped.angle === null && dropped.hosts.length === 0, "rejected sections are not shown");
  console.log("ok  brief over the rundown");
}

// ---- the brief is shown in context, once (source checks) ----
{
  // fs/path are the imports below (ES imports are hoisted).
  const read = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
  const builder = read("app/studio/create/RundownBuilder.tsx");
  assert(/<BriefGoalBanner guide=\{briefGuide\}/.test(builder) && /briefNotes=\{briefGuide\?\.evidence\}/.test(builder) && /briefGuide=\{briefGuide\}/.test(builder), "Topics step: goal banner, evidence on cards, objectives on the rundown");
  const ep = read("app/studio/episodes/[id]/page.tsx");
  assert(/placedSegments=/.test(ep) && /episode-brief-segment-/.test(ep), "episode rundown: objectives on segments, summary lists only the rest (no duplicate)");
  console.log("ok  brief in context (source checks)");
}

// ---- duplicate-request guard: a second concurrent call is refused, not charged ----
// The in-flight lock and paid-call limits are covered by test:resource-protection.

// ---- the approved brief reaches production (source checks: generation needs a model and a database) ----
import fs from "node:fs";
import path from "node:path";
{
  const src = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
  const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
  const studio = src("lib/services/studioActions.ts");
  assert(/readBrief\(input\.brief\)/.test(studio) && /couldn't be read/.test(studio), "creation validates the brief and refuses a malformed one");
  assert(/editorialBrief: brief,/.test(studio) && !/episode\.update\([^)]*editorialBrief/.test(studio), "sports creation hands the brief to the episode transaction, never a separate update");
  const record = src("lib/services/episodeService.ts");
  assert(/briefMismatches\(settings\.editorialBrief[\s\S]{0,400}throw new Error[\s\S]{0,200}tx\.episode\.create\(\{[\s\S]{0,2500}editorialBrief: settings\.editorialBrief/.test(record), "sports: brief checked against the written cast/topics and stored inside the same transaction as the episode");
  const bizCreate = src("lib/business/businessProduction.ts");
  assert(/briefMismatches\(/.test(bizCreate) && /tx\.episode\.create\(\{[\s\S]{0,900}editorialBrief: input\.editorialBrief/.test(bizCreate), "business: brief checked and stored inside the episode transaction");
  const biz = src("app/studio/shows/businessActions.ts");
  assert(/createBusinessEpisode\(db, \{[^}]*editorialBrief: brief \}\)[\s\S]{0,200}await queueScriptGenerationJob/.test(biz) && !/episode\.update\([^)]*editorialBrief/.test(biz), "business stores the brief with the episode BEFORE queueing the script job");
  const sports = src("lib/services/scriptService.ts");
  assert(/readBrief\(ep\.editorialBrief\)/.test(sports) && /const systemPrompt = executiveBrief\s*\? baseSystemPrompt \+ "\\n" \+ briefPromptBlock/.test(sports), "the sports writer's one system prompt carries the brief");
  const bizGen = src("lib/business/businessProduction.ts");
  assert((bizGen.match(/\+ briefBlock\(/g) ?? []).length === 2, "both business writing paths (writing room and single writer) carry the brief");
  // The drafting logic lives in lib/studio/executiveProducer.ts (callable by the
  // pipeline suite); the server action is auth + lock around it.
  const actionFile = src("app/studio/create/producerActions.ts");
  const action = src("lib/studio/executiveProducer.ts");
  assert(/withInFlightLock\(`brief:\$\{user\.id\}`[^\n]*draftExecutiveBriefFor\(user, input\)/.test(actionFile), "the server action drafts only under the per-user lock");
  assert(/getRoleLLMProvider\(ROLE\)/.test(action) && /roleHasRealProvider\(ROLE\)/.test(action) && /maxTokens: MAX_TOKENS/.test(action), "the brief uses role routing, checks availability, and caps tokens");
  assert(/deterministicBrief\(ctx\)/.test(action) && !/source: "model"[^\n]*deterministic/.test(action), "fallback is the deterministic brief, never labelled as model output");
  assert(/chargePaidCall\("briefDraft", user\.id\)[\s\S]{0,300}getRoleLLMProvider\(ROLE\)/.test(action), "brief drafting: one in flight per user, hourly limit counted before the model call");
  const chem = src("app/studio/hosts/chemistryActions.ts");
  assert(/if \(wanted && !wanted\.has\(i\)\) continue;/.test(chem), "partial voicing can be recovered by re-voicing only the failed lines");
  assert(/chargePaidCall\("auditionWrite"/.test(chem) && /chargePaidCall\("auditionVoice", user\.id, Math\.max\(1, chars\)\)/.test(chem) && /assertPremiumVoiceAllowed\(user\.id, engine\)/.test(chem) && (chem.match(/withInFlightLock\(/g) ?? []).length === 2, "auditions: per-user limits, one in flight, and the premium-voice plan rule on voicing");
  console.log("ok  executive brief propagation (source checks)");
}
