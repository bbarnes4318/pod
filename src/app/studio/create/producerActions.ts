"use server";

// AI Executive Producer: drafts (or redrafts one section of) a production brief
// for an episode. It saves nothing; the creator approves the brief in the
// Studio and it travels with episode creation (Episode.editorialBrief).
//
// One model call through the role-based router (script_outline: the planning
// role, never the dialogue writer), JSON-schema structured output with the
// provider's own single repair attempt, then normalisation that drops anything
// the model cited but was not given. If no model is configured, or the call
// fails, the creator gets the deterministic brief built from stored research,
// labelled as such, plus the reason the model was not used.

import { lockRefusal, withInFlightLock } from "@/lib/rateLimit";
import { currentUser } from "@/lib/currentUser";
import { draftExecutiveBriefFor, type ProposeBriefInput, type ProposeBriefResult } from "@/lib/studio/executiveProducer";

// No type re-exports here: Next compiles every export of a "use server" module
// as a server reference, so `export type { ProposeBriefInput }` became a runtime
// reference to a value that does not exist ("ProposeBriefInput is not defined")
// and every brief draft failed. Import the types from executiveProducer.

/** Auth, then one draft per user at a time (a double click or second tab can't
 *  buy a second model call), then the hourly per-user ceiling on model calls. */
export async function proposeExecutiveBrief(input: ProposeBriefInput): Promise<ProposeBriefResult> {
  const user = await currentUser();
  if (!user) return { success: false, error: "Please sign in." };
  const run = await withInFlightLock(`brief:${user.id}`, 90_000, () => draftExecutiveBriefFor(user, input));
  return run.ok ? run.value : { success: false, error: lockRefusal(run.reason, "A brief is already being drafted. Wait for it to finish.") };
}
