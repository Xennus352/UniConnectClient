// ============================================================================
// UniConnect — single-process server.
//
// One HTTP server hosts everything:
//   • Next.js            — pages + REST API routes (`/api/*`)
//   • Socket.IO          — realtime events on the default `/socket.io/` path
//   • MongoDB (external) — one shared driver instance for both
//
// `npm run dev` / `npm run start` execute this file. Socket auth reuses the
// same signed session cookie as the REST API (httpOnly JWT), so a socket can
// only ever act as the logged-in user.
//
// Route handlers publish events through the bridge this file installs on
// `globalThis.__uniconnectRealtime` (see lib/realtime/emit.ts).
// ============================================================================
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import nextEnv from '@next/env';
import { validateDbConfig } from './lib/db-config.mjs';

if (process.argv.includes('--production') && !process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production');

const dev = process.env.NODE_ENV !== 'production';
const hostname = process.env.HOSTNAME || '0.0.0.0';
const port = Number(process.env.PORT || 3000);

if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is not set — copy .env.local.example to .env.local (see README).');
  process.exit(1);
}
if (!process.env.SESSION_SECRET) {
  console.error('SESSION_SECRET is not set — copy .env.local.example to .env.local (see README).');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Fail-closed database configuration guard.
// Never silently default to the production `uniconnect` database outside of
// an explicitly approved production deployment.
// ---------------------------------------------------------------------------
const dbGuard = validateDbConfig();
if (!dbGuard.ok) {
  console.error(dbGuard.message);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Shared Mongo connection (used for socket auth checks + presence only; the
// Next.js side keeps its own pooled client via lib/mongo.ts).
// ---------------------------------------------------------------------------
const { MongoClient } = await import('mongodb');
const mongo = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 5 });
await mongo.connect();
const db = mongo.db(process.env.MONGODB_DB || 'uniconnect');

// ---------------------------------------------------------------------------
// Session verification — mirrors lib/session.ts (Edge-safe JWT helpers).
// ---------------------------------------------------------------------------
const { jwtVerify } = await import('jose');
const SESSION_COOKIE = 'uniconnect_session';
const secret = new TextEncoder().encode(process.env.SESSION_SECRET);

function cookieOf(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

async function verifySessionToken(token) {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (typeof payload.email !== 'string' || typeof payload.role !== 'string' || typeof payload.userId !== 'string') return null;
    return {
      userId: payload.userId,
      email: payload.email,
      name: typeof payload.name === 'string' && payload.name ? payload.name : payload.email.split('@')[0],
      role: payload.role,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Next.js
// ---------------------------------------------------------------------------
const next = (await import('next')).default;
// Dev uses Next.js's default bundler (Turbopack in Next 16). The explicit
// `turbopack.root` in next.config.ts fixes the workspace-root inference issue
// caused by pnpm-workspace.yaml living next to package-lock.json. Production
// keeps using the regular webpack build output.
const app = next({
  dev,
  // Next 16 custom servers must select a bundler explicitly; `turbopack: true`
  // also makes the dev router write `.next/dev/required-server-files.json`.
  ...(dev ? { turbopack: true } : {}),
  dir: process.cwd(),
  hostname,
  port,
});
await app.prepare();
const handle = app.getRequestHandler();

const server = createServer((req, res) => handle(req, res));

// ---------------------------------------------------------------------------
// Socket.IO
// ---------------------------------------------------------------------------
const { Server } = await import('socket.io');
const io = new Server(server, {
  path: '/socket.io',
  serveClient: false,
  pingInterval: 25000,
  pingTimeout: 20000,
});

/** email -> Set<socketId> of live connections. */
const liveSockets = new Map();
const presence = db.collection('userPresence');

async function setPresence(email, name, role, online) {
  const now = Date.now();
  await presence
    .updateOne(
      { _id: email },
      { $set: { email, name, role, online, last_seen: now, updated_at: now } },
      { upsert: true }
    )
    .catch(() => undefined);
  return now;
}

/** Timetable rooms are staff-only; students must not see draft schedules. */
const STAFF_ROLES = new Set(['admin', 'lecturer', 'student-affair']);

async function canJoin(claims, room) {
  const [kind, id] = [room.slice(0, room.indexOf(':')), room.slice(room.indexOf(':') + 1)];
  if (!id) return false;
  switch (kind) {
    case 'user':
      return id.toLowerCase() === claims.email.toLowerCase();
    case 'role':
      return id === claims.role;
    case 'conversation': {
      const conv = await db.collection('conversations').findOne(
        { _id: id },
        { projection: { participant_ids: 1, status: 1 } }
      );
      if (!conv) return false;
      return (conv.participant_ids ?? []).some((e) => e.toLowerCase() === claims.email.toLowerCase());
    }
    case 'generation':
    case 'lobby':
    case 'timetable':
      return STAFF_ROLES.has(claims.role);
    case 'global':
      return true;
    default:
      return false;
  }
}

io.use(async (socket, nextFn) => {
  const token = cookieOf(socket.handshake.headers.cookie, SESSION_COOKIE);
  const claims = token ? await verifySessionToken(token) : null;
  if (!claims) return nextFn(new Error('Not authenticated'));
  socket.data.claims = claims;
  nextFn();
});

io.on('connection', (socket) => {
  const claims = socket.data.claims;
  const email = claims.email;

  // Register EVERY application handler synchronously, before any await:
  // packets arriving on the wire before registration exists are dropped
  // silently. Presence bookkeeping (a DB write) happens afterwards in the
  // background and may emit a few ms later — that's the historical behaviour.
  socket.join(`user:${email}`);
  socket.join(`role:${claims.role}`);
  socket.join('global');

  const sockets = liveSockets.get(email) ?? new Set();
  const firstConnection = sockets.size === 0;
  sockets.add(socket.id);
  liveSockets.set(email, sockets);

  socket.on('presence:heartbeat', async () => {
    await setPresence(email, claims.name, claims.role, true);
  });

  socket.on('join', async (room, ack) => {
    const allowed = typeof room === 'string' && (await canJoin(claims, room).catch(() => false));
    if (allowed) socket.join(room);
    if (typeof ack === 'function') ack({ ok: allowed, room });
  });

  socket.on('leave', (room) => {
    if (typeof room === 'string') socket.leave(room);
  });

  // Lightweight typing indicator: relayed only, never persisted.
  socket.on('typing', (payload) => {
    const conversationId = payload?.conversationId;
    if (typeof conversationId !== 'string') return;
    const typing = payload?.typing !== false;
    if (!socket.rooms.has(`conversation:${conversationId}`)) return;
    socket.to(`conversation:${conversationId}`).emit('typing', {
      conversationId,
      email,
      name: claims.name,
      typing,
    });
  });

  socket.on('disconnect', async () => {
    const set = liveSockets.get(email);
    set?.delete(socket.id);
    if (!set || set.size === 0) {
      liveSockets.delete(email);
      const at = await setPresence(email, claims.name, claims.role, false);
      io.to('global').emit('presence:update', { email, name: claims.name, role: claims.role, online: false, last_seen: at });
    }
  });

  // Background presence bookkeeping — same behavior, but OUTSIDE the
  // connection path so handler registration is never delayed.
  void (async () => {
    if (!firstConnection) return;
    const at = await setPresence(email, claims.name, claims.role, true).catch(() => Date.now());
    io.to('global').emit('presence:update', { email, name: claims.name, role: claims.role, online: true, last_seen: at });
    socket.emit('presence:sync', {
      online: [...liveSockets.keys()],
      me: { email, name: claims.name, role: claims.role },
    });
  })().catch(() => undefined);
});

// ---------------------------------------------------------------------------
// REST -> realtime bridge. Route handlers call these helpers (see
// lib/realtime/emit.ts) so every mutation reaches subscribed clients instantly.
// ---------------------------------------------------------------------------
const unique = (emails) => [...new Set((emails ?? []).filter(Boolean).map((e) => String(e).toLowerCase()))];

globalThis.__uniconnectRealtime = {
  io,
  emitToAll(event, payload) {
    io.emit(event, payload);
  },
  emitToRoom(room, event, payload) {
    io.to(room).emit(event, payload);
  },
  emitToUser(email, event, payload) {
    io.to(`user:${String(email).toLowerCase()}`).emit(event, payload);
  },
  emitToUsers(emails, event, payload) {
    for (const email of unique(emails)) io.to(`user:${email}`).emit(event, payload);
  },
  emitToRole(role, event, payload) {
    io.to(`role:${role}`).emit(event, payload);
  },
  emitToConversation(conversationId, event, payload) {
    io.to(`conversation:${conversationId}`).emit(event, payload);
  },
  emitToGeneration(generationId, event, payload) {
    io.to(`generation:${generationId}`).emit(event, payload);
  },
  emitToLobby(lobbyId, event, payload) {
    io.to(`lobby:${lobbyId}`).emit(event, payload);
  },
  onlineEmails() {
    return [...liveSockets.keys()];
  },
};

// ---------------------------------------------------------------------------
server.listen(port, hostname, () => {
  const lanIps = Object.values(networkInterfaces())
    .flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);
  const lanLine =
    lanIps.length > 0
      ? `\n  ● Same-WiFi LAN ${lanIps.map((ip) => `http://${ip}:${port}`).join('  |  ')}`
      : '';
  console.log(
    `  ▲ UniConnect ready on http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}  (${dev ? 'dev + turbopack' : 'production'})` +
      lanLine +
      `\n  ● Socket.IO    /socket.io        (same port, session-authenticated)` +
      `\n  ● MongoDB      ${process.env.MONGODB_DB || 'uniconnect'} @ ${process.env.MONGODB_URI?.replace(/\/\/.*@/, '//***@')}`
  );
});

async function shutdown(signal) {
  console.log(`\n${signal} received — shutting down`);
  io.close();
  server.close(() => process.exit(0));
  await mongo.close().catch(() => undefined);
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
