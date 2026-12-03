import { AdbClient } from './client.ts';
import type { BatteryInfo, MemInfo } from './parsers.ts';

export interface MonitorSample {
  readonly timestampMs: number;
  readonly label: string;
  readonly pssMb: number | null;
  readonly batteryLevel: number | null;
  readonly batteryTempC: number | null;
  readonly memInfo?: MemInfo;
  readonly batteryInfo?: BatteryInfo;
}

export interface PerformanceMonitorOptions {
  readonly serial: string;
  readonly packageName: string | null;
  readonly client: AdbClient;
  /** Sampling interval in ms (1000–2000ms recommended; default 1500ms). */
  readonly intervalMs?: number;
  readonly maxSamples?: number;
  readonly onSample: (samples: readonly MonitorSample[], error: string | null) => void;
}

/**
 * Managed periodic sampler for `dumpsys meminfo <pkg>` and `dumpsys battery`.
 * Strictly clears its timer and discards in-flight results on `stop()` so no
 * background sampling remains when leaving the Monitor tab or exiting.
 */
export class PerformanceMonitor {
  readonly serial: string;
  readonly #client: AdbClient;
  readonly #intervalMs: number;
  readonly #maxSamples: number;
  readonly #onSample: PerformanceMonitorOptions['onSample'];

  #packageName: string | null;
  #samples: MonitorSample[] = [];
  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlight = false;
  #stopped = false;
  #generation = 0;

  constructor(options: PerformanceMonitorOptions) {
    this.serial = options.serial;
    this.#packageName = options.packageName;
    this.#client = options.client;
    this.#intervalMs = Math.max(1000, Math.min(2000, options.intervalMs ?? 1500));
    this.#maxSamples = options.maxSamples ?? 40;
    this.#onSample = options.onSample;
  }

  get running(): boolean {
    return this.#timer !== null && !this.#stopped;
  }

  setPackageName(pkg: string | null): void {
    if (this.#packageName === pkg) return;
    this.#packageName = pkg;
    this.#generation += 1;
    this.#samples = [];
    if (!this.#stopped) {
      void this.#tick();
    }
  }

  start(): void {
    if (this.#timer !== null || this.#stopped) return;
    void this.#tick();
    this.#timer = setInterval(() => {
      void this.#tick();
    }, this.#intervalMs);
  }

  stop(): void {
    this.#stopped = true;
    this.#generation += 1;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  clear(): void {
    this.#samples = [];
    this.#onSample([], null);
  }

  async #tick(): Promise<void> {
    if (this.#stopped || this.#inFlight) return;
    this.#inFlight = true;
    const gen = this.#generation;
    const pkg = this.#packageName;

    try {
      const [batteryRes, memRes] = await Promise.allSettled([
        this.#client.getBatteryInfo(this.serial),
        pkg ? this.#client.getMemInfo(this.serial, pkg) : Promise.resolve(undefined),
      ]);

      if (this.#stopped || gen !== this.#generation) return;

      let error: string | null = null;
      let batteryInfo: BatteryInfo | undefined;
      let memInfo: MemInfo | undefined;

      if (batteryRes.status === 'fulfilled') {
        batteryInfo = batteryRes.value;
      } else {
        error =
          batteryRes.reason instanceof Error
            ? batteryRes.reason.message
            : String(batteryRes.reason);
      }

      if (memRes.status === 'fulfilled') {
        memInfo = memRes.value;
      } else if (!error) {
        error =
          memRes.reason instanceof Error ? memRes.reason.message : String(memRes.reason);
      }

      const now = new Date();
      const label = `${String(now.getMinutes()).padStart(2, '0')}:${String(
        now.getSeconds(),
      ).padStart(2, '0')}`;

      const sample: MonitorSample = {
        timestampMs: now.getTime(),
        label,
        pssMb: memInfo?.totalPssMb ?? null,
        batteryLevel: batteryInfo?.level ?? null,
        batteryTempC: batteryInfo?.temperatureC ?? null,
        ...(memInfo ? { memInfo } : {}),
        ...(batteryInfo ? { batteryInfo } : {}),
      };

      this.#samples =
        this.#samples.length >= this.#maxSamples
          ? [...this.#samples.slice(1), sample]
          : [...this.#samples, sample];

      this.#onSample(this.#samples, error);
    } finally {
      this.#inFlight = false;
    }
  }
}
