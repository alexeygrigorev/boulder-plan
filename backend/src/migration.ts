import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction, upsertItem, type BoulderItem } from "./postgres.ts";
import { assertReplayableItem, DynamoItemError } from "./dynamo-item.ts";

export class MigrationError extends Error {}

interface JournalEntry {
  seq: string;
  document: BoulderItem;
}

export interface RollbackBundle {
  version: 1;
  baselineSha256: string;
  finalSha256: string;
  changes: JournalEntry[];
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSnapshot(raw: unknown): BoulderItem[] {
  if (!Array.isArray(raw)) throw new MigrationError("Snapshot must be an array of DynamoDB document items");
  const keys = new Set<string>();
  for (const item of raw) {
    if (!object(item) || typeof item.pk !== "string" || keys.has(item.pk)) {
      throw new MigrationError("Snapshot item is missing its unique partition key");
    }
    const valid = item.pk === "routes#v1"
      ? object(item.doc) && item.doc.version === 1
      : /^day#\d{4}-\d{2}-\d{2}$/.test(item.pk) && item.date === item.pk.slice(4) &&
        item.checks !== null && typeof item.checks === "object";
    if (!valid) throw new MigrationError("Snapshot contains an unsupported Boulder item");
    try {
      assertReplayableItem(item);
    } catch (error) {
      if (error instanceof DynamoItemError) throw new MigrationError(error.message);
      throw error;
    }
    keys.add(item.pk);
  }
  return raw as BoulderItem[];
}

export function snapshotDigest(items: BoulderItem[]): string {
  const ordered = [...items].sort((a, b) => a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0);
  const canonical = JSON.stringify(ordered, (_key, value: unknown) =>
    object(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

async function lockState(client: PoolClient) {
  const { rows } = await client.query<{ fenced: boolean; baseline_sha256: string | null }>(
    "SELECT fenced, baseline_sha256 FROM boulder.migration WHERE singleton FOR UPDATE",
  );
  const state = rows[0];
  if (!state) throw new MigrationError("Initialize the Boulder schema first");
  return state;
}

async function readItems(client: PoolClient): Promise<BoulderItem[]> {
  const { rows } = await client.query<{ document: BoulderItem }>("SELECT document FROM boulder.items");
  return rows.map(({ document }) => document);
}

export async function importSnapshot(pool: Pool, raw: unknown): Promise<number> {
  const items = parseSnapshot(raw);
  const digest = snapshotDigest(items);
  return transaction(pool, async (client) => {
    const state = await lockState(client);
    if (!state.fenced) throw new MigrationError("Fence writes before importing");
    if (state.baseline_sha256 === digest &&
        snapshotDigest(await readItems(client)) === digest) return items.length;
    const { rows } = await client.query<{ populated: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM boulder.items) AS populated",
    );
    if (state.baseline_sha256 || rows[0]?.populated) {
      throw new MigrationError("Import requires a fresh target or an identical baseline retry");
    }
    for (const item of items) await upsertItem(client, item);
    await client.query("UPDATE boulder.migration SET baseline_sha256 = $1 WHERE singleton", [digest]);
    return items.length;
  });
}

export async function setWriteFence(pool: Pool, fenced: boolean): Promise<void> {
  await transaction(pool, async (client) => {
    const state = await lockState(client);
    if (!fenced && !state.baseline_sha256) throw new MigrationError("Import a baseline before opening writes");
    await client.query("UPDATE boulder.migration SET fenced = $1 WHERE singleton", [fenced]);
  });
}

export async function exportRollback(pool: Pool): Promise<RollbackBundle> {
  return transaction(pool, async (client) => {
    const state = await lockState(client);
    if (!state.fenced || !state.baseline_sha256) throw new MigrationError("Fence an imported target before export");
    const { rows: changes } = await client.query<JournalEntry>(
      "SELECT seq::text, document FROM boulder.write_journal ORDER BY seq",
    );
    // Databases created before the replay guard may contain non-replayable data.
    for (const change of changes) parseSnapshot([change.document]);
    return {
      version: 1,
      baselineSha256: state.baseline_sha256,
      finalSha256: snapshotDigest(parseSnapshot(await readItems(client))),
      changes,
    };
  });
}

// Reconcile into an offline DynamoDB-shaped snapshot. The input baseline remains intact.
export function replayRollback(baseline: unknown, bundle: unknown): BoulderItem[] {
  const items = parseSnapshot(baseline);
  if (!object(bundle) || bundle.version !== 1 || !Array.isArray(bundle.changes) ||
      typeof bundle.baselineSha256 !== "string" || typeof bundle.finalSha256 !== "string") {
    throw new MigrationError("Invalid rollback bundle");
  }
  const digest = snapshotDigest(items);
  if (digest !== bundle.baselineSha256 && digest !== bundle.finalSha256) {
    throw new MigrationError("Source snapshot does not match the rollback baseline or final state");
  }
  const reconciled = new Map(items.map((item) => [item.pk, item]));
  let previous = 0n;
  for (const change of bundle.changes) {
    if (!object(change) || typeof change.seq !== "string" || !/^\d+$/.test(change.seq)) {
      throw new MigrationError("Invalid rollback journal entry");
    }
    const seq = BigInt(change.seq);
    if (seq <= previous) throw new MigrationError("Rollback journal is out of order");
    previous = seq;
    const [item] = parseSnapshot([change.document]);
    reconciled.set(item.pk, item);
  }
  const result = [...reconciled.values()];
  if (snapshotDigest(result) !== bundle.finalSha256) throw new MigrationError("Rollback snapshot failed reconciliation");
  return result;
}
