export const DYNAMO_ITEM_LIMIT = 400 * 1024;

export class DynamoItemError extends Error {
  readonly status: 400 | 413;

  constructor(message: string, status: 400 | 413 = 400) {
    super(message);
    this.status = status;
  }
}

function unsupported(): never {
  throw new DynamoItemError("Item contains a value that cannot be replayed to DynamoDB");
}

function utf8Size(value: string): number {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.toString("utf8") !== value) unsupported();
  return bytes.length;
}

function safeNumber(value: number): boolean {
  const magnitude = Math.abs(value);
  return Number.isFinite(value) && magnitude <= Number.MAX_SAFE_INTEGER &&
    (value === 0 || magnitude >= 1e-130);
}

// Compare decimal values before converting a source attribute to a JS number.
function normalizedDecimal(value: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match) return unsupported();
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const significant = (whole + fraction).replace(/^0+/, "");
  const digits = significant.replace(/0+$/, "");
  if (!digits) return "0";
  return `${sign}${digits}e${Number(exponent) - fraction.length + significant.length - digits.length}`;
}

export function losslessDynamoNumber(raw: string): number {
  const value = Number(raw);
  if (!safeNumber(value) || normalizedDecimal(raw) !== normalizedDecimal(String(value))) unsupported();
  return value;
}

function checkLimit(size: number): number {
  if (size > DYNAMO_ITEM_LIMIT) throw new DynamoItemError("Item exceeds the DynamoDB 400 KiB replay limit", 413);
  return size;
}

function valueSize(value: unknown, depth: number): number {
  if (value === null || typeof value === "boolean") return 1;
  if (typeof value === "string") return checkLimit(utf8Size(value));
  if (typeof value === "number") {
    if (!safeNumber(value)) return unsupported();
    // DynamoDB packs roughly two significant digits per byte. Allow for sign and exponent.
    const [digits] = normalizedDecimal(String(value)).replace(/^-/, "").split("e");
    return 3 + Math.ceil(digits.length / 2);
  }
  if (depth > 32) return unsupported();
  if (Array.isArray(value)) {
    let size = 3;
    for (const element of value) size = checkLimit(size + 1 + valueSize(element, depth + 1));
    return size;
  }
  return 3 + mapSize(value, depth, true);
}

function mapSize(value: unknown, depth: number, nested: boolean): number {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    return unsupported();
  }
  let size = 0;
  for (const [name, field] of Object.entries(value)) {
    const bytes = utf8Size(name);
    // These keys are unsafe in the SDK's plain-object map conversion.
    if (!bytes || bytes >= 64 * 1024 || name === "__proto__" || name === "constructor") unsupported();
    size = checkLimit(size + bytes + (nested ? 1 : 0) + valueSize(field, depth + 1));
  }
  return size;
}

export function assertReplayableItem(item: unknown): void {
  checkLimit(mapSize(item, 0, false));
}
