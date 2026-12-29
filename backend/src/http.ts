import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { loadConfig } from "./config.ts";
import { handler } from "./lambda.ts";
import { closePostgres, postgres } from "./postgres.ts";

const config = loadConfig();
if (!config.auth || !config.databaseUrl || !config.frontendBuild) {
  throw new Error("Boulder HTTP requires shared auth, DATABASE_URL and FRONTEND_BUILD");
}
const pool = postgres(config.databaseUrl);
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid HTTP port");

const MAX_BODY_BYTES = 6 * 1024 * 1024;

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function bodyText(req: IncomingMessage): Promise<string | null> {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      return null;
    }
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, size).toString("utf8");
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/readyz") {
      const { rows } = await pool.query<{ ready: boolean }>(
        "SELECT baseline_sha256 IS NOT NULL AS ready FROM boulder.migration WHERE singleton",
      ).catch(() => ({ rows: [] }));
      const ready = rows[0]?.ready === true;
      writeJson(res, ready ? 200 : 503, { ready });
      return;
    }
    const body = await bodyText(req);
    if (body === null) {
      res.setHeader("connection", "close");
      writeJson(res, 413, { error: "request body too large" });
      return;
    }
    const out = await handler({
      requestContext: { http: { method: req.method } },
      rawPath: url.pathname,
      queryStringParameters: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(", ") : value]),
      ),
      body,
    });
    res.writeHead(out.statusCode, out.headers);
    res.end(out.isBase64Encoded ? Buffer.from(out.body, "base64") : out.body);
  } catch {
    if (!res.headersSent) writeJson(res, 500, { error: "internal error" });
    else res.destroy();
  }
});

server.listen(port, process.env.HOST ?? "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(`Boulder HTTP listening on port ${address.port}`);
});

function shutdown(): void {
  server.close(() => {
    closePostgres().catch(() => { process.exitCode = 1; });
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
