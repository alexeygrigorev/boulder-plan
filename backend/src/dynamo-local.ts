import { isDeepStrictEqual } from "node:util";
import { DynamoDBClient, DescribeTableCommand, ScanCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { losslessDynamoNumber } from "./dynamo-item.ts";
import { MigrationError, parseSnapshot, replayRollback, snapshotDigest, type RollbackBundle } from "./migration.ts";
import type { BoulderItem } from "./postgres.ts";

function localEndpoint(raw: string): string {
  // A literal loopback URL and a dedicated port are required before any client is created.
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/?$/.test(raw)) {
    throw new MigrationError("Set BOULDER_DYNAMO_LOCAL_ENDPOINT to an explicit HTTP loopback port");
  }
  const port = Number(/:(\d+)\/?$/.exec(raw)?.[1]);
  if (port < 1 || port > 65_535) throw new MigrationError("Invalid local DynamoDB port");
  return raw;
}

// Never use the SDK default endpoint, region or credential provider chain.
export function createLocalDynamoClient(endpoint: string): DynamoDBClient {
  return new DynamoDBClient({
    endpoint: localEndpoint(endpoint),
    region: "us-east-1",
    credentials: { accessKeyId: "BoulderLocal", secretAccessKey: "BoulderLocal" },
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 2_000, requestTimeout: 8_000, throwOnRequestTimeout: true },
  });
}

function decodeMap(fields: Record<string, AttributeValue>, depth: number): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, decode(value, depth + 1)]));
}

function decode(value: AttributeValue, depth: number): unknown {
  if (value.S !== undefined) return value.S;
  if (value.N !== undefined) return losslessDynamoNumber(value.N);
  if (value.BOOL !== undefined) return value.BOOL;
  if (value.NULL === true) return null;
  if (depth <= 32 && value.M !== undefined) return decodeMap(value.M, depth);
  if (depth <= 32 && value.L !== undefined) return value.L.map((child) => decode(child, depth + 1));
  throw new MigrationError("Source contains a DynamoDB type or depth outside the Boulder JSON contract");
}

function sameItem(left: BoulderItem | undefined, right: BoulderItem | undefined): boolean {
  return left === undefined || right === undefined ? left === right : snapshotDigest([left]) === snapshotDigest([right]);
}

function guardedUpdate(table: string, before: BoulderItem, after: BoulderItem): UpdateCommand {
  const names: Record<string, string> = { "#pk": "pk" };
  const values: Record<string, unknown> = {};
  const conditions = ["attribute_exists(#pk)"];
  const set: string[] = [];
  const remove: string[] = [];

  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  fields.delete("pk");
  for (const [index, field] of [...fields].entries()) {
    const name = `#f${index}`;
    names[name] = field;
    if (Object.hasOwn(before, field)) {
      const expected = `:old${index}`;
      values[expected] = before[field];
      conditions.push(`${name} = ${expected}`);
    } else {
      conditions.push(`attribute_not_exists(${name})`);
    }
    if (!Object.hasOwn(after, field)) {
      remove.push(name);
    } else if (!isDeepStrictEqual(before[field], after[field])) {
      const replacement = `:new${index}`;
      values[replacement] = after[field];
      set.push(`${name} = ${replacement}`);
    }
  }

  const ConditionExpression = conditions.join(" AND ");
  const UpdateExpression = [
    ...(set.length ? [`SET ${set.join(", ")}`] : []),
    ...(remove.length ? [`REMOVE ${remove.join(", ")}`] : []),
  ].join(" ");
  if (ConditionExpression.length > 4096 || UpdateExpression.length > 4096) {
    throw new MigrationError("Item has too many attributes for a guarded local rollback update");
  }
  return new UpdateCommand({
    TableName: table, Key: { pk: after.pk }, ConditionExpression, UpdateExpression,
    ExpressionAttributeNames: names, ExpressionAttributeValues: values, ReturnValues: "ALL_NEW",
  });
}

export class LocalDynamo {
  private readonly client: DynamoDBClient;
  private readonly documents: DynamoDBDocumentClient;
  private readonly table: string;

  constructor(endpoint: string, table: string) {
    if (!/^[a-zA-Z0-9_.-]{3,255}$/.test(table)) throw new MigrationError("Invalid local DynamoDB table name");
    this.client = createLocalDynamoClient(endpoint);
    this.documents = DynamoDBDocumentClient.from(this.client, { unmarshallOptions: { wrapNumbers: losslessDynamoNumber } });
    this.table = table;
  }

  close(): void {
    this.client.destroy();
  }

  async scan(signal?: AbortSignal, pageSize?: number): Promise<BoulderItem[]> {
    const options = { abortSignal: signal };
    const { Table } = await this.client.send(new DescribeTableCommand({ TableName: this.table }), options);
    if (Table?.TableStatus !== "ACTIVE" || Table.KeySchema?.length !== 1 ||
        Table.KeySchema[0].AttributeName !== "pk" || Table.KeySchema[0].KeyType !== "HASH" ||
        Table.AttributeDefinitions?.length !== 1 || Table.AttributeDefinitions[0].AttributeName !== "pk" ||
        Table.AttributeDefinitions[0].AttributeType !== "S" ||
        Table.LocalSecondaryIndexes?.length || Table.GlobalSecondaryIndexes?.length) {
      throw new MigrationError("Local DynamoDB table does not match the Boulder partition key schema");
    }
    const items: unknown[] = [];
    let cursor: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.client.send(new ScanCommand({
        TableName: this.table, ConsistentRead: true, ExclusiveStartKey: cursor, Limit: pageSize,
      }), options);
      for (const item of page.Items ?? []) items.push(decodeMap(item, 0));
      cursor = page.LastEvaluatedKey;
    } while (cursor && Object.keys(cursor).length);
    return parseSnapshot(items);
  }

  async applyRollback(
    original: unknown,
    rawBundle: unknown,
    { signal, onApplied }: { signal?: AbortSignal; onApplied?: () => void | Promise<void> } = {},
  ): Promise<{ applied: number; count: number }> {
    const baseline = parseSnapshot(original);
    const final = replayRollback(baseline, rawBundle);
    const bundle = rawBundle as RollbackBundle; // replayRollback validates the bundle before use.
    if (snapshotDigest(baseline) !== bundle.baselineSha256) {
      throw new MigrationError("Reverse apply requires the original baseline snapshot");
    }
    const expected = new Map(baseline.map((item) => [item.pk, item]));
    const desired = new Map(final.map((item) => [item.pk, item]));
    const observed = new Map((await this.scan(signal)).map((item) => [item.pk, item]));

    // A prior interrupted attempt can leave any key at its baseline or final image.
    for (const pk of new Set([...desired.keys(), ...observed.keys()])) {
      const current = observed.get(pk);
      if (!sameItem(expected.get(pk), current) && !sameItem(desired.get(pk), current)) {
        throw new MigrationError("Local DynamoDB rollback conflict before apply");
      }
    }

    // Prepare all mutations before any write, including expression size checks.
    const writes = final.flatMap((item) => {
      const current = observed.get(item.pk);
      if (sameItem(current, item)) return [];
      const command = current ? guardedUpdate(this.table, current, item) : new PutCommand({
        TableName: this.table, Item: item, ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk" },
      });
      return [{ item, command }];
    });
    let applied = 0;
    for (const { item, command } of writes) {
      signal?.throwIfAborted();
      try {
        if (command instanceof UpdateCommand) {
          const result = await this.documents.send(command, { abortSignal: signal });
          if (!sameItem(parseSnapshot([result.Attributes])[0], item)) {
            throw new MigrationError("Local DynamoDB rollback conflict after guarded update");
          }
        } else {
          await this.documents.send(command, { abortSignal: signal });
        }
      } catch (error) {
        if (error instanceof Error && error.name === "ConditionalCheckFailedException") {
          throw new MigrationError("Local DynamoDB rollback conflict during apply");
        }
        throw error;
      }
      applied++;
      await onApplied?.();
    }
    signal?.throwIfAborted();
    const readback = await this.scan(signal);
    if (snapshotDigest(readback) !== bundle.finalSha256) {
      throw new MigrationError("Local DynamoDB full readback differs from the fenced Postgres digest");
    }
    return { applied, count: readback.length };
  }
}
