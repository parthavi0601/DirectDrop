import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import type { Config } from './config.js';
import type { Role, RoomStore } from './rooms.js';
import { RateLimiter, isRoomId, isToken } from './security.js';

interface Presence {
  sender?: string;
  receiver?: string;
}

const MAX_SIGNAL_BYTES = 64 * 1024;

export function attachSignaling(http: HttpServer, cfg: Config, rooms: RoomStore, log: (o: object) => void) {
  const io = new Server(http, {
    cors: { origin: cfg.corsOrigins, methods: ['GET', 'POST'] },
    maxHttpBufferSize: MAX_SIGNAL_BYTES,
    pingInterval: 10_000,
    pingTimeout: 10_000,
  });
  const presence = new Map<string, Presence>();
  const msgLimiter = new RateLimiter(100, 30);
  const joinLimiter = new RateLimiter(10, 0.5);

  io.on('connection', (socket: Socket) => {
    const ip = socket.handshake.address;
    let joined: { roomId: string; role: Role } | null = null;

    socket.on('join', (payload: unknown, ack?: (r: unknown) => void) => {
      const reply = typeof ack === 'function' ? ack : () => undefined;
      if (!joinLimiter.allow(ip)) return reply({ ok: false, error: 'rate_limited' });
      const p = payload as { roomId?: unknown; token?: unknown } | null;
      if (!p || !isRoomId(p.roomId) || !isToken(p.token)) return reply({ ok: false, error: 'invalid' });
      const role = rooms.authenticate(p.roomId, p.token);
      if (!role) return reply({ ok: false, error: 'unauthorized' });

      const entry = presence.get(p.roomId) ?? {};
      const old = entry[role];
      if (old && old !== socket.id) io.sockets.sockets.get(old)?.disconnect(true); // newest connection wins
      entry[role] = socket.id;
      presence.set(p.roomId, entry);
      joined = { roomId: p.roomId, role };
      void socket.join(p.roomId);

      const other: Role = role === 'sender' ? 'receiver' : 'sender';
      reply({ ok: true, role, peerOnline: Boolean(entry[other]) });
      socket.to(p.roomId).emit('peer-online', { role });
      log({ level: 'info', msg: 'join', room: p.roomId, role });
    });

    socket.on('signal', (data: unknown) => {
      if (!joined || !msgLimiter.allow(socket.id)) return;
      if (data === null || typeof data !== 'object') return;
      if (JSON.stringify(data).length > MAX_SIGNAL_BYTES) return;
      socket.to(joined.roomId).emit('signal', data);
    });

    socket.on('disconnect', () => {
      if (!joined) return;
      const entry = presence.get(joined.roomId);
      if (entry && entry[joined.role] === socket.id) {
        delete entry[joined.role];
        socket.to(joined.roomId).emit('peer-offline', { role: joined.role });
        if (!entry.sender && !entry.receiver) presence.delete(joined.roomId);
      }
    });
  });

  const timer = setInterval(() => {
    for (const id of rooms.sweep()) {
      io.in(id).disconnectSockets(true);
      presence.delete(id);
    }
    msgLimiter.sweep();
    joinLimiter.sweep();
  }, 60_000);
  timer.unref();

  return { io, stop: () => clearInterval(timer), activeRooms: () => presence.size };
}
