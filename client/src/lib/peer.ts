import { type Transport, backoffDelay } from './flow';
import type { Role } from './signaling';

export type SignalMsg =
  | { k: 'offer'; gen: number; sdp: string; fresh: boolean }
  | { k: 'answer'; gen: number; sdp: string }
  | { k: 'ice'; gen: number; candidate: RTCIceCandidateInit | null }
  | { k: 'reconnect' };

export interface LinkState {
  connection: 'idle' | 'connecting' | 'connected' | 'reconnecting';
  route: 'direct' | 'relayed' | 'unknown';
  attempt: number;
}

export interface LinkHandlers {
  onChannel(t: Transport): void;
  onChannelClosed(): void;
  onMessage(d: string | ArrayBuffer): void;
  onState(s: LinkState): void;
}

const HIGH_LOW_THRESHOLD = 4 * 1024 * 1024;
/** Open the site with ?relay=1 (on both sides) to force TURN relaying, e.g. to compare against a poor direct path. */
const FORCE_RELAY = typeof location !== 'undefined' && new URLSearchParams(location.search).get('relay') === '1';
const CONNECT_TIMEOUT_MS = 15_000;
const DISCONNECT_GRACE_MS = 3_000;

export function channelTransport(dc: RTCDataChannel, maxMessageSize: number): Transport {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = HIGH_LOW_THRESHOLD;
  return {
    send: (d) => (typeof d === 'string' ? dc.send(d) : dc.send(d)),
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    maxMessageSize,
    waitForDrain(high) {
      if (dc.bufferedAmount <= high || dc.readyState !== 'open') return Promise.resolve();
      dc.bufferedAmountLowThreshold = Math.min(HIGH_LOW_THRESHOLD, Math.floor(high / 2));
      return new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setInterval> | null = null;
        const done = () => {
          if (timer) clearInterval(timer);
          dc.removeEventListener('bufferedamountlow', done);
          dc.removeEventListener('close', done);
          resolve();
        };
        timer = setInterval(() => {
          if (dc.bufferedAmount <= high || dc.readyState !== 'open') done();
        }, 100);
        dc.addEventListener('bufferedamountlow', done);
        dc.addEventListener('close', done);
      });
    },
  };
}

/**
 * Owns the RTCPeerConnection lifecycle. The sender is always the offerer.
 * Recovery ladder: ICE restart → brand-new connection, with exponential backoff + full jitter.
 * Once the channel is open, no signaling traffic is needed for data flow.
 */
export class PeerLink {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private gen = 0;
  private attempt = 0;
  private closed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private state: LinkState = { connection: 'idle', route: 'unknown', attempt: 0 };
  private busy = false;

  constructor(
    private role: Role,
    private sendSignal: (m: SignalMsg) => boolean,
    private getIce: () => Promise<RTCIceServer[]>,
    private h: LinkHandlers,
  ) {}

  get isOpen(): boolean {
    return this.dc?.readyState === 'open';
  }

  /** Channel open AND ICE transport alive. */
  get healthy(): boolean {
    const s = this.pc?.iceConnectionState;
    return this.isOpen && (s === 'connected' || s === 'completed');
  }

  /** Called when peer presence / signaling availability changes. */
  poke(immediate = true): void {
    if (this.closed || this.healthy) return;
    if (immediate && !this.busy) {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.attempt = 0;
    }
    this.scheduleReconnect(immediate);
  }

  /** Application-level stall: tear the (apparently open) channel down and rebuild. */
  forceReconnect(): void {
    if (this.closed) return;
    if (this.isOpen) this.h.onChannelClosed();
    this.teardown();
    this.attempt = 0;
    this.setState({ connection: 'reconnecting' });
    this.scheduleReconnect(true);
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    this.teardown();
    this.setState({ connection: 'idle' });
  }

  async onSignal(m: SignalMsg): Promise<void> {
    if (this.closed) return;
    try {
      if (m.k === 'reconnect') {
        if (this.role === 'sender' && !this.healthy) this.scheduleReconnect(true);
      } else if (m.k === 'offer' && this.role === 'receiver') {
        await this.handleOffer(m);
      } else if (m.k === 'answer' && this.role === 'sender') {
        if (m.gen !== this.gen || !this.pc) return;
        await this.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        await this.flushIce();
      } else if (m.k === 'ice') {
        if (m.gen !== this.gen || !this.pc) return;
        if (!m.candidate) return;
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(m.candidate).catch(() => undefined);
        else this.pendingIce.push(m.candidate);
      }
    } catch (e) {
      console.warn('signal handling failed', e);
      this.scheduleReconnect(false);
    }
  }

  // ---- connection building ----------------------------------------------
  private async newPc(): Promise<RTCPeerConnection> {
    this.teardown();
    const pc = new RTCPeerConnection({ iceServers: await this.getIce(), iceCandidatePoolSize: 2, iceTransportPolicy: FORCE_RELAY ? 'relay' : 'all' });
    this.pc = pc;
    this.pendingIce = [];
    const gen = this.gen;
    pc.onicecandidate = (e) => void this.sendSignal({ k: 'ice', gen, candidate: e.candidate ? e.candidate.toJSON() : null });
    pc.oniceconnectionstatechange = () => this.onIceState(pc);
    pc.onconnectionstatechange = () => this.onIceState(pc);
    return pc;
  }

  private async startFresh(): Promise<void> {
    this.gen++;
    const pc = await this.newPc();
    const dc = pc.createDataChannel('transfer', { ordered: true });
    this.bindChannel(dc, pc);
    await this.sendOffer(pc, false, true);
  }

  private async restartIce(): Promise<void> {
    if (!this.pc || this.pc.signalingState === 'closed') return this.startFresh();
    await this.sendOffer(this.pc, true, false);
  }

  private async sendOffer(pc: RTCPeerConnection, iceRestart: boolean, fresh: boolean): Promise<void> {
    const offer = await pc.createOffer({ iceRestart });
    await pc.setLocalDescription(offer);
    if (!this.sendSignal({ k: 'offer', gen: this.gen, sdp: offer.sdp ?? '', fresh })) throw new Error('signaling offline');
  }

  private async handleOffer(m: Extract<SignalMsg, { k: 'offer' }>): Promise<void> {
    if (m.fresh || m.gen !== this.gen || !this.pc) {
      this.gen = m.gen;
      const pc = await this.newPc();
      pc.ondatachannel = (e) => this.bindChannel(e.channel, pc);
    }
    const pc = this.pc;
    if (!pc) return;
    await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
    await this.flushIce();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.sendSignal({ k: 'answer', gen: this.gen, sdp: answer.sdp ?? '' });
    this.setState({ connection: this.state.connection === 'connected' ? 'connected' : 'connecting' });
  }

  private async flushIce(): Promise<void> {
    const list = this.pendingIce;
    this.pendingIce = [];
    for (const c of list) await this.pc?.addIceCandidate(c).catch(() => undefined);
  }

  private bindChannel(dc: RTCDataChannel, pc: RTCPeerConnection): void {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      if (this.dc !== dc) return;
      this.attempt = 0;
      const max = pc.sctp?.maxMessageSize ?? 262144;
      this.h.onChannel(channelTransport(dc, max));
      this.setState({ connection: 'connected', attempt: 0 });
      this.startStats();
    };
    dc.onclose = () => {
      if (this.dc !== dc || this.closed) return;
      this.h.onChannelClosed();
      this.setState({ connection: 'reconnecting' });
      this.scheduleReconnect(false);
    };
    dc.onmessage = (e: MessageEvent<string | ArrayBuffer>) => this.h.onMessage(e.data);
    if (dc.readyState === 'open') dc.onopen?.(new Event('open'));
  }

  // ---- health & recovery --------------------------------------------------
  private onIceState(pc: RTCPeerConnection): void {
    if (pc !== this.pc || this.closed) return;
    const s = pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') {
      if (this.graceTimer) clearTimeout(this.graceTimer);
      if (this.retryTimer && this.healthy) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      if (this.healthy) {
        this.attempt = 0;
        this.setState({ connection: 'connected', attempt: 0 });
      }
    } else if (s === 'disconnected') {
      this.setState({ connection: 'reconnecting' });
      this.graceTimer && clearTimeout(this.graceTimer);
      this.graceTimer = setTimeout(() => {
        if (pc === this.pc && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') this.scheduleReconnect(true);
      }, DISCONNECT_GRACE_MS);
    } else if (s === 'failed' || s === 'closed') {
      this.setState({ connection: 'reconnecting' });
      this.scheduleReconnect(true);
    }
  }

  private scheduleReconnect(immediate: boolean): void {
    if (this.closed || this.retryTimer) return;
    const delay = immediate && this.attempt === 0 ? 0 : backoffDelay(this.attempt);
    this.setState({ connection: this.state.connection === 'connected' ? 'reconnecting' : this.state.connection === 'idle' ? 'connecting' : this.state.connection, attempt: this.attempt });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.reconnectNow();
    }, delay);
  }

  private async reconnectNow(): Promise<void> {
    if (this.closed || this.healthy || this.busy) return;
    this.busy = true;
    const n = this.attempt++;
    try {
      if (this.role === 'receiver') {
        this.sendSignal({ k: 'reconnect' }); // sender (offerer) drives recovery
      } else if (n % 3 === 2 || !this.pc || !this.pc.remoteDescription || this.pc.iceConnectionState === 'closed' || n === 0) {
        await this.startFresh();
      } else {
        await this.restartIce();
      }
    } catch (e) {
      console.warn('reconnect attempt failed', e);
    } finally {
      this.busy = false;
    }
    // if this attempt doesn't produce an open channel in time, try again with a longer backoff
    this.retryTimer && clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.healthy) this.scheduleReconnect(false);
    }, CONNECT_TIMEOUT_MS);
    this.setState({ connection: this.state.connection === 'idle' ? 'connecting' : 'reconnecting', attempt: this.attempt });
  }

  private startStats(): void {
    this.statsTimer && clearInterval(this.statsTimer);
    const probe = async () => {
      const pc = this.pc;
      if (!pc) return;
      try {
        const stats = await pc.getStats();
        let pairId: string | undefined;
        stats.forEach((r) => {
          if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId as string;
        });
        let pair: Record<string, unknown> | undefined;
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && (r.id === pairId || (!pairId && r.nominated && r.state === 'succeeded'))) pair = r;
        });
        const local = pair ? (stats.get(pair.localCandidateId as string) as Record<string, unknown> | undefined) : undefined;
        const remote = pair ? (stats.get(pair.remoteCandidateId as string) as Record<string, unknown> | undefined) : undefined;
        const relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
        this.setState({ route: local ? (relayed ? 'relayed' : 'direct') : 'unknown' });
      } catch {
        /* ignore */
      }
    };
    void probe();
    this.statsTimer = setInterval(() => void probe(), 5000);
  }

  private setState(p: Partial<LinkState>): void {
    const next = { ...this.state, ...p };
    if (next.connection === this.state.connection && next.route === this.state.route && next.attempt === this.state.attempt) return;
    this.state = next;
    this.h.onState(next);
  }

  private clearTimers(): void {
    for (const t of [this.retryTimer, this.graceTimer]) t && clearTimeout(t);
    this.retryTimer = this.graceTimer = null;
    this.statsTimer && clearInterval(this.statsTimer);
    this.statsTimer = null;
  }

  private teardown(): void {
    const { pc, dc } = this;
    this.pc = this.dc = null;
    if (dc) dc.onopen = dc.onclose = dc.onmessage = null;
    if (pc) {
      pc.onicecandidate = pc.oniceconnectionstatechange = pc.onconnectionstatechange = pc.ondatachannel = null;
      try {
        dc?.close();
        pc.close();
      } catch {
        /* already closed */
      }
    }
  }
}
