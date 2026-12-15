import { ChunkBitmap } from './bitmap';
import { Signal, type Transport } from './flow';
import { HASH_LEN, HashTable, computeTransferId, sha256 } from './integrity';
import { SpeedMeter } from './metrics';
import {
  DEFAULT_CHUNK_SIZE,
  type Control,
  type FileMeta,
  chunkCountFor,
  chunkLength,
  encodeChunk,
  parseControl,
} from './protocol';
import { type TransferSnapshot, type TransferStatus, emptySnapshot } from './types';

const HIGH_WATER = 8 * 1024 * 1024; // per lane
const MIN_WINDOW = 32;
const START_WINDOW = 128;
const MAX_WINDOW = 512;
const PING_INTERVAL_MS = 5000;
const STALL_MS = 20_000;
const MAX_FILE_ATTEMPTS = 3;

export interface SenderEvents {
  onSnapshot(s: TransferSnapshot): void;
  /** Peer is unresponsive on an apparently open channel: caller should reconnect. */
  onStalled(): void;
}

/**
 * Sender side of a transfer. Stateless w.r.t. the connection: attach() a transport whenever a channel opens;
 * the receiver's accept{bitmap} tells us exactly what to (re)send.
 */
export class SenderSession {
  private transport: Transport | null = null;
  private epoch = 0;
  private started = false;
  private transferId = '';
  private metas: FileMeta[] = [];
  private confirmed: ChunkBitmap[] = [];
  private hashes: HashTable[] = [];
  private verified = new Set<number>();
  private inflight = new Map<string, Transport>(); // chunk key -> lane carrying it
  private lanes: Transport[] = []; // extra parallel connections (primary is this.transport)
  private laneIdx = 0;
  private resend: [number, number][] = [];
  private fileResult: { f: number; resolve: (r: { ok: boolean; reason?: string } | null) => void } | null = null;
  private wake = new Signal();
  private window = START_WINDOW;
  private acksSinceGrow = 0;
  private localPaused = false;
  private remotePaused = false;
  private lastRx = 0;
  private lastProgress = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private meter = new SpeedMeter();
  private snap: TransferSnapshot = emptySnapshot();
  private terminal = false;
  private runEpoch = -1;
  private rtt: number | null = null;

  private constructor(private files: File[], private chunkSize: number, private ev: SenderEvents) {}

  static async create(files: File[], ev: SenderEvents, chunkSize = DEFAULT_CHUNK_SIZE): Promise<SenderSession> {
    const s = new SenderSession(files, chunkSize, ev);
    s.metas = files.map((f, index) => ({
      index,
      name: f.name,
      size: f.size,
      lastModified: f.lastModified,
      chunkSize,
      chunkCount: chunkCountFor(f.size, chunkSize),
    }));
    s.transferId = await computeTransferId(s.metas, chunkSize);
    s.confirmed = s.metas.map((m) => new ChunkBitmap(m.chunkCount));
    s.hashes = s.metas.map((m) => new HashTable(m.chunkCount));
    s.publish('idle', '');
    return s;
  }

  get id(): string {
    return this.transferId;
  }

  /** User pressed "Start transfer". Offer is (re)sent on every attach. */
  start(): void {
    if (this.started || this.terminal) return;
    this.started = true;
    this.publish('waiting', 'Waiting for the receiver to accept…');
    this.sendOffer();
  }

  attach(t: Transport): void {
    this.epoch++;
    this.transport = t;
    this.inflight.clear();
    this.resend = [];
    this.fileResult?.resolve(null);
    this.fileResult = null;
    this.lastRx = this.lastProgress = Date.now();
    this.window = Math.max(MIN_WINDOW, this.window >> 1);
    this.pingTimer && clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.tick(), PING_INTERVAL_MS);
    this.wake.notify();
    if (this.started && !this.terminal) {
      this.sendOffer();
      this.publish(this.snap.status === 'interrupted' ? 'waiting' : this.snap.status, 'Reconnected, resuming…');
    }
  }

  detach(): void {
    this.epoch++;
    this.transport = null;
    this.fileResult?.resolve(null);
    this.fileResult = null;
    this.pingTimer && clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.wake.notify();
    if (this.started && !this.terminal && this.snap.status !== 'waiting') {
      this.publish('interrupted', 'Connection lost. Progress is kept; reconnecting…');
    }
  }

  /** Add / remove an extra parallel connection. Chunks on a lost lane are re-queued. */
  addLane(t: Transport): void {
    if (!this.lanes.includes(t)) this.lanes.push(t);
    this.wake.notify();
  }

  removeLane(t: Transport): void {
    this.lanes = this.lanes.filter((l) => l !== t);
    for (const [key, lane] of this.inflight) {
      if (lane !== t) continue;
      this.inflight.delete(key);
      const [f, i] = key.split(':').map(Number) as [number, number];
      this.resend.push([f, i]);
      this.snap.retries++;
    }
    this.wake.notify();
  }

  private pickLane(): Transport | null {
    const all = this.transport ? [this.transport, ...this.lanes] : this.lanes;
    if (all.length === 0) return null;
    const start = this.laneIdx++ % all.length;
    let best = all[start]!;
    for (let k = 1; k < all.length; k++) {
      const l = all[(start + k) % all.length]!;
      if (l.bufferedAmount < best.bufferedAmount) best = l;
    }
    return best;
  }

  pause(): void {
    this.localPaused = true;
    this.send({ t: 'pause' });
    this.publish('paused', 'Paused');
  }
  resume(): void {
    this.localPaused = false;
    this.send({ t: 'resume' });
    this.wake.notify();
    this.publish('transferring', '');
  }
  cancel(): void {
    this.send({ t: 'cancel' });
    this.finish('cancelled', 'Transfer cancelled');
  }

  dispose(): void {
    this.detach();
    this.terminal = true;
  }

  // ---- incoming ----------------------------------------------------------
  onMessage(data: string | ArrayBuffer): void {
    this.lastRx = Date.now();
    if (typeof data !== 'string') return;
    const c = parseControl(data);
    if (!c || this.terminal) return;
    switch (c.t) {
      case 'accept':
        return this.onAccept(c);
      case 'reject':
        return this.finish('rejected', 'Receiver declined the transfer');
      case 'ack':
        return this.onAck(c.f, c.chunks);
      case 'nack':
        return this.onNack(c.f, c.i);
      case 'file-result':
        if (this.fileResult?.f === c.f) {
          this.fileResult.resolve({ ok: c.ok, reason: c.reason });
          this.fileResult = null;
        }
        return;
      case 'pause':
        this.remotePaused = true;
        return this.publish(this.snap.status, 'Receiver paused');
      case 'resume':
        this.remotePaused = false;
        this.wake.notify();
        return this.publish(this.snap.status, '');
      case 'cancel':
        return this.finish('cancelled', 'Receiver cancelled the transfer');
      case 'ping':
        return this.send({ t: 'pong', ts: c.ts });
      case 'pong':
        this.rtt = Date.now() - c.ts;
        return;
      default:
        return;
    }
  }

  // ---- internals ---------------------------------------------------------
  private send(c: Control): void {
    try {
      this.transport?.send(JSON.stringify(c));
    } catch {
      /* channel closing; the link layer will detach us */
    }
  }

  private sendOffer(): void {
    this.send({ t: 'offer', transferId: this.transferId, files: this.metas });
  }

  private tick(): void {
    if (!this.transport) return;
    this.send({ t: 'ping', ts: Date.now() });
    const now = Date.now();
    const sending = this.snap.status === 'transferring' && !this.localPaused && !this.remotePaused;
    if (now - this.lastRx > STALL_MS || (sending && this.inflight.size > 0 && now - this.lastProgress > STALL_MS * 2)) {
      this.lastRx = this.lastProgress = now;
      this.ev.onStalled();
    }
  }

  private onAccept(c: Extract<Control, { t: 'accept' }>): void {
    if (c.transferId !== this.transferId || !this.started) return;
    this.verified = new Set(c.done.filter((n) => Number.isInteger(n) && n >= 0 && n < this.metas.length));
    for (const [n, bm] of this.confirmed.entries()) {
      bm.clear();
      if (this.verified.has(n)) for (let i = 0; i < bm.size; i++) bm.set(i);
    }
    for (const h of c.have) {
      const m = this.metas[h.f];
      const parsed = m && ChunkBitmap.fromBase64(m.chunkCount, h.bitmap);
      if (parsed) this.confirmed[h.f] = parsed;
    }
    this.meter.reset(this.bytesDone());
    this.publish(this.localPaused ? 'paused' : 'transferring', '');
    if (this.runEpoch !== this.epoch) {
      this.runEpoch = this.epoch;
      void this.run(this.epoch);
    } else this.wake.notify();
  }

  private onAck(f: number, chunks: number[]): void {
    const bm = this.confirmed[f];
    const m = this.metas[f];
    if (!bm || !m) return;
    for (const i of chunks) {
      this.inflight.delete(`${f}:${i}`);
      bm.set(i);
    }
    this.lastProgress = Date.now();
    if ((this.acksSinceGrow += chunks.length) >= 64 && this.window < MAX_WINDOW) {
      this.window = Math.min(MAX_WINDOW, this.window + 8); // additive increase
      this.acksSinceGrow = 0;
    }
    this.meter.record(this.bytesDone());
    this.wake.notify();
    this.publish(this.snap.status, '');
  }

  private onNack(f: number, i: number): void {
    this.inflight.delete(`${f}:${i}`);
    this.resend.push([f, i]);
    this.snap.retries++;
    this.window = Math.max(MIN_WINDOW, this.window >> 1); // multiplicative decrease
    this.wake.notify();
  }

  private alive(epoch: number): boolean {
    return epoch === this.epoch && !this.terminal && this.transport !== null;
  }

  /** One logical run per accept. Exits when the epoch changes (connection replaced) and is restarted by the next accept. */
  private async run(epoch: number): Promise<void> {
    try {
      for (const meta of this.metas) {
        if (this.verified.has(meta.index)) continue;
        let attempts = 0;
        for (;;) {
          if (!(await this.sendFile(meta, epoch))) return;
          const root = await this.rootFor(meta, epoch);
          if (root === null || !this.alive(epoch)) return;
          const resultP = new Promise<{ ok: boolean; reason?: string } | null>((resolve) => {
            this.fileResult = { f: meta.index, resolve };
          });
          this.send({ t: 'file-done', f: meta.index, root });
          const r = await resultP;
          if (!this.alive(epoch) || r === null) return;
          if (r.ok) {
            this.verified.add(meta.index);
            break;
          }
          if (++attempts >= MAX_FILE_ATTEMPTS) {
            return this.finish('error', `Integrity check failed for ${meta.name}: ${r.reason ?? 'mismatch'}`);
          }
          this.snap.retries++;
          this.confirmed[meta.index]?.clear();
          this.hashes[meta.index]?.clear();
        }
        this.publish(this.snap.status, '');
      }
      if (this.alive(epoch)) this.finish('complete', 'All files sent and verified');
    } catch (e) {
      if (this.alive(epoch)) this.finish('error', e instanceof Error ? e.message : String(e));
    }
  }

  private async sendFile(meta: FileMeta, epoch: number): Promise<boolean> {
    const bm = this.confirmed[meta.index];
    const ht = this.hashes[meta.index];
    const file = this.files[meta.index];
    if (!bm || !ht || !file) return false;
    this.snap.currentFile = meta.index;
    let cursor = 0;
    for (;;) {
      if (!this.alive(epoch)) return false;
      if (this.localPaused || this.remotePaused || this.inflight.size >= this.window) {
        await this.wake.wait(500);
        continue;
      }
      let i: number;
      const r = this.resend.shift();
      if (r) {
        if (r[0] !== meta.index) continue;
        i = r[1];
      } else {
        while (cursor < bm.size && (bm.has(cursor) || this.inflight.has(`${meta.index}:${cursor}`))) cursor++;
        if (cursor >= bm.size) break;
        i = cursor++;
      }
      const len = chunkLength(meta, i);
      const payload = new Uint8Array(await file.slice(i * meta.chunkSize, i * meta.chunkSize + len).arrayBuffer());
      if (payload.length !== len) throw new Error(`File "${meta.name}" changed on disk while sending`);
      const hash = await sha256(payload);
      ht.set(i, hash);
      const lane0 = this.pickLane();
      await lane0?.waitForDrain(HIGH_WATER); // after read+hash so disk/CPU work overlaps with network draining
      if (!this.alive(epoch)) return false;
      const out = lane0 && (lane0 === this.transport || this.lanes.includes(lane0)) ? lane0 : this.pickLane();
      if (!out) return false;
      this.inflight.set(`${meta.index}:${i}`, out);
      try {
        out.send(encodeChunk(meta.index, i, hash, payload));
      } catch {
        this.inflight.delete(`${meta.index}:${i}`);
        this.resend.push([meta.index, i]);
        if (out === this.transport) return false; // primary is gone; epoch will change
        this.lanes = this.lanes.filter((l) => l !== out);
      }
    }
    // wait for all outstanding chunks to be acked (or nacked/resent)
    while (!bm.complete) {
      if (!this.alive(epoch)) return false;
      const rs = this.resend.shift();
      if (rs && rs[0] === meta.index) {
        cursor = Math.min(cursor, rs[1]);
        this.resend.unshift(rs);
        return this.sendFile(meta, epoch);
      }
      await this.wake.wait(500);
    }
    return true;
  }

  /** Root over all chunk hashes; hashes of chunks skipped this session (already on the receiver) are computed by reading. */
  private async rootFor(meta: FileMeta, epoch: number): Promise<string | null> {
    const ht = this.hashes[meta.index];
    const file = this.files[meta.index];
    if (!ht || !file) return null;
    for (let i = 0; i < meta.chunkCount; i++) {
      if (!this.alive(epoch)) return null;
      if (ht.get(i).some((b) => b !== 0)) continue;
      const len = chunkLength(meta, i);
      const buf = new Uint8Array(await file.slice(i * meta.chunkSize, i * meta.chunkSize + len).arrayBuffer());
      ht.set(i, await sha256(buf));
    }
    return ht.root();
  }

  private bytesDone(): number {
    let n = 0;
    for (const [f, m] of this.metas.entries()) {
      const bm = this.confirmed[f];
      if (!bm) continue;
      if (bm.complete) n += m.size;
      else if (bm.count > 0) n += bm.count * m.chunkSize - (bm.has(m.chunkCount - 1) ? m.chunkSize - chunkLength(m, m.chunkCount - 1) : 0);
    }
    return n;
  }

  private finish(status: TransferStatus, message: string): void {
    this.terminal = true;
    this.pingTimer && clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.wake.notify();
    this.publish(status, message);
  }

  private publish(status: TransferStatus, message: string): void {
    const total = this.metas.reduce((a, m) => a + m.size, 0);
    const done = this.bytesDone();
    const prev = this.snap;
    this.snap = {
      ...prev,
      status,
      message: message || prev.message,
      files: this.metas.map((m, i) => {
        const bm = this.confirmed[i];
        const bytes = bm ? (bm.complete ? m.size : Math.min(m.size, bm.count * m.chunkSize)) : 0;
        return { name: m.name, size: m.size, doneBytes: bytes, verified: this.verified.has(i) };
      }),
      bytesDone: done,
      totalBytes: total,
      speed: status === 'transferring' ? this.meter.current : 0,
      avgSpeed: this.meter.average,
      etaSeconds: this.meter.etaSeconds(total - done),
      chunksDone: this.confirmed.reduce((a, b) => a + b.count, 0),
      chunksTotal: this.metas.reduce((a, m) => a + m.chunkCount, 0),
      localPaused: this.localPaused,
      remotePaused: this.remotePaused,
      rttMs: this.rtt,
    };
    if (status === 'complete' || status === 'cancelled' || status === 'error' || status === 'rejected') this.snap.message = message;
    else if (!message) this.snap.message = '';
    this.ev.onSnapshot(this.snap);
  }
}

export { HASH_LEN };
