// Network-free check for the AI Quick Start proposal mapping. The "model reply"
// here is a hand-written FAKE — no LLM is called.
// Run: npx tsx src/scripts/testShowQuickStart.ts

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { normalizeQuickStartProposal, validateQuickStartShape, buildQuickStartPrompt, availableSoundStyles, defaultSoundStyle, matchTeams } from "../lib/shows/quickStart";
import { inheritShowSoundDesign } from "../lib/audio/soundDesignShared";
import { showForgeStateSchema, SHOW_TEMPLATES } from "../lib/shows/showForge";
import { PODCAST_GOALS } from "../lib/business/profileSchema";

const hosts = [
  { id: "h1", name: "Zabala", role: "Provocateur" },
  { id: "h2", name: "Cal Mercer", role: "Analyst" },
  { id: "h3", name: "Third", role: "Spare" },
];
const ctx = { description: "A twice-weekly NFL show where two friends argue about coaching decisions.", hosts, allowBusiness: true };

// 1. A good fake reply maps straight onto the existing create input.
const good = normalizeQuickStartProposal({
  kind: "sports", kindReason: "It is about the NFL.",
  name: "Fourth and Wrong", nameReason: "Names the argument.",
  templateId: "fan_court", formatReason: "Decisions on trial.",
  tone: "smart_funny", scriptStyle: "sports-radio", toneReason: "Friends arguing.",
  cadence: "recurring", scheduleDays: ["tue", "FRI"], cadenceReason: "Twice weekly.",
  verticals: ["NFL"], verticalsReason: "NFL only.",
  segmentCount: 2, segmentReason: "Short show.",
  hostIds: ["h2", "h1"], hostReason: "Analyst vs provocateur.",
  premise: "Two friends put every coaching decision on trial.",
  audiencePromise: "A ruling on the week's worst decision, every time.",
  pointOfView: "The fan pays for every call.", hostChemistry: "Old friends who never concede.",
  openingRitual: "", closingRitual: "One-line verdicts.",
  recurringSegments: [{ name: "The Charge", purpose: "Name the decision on trial.", frequency: "every_episode" }],
  businessName: "", industry: "", targetAudiences: [], primaryGoal: PODCAST_GOALS[0], businessReason: "",
}, ctx);
assert.equal(good.kind, "sports");
if (good.kind !== "sports") throw new Error("unreachable");
assert.deepEqual(good.input.hostIds, ["h2", "h1"]);
assert.deepEqual(good.input.scheduleDays, ["tue", "fri"]);
assert.deepEqual(good.input.verticals, ["NFL"]);
assert.equal(good.input.segmentCount, 2);
assert.equal(good.input.showForge.bible.templateId, "fan_court");
assert.equal(good.input.showForge.bible.recurringSegments[0].name, "The Charge");
// An empty ritual keeps the format's own, and says so.
assert.equal(good.input.showForge.bible.openingRitual, SHOW_TEMPLATES.fan_court.openingRitual);
assert.equal(good.flags.length, 1, good.flags.join(" | "));
assert.equal(good.reasons.hosts, "Analyst vs provocateur.");
assert.ok(showForgeStateSchema.safeParse(good.input.showForge).success);

// 2. Garbage is replaced by defaults and every replacement is flagged.
const bad = normalizeQuickStartProposal({
  kind: "sports", name: "", templateId: "talk_show", tone: "angry", scriptStyle: "x", cadence: "daily",
  scheduleDays: ["funday"], verticals: ["Cricket"], segmentCount: 40, hostIds: ["ghost"],
  premise: "short", recurringSegments: [{ name: "", purpose: "" }],
}, ctx);
if (bad.kind !== "sports") throw new Error("expected sports");
assert.equal(bad.input.showForge.bible.templateId, "rivalry_room");
assert.equal(bad.input.showForge.scriptStyle, "heated-debate");
assert.equal(bad.input.cadence, "recurring");
assert.deepEqual(bad.input.scheduleDays, ["mon"]);
assert.deepEqual(bad.input.verticals, []); // never guessed: the creator must pick
assert.equal(bad.input.segmentCount, 3);
assert.deepEqual(bad.input.hostIds, ["h1", "h2"]); // invented id dropped; real hosts only
assert.ok(showForgeStateSchema.safeParse(bad.input.showForge).success);
assert.ok(bad.flags.length >= 9, `expected every fallback flagged, got ${bad.flags.length}`);

// 3. Business goes to the business form prefill — no sports fields, and the
//    description is the creator's own words, not the model's.
const bizCtx = { ...ctx, description: "We are Acme Telecom, a wholesale VoIP carrier. A show for carrier executives." };
const biz = normalizeQuickStartProposal({
  kind: "business", name: "Carrier Talk", businessName: "Acme Telecom", industry: "Telecommunications",
  targetAudiences: ["Industry executives"], primaryGoal: "Thought leadership", verticals: ["NFL"], hostIds: ["h1"],
}, bizCtx);
assert.equal(biz.kind, "business");
if (biz.kind !== "business") throw new Error("unreachable");
assert.equal(biz.prefill.description, bizCtx.description);
assert.equal(biz.prefill.primaryGoal, "Thought leadership");
assert.ok(!("input" in biz), "a business proposal must not carry a sports create input");

// 4. Business is refused for an account without business access.
const gated = normalizeQuickStartProposal({ kind: "business", name: "X" }, { ...bizCtx, allowBusiness: false });
assert.equal(gated.kind, "sports");
assert.ok(gated.flags.some((f) => f.includes("not enabled")));

// 5. Null / non-object replies never throw.
assert.equal(normalizeQuickStartProposal(null, ctx).kind, "sports");
assert.equal(validateQuickStartShape({ kind: "sports" }), null);
assert.ok(validateQuickStartShape({ kind: "music" }));
assert.ok(validateQuickStartShape(null));

// 6. The prompt offers only real host ids and hides business when gated.
const p = buildQuickStartPrompt({ description: "x", hosts, allowBusiness: false });
assert.ok(p.prompt.includes('id "h1"') && p.systemPrompt.includes('only "sports" is available'));

// 7. Sound style: only what the library can voice is offered, and an
//    unavailable pick is replaced and named. A missing pick is the default.
assert.deepEqual(availableSoundStyles(null), ["clean"]);
assert.deepEqual(availableSoundStyles({ stingers: [] }), ["clean"]);
assert.deepEqual(availableSoundStyles({ intro: {}, stingers: [] }), ["clean", "light"]); // no bed -> no full
assert.deepEqual(availableSoundStyles({ intro: {}, bed: {}, stingers: [{}] }), ["clean", "light", "full"]);
assert.deepEqual(availableSoundStyles({ bed: {} }), ["clean"]); // a bed alone is not light
assert.equal(defaultSoundStyle(["clean", "light", "full"]), "full");
assert.equal(defaultSoundStyle(["clean", "light"]), "light");
const sportsReply = { kind: "sports", name: "Fourth and Wrong", templateId: "fan_court", tone: "smart_funny", scriptStyle: "sports-radio", cadence: "one_time", verticals: ["NFL"], segmentCount: 2, hostIds: ["h1"] };
const noFull = normalizeQuickStartProposal({ ...sportsReply, soundStyle: "full" }, { ...ctx, soundStyles: ["clean", "light"] });
if (noFull.kind !== "sports") throw new Error("expected sports");
assert.equal(noFull.input.productionStyle, "light");
assert.deepEqual(noFull.soundStyles, ["clean", "light"]);
assert.ok(noFull.flags.some((f) => f.includes("can't be produced")), "unavailable sound style is flagged");
const lightPick = normalizeQuickStartProposal({ ...sportsReply, soundStyle: "light" }, { ...ctx, soundStyles: ["clean", "light", "full"] });
if (lightPick.kind !== "sports") throw new Error("expected sports");
assert.equal(lightPick.input.productionStyle, "light");
assert.ok(!lightPick.flags.some((f) => f.includes("Sound style")));
const silent = normalizeQuickStartProposal(sportsReply, ctx); // no library info, no pick
if (silent.kind !== "sports") throw new Error("expected sports");
assert.equal(silent.input.productionStyle, "clean");
assert.ok(!silent.flags.some((f) => f.includes("Sound style")), "no pick = default, not a flag");
assert.ok(buildQuickStartPrompt({ description: "x", hosts, allowBusiness: false, soundStyles: ["clean"] }).systemPrompt.includes("- clean:"));
assert.ok(!buildQuickStartPrompt({ description: "x", hosts, allowBusiness: false, soundStyles: ["clean"] }).systemPrompt.includes("- full:"), "unavailable styles are not offered to the model");

// 8. Teams: only real teams in the chosen sports worlds become Team ids.
const teams = [
  { id: "seed:nfl:kc", leagueId: "NFL", name: "Chiefs" },
  { id: "seed:nfl:buf", leagueId: "NFL", name: "Bills" },
  { id: "seed:nba:lal", leagueId: "NBA", name: "Lakers" },
];
assert.deepEqual(matchTeams(["Kansas City Chiefs", "bills", "Chiefs"], teams, ["NFL"]), { ids: ["seed:nfl:kc", "seed:nfl:buf"], unmatched: [] });
assert.deepEqual(matchTeams(["Los Angeles Lakers"], teams, ["NFL"]).ids, [], "a team outside the chosen sports worlds is not followed");
assert.deepEqual(matchTeams(["Springfield Isotopes"], teams, ["NFL"]).unmatched, ["Springfield Isotopes"]);
const withTeams = normalizeQuickStartProposal({ ...sportsReply, teams: ["Kansas City Chiefs", "Los Angeles Lakers", "Gotham Rogues"] }, { ...ctx, teams });
if (withTeams.kind !== "sports") throw new Error("expected sports");
assert.deepEqual(withTeams.input.teams, ["seed:nfl:kc"]);
assert.deepEqual(withTeams.teamOptions.map((t) => t.id), ["seed:nfl:kc"], "only applicable teams are offered");
assert.ok(withTeams.flags.some((f) => f.includes("Gotham Rogues") && f.includes("Los Angeles Lakers")), "dropped teams are named");
const noLeague = normalizeQuickStartProposal({ ...sportsReply, verticals: ["Poker"], teams: ["Kansas City Chiefs"] }, { ...ctx, teams });
if (noLeague.kind !== "sports") throw new Error("expected sports");
assert.deepEqual(noLeague.input.teams, [], "a team-less sports world follows no team");
// Business never carries team or sound suggestions.
const bizTeams = normalizeQuickStartProposal({ kind: "business", name: "Carrier Talk", teams: ["Kansas City Chiefs"], soundStyle: "full" }, { ...bizCtx, teams, soundStyles: ["clean", "light", "full"] });
assert.equal(bizTeams.kind, "business");
assert.ok(!("teamOptions" in bizTeams) && !("soundStyles" in bizTeams) && !JSON.stringify(bizTeams).includes("seed:nfl"), "business proposal has no teams or sound");

// 9. Inheritance: the show's style reaches an episode that set none; the episode's own choice wins.
assert.deepEqual(inheritShowSoundDesign(undefined, { productionStyle: "light", sfxDensity: "hype" }), { style: "light", sfxDensity: "hype" });
assert.deepEqual(inheritShowSoundDesign({ style: "clean" }, { productionStyle: "full", sfxDensity: "subtle" }), { style: "clean", sfxDensity: "subtle" });
assert.equal(inheritShowSoundDesign(undefined, { productionStyle: "loud" }), undefined);
assert.equal(inheritShowSoundDesign(undefined, null), undefined);

// 10. Source checks: persistence and the production path (no database here).
const src = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const actions = src("app/app/podcasts/actions.ts");
assert.ok(/\.\.\.\(v\.productionStyle \? \{ productionStyle: v\.productionStyle \} : \{\}\)/.test(actions), "createPodcast/updatePodcast write the chosen style");
assert.ok(!/productionStyle: "full",\s*sfxDensity: "subtle",\s*\},/.test(actions), "an update no longer resets the style to full");
assert.ok((actions.match(/productionStyle: "full", sfxDensity: "subtle", \.\.\.rows\.production/g) ?? []).length === 2, "defaults apply only when creating the row");
assert.ok(/isProductionStyle\(input\.productionStyle\)/.test(actions), "an invalid style is refused server-side");
const creation = src("lib/services/episodeCreation.ts");
assert.ok(/inheritShowSoundDesign\(settings\.soundDesign, podcast\.productionConfig\)/.test(creation), "createEpisodeDraft applies the show's sound");
const builder = src("app/studio/create/RundownBuilder.tsx");
assert.ok(/productionStyle: podcastId && !soundDirty && activePodcast\?\.productionStyle \? undefined : productionStyle/.test(builder), "the Create flow inherits the show's sound unless changed for the episode");
const qs = src("app/studio/shows/new/QuickStart.tsx");
assert.ok(/proposal\.soundStyles\.length > 1/.test(qs) && /teamChoices\.length > 0/.test(qs), "Quick Start hides sound/team choices that cannot apply");
assert.ok(/await createPodcast\(input\)/.test(qs), "accepting creates through the same createPodcast action");
const show = src("app/studio/shows/[id]/page.tsx");
assert.ok(/data-testid="show-sound-style"/.test(show) && /data-testid="show-teams"/.test(show), "the show page shows the saved style and teams");

console.log("Show Quick Start proposal mapping (fake LLM reply): 10 passed, 0 failed");
