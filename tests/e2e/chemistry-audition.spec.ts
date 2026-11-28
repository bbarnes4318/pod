/* eslint-disable @typescript-eslint/no-explicit-any -- e2e fixtures write rows directly */
// Chemistry Audition (Studio → Hosts → Chemistry audition), end to end in the
// browser.
//
// No live provider is called. With E2E_TEST_MODE=1 the audition's writer and
// voices are deterministic stand-ins (lib/e2eSeam shouldStubAudition): the
// writer returns a fixed 12-line scene and the voices return short generated
// WAVs. Everything else is real: auth and host ownership, the scene shape check
// and normalisation, the premium-voice plan rule, the paid-call meter and the
// in-flight lock (in-process store in E2E mode), the scene-vs-line-by-line
// choice, partial-failure recovery and casting onto a show (a real DB write).

import { test, expect, type Page } from "@playwright/test";
import { E2E } from "./seed";
import { e2eDb, closeE2eDb } from "./db";

const H = {
  fishA: "e2e-chem-fish-a",
  fishB: "e2e-chem-fish-b",
  openai: "e2e-chem-openai",
};
const SHOW = { id: "e2e-chem-show", name: "AAA Chemistry Cast Show" };
const FISH_VOICE = (c: string) => c.repeat(32);

test.beforeEach(({}, ti) => test.skip(ti.project.name !== "desktop", "desktop-only flow"));

test.beforeAll(async () => {
  const db = e2eDb();
  await cleanup();
  const mk = (id: string, name: string, ttsProvider: string, ttsVoiceId: string) => ({
    id, name, slug: id, role: "Analyst", worldview: `${name} believes the numbers settle it.`, speakingStyle: "Direct.",
    catchphrases: [], argumentPatterns: [], likes: [], dislikes: [], bannedPhrases: [],
    ttsProvider, ttsVoiceId, intensityLevel: 5, isActive: true, ownerId: E2E.userA.id,
  });
  await db.aiHost.create({ data: mk(H.fishA, "Chem Fish A", "fish", FISH_VOICE("a")) as any });
  await db.aiHost.create({ data: mk(H.fishB, "Chem Fish B", "fish", FISH_VOICE("b")) as any });
  await db.aiHost.create({ data: mk(H.openai, "Chem OpenAI", "openai", "alloy") as any });
  await db.podcast.create({ data: { id: SHOW.id, name: SHOW.name, cadence: "one_time", ownerId: E2E.userA.id, verticals: [], teams: [], segmentCount: 2, hostIds: [E2E.hostAce] } as any });
});

async function cleanup() {
  const db = e2eDb();
  await db.podcast.deleteMany({ where: { id: SHOW.id } });
  await db.aiHost.deleteMany({ where: { id: { in: Object.values(H) } } });
}

test.afterAll(async () => { await cleanup(); await closeE2eDb(); });

async function openAudition(page: Page) {
  await page.goto("/studio/hosts");
  await page.getByTestId("open-chemistry").click();
  const panel = page.getByTestId("chemistry-audition");
  await expect(panel).toBeVisible();
  return panel;
}

const pick = (page: Page, name: string) =>
  page.getByTestId("chemistry-audition").getByRole("button", { name: new RegExp(`^${name}`) }).click();

test.describe("Chemistry audition", () => {
  test("write a scene, read it, voice it as one performed scene, keep two takes to compare", async ({ page }) => {
    const panel = await openAudition(page);
    await expect(panel.getByTestId("chem-write")).toBeDisabled(); // nobody picked yet
    await pick(page, "Chem Fish A");
    await expect(panel.getByTestId("chem-write")).toBeDisabled(); // one host is not an audition
    await pick(page, "Chem Fish B");
    await panel.getByTestId("chem-write").click();

    const take = panel.getByRole("article", { name: "Take: Chem Fish A and Chem Fish B" }).first();
    await expect(take).toBeVisible();
    // Transcript: every line, alternating seats; measurements of the text shown apart from the writer's opinion.
    await expect(take.locator(".chemTranscript li")).toHaveCount(12);
    await expect(take.getByLabel("Measured from the script")).toContainText("12 lines");
    await expect(take.getByLabel("Measured from the script")).toContainText(/Chem Fish A \d+% · Chem Fish B \d+% of the words/);
    await expect(take.getByText(/The writer's opinion \(e2e fixture writer\) — subjective, not measured/)).toBeVisible();
    // Nothing is voiced until the creator asks.
    await expect(take.locator("audio")).toHaveCount(0);

    await panel.getByTestId("chem-voice").click();
    await expect(take.getByText(/Performed as one scene \(fish e2e-fixture\)/)).toBeVisible();
    await expect(take.locator("audio")).toHaveAttribute("src", /^data:audio\/wav;base64,/);
    await expect(panel.getByTestId("chem-voice")).toHaveCount(0);
    await expect(panel.getByTestId("chem-retry-missing")).toHaveCount(0);

    await take.getByRole("button", { name: "Keep for comparison" }).click();
    const kept = panel.getByRole("region", { name: "Kept takes" });
    await expect(kept.getByRole("article")).toHaveCount(1);

    // A second take is written fresh and can sit beside the first.
    await expect(panel.getByTestId("chem-write")).toHaveText("Write a new take");
    await panel.getByTestId("chem-write").click();
    await expect(panel.getByTestId("chem-voice")).toBeVisible(); // the new take starts unvoiced
    await panel.locator(".chemTake").first().getByRole("button", { name: "Keep for comparison" }).click();
    await expect(kept.getByRole("article")).toHaveCount(2);
  });

  test("line-by-line voicing with failed lines: only the missing lines are re-voiced, and playback covers them all", async ({ page, request }) => {
    const panel = await openAudition(page);
    await pick(page, "Chem Fish A");
    await pick(page, "Chem OpenAI"); // two engines → line by line
    await panel.getByTestId("chem-write").click();
    await expect(panel.getByTestId("chem-voice")).toBeVisible();

    // The next voicing fails lines 2 and 5 (indexes 1 and 4), as a provider error would.
    const armed = await request.post("/api/e2e/audition-voice-failures", { data: { lines: [1, 4] } });
    expect(armed.ok()).toBe(true);
    await panel.getByTestId("chem-voice").click();

    const take = panel.locator(".chemTake").first();
    await expect(take.getByText(/Voiced line by line \(fish \+ openai\)/)).toBeVisible();
    await expect(take.getByText(/Line 1 of 10\./)).toBeVisible();
    await expect(take.getByText(/2 line\(s\) could not be voiced and are skipped in playback \(lines 2, 5\)/)).toBeVisible();
    const retry = panel.getByTestId("chem-retry-missing");
    await expect(retry).toHaveText("Voice the 2 missing lines");

    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(take.getByText(/Line 1 of 12\./)).toBeVisible();
    await expect(take.getByText(/could not be voiced/)).toHaveCount(0);
  });

  test("a host with no real voice is named and nothing is voiced", async ({ page }) => {
    const panel = await openAudition(page);
    // Seeded "Ace" is on the stub engine: listed, but flagged.
    await expect(panel.getByRole("button", { name: /^Ace/ })).toContainText("no voice yet");
    await pick(page, "Ace");
    await pick(page, "Chem Fish A");
    await panel.getByTestId("chem-write").click();
    await panel.getByTestId("chem-voice").click();
    await expect(panel.getByRole("alert")).toContainText("Ace has no real voice yet. Create or attach one in their profile first.");
    await expect(panel.locator(".chemTake audio")).toHaveCount(0);
    // The scene is kept so it can be voiced once the voice exists.
    await expect(panel.locator(".chemTake .chemTranscript li")).toHaveCount(12);
  });

  test("three hosts can be compared but not cast; a pair is cast onto a show in the database", async ({ page }) => {
    let panel = await openAudition(page);
    await pick(page, "Chem Fish A");
    await pick(page, "Chem Fish B");
    await pick(page, "Chem OpenAI");
    // A fourth can't be added.
    await expect(panel.getByRole("button", { name: /^Ace/ })).toBeDisabled();
    await panel.getByTestId("chem-write").click();
    await expect(panel.locator(".chemTake .chemTranscript li")).toHaveCount(12);
    await expect(panel.getByText("Shows run with one or two hosts today, so a three-host take can be compared but not applied.")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Cast them on a show…" })).toHaveCount(0);

    panel = await openAudition(page);
    await pick(page, "Chem Fish A");
    await pick(page, "Chem Fish B");
    await panel.getByTestId("chem-write").click();
    await panel.getByRole("button", { name: "Cast them on a show…" }).click();
    await panel.getByLabel("Show to cast these hosts on").selectOption(SHOW.id);
    await panel.getByRole("button", { name: "Cast on this show" }).click();
    await expect(panel.getByText("Cast. New episodes of that show use these hosts.")).toBeVisible();
    const row = await e2eDb().podcast.findUnique({ where: { id: SHOW.id }, select: { hostIds: true } });
    expect(row?.hostIds).toEqual([H.fishA, H.fishB]);
  });
});
