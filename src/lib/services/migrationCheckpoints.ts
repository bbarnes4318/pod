// Known migration checkpoints + the data invariants schema comparison cannot see.
//
// THE PROBLEM THIS SOLVES
// This project's production database was created with `prisma db push`, so it
// may have the right TABLES while `_prisma_migrations` is empty or partial.
// The tempting move is then to `migrate resolve --applied` everything so Prisma
// stops complaining. That is exactly the move that loses data, because SOME
// MIGRATIONS DO THINGS NO SCHEMA COMPARISON CAN SEE:
//
//   20260714120000 rewrites every TopicCandidate whose status is the legacy
//   'used', backfills EpisodeTopic.selectedAt, and backfills snapshots. A
//   database can have a perfectly matching schema and still be full of rows
//   those steps never touched. Marking that migration "applied" would freeze
//   the corruption in place and tell everyone it was fine.
//
// So: schema equality is necessary, never sufficient. Every migration that
// carries data effects declares invariants here, and adoption is only ever
// proposed when the invariants actually pass on the live rows.

/** A read-only query surface. Deliberately narrow — the auditor cannot write. */
export interface InvariantDb {
  $queryRawUnsafe: <T = unknown>(sql: string, ...values: unknown[]) => Promise<T>;
}

export interface InvariantResult {
  name: string;
  ok: boolean;
  detail: string;
  /** True when the check itself could not run (e.g. the table doesn't exist). */
  inconclusive?: boolean;
}

export interface MigrationCheckpoint {
  name: string;
  /** Does this migration change DATA, not just shape? */
  hasDataTransform: boolean;
  /** Can schema equality alone prove this migration ran? */
  schemaEqualitySufficient: boolean;
  /** What must be true of the rows if it really ran. */
  invariants: string[];
  note?: string;
}

/**
 * Every migration in order, annotated with whether schema equality proves it.
 *
 * `schemaEqualitySufficient: false` is the important column. It means: even if
 * this database's schema matches perfectly, you cannot conclude this migration
 * ran, because its real work was on rows.
 */
export const MIGRATION_CHECKPOINTS: MigrationCheckpoint[] = [
  { name: "20260704000000_baseline", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [],
    note: "Reconstructed from the pre-first-migration schema (commit cc8fd491). Creates 20 tables, no enums." },
  { name: "20260705000000_add_episode_tts_provider", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260705150000_add_episode_tts_voice_overrides", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260705200000_add_sound_design", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260706000000_add_sound_cue_usage", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260706150000_add_podcast_and_seed_teams", hasDataTransform: true, schemaEqualitySufficient: false,
    invariants: ["leagues_seeded"], note: "INSERTs seed Leagues/Teams. Rows can be absent with the schema intact." },
  { name: "20260706210000_add_episode_host_ids_and_nonsport_leagues", hasDataTransform: true, schemaEqualitySufficient: false,
    invariants: ["nonsport_leagues_seeded"], note: "INSERTs GAMBLING/FANTASY/POKER leagues." },
  { name: "20260707000000_add_user_auth", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260707120000_add_ownership", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260707130000_add_aihost_voice_provenance", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260707140000_add_aihost_isarchived", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260707150000_add_aihost_owner", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260708120000_add_social_clip", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260708130000_add_play_event", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260708140000_add_user_plan", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  {
    name: "20260714120000_topic_lifecycle_and_snapshots",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: ["no_legacy_used_status", "status_enum_values_only", "selectedAt_backfilled", "snapshots_backfilled"],
    note: "THE ONE THAT MATTERS. Converts legacy 'used' status, backfills EpisodeTopic.selectedAt and snapshots, and RAISEs on unexpected status values. A matching schema proves none of it.",
  },
  { name: "20260715120000_add_studio_draft", hasDataTransform: false, schemaEqualitySufficient: true, invariants: ["studio_draft_owner_fk"] },
  { name: "20260715140000_add_admin_draft", hasDataTransform: false, schemaEqualitySufficient: true, invariants: ["admin_draft_present"] },
  { name: "20260715160000_add_topic_source", hasDataTransform: false, schemaEqualitySufficient: true, invariants: ["topic_source_present"] },
  { name: "20260715170000_reconcile_aihost_owner", hasDataTransform: false, schemaEqualitySufficient: true, invariants: ["aihost_owner_fk"] },
  {
    name: "20260716000000_add_podcast_configuration",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "podcast_config_tables_present",
      "every_podcast_has_editorial_config",
      "every_podcast_has_production_config",
      "every_podcast_has_publishing_config",
      "every_podcast_has_unique_slug",
      "podcast_config_no_orphans",
      "episodes_have_configuration_source",
    ],
    note: "Prompt 5. BACKFILLS a slug + one editorial/production/publishing row for EVERY Podcast, mirroring the legacy verticals/teams/segmentCount/hostIds columns. A matching schema does NOT prove the backfill ran: a Podcast could exist with no config rows and a NULL slug while the tables are present.",
  },
  {
    name: "20260717000000_add_audio_asset_ownership",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "audio_asset_scopes_valid",
      "shared_system_assets_unowned",
      "owner_private_assets_owned",
      "podcast_private_assets_consistent",
      "seed_assets_shared_system",
      "seed_assets_rights_confirmed",
      "legacy_assets_flagged_for_review",
    ],
    note: "Prompt 6 PR1. BACKFILLS ownership scope onto every AudioAsset (seed -> shared_system with confirmed rights; everything else -> legacy_global with review required), adds the media-immutability trigger + scope CHECK constraints. A matching schema does NOT prove the classification ran: an asset could sit at the fail-closed default with the tables intact.",
  },
  {
    name: "20260717120000_add_podcast_sound_profiles",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "cue_usage_scoped_to_episode_owner",
      "sound_assignment_roles_valid",
      "sound_assignment_no_cross_owner",
      "one_active_singleton_assignment_per_role",
    ],
    note: "Prompt 6 PR2. Adds Podcast sound profiles + normalized assignments + render versions, and BACKFILLS SoundCueUsage.ownerId/podcastId from each row's Episode. A matching schema does NOT prove the usage backfill ran.",
  },
  {
    name: "20260718000000_add_show_format_cast",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "episodes_have_format",
      "cast_rows_mirror_pinned_hostids",
      "cast_seat_order_consistent",
    ],
    note: "Prompt 7 PR1. Adds Episode.formatId (default two_host_debate — exactly what built every existing episode) + normalized EpisodeCastMember rows BACKFILLED from pinned Episode.hostIds in seat order. A matching schema does NOT prove the cast backfill ran.",
  },
  { name: "20260718120000_add_render_diagnostics", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260719000000_add_sonic_identity_and_variant_pools", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260719120000_add_diversity_policy", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260725000000_add_dialogue_scene_audio", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260726000000_add_show_continuity", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260726140000_add_topic_frame", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  {
    name: "20260727000000_replace_dutch_continuity_with_red_eye",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: ["retired_continuity_quarantined"],
    note: "Archives retired Dutch continuity state and quarantines legacy per-episode claims before removing the old live columns.",
  },
  {
    name: "20260727010000_replace_mulkey_host_with_cal_mercer",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: ["cal_host_identity_migrated"],
    note: "Moves the existing seat-B identity to Cal while preserving every relation.",
  },
  {
    name: "20260728170000_cal_performance_v2",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: ["cal_performance_v2_applied"],
    note: "Updates the existing Cal host row to the production-v2 performance profile.",
  },
  { name: "20260801000000_editorial_story_scores", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  { name: "20260801010000_listener_learning", hasDataTransform: false, schemaEqualitySufficient: true, invariants: [] },
  {
    name: "20260801020000_repair_podcast_configuration_backfill",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "every_podcast_has_editorial_config",
      "every_podcast_has_production_config",
      "every_podcast_has_publishing_config",
      "every_podcast_has_unique_slug",
    ],
    note: "Repairs podcasts created after the original one-time configuration backfill had run.",
  },
  {
    name: "20260802000000_add_blind_voice_audition",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive only: four new tables for blind long-form voice auditions. No FK into any existing table, so it is drop-safe.",
  },
  {
    name: "20260802010000_add_listener_learning",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive only: raw listener signal events, derived aggregates, and versioned per-show production policy. No FK into any existing table.",
  },
  {
    name: "20260802020000_add_script_legacy_release",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive only: one table holding the durable, scoped editorial-gate legacy release. UNIQUE(scriptId) is what makes 'one decision per script' a database invariant rather than a claim in a comment.",
  },
  {
    name: "20260802030000_learning_event_dedupe_index",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive partial unique index making listener-event dedupe a database invariant rather than a boundary convention. Excludes production-side measurements, which carry no listenerHash by design.",
  },
  {
    name: "20260816010000_podcast_quality_tier",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive nullable Podcast.qualityTier. Deliberately unbackfilled: null means 'never chosen', which must stay distinguishable from an explicit choice matching today's default.",
  },
  {
    name: "20260816020000_episode_quality_tier",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive nullable Episode.qualityTier, same null semantics as the podcast-level column. A standalone episode has no podcast to inherit a tier from.",
  },
  {
    name: "20260824000000_joblog_queue_job_key",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: [],
    note: "Additive JobLog.queueJobKey (unique, nullable) + attempt. Makes a JobLog row the identity of one ENQUEUE rather than one attempt, so `attempts: 3` stops writing three rows per run. Existing rows keep queueJobKey NULL; Postgres permits many NULLs under a UNIQUE index, so no backfill is needed.",
  },
  {
    name: "20260901000000_show_formats",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "classic_debate_format_seeded",
      "classic_debate_has_segments",
      "every_show_has_a_format",
      "format_segments_have_a_format",
    ],
    note: "ShowFormat + FormatSegment as first-class data. BACKFILLS the two-host generic 'classic-debate' format (plus its three segments) and points EVERY existing Podcast at it. A matching schema does NOT prove the backfill ran: the tables can exist while ShowFormat is empty and every Podcast.formatId is NULL, which is exactly the state that makes formats look optional. The seven authored formats are NOT seeded here — they come from `npm run seed:formats`, which is deliberate and is not run on deploy.",
  },
  {
    name: "20261121000000_podcast_intelligence_type",
    hasDataTransform: true,
    schemaEqualitySufficient: false,
    invariants: [
      "podcast_intelligence_type_enum_values_only",
      "every_podcast_has_an_intelligence_type",
      "podcast_intelligence_type_defaults_to_sports",
      "business_profile_table_present",
      "business_profiles_belong_to_business_shows",
      "business_profiles_have_no_orphans",
    ],
    note: "Adds the PodcastIntelligenceType enum, Podcast.intelligenceType and BusinessProfile. The backfill is carried by `ADD COLUMN ... NOT NULL DEFAULT 'SPORTS'`, which writes every existing row inside the DDL — so what has to be verified is not a separate UPDATE but that the NOT NULL + DEFAULT pair is actually intact. A database built by `prisma db push` can present the column while the default is missing, and then a show created by any path that does not name the column stops being deterministically SPORTS. Nor can a schema diff see a BusinessProfile hanging off a show that is not BUSINESS: the app writes both in one transaction, so that state means something wrote around it.",
  },
  {
    name: "20261122000000_business_research_engine",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: ["business_research_tables_present", "business_research_foreign_keys_present"],
    note: "Additive only: six new business research tables (runs, sources, demand observations, topic opportunities, dossiers, episode topic snapshots) and their foreign keys. No data transform, no existing table altered.",
  },  {
    name: "20261127000000_episode_editorial_brief",
    hasDataTransform: false,
    schemaEqualitySufficient: true,
    invariants: ["episode_editorial_brief_column_present"],
    note: "Additive only: nullable JSONB Episode.editorialBrief, the approved AI Executive Producer brief. No data transform, no existing column altered.",
  },
];

export const EXPECTED_MIGRATION_COUNT = MIGRATION_CHECKPOINTS.length;
export const BASELINE_MIGRATION = MIGRATION_CHECKPOINTS[0].name;

/** Required migrations (in order) absent from the applied set. */
export function missingMigrations(applied: Iterable<string>): string[] {
  const have = new Set(applied);
  return MIGRATION_CHECKPOINTS.map((m) => m.name).filter((n) => !have.has(n));
}

/** Migrations whose effects cannot be inferred from shape alone. */
export const DATA_BEARING_MIGRATIONS = MIGRATION_CHECKPOINTS.filter((m) => !m.schemaEqualitySufficient);

const one = async (db: InvariantDb, sql: string): Promise<number> => {
  const rows = await db.$queryRawUnsafe<Array<{ n: bigint | number }>>(sql);
  return Number(rows?.[0]?.n ?? 0);
};

/** True when the table exists — lets an invariant say "inconclusive" instead of exploding. */
async function tableExists(db: InvariantDb, table: string): Promise<boolean> {
  const n = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='${table}'`);
  return n > 0;
}

async function columnExists(db: InvariantDb, table: string, column: string): Promise<boolean> {
  const n = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}' AND column_name='${column}'`);
  return n > 0;
}

/**
 * Run every data invariant. READ ONLY — nothing here writes, and it must stay
 * that way: this runs against databases whose state we do not yet trust.
 */
export async function runDataInvariants(db: InvariantDb): Promise<InvariantResult[]> {
  const out: InvariantResult[] = [];
  const add = (name: string, ok: boolean, detail: string, inconclusive = false) => out.push({ name, ok, detail, inconclusive });

  // --- 20260714120000: the legacy 'used' status ---------------------------
  if (await tableExists(db, "TopicCandidate")) {
    const isEnum = await one(db, `
      SELECT COUNT(*)::int AS n FROM information_schema.columns
      WHERE table_name='TopicCandidate' AND column_name='status' AND udt_name='TopicEditorialStatus'`);
    if (isEnum > 0) {
      // Once the column IS the enum, 'used' cannot physically be stored — the
      // type system carries the guarantee.
      const labels = await db.$queryRawUnsafe<Array<{ enumlabel: string }>>(
        `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='TopicEditorialStatus'`
      );
      const set = labels.map((l) => l.enumlabel).sort();
      add("no_legacy_used_status", !set.includes("used"),
        set.includes("used") ? "the enum still contains 'used'" : "status is the enum; 'used' is unrepresentable");
      add("status_enum_values_only", JSON.stringify(set) === JSON.stringify(["approved", "archived", "pending", "rejected"]),
        `enum labels: ${set.join(", ")}`);
    } else {
      // Still TEXT: the conversion never ran, so look at the rows themselves.
      const used = await one(db, `SELECT COUNT(*)::int AS n FROM "TopicCandidate" WHERE "status"::text='used'`);
      const weird = await one(db, `SELECT COUNT(*)::int AS n FROM "TopicCandidate" WHERE "status"::text NOT IN ('pending','approved','rejected','archived')`);
      add("no_legacy_used_status", used === 0, used > 0
        ? `${used} row(s) still carry the legacy 'used' status — the conversion never ran`
        : "no legacy 'used' rows");
      add("status_enum_values_only", weird === 0, weird > 0
        ? `${weird} row(s) hold a status outside the editorial set — the migration would RAISE on these`
        : "every status is an editorial value (column is still TEXT)");
    }
  } else {
    add("no_legacy_used_status", false, "TopicCandidate does not exist", true);
    add("status_enum_values_only", false, "TopicCandidate does not exist", true);
  }

  // --- 20260714120000: selectedAt backfill --------------------------------
  if (await tableExists(db, "EpisodeTopic")) {
    const hasCol = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='EpisodeTopic' AND column_name='selectedAt'`);
    if (hasCol === 0) {
      add("selectedAt_backfilled", false, "EpisodeTopic.selectedAt does not exist — the migration never ran", true);
    } else {
      const nulls = await one(db, `SELECT COUNT(*)::int AS n FROM "EpisodeTopic" WHERE "selectedAt" IS NULL`);
      const notNull = await one(db, `
        SELECT COUNT(*)::int AS n FROM information_schema.columns
        WHERE table_name='EpisodeTopic' AND column_name='selectedAt' AND is_nullable='NO'`);
      add("selectedAt_backfilled", nulls === 0 && notNull > 0,
        nulls > 0 ? `${nulls} EpisodeTopic row(s) have a NULL selectedAt — the backfill did not complete`
                  : notNull === 0 ? "selectedAt exists but is still nullable — the migration stopped before enforcing NOT NULL"
                  : "every EpisodeTopic has selectedAt and the column is NOT NULL");
    }
  } else {
    add("selectedAt_backfilled", false, "EpisodeTopic does not exist", true);
  }

  // --- 20260714120000: snapshot backfill ----------------------------------
  if (await tableExists(db, "EpisodeTopic")) {
    const hasCol = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='EpisodeTopic' AND column_name='snapshot'`);
    if (hasCol === 0) {
      add("snapshots_backfilled", false, "EpisodeTopic.snapshot does not exist — the migration never ran", true);
    } else {
      // snapshot is nullable by design (legacy rows fall back to live data), so
      // this is reported honestly rather than as a hard failure.
      const total = await one(db, `SELECT COUNT(*)::int AS n FROM "EpisodeTopic"`);
      const missing = await one(db, `SELECT COUNT(*)::int AS n FROM "EpisodeTopic" WHERE "snapshot" IS NULL`);
      add("snapshots_backfilled", missing === 0,
        total === 0 ? "no EpisodeTopic rows to snapshot"
        : missing > 0 ? `${missing}/${total} EpisodeTopic row(s) have no snapshot — the backfill did not cover them`
        : `all ${total} EpisodeTopic row(s) carry a snapshot`);
    }
  } else {
    add("snapshots_backfilled", false, "EpisodeTopic does not exist", true);
  }

  // --- Seed data ----------------------------------------------------------
  if (await tableExists(db, "League")) {
    const leagues = await one(db, `SELECT COUNT(*)::int AS n FROM "League"`);
    add("leagues_seeded", leagues > 0, leagues > 0 ? `${leagues} league(s) present` : "no leagues — the seeding migration did not run");
    const nonsport = await one(db, `SELECT COUNT(*)::int AS n FROM "League" WHERE "id" IN ('GAMBLING','FANTASY','POKER')`);
    add("nonsport_leagues_seeded", nonsport === 3, `${nonsport}/3 non-sport leagues present`);
  } else {
    add("leagues_seeded", false, "League does not exist", true);
    add("nonsport_leagues_seeded", false, "League does not exist", true);
  }

  // --- Later structural migrations ----------------------------------------
  for (const [name, table] of [["admin_draft_present", "AdminDraft"], ["topic_source_present", "TopicSource"]] as const) {
    const ok = await tableExists(db, table);
    add(name, ok, ok ? `${table} exists` : `${table} is missing — a later migration did not run`);
  }

  const fk = async (name: string, constraint: string, table: string) => {
    const n = await one(db, `
      SELECT COUNT(*)::int AS n FROM information_schema.table_constraints
      WHERE constraint_type='FOREIGN KEY' AND table_name='${table}' AND constraint_name='${constraint}'`);
    add(name, n > 0, n > 0 ? `${constraint} present` : `${constraint} missing on ${table}`);
  };
  if (await tableExists(db, "StudioDraft")) await fk("studio_draft_owner_fk", "StudioDraft_ownerId_fkey", "StudioDraft");
  else add("studio_draft_owner_fk", false, "StudioDraft does not exist", true);
  if (await tableExists(db, "AiHost")) await fk("aihost_owner_fk", "AiHost_ownerId_fkey", "AiHost");
  else add("aihost_owner_fk", false, "AiHost does not exist", true);

  // --- 20260727000000: retired continuity quarantine ---------------------
  if (await tableExists(db, "Episode") && await tableExists(db, "ShowContinuity")) {
    const retiredColumns = await one(db, `
      SELECT COUNT(*)::int AS n FROM information_schema.columns
      WHERE table_schema='public' AND table_name='ShowContinuity'
        AND column_name IN (
          'phantomFansTotal','lastAttendanceClaim','lastAttendanceReal','weCount',
          'weCountThisEpisode','currentDodge','hoytStage','hoytFactsEstablished',
          'arcBeat','badgeStage','wolverinesInvoked','lastWolverineUsed',
          'nuclearOptionFirings','coldOpenFullRuns','uncorrectedLedgerRuns',
          'wagerTerms','wagerLeader','wagerPot'
        )`);
    const unquarantined = await one(db, `
      SELECT COUNT(*)::int AS n FROM "Episode"
      WHERE "continuityUpdate" IS NOT NULL AND (
        "continuityUpdate" ? 'attendanceClaimed'
        OR "continuityUpdate" ? 'weSaidCount'
        OR "continuityUpdate" ? 'hoytBeatDelivered'
        OR "continuityUpdate" ? 'wolverineUsed'
        OR "continuityUpdate" ? 'unityBeatPresent'
        OR "continuityUpdate" ? 'endedOnDodge'
      )`);
    const archivePresent = await tableExists(db, "ShowContinuityLegacyDutch");
    add("retired_continuity_quarantined", retiredColumns === 0 && unquarantined === 0 && archivePresent,
      retiredColumns > 0 ? `${retiredColumns} retired ShowContinuity column(s) are still live`
      : unquarantined > 0 ? `${unquarantined} Episode row(s) still carry retired continuity claims`
      : !archivePresent ? "ShowContinuityLegacyDutch archive table is missing"
      : "retired columns are absent and every legacy episode claim is quarantined");
  } else {
    add("retired_continuity_quarantined", false, "Episode or ShowContinuity does not exist", true);
  }

  // --- 20260727010000 + 20260728170000: Cal identity/performance ----------
  if (await tableExists(db, "AiHost")) {
    const hasArchive = await columnExists(db, "AiHost", "isArchived");
    if (hasArchive) {
      const dutch = await one(db, `SELECT COUNT(*)::int AS n FROM "AiHost" WHERE "slug"='dutch-attendance' AND "isArchived"=false`);
      add("cal_host_identity_migrated", dutch === 0,
        dutch > 0 ? `${dutch} active dutch-attendance host row(s) remain` : "no active retired Dutch identity remains");
    } else {
      add("cal_host_identity_migrated", false, "AiHost.isArchived does not exist yet", true);
    }

    const hasProfile = await columnExists(db, "AiHost", "performanceProfile");
    if (hasProfile) {
      const calRows = await db.$queryRawUnsafe<Array<{ worldview: string; profile: unknown }>>(`
        SELECT "worldview", "performanceProfile" AS profile FROM "AiHost" WHERE "slug"='cal-red-eye-mercer'`);
      const cal = calRows[0];
      // No Cal row means there was no row for either host migration to transform.
      // That is valid on a fresh, unseeded database.
      const calV2 = !cal || (
        !cal.worldview.includes('PENDING SEED')
        && typeof cal.profile === 'object'
        && cal.profile !== null
        && Number((cal.profile as Record<string, unknown>).baselinePace) === 1.08
      );
      add("cal_performance_v2_applied", calV2,
        !cal ? "no Cal row exists; there was no host row to transform"
        : calV2 ? "Cal carries the authored v2 performance profile"
        : "Cal still carries a migration placeholder or a pre-v2 performance profile");
    } else {
      add("cal_performance_v2_applied", false, "AiHost.performanceProfile does not exist yet", true);
    }
  } else {
    add("cal_host_identity_migrated", false, "AiHost does not exist", true);
    add("cal_performance_v2_applied", false, "AiHost does not exist", true);
  }

  // --- 20260716000000: Podcast configuration backfill ---------------------
  // Schema equality is deliberately NOT sufficient here: the three config
  // tables can all exist while a Podcast has no rows in them and a NULL slug.
  const cfgTables = ["PodcastEditorialConfig", "PodcastProductionConfig", "PodcastPublishingConfig"];
  const cfgTablesPresent = (await Promise.all(cfgTables.map((t) => tableExists(db, t)))).every(Boolean);
  add("podcast_config_tables_present", cfgTablesPresent,
    cfgTablesPresent ? "all three podcast config tables exist" : "a podcast config table is missing — the migration did not run");

  if (await tableExists(db, "Podcast") && cfgTablesPresent) {
    const totalPods = await one(db, `SELECT COUNT(*)::int AS n FROM "Podcast"`);
    for (const [name, table] of [
      ["every_podcast_has_editorial_config", "PodcastEditorialConfig"],
      ["every_podcast_has_production_config", "PodcastProductionConfig"],
      ["every_podcast_has_publishing_config", "PodcastPublishingConfig"],
    ] as const) {
      const missing = await one(db, `SELECT COUNT(*)::int AS n FROM "Podcast" p WHERE NOT EXISTS (SELECT 1 FROM "${table}" c WHERE c."podcastId" = p."id")`);
      add(name, missing === 0,
        totalPods === 0 ? "no podcasts to back-fill"
        : missing > 0 ? `${missing}/${totalPods} podcast(s) have no ${table} row — the backfill did not complete`
        : `all ${totalPods} podcast(s) have a ${table} row`);
      // Orphan check: a config row whose podcast is gone (the FK is ON DELETE
      // CASCADE, so this must be zero).
      const orphans = await one(db, `SELECT COUNT(*)::int AS n FROM "${table}" c WHERE NOT EXISTS (SELECT 1 FROM "Podcast" p WHERE p."id" = c."podcastId")`);
      if (orphans > 0) add("podcast_config_no_orphans", false, `${orphans} orphaned ${table} row(s)`);
    }
    // If none of the three reported an orphan, record the pass once.
    if (!out.some((r) => r.name === "podcast_config_no_orphans")) {
      add("podcast_config_no_orphans", true, "no orphaned podcast config rows");
    }

    const nullSlugs = await one(db, `SELECT COUNT(*)::int AS n FROM "Podcast" WHERE "slug" IS NULL`);
    const dupeSlugs = await one(db, `SELECT COUNT(*)::int AS n FROM (SELECT "slug" FROM "Podcast" WHERE "slug" IS NOT NULL GROUP BY "slug" HAVING COUNT(*) > 1) d`);
    add("every_podcast_has_unique_slug", nullSlugs === 0 && dupeSlugs === 0,
      totalPods === 0 ? "no podcasts"
      : nullSlugs > 0 ? `${nullSlugs} podcast(s) still have a NULL slug — the backfill did not complete`
      : dupeSlugs > 0 ? `${dupeSlugs} slug value(s) are duplicated`
      : `all ${totalPods} podcast(s) have a unique, non-null slug`);
  } else {
    for (const name of ["every_podcast_has_editorial_config", "every_podcast_has_production_config", "every_podcast_has_publishing_config", "every_podcast_has_unique_slug", "podcast_config_no_orphans"]) {
      add(name, false, "Podcast or a config table is missing", true);
    }
  }

  // --- 20260717000000: audio-asset ownership backfill ----------------------
  // Schema equality is NOT sufficient: every asset could sit unclassified at
  // the fail-closed default while the columns exist.
  if (await tableExists(db, "AudioAsset")) {
    const hasScope = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='AudioAsset' AND column_name='scope'`);
    if (hasScope === 0) {
      for (const name of ["audio_asset_scopes_valid", "shared_system_assets_unowned", "owner_private_assets_owned", "podcast_private_assets_consistent", "seed_assets_shared_system", "seed_assets_rights_confirmed", "legacy_assets_flagged_for_review"]) {
        add(name, false, "AudioAsset.scope does not exist — the migration never ran", true);
      }
    } else {
      const total = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset"`);
      const badScope = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset" WHERE "scope" NOT IN ('shared_system','owner_private','podcast_private','legacy_global')`);
      add("audio_asset_scopes_valid", badScope === 0,
        badScope > 0 ? `${badScope} asset(s) carry an invalid scope` : `all ${total} asset scopes valid`);

      const ownedShared = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset" WHERE "scope"='shared_system' AND ("ownerId" IS NOT NULL OR "podcastId" IS NOT NULL)`);
      add("shared_system_assets_unowned", ownedShared === 0,
        ownedShared > 0 ? `${ownedShared} shared_system asset(s) carry an owner/podcast` : "every shared_system asset is unowned");

      const orphanOwner = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset" WHERE "scope"='owner_private' AND "ownerId" IS NULL`);
      add("owner_private_assets_owned", orphanOwner === 0,
        orphanOwner > 0 ? `${orphanOwner} owner_private asset(s) have no owner (orphaned by user deletion — fail-closed, needs admin review)` : "every owner_private asset has an owner");

      const badPodcastPrivate = await one(db, `
        SELECT COUNT(*)::int AS n FROM "AudioAsset" a
        WHERE a."scope"='podcast_private' AND (
          a."ownerId" IS NULL OR a."podcastId" IS NULL
          OR EXISTS (SELECT 1 FROM "Podcast" p WHERE p."id" = a."podcastId" AND p."ownerId" IS DISTINCT FROM a."ownerId")
        )`);
      add("podcast_private_assets_consistent", badPodcastPrivate === 0,
        badPodcastPrivate > 0 ? `${badPodcastPrivate} podcast_private asset(s) violate owner/podcast consistency` : "every podcast_private asset matches its podcast's owner");

      // CURRENT (non-superseded) seed assets must be shared_system + confirmed.
      const hasSuperseded = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='AudioAsset' AND column_name='supersededByAssetId'`);
      const supersededClause = hasSuperseded > 0 ? `AND "supersededByAssetId" IS NULL` : "";
      const badSeeds = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset" WHERE "source"='seed' ${supersededClause} AND "scope" <> 'shared_system'`);
      add("seed_assets_shared_system", badSeeds === 0,
        badSeeds > 0 ? `${badSeeds} current seed asset(s) are not shared_system` : "every current seed asset is shared_system");
      const seedRights = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset" WHERE "source"='seed' ${supersededClause} AND "rightsStatus" <> 'confirmed'`);
      add("seed_assets_rights_confirmed", seedRights === 0,
        seedRights > 0 ? `${seedRights} current seed asset(s) lack confirmed rights` : "every current seed asset has confirmed rights");

      const unflaggedLegacy = await one(db, `SELECT COUNT(*)::int AS n FROM "AudioAsset" WHERE "scope"='legacy_global' AND "legacyScopeReviewRequired" = false`);
      add("legacy_assets_flagged_for_review", unflaggedLegacy === 0,
        unflaggedLegacy > 0 ? `${unflaggedLegacy} legacy_global asset(s) are not flagged for ownership review` : "every legacy_global asset is flagged for review");
    }
  } else {
    for (const name of ["audio_asset_scopes_valid", "shared_system_assets_unowned", "owner_private_assets_owned", "podcast_private_assets_consistent", "seed_assets_shared_system", "seed_assets_rights_confirmed", "legacy_assets_flagged_for_review"]) {
      add(name, false, "AudioAsset does not exist", true);
    }
  }

  // --- 20260717120000: sound profiles + scoped cue usage --------------------
  if (await tableExists(db, "SoundCueUsage")) {
    const hasOwnerCol = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='SoundCueUsage' AND column_name='ownerId'`);
    if (hasOwnerCol === 0) {
      add("cue_usage_scoped_to_episode_owner", false, "SoundCueUsage.ownerId does not exist — the migration never ran", true);
    } else {
      // Every usage row whose episode has an owner/podcast must carry it.
      const unscoped = await one(db, `
        SELECT COUNT(*)::int AS n FROM "SoundCueUsage" u
        JOIN "Episode" e ON e."id" = u."episodeId"
        WHERE (e."ownerId" IS NOT NULL AND u."ownerId" IS NULL)
           OR (e."podcastId" IS NOT NULL AND u."podcastId" IS NULL)`);
      add("cue_usage_scoped_to_episode_owner", unscoped === 0,
        unscoped > 0 ? `${unscoped} usage row(s) missing their episode's owner/podcast scope — the backfill did not complete` : "every usage row carries its episode's scope");
    }
  } else {
    add("cue_usage_scoped_to_episode_owner", false, "SoundCueUsage does not exist", true);
  }

  if (await tableExists(db, "PodcastSoundAssignment")) {
    const badRole = await one(db, `SELECT COUNT(*)::int AS n FROM "PodcastSoundAssignment" WHERE "role" NOT IN ('intro','outro','bed','stinger','reaction')`);
    add("sound_assignment_roles_valid", badRole === 0, badRole > 0 ? `${badRole} assignment(s) carry an invalid role` : "all assignment roles valid");

    // No assignment may reference an asset the podcast cannot access.
    const crossOwner = await one(db, `
      SELECT COUNT(*)::int AS n FROM "PodcastSoundAssignment" s
      JOIN "AudioAsset" a ON a."id" = s."assetId"
      JOIN "Podcast" p ON p."id" = s."podcastId"
      WHERE a."scope" NOT IN ('shared_system')
        AND NOT (a."scope" = 'owner_private' AND a."ownerId" = p."ownerId")
        AND NOT (a."scope" = 'podcast_private' AND a."podcastId" = p."id")`);
    add("sound_assignment_no_cross_owner", crossOwner === 0,
      crossOwner > 0 ? `${crossOwner} assignment(s) reference an asset their podcast cannot access` : "no cross-owner assignment exists");

    const dupSingleton = await one(db, `
      SELECT COUNT(*)::int AS n FROM (
        SELECT "podcastId", "role" FROM "PodcastSoundAssignment"
        WHERE "enabled" = true AND "role" IN ('intro','outro','bed')
        GROUP BY "podcastId", "role" HAVING COUNT(*) > 1
      ) d`);
    add("one_active_singleton_assignment_per_role", dupSingleton === 0,
      dupSingleton > 0 ? `${dupSingleton} podcast/role pair(s) have multiple active singleton assignments` : "singleton roles unique per podcast");
  } else {
    for (const name of ["sound_assignment_roles_valid", "sound_assignment_no_cross_owner", "one_active_singleton_assignment_per_role"]) {
      add(name, false, "PodcastSoundAssignment does not exist", true);
    }
  }

  // --- 20260718000000: show format + cast backfill --------------------------
  if (await tableExists(db, "EpisodeCastMember")) {
    const hasFormat = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='Episode' AND column_name='formatId'`);
    if (hasFormat === 0) {
      add("episodes_have_format", false, "Episode.formatId does not exist — the migration never ran", true);
    } else {
      const nulls = await one(db, `SELECT COUNT(*)::int AS n FROM "Episode" WHERE "formatId" IS NULL OR "formatId" = ''`);
      add("episodes_have_format", nulls === 0,
        nulls > 0 ? `${nulls} episode(s) lack a formatId` : "every episode carries a show format");
    }
    // Every episode with a pinned legacy cast (still-existing hosts) has
    // matching normalized rows.
    const unmirrored = await one(db, `
      SELECT COUNT(*)::int AS n FROM "Episode" e
      WHERE cardinality(e."hostIds") > 0
        AND EXISTS (SELECT 1 FROM "AiHost" h WHERE h."id" = ANY(e."hostIds"))
        AND NOT EXISTS (SELECT 1 FROM "EpisodeCastMember" c WHERE c."episodeId" = e."id")`);
    add("cast_rows_mirror_pinned_hostids", unmirrored === 0,
      unmirrored > 0 ? `${unmirrored} episode(s) have a pinned cast but no normalized rows — the backfill did not complete` : "every pinned cast is mirrored into normalized rows");
    // Bounds-only: seat indexes 0..3. Gaps are LEGAL history (a backfilled
    // seat whose host later vanished keeps its true index).
    const badSeats = await one(db, `SELECT COUNT(*)::int AS n FROM "EpisodeCastMember" WHERE "orderIndex" < 0 OR "orderIndex" > 3`);
    add("cast_seat_order_consistent", badSeats === 0,
      badSeats > 0 ? `${badSeats} cast row(s) sit outside seats 0-3` : "every cast row sits in seats 0-3");
  } else {
    for (const name of ["episodes_have_format", "cast_rows_mirror_pinned_hostids", "cast_seat_order_consistent"]) {
      add(name, false, "EpisodeCastMember does not exist", true);
    }
  }

  // Episode.configurationSource must exist and never be NULL (it has a default).
  if (await tableExists(db, "Episode")) {
    const hasCol = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='Episode' AND column_name='configurationSource'`);
    if (hasCol === 0) {
      add("episodes_have_configuration_source", false, "Episode.configurationSource does not exist — the migration never ran", true);
    } else {
      const nulls = await one(db, `SELECT COUNT(*)::int AS n FROM "Episode" WHERE "configurationSource" IS NULL`);
      add("episodes_have_configuration_source", nulls === 0,
        nulls > 0 ? `${nulls} episode(s) have a NULL configurationSource` : "every episode has a configurationSource (legacy episodes correctly read 'legacy')");
    }
  } else {
    add("episodes_have_configuration_source", false, "Episode does not exist", true);
  }

  // --- 20260901000000_show_formats ---------------------------------------
  // The tables can exist while ShowFormat is empty and every Podcast.formatId
  // is NULL. That state looks fine to a schema diff and is exactly the state
  // in which formats silently do nothing.
  if (await tableExists(db, "ShowFormat") && await tableExists(db, "FormatSegment")) {
    const classic = await one(db, `SELECT COUNT(*)::int AS n FROM "ShowFormat" WHERE "slug" = 'classic-debate'`);
    add("classic_debate_format_seeded", classic === 1,
      classic === 1 ? "the backfilled classic-debate format exists" : `expected exactly 1 classic-debate format, found ${classic}`);

    const classicSegments = await one(db, `SELECT COUNT(*)::int AS n FROM "FormatSegment" s JOIN "ShowFormat" f ON f."id" = s."formatId" WHERE f."slug" = 'classic-debate'`);
    add("classic_debate_has_segments", classicSegments === 3,
      classicSegments === 3 ? "classic-debate has its three segments" : `classic-debate has ${classicSegments} segment(s), expected 3`);

    const orphanSegments = await one(db, `SELECT COUNT(*)::int AS n FROM "FormatSegment" s LEFT JOIN "ShowFormat" f ON f."id" = s."formatId" WHERE f."id" IS NULL`);
    add("format_segments_have_a_format", orphanSegments === 0,
      orphanSegments > 0 ? `${orphanSegments} segment(s) point at no format` : "every segment belongs to a format");
  } else {
    for (const name of ["classic_debate_format_seeded", "classic_debate_has_segments", "format_segments_have_a_format"]) {
      add(name, false, "ShowFormat/FormatSegment do not exist — the migration never ran", true);
    }
  }

  if (await tableExists(db, "Podcast")) {
    const hasCol = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name='Podcast' AND column_name='formatId'`);
    if (hasCol === 0) {
      add("every_show_has_a_format", false, "Podcast.formatId does not exist — the migration never ran", true);
    } else {
      const unformatted = await one(db, `SELECT COUNT(*)::int AS n FROM "Podcast" WHERE "formatId" IS NULL`);
      add("every_show_has_a_format", unformatted === 0,
        unformatted > 0 ? `${unformatted} show(s) have no format — the backfill did not reach them` : "every show points at a format");
    }
  } else {
    add("every_show_has_a_format", false, "Podcast does not exist", true);
  }

  // --- 20261121000000_podcast_intelligence_type --------------------------
  // The data effect rides inside the DDL: ADD COLUMN ... NOT NULL DEFAULT
  // 'SPORTS' fills every existing row as part of the statement. So the thing
  // worth checking is that the pair is intact, and that nothing wrote a
  // BusinessProfile onto a show that is not a business show.
  if (await columnExists(db, "Podcast", "intelligenceType")) {
    const labels = await one(db, `SELECT COUNT(*)::int AS n FROM pg_enum e JOIN pg_type t ON t."oid" = e."enumtypid" WHERE t."typname" = 'PodcastIntelligenceType'`);
    const unexpected = await one(db, `SELECT COUNT(*)::int AS n FROM pg_enum e JOIN pg_type t ON t."oid" = e."enumtypid" WHERE t."typname" = 'PodcastIntelligenceType' AND e."enumlabel" NOT IN ('SPORTS', 'BUSINESS')`);
    add("podcast_intelligence_type_enum_values_only", labels === 2 && unexpected === 0,
      labels === 2 && unexpected === 0
        ? "the enum is exactly SPORTS, BUSINESS"
        : `expected exactly SPORTS and BUSINESS, found ${labels} label(s) of which ${unexpected} unexpected`);

    const untyped = await one(db, `SELECT COUNT(*)::int AS n FROM "Podcast" WHERE "intelligenceType" IS NULL`);
    add("every_podcast_has_an_intelligence_type", untyped === 0,
      untyped > 0
        ? `${untyped} show(s) have a NULL intelligenceType — the column was added without the NOT NULL default, so the backfill never reached them`
        : "every show carries an intelligence type (legacy shows correctly read SPORTS)");

    const defaulted = await one(db, `SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='Podcast' AND column_name='intelligenceType' AND is_nullable = 'NO' AND column_default LIKE '%SPORTS%'`);
    add("podcast_intelligence_type_defaults_to_sports", defaulted === 1,
      defaulted === 1
        ? "the column is NOT NULL and defaults to SPORTS, so a show is only ever BUSINESS on purpose"
        : "Podcast.intelligenceType is missing its NOT NULL and/or its SPORTS default — a show created without naming the column is no longer deterministically a sports show");
  } else {
    for (const name of ["podcast_intelligence_type_enum_values_only", "every_podcast_has_an_intelligence_type", "podcast_intelligence_type_defaults_to_sports"]) {
      add(name, false, "Podcast.intelligenceType does not exist — the migration never ran", true);
    }
  }

  if (await tableExists(db, "BusinessProfile")) {
    add("business_profile_table_present", true, "BusinessProfile exists");

    if (await columnExists(db, "Podcast", "intelligenceType")) {
      const mismatched = await one(db, `SELECT COUNT(*)::int AS n FROM "BusinessProfile" b JOIN "Podcast" p ON p."id" = b."podcastId" WHERE p."intelligenceType" <> 'BUSINESS'`);
      add("business_profiles_belong_to_business_shows", mismatched === 0,
        mismatched > 0
          ? `${mismatched} business profile(s) hang off a show that is not BUSINESS — the show and its profile are written in one transaction, so something wrote around that path`
          : "every business profile belongs to a BUSINESS show");
    } else {
      add("business_profiles_belong_to_business_shows", false, "Podcast.intelligenceType does not exist", true);
    }

    const orphans = await one(db, `SELECT COUNT(*)::int AS n FROM "BusinessProfile" b LEFT JOIN "Podcast" p ON p."id" = b."podcastId" WHERE p."id" IS NULL`);
    add("business_profiles_have_no_orphans", orphans === 0,
      orphans > 0 ? `${orphans} business profile(s) point at no show` : "every business profile points at a show");
  } else {
    for (const name of ["business_profile_table_present", "business_profiles_belong_to_business_shows", "business_profiles_have_no_orphans"]) {
      add(name, false, "BusinessProfile does not exist — the migration never ran", true);
    }
  }

  // --- 20261122000000_business_research_engine ---------------------------
  // Additive only. Check each table exists and each foreign key the
  // migration declared is present (a db push can drop or rename them).
  const BUSINESS_RESEARCH_TABLES = ["BusinessResearchRun", "BusinessResearchSource", "DemandObservation", "BusinessTopicOpportunity", "BusinessResearchDossier", "BusinessEpisodeTopic"];
  const BUSINESS_RESEARCH_FKS = [
    "BusinessResearchRun_podcastId_fkey", "BusinessResearchSource_runId_fkey", "DemandObservation_runId_fkey", "DemandObservation_sourceId_fkey",
    "BusinessTopicOpportunity_podcastId_fkey", "BusinessResearchDossier_opportunityId_fkey", "BusinessEpisodeTopic_episodeId_fkey", "BusinessEpisodeTopic_opportunityId_fkey",
  ];
  const missingTables: string[] = [];
  for (const t of BUSINESS_RESEARCH_TABLES) if (!(await tableExists(db, t))) missingTables.push(t);
  add("business_research_tables_present", missingTables.length === 0,
    missingTables.length ? `missing table(s): ${missingTables.join(", ")} — the migration never ran` : "all six business research tables exist",
    missingTables.length === BUSINESS_RESEARCH_TABLES.length);
  const fkRows = await db.$queryRawUnsafe<Array<{ conname: string }>>(
    `SELECT conname FROM pg_constraint WHERE contype = 'f' AND conname IN (${BUSINESS_RESEARCH_FKS.map((n) => `'${n}'`).join(", ")})`
  );
  const haveFks = new Set((fkRows ?? []).map((r) => r.conname));
  const missingFks = BUSINESS_RESEARCH_FKS.filter((n) => !haveFks.has(n));
  add("business_research_foreign_keys_present", missingFks.length === 0,
    missingFks.length ? `missing foreign key(s): ${missingFks.join(", ")}` : "every business research foreign key is present",
    missingTables.length === BUSINESS_RESEARCH_TABLES.length);

  // --- 20261127000000_episode_editorial_brief ----------------------------
  const hasBrief = await columnExists(db, "Episode", "editorialBrief");
  add("episode_editorial_brief_column_present", hasBrief,
    hasBrief ? "Episode.editorialBrief exists" : "Episode.editorialBrief does not exist — the migration never ran", !hasBrief);

  return out;
}