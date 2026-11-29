import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getRedisStatus } from "@/lib/env";
import { execSync } from "child_process";
import {
  getLlmRoutingReadiness,
  getRequiredProductionEnvChecklist,
  validateProviderSelection,
} from "@/lib/services/productionEnvService";
import { MIGRATION_CHECKPOINTS, missingMigrations } from "@/lib/services/migrationCheckpoints";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const checks: any[] = [];

    // 1. Database connection check
    try {
      await db.$queryRaw`SELECT 1`;
      checks.push({ name: "database", status: "pass", message: "Database connection successful." });
    } catch (e: any) {
      // Return a generic client-safe error message. Raw exception is not exposed.
      checks.push({ name: "database", status: "fail", message: "Database connection failed." });
    }

    // 2. Redis connection check
    const redisStatus = await getRedisStatus();
    if (redisStatus === "CONFIGURED") {
      checks.push({ name: "redis", status: "pass", message: "Redis connection successful." });
    } else if (redisStatus === "AUTH_FAILED") {
      checks.push({ name: "redis", status: "fail", message: "Redis connection failed: Authentication failed." });
    } else {
      checks.push({ name: "redis", status: "fail", message: "Redis connection failed: Connection refused or timed out." });
    }

    // 3. Environment checklist (Only key names are listed in messages)
    const envChecklist = getRequiredProductionEnvChecklist();
    const envFailures = envChecklist.filter((c) => c.status === "fail");
    const envWarnings = envChecklist.filter((c) => c.status === "warning");

    if (envFailures.length > 0) {
      // Report each key WITH its individual verdict. Collapsing these into
      // "missing or placeholder" made a genuinely-set variable and an absent
      // one indistinguishable, which sent an operator hunting through Coolify
      // for a key that was present all along. `value` is only ever the literal
      // string MISSING or PLACEHOLDER here — never the secret itself.
      checks.push({
        name: "environment_variables",
        status: "fail",
        message: `Failing required production variables: ${envFailures.map((f) => `${f.key} (${f.value})`).join(", ")}`,
        detail: envFailures.map((f) => ({ key: f.key, verdict: f.value, message: f.message })),
      });
    } else if (envWarnings.length > 0) {
      checks.push({
        name: "environment_variables",
        status: "warning",
        message: `Missing optional variables: ${envWarnings.map((w) => w.key).join(", ")}`,
      });
    } else {
      checks.push({ name: "environment_variables", status: "pass", message: "All required and optional variables are configured." });
    }

    // 4. Provider validation
    const providerVal = validateProviderSelection();
    if (!providerVal.valid) {
      checks.push({
        name: "provider_selection",
        status: "warning",
        message: "One or more providers are set to 'stub' mode.",
      });
    } else {
      checks.push({ name: "provider_selection", status: "pass", message: "Production-ready provider settings selected." });
    }

    // 4b. LLM role routing. The resolved role map travels with readiness so an
    // operator can confirm that web and worker agree on which model plays each
    // role WITHOUT reading any credential. Values here are provider/model names
    // and verdicts only.
    const routing = getLlmRoutingReadiness();
    const wired = routing.roles.filter((r) => r.hasCallSite);
    const unroutable = wired.filter((r) => r.status === "unroutable");
    const degraded = wired.filter((r) => r.status === "degraded");
    checks.push({
      name: "llm_role_routing",
      status: unroutable.length > 0 ? "fail" : degraded.length > 0 || routing.advisory ? "warning" : "pass",
      message:
        `profile=${routing.profile} stage=${routing.stage} ` +
        `paidFallback=${routing.paidFallbackAllowed ? "allowed" : "forbidden"} — ` +
        `${wired.length - unroutable.length - degraded.length} ready, ${degraded.length} degraded, ` +
        `${unroutable.length} unroutable.`,
      advisory: routing.advisory ?? undefined,
      detail: wired.map((r) => ({
        role: r.role,
        primary: r.primary,
        secondary: r.secondary,
        tertiary: r.tertiary,
        legacyBackup: r.legacyBackup,
        override: r.override,
        status: r.status,
        notes: r.notes,
      })),
    });

    // 5. ffmpeg / ffprobe checks
    let ffmpegOk = false;
    try {
      execSync("ffmpeg -version", { timeout: 500, stdio: "ignore" });
      ffmpegOk = true;
    } catch (e) {}

    let ffprobeOk = false;
    try {
      execSync("ffprobe -version", { timeout: 500, stdio: "ignore" });
      ffprobeOk = true;
    } catch (e) {}

    checks.push({
      name: "ffmpeg",
      status: ffmpegOk ? "pass" : "warning",
      message: ffmpegOk ? "FFmpeg binary is available." : "FFmpeg is not available in system PATH.",
    });

    checks.push({
      name: "ffprobe",
      status: ffprobeOk ? "pass" : "warning",
      message: ffprobeOk ? "FFprobe binary is available." : "FFprobe is not available in system PATH.",
    });

    // 5b. Test-only provider seams (Fish/research/audition stubs, fault
    // injection, in-process rate limiter) all key on E2E_TEST_MODE. It must
    // never be set on a production deployment.
    const seamOn = !!process.env.E2E_TEST_MODE && process.env.NODE_ENV === "production";
    checks.push({
      name: "test_seams",
      status: seamOn ? "fail" : "pass",
      message: seamOn ? "E2E_TEST_MODE is set: test-only provider seams may be active." : "Test-only provider seams are disabled.",
    });

    // 5c. Every migration this build requires must be applied — not just "the
    // latest row exists". MIGRATION_CHECKPOINTS mirrors prisma/migrations
    // (CI's deployment-contract check enforces that).
    try {
      const rows = await db.$queryRaw<{ migration_name: string }[]>`
        SELECT migration_name FROM _prisma_migrations
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
      const missing = missingMigrations(rows.map((r) => r.migration_name));
      const latest = rows.map((r) => r.migration_name).sort().at(-1) ?? "none";
      checks.push(missing.length
        ? { name: "migrations", status: "fail", message: `${missing.length} required migration(s) not applied: ${missing.join(", ")}` }
        : { name: "migrations", status: "pass", message: `All ${MIGRATION_CHECKPOINTS.length} required migrations applied. Latest: ${latest}` });
    } catch {
      checks.push({ name: "migrations", status: "warning", message: "Could not read migration history." });
    }

    // 6. S3 config presence
    const storageProvider = process.env.STORAGE_PROVIDER || "local";
    if (storageProvider === "s3") {
      const s3Endpoint = process.env.S3_ENDPOINT;
      const s3Bucket = process.env.S3_BUCKET;
      if (!s3Endpoint || !s3Bucket) {
        checks.push({ name: "storage_config", status: "fail", message: "S3 storage provider config is missing." });
      } else {
        checks.push({ name: "storage_config", status: "pass", message: "S3 storage config present." });
      }
    } else {
      checks.push({ name: "storage_config", status: "warning", message: "Local storage configured." });
    }

    // 7. HTTPS/domain config check
    const isProduction = process.env.NODE_ENV === "production";
    const appBaseUrl = process.env.APP_BASE_URL || "";
    if (isProduction && !appBaseUrl.startsWith("https://")) {
      checks.push({ name: "https_domain", status: "fail", message: "APP_BASE_URL must use HTTPS in production." });
    } else if (!appBaseUrl) {
      checks.push({ name: "https_domain", status: "fail", message: "APP_BASE_URL is missing." });
    } else {
      checks.push({ name: "https_domain", status: "pass", message: "HTTPS app URL configured." });
    }

    // 8. Podcast RSS Config Check
    const hasTitle = !!process.env.PODCAST_TITLE;
    const hasRssUrl = !!process.env.PODCAST_RSS_URL;
    if (!hasTitle || !hasRssUrl) {
      checks.push({ name: "rss_config", status: "fail", message: "RSS podcast metadata config is incomplete." });
    } else {
      checks.push({ name: "rss_config", status: "pass", message: "RSS config present." });
    }

    const passed = !checks.some((c) => c.status === "fail");

    return NextResponse.json(
      {
        ready: passed,
        timestamp: new Date().toISOString(),
        commit: process.env.SOURCE_COMMIT || process.env.GIT_COMMIT_SHA || "unknown",
        checks,
      },
      {
        status: passed ? 200 : 503,
      }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        ready: false,
        error: err?.message || String(err),
      },
      { status: 500 }
    );
  }
}
