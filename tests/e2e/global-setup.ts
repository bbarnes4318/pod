/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any -- e2e bootstrap */
// Playwright global setup: boot a throwaway embedded Postgres on an OS-assigned
// FREE port, apply the schema, seed deterministic data, start the Next app, and
// log the seeded user in (storageState). DB-only — no external LLM/TTS/research/
// payment services.
//
// SAFETY: every resource is tracked in runtime.ts and stopped by PID / by object
// in global-teardown. Nothing is ever killed by image name or by port owner. If
// setup fails halfway, we stop whatever we already started before rethrowing.

import { request, type FullConfig } from "@playwright/test";
import { spawn, execSync } from "child_process";
import fs from "fs";
import path from "path";
const EmbeddedPostgres = require("embedded-postgres").default || require("embedded-postgres");
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { seed, E2E } from "./seed";
import { trackPg, trackNext, stopRuntime, freePort, portInUse, persistRuntimeInfo } from "./runtime";

const APP_PORT = Number(process.env.E2E_APP_PORT) || 3311;
const APP_URL = `http://localhost:${APP_PORT}`;
const AUTH_SECRET = "e2e-playwright-secret-000000000000000000";

/** Throwaway /admin Basic-Auth credentials for the disposable E2E server.
 *  Shared with the admin spec, which sends them via httpCredentials. */
export const E2E_ADMIN = { username: "e2e-admin", password: "e2e-admin-password-000" };
export const STATE_DIR = path.join(process.cwd(), "tests", "e2e", ".auth");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const DB_FILE = path.join(STATE_DIR, "db.json");
export const RUNTIME_FILE = path.join(STATE_DIR, "runtime.json");

/** The calling shell minus anything that could reach a paid provider: API keys
 *  and other credentials, provider base URLs, and any model/provider routing
 *  override. The harness must never call a live LLM, TTS or research service,
 *  even when the developer's shell (or a cloud container) has those set. */
const SENSITIVE_ENV = /(^|_)(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|APIKEY|ACCESS_KEY|CREDENTIALS?)($|_)|^(ANTHROPIC|OPENAI|GOOGLE|GEMINI|NVIDIA|ZAI|FISH|ELEVENLABS|CARTESIA|BOSON|DEEPGRAM|AWS|S3|EPIDEMIC|SMTP)_|^LLM_|_LLM_|(_PROVIDER|_BASE_URL)$/;
function scrubbedShellEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !SENSITIVE_ENV.test(k))) as NodeJS.ProcessEnv;
}

function childEnv(dbUrl: string): NodeJS.ProcessEnv {
  return {
    ...scrubbedShellEnv(),
    // Every model role resolves to the stub; voices default to the stub.
    LLM_ROUTING_PROFILE: "legacy", LLM_ROUTING_PROFILE_LOCK: "1", LLM_PROVIDER: "stub", TTS_PROVIDER: "stub",
    DATABASE_URL: dbUrl,
    AUTH_SECRET, NEXTAUTH_SECRET: AUTH_SECRET,
    REDIS_URL: process.env.REDIS_URL || "redis://localhost:6379",
    NODE_ENV: "development",
    E2E_TEST_MODE: "1",
    TOPIC_MIN_TALKABILITY: "1",
    // /admin uses HTTP Basic Auth against these env vars and FAILS CLOSED when
    // ADMIN_PASSWORD is unset (src/lib/adminBasicAuth.ts), so without them every
    // admin request 401s and no admin spec could run. These are throwaway
    // credentials for this disposable server only — the admin spec sends the
    // same pair via httpCredentials. They deliberately OVERRIDE any developer
    // value so the run is hermetic.
    ADMIN_USERNAME: E2E_ADMIN.username,
    ADMIN_PASSWORD: E2E_ADMIN.password,
    // Feed settings the release gate requires. Throwaway values: without them
    // no seeded episode can ever read "ready to publish". Nothing is fetched.
    PODCAST_TITLE: "E2E Show", PODCAST_DESCRIPTION: "Disposable E2E feed.", PODCAST_LANGUAGE: "en",
    PODCAST_AUTHOR: "E2E", PODCAST_OWNER_NAME: "E2E Owner", PODCAST_OWNER_EMAIL: "owner@example.invalid",
    PODCAST_SITE_URL: "https://example.invalid", PODCAST_RSS_URL: "https://example.invalid/rss.xml",
    PODCAST_IMAGE_URL: "https://example.invalid/cover.png",
  };
}

async function waitForHttp(url: string, timeoutMs: number) {
  const ctx = await request.newContext();
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      try { const r = await ctx.get(url, { timeout: 5000 }); if (r.status() < 500) return; } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error(`Timed out waiting for ${url}`);
  } finally {
    await ctx.dispose();
  }
}

export default async function globalSetup(_config: FullConfig) {
  fs.mkdirSync(STATE_DIR, { recursive: true });

  // The app port must match playwright.config's baseURL, so it stays fixed.
  // FAIL CLEARLY if it's occupied — never kill whatever owns it.
  if (await portInUse(APP_PORT)) {
    throw new Error(
      `E2E app port ${APP_PORT} is already in use. Stop that process, or set E2E_APP_PORT to a free port. ` +
      `(This harness will not kill a process it did not start.)`
    );
  }

  try {
    // Postgres port is internal, so take an OS-assigned free one — no clashes.
    const pgPort = await freePort();
    const dbUrl = `postgresql://postgres:postgres@localhost:${pgPort}/e2e`;
    const tmpRoot = fs.mkdtempSync(path.join(require("os").tmpdir(), "pod-e2e-pg-"));
    // mkdtemp is always 0700. As root (cloud containers, CI images) embedded-postgres
    // runs initdb as an unprivileged `postgres` user, which then cannot traverse
    // or create inside a root-only directory and fails with "Permission denied". Opening the
    // throwaway parent is harmless: the data directory inside keeps its own 0700.
    if (process.getuid?.() === 0) fs.chmodSync(tmpRoot, 0o777);
    const dataDir = path.join(tmpRoot, "data");

    const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: "postgres", password: "postgres", port: pgPort, persistent: false });
    await pg.initialise();
    await pg.start();
    trackPg(pg, path.dirname(dataDir), dataDir); // track immediately so failures below still clean up
    // Durable record: Playwright loads globalSetup/globalTeardown in separate
    // module registries, so teardown may not see the in-memory handles.
    persistRuntimeInfo(RUNTIME_FILE, { pgDataDir: dataDir, tmpRoot: path.dirname(dataDir) });
    await pg.createDatabase("e2e");

    execSync("npx prisma db push --skip-generate --accept-data-loss", { env: childEnv(dbUrl), stdio: "ignore" });

    const prisma = new PrismaClient({ datasourceUrl: dbUrl } as any);
    await prisma.$connect();
    await seed(prisma, bcrypt);
    await prisma.$disconnect();

    // Share the DB URL with the specs so they can assert against real rows.
    fs.writeFileSync(DB_FILE, JSON.stringify({ dbUrl, appPort: APP_PORT }));

    // Start the app. POSIX: detached => own process group (killable as a group).
    // Windows: shell pid + taskkill /T kills the tree. Either way: BY PID only.
    const logFd = fs.openSync(path.join(STATE_DIR, "next.log"), "w");
    const next = spawn("npx", ["next", "dev", "-p", String(APP_PORT)], {
      env: childEnv(dbUrl),
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", logFd, logFd],
    });
    trackNext(next);
    // Record whether nextPid leads its own POSIX process group, so the durable
    // fallback can signal the GROUP (killing npx/node/next descendants) rather
    // than only the spawned shell.
    persistRuntimeInfo(RUNTIME_FILE, {
      nextPid: next.pid,
      nextProcessGroup: process.platform !== "win32",
      pgDataDir: dataDir,
      tmpRoot: path.dirname(dataDir),
    });

    await waitForHttp(`${APP_URL}/app/login`, 180000);
    await waitForHttp(`${APP_URL}/api/auth/csrf`, 120000);

    // Real Credentials login → storageState.
    const ctx = await request.newContext({ baseURL: APP_URL, timeout: 120000 });
    const csrf = await (await ctx.get("/api/auth/csrf")).json();
    const res = await ctx.post("/api/auth/callback/credentials", {
      form: { csrfToken: csrf.csrfToken, email: E2E.userA.email, password: E2E.userA.password, callbackUrl: `${APP_URL}/studio/create`, json: "true" },
      maxRedirects: 5,
    });
    if (res.status() >= 400) throw new Error(`Credentials login failed: HTTP ${res.status()}`);
    await ctx.storageState({ path: STATE_FILE });
    await ctx.dispose();

    const check = await request.newContext({ baseURL: APP_URL, storageState: STATE_FILE, timeout: 120000 });
    const studio = await check.get("/studio/create");
    await check.dispose();
    if (studio.status() >= 400) throw new Error(`Authenticated /studio/create returned HTTP ${studio.status()}`);
  } catch (err) {
    // Partial setup: stop exactly what we started, then surface the failure.
    await stopRuntime();
    throw err;
  }
}
