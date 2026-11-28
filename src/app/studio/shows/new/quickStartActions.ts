"use server";

// AI Quick Start: one model call that RECOMMENDS a show configuration.
// It saves nothing. Accepting a proposal calls the same createPodcast /
// createBusinessPodcast actions as the Custom path, so validation, plan caps
// and ownership stamping are identical.

import { db } from "@/lib/db";
import { currentUser } from "@/lib/currentUser";
import { businessPodcastsEnabledFor } from "@/lib/business/intelligenceType";
import { assertCanCreatePodcast } from "@/lib/services/entitlementService";
import { chargePaidCall, lockRefusal, withInFlightLock } from "@/lib/rateLimit";
import { getRoleLLMProvider } from "@/lib/providers/llm/factory";
import { roleHasRealProvider } from "@/lib/providers/llm/routing";
import { categoryOf, describeFailure, isBillingCategory, isConfigurationCategory } from "@/lib/providers/llm/errors";
import { resolveStandaloneSoundProfile } from "@/lib/services/podcastSoundProfile";
import { shouldStubQuickStart } from "@/lib/e2eSeam";
import {
  availableSoundStyles,
  type QuickStartTeam,
  QUICK_START_JSON_SCHEMA,
  buildQuickStartPrompt,
  normalizeQuickStartProposal,
  validateQuickStartShape,
  type QuickStartProposal,
} from "@/lib/shows/quickStart";

// The global (Sonnet-class) structured role, the same one the business
// follow-up questions use from a server action. Not the script writer.
const ROLE = "topic_classification" as const;

type Result =
  | { success: true; proposal: QuickStartProposal }
  | { success: false; error: string; unavailable?: boolean };

export async function recommendShowSetup(descriptionRaw: string): Promise<Result> {
  const user = await currentUser();
  if (!user) return { success: false, error: "Please sign in to create a show." };
  const run = await withInFlightLock(`quick-start:${user.id}`, 60_000, () => recommendFor(user, descriptionRaw));
  return run.ok ? run.value : { success: false, error: lockRefusal(run.reason, "A recommendation is already being made. Wait for it to finish.") };
}

async function recommendFor(user: NonNullable<Awaited<ReturnType<typeof currentUser>>>, descriptionRaw: string): Promise<Result> {

  const description = String(descriptionRaw ?? "").trim().slice(0, 1200);
  if (description.length < 15) return { success: false, error: "Describe the show in a sentence or two first." };

  // Don't spend a model call on a show the plan won't allow.
  const gate = await assertCanCreatePodcast(user.id);
  if (!gate.ok) return { success: false, error: gate.error };

  const stub = shouldStubQuickStart();
  if (!stub && !roleHasRealProvider(ROLE)) {
    return { success: false, unavailable: true, error: "The AI recommendation isn't available on this deployment. Use Custom to build the show yourself." };
  }

  // Same host visibility rule the create action enforces.
  const hosts = await db.aiHost.findMany({
    where: { isActive: true, isArchived: false, OR: [{ ownerId: user.id }, { ownerId: null }] },
    orderBy: { name: "asc" },
    select: { id: true, name: true, role: true },
  });
  const allowBusiness = businessPodcastsEnabledFor(user);
  // What can actually be applied: the league teams a show can follow (same
  // source as the show wizard) and the sound styles the shared library can
  // voice for a new show (it starts on the system default profile).
  const [teams, soundStyles] = await Promise.all([
    // Database rows only: createPodcast refuses a team id the database lacks.
    db.team.findMany({ where: { id: { startsWith: "seed:" } }, select: { id: true, leagueId: true, name: true } })
      .catch((): QuickStartTeam[] => []),
    resolveStandaloneSoundProfile(db).then(availableSoundStyles).catch(() => availableSoundStyles(null)),
  ]);

  const refused = await chargePaidCall("quickStart", user.id);
  if (refused) return { success: false, error: refused };

  let raw: unknown;
  try {
    const { systemPrompt, prompt } = buildQuickStartPrompt({ description, hosts, allowBusiness, soundStyles });
    raw = stub ? e2eReply(hosts) : await getRoleLLMProvider(ROLE).generateStructuredOutput({
      systemPrompt,
      prompt,
      jsonSchema: QUICK_START_JSON_SCHEMA as unknown as Record<string, any>,
      validate: validateQuickStartShape,
      temperature: 0.4,
      maxTokens: 2000,
    });
  } catch (err) {
    console.error("[quick-start] recommendation failed:", describeFailure(err));
    const category = categoryOf(err);
    const error = isBillingCategory(category)
      ? "The AI provider account is out of credit, so no recommendation could be made. Use Custom to build the show yourself."
      : isConfigurationCategory(category)
        ? "The AI provider isn't set up correctly on this deployment. Use Custom to build the show yourself."
        : category === "structured_output_invalid_after_repair"
          ? "The recommendation came back unreadable. Try again, or use Custom."
          : "The recommendation couldn't be made right now. Try again in a moment, or use Custom.";
    return { success: false, unavailable: true, error };
  }

  return { success: true, proposal: normalizeQuickStartProposal(raw, { description, hosts, allowBusiness, teams, soundStyles }) };
}

/** E2E harness only (shouldStubQuickStart): a fixed, valid reply that names a
 *  real NFL team and the always-available clean sound, so the browser test can
 *  prove an accepted recommendation is saved on the show. */
function e2eReply(hosts: { id: string }[]) {
  return {
    kind: "sports", kindReason: "It is about the NFL.",
    name: "Quick Start Chiefs Court", nameReason: "Names the team and the format.",
    templateId: "fan_court", formatReason: "Decisions on trial.",
    tone: "smart_funny", scriptStyle: "sports-radio", toneReason: "Friends arguing.",
    cadence: "one_time", scheduleDays: [], cadenceReason: "One episode to start.",
    verticals: ["NFL"], verticalsReason: "NFL only.",
    segmentCount: 2, segmentReason: "A short show.",
    hostIds: hosts.slice(0, 2).map((h) => h.id), hostReason: "Your first two hosts.",
    soundStyle: "clean", soundReason: "Voices only, so the argument carries it.",
    teams: ["Kansas City Chiefs"], teamsReason: "The show is about the Chiefs.",
    premise: "Two friends put every Chiefs coaching decision on trial.",
    audiencePromise: "A ruling on the week's worst decision, every time.",
    pointOfView: "The fan pays for every call.", hostChemistry: "Old friends who never concede.",
    openingRitual: "", closingRitual: "One-line verdicts.",
    recurringSegments: [{ name: "The Charge", purpose: "Name the decision on trial.", frequency: "every_episode" }],
    businessName: "", industry: "", targetAudiences: [], primaryGoal: "Thought leadership", businessReason: "",
  };
}
