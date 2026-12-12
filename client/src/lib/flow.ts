/** Exponential backoff with full jitter. */
export function backoffDelay(attempt: number, baseMs = 1000, maxMs = 30_000, rand: () => number = Math.random): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(rand() * ceiling);
}

/** A resettable "wake me up" primitive for async loops. */
export class Signal {
  private waiters: (() => void)[] = [];
  notify(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
  wait(timeoutMs = 1000): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, timeoutMs);
      const self = this;
      function done() {
        clearTimeout(t);
        const i = self.waiters.indexOf(done);
        if (i >= 0) self.waiters.splice(i, 1);
        resolve();
      }
      this.waiters.push(done);
    });
  }
}

/** Transport abstraction over an RTCDataChannel (and in-memory loopbacks for tests). */
export interface Transport {
  send(data: string | ArrayBuffer): void;
  readonly bufferedAmount: number;
  readonly maxMessageSize: number;
  /** Resolves when bufferedAmount <= highWater, or the transport closes. */
  waitForDrain(highWater: number): Promise<void>;
}
