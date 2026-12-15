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
  private sender: SenderSession | null = null;
  private receiver: ReceiverSession | null = null;
  private transport: Transport | null = null;
  private files: File[] = [];
  private dir: FileSystemDirectoryHandle | null = null;
  private creds: { roomId: string; token: string } | null = null;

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
        if (c) this.link?.poke(true);
      },
      onPeer: (online) => {
        this.set({ peerOnline: online });
        if (online) this.link?.poke(true);
      },
      onSignal: (d) => void this.link?.onSignal(d as SignalMsg),
      onAuthError: (e) => {
        this.set({ error: e === 'unauthorized' ? 'This room does not exist, has expired, or the code is wrong.' : `Signaling error: ${e}` });
        if (e === 'unauthorized') void clearSession();
      },
    });

    this.link = new PeerLink(
      role,
      (m) => this.signaling?.send(m) ?? false,
      () => fetchIceServers(roomId, token),
      {
        onChannel: (t) => {
          this.transport = t;
          this.sender?.attach(t);
          this.receiver?.attach(t);
        },
        onChannelClosed: () => {
          this.transport = null;
          this.sender?.detach();
          this.receiver?.detach();
        },
        onMessage: (d) => {
          this.sender?.onMessage(d);
          this.receiver?.onMessage(d);
        },
        onState: (link) => this.set({ link }),
      },
    );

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
    const frame = new ArrayBuffer(64 * 1024); // first byte 0 = not a chunk frame, receiver drops it
    const t0 = performance.now();
    let sent = 0;
    this.set({ speedTest: 'Testing for 8 seconds…' });
    try {
      while (performance.now() - t0 < 8000 && this.transport === t) {
        await t.waitForDrain(1024 * 1024);
        t.send(frame);
        sent += frame.byteLength;
      }
      const secs = (performance.now() - t0) / 1000;
      const delivered = Math.max(0, sent - t.bufferedAmount);
      const rate = delivered / secs;
      this.set({ speedTest: `Raw link speed: ${(rate / 1024 / 1024).toFixed(2)} MB/s (${(rate * 8 / 1e6).toFixed(1)} Mbit/s), ${this.state.link.route}` });
    } catch {
      this.set({ speedTest: 'Test interrupted.' });
    }
  }
}
