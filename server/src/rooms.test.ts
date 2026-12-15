import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { RoomStore } from './rooms.js';
import { RateLimiter } from './security.js';
import { buildIceServers, getIceServers } from './turn.js';

describe('RoomStore', () => {
  it('authenticates roles, rejects bad tokens, expires and persists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rooms-'));
    const store = new RoomStore(dir, 1000);
    const r = store.create(1000)!;
    expect(store.authenticate(r.roomId, r.senderToken, 1500)).toBe('sender');
    expect(store.authenticate(r.roomId, r.receiverToken, 1500)).toBe('receiver');
    expect(store.authenticate(r.roomId, 'x'.repeat(32), 1500)).toBeNull();
    expect(store.authenticate(r.roomId, r.senderToken, 5000)).toBeNull(); // expired

    await store.flush();
    const store2 = new RoomStore(dir, 1000);
    await store2.load();
    expect(store2.authenticate(r.roomId, r.senderToken)).toBeNull(); // expired by wall clock
    expect(store2.size).toBe(0);
  });

  it('persisted live rooms survive a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rooms-'));
    const store = new RoomStore(dir, 60_000);
    const r = store.create()!;
    await store.flush();
    const store2 = new RoomStore(dir, 60_000);
    await store2.load();
    expect(store2.authenticate(r.roomId, r.receiverToken)).toBe('receiver');
  });
});

describe('RateLimiter', () => {
  it('blocks after burst and refills', () => {
    const l = new RateLimiter(2, 1);
    expect(l.allow('a', 0)).toBe(true);
    expect(l.allow('a', 0)).toBe(true);
    expect(l.allow('a', 0)).toBe(false);
    expect(l.allow('a', 1500)).toBe(true);
  });
});

describe('hosted TURN', () => {
  it('fetches Cloudflare credentials server-side and merges them with STUN', async () => {
    const cfg = loadConfig({ CLOUDFLARE_TURN_KEY_ID: 'k', CLOUDFLARE_TURN_API_TOKEN: 't' });
    let seenAuth = '';
    const fake = (async (_u: string, init: RequestInit) => {
      seenAuth = String((init.headers as Record<string, string>).Authorization);
      return new Response(JSON.stringify({ iceServers: [{ urls: ['turn:x:3478'], username: 'u', credential: 'c' }] }));
    }) as unknown as typeof fetch;
    const servers = await getIceServers(cfg, fake);
    expect(seenAuth).toBe('Bearer t');
    expect(servers.some((s) => s.username === 'u')).toBe(true);
    expect(servers[0]?.urls[0]).toMatch(/^stun:/);
  });
});

describe('TURN credentials', () => {
  it('are short-lived and omitted without a secret', () => {
    const cfg = loadConfig({ TURN_URLS: 'turn:t.example:3478', TURN_SECRET: 's', TURN_TTL_SECONDS: '60' });
    const turn = buildIceServers(cfg, 1_000_000).find((s) => s.username);
    expect(turn?.username?.startsWith('1060:')).toBe(true);
    expect(turn?.credential).toBeTruthy();
    expect(buildIceServers(loadConfig({})).some((s) => s.username)).toBe(false);
  });
});
