# Generation worker deployment

PHASE_2G118 introduces an **automatic background worker** for timetable
generation. The web application and the worker run as **separate processes
with independent lifecycles**; under development both are started by a single
`pnpm run dev` (via `concurrently`), and in production the worker must be
managed by a service manager, exactly like the web server.

The worker never runs inside an HTTP request handler and never blocks the web
server's event loop.

## What changed

| Surface | Behavior |
|---|---|
| `POST /api/generations/{id}/generate` | Unchanged contract (202 QUEUED) **plus** the returned job now carries an explicit dispatch authorization marker. |
| `generationJobs.dispatch` | New optional sub-document: `{ state: 'AUTHORIZED' \| 'CLAIMED' \| 'CONSUMED', requestedAt, requestedBy, source, requestId }`. Stamped atomically inside `GenerationLifecycleCoordinator.enqueue(...)` for every explicit, authenticated Generate action. |
| Background worker claim | Claims **only** jobs with `dispatch.state ∈ { 'AUTHORIZED', 'CLAIMED' }`. Historical PENDING jobs (no marker) are never claimed. |
| Web UI | Fast poll (≤2 s) while a generation is PENDING/GENERATING; honest QUEUED/SOLVING/PERSISTING stages; completion refreshes the grid automatically; Publish stays a separate explicit action. |

## Safety model (fail closed)

The worker refuses to claim anything unless **both** are true:

1. `GENERATION_WORKER_MODE` is `live` or `test`; and
2. the configured `MONGODB_DB` is explicitly allowed — in `live` mode via
   `GENERATION_WORKER_ALLOWED_DBS` (comma-separated, exact names), in
   `test` mode via the isolated database name pattern
   (`uniconnect_phase2g…_test_*`).

Any other situation exits the process with a clear `database_not_authorized`
(or `worker_config_invalid`) error and a non-zero code. Under `pnpm run dev`,
`concurrently --kill-others-on-fail` then tears the web process down too, so
a misconfigured worker can never fail silently.

The worker additionally verifies the connected database name equals
`MONGODB_DB` (a failed ping aborts startup), never creates indexes in `live`
mode (indexes are provisioned by the deployment process), and never deletes
documents.

## Job authorization marker

```js
db.generationJobs.insertOne({
  // … existing fields …
  dispatch: {
    state: 'AUTHORIZED',   // → CLAIMED (by a worker) → CONSUMED (on completion)
    requestedAt: ISODate('2026-11-10T07:00:25.310Z'),
    requestedBy: 'user-…', // users._id of the authenticated actor
    source: 'ui_generate', // origin of the action
    requestId: '…',        // random per explicit Generate action (idempotent reuse)
  },
});
```

Rules enforced in code (not by convention):

1. A newly created job from an explicit Generate action is claimable. ✓
2. A historical PENDING job (no marker) is never claimed. ✓
3. A worker restart does not make historical jobs eligible. ✓
4. Re-clicking Generate re-stamps the **same** job (idempotent reuse) — no
   duplicate jobs, no duplicate attempts.
5. Re-enqueueing a COMPLETED draft re-opens it as claimable **only** through
   a new explicit Generate action (which re-validates CMR before enqueue).

## Development

```bash
pnpm run dev          # starts web (node server.mjs) AND worker (tsx scripts/generation-worker.ts)
pnpm run dev:web      # web only (escape hatch)
pnpm run worker       # worker only (advanced)
pnpm run worker:doctor  # configuration + connectivity self-test; claims nothing
```

`.env.local` must contain:

```bash
GENERATION_WORKER_MODE=live
GENERATION_WORKER_ALLOWED_DBS=uniconnect_clone
```

(without these the worker fails closed and `pnpm run dev` stops with the
exact reason printed).

## Production

Do **not** run the worker or the web server from a shell session. Use your
platform's process manager. systemd unit sketch:

```ini
[Unit]
Description=UniConnect generation worker
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/srv/uniconnect/client
EnvironmentFile=/etc/uniconnect/app.env   # MONGODB_URI, MONGODB_DB, GENERATION_WORKER_*
ExecStart=/usr/bin/node --experimental-transform-types scripts/generation-worker.ts
# or: /usr/bin/tsx scripts/generation-worker.ts
Restart=on-failure
RestartSec=5
# Harden as appropriate for your host.

[Install]
WantedBy=multi-user.target
```

For container platforms, use the same pattern: two containers (web, worker)
from the same image, sharing the environment, no shared volume.

Production requirements:

- The worker is a **separate managed process**; it is not part of the web
  deployment artifact's runtime.
- Scale-out: the default concurrency is **one generation per worker**. A
  second worker may be added only after measuring that the database host and
  CPU can safely solve two timetables at once (not by flipping a constant).
- Budgets are fixed in code (`scripts/generation-worker.ts`):
  `generationMaxTimeMs = 600_000`, `semesterMaxTimeMs = 540_000`. They match
  the production operator dispatcher and must not be edited here.
- Health: `pnpm run worker:doctor` (exits 0 only when configured + reachable)
  is suitable for a container healthcheck/readiness probe. Do not point an
  HTTP probe at it — it is a one-shot CLI.
- Observability: the worker emits one JSON line per lifecycle event
  (`worker_authorized`, `worker_started`, `job_claimed`, `attempt_started`,
  `generation_completed`, `worker_stopped`, plus relayed worker events) on
  stdout. Ship them like your web server's logs.
- Graceful shutdown: SIGTERM/SIGINT stop claiming, allow the in-flight
  attempt to finish (grace ≈5 s), drain event writes, close Mongo, exit 0.
  A hard kill leaves an expired lease that is reclaimed after lease expiry
  (claim-time steal, restricted to authorized jobs) — never duplicates
  persisted rows.

## Failure handling matrix

| Failure | Behavior |
|---|---|
| Worker not running / misconfigured | Job stays PENDING, unclaimed; the admin UI shows **Queued** honestly. No silent partial execution, no corruption. |
| Worker crashes mid-attempt | Lease expires; the next worker steals the authorized job (claim-time recovery); row insertion is idempotent by deterministic attempt-scoped `_id`; promotion is a CAS fence; a persisted-but-uncredited attempt is promoted by the recovery path only when its `integrityVersion` is 1 and its resultHash matches, else the attempt is abandoned. |
| Generation fails (integrity/solver) | Generation FAILED with the reason recorded (`failureReport`, `lastError`); nothing is persisted; UI shows the failure and a safe **Retry generation** action (re-enters validation; no row duplication). |
| Event write fails | Bounded retry inside the store; terminal failures are logged with full context; the generation lifecycle is unaffected. |
| Published generation clicked again | 409 from the HTTP route; the worker never sees it. |
