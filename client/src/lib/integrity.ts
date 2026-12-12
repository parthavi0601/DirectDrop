export const HASH_LEN = 32;

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
}

export function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return d === 0;
}

/** Per-file store of chunk hashes (32 B/chunk; 40 GB @250 KiB ≈ 5 MB). */
export class HashTable {
  readonly data: Uint8Array;
  constructor(readonly chunkCount: number) {
    this.data = new Uint8Array(chunkCount * HASH_LEN);
  }
  set(i: number, h: Uint8Array): void {
    this.data.set(h, i * HASH_LEN);
  }
  get(i: number): Uint8Array {
    return this.data.subarray(i * HASH_LEN, (i + 1) * HASH_LEN);
  }
  clear(): void {
    this.data.fill(0);
  }
  /** Root = SHA-256 over all chunk hashes in index order (hash-of-hashes). */
  async root(): Promise<string> {
    return toHex(await sha256(this.data));
  }
}

/** Stable id for a set of files so that re-selecting the same files yields the same transfer. */
export async function computeTransferId(
  files: { name: string; size: number; lastModified: number }[],
  chunkSize: number,
): Promise<string> {
  const text = JSON.stringify([chunkSize, files.map((f) => [f.name, f.size, f.lastModified])]);
  return toHex(await sha256(new TextEncoder().encode(text))).slice(0, 32);
}
