# Boulder Plan SQL rehearsal

The HTTP container serves the existing SPA and the same API and shared Cognito handlers as Lambda. The Postgres path uses the same global, single-user data model and keeps the existing bearer session format. The container requires `DATABASE_URL`, `JWT_SECRET`, and the six existing `AUTH_*` settings. Keep the existing app hostname, OAuth client, callback and logout URLs, issuer, JWKS endpoint, and session key during an authorized origin switch. The container binds to port 3000 by default. `/readyz` becomes ready after a baseline is loaded and stays ready during a write fence so the app can serve reads.

## Run locally

Run these commands from the repository root with Node.js 24 and Docker on Linux.

```sh
npm ci --no-audit --no-fund
npm run build
BETA7_OFF=1 npm test
docker build --label agent.session=boulder-rehearsal -t boulder-rehearsal:local .
npm run test:rehearsal
```

The rehearsal uses a cached `postgres:16-alpine` image and a local Playwright Chromium. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an installed executable if needed. The test starts loopback-only Postgres and HTTP containers and a local OAuth/JWKS fixture. It generates a synthetic session key in memory and uses synthetic progress and routes. Set `BOULDER_AGENT_SESSION` to the current session ID when running in a shared workspace. The runner stops its containers after the test. Its synthetic snapshots stay under gitignored `.tmp/`.

## Move and reconcile a fixture

`npm run migrate:local -- <command>` operates on a disposable Postgres database via the explicit loopback `DATABASE_URL` in the environment. The importer takes a JSON array in DynamoDB DocumentClient form, including each string `pk`. It accepts `day#YYYY-MM-DD` items and a `routes#v1` item with its versioned `doc`. Use `[]` to rehearse an empty source. Import preserves optional and unknown document fields. Progress writes keep the API's whole-entry replacement semantics. Route mutations serialize their read and write of the shared document.

1. Run `init` and `import SNAPSHOT`. The new target starts fenced. An identical baseline can be imported again while it is still fenced and unchanged.
2. Run `open` when the fixture baseline is verified. Each committed target write updates its item and appends the full item image in one transaction.
3. Run `fence` before rollback. It drains in-flight writes, then new mutations return a retriable HTTP 503. Reads stay available.
4. Run `export-rollback BUNDLE`, then `replay SNAPSHOT BUNDLE OUTPUT`. Replay applies the journal in sequence and requires the reconciled snapshot to match the fenced target digest. It refuses a mismatched baseline, an out-of-order journal, or a result with missing changes. The same bundle can be replayed again against the reconciled snapshot.

The rollback exercise ends at a reconciled offline snapshot. For a future cutover, fence and drain AWS before taking a fresh consistent source census and baseline on an authorized runner. Keep one writer open. After any accepted Postgres write, keep both writers fenced during a rollback until the target journal has been applied to AWS and the complete readback matches the target digest. The rehearsal CLI has no DynamoDB connector and performs no reverse writes to AWS. Keep the shared Cognito dependency available for continuity until a separate identity migration is verified.
