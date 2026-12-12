import { type Socket, io } from 'socket.io-client';

export type Role = 'sender' | 'receiver';

export interface SignalingHandlers {
  onStatus(connected: boolean): void;
  onPeer(online: boolean): void;
  onSignal(data: unknown): void;
  onAuthError(error: string): void;
}

export const API_BASE: string = (import.meta.env?.VITE_SERVER_URL as string | undefined) ?? '';

export interface CreatedRoom {
  roomId: string;
  senderToken: string;
  receiverToken: string;
  expiresAt: number;
}

export async function createRoomRequest(): Promise<CreatedRoom> {
  const res = await fetch(`${API_BASE}/api/rooms`, { method: 'POST' });
  if (!res.ok) throw new Error(res.status === 429 ? 'Too many requests, try again shortly.' : `Server error (${res.status})`);
  return (await res.json()) as CreatedRoom;
}

let lastIce: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];

/** Fetches short-lived ICE/TURN credentials. Falls back to the last known set if the server is unreachable. */
export async function fetchIceServers(roomId: string, token: string): Promise<RTCIceServer[]> {
  try {
    const res = await fetch(`${API_BASE}/api/ice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId, token }),
    });
    if (res.ok) lastIce = ((await res.json()) as { iceServers: RTCIceServer[] }).iceServers;
  } catch {
    /* signaling/API offline: reuse cached servers */
  }
  return lastIce;
}

/** Socket.IO wrapper with exponential-backoff reconnection and automatic room re-join. */
export class Signaling {
  private socket: Socket | null = null;
  connected = false;
  role: Role | null = null;

  constructor(private roomId: string, private token: string, private h: SignalingHandlers) {}

  connect(): void {
    const s = io(API_BASE || undefined, {
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30_000,
      randomizationFactor: 0.5,
      transports: ['websocket', 'polling'],
    });
    this.socket = s;
    s.on('connect', () => {
      s.emit('join', { roomId: this.roomId, token: this.token }, (r: { ok: boolean; error?: string; role?: Role; peerOnline?: boolean }) => {
        if (!r?.ok) {
          this.h.onAuthError(r?.error ?? 'join failed');
          if (r?.error === 'unauthorized' || r?.error === 'invalid') s.close();
          return;
        }
        this.connected = true;
        this.role = r.role ?? null;
        this.h.onStatus(true);
        this.h.onPeer(Boolean(r.peerOnline));
      });
    });
    s.on('disconnect', () => {
      this.connected = false;
      this.h.onStatus(false);
    });
    s.on('peer-online', () => this.h.onPeer(true));
    s.on('peer-offline', () => this.h.onPeer(false));
    s.on('signal', (d: unknown) => this.h.onSignal(d));
  }

  send(data: unknown): boolean {
    if (!this.socket || !this.connected) return false;
    this.socket.emit('signal', data);
    return true;
  }

  close(): void {
    this.socket?.close();
    this.socket = null;
    this.connected = false;
  }
}
