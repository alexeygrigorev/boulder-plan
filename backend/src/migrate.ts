import { readFile, writeFile } from "node:fs/promises";
import {
  exportRollback, importSnapshot, MigrationError, replayRollback, setWriteFence,
} from "./migration.ts";
import { createPool, transaction } from "./postgres.ts";
import { LocalDynamo } from "./dynamo-local.ts";
import { DynamoItemError } from "./dynamo-item.ts";

function localDatabaseUrl(): string {
  let url: URL;
  try {
    url = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    throw new MigrationError("Set DATABASE_URL to a disposable local Postgres database");
  }
  if (!["postgresql:", "postgres:"].includes(url.protocol) ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.port || url.search || url.hash) {
    throw new MigrationError("Use an explicit loopback DATABASE_URL and port without URL options");
  }
  return url.href;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

async function run([command, ...args]: string[]): Promise<void> {
  const argCount = new Map([
    ["init", 0], ["import", 1], ["open", 0], ["fence", 0], ["export-rollback", 1],
    ["replay", 3], ["scan-source", 1], ["apply-rollback", 2],
  ]);
  if (!command || argCount.get(command) !== args.length) {
    throw new MigrationError(
      "Usage: migrate init | scan-source SNAPSHOT | import SNAPSHOT | open | fence | export-rollback BUNDLE | " +
      "replay SNAPSHOT BUNDLE OUTPUT | apply-rollback SNAPSHOT BUNDLE",
    );
  }
  if (command === "replay") {
    const result = replayRollback(await readJson(args[0]), await readJson(args[1]));
    await writeJson(args[2], result);
    console.log(`Reconciled ${result.length} items`);
    return;
  }
  if (command === "scan-source" || command === "apply-rollback") {
    const source = new LocalDynamo(
      process.env.BOULDER_DYNAMO_LOCAL_ENDPOINT ?? "", process.env.BOULDER_DYNAMO_LOCAL_TABLE ?? "boulder-rehearsal",
    );
    try {
      if (command === "scan-source") {
        const items = await source.scan();
        await writeJson(args[0], items);
        console.log(`Scanned ${items.length} items`);
      } else {
        const result = await source.applyRollback(await readJson(args[0]), await readJson(args[1]));
        console.log(`Applied ${result.applied} items and verified ${result.count} by full readback`);
      }
    } finally {
      source.close();
    }
    return;
  }
  const pool = createPool(localDatabaseUrl());
  try {
    if (command === "init") {
      const sql = await readFile(new URL("../../sql/001-boulder.sql", import.meta.url), "utf8");
      await transaction(pool, async (client) => { await client.query(sql); });
      console.log("Boulder schema initialized");
    } else if (command === "import") {
      console.log(`Imported ${await importSnapshot(pool, await readJson(args[0]))} items`);
    } else if (command === "open" || command === "fence") {
      await setWriteFence(pool, command === "fence");
      console.log(command === "fence" ? "Writes fenced" : "Writes open");
    } else if (command === "export-rollback") {
      const bundle = await exportRollback(pool);
      await writeJson(args[0], bundle);
      console.log(`Exported ${bundle.changes.length} journal entries`);
    }
  } finally {
    await pool.end();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof MigrationError || error instanceof DynamoItemError ? error.message : "Migration command failed");
  process.exitCode = 1;
}
