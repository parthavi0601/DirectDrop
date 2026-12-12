/** Chunk-presence bitmap. One bit per chunk; serialisable for resume. */
export class ChunkBitmap {
  readonly bits: Uint8Array;
  private _count = 0;

  constructor(readonly size: number, bits?: Uint8Array) {
    this.bits = bits && bits.length === Math.ceil(size / 8) ? bits : new Uint8Array(Math.ceil(size / 8));
    if (bits) for (let i = 0; i < size; i++) if (this.has(i)) this._count++;
  }

  get count(): number {
    return this._count;
  }
  get complete(): boolean {
    return this._count === this.size;
  }

  has(i: number): boolean {
    if (i < 0 || i >= this.size) return false;
    return ((this.bits[i >> 3] ?? 0) & (1 << (i & 7))) !== 0;
  }

  /** @returns true if the bit was newly set */
  set(i: number): boolean {
    if (i < 0 || i >= this.size || this.has(i)) return false;
    this.bits[i >> 3] = (this.bits[i >> 3] ?? 0) | (1 << (i & 7));
    this._count++;
    return true;
  }

  clear(): void {
    this.bits.fill(0);
    this._count = 0;
  }

  /** First unset index >= from, or -1. */
  nextMissing(from: number): number {
    for (let i = Math.max(0, from); i < this.size; i++) if (!this.has(i)) return i;
    return -1;
  }

  toBase64(): string {
    let s = '';
    for (let i = 0; i < this.bits.length; i += 0x8000) {
      s += String.fromCharCode(...this.bits.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  static fromBase64(size: number, b64: string): ChunkBitmap | null {
    try {
      const bin = atob(b64);
      if (bin.length !== Math.ceil(size / 8)) return null;
      const bits = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bits[i] = bin.charCodeAt(i);
      return new ChunkBitmap(size, bits);
    } catch {
      return null;
    }
  }
}
