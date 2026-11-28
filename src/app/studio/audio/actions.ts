"use server";

// Owner audio-library server actions (Prompt 6). Thin wrappers: every rule
// lives in the canonical services. The session decides the actor — never a
// client-supplied owner id. DTOs are safe: no storage keys, no raw URLs.

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { currentUser } from "@/lib/currentUser";
import {
  visibleAssetWhere,
  toSafeAudioAssetDto,
  archiveAudioAsset,
  restoreAudioAsset,
  updateAudioAssetMetadata,
  type AudioAssetActor,
  type SafeAudioAssetDto,
} from "@/lib/services/audioAssetAccess";
import { uploadAudioAsset as uploadService } from "@/lib/services/audioAssetUpload";
import { queryAudioLibrary, type AudioLibraryPage } from "@/lib/services/audioLibraryQuery";
import { parseLibraryParams } from "@/lib/audio/libraryParams";

async function actor(): Promise<AudioAssetActor | null> {
  const user = await currentUser();
  return user ? { kind: "user", userId: user.id } : null;
}

/** Creative metadata for one asset, exactly as stored. Nothing here is derived
 *  or guessed: a field the asset does not carry is null, and the library shows
 *  it as "not set". `state` is AudioAsset.metadataState: only "verified" values
 *  were confirmed by a person; "suggested" ones are proposals. */
export interface AssetMetaDto {
  source: string;
  state: string; // "unclassified" | "suggested" | "verified"
  genre: string | null;
  energy: string | null;
  bpm: number | null;
  moods: string[];
}

export interface MyAudioLibrary {
  success: boolean;
  error?: string;
  /** ONE page of assets, already filtered + sorted on the server. */
  assets?: SafeAudioAssetDto[];
  /** Podcasts this user owns (for scope selection + the show filter). */
  podcasts?: Array<{ id: string; name: string }>;
  usage?: Record<string, number>; // assetId -> this owner's usage count (page rows)
  /** assetId -> stored creative metadata, for the same rows as `assets`. */
  meta?: Record<string, AssetMetaDto>;
  /** Totals, per-type counts, filter options and the clamped page. */
  paging?: Omit<AudioLibraryPage, "items">;
}

/** `searchParams` are view params only (filters, sort, page). The owner is
 *  always the session user — an ownerId in the params is ignored. */
export async function fetchMyAudioLibrary(searchParams: Record<string, string | string[] | undefined> = {}): Promise<MyAudioLibrary> {
  const a = await actor();
  if (!a || a.kind !== "user") return { success: false, error: "Sign in to manage your audio library." };
  try {
    const [result, podcasts] = await Promise.all([
      queryAudioLibrary(db, a.userId, parseLibraryParams(searchParams)),
      db.podcast.findMany({ where: { ownerId: a.userId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    const { items, ...paging } = result;
    // Load the page rows through the canonical visibility rule as well, and
    // keep the server's order.
    const found = items.length
      ? await db.audioAsset.findMany({ where: { AND: [{ id: { in: items.map((i) => i.id) } }, visibleAssetWhere(a)] } })
      : [];
    const byId = new Map(found.map((row) => [row.id, row]));
    const assets = items.flatMap((i) => byId.get(i.id) ?? []);
    return {
      success: true,
      assets: assets.map(toSafeAudioAssetDto),
      podcasts,
      usage: Object.fromEntries(items.map((i) => [i.id, i.used])),
      paging,
      // Same rows the access service already returned for this actor, so this
      // exposes no asset the DTO list does not. Storage keys and URLs stay out.
      meta: Object.fromEntries(assets.map((row) => {
        const cue = (row.cueMetadata && typeof row.cueMetadata === "object" ? row.cueMetadata : {}) as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
        return [row.id, {
          source: row.source,
          state: row.metadataState,
          genre: str(cue.genre),
          energy: str(cue.energy),
          bpm: typeof cue.bpm === "number" && Number.isFinite(cue.bpm) ? cue.bpm : null,
          moods: Array.isArray(cue.moods) ? cue.moods.filter((m): m is string => typeof m === "string") : [],
        } satisfies AssetMetaDto];
      })),
    };
  } catch (err) {
    return { success: false, error: (err as Error).message || "Could not load the library." };
  }
}

const UPLOAD_ERROR_COPY: Record<string, string> = {
  invalid_name: "Give the asset a name (200 characters max).",
  invalid_kind: "Pick a valid asset kind.",
  empty_file: "The file is empty.",
  file_too_large: "The file is too large.",
  unsupported_format: "Only MP3, WAV, FLAC, or M4A audio is accepted (the actual content is checked, not the filename).",
  not_decodable: "That file is not decodable audio.",
  duration_too_long: "The audio is too long for this asset kind.",
  duplicate_asset: "You already have an identical file in your library.",
  rights_document_invalid: "Rights documents must be PDF, PNG, or JPEG.",
  rights_document_too_large: "The rights document is too large.",
  storage_failed: "Storage is unavailable right now — try again.",
  podcast_not_owned: "That show belongs to another account.",
  podcast_not_found: "That show no longer exists.",
  scope_requires_admin: "Only the shared system library can hold that scope.",
};

export async function uploadMyAudioAsset(formData: FormData) {
  const a = await actor();
  if (!a) return { success: false, error: "Sign in to upload audio." };
  try {
    const file = formData.get("file");
    if (!(file instanceof File)) return { success: false, error: "An audio file is required." };
    const rightsDoc = formData.get("rightsDocument");
    const scope = String(formData.get("scope") || "owner_private") === "podcast_private" ? "podcast_private" : "owner_private";
    const res = await uploadService(db, a, {
      name: String(formData.get("name") || ""),
      kind: String(formData.get("kind") || ""),
      category: String(formData.get("category") || "").trim() || null,
      tags: String(formData.get("tags") || "").split(",").map((t) => t.trim()).filter(Boolean),
      scope,
      podcastId: scope === "podcast_private" ? String(formData.get("podcastId") || "") : null,
      bytes: Buffer.from(await file.arrayBuffer()),
      originalFilename: file.name,
      licenseStatus: String(formData.get("licenseStatus") || "original"),
      licenseName: String(formData.get("licenseName") || "").trim() || null,
      rightsStatus: formData.get("rightsConfirmed") === "true" ? "confirmed" : "not_required",
      rightsNotes: String(formData.get("rightsNotes") || "").trim() || null,
      rightsDocument: rightsDoc instanceof File && rightsDoc.size > 0 ? Buffer.from(await rightsDoc.arrayBuffer()) : null,
    });
    if (!res.ok) return { success: false, error: UPLOAD_ERROR_COPY[res.error.code] ?? `Upload failed (${res.error.code}).` };
    revalidatePath("/studio/audio");
    return { success: true, assetId: res.assetId };
  } catch (err) {
    return { success: false, error: (err as Error).message || "Upload failed." };
  }
}

export async function archiveMyAudioAsset(assetId: string) {
  const a = await actor();
  if (!a) return { success: false, error: "Sign in first." };
  const res = await archiveAudioAsset(db, a, assetId, "Archived by owner.");
  if (!res.ok) return { success: false, error: "That asset could not be archived." };
  revalidatePath("/studio/audio");
  return { success: true };
}

export async function restoreMyAudioAsset(assetId: string) {
  const a = await actor();
  if (!a) return { success: false, error: "Sign in first." };
  const res = await restoreAudioAsset(db, a, assetId);
  if (!res.ok) return { success: false, error: "That asset could not be restored." };
  revalidatePath("/studio/audio");
  return { success: true };
}

export async function renameMyAudioAsset(assetId: string, name: string) {
  const a = await actor();
  if (!a) return { success: false, error: "Sign in first." };
  const trimmed = name.trim().slice(0, 200);
  if (!trimmed) return { success: false, error: "A name is required." };
  const res = await updateAudioAssetMetadata(db, a, assetId, { name: trimmed });
  if (!res.ok) return { success: false, error: "That asset could not be renamed." };
  revalidatePath("/studio/audio");
  return { success: true };
}
