import 'server-only';

// Server-side bridge to the Socket.IO instance created in server.mjs.
//
// Route handlers run in the same process as the socket server, so publishing
// is a direct in-process emit. When the app is imported outside of the custom
// server (e.g. `next build`, unit tests) the bridge is absent and every call is
// a no-op — mutations must never fail because realtime is unavailable.

interface RealtimeBridge {
  emitToAll(event: string, payload: unknown): void;
  emitToRoom(room: string, event: string, payload: unknown): void;
  emitToUser(email: string, event: string, payload: unknown): void;
  emitToUsers(emails: (string | null | undefined)[], event: string, payload: unknown): void;
  emitToRole(role: string, event: string, payload: unknown): void;
  emitToConversation(conversationId: string, event: string, payload: unknown): void;
  emitToGeneration(generationId: string, event: string, payload: unknown): void;
  emitToLobby(lobbyId: string, event: string, payload: unknown): void;
  onlineEmails(): string[];
}

function bridge(): RealtimeBridge | null {
  return (globalThis as { __uniconnectRealtime?: RealtimeBridge }).__uniconnectRealtime ?? null;
}

export function emitToAll(event: string, payload: unknown): void {
  bridge()?.emitToAll(event, payload);
}

export function emitToRoom(room: string, event: string, payload: unknown): void {
  bridge()?.emitToRoom(room, event, payload);
}

export function emitToUser(email: string | null | undefined, event: string, payload: unknown): void {
  if (email) bridge()?.emitToUser(email, event, payload);
}

export function emitToUsers(emails: (string | null | undefined)[], event: string, payload: unknown): void {
  bridge()?.emitToUsers(emails, event, payload);
}

export function emitToRole(role: string, event: string, payload: unknown): void {
  bridge()?.emitToRole(role, event, payload);
}

export function emitToConversation(conversationId: string, event: string, payload: unknown): void {
  bridge()?.emitToConversation(conversationId, event, payload);
}

export function emitToGeneration(generationId: string, event: string, payload: unknown): void {
  bridge()?.emitToGeneration(generationId, event, payload);
}

export function emitToLobby(lobbyId: string, event: string, payload: unknown): void {
  bridge()?.emitToLobby(lobbyId, event, payload);
}

export function onlineEmails(): string[] {
  return bridge()?.onlineEmails() ?? [];
}
