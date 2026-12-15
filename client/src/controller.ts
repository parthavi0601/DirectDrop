import {
  DirectorySinkFactory,
  MEMORY_FALLBACK_LIMIT,
  MemorySinkFactory,
  supportsDirectoryWriting,
} from './lib/diskWriter';
import type { Transport } from './lib/flow';
import { PeerLink, type LinkState, type SignalMsg } from './lib/peer';
import { ReceiverSession, type OfferInfo } from './lib/receiver';
import { SenderSession } from './lib/sender';
import { Signaling, createRoomRequest, fetchIceServers, type Role } from './lib/signaling';
import { clearSession, saveSession } from './lib/sessionStore';
import { type TransferSnapshot, emptySnapshot } from './lib/types';

/** Parallel WebRTC connections. Override with ?lanes=1..6 (1 = single connection) to compare speeds. */
const LANES = Math.min(6, Math.max(1, Number(new URLSearchParams(location.search).get('lanes')) || 4));

export interface AppState {
  screen: 'home' | 'room';
  role: Role | null;
  roomId: string;
  shareLink: string;
  signaling: 'offline' | 'online';
  peerOnline: boolean;
  link: LinkState;
  files: { name: string; size: number }[];
  snapshot: TransferSnapshot;
  offer: OfferInfo | null;
  destination: string | null;
  fsSupported: boolean;
  notice: string;
  error: string;
  speedTest: string;
  lanes: number;
}

const initial = (): AppState => ({
  screen: 'home',
  role: null,
  roomId: '',
  shareLink: '',
  signaling: 'offline',
  peerOnline: false,
  link: { connection: 'idle', route: 'unknown', attempt: 0 },
  files: [],
  snapshot: emptySnapshot(),
  offer: null,
  destination: null,
  fsSupported: supportsDirectoryWriting(),
  notice: '',
  error: '',
  speedTest: '',
  lanes: 0,
});

export function parseJoinInput(input: string): { roomId: string; token: string } | null {
  const m = input.trim().match(/([A-Za-z0-9]{8})[/.:#\s-]+([A-Za-z0-9_-]{32})\s*$/);
  return m ? { roomId: m[1]!.toUpperCase(), token: m[2]! } : null;
}

/** Glue between UI and the transfer/connection modules. Holds no protocol logic itself. */
export class Controller {
  state: AppState = initial();
  private listeners = new Set<() => void>();
  private signaling: Signaling | null = null;
  private link: PeerLink | null = null;
  private links: PeerLink[] = [];
  private laneTransports = new Map<number, Transport>();
  private sender: SenderSession | null = null;
  private receiver: ReceiverSession | null = null;
  private transport: Transport | null = null;
  private files: File[] = [];
  private dir: FileSystemDirectoryHandle | null = null;
  private creds: { roomId: string; token: string } | null = null;

  /** Lane 0 first; extra lanes only once lane 0 is healthy, so setup isn't slowed by N simultaneous negotiations. */
  private pokeAll(): void {
    this.link?.poke(true);
    if (!this.link?.healthy) return;
    for (const l of this.links.slice(1)) l.poke(true);
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
  getState = () => this.state;
  private set(p: Partial<AppState>) {
    this.state = { ...this.state, ...p };
    for (const l of this.listeners) l();
  }

  async createRoom(): Promise<void> {
    try {
      this.set({ error: '' });
      const r = await createRoomRequest();
      const link = `${location.origin}${location.pathname}#/join/${r.roomId}/${r.receiverToken}`;
      await saveSession({ role: 'sender', roomId: r.roomId, token: r.senderToken, receiverToken: r.receiverToken, savedAt: Date.now() });
      this.enter('sender', r.roomId, r.senderToken, link);
    } catch (e) {
      this.set({ error: e instanceof Error ? e.message : 'Could not create room' });
    }
  }

  async join(input: string): Promise<void> {
    const p = parseJoinInput(input);
    if (!p) return this.set({ error: 'Paste the full join link or code (ROOMID.TOKEN).' });
    await saveSession({ role: 'receiver', roomId: p.roomId, token: p.token, savedAt: Date.now() });
    this.enter('receiver', p.roomId, p.token, '');
  }

  restore(s: { role: Role; roomId: string; token: string; receiverToken?: string }): void {
    const link = s.receiverToken ? `${location.origin}${location.pathname}#/join/${s.roomId}/${s.receiverToken}` : '';
    this.enter(s.role, s.roomId, s.token, link);
    this.set({
      notice:
        s.role === 'sender'
          ? 'Rejoined your room. Re-select the same files to continue an interrupted transfer.'
          : 'Rejoined room. Note: data from a previous page session cannot be resumed after a reload; ask the sender to restart.',
    });
  }

  private enter(role: Role, roomId: string, token: string, shareLink: string): void {
    this.leaveInternal();
    this.creds = { roomId, token };
    this.set({ ...initial(), screen: 'room', role, roomId, shareLink });

    this.signaling = new Signaling(roomId, token, {
      onStatus: (c) => {
        this.set({ signaling: c ? 'online' : 'offline' });
        if (c && this.state.peerOnline) this.pokeAll();
      },
      onPeer: (online) => {
        this.set({ peerOnline: online });
        if (online) this.pokeAll();
      },
      onSignal: (d) => {
        const lane = (d as { lane?: number } | null)?.lane ?? 0;
        void this.links[lane]?.onSignal(d as SignalMsg);
      },
      onAuthError: (e) => {
        this.set({ error: e === 'unauthorized' ? 'This room does not exist, has expired, or the code is wrong.' : `Signaling error: ${e}` });
        if (e === 'unauthorized') void clearSession();
      },
    });

    // Lane 0 is the control + data connection; lanes 1..N-1 are extra parallel data connections that
    // multiply throughput on lossy / high-latency paths (each has its own congestion window).
    const makeLane = (lane: number): PeerLink =>
      new PeerLink(
        role,
        (m) => this.signaling?.send({ ...m, lane }) ?? false,
        () => fetchIceServers(roomId, token),
        lane === 0
          ? {
              onChannel: (t) => {
                this.transport = t;
                this.set({ lanes: this.laneTransports.size + 1 });
                this.sender?.attach(t);
                for (const l of this.laneTransports.values()) this.sender?.addLane(l);
                this.receiver?.attach(t);
              },
              onChannelClosed: () => {
                this.transport = null;
                this.set({ lanes: this.laneTransports.size });
                this.sender?.detach();
                this.receiver?.detach();
              },
              onMessage: (d) => {
                this.sender?.onMessage(d);
                this.receiver?.onMessage(d);
              },
              onState: (link) => {
                this.set({ link });
                if (link.connection === 'connected') this.pokeAll();
              },
            }
          : {
              onChannel: (t) => {
                this.laneTransports.set(lane, t);
                this.sender?.addLane(t);
                this.set({ lanes: this.laneTransports.size + (this.transport ? 1 : 0) });
              },
              onChannelClosed: () => {
                const t = this.laneTransports.get(lane);
                this.laneTransports.delete(lane);
                if (t) this.sender?.removeLane(t);
                this.set({ lanes: this.laneTransports.size + (this.transport ? 1 : 0) });
              },
              onMessage: (d) => {
                this.sender?.onMessage(d);
                this.receiver?.onMessage(d);
              },
              onState: () => undefined,
            },
      );
    this.links = Array.from({ length: LANES }, (_, i) => makeLane(i));
    this.link = this.links[0] ?? null;

    if (role === 'receiver') {
      this.receiver = new ReceiverSession({
        onSnapshot: (snapshot) => this.set({ snapshot }),
        onOffer: (offer) => this.set({ offer }),
        onStalled: () => this.link?.forceReconnect(),
      });
    }
    this.signaling.connect();
  }

  // ---- sender ------------------------------------------------------------
  async setFiles(list: File[]): Promise<void> {
    if (this.state.role !== 'sender') return;
    this.sender?.dispose();
    this.files = list;
    this.set({ files: list.map((f) => ({ name: f.name, size: f.size })), snapshot: emptySnapshot() });
    if (list.length === 0) {
      this.sender = null;
      return;
    }
    const s = await SenderSession.create(list, {
      onSnapshot: (snapshot) => this.set({ snapshot }),
      onStalled: () => this.link?.forceReconnect(),
    });
    this.sender = s;
    if (this.transport) s.attach(this.transport);
    for (const l of this.laneTransports.values()) s.addLane(l);
  }

  startTransfer(): void {
    this.sender?.start();
  }

  // ---- receiver ----------------------------------------------------------
  async pickFolder(): Promise<void> {
    if (!supportsDirectoryWriting()) return;
    try {
      this.dir = await window.showDirectoryPicker({ mode: 'readwrite' });
      this.set({ destination: this.dir.name });
    } catch {
      /* user cancelled */
    }
  }

  async acceptOffer(allowMemory: boolean): Promise<void> {
    const offer = this.state.offer;
    if (!offer || !this.receiver) return;
    if (this.dir) {
      this.set({ offer: null });
      await this.receiver.accept(new DirectorySinkFactory(this.dir));
    } else if (allowMemory) {
      const tooBig = offer.files.find((f) => f.size > MEMORY_FALLBACK_LIMIT);
      if (tooBig) return this.set({ error: `"${tooBig.name}" is too large for the in-memory fallback. Use Chrome or Edge.` });
      this.set({ offer: null });
      await this.receiver.accept(new MemorySinkFactory());
    }
  }

  declineOffer(): void {
    this.set({ offer: null });
    this.receiver?.reject();
  }

  // ---- shared ------------------------------------------------------------
  pause(): void {
    this.sender?.pause();
    this.receiver?.pause();
  }
  resume(): void {
    this.sender?.resume();
    this.receiver?.resume();
  }
  cancel(): void {
    this.sender?.cancel();
    this.receiver?.cancel();
  }

  leave(): void {
    this.leaveInternal();
    void clearSession();
    this.state = initial();
    for (const l of this.listeners) l();
  }

  private leaveInternal(): void {
    this.sender?.dispose();
    this.receiver?.dispose();
    this.link?.close();
    for (const l of this.links) l.close();
    this.links = [];
    this.laneTransports.clear();
    this.signaling?.close();
    this.sender = this.receiver = null;
    this.link = null;
    this.signaling = null;
    this.transport = null;
    this.files = [];
    this.dir = null;
    this.creds = null;
  }

  dismissError(): void {
    this.set({ error: '' });
  }

  /** Raw link test: pushes dummy frames (ignored by the peer) for ~8 s with backpressure. Touches no disk and no file. */
  async runSpeedTest(): Promise<void> {
    const t = this.transport;
    if (!t) return this.set({ speedTest: 'Not connected yet.' });
    if (['transferring', 'waiting'].includes(this.state.snapshot.status)) return this.set({ speedTest: 'Not while a transfer is running.' });
    const lanes = [t, ...this.laneTransports.values()];
    const frame = new ArrayBuffer(64 * 1024); // first byte 0 = not a chunk frame, receiver drops it
    const t0 = performance.now();
    let sent = 0;
    this.set({ speedTest: 'Testing for 8 seconds…' });
    try {
      const pump = async (lane: Transport) => {
        while (performance.now() - t0 < 8000 && this.transport === t) {
          const left = 8000 - (performance.now() - t0);
          if (left <= 0) break;
          await Promise.race([lane.waitForDrain(1024 * 1024), new Promise((r) => setTimeout(r, left))]);
          if (performance.now() - t0 >= 8000 || this.transport !== t) break;
          lane.send(frame);
          sent += frame.byteLength;
        }
      };
      await Promise.all(lanes.map(pump));
      const secs = (performance.now() - t0) / 1000;
      const delivered = Math.max(0, sent - lanes.reduce((a, l) => a + l.bufferedAmount, 0));
      const rate = delivered / secs;
      this.set({ speedTest: `Raw link speed (${lanes.length} connection(s)): ${(rate / 1024 / 1024).toFixed(2)} MB/s (${((rate * 8) / 1e6).toFixed(1)} Mbit/s), ${this.state.link.route}` });
    } catch {
      this.set({ speedTest: 'Test interrupted.' });
    }
  }
}
