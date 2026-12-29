import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium, expect, type Browser } from "@playwright/test";
import { issueSessionToken } from "../src/jwt.ts";
import { exportRollback, replayRollback, snapshotDigest } from "../src/migration.ts";
import { createPool, journalWrite, withWrite } from "../src/postgres.ts";
import { createManualRoute } from "../src/routeApi.ts";
import { seedDoc } from "../src/routeStore.ts";
import { codeChallenge, fixtureAccount, fixtureSubject, startAuthFixture } from "./auth.ts";

const exec = promisify(execFile);
const session = process.env.BOULDER_AGENT_SESSION ?? `boulder-local-${process.pid}`;
const dbName = `boulder-rehearsal-pg-${process.pid}`;
const image = process.env.BOULDER_HTTP_IMAGE ?? "boulder-rehearsal:local";
const pgImage = process.env.BOULDER_PG_IMAGE ?? "postgres:16-alpine";
const date = "2026-09-07";
const secondDate = "2026-09-08";

async function docker(args: string[], env = process.env): Promise<string> {
  const { stdout } = await exec("docker", args, { env });
  return stdout.trim();
}

async function freePort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

async function waitFor(probe: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (await probe().catch(() => false)) return;
    await delay(250);
  }
  throw new Error("Local rehearsal service did not become available");
}

async function stop(name: string): Promise<void> {
  // A failed start may already have removed the container via --rm.
  const containerId = () => docker([
    "ps", "-aq", "--filter", `name=^${name}$`, "--filter", `label=agent.session=${session}`,
  ]);
  const id = await containerId();
  if (id) await docker(["stop", "-t", "5", id]);
  await waitFor(async () => (await containerId()) === "");
}

async function startApp(name: string, env: NodeJS.ProcessEnv): Promise<void> {
  const envArgs = Object.keys(env).flatMap((key) => ["--env", key]);
  await docker([
    "run", "--rm", "--detach", "--pull=never", "--network=host", "--name", name,
    "--label", `agent.session=${session}`, ...envArgs, image,
  ], { ...process.env, ...env });
}

test("Boulder SQL migration, authenticated save/resume, and fenced rollback", { timeout: 120_000 }, async (t) => {
  await mkdir(".tmp", { recursive: true });
  const dir = await mkdtemp(".tmp/postgres-rehearsal-");
  const appName = `boulder-rehearsal-http-${process.pid}`;
  let browser: Browser | undefined;
  let closeClients: () => Promise<unknown> = async () => {};
  t.after(async () => {
    try {
      await closeClients();
    } finally {
      try {
        await stop(appName);
      } finally {
        await stop(dbName);
      }
    }
  });

  await docker([
    "run", "--rm", "--detach", "--pull=never", "--name", dbName,
    "--label", `agent.session=${session}`, "--publish", "127.0.0.1::5432",
    "--tmpfs", "/var/lib/postgresql/data",
    "--env", "POSTGRES_HOST_AUTH_METHOD=trust", "--env", "POSTGRES_USER=rehearsal",
    "--env", "POSTGRES_DB=boulder", pgImage,
  ]);
  const host = await docker(["port", dbName, "5432/tcp"]);
  assert.match(host, /^127\.0\.0\.1:\d+$/);
  const dbUrl = `postgresql://rehearsal@${host}/boulder`;
  const pool = createPool(dbUrl);
  const emptyUrl = `postgresql://rehearsal@${host}/empty_baseline`;
  const emptyPool = createPool(emptyUrl);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const auth = await startAuthFixture(origin);
  closeClients = () => Promise.all([browser?.close(), pool.end(), emptyPool.end(), auth.close()]);

  const jwtSecret = randomBytes(48).toString("base64url");
  const appEnv = {
    ...auth.env, JWT_SECRET: jwtSecret, DATABASE_URL: dbUrl,
    HOST: "127.0.0.1", PORT: String(port), BETA7_OFF: "1",
  };
  const existingSession = issueSessionToken(fixtureSubject, fixtureAccount, jwtSecret);

  async function cli(args: string[], databaseUrl = dbUrl): Promise<string> {
    const { stdout } = await exec(process.execPath, ["backend/dist/src/migrate.js", ...args], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
    });
    return stdout.trim();
  }

  type HttpOptions = { method?: string; body?: unknown; token?: string | null };
  async function http(path: string, status: number, options: HttpOptions = {}) {
    const { method = "GET", body, token = existingSession } = options;
    const response = await fetch(origin + path, {
      method,
      signal: AbortSignal.timeout(8_000),
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    return response.json();
  }

  await waitFor(async () => (await pool.query("SELECT 1")).rowCount === 1);
  await pool.query("CREATE DATABASE empty_baseline");
  const emptyFile = join(dir, "empty.json");
  await writeFile(emptyFile, "[]", { mode: 0o600 });
  await t.test("schema creation and empty-source baseline", async () => {
    await cli(["init"], emptyUrl);
    await cli(["init"], emptyUrl);
    await assert.rejects(cli(["open"], emptyUrl), /Import a baseline before opening writes/);
    assert.equal(await cli(["import", emptyFile], emptyUrl), "Imported 0 items");
    await cli(["open"], emptyUrl);
    await assert.rejects(exportRollback(emptyPool), /Fence an imported target/);
    await cli(["fence"], emptyUrl);
    const bundle = await exportRollback(emptyPool);
    assert.deepEqual(replayRollback([], bundle), []);
  });

  const legacy = { pk: `day#${date}`, date, checks: { b01: true }, note: "synthetic baseline",
    extra: { retained: true, text: "legacy\0value" }, updatedAt: "2026-09-08T10:00:00.000Z" };
  const routes = seedDoc();
  routes.routes = [];
  const routeId = createManualRoute(routes, {
    gymId: "gym_manual", name: "Synthetic route", sector: null, gradeRaw: "6A",
    styles: [], setter: null, holdDescription: null,
  }, "2026-09-08T10:00:00.000Z").id;
  const baseline = [{ pk: "routes#v1", doc: routes }, legacy];
  const baselineFile = join(dir, "baseline.json");
  await writeFile(baselineFile, JSON.stringify(baseline), { mode: 0o600 });

  await t.test("import and startup remain fenced until opened", async () => {
    await cli(["init"]);
    await startApp(appName, appEnv);
    await waitFor(async () => (await fetch(origin + "/api/health")).ok);
    await http("/readyz", 503, { token: null });
    await assert.rejects(cli(["init"], "postgresql://rehearsal@example.invalid:5432/boulder"),
      /explicit loopback DATABASE_URL/);
    const badSnapshot = join(dir, "duplicate.json");
    await writeFile(badSnapshot, JSON.stringify([legacy, legacy]), { mode: 0o600 });
    await assert.rejects(cli(["import", badSnapshot]), /unique partition key/);
    assert.equal(await cli(["import", baselineFile]), "Imported 2 items");
    assert.equal(await cli(["import", baselineFile]), "Imported 2 items");
    await http("/readyz", 200, { token: null });
    const flags = await http("/api/auth/config", 200, { token: null });
    assert.deepEqual(flags, { enabled: true, base_url: auth.env.AUTH_BASE_URL, client_id: auth.env.AUTH_CLIENT_ID,
      callback_url: auth.env.AUTH_CALLBACK_URL, logout_url: auth.env.AUTH_LOGOUT_URL });
    await http("/api/progress", 401, { token: null });
    await http(`/api/progress?date=${date}`, 401, { token: "invalid-token" });
    assert.deepEqual(await http(`/api/progress?date=${date}`, 200), legacy);
    await http("/api/progress", 503, { method: "PUT", body: { date, checks: {} } });
    await cli(["open"]);
    const spa = await fetch(origin + "/auth/callback");
    assert.equal(spa.status, 200);
    assert.match(spa.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(spa.headers.get("cache-control"), "no-store, must-revalidate");
    assert.match((await fetch(origin + "/manifest.webmanifest")).headers.get("content-type") ?? "",
      /application\/manifest\+json/);
  });

  await t.test("Cognito-compatible code exchange and session continuity", async () => {
    const verifier = "synthetic-pkce-verifier-for-the-local-rehearsal";
    const nonce = "synthetic-nonce";
    const challenge = codeChallenge(verifier);
    const exchange = (code: string, status: number, n = nonce, v = verifier) => http("/api/auth/callback", status, {
      method: "POST", token: null, body: { code, code_verifier: v, nonce: n },
    });
    await exchange(auth.grant(challenge, nonce), 401, nonce, "wrong-verifier");
    await exchange(auth.grant(challenge, nonce), 401, "wrong-nonce");
    for (const claims of [
      { iss: "invalid-issuer" }, { aud: "invalid-audience" }, { email_verified: false }, { exp: 1 }, { token_use: "access" },
    ]) {
      await exchange(auth.grant(challenge, nonce, claims), 401);
    }
    const code = auth.grant(challenge, nonce);
    const signedIn = await exchange(code, 200);
    assert.equal((await http("/api/auth/me", 200, { token: signedIn.access })).email, fixtureAccount);
    await exchange(code, 401);
    assert.equal((await http("/api/auth/me", 200)).email, fixtureAccount);
  });

  async function browserSignIn(context: Awaited<ReturnType<Browser["newContext"]>>) {
    await context.route("**/*", (request) => {
      const url = new URL(request.request().url());
      return [origin, auth.env.AUTH_BASE_URL].includes(url.origin) ? request.continue() : request.abort();
    });
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole("button", { name: /Google/ }).click();
    await page.waitForFunction(() => Boolean(localStorage.getItem("bp:token")));
    return page;
  }

  await t.test("browser saves checks, metrics and notes, then resumes after container restart", async () => {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
    browser = await chromium.launch(executablePath ? { executablePath } : {});
    const first = await browser.newContext();
    const page = await browserSignIn(first);
    await page.goto(origin + `/?date=${secondDate}`);
    await page.locator("#session-start").click();
    await page.locator('[data-check="b01"]').click();
    await page.getByLabel("Плечо", { exact: true }).selectOption("3");
    const request = page.waitForResponse((response) =>
      response.url() === origin + "/api/progress" && response.request().method() === "PUT" &&
      response.request().postDataJSON().note === "synthetic browser save",
    );
    await page.locator("#note").fill("synthetic browser save");
    assert.equal((await request).status(), 200);
    await first.close();
    await stop(appName);
    await startApp(appName, appEnv);
    await waitFor(async () => (await fetch(origin + "/readyz")).ok);
    const second = await browser.newContext();
    const resumed = await browserSignIn(second);
    await resumed.goto(origin + `/?date=${secondDate}`);
    await expect(resumed.locator("#note")).toHaveValue("synthetic browser save");
    await expect(resumed.locator('[data-check="b01"]')).toHaveAttribute("aria-pressed", "true");
    await expect(resumed.getByLabel("Плечо", { exact: true })).toHaveValue("3");
    const logout = resumed.waitForResponse((response) =>
      new URL(response.url()).pathname === "/logout" && response.url().startsWith(auth.env.AUTH_BASE_URL),
    );
    await resumed.locator("#logout").click();
    assert.equal((await logout).status(), 302);
    await expect(resumed.getByRole("button", { name: /Google/ })).toBeVisible();
    await second.close();
    assert.equal((await http("/api/auth/me", 200)).email, fixtureAccount);
    const activity = await http(`/api/activity?from=${date}&to=${secondDate}`, 200);
    assert.equal(activity.days.length, 2);
    assert.equal(activity.days[1].done, 1);
  });

  await t.test("concurrent route writes and SQL rollback", async () => {
    await Promise.all([0, 1].map((i) => http("/api/route/attempts", 201, {
      method: "POST", body: { routeId, clientAttemptId: `fixture-attempt-${i}`, result: "FAILED" },
    })));
    const retry = await http("/api/route/attempts", 200, {
      method: "POST", body: { routeId, clientAttemptId: "fixture-attempt-0", result: "FAILED" },
    });
    assert.ok(retry.id);
    const saved = await http(`/api/route?id=${routeId}`, 200);
    assert.equal(saved.attempts.length, 2);
    assert.equal(saved.personalState.totalAttempts, 2);
    await assert.rejects(withWrite(pool, async (client) => {
      await journalWrite(client, { pk: "day#2026-09-10", date: "2026-09-10", checks: {} });
      throw new Error("synthetic transaction failure");
    }), /synthetic transaction failure/);
    assert.deepEqual(await http("/api/progress?date=2026-09-10", 200), {
      date: "2026-09-10", checks: {}, note: "",
    });
  });

  await t.test("drain fence and reverse replay reconcile full snapshots", async () => {
    const written = { pk: `day#${date}`, date, checks: { b01: false }, note: "synthetic post-cutover edit" };
    const begun = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const running = withWrite(pool, async (client) => {
      await journalWrite(client, written);
      begun.resolve();
      await release.promise;
    });
    let fence: Promise<string> | undefined;
    try {
      await Promise.race([begun.promise, running]);
      fence = cli(["fence"]);
      const blocker = "locktype = 'transactionid' AND NOT granted";
      await waitFor(async () => {
        const { rows } = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE ${blocker}) AS waiting`);
        return rows[0].waiting === true;
      });
    } finally {
      release.resolve();
      await running;
      await fence;
    }
    await http("/api/progress", 503, { method: "PUT", body: { date, checks: {} } });
    await http("/api/route/timer/start", 503, { method: "POST", body: { routeId, workoutDate: date } });
    assert.deepEqual(await http(`/api/progress?date=${date}`, 200), written);
    const bundleFile = join(dir, "rollback.json");
    const resultFile = join(dir, "reconciled.json");
    await cli(["export-rollback", bundleFile]);
    assert.equal(await cli(["replay", baselineFile, bundleFile, resultFile]), "Reconciled 3 items");
    const bundle = await exportRollback(pool);
    const result = JSON.parse(await readFile(resultFile, "utf8"));
    assert.equal(snapshotDigest(result), bundle.finalSha256);
    assert.deepEqual(replayRollback(result, bundle), result);
    assert.ok(bundle.changes.every(({ document }) => document.pk !== "day#2026-09-10"));
    assert.deepEqual(result.find(({ pk }: { pk: string }) => pk === written.pk), written);
    const reverseRoutes = result.find(({ pk }: { pk: string }) => pk === "routes#v1");
    assert.equal(reverseRoutes.doc.attempts.length, 2);
    assert.throws(() => replayRollback([], bundle), /does not match/);
    assert.throws(() => replayRollback(baseline, { ...bundle, changes: [...bundle.changes].reverse() }),
      /out of order/);
    assert.throws(() => replayRollback(baseline, { ...bundle, changes: bundle.changes.slice(0, -1) }),
      /failed reconciliation/);
  });
});
