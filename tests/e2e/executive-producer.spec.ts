// AI Executive Producer panel (Studio → Create → AI Producer), in the browser.
//
// No live model is called: the E2E dev server pins every model role to the stub
// (global-setup childEnv), so proposeExecutiveBrief takes its documented,
// labelled fallback and builds the brief deterministically from the goal and
// the seeded research. That is a real product path (it is what a deployment
// with no planning model shows), not a test double. What is proven here: the
// panel drafts, labels its source honestly, and every section can be kept,
// edited, redrafted on its own, or dropped; the brief autosaves with the draft
// and survives a reload; and it can be removed. Persisting the brief onto the
// created episode is covered in studio-acceptance.spec.ts.

import { test, expect, type Page } from "@playwright/test";
import { E2E } from "./seed";
import { e2eDb, waitForDraft, closeE2eDb } from "./db";

test.afterAll(async () => { await closeE2eDb(); });
test.beforeEach(({}, ti) => test.skip(ti.project.name !== "desktop", "desktop-only flow"));

async function openProducer(page: Page) {
  await page.goto("/studio/create");
  await page.locator('[data-testid="save-status"]').waitFor({ state: "attached", timeout: 30_000 });
  const discard = page.getByTestId("discard-draft");
  if (await discard.isVisible().catch(() => false)) {
    await discard.click();
    await page.getByTestId("discard-confirm").click();
    await page.waitForLoadState("networkidle").catch(() => {});
  }
  await page.getByTestId("step-topics").click();
  await page.getByTestId("open-producer").click();
  await expect(page.getByTestId("producer-panel")).toBeVisible();
}

const section = (page: Page, key: string) => page.getByTestId(`brief-${key}`);

test.describe("AI Executive Producer brief", () => {
  test("the brief can't be drafted without a goal", async ({ page }) => {
    await openProducer(page);
    await page.getByTestId("producer-objective").fill("");
    const empty = page.getByTestId("exec-brief-empty");
    await expect(empty).toContainText("Write what the episode should do first; the brief is built from your goal.");
    await expect(page.getByTestId("exec-brief-draft")).toHaveCount(0);
  });

  test("draft, label the source, then keep / edit / redraft one section / drop, and survive a reload", async ({ page }) => {
    await openProducer(page);
    await page.getByTestId("producer-objective").fill("Who actually got better at the deadline, and who panicked");
    await page.getByTestId("producer-prepare").click();
    await expect(page.getByTestId("producer-proposal")).toBeVisible();

    await page.getByTestId("exec-brief-draft").click();
    const brief = page.getByTestId("exec-brief");
    await expect(brief).toBeVisible();
    // Honest about where it came from: no model is configured in the harness.
    await expect(brief.getByText("Built from research on file, no AI model")).toBeVisible();
    await expect(brief.getByRole("note")).toContainText("No AI model is set up for planning on this deployment");
    // Every section the writers receive is on screen.
    for (const key of ["title", "thesis", "hook", "segments", "hostAssignments", "evidence", "conclusion"]) {
      await expect(section(page, key)).toBeVisible();
    }
    // Evidence names real seeded stories, never an invented source.
    await expect(section(page, "evidence")).not.toContainText("A story no longer on file");

    // Edit the title in place.
    await section(page, "title").getByRole("button", { name: "Edit" }).click();
    await section(page, "title").getByLabel("Edit Title").fill("Deadline winners and panic buyers");
    await section(page, "title").getByRole("button", { name: "Save" }).click();
    await expect(section(page, "title")).toContainText("Deadline winners and panic buyers");
    await expect(section(page, "title")).toContainText("Why: Edited by you.");

    // Drop the hook: shown as dropped, and restorable.
    await section(page, "hook").getByRole("button", { name: "Drop" }).click();
    await expect(section(page, "hook")).toContainText("dropped, not used");
    await expect(section(page, "hook").getByRole("button", { name: "Use it" })).toBeVisible();

    // A new take on one section leaves the others exactly as they were.
    await section(page, "thesis").getByRole("button", { name: /New take on/ }).click();
    await expect(section(page, "thesis").getByRole("button", { name: /New take on/ })).toHaveText("New take");
    await expect(section(page, "title")).toContainText("Deadline winners and panic buyers");
    await expect(section(page, "hook")).toContainText("dropped, not used");

    // What is on screen is what is saved with the draft.
    const saved = await waitForDraft(E2E.userA.id, (s) =>
      s?.brief?.title?.value === "Deadline winners and panic buyers" && Array.isArray(s?.brief?.rejected) && s.brief.rejected.includes("hook"));
    expect(saved.brief.source).toBe("deterministic");
    expect(saved.brief.title.rationale).toBe("Edited by you.");

    // A reload restores the brief, edits and drops included.
    await page.reload();
    await page.locator('[data-testid="save-status"]').waitFor({ state: "attached", timeout: 30_000 });
    if (!(await page.getByTestId("exec-brief").isVisible().catch(() => false))) {
      await page.getByTestId("step-topics").click();
      await page.getByTestId("open-producer").click();
    }
    await expect(section(page, "title")).toContainText("Deadline winners and panic buyers");
    await expect(section(page, "hook")).toContainText("dropped, not used");

    // Removing the brief clears it from the draft too.
    await page.getByTestId("exec-brief").getByRole("button", { name: "Remove the brief" }).click();
    await expect(page.getByTestId("exec-brief-empty")).toBeVisible();
    await waitForDraft(E2E.userA.id, (s) => !s?.brief);
  });

  test("editing who argues what keeps the same hosts in the same order", async ({ page }) => {
    await openProducer(page);
    await page.getByTestId("producer-objective").fill("A sharp argument about the best defence in the league");
    await page.getByTestId("producer-prepare").click();
    await page.getByTestId("exec-brief-draft").click();
    const hosts = section(page, "hostAssignments");
    await expect(hosts).toBeVisible();
    const before = (await waitForDraft(E2E.userA.id, (s) => Array.isArray(s?.brief?.hostAssignments) && s.brief.hostAssignments.length > 0))
      .brief.hostAssignments.map((h: { hostId: string }) => h.hostId);

    await hosts.getByRole("button", { name: "Edit" }).click();
    const box = hosts.getByLabel("Edit Host assignments");
    const lines = (await box.inputValue()).split("\n");
    await box.fill(lines.map((l, i) => `${l.split("::")[0].trim()} :: Perspective ${i + 1} from the producer`).join("\n"));
    await hosts.getByRole("button", { name: "Save" }).click();
    await expect(hosts).toContainText("Perspective 1 from the producer");

    const after = await waitForDraft(E2E.userA.id, (s) => s?.brief?.hostAssignments?.[0]?.perspective === "Perspective 1 from the producer");
    expect(after.brief.hostAssignments.map((h: { hostId: string }) => h.hostId)).toEqual(before);
    // The ids written are hosts that exist for this user.
    const rows = await e2eDb().aiHost.findMany({ where: { id: { in: before } }, select: { id: true } });
    expect(rows.length).toBe(before.length);
  });
});
