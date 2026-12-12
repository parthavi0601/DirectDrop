import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashToken, newRoomId, newToken, tokenMatches } from './security.js';

export type Role = 'sender' | 'receiver';

export interface Room {
  id: string;
  senderHash: string;
  receiverHash: string;
  createdAt: number;
  expiresAt: number;
}

export interface CreatedRoom {
  roomId: string;
  senderToken: string;
  receiverToken: string;
  expiresAt: number;
}

export class RoomStore {
  private rooms = new Map<string, Room>();
  private file: string;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(private dataDir: string, private ttlMs: number, private maxRooms = 10_000) {
    this.file = join(dataDir, 'rooms.json');
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Room[];
      const now = Date.now();
      for (const r of raw) if (r.expiresAt > now) this.rooms.set(r.id, r);
    } catch {
      /* first boot or unreadable file: start empty */
    }
  }

  get size(): number {
    return this.rooms.size;
  }

  create(now = Date.now()): CreatedRoom | null {
    if (this.rooms.size >= this.maxRooms) return null;
    let id = newRoomId();
    while (this.rooms.has(id)) id = newRoomId();
    const senderToken = newToken();
    const receiverToken = newToken();
    const room: Room = {
      id,
      senderHash: hashToken(senderToken),
      receiverHash: hashToken(receiverToken),
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.rooms.set(id, room);
    this.markDirty();
    return { roomId: id, senderToken, receiverToken, expiresAt: room.expiresAt };
  }

  /** Returns the role if the token is valid for a live room. Always runs a hash compare to keep timing flat. */
  authenticate(roomId: string, token: string, now = Date.now()): Role | null {
    const room = this.rooms.get(roomId);
    const dummy = '0'.repeat(64);
    const s = tokenMatches(token, room?.senderHash ?? dummy);
    const r = tokenMatches(token, room?.receiverHash ?? dummy);
    if (!room || room.expiresAt <= now) return null;
    return s ? 'sender' : r ? 'receiver' : null;
  }

  sweep(now = Date.now()): string[] {
    const removed: string[] = [];
    for (const [id, r] of this.rooms) {
      if (r.expiresAt <= now) {
        this.rooms.delete(id);
        removed.push(id);
      }
    }
    if (removed.length) this.markDirty();
    return removed;
  }

  private markDirty(): void {
    if (this.dirty) return;
    this.dirty = true;
    setTimeout(() => void this.flush(), 500).unref();
  }

  /** Atomic write: temp file + rename. */
  flush(): Promise<void> {
    this.dirty = false;
    const data = JSON.stringify([...this.rooms.values()]);
    this.writing = this.writing.then(async () => {
      try {
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, data, { mode: 0o600 });
        await rename(tmp, this.file);
      } catch (e) {
        console.error(JSON.stringify({ level: 'error', msg: 'room persist failed', err: String(e) }));
      }
    });
    return this.writing;
  }
}
