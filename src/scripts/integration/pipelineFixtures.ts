// Deterministic fixtures for src/scripts/integration/productionPipeline.ts.
//
// ONLY the outside world is faked: the language model, Fish's HTTP API, the RSS
// feed, article/website fetches and web search. Every fixture is installed
// in-process by the suite through a test-only seam that refuses to install in
// production; nothing here is reachable from configuration. Every internal
// service, validator, gate and worker handler runs for real.
//
// The fixture model is literal: it answers each pipeline stage with the
// smallest output that stage's real validator accepts, quotes the evidence it
// is handed, and records every prompt so the suite can prove what reached it.

import { spawnSync } from "node:child_process";
import type { GenerateStructuredOutputOptions, LLMProvider } from "../../lib/providers/llm/interface";
import { currentLlmStage, recordLlmCall } from "../../lib/providers/llm/costLedger";
import type { SafeFetchResult } from "../../lib/net/safeFetch";
import type { ExaLike } from "../../lib/business/researchProviders";
import { JUDGE_AXES } from "../../lib/services/scriptQualityJudge";

// ---------------------------------------------------------------- recording

export interface RecordedCall {
  stage: string;
  kind: string;
  model: string;
  systemPrompt: string;
  cacheableContext: string;
  prompt: string;
}

export const llmCalls: RecordedCall[] = [];
export const callText = (c: RecordedCall) => [c.systemPrompt, c.cacheableContext, c.prompt].join("\n");

/** What the suite tells the fixture about the episode being written. */
export const fixtureState = {
  /** Episode cast in pipeline order (Episode.hostIds order). */
  hostNames: ["", ""] as [string, string],
  /** Marker every fixture news headline carries, so the model only cites ours. */
  newsTag: "",
  /** Beats of the outline this run returned (the turn plan is built from them). */
  beats: [] as Beat[],
  /** Facts per topic beat, parsed from the outline prompt's evidence. */
  factsByTopic: new Map<string, Fact[]>(),
  /** Brief source ids the executive producer should cite when offered. */
  preferredSourceIds: [] as string[],
};

interface Ref { type: string; id: string }
interface Fact { text: string; evidenceRefs: Ref[] }
interface Beat { beatIndex: number; segmentType: string; topicId?: string }

// ---------------------------------------------------------------- text

// Lines are built from STOP words plus three content words that no other line
// uses. That keeps every content 4-gram unique (the listener check recycles
// nothing), keeps the two hosts lexically distinct (exclusive vocabularies),
// and carries no numbers, rumours, odds or greetings.
const A_VOCAB = (
  "ledger payroll arbitration luxury threshold actuarial amortized escrow clawback deferral indemnity rebate " +
  "valuation liability surplus prorated buyout guarantee incentive invoice penalty spreadsheet projection forecast " +
  "discount premium extension waiver allocation budget margin leverage exposure hedge ownership franchise asset capital"
).split(" ");
const B_VOCAB = (
  "dugout bullpen clubhouse rotation velocity framing baserunning platoon matchup fatigue mechanics sequence " +
  "slider changeup fastball command contact launch infield outfield tagging stealing lineup reliever closer " +
  "starter innings catcher shortstop batting fielding sprint hamstring stride tempo release tunnel deception sinker cutter"
).split(" ");
const TEMPLATES = [
  (a: string, b: string, c: string) => `So if it was up to me, the ${a} and the ${b} is not the ${c} at all, and that is all there is to it for me.`,
  (a: string, b: string, c: string) => `No, but if you have the ${a} there, then the ${b} is just not what the ${c} was, and that is it.`,
  (a: string, b: string, c: string) => `And I do not think it is the ${a}, it is the ${b}, and if you had the ${c} then you would have it.`,
];
const used = new Map<string, number>();
function opinionLine(host: string, hostIndex: number): string {
  const pool = hostIndex === 0 ? A_VOCAB : B_VOCAB;
  const n = used.get(host) ?? 0;
  used.set(host, n + 1);
  const w = (k: number) => `${pool[(n * 3 + k) % pool.length]}${n * 3 + k >= pool.length ? "s" : ""}`;
  return TEMPLATES[n % TEMPLATES.length](w(0), w(1), w(2));
}
export function resetFixtureText(): void {
  used.clear();
}
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

// ---------------------------------------------------------------- turn plans

/** Two topics: cold_open, intro(1), topic(2), transition(3), topic(4), closing(5).
 *  37 turns + the 4-line cold open = 41 lines: the fact-check hard-fails any
 *  script under 40 lines (factCheckService's structural rule), so the plan must
 *  clear it. Plan rhythm (scriptCreativePipeline's turn-plan validator): runs
 *  <=3, threes 3/20 (limit 4), modal run 55% (limit 70%), alternation 52.8%
 *  (limit 55%). With the cold open: alternation 57.5% (invariant ceiling 65%),
 *  23/18 lines. */
const TWO_TOPIC_SPEC: Array<[0 | 1, number]> = [
  [0, 1], [0, 1], [1, 1], [1, 1],
  [0, 2], [0, 2], [0, 2], [1, 2], [1, 2], [0, 2], [1, 2], [1, 2], [0, 2], [0, 2], [1, 2], [0, 2], [0, 2], [0, 2], [1, 2], [1, 2],
  [0, 3],
  [0, 4], [1, 4], [0, 4], [0, 4], [1, 4], [1, 4], [0, 4], [0, 4], [0, 4], [1, 4], [0, 4], [0, 4],
  [1, 5], [1, 5], [0, 5], [1, 5],
];
/** One topic: cold_open, intro(1), topic(2), closing(3). 22 turns, 11 runs:
 *  runs <=3, threes 2/11, pairs 7/11 (64%), alternation 10/21 (48%), 12/10 turns. */
const ONE_TOPIC_SPEC: Array<[0 | 1, number]> = [
  [0, 1], [0, 1], [1, 1], [1, 1],
  [0, 2], [0, 2], [0, 2], [1, 2], [1, 2], [0, 2], [0, 2], [1, 2], [1, 2], [0, 2], [1, 2], [1, 2], [0, 2], [0, 2], [0, 2],
  [1, 3], [1, 3], [0, 3],
];

function turnPlan(): Array<Record<string, unknown>> {
  const topicBeats = fixtureState.beats.filter((b) => b.segmentType === "topic");
  const spec = topicBeats.length >= 2 ? TWO_TOPIC_SPEC : ONE_TOPIC_SPEC;
  // Map the spec's beat numbers onto the real skeleton's beat indexes (same shape).
  const realBeats = fixtureState.beats.filter((b) => b.segmentType !== "cold_open");
  return spec.map(([host, beatNo], turnIndex) => {
    const beat = realBeats[beatNo - 1];
    const firstOfBeat = spec.findIndex(([, b]) => b === beatNo) === turnIndex;
    const facts = beat?.topicId ? fixtureState.factsByTopic.get(beat.topicId) ?? [] : [];
    const isTopicOpener = beat?.segmentType === "topic" && firstOfBeat;
    const intent = isTopicOpener
      ? `set the table: ${facts[0]?.text.split(" ").slice(0, 8).join(" ") ?? "the story"}`
      : turnIndex === 1
      ? `Turn ${turnIndex}: concede the previous point, then press what it leaves open.`
      : `Turn ${turnIndex}: press the point the previous turn left open.`;
    return {
      turnIndex,
      beatIndex: beat?.beatIndex ?? 0,
      speakerName: fixtureState.hostNames[host],
      intent,
      factRefs: isTopicOpener && facts[0] ? facts[0].evidenceRefs : [],
      targetWords: 26,
    };
  });
}

// ---------------------------------------------------------------- prompt parsing

function skeletonFrom(prompt: string): Beat[] {
  const at = prompt.indexOf("THE RUNDOWN IS FIXED");
  if (at < 0) throw new Error("fixture: outline prompt carried no rundown skeleton");
  const start = prompt.indexOf("[", at);
  const end = prompt.indexOf("\n]", start);
  return JSON.parse(prompt.slice(start, end + 2)) as Beat[];
}

/** "Topic #n:" blocks in rundown order, each with its "Key Grounded Facts:" JSON. */
function factsPerTopicBlock(text: string): Fact[][] {
  const blocks = text.split(/^Topic #\d+: /m).slice(1);
  return blocks.map((b) => {
    const m = b.match(/^Key Grounded Facts: (.+)$/m);
    if (!m) return [];
    try {
      const arr = JSON.parse(m[1]);
      return (Array.isArray(arr) ? arr : [])
        .filter((f: any) => typeof f?.text === "string" && Array.isArray(f?.evidenceRefs) && f.evidenceRefs.length)
        .map((f: any) => ({ text: f.text, evidenceRefs: f.evidenceRefs.map((r: any) => ({ type: r.type, id: r.id })) }));
    } catch {
      return [];
    }
  });
}

function writerAssignment(prompt: string): { host: string; turns: Array<{ turnIndex: number; facts: Ref[] }> } {
  const turns: Array<{ turnIndex: number; facts: Ref[] }> = [];
  let host = "";
  for (const m of prompt.matchAll(/>>> TURN (\d+) — YOURS \(([^)]+)\)[^\n]*/g)) {
    host = m[2];
    const facts = m[0].match(/facts: (\[.*\])\s*$/);
    let refs: Ref[] = [];
    try { refs = facts ? JSON.parse(facts[1]).map((r: any) => ({ type: r.type, id: r.id })).filter((r: Ref) => r.type && r.id) : []; } catch { refs = []; }
    turns.push({ turnIndex: Number(m[1]), facts: refs });
  }
  if (!host) throw new Error("fixture: host-writer prompt carried no turn allocation");
  return { host, turns };
}

function factTextFor(refs: Ref[]): string | null {
  for (const facts of fixtureState.factsByTopic.values()) {
    const hit = facts.find((f) => f.evidenceRefs.some((r) => refs.some((x) => x.type === r.type && x.id === r.id)));
    if (hit) return hit.text;
  }
  return null;
}

// ---------------------------------------------------------------- stage answers

const line = (lineIndex: number, speakerName: string, text: string, extra: Record<string, unknown> = {}) => ({
  lineIndex, speakerName, text, tone: "conversational", energy: "medium", pauseBefore: "none",
  isInterruption: false, evidenceRefs: [], isFactualClaim: false, needsHumanReview: false, ...extra,
});

function coldOpen(variant: string): Array<Record<string, unknown>> {
  const [a, b] = fixtureState.hostNames;
  // Name the people/teams of the lead story (orientation), then argue.
  const lead = [...fixtureState.factsByTopic.values()][0]?.[0]?.text ?? "";
  const names = (lead.match(/\b[A-Z][a-z]{2,}\b/g) ?? []).filter((w) => !["The", "And", "Head"].includes(w)).slice(0, 3).join(" and ");
  return [
    line(0, a, `The thing with ${names || "this one"} is not the ${variant} at all, and if you have the memorandum, it is the signature.`),
    line(1, b, `No, it is about ${names || "them"} and the footage, and if you had seen the replay you would not be on the warmups.`),
    line(2, a, `And that is all it is, the opening is the opening, and you do not get to put it on the tranche when it is the dividend that did it.`),
    line(3, b, `So it is the windup then, it is the pickoff, and if you had the footwork in it you would have the shoulder in it too, that is it.`),
  ];
}

function brief(prompt: string): Record<string, unknown> {
  const hostIds = [...prompt.matchAll(/^- id "([^"]+)": /gm)].map((m) => m[1]);
  const research = prompt.slice(prompt.indexOf("Research on file:"));
  const offered = [...research.matchAll(/^- id "([^"]+)": /gm)].map((m) => m[1]);
  // A shared database can hold other topics; cite only the ones this run created.
  const preferred = offered.filter((id) => fixtureState.preferredSourceIds.includes(id));
  const sourceIds = preferred.length ? preferred : offered;
  const r = (value: string) => ({ value, rationale: "It serves the creator's goal." });
  return {
    title: r(BRIEF_SENTINELS.title), positioning: r("A show that argues from the record."), audience: r("Fans who want the argument, not the noise."),
    angle: r("Who actually made the call."), thesis: r(BRIEF_SENTINELS.thesis), hook: r("Open on the decision nobody wants to own."),
    researchNeeds: [], evidence: sourceIds.slice(0, 2).map((sourceId) => ({ sourceId, use: "anchor the segment" })),
    segments: [{ title: "The decision", goal: "Name who decided", sourceIds: sourceIds.slice(0, 1) }, { title: "The verdict", goal: "Land a verdict each", sourceIds: sourceIds.slice(1, 2) }],
    hostAssignments: hostIds.slice(0, 2).map((hostId, i) => ({ hostId, perspective: i === 0 ? "the front office is right" : "the player is right", role: i === 0 ? "lead" : "foil" })),
    counterarguments: ["The schedule explains it."], disagreements: ["Whether the call was fair."], insiderInsights: [], takeaways: ["Watch who owns the decision."],
    conclusion: r("Agree on what would settle it."), targetMinutes: 4, productionStyle: "clean", soundDirection: r("Voices only."),
  };
}

export const BRIEF_SENTINELS = {
  title: "Who Owns The Call",
  thesis: "FIXTURE-THESIS the decision belongs to whoever signed it, not whoever explains it",
};

function sportsTopics(prompt: string): Record<string, unknown> {
  const json = JSON.parse(prompt.slice(prompt.indexOf("{")));
  const ours = (json.news ?? []).filter((n: any) => String(n.title).includes(fixtureState.newsTag));
  const scores = { unresolvedUncertainty: 90, humanConsequence: 92, opposingInterpretations: 90, novelty: 88, revealPotential: 85, emotionalContradiction: 86, evidenceRichness: 90, positionChangePotential: 85 };
  return {
    topics: ours.map((n: any) => ({
      title: `${String(n.title).replace(fixtureState.newsTag, "").trim()}: who made that call?`,
      sport: "Football", leagueId: "NFL",
      summary: `The decision in "${n.title}" divides the people it affects.`,
      whyFansCare: "A person's role changed and nobody owns the decision.",
      whyHostAWillAgree: "He trusts the people who made the call.",
      whyHostBWillDisagree: "He thinks the person affected was failed.",
      controversyScore: 85, starPowerScore: 80, bettingRelevanceScore: 5, recencyScore: 95,
      editorialScores: scores,
      evidenceIds: [{ type: "newsItem", id: n.id }],
    })),
  };
}

function sportsResearchBrief(prompt: string): Record<string, unknown> {
  const packet = JSON.parse(prompt.slice(prompt.indexOf("{")));
  const news = (packet.evidence?.news ?? []) as Array<{ id: string; title: string; summary?: string }>;
  const n = news.find((x) => x.title.includes(fixtureState.newsTag)) ?? news[0];
  if (!n) throw new Error("fixture: research-brief prompt carried no news evidence");
  const cite = [{ type: "newsItem", id: n.id }];
  // The fact is the news summary, quoted — the fixture invents nothing.
  const fact = (n.summary ?? n.title).replace(/\s+/g, " ").trim();
  return {
    classification: "news_reaction",
    mainAngle: "Who actually made the decision",
    whyMattersNow: "It changes who is accountable this week",
    keyFactsContext: [{ text: fact, evidenceRefs: cite, confidence: "high" }],
    onAirTalkingPoints: [{ text: "The decision was announced, not explained.", evidenceRefs: cite }],
    contrarianAngle: "The coaches had no better option",
    strongestDebateQuestion: "Was it the right call or just the easy one?",
    suggestedHostTake: "Wait for the next game before judging",
    argumentForHostA: "The staff made the only call the situation allowed.",
    argumentForHostAEvidenceRefs: cite,
    argumentForHostB: "The person affected deserved an explanation first.",
    argumentForHostBEvidenceRefs: cite,
    counterArguments: [{ host: fixtureState.hostNames[0], claim: "The call was announced in plain terms.", evidenceRefs: cite }],
    unsafeClaims: [],
    sourceIds: cite,
  };
}

// ---- business engine (shapes follow src/scripts/testBusinessIntegration.ts)

export const BUSINESS_CORPUS = {
  industry: "Insurance",
  sub: "Final expense",
  queries: ["final expense chargeback economics", "final expense live transfer persistency"],
  demand: ["final expense leads", "final expense transfers"],
  sources: [
    { url: "https://naic-review.example/final-expense-lapse", title: "Final expense lapse study", text: "Final expense policies sold through live transfers lapsed at 31% in the first year, compared with 18% for referrals. The analysis draws on filings and carrier bulletins over the past year." },
    { url: "https://agentdaily.example/chargebacks", title: "Chargebacks explained", text: "Carriers claw back advance commissions when a final expense policy lapses within the first 12 months of issue. The analysis draws on filings and carrier bulletins over the past year." },
    { url: "https://leadwatch.example/transfer-pricing", title: "Transfer pricing", text: "Live transfers for final expense sold for $45 to $70 each in 2025, while aged leads sold for under $5. The analysis draws on filings and carrier bulletins over the past year." },
    { url: "https://statedoi.example/complaints", title: "Complaint trends", text: "The department recorded 412 final expense complaints in 2025, most involving resold lead data and repeated calls. The analysis draws on filings and carrier bulletins over the past year." },
  ],
  topics: [
    { title: "Why final expense live transfers lose money after chargebacks", category: "INSIDER_INTELLIGENCE" },
    { title: "Final expense persistency: referrals versus transfers", category: "EVERGREEN" },
  ],
};
export const BUSINESS_SITE = {
  origin: "https://buckeye-fe.test",
  home: "Buckeye Final Expense places final expense life insurance policies for seniors across Ohio and Indiana. Our licensed agents compare carriers and explain chargebacks and waiting periods before anyone signs.",
};

const sourceBlocks = (prompt: string) =>
  [...prompt.matchAll(/<source id="([^"]+)"[^>]*>\n([^\n]*)\n([\s\S]*?)\n<\/source>/g)].map((m) => ({ id: m[1], title: m[2], text: m[3] }));
const firstSentence = (t: string) => t.split(/(?<=\.)\s/)[0];
const rating = (r: number) => ({ rating: r, justification: "From the cited sources." });

function businessTopics(prompt: string) {
  const c = BUSINESS_CORPUS;
  const src = sourceBlocks(prompt).filter((s) => !s.id.startsWith("x"));
  if (src.length < 2) throw new Error(`fixture: topic prompt carried ${src.length} source block(s)`);
  return {
    mechanisms: [{ mechanism: `${c.sub} chargebacks`, sourceIds: src.slice(0, 2).map((s) => s.id) }],
    topics: c.topics.map((t, i) => {
      const cited = [src[i % src.length], src[(i + 1) % src.length]];
      return {
        category: t.category, title: t.title, businessNiche: c.sub, targetListener: `${c.sub} agency owners`,
        coreQuestion: `What does ${t.title.toLowerCase()} mean for ${c.sub.toLowerCase()} agencies?`,
        listenerProblem: "Margins disappear without a clear cause.", whyItMatters: "It changes the unit economics.", whyNow: null,
        undercoveredInformation: "Rarely discussed outside the trade.", potentialOriginalAnalysis: "Compare retention by lead source from the cited figures.",
        practicalValue: "A checklist agencies can apply.", researchLimitations: [],
        sourceIds: cited.map((s) => s.id), observationIds: [],
        keyClaims: cited.map((s) => ({ claim: firstSentence(s.text), sourceId: s.id, quote: firstSentence(s.text) })),
        ratings: { originalAnalysis: rating(0.8), undercoveredKnowledge: rating(0.8), industrySpecificity: rating(0.9), practicalUsefulness: rating(0.8), evidenceSupportedDepth: rating(0.8), targetListenerFit: rating(0.9), timelinessOrEvergreen: rating(0.8) },
      };
    }),
  };
}

function businessDossier(prompt: string) {
  const src = sourceBlocks(prompt).filter((s) => !/FIRST_PARTY/.test(s.title));
  if (src.length < 4) throw new Error(`fixture: dossier prompt carried ${src.length} independent source block(s)`);
  const item = (s: { id: string; text: string }) => ({ claim: firstSentence(s.text), sourceId: s.id, quote: firstSentence(s.text) });
  return {
    premise: "The cheapest lead can be the most expensive policy.", targetListener: "Final expense agency owners", centralQuestion: "Where does the commission go?", listenerPromise: "You will know which number to watch.",
    industryContext: [item(src[0])], verifiedFacts: src.slice(1, 3).map(item), verifiedStatistics: src.slice(3, 4).map((s) => ({ ...item(s), asOf: "2025" })),
    mechanisms: [{ explanation: "Advance commissions create a clawback exposure.", sourceIds: [src[1].id] }],
    originalAnalysis: [{ finding: "Cost per retained policy", method: "Divide lead price by retention", inputs: [{ label: "close rate", value: "20%", sourceId: null, hypothetical: true }], result: "Illustrative only", status: "completed" }],
    expertDetails: [], practicalApplications: ["Track retention by lead source."], workedExamples: [{ title: "Hypothetical month", steps: ["Say you buy ten transfers"], hypothetical: true, sourceIds: [] }],
    competingInterpretations: [], misconceptions: [], uncertainties: ["Regional variation is unknown."],
    storyStructure: [{ beat: "Hook", purpose: "Stakes" }, { beat: "Mechanism", purpose: "Explain" }, { beat: "Playbook", purpose: "Apply" }],
    hook: "The cheapest option can be the most expensive one.", takeaway: "Measure what you keep, not what you buy.", factCheckRequirements: [],
  };
}

function discovery(prompt: string) {
  // Quote the homepage verbatim; nothing invented.
  const quote = BUSINESS_SITE.home.split(". ")[0];
  if (!prompt.includes(quote)) throw new Error("fixture: discovery prompt did not carry the fetched homepage");
  return {
    findings: [
      { field: "BUSINESS_OVERVIEW", value: quote, evidenceQuote: quote, sourceIndex: 0, confidence: 0.9 },
      { field: "GEOGRAPHIC_COVERAGE", value: "Ohio and Indiana", evidenceQuote: "seniors across Ohio and Indiana", sourceIndex: 0, confidence: 0.85 },
    ],
  };
}

// ---------------------------------------------------------------- dispatcher

function answer(stage: string, o: GenerateStructuredOutputOptions): { kind: string; value: unknown } {
  const sys = o.systemPrompt ?? "";
  const p = o.prompt ?? "";
  const [a, b] = fixtureState.hostNames;

  if (sys.includes("You are the executive producer of a professional")) return { kind: "executive_brief", value: brief(p) };
  // Business engine (no stage labels; identified by the engine's own system prompts).
  if (sys.includes("You extract a structured profile of a business")) return { kind: "business_discovery", value: discovery(p) };
  if (sys.includes("You plan research for a podcast")) return { kind: "business_plan", value: { audienceNeeds: [`Understand ${BUSINESS_CORPUS.sub} economics`], researchQueries: BUSINESS_CORPUS.queries, demandTerms: BUSINESS_CORPUS.demand } };
  if (sys.includes("You are the research editor for a business podcast")) return { kind: "business_topics", value: businessTopics(p) };
  if (sys.includes("You are an independent podcast editor reviewing topic proposals")) return { kind: "business_review", value: { reviews: [...p.matchAll(/<proposal index="(\d+)">/g)].map((m) => ({ index: Number(m[1]), verdict: "keep", genericness: 0.1, note: "Specific." })) } };
  if (sys.includes("You are the lead researcher preparing a dossier")) return { kind: "business_dossier", value: businessDossier(p) };
  // The fixture judge entails: it is the stand-in for an independent model, and
  // the claims it sees are verbatim restatements of their cited passages.
  if (sys.includes("You are an independent fact verifier")) return { kind: "entailment_judge", value: { label: "entailed" } };
  if (sys.includes("You are an independent claim auditor")) return { kind: "claim_classifier", value: { lines: [...p.matchAll(/<line index="(\d+)">/g)].map((m) => ({ lineIndex: Number(m[1]), factual: false, claims: [] })) } };

  switch (true) {
    case stage === "topics:generate": return { kind: "topics", value: sportsTopics(p) };
    case stage === "topics:classify": return { kind: "classify", value: { classification: "news_reaction" } };
    case stage === "topics:research-brief": return { kind: "research_brief", value: sportsResearchBrief(p) };
    case stage === "script:story-spine":
      fixtureState.beats = [];
      return { kind: "spine", value: { spine: {
        aboutInOneSentence: "A decision changed someone's role and nobody will own it.",
        unresolvedQuestion: "Was it the right call, or only the easy one?",
        whyItMattersToAListener: "Every future decision runs through the same people.",
        whatWouldSettleIt: "An explanation from whoever made the call.",
        hostStakes: [{ speakerName: a, stake: "He defended the decision makers before." }, { speakerName: b, stake: "He thinks the person affected was failed." }],
        rejectedFrames: ["a simple bad-call story"],
      } } };
    case stage === "script:outline": {
      const skeleton = skeletonFrom(p);
      const perTopic = factsPerTopicBlock(p);
      fixtureState.factsByTopic = new Map();
      const topicBeats = skeleton.filter((x) => x.segmentType === "topic");
      topicBeats.forEach((beat, i) => fixtureState.factsByTopic.set(beat.topicId!, perTopic[i] ?? []));
      fixtureState.beats = skeleton;
      return { kind: "outline", value: { beats: skeleton.map((beat) => {
        const facts = beat.topicId && beat.segmentType === "topic" ? fixtureState.factsByTopic.get(beat.topicId) ?? [] : [];
        return {
          ...beat, title: beat.segmentType === "topic" ? `The call: ${facts[0]?.text.split(" ").slice(0, 6).join(" ") ?? "the story"}` : (beat as any).title || beat.segmentType,
          goal: "move the argument", angle: "who owns the decision", escalation: "press the weak point",
          factRefs: facts.slice(0, 1).flatMap((f) => f.evidenceRefs),
          ...(beat.segmentType === "topic" ? { orientation: `${facts[0]?.text ?? "The story"} That is what happened, and that is who it happened to.` } : {}),
        };
      }) } };
    }
    case stage === "script:private-agendas":
      return { kind: "agendas", value: { agendas: [a, b].map((speakerName, i) => ({
        speakerName,
        exclusiveFactResponsibility: i === 0 ? "the decision makers' side" : "the affected person's side",
        protectedBelief: i === 0 ? "process beats feelings" : "people beat process",
        avoidedConcession: i === 0 ? "that nobody explained it" : "that the call was allowed",
        behavioralTrigger: "being told it was obvious",
        misconceptionAboutOtherHost: "that he never changes his mind",
        genuineQuestion: "what would change your mind?",
        privateObjective: i === 0 ? "get a concession on timing" : "get a concession on fairness",
      })) } };
    case stage === "script:cold-open-variants":
      return { kind: "cold_open_variants", value: { variants: ["accusation", "consequence", "contradiction"].map((id) => ({ id, lines: coldOpen(id) })) } };
    case stage === "script:cold-open-judge":
      return { kind: "cold_open_judge", value: { judgments: [{ id: "accusation", score: 88, reasons: ["opens mid-argument"] }, { id: "consequence", score: 71, reasons: ["slower"] }, { id: "contradiction", score: 64, reasons: ["early answer"] }] } };
    case stage === "script:turn-plan":
      if (!fixtureState.beats.length) throw new Error("fixture: turn plan requested before an outline");
      return { kind: "turn_plan", value: { turns: turnPlan() } };
    case stage.startsWith("script:host-writer:"): {
      const { host, turns } = writerAssignment(p);
      const hostIndex = host === a ? 0 : 1;
      return { kind: "host_lines", value: { lines: turns.map(({ turnIndex, facts }) => {
        const fact = facts.length ? factTextFor(facts) : null;
        return fact
          ? { turnIndex, speakerName: host, text: `${fact} And that is what we have to go on.`, tone: "measured", energy: "medium", pauseBefore: "none", isInterruption: false, evidenceRefs: facts, isFactualClaim: true }
          : { turnIndex, speakerName: host, text: opinionLine(host, hostIndex), tone: hostIndex === 0 ? "pointed" : "dry", energy: "medium", pauseBefore: "none", isInterruption: false, evidenceRefs: [], isFactualClaim: false };
      }) } };
    }
    case stage === "script:dialogue-director": return { kind: "director", value: { repairs: [], notes: [] } };
    case stage === "script:continuity-editor": return { kind: "continuity", value: { callbacksLanded: [], callbacksAttemptedButFlat: [], characterHistoryConflicts: [], runningBitsUsed: [], issues: [] } };
    case stage === "script:selfverify-semantic":
    case stage === "factcheck:semantic-review":
      return { kind: "semantic_review", value: { status: "passed", summary: "Every factual line restates its cited evidence.", lineResults: [], unsupportedClaims: [], misleadingClaims: [], unsafeClaimsUsed: [], missingEvidence: [], confidence: "high" } };
    case stage === "quality:judge":
      return { kind: "quality_judge", value: { axes: Object.fromEntries(JUDGE_AXES.map((x) => [x, 8])), overall: 82, bothHostsSoundLikeOneModel: false, strengths: ["distinct hosts"], weaknesses: [], evidenceQuotes: [] } };
    case stage === "content-assets:show-notes":
      return { kind: "show_notes", value: { episodeSummary: "Two hosts argue about who owns a decision.", keyDebates: [{ topicTitle: "The call", hostAAngle: "process", hostBAngle: "people", whatMakesItDebatable: "Nobody explained it." }], bestLines: [], sourceGroundedNotes: [] } };
  }
  // Rewrite/repair passes (self-verify rewrite, listener repair, antithesis) are
  // best-effort in the product; the fixture declines them so the script under
  // test is exactly what the writers produced. Anything else is an unknown call
  // and fails loudly with where it came from.
  throw new Error(`fixture LLM: no answer for stage "${stage}" (system: ${sys.slice(0, 90).replace(/\s+/g, " ")} | prompt: ${p.slice(0, 160).replace(/\s+/g, " ")})`);
}

export class FixtureLLMProvider implements LLMProvider {
  readonly name: string;
  private usage = { inputTokens: 0, outputTokens: 0, requestCount: 0 };
  constructor(private readonly model: string) {
    this.name = `fixture/${model}`;
  }
  async generateText(options: { prompt: string; systemPrompt?: string }): Promise<string> {
    throw new Error(`fixture LLM: generateText is not used by the pipeline under test (stage ${currentLlmStage()}): ${String(options.prompt).slice(0, 120)}`);
  }
  async generateStructuredOutput<T = unknown>(options: GenerateStructuredOutputOptions): Promise<T> {
    const stage = currentLlmStage();
    const call: RecordedCall = {
      stage, kind: "pending", model: this.model,
      systemPrompt: options.systemPrompt ?? "",
      cacheableContext: (options as { cacheableContext?: string }).cacheableContext ?? "",
      prompt: options.prompt ?? "",
    };
    llmCalls.push(call);
    const started = Date.now();
    const { kind, value } = answer(stage, options);
    call.kind = kind;
    const tkIn = Math.ceil(callText(call).length / 4);
    const tkOut = Math.ceil(JSON.stringify(value).length / 4);
    this.usage.inputTokens += tkIn; this.usage.outputTokens += tkOut; this.usage.requestCount += 1;
    recordLlmCall({ provider: "fixture", model: this.model, tkIn, tkOut, durationMs: Date.now() - started });
    // The caller's own validator, exactly as a real provider runs it.
    const problem = options.validate?.(value);
    if (problem) throw new Error(`fixture LLM: the ${kind} answer was rejected by its validator: ${problem}`);
    return value as T;
  }
  getAccumulatedUsage() {
    return { ...this.usage };
  }
}

// ---------------------------------------------------------------- audio

let ffmpegChecked = false;
export function requireFfmpeg(): void {
  if (ffmpegChecked) return;
  for (const bin of ["ffmpeg", "ffprobe"]) {
    const r = spawnSync(bin, ["-version"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`${bin} is not installed or not on PATH — the real stitch cannot run. Install ffmpeg on the CI host.`);
  }
  ffmpegChecked = true;
}

/** A soft voiced tone (no clipping, no silences) at a speaking pace of ~2.6 words/s. */
function toneWav(seconds: number, sampleRate = 24000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    const fade = Math.min(1, i / 600, (samples - i) / 600);
    // Syllable-rate amplitude movement so loudness is speech-like, never silent.
    const env = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * t);
    const v = Math.sin(2 * Math.PI * 180 * t) * 0.7 + Math.sin(2 * Math.PI * 360 * t) * 0.3;
    data.writeInt16LE(Math.round(v * env * fade * 8000), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const audioCache = new Map<string, Buffer>();
function audioFor(text: string, format: string): Buffer {
  const spoken = text.replace(/<\|speaker:\d+\|>/g, " ").replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const seconds = Math.max(1, Math.round((wordCount(spoken) / 2.6 + 0.3) * 10) / 10);
  const key = `${seconds}:${format}`;
  const hit = audioCache.get(key);
  if (hit) return hit;
  const wav = toneWav(seconds);
  let out = wav;
  if (format !== "wav") {
    requireFfmpeg();
    const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", "-f", "mp3", "-b:a", "128k", "pipe:1"], { input: wav, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`fixture: ffmpeg could not encode mp3: ${String(r.stderr)}`);
    out = r.stdout;
  }
  audioCache.set(key, out);
  return out;
}

// ---------------------------------------------------------------- outside world

export interface PaidTtsCall { text: string; ok: boolean; scene: boolean }
export const fishCalls: PaidTtsCall[] = [];
export const refusedFetches: string[] = [];
/** Fail the next N Fish calls with HTTP 400 (models a provider error mid-run). */
export const fishFaults = { failNext: 0 };

export interface NewsFixture { feedUrl: string; items: Array<{ title: string; link: string; description: string; pubDate: Date }> }
export const newsFeed: NewsFixture = { feedUrl: "", items: [] };

function rssXml(): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture Wire</title>` +
    newsFeed.items.map((i) => `<item><title>${esc(i.title)}</title><link>${esc(i.link)}</link><description>${esc(i.description)}</description><pubDate>${i.pubDate.toUTCString()}</pubDate></item>`).join("") +
    `</channel></rss>`;
}

/** Global fetch fixture: the RSS feed and api.fish.audio. Every other host is refused. */
export function installFetchFixture(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (newsFeed.feedUrl && url === newsFeed.feedUrl) {
      return new Response(rssXml(), { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    if (url.startsWith("https://api.fish.audio/v1/tts")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string; format?: string; reference_id?: string | string[] };
      const text = String(body.text ?? "");
      const scene = Array.isArray(body.reference_id);
      if (fishFaults.failNext > 0) {
        fishFaults.failNext--;
        fishCalls.push({ text, ok: false, scene });
        return new Response(JSON.stringify({ message: "fixture: injected provider error" }), { status: 400, headers: { "content-type": "application/json" } });
      }
      fishCalls.push({ text, ok: true, scene });
      const format = body.format === "wav" ? "wav" : "mp3";
      return new Response(new Uint8Array(audioFor(text, format)), { status: 200, headers: { "content-type": format === "wav" ? "audio/wav" : "audio/mpeg" } });
    }
    refusedFetches.push(url);
    throw new Error(`fixture fetch: outbound request refused (${url})`);
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

const okResult = (url: string, body: string, contentType: string): SafeFetchResult =>
  ({ ok: true, finalUrl: url, status: 200, contentType, body, connectedAddresses: ["93.184.216.34"], redirectCount: 0 }) as SafeFetchResult;
const failResult = (message: string): SafeFetchResult => ({ ok: false, category: "fetch_failed", message } as SafeFetchResult);
const article = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title><meta property="og:site_name" content="Fixture Wire"></head><body><article><p>${body}</p><p>${body}</p></article></body></html>`;

/** safeFetch fixture: news articles, the business website and the keyless demand APIs. */
export async function safeFetchFixture(url: string): Promise<SafeFetchResult> {
  const item = newsFeed.items.find((i) => i.link === url);
  if (item) return okResult(url, article(item.title, item.description), "text/html");
  if (url === `${BUSINESS_SITE.origin}/` || url === BUSINESS_SITE.origin) return okResult(url, article("Buckeye Final Expense", BUSINESS_SITE.home), "text/html");
  if (url === `${BUSINESS_SITE.origin}/robots.txt`) return okResult(url, "User-agent: *\nAllow: /\n", "text/plain");
  if (url.startsWith(BUSINESS_SITE.origin)) return failResult("not found");
  if (url.startsWith("https://hn.algolia.com/")) {
    const term = new URL(url).searchParams.get("query") ?? "";
    return okResult(url, JSON.stringify({ hits: [{ objectID: `${term.length}1`, title: `Ask: ${term} economics`, points: 40, num_comments: 12, created_at: new Date().toISOString() }] }), "application/json");
  }
  if (url.startsWith("https://itunes.apple.com/")) return okResult(url, JSON.stringify({ resultCount: 3, results: [{ collectionName: "Some show" }] }), "application/json");
  refusedFetches.push(url);
  return failResult("fixture: outbound fetch refused");
}

export const exaQueries: string[] = [];
export const exaFixture: ExaLike = {
  async search(query: string) {
    exaQueries.push(query);
    return { results: BUSINESS_CORPUS.sources.map((s) => ({ url: s.url, title: s.title, text: s.text, publishedDate: new Date(Date.now() - 20 * 86400_000).toISOString().slice(0, 10) })) };
  },
};
