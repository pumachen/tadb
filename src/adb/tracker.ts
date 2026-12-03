import net from 'node:net';
import { AdbClient } from './client.ts';
import {
  AdbStreamFrameParser,
  encodeAdbProtocolRequest,
  inferConnectionType,
  parseTrackDevicesPayload,
  type AdbDevice,
  type TrackedDeviceEntry,
} from './parsers.ts';

export interface AdbTrackerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly client?: AdbClient;
  readonly onChange: (devices: AdbDevice[]) => void;
  readonly onStatus?: (status: 'connecting' | 'connected' | 'reconnecting' | 'error', detail?: string) => void;
}

/**
 * Real-time ADB device tracker speaking `host:track-devices` directly over
 * `127.0.0.1:5037` TCP socket (zero polling subprocesses).
 * Automatically runs `adb start-server` and reconnects if the daemon is down.
 */
export class AdbDeviceTracker {
  readonly #host: string;
  readonly #port: number;
  readonly #client: AdbClient;
  readonly #onChange: (devices: AdbDevice[]) => void;
  readonly #onStatus?: AdbTrackerOptions['onStatus'];

  #socket: net.Socket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #attempt = 0;
  #refreshSeq = 0;
  #serverStartInFlight = false;

  constructor(options: AdbTrackerOptions) {
    this.#host = options.host ?? '127.0.0.1';
    this.#port = options.port ?? 5037;
    this.#client = options.client ?? new AdbClient();
    this.#onChange = options.onChange;
    this.#onStatus = options.onStatus;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#socket) {
      this.#socket.removeAllListeners();
      this.#socket.destroy();
      this.#socket = null;
    }
  }

  #connect(): void {
    if (this.#stopped) return;
    this.#onStatus?.(this.#attempt === 0 ? 'connecting' : 'reconnecting');

    const parser = new AdbStreamFrameParser();
    const socket = net.createConnection({ host: this.#host, port: this.#port });
    this.#socket = socket;

    socket.on('connect', () => {
      if (this.#stopped) {
        socket.destroy();
        return;
      }
      socket.write(encodeAdbProtocolRequest('host:track-devices'), 'utf8');
    });

    socket.on('data', (chunk: Buffer) => {
      if (this.#stopped) return;
      const events = parser.push(chunk);
      for (const ev of events) {
        if (ev.type === 'okay') {
          this.#attempt = 0;
          this.#onStatus?.('connected');
        } else if (ev.type === 'fail') {
          this.#onStatus?.('error', ev.message);
          socket.destroy();
        } else if (ev.type === 'payload') {
          const tracked = parseTrackDevicesPayload(ev.data);
          void this.#enrichAndEmit(tracked);
        }
      }
    });

    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (this.#stopped) return;
      if (err.code === 'ECONNREFUSED') {
        void this.#ensureServerStarted();
      } else {
        this.#onStatus?.('error', err.message);
      }
    });

    socket.on('close', () => {
      if (this.#socket === socket) {
        this.#socket = null;
      }
      if (!this.#stopped) {
        this.#scheduleReconnect();
      }
    });
  }

  async #ensureServerStarted(): Promise<void> {
    if (this.#serverStartInFlight || this.#stopped) return;
    this.#serverStartInFlight = true;
    this.#onStatus?.('reconnecting', 'Starting adb server…');
    try {
      await this.#client.startServer();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#onStatus?.('error', `Failed to start adb server: ${msg}`);
    } finally {
      this.#serverStartInFlight = false;
    }
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer !== null) return;
    const delayMs = Math.min(3000, 250 * 2 ** Math.min(this.#attempt, 4));
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#connect();
    }, delayMs);
  }

  async #enrichAndEmit(tracked: TrackedDeviceEntry[]): Promise<void> {
    const seq = ++this.#refreshSeq;

    if (tracked.length === 0) {
      this.#onChange([]);
      return;
    }

    // Fetch `adb devices -l` once per state-change event to populate model/product/connection
    let detailedBySerial = new Map<string, AdbDevice>();
    try {
      const detailed = await this.#client.devicesLong();
      detailedBySerial = new Map(detailed.map((d) => [d.serial, d]));
    } catch {
      // Fallback to raw tracked entries if enrichment fails
    }

    if (this.#stopped || seq !== this.#refreshSeq) return;

    const merged: AdbDevice[] = tracked.map((entry) => {
      const detail = detailedBySerial.get(entry.serial);
      if (detail) {
        return {
          ...detail,
          state: entry.state,
        };
      }
      return {
        serial: entry.serial,
        state: entry.state,
        connection: inferConnectionType(entry.serial),
      };
    });

    this.#onChange(merged);
  }
}
