import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

export function newRoomId(len = 8): string {
  let s = '';
  for (let i = 0; i < len; i++) s += ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)];
  return s;
}

export function newToken(): string {
  return randomBytes(24).toString('base64url'); // 192 bits
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function tokenMatches(token: string, storedHash: string): boolean {
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export const ROOM_ID_RE = /^[A-Z2-9]{8}$/;
export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

export function isRoomId(v: unknown): v is string {
  return typeof v === 'string' && ROOM_ID_RE.test(v);
}
export function isToken(v: unknown): v is string {
  return typeof v === 'string' && TOKEN_RE.test(v);
}

/** Token-bucket limiter. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; last: number }>();
  constructor(private capacity: number, private refillPerSec: number) {}

  allow(key: string, now = Date.now()): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.capacity, last: now };
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.last) / 1000) * this.refillPerSec);
    b.last = now;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    return ok;
  }

  sweep(now = Date.now()): void {
    for (const [k, b] of this.buckets) if (now - b.last > 10 * 60_000) this.buckets.delete(k);
  }
}
