/** Rolling speed / ETA meter. Samples are cumulative byte counts. */
export class SpeedMeter {
  private samples: { t: number; bytes: number }[] = [];
  private startedAt = 0;
  private startBytes = 0;

  constructor(private windowMs = 5000, private now: () => number = () => Date.now()) {}

  reset(bytes = 0): void {
    this.samples = [];
    this.startedAt = 0;
    this.startBytes = bytes;
  }

  record(totalBytes: number): void {
    const t = this.now();
    if (!this.startedAt) this.startedAt = t;
    this.samples.push({ t, bytes: totalBytes });
    const cutoff = t - this.windowMs;
    while (this.samples.length > 2 && (this.samples[0]?.t ?? t) < cutoff) this.samples.shift();
  }

  /** bytes/s over the recent window; 0 if idle. */
  get current(): number {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.t === first.t) return 0;
    if (this.now() - last.t > this.windowMs) return 0;
    return ((last.bytes - first.bytes) * 1000) / (last.t - first.t);
  }

  get average(): number {
    const last = this.samples[this.samples.length - 1];
    if (!last || !this.startedAt || last.t === this.startedAt) return 0;
    return ((last.bytes - this.startBytes) * 1000) / (last.t - this.startedAt);
  }

  etaSeconds(remaining: number): number | null {
    const s = this.current || this.average;
    return s > 0 ? remaining / s : null;
  }
}

export function formatBytes(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

export function formatDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '–';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}
