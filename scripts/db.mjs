// ============================================================================
// UniConnect — MongoDB (Docker) helper.
//
//   npm run db:up     start the mongo container (creates it on first run)
//   npm run db:down   stop it (data stays in the `uniconnect_mongo` volume)
//   npm run db:shell  open mongosh inside the container
//
// Mirrors docker-compose.yml. Uses `docker compose` when available and falls
// back to plain `docker run` otherwise, so one command works everywhere.
// ============================================================================
import { spawnSync } from 'node:child_process';
import net from 'node:net';

const NAME = 'uniconnect-mongo';
const VOLUME = 'uniconnect_mongo';
const IMAGE = 'mongo:7';
const PORT = process.env.MONGO_PORT || '27017';

const USER = 'uniconnect';
const PASS = 'uniconnect';
const DB = 'uniconnect';

const run = (cmd, args, opts = {}) => {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  return res.status === 0;
};
const quiet = (cmd, args) => spawnSync(cmd, args, { stdio: 'pipe' }).status === 0;
const out = (cmd, args) => spawnSync(cmd, args, { stdio: 'pipe' }).stdout.toString().trim();

const hasCompose = quiet('docker', ['compose', 'version']);

/**
 * The readiness ping below runs *inside* the container, so it passes even when
 * Docker failed to publish the host port (see the "port is already allocated"
 * failure mode). Confirm the app will actually be able to connect.
 */
function hostPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(1500, () => done(false));
  });
}

const action = process.argv[2] || 'up';

function containerExists() {
  return out('docker', ['ps', '-a', '--filter', `name=^/${NAME}$`, '--format', '{{.Names}}']) === NAME;
}

function containerRunning() {
  return out('docker', ['ps', '--filter', `name=^/${NAME}$`, '--format', '{{.Names}}']) === NAME;
}

function upWithCompose() {
  // The container may have been created manually before; compose adopts it by
  // name, so remove a conflicting manual container first (volume keeps data).
  if (containerExists() && !quiet('docker', ['inspect', NAME, '--format', '{{index .Config.Labels "com.docker.compose.project"}}'])) {
    run('docker', ['rm', '-f', NAME]);
  }
  return run('docker', ['compose', 'up', '-d', 'mongo']);
}

function upWithDockerRun() {
  if (containerRunning()) {
    console.log(`[db] ${NAME} already running on port ${PORT}`);
    return true;
  }
  if (containerExists()) {
    console.log(`[db] starting existing container ${NAME}`);
    return run('docker', ['start', NAME]);
  }
  console.log(`[db] creating container ${NAME} (${IMAGE})`);
  return run('docker', [
    'run', '-d',
    '--name', NAME,
    '--restart', 'unless-stopped',
    '-p', `${PORT}:27017`,
    '-e', `MONGO_INITDB_ROOT_USERNAME=${USER}`,
    '-e', `MONGO_INITDB_ROOT_PASSWORD=${PASS}`,
    '-e', `MONGO_INITDB_DATABASE=${DB}`,
    '-v', `${VOLUME}:/data/db`,
    IMAGE,
  ]);
}

if (action === 'up') {
  const ok = hasCompose ? upWithCompose() : upWithDockerRun();
  if (!ok) process.exit(1);
  const uri = `mongodb://${USER}:${PASS}@localhost:${PORT}/${DB}?authSource=admin`;
  process.stdout.write('[db] waiting for mongod');
  for (let i = 0; i < 30; i++) {
    const ping = spawnSync('docker', ['exec', NAME, 'mongosh', '--quiet', uri, '--eval', 'db.adminCommand("ping").ok'], { stdio: 'pipe' });
    if (ping.status === 0 && ping.stdout.toString().includes('1')) {
      if (await hostPortOpen(PORT)) {
        console.log(`\n[db] ready at ${uri}`);
        process.exit(0);
      }
      console.error(`\n[db] mongod is up inside ${NAME}, but localhost:${PORT} is not reachable from the host.`);
      console.error(`[db] Docker failed to publish the port — recreate the container: docker rm -f ${NAME} && docker compose up -d mongo`);
      process.exit(1);
    }
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('\n[db] mongod did not become ready in time — check `docker logs uniconnect-mongo`');
  process.exit(1);
}

if (action === 'down') {
  if (hasCompose) process.exit(run('docker', ['compose', 'stop', 'mongo']) ? 0 : 1);
  process.exit(run('docker', ['stop', NAME]) ? 0 : 1);
}

if (action === 'shell') {
  const uri = `mongodb://${USER}:${PASS}@localhost:${PORT}/${DB}?authSource=admin`;
  process.exit(run('docker', ['exec', '-it', NAME, 'mongosh', uri]) ? 0 : 1);
}

console.error(`Unknown action: ${action} (use up | down | shell)`);
process.exit(1);
