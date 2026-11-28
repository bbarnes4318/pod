// Deterministic stand-ins for the chemistry audition's writer and voices, used
// ONLY by the Playwright harness (E2E_TEST_MODE=1). Callers check
// shouldStubAudition(); nothing here is reachable in production.
//
// The scene is RAW writer output (the shape AUDITION_JSON_SCHEMA describes), so
// the real shape check and normalisation still run on it.

import { toneWav } from "@/lib/providers/tts/e2eFishStub";
import type { AuditionStyleId } from "./chemistryAudition";

export function e2eAuditionRawScene(hosts: { id: string; name: string }[], subject: string, style: AuditionStyleId) {
  const lines = Array.from({ length: 12 }, (_, i) => {
    const h = hosts[i % hosts.length];
    return {
      speakerHostId: h.id,
      text: `${h.name}, take ${i + 1}: a point about ${subject.slice(0, 40).toLowerCase()}${i % 4 === 3 ? " and I'm not finished—" : "."}`,
      tone: i % 2 ? "wry" : "firm",
      energy: (["low", "medium", "high"] as const)[i % 3],
      isInterruption: i % 4 === 0 && i > 0,
      pauseBefore: "beat",
    };
  });
  return {
    lines,
    works: [`Fixture note: ${style} pacing holds up.`],
    risks: ["Fixture note: the second host could push back harder."],
  };
}

/** Real, playable audio: a short tone per line (or for the whole scene). */
export function e2eAuditionAudio(seed: number): Buffer {
  return toneWav(260 + 30 * (seed % 8), 0.6);
}
