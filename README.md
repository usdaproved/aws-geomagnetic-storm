# AWS Geomagnetic Storm (AI-GENERATED CODE + AI-GENERATED DOCUMENTATION)
Not intended for human eyes.

An on-demand, S3-backed relational database running inside a single-concurrency custom C AWS Lambda, paired with AWS CDK infrastructure and a local testing front-end & load exerciser.

```
┌──────────────────────────────┐        ┌──────────────────────────────────────────┐        ┌──────────────────────────┐
│  3. Local Testing Front-End  │        │         2. AWS CDK Infra (infra/)        │        │    S3 DataBucket         │
│         (frontend/)          │        │                                          │        │                          │
│  • Tabbed Storms CRUD UI     │ SigV4  │  GeomagneticStormFunction (Lambda)       │ SigV4  │  • db.sqlite (base DB)   │
│  • Load Runner + SVG Charts  ├───────►│  • 1. C Executable (build/lambda/        ├───────►│  • wal/<gen>/<seq>.wal   │
│  • Bun proxy w/ 429 backoff  │ HTTP   │       bootstrap, provided.al2023)        │ HTTP   │    (incremental deltas)  │
│  • CLI benchmark tool        │ 200/429│  • reservedConcurrentExecutions = 1      │ Keep-  │                          │
└──────────────────────────────┘        └──────────────────────────────────────────┘ Alive  └──────────────────────────┘
```

Because the Lambda enforces **`reservedConcurrentExecutions: 1`** to serialize database access without external lock servers, concurrent callers will receive HTTP **`429 TooManyRequestsException`** responses and are expected to retry gracefully with backoff and jitter.

---

## 1. The C Executable (`src/`, `build.sh`)

A self-contained, statically linked C binary (`build/lambda/bootstrap`) targeting AWS Lambda's `provided.al2023` (`x86_64`) custom runtime.

### Key Components
- **Unity Build & Base Layer** (`src/app/main.c`, `src/base/`, `src/linux/`, `src/mdesk/`) — Arena-based memory management, string/hash utilities, and `mdesk` JSON request parsing.
- **Custom Lambda Runtime** (`src/lambda/`) — Implements the AWS Lambda Runtime HTTP API loop (`/invocation/next`, `/response`, `/error`, `/init/error`).
- **HTTP/1.1 Keep-Alive + TLS + S3 Client** (`src/http/`, `src/aws/`, `src/third_party/mbedtls/`) — Persistent socket pooling for low-latency S3 calls, vendored mbedTLS for HTTPS, and AWS SigV4 signing for S3 `GET`, conditional `PUT` (`If-Match` / `If-None-Match`), `ListObjectsV2`, and batch `DeleteObjects`.
- **SQLite Engine & WAL Sync** (`src/db/`, `src/third_party/sqlite/`) — Vendored SQLite amalgamation running in WAL mode in `/tmp`:
  - **Cold start**: downloads `db.sqlite` and replays any manifest-free WAL segments (`wal/<generation>/<seq>.wal`) from S3.
  - **Warm invocations**: executes parameterized SQL using a 128-slot prepared-statement LRU cache. Multi-statement requests are wrapped in `BEGIN IMMEDIATE ... COMMIT` with automatic rollback on error.
  - **Durable writes & compaction**: read-only and no-op writes skip S3 uploads; committed writes upload small incremental WAL deltas using conditional `If-None-Match: *` PUTs and automatically compact back into `db.sqlite` (sweeping old WAL segments) when segment count, byte size, or age thresholds are reached. On a `412 PreconditionFailed` conflict, local state is invalidated and cleanly reloaded on the next request.

### Request / Response Protocol
Single statement or atomic batch:
```json
{ "sql": "SELECT id, code, kp FROM storms WHERE code = ?", "params": ["G5"] }
```
```json
{
  "statements": [
    { "sql": "INSERT INTO storms (code, kp) VALUES (?, ?)", "params": ["G5", 9] },
    { "sql": "SELECT COUNT(*) AS cnt FROM storms" }
  ]
}
```
Responses return statement results (`columns`, `rows`, `changes`, `last_insert_rowid`) alongside persistence metadata (`db_modified`, `etag`, `generation`, `wal_seq`, `compacted`).

### Building
```bash
# Default debug static musl build -> build/lambda/bootstrap
./build.sh

# Optimized & stripped release build (recommended for deployment)
./build.sh release

# Release build + zip archive -> build/bootstrap.zip
./build.sh release zip
```
Other build flags supported by `build.sh`: `glibc`, `clang`, `asan`, `no_tls`.

---

## 2. The CDK Infrastructure (`infra/`)

A minimal Bun + TypeScript AWS CDK stack (`infra/lib/geomagnetic-storm-stack.ts`) that packages `build/lambda/bootstrap` and provisions the backing AWS resources.

### Provisioned Resources (`GeomagneticStormStack`)
- **`DataBucket` (`s3.Bucket`)** — Private S3-managed encrypted bucket with SSL enforced, versioning disabled, and `RemovalPolicy.DESTROY` (`autoDeleteObjects: true`) for easy teardown.
- **`GeomagneticStormFunction` (`lambda.Function`)** —
  - Runtime: `PROVIDED_AL2023` (`x86_64`), handler `bootstrap`, `2048 MB` RAM, `30s` timeout.
  - Concurrency: **`reservedConcurrentExecutions: 1`** (single writer/reader instance).
  - Environment variables: `BUCKET_NAME`, `DB_KEY=db.sqlite`, `WAL_PREFIX=wal`, `COMPACT_MAX_WAL_SEGMENTS=32`, `COMPACT_MAX_WAL_BYTES=4194304`, `COMPACT_MAX_AGE_SECONDS=86400`.
  - Granted read/write IAM permissions on `DataBucket`.
- **Stack Outputs**: `BucketName`, `FunctionName`, `FunctionArn`.

### Commands
```bash
cd infra
bun install

# Run the local end-to-end Lambda + mock S3 integration test suite
bun run local-invoke

# Synthesize, deploy, or destroy the AWS stack
bun run synth
bun run deploy
bun run destroy
```

---

## 3. The Local Testing Front-End (`frontend/`)

A zero-dependency local Bun server, tabbed vanilla HTML/CSS/JS web UI, and standalone CLI load runner designed to exercise the back-end, handle HTTP `429` throttling gracefully, and collect & visualize performance metrics. It is meant to run strictly locally and is not deployed to AWS.

### How It Works
- **Bun Proxy with Graceful 429 Handling** (`src/server.ts`, `src/lambda-client.ts`, `src/aws-sigv4.ts`) — Calls the AWS Lambda Invoke API directly using raw SigV4 `fetch()` (so every raw `429` is measured rather than hidden by SDK retries). Credentials are loaded from environment variables, `~/.aws/credentials` & `~/.aws/config`, or `aws configure export-credentials` (for SSO/assume-role). The function name is auto-discovered from `GeomagneticStormStack` unless overridden via `--function` or `LAMBDA_FUNCTION_NAME`.
- **Local Emulator Mode** (`src/local-lambda.ts`) — Passing `--local` runs `build/lambda/bootstrap` locally behind an in-memory mock S3 server and a strict `concurrency = 1` invoke gate that returns real HTTP `429 TooManyRequestsException` responses whenever busy.
- **Metrics & Visualizations** (`src/metrics.ts`, `public/`) — Separates **raw HTTP attempts** (`% Non-200`, `% HTTP 429`, status code counts, `200` vs `429` latencies) from **logical operations** (caller success %, retry counts, backoff wait time, E2E latency percentiles `p50`/`p90`/`p95`/`p99`, throughput, WAL writes & compactions).

### Web UI Tabs
1. **Storms CRUD** (`/crud`) — Create, edit, delete, and seed rows in the `storms` table (`id`, `code`, `kp`, `flux`, `note`, `active`), with a live status strip showing the exact HTTP attempt trail (e.g., `[429 -> 200]`) and DB generation/WAL state.
2. **Load Test & Charts** (`/load`) — Configure concurrency, request count or duration, workload (`mixed`, `read`, `write`, `crud`), and retry policy (including toggling retries **off** vs **on**). Renders inline SVG charts for HTTP status breakdown, per-second 200/429 & p95 latency timeline, latency histograms, retry distributions, percentile tables, run history comparison, and JSON export.
3. **Session Metrics & Log** (`/metrics`) — Cumulative charts and a scrolling request log for manual CRUD calls in the current session.

### Commands
```bash
cd frontend

# Start local web UI (http://127.0.0.1:3000) targeting deployed AWS Lambda
bun run start
# Or pass target options explicitly:
bun run start -- --function <FunctionName> --region us-east-2 --profile default --port 3000

# Start local web UI targeting the local concurrency=1 mock Lambda
bun run start:local
bun run start:local -- --local-latency-ms 20

# Standalone CLI load runner (shares the same client, 429 policy, and metrics)
bun run bench -- -c 8 -n 100 -w mixed --write-percent 25
bun run bench:local -- --local-latency-ms 15 -c 6 -n 60 -w crud
bun run bench:local -- --local-latency-ms 15 -c 6 -n 60 --no-retry --json
```
