// Studio closeout, in the browser: Quick Start recommendations reach the saved
// show, the approved production brief appears on the rundown it describes, and
// switching how an episode is built (AI Producer / Guided / Manual) plus a
// reload keeps the draft.
//
// No live model is called. Quick Start's model reply is the E2E seam's fixed
// reply (shouldStubQuickStart); auth, the plan gate, team and sound-library
// lookups, metering and normalisation all run for real, and the show is created
// by the real createPodcast action into the real E2E Postgres. The brief is the
// documented no-model fallback the harness always takes (see
// executive-producer.spec.ts).

import { test, expect, type Page } from "@playwright/test";
import { E2E } from "./seed";
import { e2eDb, waitForDraft, closeE2eDb } from "./db";

test.afterAll(async () => { await closeE2eDb(); });
test.beforeEach(({}, ti) => test.skip(ti.project.name !== "desktop", "desktop-only flow"));

async function freshCreate(page: Page) {
  await page.goto("/studio/create");
  await page.locator('[data-testid="save-status"]').waitFor({ state: "attached", timeout: 30_000 });
  const discard = page.getByTestId("discard-draft");
  if (await discard.isVisible().catch(() => false)) {
    await discard.click();
    await page.getByTestId("discard-confirm").click();
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.locator('[data-testid="save-status"]').waitFor({ state: "attached", timeout: 30_000 });
  }
}

test.describe("Studio closeout", () => {
  test("an accepted Quick Start recommendation (team + sound) is saved on the show and shown there", async ({ page }) => {
    const db = e2eDb();
    // Quick Start offers only the migration-seeded league teams (ids "seed:…",
    // quickStartActions.ts), which production has. The harness builds its schema
    // with `prisma db push`, which runs no migration data, so this test adds
    // exactly the migration's row (20260706150000_add_podcast_and_seed_teams)
    // for its own run and removes it after. It used to skip here, every time.
    const addedLeague = !(await db.league.findUnique({ where: { id: "NFL" } }));
    if (addedLeague) await db.league.create({ data: { id: "NFL", name: "National Football League", sport: "Football", slug: "nfl" } });
    const addedTeam = !(await db.team.findUnique({ where: { id: "seed:nfl:kc" } }));
    if (addedTeam) await db.team.create({ data: { id: "seed:nfl:kc", leagueId: "NFL", name: "Kansas City Chiefs", city: "Kansas City", abbreviation: "KC", slug: "nfl-kansas-city-chiefs-seed" } as any });
    test.info().annotations.push({ type: "fixture", description: `seed team added: ${addedTeam}, league added: ${addedLeague}` });
    const chiefs = (await db.team.findUniqueOrThrow({ where: { id: "seed:nfl:kc" }, select: { id: true, name: true } }));
    try {
      await page.goto("/studio/shows/new");
      await page.getByTestId("quick-start").getByRole("textbox").fill("A weekly NFL show where two friends put every Kansas City Chiefs coaching decision on trial.");
      await page.getByRole("button", { name: "Recommend a setup" }).click();
      const proposal = page.getByTestId("quick-start-proposal");
      await expect(proposal).toBeVisible({ timeout: 30_000 });

      // The recommended team is offered (it exists in the league data) and selected.
      const teams = page.getByTestId("quick-start-teams");
      await expect(teams).toBeVisible();
      await expect(teams.getByRole("button", { name: chiefs.name })).toHaveAttribute("aria-pressed", "true");
      // A sound-style picker is offered only when the library can voice more than clean.
      const sound = page.getByTestId("quick-start-sound");
      if (await sound.isVisible().catch(() => false)) await expect(sound).toHaveValue("clean");

      await proposal.getByRole("button", { name: "Create this show" }).click();
      await page.waitForURL(/\/studio\/shows\/(?!new)[^/?#]+$/, { timeout: 30_000 });
      const podcastId = new URL(page.url()).pathname.split("/").pop()!;

      try {
        // Visible on the show…
        await expect(page.getByTestId("show-sound-style")).toHaveText("Clean");
        await expect(page.getByTestId("show-teams")).toContainText(chiefs.name);
        // …and really saved where production reads it.
        const row = await db.podcast.findUnique({
          where: { id: podcastId },
          select: { teams: true, editorialConfig: { select: { teams: true } }, productionConfig: { select: { productionStyle: true } } },
        });
        expect(row?.teams).toEqual([chiefs.id]);
        expect(row?.editorialConfig?.teams).toEqual([chiefs.id]);
        expect(row?.productionConfig?.productionStyle).toBe("clean");
      } finally {
        await db.podcast.delete({ where: { id: podcastId } }).catch(() => {});
      }
    } finally {
      if (addedTeam) await db.team.delete({ where: { id: "seed:nfl:kc" } }).catch(() => {});
      if (addedLeague) await db.league.delete({ where: { id: "NFL" } }).catch(() => {});
    }
  });

  test("the approved brief's goal and segment objectives appear on the rundown", async ({ page }) => {
    await freshCreate(page);
    await page.getByTestId("step-topics").click();
    await page.getByTestId("open-producer").click();
    await expect(page.getByTestId("producer-panel")).toBeVisible();
    const goal = "Which contender is actually built for January";
    await page.getByTestId("producer-objective").fill(goal);
    await page.getByTestId("producer-prepare").click();
    await expect(page.getByTestId("producer-proposal")).toBeVisible();
    await page.getByTestId("exec-brief-draft").click();
    await expect(page.getByTestId("exec-brief")).toBeVisible();
    const saved = await waitForDraft(E2E.userA.id, (s) => !!s?.brief && Array.isArray(s?.selectedTopicIds) && s.selectedTopicIds.length > 0);

    // Into the Manual rundown: the goal is on top, objectives on the rows.
    await page.getByTestId("step-topics").click();
    await expect(page.getByTestId("rundown-brief-objective")).toContainText(goal);
    const segmentFor = new Set<string>(saved.brief.segments.flatMap((s: { sourceIds: string[] }) => s.sourceIds));
    const placedId = (saved.selectedTopicIds as string[]).find((id) => segmentFor.has(id));
    expect(placedId, "the brief plans a segment on a story in the rundown").toBeTruthy();
    const note = page.getByTestId(`tray-brief-${placedId}`);
    await expect(note).toBeVisible();
    await expect(note).toContainText(/Part \d+ of \d+/);
    // Host positions sit with the rundown, once.
    await expect(page.getByTestId("tray-brief-hosts")).toHaveCount(1);
  });

  test("switching approach and reloading keeps the draft and its settings", async ({ page }) => {
    await freshCreate(page);
    // Guided first.
    await page.getByTestId("approach-guided").click();
    await page.getByTestId("step-next").click();
    await expect(page.getByTestId("guided-panel")).toBeVisible();
    await page.getByTestId("guided-objective").fill("The quarterback question");
    const lead = page.locator('[data-testid^="guided-lead-"]').first();
    const leadId = (await lead.getAttribute("data-testid"))!.replace("guided-lead-", "");
    await lead.click();
    await waitForDraft(E2E.userA.id, (s) => s?.approach === "guided" && s?.view === "approach" && s?.selectedTopicIds?.[0] === leadId);

    // Switch to AI Producer: the same goal and rundown carry over.
    await page.getByRole("button", { name: "Change show or approach" }).click();
    await page.getByTestId("approach-producer").click();
    await page.getByTestId("step-next").click();
    await expect(page.getByTestId("producer-objective")).toHaveValue("The quarterback question");
    await waitForDraft(E2E.userA.id, (s) => s?.approach === "producer" && s?.view === "approach");

    // Reload: back in the AI Producer workspace, same goal, same rundown.
    await page.reload();
    await page.locator('[data-testid="save-status"]').waitFor({ state: "attached", timeout: 30_000 });
    await expect(page.getByTestId("producer-panel")).toBeVisible();
    await expect(page.getByTestId("producer-objective")).toHaveValue("The quarterback question");
    await expect(page.getByTestId("producer-proposal")).toBeVisible();

    // Manual: the rundown is the same one, and survives another reload.
    await page.getByTestId("step-topics").click();
    await expect(page.getByTestId(`tray-${leadId}`)).toBeVisible();
    await waitForDraft(E2E.userA.id, (s) => s?.view === "steps" && s?.activeStep === "topics");
    await page.reload();
    await page.locator('[data-testid="save-status"]').waitFor({ state: "attached", timeout: 30_000 });
    await expect(page.getByTestId(`tray-${leadId}`)).toBeVisible();
    const final = await waitForDraft(E2E.userA.id, (s) => s?.selectedTopicIds?.includes(leadId));
    expect(final.objective).toBe("The quarterback question");
  });
});
