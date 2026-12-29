import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";

const clientId = "boulder-rehearsal-client";
export const fixtureAccount = "climber@example.invalid";
export const fixtureSubject = "synthetic-climber";

function base64(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function codeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export async function startAuthFixture(appOrigin: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "fixture-rsa";
  const redirectUri = appOrigin + "/auth/callback";
  const grants = new Map<string, { challenge: string; nonce: string; overrides: object }>();
  let origin = "";

  function grant(challenge: string, nonce: string, overrides: object = {}): string {
    const code = randomUUID();
    grants.set(code, { challenge, nonce, overrides });
    return code;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    const params = url.searchParams;
    if (url.pathname === "/oauth2/authorize" && req.method === "GET") {
      const expected = {
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "openid email profile",
        code_challenge_method: "S256",
        identity_provider: "Google",
      };
      if (Object.entries(expected).some(([key, value]) => params.get(key) !== value) ||
          !params.get("code_challenge") || !params.get("nonce") || !params.get("state")) {
        res.writeHead(400).end();
        return;
      }
      const code = grant(params.get("code_challenge")!, params.get("nonce")!);
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", params.get("state")!);
      res.writeHead(302, { location: callback.href }).end();
      return;
    }
    if (url.pathname === "/oauth2/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const code = form.get("code") ?? "";
      const pending = grants.get(code);
      if (!pending || form.get("client_id") !== clientId || form.get("redirect_uri") !== redirectUri ||
          form.get("grant_type") !== "authorization_code" ||
          codeChallenge(form.get("code_verifier") ?? "") !== pending.challenge) {
        res.writeHead(400, { "content-type": "application/json" }).end("{}");
        return;
      }
      grants.delete(code);
      const payload = {
        iss: origin + "/pool", aud: clientId, nonce: pending.nonce, token_use: "id",
        exp: Math.floor(Date.now() / 1000) + 60,
        sub: fixtureSubject, email: fixtureAccount, email_verified: true, name: "Synthetic Climber",
        ...pending.overrides,
      };
      const signed = `${base64({ alg: "RS256", kid })}.${base64(payload)}`;
      const signature = sign("RSA-SHA256", Buffer.from(signed), privateKey).toString("base64url");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id_token: `${signed}.${signature}`,
      }));
      return;
    }
    if (url.pathname === "/pool/.well-known/jwks.json") {
      const key = publicKey.export({ format: "jwk" });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [{ ...key, kid }] }));
      return;
    }
    if (url.pathname === "/logout" && params.get("client_id") === clientId &&
        params.get("logout_uri") === appOrigin + "/") {
      res.writeHead(302, { location: appOrigin + "/" }).end();
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    grant,
    env: {
      AUTH_BASE_URL: origin,
      AUTH_CLIENT_ID: clientId,
      AUTH_CALLBACK_URL: redirectUri,
      AUTH_LOGOUT_URL: appOrigin + "/",
      AUTH_ISSUER: origin + "/pool",
      AUTH_JWKS_URL: origin + "/pool/.well-known/jwks.json",
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
