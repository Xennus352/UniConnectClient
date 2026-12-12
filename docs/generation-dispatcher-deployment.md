# Generation dispatcher deployment

The timetable dispatcher is an **opt-in worker process**. The web server and the
API routes only enqueue work in `generationJobs`; they never import the
dispatcher or run the solver. Start at least one dispatcher separately from the
web process, under a service manager.

## Runtime requirements

- Node.js 20 or newer (the script uses `--experimental-transform-types`).
- Network access to the same MongoDB deployment as the web app.
- A unique process identity. The dispatcher generates a random worker id when
  `--worker-id` is omitted; set a stable, unique id so logs can be correlated.
- No `SESSION_SECRET` or HTTP port is required.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `MONGODB_URI` | yes | MongoDB connection string. Never commit it or print it. |
| `MONGODB_DB` | yes | Database to dispatch against. |
| `GENERATION_DISPATCHER_ALLOW_DB` | for non-test DBs | Must exactly equal `MONGODB_DB`; explicit operator opt-in. |
| `NEXT_TELEMETRY_DISABLED` | no | Set to `1` in managed environments. |

Safety rules in `scripts/generation-dispatcher.ts`:

- `uniconnect` and `uniconnect_clone` are always refused.
- `uniconnect_phase2g32_test_*` and `uniconnect_phase2g33_test_*` run without
  the opt-in variable.
- Any other database requires `GENERATION_DISPATCHER_ALLOW_DB=<exact name>`.
- Index creation is automatic only for isolated test databases. A non-test
  database must have the generation indexes provisioned by the normal
  deployment/migration process before the dispatcher starts.

Required index (among the full set in `lib/generation/indexes.ts`):

```js
db.generationJobs.createIndex(
  { activeKey: 1 },
  {
    name: 'generationJobs_activeKey_unique',
    unique: true,
    partialFilterExpression: { activeKey: { $exists: true } },
  },
);
```

This index is what enforces one active job per generation. Do not drop it while
workers are running.

## Starting the process

From the application directory, with production environment variables supplied
by the service manager:

```bash
node --experimental-transform-types scripts/generation-dispatcher.ts \
  --poll-ms 2000 \
  --worker-id "timetable-dispatcher-1"
```

The repository shortcut `npm run generation:dispatcher` loads `.env.local` and
is intended for local development. Do not rely on `.env.local` in production.

Useful options:

- `--poll-ms <ms>`: idle poll interval. Values below 100 ms are clamped to 100
  ms; production should use 1000–5000 ms.
- `--worker-id <id>`: stable worker identity for logs and job ownership.
- `--once`: process one loop iteration and exit. Useful for CI/smoke tests, not
  for a long-running service.

## systemd example

```ini
[Unit]
Description=UniConnect timetable dispatcher
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=uniconnect
WorkingDirectory=/opt/uniconnect
EnvironmentFile=/etc/uniconnect/dispatcher.env
ExecStart=/usr/bin/node --experimental-transform-types scripts/generation-dispatcher.ts --poll-ms 2000 --worker-id timetable-dispatcher-1
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=900

[Install]
WantedBy=multi-user.target
```

`TimeoutStopSec` must exceed the generation timeout plus solver margin. The
solver is synchronous, so a shutdown requested while a solve is in progress
cannot interrupt the solve; the dispatcher finishes the current loop iteration
and exits.

## Windows deployment options

The dispatcher is a long-running Node.js process. On Windows it must be
supervised by something that restarts it on crash and stops it gracefully.
Three options are compared below. Do not install a Windows Service or create a
Task Scheduler entry as part of this repository's validation steps.

| Option | Startup | Automatic restart | Shutdown | Logging | Monitoring | Operational risks |
|--------|---------|-------------------|----------|---------|------------|-------------------|
| **NSSM (Non-Sucking Service Manager)** | Runs as a Windows Service; starts automatically with the system. | NSSM restarts the process on exit (configurable restart delay). | Sends the service's stop signal (SIGTERM/SIGBREAK mapped by NSSM); dispatcher's `finally` closes Mongo. | NSSM captures stdout/stderr to rotating log files. | Service status via `nssm status` / Windows Service Control Manager. | Requires installing NSSM binary; service config is machine state outside the repo. |
| **Windows Task Scheduler** | Triggered on logon or system start; not ideal for long-running processes. | Can restart on failure via task settings, but not designed for daemons. | Sends termination signal; graceful shutdown depends on the task's stop timeout. | Redirect stdout/stderr to a log file in the action. | Task history / event log. | Not designed for persistent daemons; may spawn multiple instances if not carefully configured. |
| **Direct managed Node.js process** | Started manually or by an external supervisor (PM2, systemd via WSL, etc.). | Restart depends on the external supervisor. | External supervisor sends SIGTERM/SIGBREAK; dispatcher handles both. | stdout/stderr captured by the supervisor or redirected to a file. | Supervisor health checks + process uptime. | No built-in restart unless supervised; operator must manage the process lifecycle. |

**Recommendation: NSSM (or an equivalent approved Windows service wrapper).**
It is the only option that provides automatic restart, graceful shutdown signal
handling, and service-style monitoring out of the box. Configure:

- `nssm install timetable-dispatcher <node-path> scripts/generation-dispatcher.ts`
- `nssm set timetable-dispatcher AppDirectory <app-dir>`
- `nssm set timetable-dispatcher AppParameters --experimental-transform-types scripts/generation-dispatcher.ts --poll-ms 2000 --worker-id timetable-dispatcher-1`
- Environment variables via `nssm set timetable-dispatcher ENV MONGODB_URI=...` etc. (never commit secrets).
- `nssm set timetable-dispatcher Start SERVICE_AUTO_START`
- `nssm set timetable-dispatcher RestartDelay 5000`
- `nssm set timetable-dispatcher Type interactable` (or as approved by your org)

Each dispatcher instance must use a distinct `--worker-id`. Multiple
instances on different hosts are safe: `claimNext` is atomic per job and the
`generationJobs_activeKey_unique` index prevents duplicate active jobs.

## Health check

The dispatcher supports a read-only health check mode:

```bash
node --experimental-transform-types scripts/generation-dispatcher.ts \
  --health-check \
  --worker-id "timetable-dispatcher-1"
```

It connects to MongoDB, pings the database, reports collection and job-count
statistics as a single JSON `health_check` event, and exits with code 0 when
healthy or 1 when it cannot connect. Use this with a process supervisor's
health check or as a smoke test.

## Health and observability

The dispatcher has no HTTP health endpoint. Monitor it as a process:

- Process is running and restart count is stable.
- Startup log contains a JSON line with `"event":"starting"`.
- Health check log contains a JSON line with `"event":"health_check"` (use `--health-check`).
- Shutdown log contains `"event":"shutdown_requested"` and then
  `"event":"stopped"`.
- Job events are single-line JSON: `job_claimed`, `attempt_started`,
  `generation_completed`, `generation_retry`, `generation_failed`,
  `generation_terminal_elsewhere`, `dispatcher_error`, `jobs_reconciled`,
  `leases_recovered`, and `dead_letter_jobs`.
- Alert on `dispatcher_error`, `unhandled_rejection`, `uncaught_exception`, and
  repeated restarts.

Queue health can be checked read-only with MongoDB:

```js
// Active work
db.generationJobs.find(
  { status: { $in: ['PENDING', 'RETRY', 'CLAIMED', 'RUNNING'] } },
  { generationId: 1, jobSequence: 1, status: 1, workerId: 1, leaseExpiresAt: 1, lastError: 1 },
).sort({ availableAt: 1 }).limit(20);

// Poison work
db.generationJobs.find(
  { status: 'DEAD_LETTER' },
  { generationId: 1, jobSequence: 1, lastError: 1, completedAt: 1 },
).sort({ completedAt: -1 }).limit(20);
```

A stale `CLAIMED`/`RUNNING` lease is recovered automatically by the next loop.
A dead-letter job is not retried automatically.

## Shutdown and deployment

1. Stop routing new generation requests if you need a hard drain.
2. Send `SIGTERM` (Linux) or the supervisor's normal stop signal.
3. Wait for `event: stopped`. The process drops its Mongo connection in a
   `finally` block.
4. Only then replace the binary/configuration.

The web application can be rolled independently. A dispatcher restart does not
lose durable jobs: another dispatcher (or the restarted one) can recover expired
claims using the persisted `generationJobs` records.

## Multi-instance safety

Running multiple dispatchers is supported:

- `claimNext` is an atomic single-document claim; each job is owned by one
  `workerId` at a time.
- Lease renewal and job settlement are conditional on the current owner.
- `generationJobs_activeKey_unique` ensures that duplicate enqueue requests
  cannot create two active jobs for the same generation.
- Generation-level mutation ownership is enforced by `mutationFence`; the
  dispatcher's promotion/settlement paths check the attempt and lease fences.

The application uses a standalone MongoDB deployment, so cross-collection work
is not transactional. Do not disable the lease/fence checks or run the
dispatcher inside the web process to "fix" a race. See
`lib/generation/mutation-lease.ts` for the documented residual window between a
final ownership check and a cross-document write; post-write fencing and
compensation handle the observed case.

## Dead-letter inspection and requeue

Inspect the job and its generation before requeuing. Never requeue a job while a
newer active job exists for the same generation.

```js
const job = db.generationJobs.findOne({ _id: '<jobId>' });
printjson(job);
printjson(db.generationSessions.findOne({ _id: job.generationId }));
printjson(db.generationJobs.findOne({
  generationId: job.generationId,
  activeKey: job.generationId,
}));
```

If and only if the active-job query returns `null`, an operator may requeue:

```js
db.generationJobs.updateOne(
  { _id: '<jobId>', status: 'DEAD_LETTER' },
  {
    $set: {
      status: 'PENDING',
      activeKey: '<generationId>',
      availableAt: new Date(),
      workerId: null,
      leaseExpiresAt: null,
      retryCount: 0,
      lastError: null,
      updatedAt: new Date(),
    },
    $unset: { completedAt: '' },
  },
);
```

If the write fails with duplicate-key `E11000` on
`generationJobs_activeKey_unique`, another active job exists. Do not bypass the
index; inspect the newer job and let it finish or cancel it through the normal
job lifecycle. Requeue is an operator action, not an API route.

## Verification checklist

```bash
node --check server.mjs
npx tsc --noEmit
npm run build
npx next build --webpack
node --experimental-transform-types --no-warnings \
  -e "import('./lib/generation/mutation-lease.test.ts').then(()=>setTimeout(()=>{},300))"
node --experimental-transform-types --env-file=.env.local \
  scripts/phase2g33-http-e2e.ts
```

The HTTP E2E script starts `server.mjs` and the dispatcher as separate child
processes against an isolated `uniconnect_phase2g33_test_*` database. It never
writes to `uniconnect_clone`.
