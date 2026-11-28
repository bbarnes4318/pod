/* eslint-disable @typescript-eslint/no-explicit-any -- e2e fixtures write rows directly */
// Scene-aware Audio Workspace (episode → "Audio and mix"), the flows the Part 5
// acceptance spec (studio-acceptance.spec.ts) does not already cover:
//   - a line-voiced episode with a line edited after it was recorded: the stale
//     warning, the per-line "edited" mark, per-line re-voice controls;
//   - a scene-voiced episode: re-voicing one line re-records its WHOLE scene and
//     says which lines (the request reaches the server and is metered);
//   - a partly voiced episode: re-voice is refused until every line is voiced.
//
// Deterministic fixtures only: rows are seeded directly, audio URLs are served
// by page.route with a tiny generated WAV, and the re-voice request is queued
// (Redis) but no worker runs, so no TTS provider is ever called.

import { test, expect, type Page } from "@playwright/test";
import { E2E } from "./seed";
import { e2eDb, closeE2eDb } from "./db";

test.afterAll(async () => { await closeE2eDb(); });
test.beforeEach(({}, ti) => test.skip(ti.project.name !== "desktop", "desktop-only flow"));

const BASE = "https://example.invalid/aw";

function tinyWav(): Buffer {
  const rate = 8000, n = rate / 4, data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 330 * i) / rate) * 9000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

async function serveAudio(page: Page) {
  const wav = tinyWav();
  await page.route(`${BASE}/**`, (route) => route.fulfill({ status: 200, body: wav, headers: { "content-type": "audio/wav", "access-control-allow-origin": "*" } }));
}

const L = (lineIndex: number, text: string, extra: Record<string, unknown> = {}) => ({
  lineIndex, speakerHostId: lineIndex % 2 === 0 ? E2E.hostAce : E2E.hostBlaze, speakerName: lineIndex % 2 === 0 ? "Ace" : "Blaze",
  text, tone: "neutral", isFactualClaim: false, needsHumanReview: false, evidenceRefs: [], ...extra,
});

/** An episode with one approved script of 4 lines in 2 segments. */
async function seedEpisode(id: string, opts: { status: string; dirtyLine?: number; renderMode?: "scene" | "line" }) {
  const db = e2eDb();
  await db.episode.deleteMany({ where: { id } });
  await db.episode.create({
    data: {
      id, title: `Audio workspace: ${id}`, slug: id, status: opts.status, ownerId: E2E.userA.id, podcastId: E2E.podcastId,
      hostIds: [E2E.hostAce, E2E.hostBlaze], durationSeconds: 30, audioUrl: `${BASE}/${id}/final.wav`, ttsRenderMode: opts.renderMode ?? "line",
    } as any,
  });
  const dirty = (i: number) => (opts.dirtyLine === i ? { dirty: true } : {});
  const content = { segments: [
    { type: "cold_open", title: "Open", lines: [L(0, "Welcome back to the show.", dirty(0)), L(1, "Big week for the defence.", dirty(1))] },
    { type: "debate", title: "Close", lines: [L(2, "That schedule was soft.", dirty(2)), L(3, "See you Sunday.", dirty(3))] },
  ] };
  const script = await db.script.create({ data: { episodeId: id, version: 1, status: "approved", content: content as any } });
  return script.id;
}

async function voiceLines(id: string, scriptId: string, lines: number[]) {
  for (const lineIndex of lines) {
    await e2eDb().audioSegment.create({
      data: {
        episodeId: id, scriptId, lineIndex, hostId: lineIndex % 2 === 0 ? E2E.hostAce : E2E.hostBlaze,
        text: "fixture", status: "ready", audioUrl: `${BASE}/${id}/line-${lineIndex}.wav`, durationMs: 2000,
      } as any,
    });
  }
}

async function voiceScenes(id: string, scriptId: string) {
  for (const [sceneIndex, lineIndexes] of [[0, [0, 1]], [1, [2, 3]]] as [number, number[]][]) {
    await e2eDb().dialogueSceneAudio.create({
      data: {
        episodeId: id, scriptId, sceneIndex, sceneType: "conversation", firstLineIndex: lineIndexes[0], lastLineIndex: lineIndexes[1], lineIndexes,
        provider: "stub", model: "fixture", renderUnit: "multi_speaker_scene", voiceMap: {}, requestFingerprint: `${id}-${sceneIndex}`,
        status: "ready", selected: true, audioUrl: `${BASE}/${id}/scene-${sceneIndex}.wav`, durationMs: 4000,
      },
    });
  }
}

async function openMix(page: Page, id: string) {
  await page.goto(`/studio/episodes/${id}`);
  await page.getByRole("tab", { name: /Audio and mix/ }).click();
  await expect(page.getByTestId("mix-voicing")).toBeVisible();
}

test.describe("Audio workspace", () => {
  test("a line edited after it was recorded is flagged as stale, on the line and above the timeline", async ({ page }) => {
    const id = "aw-ep-stale";
    const scriptId = await seedEpisode(id, { status: "audio_ready", dirtyLine: 2 });
    await voiceLines(id, scriptId, [0, 1, 2, 3]);
    await serveAudio(page);
    await openMix(page, id);
    await expect(page.getByTestId("mix-voicing")).not.toContainText("performed scenes");
    await expect(page.getByTestId("mix-stale")).toContainText("1 line was edited after being voiced");
    await expect(page.getByTestId("mix-stale")).toContainText("re-voice it before publishing");

    const list = page.locator(".mixLineList");
    await expect(list).toContainText("Lines — re-voice individually");
    const rows = list.locator(".mixLineRow");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(2).getByText("edited", { exact: true })).toBeVisible();
    await expect(list.getByText("edited", { exact: true })).toHaveCount(1);
    // Every line has its own clip and its own re-voice; none is a scene.
    await expect(list.getByRole("button", { name: /^Play line \d$/ })).toHaveCount(4);
    await expect(list.getByRole("button", { name: "↻ Re-voice", exact: true })).toHaveCount(4);
    await expect(list.getByRole("button", { name: "↻ Re-voice scene" })).toHaveCount(0);
  });

  test("re-voicing a line of a scene-voiced episode re-records that scene and names its lines", async ({ page }) => {
    const id = "aw-ep-scene";
    const scriptId = await seedEpisode(id, { status: "audio_ready", renderMode: "scene" });
    await voiceScenes(id, scriptId);
    await serveAudio(page);
    await openMix(page, id);
    const rows = page.locator(".mixLineList .mixLineRow");
    const target = rows.nth(3).getByRole("button", { name: "↻ Re-voice scene" });
    await expect(target).toHaveAttribute("title", "Re-records scene 2 (lines 3–4) and re-mixes");
    await target.click();
    await expect(page.locator(".mixView > [role=status]").first()).toContainText(
      "Re-recording scene 2 (lines 3–4) and re-mixing. The other scenes are reused as they are."
    );
  });

  test("a partly voiced episode can't be re-voiced until every line is voiced", async ({ page }) => {
    const id = "aw-ep-partial";
    const scriptId = await seedEpisode(id, { status: "audio_ready" });
    await voiceLines(id, scriptId, [0, 1]);
    await serveAudio(page);
    await openMix(page, id);
    const list = page.locator(".mixLineList");
    await expect(list).toContainText("Re-voicing re-splices the finished mix, so it needs every line voiced first.");
    await expect(list.getByText("unvoiced", { exact: true })).toHaveCount(2);
    for (const b of await list.getByRole("button", { name: "↻ Re-voice", exact: true }).all()) await expect(b).toBeDisabled();
    await expect(page.getByTestId("mix-stale")).toHaveCount(0);
  });
});
