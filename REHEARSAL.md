# Boulder Plan SQL rehearsal

The HTTP container serves the existing SPA and the same API and shared Cognito handlers as Lambda. The Postgres path uses the same global, single-user data model and keeps the existing bearer session format. The container requires `DATABASE_URL`, `JWT_SECRET`, and the six existing `AUTH_*` settings. Keep the existing app hostname, OAuth client, callback and logout URLs, issuer, JWKS endpoint, and session key during an authorized origin switch. The container binds to port 3000 by default. `/readyz` becomes ready after a baseline is loaded and stays ready during a write fence so the app can serve reads.

## Run locally

Run these commands from the repository root with Node.js 24 and Docker on Linux.

```sh
npm ci --no-audit --no-fund
npm run build
BETA7_OFF=1 npm test
docker build --label agent.session=boulder-rehearsal -t boulder-rehearsal:local .
docker pull amazon/dynamodb-local@sha256:6ada631ec7aa5fc83446855eb17233e3dad184fec47477e8140c6c569cfe0c86
npm run test:rehearsal
```

The rehearsal uses cached Postgres and DynamoDB Local images and a local Playwright Chromium. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an installed executable if needed. The test starts loopback-only Postgres, DynamoDB Local, and HTTP containers and a local OAuth/JWKS fixture. It generates a synthetic session key in memory and uses synthetic progress and routes. Set `BOULDER_AGENT_SESSION` to the current session ID when running in a shared workspace. The runner stops its containers after the test. Its synthetic snapshots stay under gitignored `.tmp/`.

## Move and reconcile a fixture

`npm run migrate:local -- <command>` operates on a disposable Postgres database via the explicit loopback `DATABASE_URL` in the environment. The importer takes a JSON array in DynamoDB DocumentClient form, including each string `pk`. It accepts `day#YYYY-MM-DD` items and a `routes#v1` item with its versioned `doc`. Use `[]` to rehearse an empty source. Import preserves optional and unknown document fields. Progress writes keep the API's whole-entry replacement semantics. Route mutations serialize their read and write of the shared document.

1. Keep the local DynamoDB source quiescent and run `scan-source SNAPSHOT`. Set `BOULDER_DYNAMO_LOCAL_ENDPOINT` to an explicit HTTP loopback port and optionally set `BOULDER_DYNAMO_LOCAL_TABLE` (default `boulder-rehearsal`). The scan reads every page consistently. A DynamoDB scan does not provide whole-table snapshot isolation, so keep other writers stopped.
2. Run `init` and `import SNAPSHOT`. The new target starts fenced. An identical baseline can be imported again while it is still fenced and unchanged. Run `open` when the fixture baseline is verified. Each committed target write updates its item and appends the full item image in one transaction.
3. Run `fence` before rollback. It drains in-flight writes, then new mutations return a retriable HTTP 503. Reads stay available.
4. Run `export-rollback BUNDLE`. Use `replay SNAPSHOT BUNDLE OUTPUT` for offline reconciliation or `apply-rollback SNAPSHOT BUNDLE` to reconcile into the disposable DynamoDB table and verify by full consistent readback. The latter requires the original baseline. Keep both stores fenced for the entire replay.
5. If reverse apply is interrupted, rerun it with the same baseline and bundle. Each current item must match either its baseline or its final image. Conditional writes check each expected attribute and preserve unexpected concurrent attributes for the readback check. If a conflict or digest mismatch occurs, keep the stores fenced.

The source scanner and Postgres write guard accept the plain JSON types produced by Boulder, including losslessly representable numbers, and reject binary, sets, and imprecise numbers. The write guard uses UTF-8 byte lengths and a conservative number estimate for DynamoDB's 400 KiB item limit. Oversized writes return HTTP 413 before either the item or its journal entry is stored.

The rehearsal CLI targets DynamoDB Local using fixture credentials. A future cutover still requires an authorized consistent census under the AWS write fence and a live readback before reopening AWS after a rollback. Keep the shared Cognito dependency available for continuity until a separate identity migration is verified.
