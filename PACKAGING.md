# Boulder Plan container

The Linux amd64 image runs the standalone HTTP server and serves the built SPA on port 3000 as the unprivileged `node` user. The Dockerfile pins the Node base in both stages. The build context is allowlisted in `.dockerignore`.

The container requires `DATABASE_URL`, `JWT_SECRET`, and the six shared-auth settings `AUTH_BASE_URL`, `AUTH_CLIENT_ID`, `AUTH_CALLBACK_URL`, `AUTH_LOGOUT_URL`, `AUTH_ISSUER`, and `AUTH_JWKS_URL`. Supply them through the runtime environment. `/readyz` returns HTTP 503 until the Postgres migration has an imported baseline and returns HTTP 200 after import, including while writes are fenced.

## Staging image

A push to `staging/ghcr` starts the GHCR workflow. The verification job builds once and exercises the image against an empty synthetic baseline in disposable Postgres. The test namespace has only loopback access. The smoke test checks startup rejection without auth configuration, SPA and JavaScript asset serving, readiness, and rejection of unauthenticated progress requests.

The reusable publish workflow checks the archive checksum, platform, source and revision before pushing that same image. Only the publish job has package write permission. It uses the calling run's ephemeral GitHub token. The result appears in the run summary and in the reusable workflow's `digest` and `image` outputs. The image reference has the form `ghcr.io/<owner>/<repo>@sha256:<digest>`. The tag `sha-<commit>-<run-id>-<attempt>` identifies the individual build and run.

The staging workflow performs no deployment. The existing Boulder deployment workflow is separate. See [the SQL rehearsal guide](REHEARSAL.md) for the application migration and rollback checks.
