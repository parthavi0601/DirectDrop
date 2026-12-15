import { HASH_LEN } from './integrity';

export const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KiB avoids Chrome SCTP max-message stalls; frame = 41 B + payload
export const MIN_CHUNK_SIZE = 16 * 1024;
export const MAX_CHUNK_SIZE = 250 * 1024;
export const FRAME_HEADER = 1 + 4 + 4 + HASH_LEN;
export const MAX_FILES = 1000;
export const FRAME_CHUNK = 1;

export interface FileMeta {
  index: number;
  name: string;
  size: number;
  lastModified: number;
  chunkSize: number;
  chunkCount: number;
}

export type Control =
  | { t: 'offer'; transferId: string; files: FileMeta[] }
  | { t: 'accept'; transferId: string; have: { f: number; bitmap: string }[]; done: number[] }
  | { t: 'reject'; transferId: string }
  | { t: 'ack'; f: number; chunks: number[] }
  | { t: 'nack'; f: number; i: number }
  | { t: 'file-done'; f: number; root: string }
  | { t: 'file-result'; f: number; ok: boolean; reason?: string }
  | { t: 'pause' }
  | { t: 'resume' }
  | { t: 'cancel' }
  | { t: 'ping'; ts: number }
  | { t: 'pong'; ts: number };

export function chunkLength(meta: FileMeta, i: number): number {
  return Math.min(meta.chunkSize, meta.size - i * meta.chunkSize);
}

export function chunkCountFor(size: number, chunkSize: number): number {
  return Math.ceil(size / chunkSize);
}

export function encodeChunk(f: number, i: number, hash: Uint8Array, payload: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(FRAME_HEADER + payload.length);
  const view = new DataView(buf);
  view.setUint8(0, FRAME_CHUNK);
  view.setUint32(1, f);
  view.setUint32(5, i);
  const u8 = new Uint8Array(buf);
  u8.set(hash, 9);
  u8.set(payload, FRAME_HEADER);
  return buf;
}

export interface DecodedChunk {
  f: number;
  i: number;
  hash: Uint8Array;
  payload: Uint8Array;
}

export function decodeChunk(buf: ArrayBuffer): DecodedChunk | null {
  if (buf.byteLength < FRAME_HEADER) return null;
  const view = new DataView(buf);
  if (view.getUint8(0) !== FRAME_CHUNK) return null;
  return {
    f: view.getUint32(1),
    i: view.getUint32(5),
    hash: new Uint8Array(buf, 9, HASH_LEN),
    payload: new Uint8Array(buf, FRAME_HEADER),
  };
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function parseControl(text: string): Control | null {
  if (text.length > 4 * 1024 * 1024) return null;
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!m || typeof m !== 'object') return null;
  const c = m as Record<string, unknown>;
  switch (c.t) {
    case 'offer':
      return typeof c.transferId === 'string' && Array.isArray(c.files) ? (m as Control) : null;
    case 'accept':
      return typeof c.transferId === 'string' && Array.isArray(c.have) && Array.isArray(c.done) ? (m as Control) : null;
    case 'reject':
      return typeof c.transferId === 'string' ? (m as Control) : null;
    case 'ack':
      return isInt(c.f) && Array.isArray(c.chunks) && c.chunks.every(isInt) ? (m as Control) : null;
    case 'nack':
      return isInt(c.f) && isInt(c.i) ? (m as Control) : null;
    case 'file-done':
      return isInt(c.f) && typeof c.root === 'string' ? (m as Control) : null;
    case 'file-result':
      return isInt(c.f) && typeof c.ok === 'boolean' ? (m as Control) : null;
    case 'ping':
    case 'pong':
      return isInt(c.ts) ? (m as Control) : null;
    case 'pause':
    case 'resume':
    case 'cancel':
      return m as Control;
    default:
      return null;
  }
}

/** Strip path components / reserved characters so a peer can never choose a path. */
export function sanitizeFileName(name: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  let s = name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = `_${s}`;
  if (s.length > 200) s = s.slice(0, 200);
  return s || fallback;
}

/** Validate offered metadata from the (untrusted) peer. Returns an error string or null. */
export function validateFiles(files: FileMeta[]): string | null {
  if (files.length === 0 || files.length > MAX_FILES) return 'invalid file count';
  for (const [n, f] of files.entries()) {
    if (!f || typeof f.name !== 'string' || f.index !== n) return 'invalid file index';
    if (f.name.length === 0 || f.name.length > 1024) return 'invalid file name';
    if (!isInt(f.size) || !isInt(f.lastModified)) return 'invalid file size';
    if (!isInt(f.chunkSize) || f.chunkSize < MIN_CHUNK_SIZE || f.chunkSize > MAX_CHUNK_SIZE) return 'invalid chunk size';
    if (f.chunkCount !== chunkCountFor(f.size, f.chunkSize)) return 'chunk count mismatch';
    if (f.chunkCount > 0xffffffff) return 'file too large';
  }
  return null;
}
