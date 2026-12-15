import { ChunkBitmap } from './bitmap';
import type { SinkFactory, FileSink } from './diskWriter';
import { Signal, type Transport } from './flow';
import { HashTable, equalBytes, sha256 } from './integrity';
import { SpeedMeter } from './metrics';
import {
  type Control,
  type FileMeta,
  chunkLength,
  decodeChunk,
  parseControl,
  sanitizeFileName,
  validateFiles,
} from './protocol';
import { type TransferSnapshot, type TransferStatus, emptySnapshot } from './types';

const ACK_BATCH = 32;
const ACK_DELAY_MS = 100;
const WRITE_BATCH_BYTES = 2 * 1024 * 1024;
const WRITE_FLUSH_MS = 150;
const STALL_MS = 20_000;

export interface OfferInfo {
  transferId: string;
  files: { name: string; size: number }[];
}

export interface ReceiverEvents {
  onSnapshot(s: TransferSnapshot): void;
  onOffer(o: OfferInfo): void;
  onStalled(): void;
}

interface Active {
  transferId: string;
  metas: FileMeta[];
  sinks: (FileSink | null)[];
  bitmaps: ChunkBitmap[];
  hashes: HashTable[];
  verified: Set<number>;
}

/**
 * Receiver side. Chunks are hash-verified, written to the sink and only then acknowledged, so the sender's
 * window bounds our memory regardless of disk speed. State survives connection loss (attach/detach).
 */
export class ReceiverSession {
  private transport: Transport | null = null;
  private pending: { transferId: string; files: FileMeta[] } | null = null;
  private active: Active | null = null;
  private queue: Promise<void> = Promise.resolve();
  private acks = new Map<number, number[]>();
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private writeBuf: { f: number; startChunk: number; nextChunk: number; parts: Uint8Array[]; hashes: Uint8Array[]; bytes: number } | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRx = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private meter = new SpeedMeter();
  private snap: TransferSnapshot = emptySnapshot();
  private localPaused = false;
  private remotePaused = false;
  private terminal = false;
  private retries = 0;
  private generation = 0;
  private current = 0;
  private wake = new Signal();

  constructor(private ev: ReceiverEvents) {}

  attach(t: Transport): void {
    this.transport = t;
    this.lastRx = Date.now();
    this.watchdog && clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.active && !this.terminal && Date.now() - this.lastRx > STALL_MS) {
        this.lastRx = Date.now();
        this.ev.onStalled();
      }
    }, 5000);
    if (this.active && !this.terminal) this.publish('waiting', 'Reconnected, resuming…');
  }

  detach(): void {
    this.transport = null;
    this.watchdog && clearInterval(this.watchdog);
    this.watchdog = null;
    this.acks.clear();
    if (this.active && !this.terminal) this.publish('interrupted', 'Connection lost. Progress is kept; reconnecting…');
  }

  dispose(): void {
    this.detach();
    void this.abortSinks();
    this.terminal = true;
  }

  /** User approves the pending offer; factory writes into the chosen destination. */
  async accept(factory: SinkFactory): Promise<void> {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    await this.abortSinks();
    const sinks: (FileSink | null)[] = [];
    try {
      for (const m of p.files) {
        sinks.push(await factory.create(sanitizeFileName(m.name, `file-${m.index}`), m.size));
      }
    } catch (e) {
      for (const s of sinks) await s?.abort();
      this.finish('error', `Cannot create destination file: ${e instanceof Error ? e.message : String(e)}`);
      this.send({ t: 'cancel' });
      return;
    }
    this.active = {
      transferId: p.transferId,
      metas: p.files,
      sinks,
      bitmaps: p.files.map((m) => new ChunkBitmap(m.chunkCount)),
      hashes: p.files.map((m) => new HashTable(m.chunkCount)),
      verified: new Set(),
    };
    this.retries = 0;
    this.meter.reset(0);
    this.sendAccept();
    this.publish('transferring', '');
  }

  reject(): void {
    const p = this.pending;
    this.pending = null;
    if (p) this.send({ t: 'reject', transferId: p.transferId });
    this.finish('rejected', 'You declined the transfer');
  }

  pause(): void {
    this.localPaused = true;
    this.send({ t: 'pause' });
    this.publish('paused', 'Paused');
  }
  resume(): void {
    this.localPaused = false;
    this.send({ t: 'resume' });
    this.publish('transferring', '');
  }
  cancel(): void {
    this.send({ t: 'cancel' });
    void this.abortSinks();
    this.finish('cancelled', 'Transfer cancelled');
  }

  onMessage(data: string | ArrayBuffer): void {
    this.lastRx = Date.now();
    const gen = this.generation;
    this.queue = this.queue
      .then(() => (gen === this.generation ? this.handle(data) : undefined))
      .catch((e) => this.fail(e));
  }

  // ---- internals ---------------------------------------------------------
  private send(c: Control): void {
    try {
      this.transport?.send(JSON.stringify(c));
    } catch {
      /* channel closing */
    }
  }

  private sendAccept(): void {
    const a = this.active;
    if (!a) return;
    this.send({
      t: 'accept',
      transferId: a.transferId,
      have: a.bitmaps.flatMap((bm, f) => (bm.count > 0 && !a.verified.has(f) ? [{ f, bitmap: bm.toBase64() }] : [])),
      done: [...a.verified],
    });
  }

  private async handle(data: string | ArrayBuffer): Promise<void> {
    if (this.terminal) return;
    if (typeof data !== 'string') return this.onChunk(data);
    const c = parseControl(data);
    if (!c) return;
    switch (c.t) {
      case 'offer':
        return this.onOffer(c);
      case 'file-done':
        return this.onFileDone(c.f, c.root);
      case 'ping':
        return this.send({ t: 'pong', ts: c.ts });
      case 'pause':
        this.remotePaused = true;
        return this.publish(this.snap.status, 'Sender paused');
      case 'resume':
        this.remotePaused = false;
        return this.publish(this.snap.status, '');
      case 'cancel':
        await this.abortSinks();
        return this.finish('cancelled', 'Sender cancelled the transfer');
      default:
        return;
    }
  }

  private async onOffer(c: Extract<Control, { t: 'offer' }>): Promise<void> {
    if (this.active && this.active.transferId === c.transferId) {
      await this.flushWrites();
      this.sendAccept(); // resume: tell sender what we already have
      this.publish(this.localPaused ? 'paused' : 'transferring', '');
      return;
    }
    if (this.pending?.transferId === c.transferId) return;
    const err = validateFiles(c.files);
    if (err) {
      this.send({ t: 'reject', transferId: c.transferId });
      return this.publish('error', `Invalid offer from sender: ${err}`);
    }
    this.pending = { transferId: c.transferId, files: c.files };
    this.publish('waiting', 'Incoming transfer – review and accept.');
    this.ev.onOffer({ transferId: c.transferId, files: c.files.map((f) => ({ name: f.name, size: f.size })) });
  }

  private async onChunk(buf: ArrayBuffer): Promise<void> {
    const a = this.active;
    const d = decodeChunk(buf);
    if (!a || !d) return;
    const meta = a.metas[d.f];
    const bm = a.bitmaps[d.f];
    const ht = a.hashes[d.f];
    const sink = a.sinks[d.f];
    if (!meta || !bm || !ht || !sink || a.verified.has(d.f)) return;
    if (d.i >= meta.chunkCount || d.payload.length !== chunkLength(meta, d.i)) return; // malformed
    if (bm.has(d.i)) return this.queueAck(d.f, d.i); // duplicate: re-ack, don't rewrite
    const wb = this.writeBuf;
    if (wb && wb.f === d.f && d.i >= wb.startChunk && d.i < wb.nextChunk) return; // already buffered
    const actual = await sha256(d.payload);
    if (!equalBytes(actual, d.hash)) {
      this.retries++;
      this.send({ t: 'nack', f: d.f, i: d.i });
      return;
    }
    if (this.writeBuf && (this.writeBuf.f !== d.f || this.writeBuf.nextChunk !== d.i)) {
      await this.flushWrites();
    }
    const cur = this.writeBuf ?? (this.writeBuf = { f: d.f, startChunk: d.i, nextChunk: d.i, parts: [], hashes: [], bytes: 0 });
    cur.parts.push(d.payload.slice());
    cur.hashes.push(actual);
    cur.nextChunk++;
    cur.bytes += d.payload.length;
    if (cur.bytes >= WRITE_BATCH_BYTES) {
      await this.flushWrites();
    } else if (!this.writeTimer) {
      const gen = this.generation;
      this.writeTimer = setTimeout(() => {
        this.writeTimer = null;
        this.queue = this.queue.then(() => (gen === this.generation ? this.flushWrites() : undefined)).catch((e) => this.fail(e));
      }, WRITE_FLUSH_MS);
    }
  }

  private async flushWrites(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    const wb = this.writeBuf;
    const a = this.active;
    if (!wb || !a) {
      this.writeBuf = null;
      return;
    }
    this.writeBuf = null;
    const meta = a.metas[wb.f];
    const bm = a.bitmaps[wb.f];
    const ht = a.hashes[wb.f];
    const sink = a.sinks[wb.f];
    if (!meta || !bm || !ht || !sink || a.verified.has(wb.f)) return;
    let merged: Uint8Array;
    if (wb.parts.length === 1) {
      merged = wb.parts[0]!;
    } else {
      merged = new Uint8Array(wb.bytes);
      let off = 0;
      for (const p of wb.parts) {
        merged.set(p, off);
        off += p.length;
      }
    }
    await sink.write(wb.startChunk * meta.chunkSize, merged); // throws on disk error → fail()
    for (let k = 0; k < wb.parts.length; k++) {
      const idx = wb.startChunk + k;
      bm.set(idx);
      ht.set(idx, wb.hashes[k]!);
      this.queueAck(wb.f, idx);
    }
    this.current = wb.f;
    this.meter.record(this.bytesDone());
    this.publish('transferring', '');
  }

  private async onFileDone(f: number, root: string): Promise<void> {
    await this.flushWrites();
    const a = this.active;
    const bm = a?.bitmaps[f];
    const ht = a?.hashes[f];
    const sink = a?.sinks[f];
    if (!a || !bm || !ht || !sink) return;
    this.flushAcks();
    if (a.verified.has(f)) return this.send({ t: 'file-result', f, ok: true });
    if (!bm.complete) return this.send({ t: 'file-result', f, ok: false, reason: 'incomplete' });
    if ((await ht.root()) !== root) {
      bm.clear();
      ht.clear();
      this.retries++;
      return this.send({ t: 'file-result', f, ok: false, reason: 'hash mismatch' });
    }
    await sink.close();
    a.verified.add(f);
    this.send({ t: 'file-result', f, ok: true });
    if (a.verified.size === a.metas.length) this.finish('complete', 'All files received and verified');
    else this.publish(this.snap.status, '');
  }

  private queueAck(f: number, i: number): void {
    const list = this.acks.get(f) ?? [];
    list.push(i);
    this.acks.set(f, list);
    if (list.length >= ACK_BATCH) this.flushAcks();
    else if (!this.ackTimer) this.ackTimer = setTimeout(() => this.flushAcks(), ACK_DELAY_MS);
  }

  private flushAcks(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    for (const [f, chunks] of this.acks) if (chunks.length) this.send({ t: 'ack', f, chunks });
    this.acks.clear();
  }

  private async abortSinks(): Promise<void> {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    this.writeBuf = null;
    const a = this.active;
    this.active = null;
    if (!a) return;
    for (const [i, s] of a.sinks.entries()) if (s && !a.verified.has(i)) await s.abort();
  }

  private fail(e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    this.send({ t: 'cancel' });
    void this.abortSinks();
    this.finish('error', `Write failed: ${msg}. Check free disk space and permissions.`);
  }

  private bytesDone(): number {
    const a = this.active;
    if (!a) return 0;
    let n = 0;
    for (const [f, m] of a.metas.entries()) {
      const bm = a.bitmaps[f];
      if (!bm) continue;
      if (bm.complete) n += m.size;
      else if (bm.count > 0) n += bm.count * m.chunkSize - (bm.has(m.chunkCount - 1) ? m.chunkSize - chunkLength(m, m.chunkCount - 1) : 0);
    }
    return n;
  }

  private finish(status: TransferStatus, message: string): void {
    this.terminal = status !== 'rejected' ? true : this.terminal;
    this.generation++;
    this.flushAcks();
    this.watchdog && clearInterval(this.watchdog);
    this.watchdog = null;
    this.wake.notify();
    this.publish(status, message);
  }

  private publish(status: TransferStatus, message: string): void {
    const a = this.active;
    const metas = a?.metas ?? this.pending?.files ?? [];
    const total = metas.reduce((s, m) => s + m.size, 0);
    const done = this.bytesDone();
    this.snap = {
      ...this.snap,
      status,
      message,
      files: metas.map((m, i) => {
        const bm = a?.bitmaps[i];
        const bytes = bm ? (bm.complete ? m.size : Math.min(m.size, bm.count * m.chunkSize)) : 0;
        return { name: m.name, size: m.size, doneBytes: bytes, verified: a?.verified.has(i) ?? false };
      }),
      currentFile: this.current,
      bytesDone: done,
      totalBytes: total,
      speed: status === 'transferring' ? this.meter.current : 0,
      avgSpeed: this.meter.average,
      etaSeconds: this.meter.etaSeconds(total - done),
      chunksDone: a?.bitmaps.reduce((s, b) => s + b.count, 0) ?? 0,
      chunksTotal: metas.reduce((s, m) => s + m.chunkCount, 0),
      retries: this.retries,
      localPaused: this.localPaused,
      remotePaused: this.remotePaused,
    };
    this.ev.onSnapshot(this.snap);
  }
}
