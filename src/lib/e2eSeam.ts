// E2E-ONLY fault-injection seam.
//
// Completely INERT unless E2E_TEST_MODE === "1", which the Playwright harness
// sets on the dev server it spawns and which is never set in production. Every
// entry point re-checks the env, so the flag cannot be flipped (or read as true)
// by a normal deployment even if the route were somehow reached.

// Next bundles route handlers and server actions separately, so plain module
// scope is NOT shared between them. Hang the flag off globalThis (the same
// pattern this repo uses for its Prisma/Redis singletons) so the arming route
// and the action see one value within the single dev-server process.
const g = globalThis as unknown as { __podE2EForceStartDebateFailure?: boolean };

/** True only inside the Playwright harness's app process. */
export function e2eEnabled(): boolean {
  return process.env.E2E_TEST_MODE === "1";
}

/** Arm/disarm the simulated startDebate failure. No-op outside E2E mode. */
export function setForceStartDebateFailure(on: boolean): boolean {
  if (!e2eEnabled()) return false;
  g.__podE2EForceStartDebateFailure = on;
  return true;
}

/** Whether startDebate should return a structured failure right now. */
export function shouldFailStartDebate(): boolean {
  return e2eEnabled() && !!g.__podE2EForceStartDebateFailure;
}

/**
 * Stub the BullMQ/Redis enqueue in E2E only. Redis is an EXTERNAL boundary and
 * the harness runs without it; everything else in the action (auth, ownership,
 * the failure seam, revalidation) still executes for real. Inert in production.
 */
export function shouldStubQueue(): boolean {
  return e2eEnabled();
}

/**
 * Stub OUTBOUND ARTICLE FETCHES in E2E only.
 *
 * The public internet is an external boundary the harness must never cross: a
 * test that really fetched a URL would be slow, flaky, and would make live
 * requests from CI. Everything up to the network still runs for real —
 * validation, destination classification, redirect policy — so the SSRF rules
 * are exercised by the E2E surface; only the socket is replaced. The
 * exhaustive connection-level proofs (pinning, DNS rebinding, redirects,
 * limits) live in test:url-security, which drives the transport directly.
 *
 * Inert in production: every call re-checks E2E_TEST_MODE.
 */
export function shouldStubOutboundFetch(): boolean {
  return e2eEnabled();
}

/**
 * Stub the FISH AUDIO API (voice design + voice creation) in E2E only. Fish is
 * a paid external service; the harness has no key and must never call it.
 * Everything on our side of the socket still runs for real: auth, ownership,
 * request building and limits, response parsing, the database write. Inert in
 * production: every call re-checks E2E_TEST_MODE.
 */
export function shouldStubFish(): boolean {
  return e2eEnabled();
}

/**
 * Stub the CHEMISTRY AUDITION's writer and voices in E2E only. Writing is an
 * LLM call and voicing a TTS call, both paid external services the harness must
 * never reach. Everything on our side still runs for real: auth, host loading
 * and ownership, the scene shape check and normalisation, the plan rule on
 * premium voices, the paid-call meter and in-flight lock, and the choice
 * between one performed scene and line-by-line voicing. Inert in production:
 * every call re-checks E2E_TEST_MODE.
 */
export function shouldStubAudition(): boolean {
  return e2eEnabled();
}

const ga = globalThis as unknown as { __podE2EAuditionFailLines?: number[] };

/** Arm line indices that the NEXT line-by-line audition voicing will fail
 *  (consumed by that call), to exercise partial-failure recovery. */
export function setAuditionVoiceFailures(lines: number[]): boolean {
  if (!e2eEnabled()) return false;
  ga.__podE2EAuditionFailLines = lines.filter((n) => Number.isInteger(n) && n >= 0);
  return true;
}

/** Take (and clear) the armed failures. Always empty outside E2E mode. */
export function takeAuditionVoiceFailures(): Set<number> {
  if (!e2eEnabled()) return new Set();
  const s = new Set(ga.__podE2EAuditionFailLines ?? []);
  ga.__podE2EAuditionFailLines = [];
  return s;
}

/**
 * Stub the AI QUICK START model reply in E2E only. The recommendation is an
 * LLM call the harness must never make. Everything on our side still runs for
 * real: auth, the plan gate, host loading, the team and sound-library lookups,
 * the paid-call meter and lock, and normalisation of the reply. Inert in
 * production: every call re-checks E2E_TEST_MODE.
 */
export function shouldStubQuickStart(): boolean {
  return e2eEnabled();
}
