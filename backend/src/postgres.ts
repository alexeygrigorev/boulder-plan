import pg from "pg";
import type { PoolClient } from "pg";
import { assertReplayableItem } from "./dynamo-item.ts";

export type BoulderItem = { pk: string } & Record<string, unknown>;
export type Database = pg.Pool | PoolClient;

const { Pool } = pg;
let sharedPool: { url: string; pool: pg.Pool } | undefined;

export function createPool(connectionString: string): pg.Pool {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 20_000 });
  pool.on("error", () => console.error("Boulder Postgres idle connection failed"));
  return pool;
}

export function postgres(url: string): pg.Pool {
  sharedPool ??= { url, pool: createPool(url) };
  if (sharedPool.url !== url) throw new Error("Cannot change database configuration after startup");
  return sharedPool.pool;
}

export async function closePostgres(): Promise<void> {
  const current = sharedPool;
  sharedPool = undefined;
  await current?.pool.end();
}

export async function transaction<T>(pool: pg.Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

export class WritesFencedError extends Error {}

export async function withWrite<T>(
  pool: pg.Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ fenced: boolean }>(
      "SELECT fenced FROM boulder.migration WHERE singleton FOR SHARE",
    );
    if (rows[0]?.fenced !== false) throw new WritesFencedError("Progress writes are temporarily paused");
    return work(client);
  });
}

export async function getItem(db: Database, pk: string): Promise<BoulderItem | null> {
  const { rows } = await db.query<{ document: BoulderItem }>(
    "SELECT document FROM boulder.items WHERE pk = $1", [pk],
  );
  return rows[0]?.document ?? null;
}

export async function upsertItem(db: PoolClient, item: BoulderItem): Promise<void> {
  assertReplayableItem(item);
  await db.query(
    `INSERT INTO boulder.items (pk, document) VALUES ($1, $2)
     ON CONFLICT (pk) DO UPDATE SET document = EXCLUDED.document`,
    [item.pk, JSON.stringify(item)],
  );
}

export async function journalWrite(db: PoolClient, item: BoulderItem): Promise<void> {
  await upsertItem(db, item);
  await db.query(
    "INSERT INTO boulder.write_journal (pk, document) VALUES ($1, $2)",
    [item.pk, JSON.stringify(item)],
  );
}
