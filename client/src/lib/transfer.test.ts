import { describe, expect, it } from 'vitest';
import { ChunkBitmap } from './bitmap';
import type { FileSink, SinkFactory } from './diskWriter';
import type { Transport } from './flow';
import { HashTable, computeTransferId, sha256, toHex } from './integrity';
import { SpeedMeter } from './metrics';
import { backoffDelay } from './flow';
import { FRAME_HEADER, decodeChunk, encodeChunk, parseControl, sanitizeFileName, validateFiles } from './protocol';
import { ReceiverSession } from './receiver';
import { SenderSession } from './sender';
import type { TransferSnapshot } from './types';

const CHUNK = 16 * 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 15_000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for condition');
    await sleep(5);
  }
}

class MemSink implements FileSink {
  buf: Uint8Array;
  closed = false;
  writes: number[] = [];
  bytesWritten = 0;
  constructor(readonly name: string, size: number) {
    this.buf = new Uint8Array(size);
  }
  async write(pos: number, data: Uint8Array) {
    this.writes.push(pos);
    this.bytesWritten += data.length;
    this.buf.set(data, pos);
  }
  async close() {
    this.closed = true;
  }
  async abort() {}
}
class MemFactory implements SinkFactory {
  sinks: MemSink[] = [];
  async create(name: string, size: number) {
    const s = new MemSink(name, size);
    this.sinks.push(s);
    return s;
  }
}

/** In-memory duplex link with fault injection. */
class Link {
  open = true;
  /** mutate/duplicate sender→receiver binary frames */
  tamper: ((b: ArrayBuffer, n: number) => ArrayBuffer[]) | null = null;
  chunksSent = 0;
  constructor(private toReceiver: (d: string | ArrayBuffer) => void, private toSender: (d: string | ArrayBuffer) => void) {}
  senderSide: Transport = {
    send: (d) => {
      if (!this.open) throw new Error('closed');
      const frames = typeof d !== 'string' && this.tamper ? this.tamper(d, this.chunksSent) : [d];
      if (typeof d !== 'string') this.chunksSent++;
      for (const f of frames) queueMicrotask(() => this.open && this.toReceiver(f));
    },
    bufferedAmount: 0,
    maxMessageSize: 262144,
    waitForDrain: async () => {},
  };
  receiverSide: Transport = {
    send: (d) => {
      if (!this.open) throw new Error('closed');
      queueMicrotask(() => this.open && this.toSender(d));
    },
    bufferedAmount: 0,
    maxMessageSize: 262144,
    waitForDrain: async () => {},
  };
}

function randomFile(name: string, size: number, seed = 1): File {
  const b = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    b[i] = x >>> 24;
  }
  return new File([b], name, { lastModified: 1000 });
}

async function setup(files: File[]) {
  const factory = new MemFactory();
  let rs!: ReceiverSession;
  let ss!: SenderSession;
  let sSnap!: TransferSnapshot;
  let rSnap!: TransferSnapshot;
  let stalled = 0;
  const link = new Link(
    (d) => rs.onMessage(d),
    (d) => ss.onMessage(d),
  );
  ss = await SenderSession.create(files, { onSnapshot: (s) => (sSnap = s), onStalled: () => stalled++ }, CHUNK);
  rs = new ReceiverSession({ onSnapshot: (s) => (rSnap = s), onOffer: () => void 0, onStalled: () => void 0 });
  const connect = () => {
    link.open = true;
    ss.attach(link.senderSide);
    rs.attach(link.receiverSide);
  };
  const disconnect = () => {
    link.open = false;
    ss.detach();
    rs.detach();
  };
  return { factory, rs, ss, link, connect, disconnect, snaps: () => ({ s: sSnap, r: rSnap }), stalled: () => stalled };
}

describe('bitmap', () => {
  it('tracks, serialises and finds missing chunks', () => {
    const b = new ChunkBitmap(20);
    expect(b.set(3)).toBe(true);
    expect(b.set(3)).toBe(false); // duplicate
    expect(b.has(19)).toBe(false);
    expect(b.set(99)).toBe(false); // out of range
    expect(b.nextMissing(3)).toBe(4);
    const r = ChunkBitmap.fromBase64(20, b.toBase64())!;
    expect(r.has(3)).toBe(true);
    expect(r.count).toBe(1);
    expect(ChunkBitmap.fromBase64(500, b.toBase64())).toBeNull();
    for (let i = 0; i < 20; i++) b.set(i);
    expect(b.complete).toBe(true);
    expect(b.nextMissing(0)).toBe(-1);
  });
});

describe('protocol', () => {
  it('roundtrips chunk frames and rejects short/bad frames', () => {
    const payload = new Uint8Array([1, 2, 3]);
    const hash = new Uint8Array(32).fill(7);
    const d = decodeChunk(encodeChunk(2, 70000, hash, payload))!;
    expect([d.f, d.i, [...d.payload], d.hash[0]]).toEqual([2, 70000, [1, 2, 3], 7]);
    expect(decodeChunk(new ArrayBuffer(FRAME_HEADER - 1))).toBeNull();
    expect(decodeChunk(new ArrayBuffer(FRAME_HEADER + 5))).toBeNull(); // type 0
  });
  it('validates control messages and offers', () => {
    expect(parseControl('{"t":"ack","f":0,"chunks":[1,2]}')).not.toBeNull();
    expect(parseControl('{"t":"ack","f":-1,"chunks":[]}')).toBeNull();
    expect(parseControl('nope')).toBeNull();
    expect(parseControl('{"t":"evil"}')).toBeNull();
    const ok = { index: 0, name: 'a', size: 100, lastModified: 0, chunkSize: CHUNK, chunkCount: 1 };
    expect(validateFiles([ok])).toBeNull();
    expect(validateFiles([{ ...ok, chunkCount: 2 }])).not.toBeNull();
    expect(validateFiles([{ ...ok, chunkSize: 10 }])).not.toBeNull();
    expect(validateFiles([{ ...ok, size: -1 }])).not.toBeNull();
    expect(validateFiles([])).not.toBeNull();
  });
  it('sanitises file names', () => {
    expect(sanitizeFileName('../../etc/passwd', 'x')).not.toContain('/');
    expect(sanitizeFileName('..', 'fallback')).toBe('fallback');
    expect(sanitizeFileName('con.txt', 'x')).toBe('_con.txt');
  });
});

describe('integrity', () => {
  it('hash-of-hashes root depends on content and order', async () => {
    const a = new HashTable(2);
    const b = new HashTable(2);
    const h1 = await sha256(new Uint8Array([1]));
    const h2 = await sha256(new Uint8Array([2]));
    a.set(0, h1);
    a.set(1, h2);
    b.set(0, h2);
    b.set(1, h1);
    expect(await a.root()).not.toBe(await b.root());
    expect(toHex(h1)).toHaveLength(64);
  });
  it('transfer id is stable for same files', async () => {
    const f = [{ name: 'a', size: 1, lastModified: 2 }];
    expect(await computeTransferId(f, 10)).toBe(await computeTransferId(f, 10));
    expect(await computeTransferId(f, 10)).not.toBe(await computeTransferId(f, 11));
  });
});

describe('metrics/backoff', () => {
  it('computes speed and eta', () => {
    let t = 0;
    const m = new SpeedMeter(5000, () => t);
    m.record(0);
    t = 1000;
    m.record(1000);
    expect(m.current).toBe(1000);
    expect(m.etaSeconds(5000)).toBe(5);
  });
  it('backoff grows, is capped and jittered', () => {
    expect(backoffDelay(0, 1000, 30000, () => 1)).toBe(1000);
    expect(backoffDelay(10, 1000, 30000, () => 1)).toBe(30000);
    expect(backoffDelay(3, 1000, 30000, () => 0)).toBe(0);
  });
});

describe('transfer end-to-end over loopback', () => {
  it('transfers multiple files and verifies content', async () => {
    const files = [randomFile('a.bin', CHUNK * 10 + 123, 1), randomFile('b.bin', CHUNK * 3, 2), randomFile('empty.bin', 0)];
    const t = await setup(files);
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => t.snaps().s.status === 'complete' && t.snaps().r.status === 'complete');
    for (const [i, f] of files.entries()) {
      expect(toHex(t.factory.sinks[i]!.buf)).toBe(toHex(new Uint8Array(await f.arrayBuffer())));
      expect(t.factory.sinks[i]!.closed).toBe(true);
    }
    expect(t.snaps().s.bytesDone).toBe(t.snaps().s.totalBytes);
  });

  it('ignores duplicate chunks (no duplicate disk writes)', async () => {
    const files = [randomFile('a.bin', CHUNK * 8, 3)];
    const t = await setup(files);
    t.link.tamper = (b) => [b, b];
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => t.snaps().r.status === 'complete');
    expect(t.factory.sinks[0]!.bytesWritten).toBe(CHUNK * 8);
  });

  it('detects corrupt chunks, NACKs and retries them', async () => {
    const files = [randomFile('a.bin', CHUNK * 8, 4)];
    const t = await setup(files);
    t.link.tamper = (b, n) => {
      if (n !== 2) return [b];
      const c = b.slice(0);
      new Uint8Array(c)[FRAME_HEADER + 5]! ^= 0xff; // flip payload bits only
      return [c];
    };
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => t.snaps().s.status === 'complete');
    expect(t.snaps().s.retries).toBeGreaterThan(0);
    expect(toHex(t.factory.sinks[0]!.buf)).toBe(toHex(new Uint8Array(await files[0]!.arrayBuffer())));
  });

  it('handles reordered/late chunks by index', async () => {
    const files = [randomFile('a.bin', CHUNK * 6, 5)];
    const t = await setup(files);
    const held: ArrayBuffer[] = [];
    t.link.tamper = (b, n) => {
      if (n === 0) {
        held.push(b);
        return [];
      }
      if (n === 1) return [b, ...held.splice(0)]; // chunk 0 arrives after chunk 1
      return [b];
    };
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => t.snaps().s.status === 'complete');
    expect(toHex(t.factory.sinks[0]!.buf)).toBe(toHex(new Uint8Array(await files[0]!.arrayBuffer())));
  });

  it('resumes after a mid-transfer disconnect without resending written chunks', async () => {
    const files = [randomFile('big.bin', CHUNK * 400, 6)];
    const t = await setup(files);
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => (t.snaps().r?.chunksDone ?? 0) > 40);
    t.disconnect();
    await sleep(20);
    const written = t.factory.sinks[0]!.writes.length;
    expect(written).toBeLessThan(400);
    expect(t.snaps().s.status).toBe('interrupted');
    t.connect(); // same sessions, new "channel"
    await until(() => t.snaps().s.status === 'complete' && t.snaps().r.status === 'complete');
    const w = t.factory.sinks[0]!.writes;
    expect(new Set(w).size).toBe(w.length); // each chunk written exactly once across both connections
    expect(t.factory.sinks[0]!.bytesWritten).toBe(CHUNK * 400);
    expect(toHex(t.factory.sinks[0]!.buf)).toBe(toHex(new Uint8Array(await files[0]!.arrayBuffer())));
  });

  it('resumes when the sender is recreated from re-selected files (page reload)', async () => {
    const f = randomFile('big.bin', CHUNK * 300, 7);
    const t = await setup([f]);
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => (t.snaps().r?.chunksDone ?? 0) > 30);
    t.disconnect();
    await sleep(20);

    // brand-new sender session for the same file
    let sSnap!: TransferSnapshot;
    const ss2 = await SenderSession.create([f], { onSnapshot: (s) => (sSnap = s), onStalled: () => void 0 }, CHUNK);
    expect(ss2.id).toBe(t.ss.id);
    t.link.open = true;
    const origToSender = (d: string | ArrayBuffer) => ss2.onMessage(d);
    const link2 = new Link((d) => t.rs.onMessage(d), origToSender);
    ss2.attach(link2.senderSide);
    t.rs.attach(link2.receiverSide);
    ss2.start();
    await until(() => sSnap.status === 'complete');
    const w = t.factory.sinks[0]!.writes;
    expect(new Set(w).size).toBe(w.length);
    expect(t.factory.sinks[0]!.bytesWritten).toBe(CHUNK * 300);
    expect(toHex(t.factory.sinks[0]!.buf)).toBe(toHex(new Uint8Array(await f.arrayBuffer())));
  });

  it('keeps sender in-flight data bounded by the window', async () => {
    const files = [randomFile('a.bin', CHUNK * 300, 8)];
    const t = await setup(files);
    // receiver never acks until we allow: drop receiver→sender acks
    let drop = true;
    const orig = t.link.receiverSide.send;
    t.link.receiverSide.send = (d) => {
      if (drop && typeof d === 'string' && d.includes('"ack"')) return;
      orig(d);
    };
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await sleep(300);
    expect(t.link.chunksSent).toBeLessThanOrEqual(128 + 1); // START_WINDOW
    drop = false;
  });

  it('reports an error and stops when disk writes fail', async () => {
    const files = [randomFile('a.bin', CHUNK * 4, 9)];
    const t = await setup(files);
    const failing: SinkFactory = {
      create: async (name) => ({
        name,
        write: async () => {
          throw new Error('No space left on device');
        },
        close: async () => {},
        abort: async () => {},
      }),
    };
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(failing);
    await until(() => t.snaps().r.status === 'error');
    expect(t.snaps().r.message).toMatch(/disk space/i);
    await until(() => t.snaps().s.status === 'cancelled');
  });

  it('spreads chunks over parallel lanes and survives a lane dying mid-transfer', async () => {
    const files = [randomFile('lanes.bin', CHUNK * 300, 11)];
    const t = await setup(files);
    const lane2 = new Link(
      (d) => t.rs.onMessage(d),
      (d) => t.ss.onMessage(d),
    );
    const lane3 = new Link(
      (d) => t.rs.onMessage(d),
      (d) => t.ss.onMessage(d),
    );
    t.connect();
    t.ss.addLane(lane2.senderSide);
    t.ss.addLane(lane3.senderSide);
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    await t.rs.accept(t.factory);
    await until(() => lane2.chunksSent > 5 && t.link.chunksSent > 5);
    expect(lane3.chunksSent).toBeGreaterThan(0);
    lane2.open = false; // lane dies: in-flight chunks on it never arrive
    t.ss.removeLane(lane2.senderSide);
    await until(() => t.snaps().s.status === 'complete' && t.snaps().r.status === 'complete');
    expect(toHex(t.factory.sinks[0]!.buf)).toBe(toHex(new Uint8Array(await files[0]!.arrayBuffer())));
  });

  it('receiver can reject an offer', async () => {
    const t = await setup([randomFile('a.bin', 100, 1)]);
    t.connect();
    t.ss.start();
    await until(() => t.snaps().r?.status === 'waiting');
    t.rs.reject();
    await until(() => t.snaps().s.status === 'rejected');
  });
});
