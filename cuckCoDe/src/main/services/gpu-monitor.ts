// nvidia-smi poller (no electron).
import { execFile } from 'node:child_process';
import type { GpuStats } from '../../shared/types';

const INTERVAL_MS = 2500;
const QUERY = 'name,memory.used,memory.total,utilization.gpu,temperature.gpu';

/** Parses one csv line of `nvidia-smi --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(out: string, ts = Date.now()): GpuStats | null {
  const line = out.split(/\r?\n/).find((l) => l.trim());
  if (!line) return null;
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 4) return null;
  const used = Number(parts[1]);
  const total = Number(parts[2]);
  if (!Number.isFinite(used) || !Number.isFinite(total)) return null;
  const util = Number(parts[3]);
  const temp = Number(parts[4]);
  return {
    name: parts[0],
    memUsedMiB: used,
    memTotalMiB: total,
    utilPct: Number.isFinite(util) ? util : 0,
    tempC: Number.isFinite(temp) ? temp : null,
    ts,
  };
}

export class GpuMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private last: GpuStats | null = null;
  private busy = false;

  constructor(private readonly emit: (stats: GpuStats | null) => void) {}

  query(): Promise<GpuStats | null> {
    return new Promise((resolve) => {
      execFile(
        'nvidia-smi',
        [`--query-gpu=${QUERY}`, '--format=csv,noheader,nounits'],
        { windowsHide: true, timeout: 2000 },
        (err, stdout) => resolve(err ? null : parseNvidiaSmi(String(stdout))),
      );
    });
  }

  get(): GpuStats | null {
    return this.last;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.last = await this.query();
      this.emit(this.last);
    } finally {
      this.busy = false;
    }
  }

  /** Starts polling (call while the window is visible). */
  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
