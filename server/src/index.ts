import { createServer } from 'node:http';
import express from 'express';
import { loadConfig } from './config.js';
import { RoomStore } from './rooms.js';
import { RateLimiter, isRoomId, isToken } from './security.js';
import { attachSignaling } from './signaling.js';
import { getIceServers } from './turn.js';

const cfg = loadConfig();
const log = (o: object) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...o }));

const rooms = new RoomStore(cfg.dataDir, cfg.roomTtlMs);
await rooms.load();

const app = express();
if (cfg.trustProxy) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '2kb' }));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && cfg.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') return void res.sendStatus(204);
  next();
});

const createLimiter = new RateLimiter(5, 5 / 60); // 5 burst, 5/min
const iceLimiter = new RateLimiter(20, 20 / 60);
const limited = (l: RateLimiter) => (req: express.Request, res: express.Response, next: express.NextFunction) =>
  l.allow(req.ip ?? 'unknown') ? next() : void res.status(429).json({ error: 'rate_limited' });

app.post('/api/rooms', limited(createLimiter), (_req, res) => {
  const room = rooms.create();
  if (!room) return void res.status(503).json({ error: 'capacity' });
  log({ level: 'info', msg: 'room created', room: room.roomId });
  res.status(201).json(room);
});

app.post('/api/ice', limited(iceLimiter), async (req, res) => {
  const { roomId, token } = (req.body ?? {}) as { roomId?: unknown; token?: unknown };
  if (!isRoomId(roomId) || !isToken(token)) return void res.status(400).json({ error: 'invalid' });
  if (!rooms.authenticate(roomId, token)) return void res.status(401).json({ error: 'unauthorized' });
  res.json({ iceServers: await getIceServers(cfg) });
});

app.get('/healthz', (_req, res) => void res.json({ ok: true }));
app.get('/readyz', (_req, res) => void res.json({ ok: true, rooms: rooms.size, activeRooms: sig.activeRooms() }));

const http = createServer(app);
const sig = attachSignaling(http, cfg, rooms, log);

http.listen(cfg.port, () => log({ level: 'info', msg: 'listening', port: cfg.port, turn: cfg.turnUrls.length > 0 || Boolean(cfg.cloudflareKeyId || cfg.meteredApp) }));

const shutdown = async (signal: string) => {
  log({ level: 'info', msg: 'shutdown', signal });
  sig.stop();
  await rooms.flush();
  http.close();
  setTimeout(() => process.exit(0), 500).unref();
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
