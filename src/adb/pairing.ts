import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import QRCode from 'qrcode';
import type { AdbClient } from './client.ts';

export interface MdnsService {
  readonly instanceName: string;
  readonly serviceType: string;
  readonly host: string;
  readonly port: number;
  readonly address: string;
}

export interface QrPairingCredentials {
  readonly serviceName: string;
  readonly password: string;
  readonly payload: string;
}

export interface NormalizedHostPort {
  readonly host: string;
  readonly port: number;
  readonly address: string;
}

export type QrPairingStage =
  | 'idle'
  | 'waiting'
  | 'pairing'
  | 'connecting'
  | 'paired'
  | 'error';

export interface QrPairingState {
  readonly stage: QrPairingStage;
  readonly message: string;
  readonly pairedAddress?: string;
  readonly connectedAddress?: string;
}

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

function escapeWifiField(value: string): string {
  return value.replace(/([\\;,:"])/g, '\\$1');
}

/**
 * Build an Android 11+ Wireless Debugging QR code payload:
 * `WIFI:T:ADB;S:<serviceName>;P:<password>;;`
 */
export function buildQrPairingPayload(serviceName: string, password: string): string {
  const s = serviceName.trim();
  const p = password.trim();
  if (!s || !p) {
    throw new Error('QR pairing requires non-empty serviceName and password.');
  }
  return `WIFI:T:ADB;S:${escapeWifiField(s)};P:${escapeWifiField(p)};;`;
}

/**
 * Generate cryptographically random credentials for one Android Wireless Debugging QR session.
 * Note: Android's Settings QR scanner (`AdbQrCode.java`) requires `S:` to start with `studio-`.
 */
export function createQrPairingSession(): QrPairingCredentials {
  const suffix = randomBytes(5).toString('hex');
  const serviceName = `studio-${suffix}`;

  const pwBytes = randomBytes(12);
  let password = '';
  for (let i = 0; i < pwBytes.length; i++) {
    password += PASSWORD_ALPHABET[pwBytes[i]! % PASSWORD_ALPHABET.length]!;
  }

  return {
    serviceName,
    password,
    payload: buildQrPairingPayload(serviceName, password),
  };
}

/**
 * Render a QR code directly to an in-memory PNG `Uint8Array` (zero disk writes).
 */
export async function generateQrPng(payload: string): Promise<Uint8Array> {
  const buf = await QRCode.toBuffer(payload, {
    type: 'png',
    scale: 7,
    margin: 4,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#000000',
      light: '#FFFFFF',
    },
  });
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Parse `adb mdns services` output into structured mDNS service records.
 * Supports both IPv4 (`192.168.1.10:37123`) and IPv6 (`[fe80::1]:37123`).
 */
export function parseMdnsServices(output: string): MdnsService[] {
  const services: MdnsService[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of discovered mdns services') || line.startsWith('* ')) {
      continue;
    }

    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;

    const instanceName = parts[0]!;
    const serviceType = parts[1]!;
    const rawAddr = parts[2]!;

    const parsed = parseAddress(rawAddr);
    if (!parsed) continue;

    services.push({
      instanceName,
      serviceType,
      host: parsed.host,
      port: parsed.port,
      address: parsed.address,
    });
  }

  return services;
}

/**
 * Parse a macOS `dns-sd -B _adb-tls-pairing._tcp local.` output line.
 * Example: `22:30:01.123  Add  2  14 local.  _adb-tls-pairing._tcp.  studio-a1b2c3d4e5`
 */
export function parseDnsSdBrowseLine(line: string): {
  readonly action: 'Add' | 'Rmv';
  readonly instanceName: string;
} | null {
  const match = /^\S+\s+(Add|Rmv)\s+\d+\s+\d+\s+\S+\s+\S+\s+(.+)$/.exec(line.trim());
  if (!match) return null;
  const action = match[1] as 'Add' | 'Rmv';
  const instanceName = match[2]!.trim();
  if (!instanceName) return null;
  return { action, instanceName };
}

/**
 * Parse a macOS `dns-sd -L <instance> <type> local.` resolution line.
 * Example: `... can be reached at Pixel-8.local.:37123 (interface 14)`
 */
export function parseDnsSdLookupLine(line: string): {
  readonly hostname: string;
  readonly port: number;
} | null {
  const match = /\bcan be reached at\s+([^\s:]+):(\d+)\b/i.exec(line);
  if (!match) return null;
  const hostname = match[1]!.replace(/\.$/, '');
  const port = Number.parseInt(match[2]!, 10);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname, port };
}

function parseAddress(raw: string): NormalizedHostPort | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // IPv6 bracketed form: [fe80::1]:5555
  const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (ipv6Match) {
    const host = ipv6Match[1]!;
    const port = Number.parseInt(ipv6Match[2]!, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port, address: `[${host}]:${port}` };
  }

  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const host = trimmed.slice(0, lastColon).trim();
  const portStr = trimmed.slice(lastColon + 1).trim();
  if (!host || !/^\d+$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return { host, port, address: `${host}:${port}` };
}

/**
 * Validate and normalize a user-entered `host:port` string.
 * When `defaultPort` is provided (e.g. `5555` for `adb connect`), bare hosts are allowed.
 */
export function normalizeHostPort(
  input: string,
  defaultPort?: number,
): NormalizedHostPort {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('请输入设备 IP 与端口（例如 192.168.1.42:37123）');
  }
  if (/\s/.test(trimmed)) {
    throw new Error('IP:Port 格式不能包含空格');
  }

  const direct = parseAddress(trimmed);
  if (direct) return direct;

  if (defaultPort !== undefined && !trimmed.includes(':')) {
    return {
      host: trimmed,
      port: defaultPort,
      address: `${trimmed}:${defaultPort}`,
    };
  }

  throw new Error(`无效的地址格式：${trimmed}（期望 host:port，端口范围 1–65535）`);
}

/**
 * Validate a 6-digit Android wireless pairing code.
 */
export function normalizePairingCode(input: string): string {
  const compact = input.replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(compact)) {
    throw new Error('配对码应为 6 位数字');
  }
  return compact;
}

/**
 * Resolve a macOS Bonjour pairing service instance to an `IP:Port` address via `dns-sd -L`.
 */
async function resolveBonjourServiceDarwin(
  instanceName: string,
  serviceType: string,
  timeoutMs = 3500,
): Promise<NormalizedHostPort | null> {
  const proc = Bun.spawn(['/usr/bin/dns-sd', '-L', instanceName, serviceType, 'local.'], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  });

  const killProc = (): void => {
    try {
      proc.kill();
    } catch {
      // Ignore if already exited
    }
  };

  const timer = setTimeout(killProc, timeoutMs);
  try {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const parsed = parseDnsSdLookupLine(line);
        if (!parsed) continue;
        killProc();
        try {
          const resolved = await dns.lookup(parsed.hostname, { family: 4 });
          return {
            host: resolved.address,
            port: parsed.port,
            address: `${resolved.address}:${parsed.port}`,
          };
        } catch {
          return {
            host: parsed.hostname,
            port: parsed.port,
            address: `${parsed.hostname}:${parsed.port}`,
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    killProc();
  }
}

export interface QrPairingWatcherOptions {
  readonly client: AdbClient;
  readonly credentials: QrPairingCredentials;
  readonly intervalMs?: number;
  readonly onState: (state: QrPairingState) => void;
  readonly onDiscoveredConnectServices?: (services: MdnsService[]) => void;
}

/**
 * Watches `adb mdns services` (and macOS native Bonjour `dns-sd` as a parallel fallback)
 * for an Android device scanning the active QR code, automatically runs `adb pair` + `adb connect`,
 * and strictly cleans up its timers and child processes on `stop()`.
 */
export class QrPairingWatcher {
  readonly #client: AdbClient;
  readonly #credentials: QrPairingCredentials;
  readonly #intervalMs: number;
  readonly #onState: (state: QrPairingState) => void;
  readonly #onDiscoveredConnectServices?: (services: MdnsService[]) => void;

  #timer: ReturnType<typeof setInterval> | null = null;
  #bonjourProc: ReturnType<typeof Bun.spawn> | null = null;
  #inFlight = false;
  #stopped = false;
  #completed = false;

  constructor(options: QrPairingWatcherOptions) {
    this.#client = options.client;
    this.#credentials = options.credentials;
    this.#intervalMs = Math.max(800, options.intervalMs ?? 1200);
    this.#onState = options.onState;
    this.#onDiscoveredConnectServices = options.onDiscoveredConnectServices;
  }

  start(): void {
    if (this.#timer !== null || this.#stopped) return;
    this.#onState({
      stage: 'waiting',
      message: '等待手机扫描二维码（开发者选项 → 无线调试 → 使用二维码配对设备）…',
    });
    void this.#poll();
    this.#timer = setInterval(() => {
      void this.#poll();
    }, this.#intervalMs);

    if (process.platform === 'darwin') {
      this.#startDarwinBonjourWatcher();
    }
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#bonjourProc !== null) {
      try {
        this.#bonjourProc.kill();
      } catch {
        // Ignore if already exited
      }
      this.#bonjourProc = null;
    }
  }

  #startDarwinBonjourWatcher(): void {
    try {
      const proc = Bun.spawn(
        ['/usr/bin/dns-sd', '-B', '_adb-tls-pairing._tcp', 'local.'],
        {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'ignore',
        },
      );
      this.#bonjourProc = proc;

      void (async () => {
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (!this.#stopped && !this.#completed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              const entry = parseDnsSdBrowseLine(line);
              if (
                !entry ||
                entry.action !== 'Add' ||
                !entry.instanceName.startsWith(this.#credentials.serviceName)
              ) {
                continue;
              }
              const resolved = await resolveBonjourServiceDarwin(
                entry.instanceName,
                '_adb-tls-pairing._tcp',
              );
              if (resolved && !this.#stopped && !this.#completed) {
                await this.#executePairAndConnect(resolved);
              }
            }
          }
        } catch {
          // Ignore stream abort when stopped
        }
      })();
    } catch {
      // Non-fatal if dns-sd is unavailable
    }
  }

  async #poll(): Promise<void> {
    if (this.#stopped || this.#inFlight || this.#completed) return;
    this.#inFlight = true;

    try {
      const services = await this.#client.mdnsServices();
      if (this.#stopped) return;

      const connectServices = services.filter((s) =>
        s.serviceType.includes('_adb-tls-connect._tcp'),
      );
      this.#onDiscoveredConnectServices?.(connectServices);

      const pairingMatch = services.find(
        (s) =>
          s.serviceType.includes('_adb-tls-pairing._tcp') &&
          s.instanceName.startsWith(this.#credentials.serviceName),
      );

      if (!pairingMatch) return;
      await this.#executePairAndConnect({
        host: pairingMatch.host,
        port: pairingMatch.port,
        address: pairingMatch.address,
      });
    } catch {
      // Transient mdns query errors are ignored while polling
    } finally {
      this.#inFlight = false;
    }
  }

  async #executePairAndConnect(pairingEndpoint: NormalizedHostPort): Promise<void> {
    if (this.#stopped || this.#completed) return;
    this.#completed = true;

    this.#onState({
      stage: 'pairing',
      message: `发现配对服务 ${pairingEndpoint.address}，正在自动执行 adb pair…`,
      pairedAddress: pairingEndpoint.address,
    });

    const pairRes = await this.#client.pair(
      pairingEndpoint.address,
      this.#credentials.password,
    );
    if (this.#stopped) return;

    const pairOut = `${pairRes.stdout}\n${pairRes.stderr}`.trim();
    if (pairRes.exitCode !== 0 || /failed/i.test(pairOut)) {
      this.#onState({
        stage: 'error',
        message: `配对失败：${pairOut || `exit ${pairRes.exitCode}`}`,
        pairedAddress: pairingEndpoint.address,
      });
      this.stop();
      return;
    }

    // Attempt to locate & connect the newly paired device's `_adb-tls-connect._tcp` endpoint
    this.#onState({
      stage: 'connecting',
      message: `配对成功（${pairingEndpoint.address}），正在查找并连接无线调试端口…`,
      pairedAddress: pairingEndpoint.address,
    });

    let connectedAddress: string | undefined;
    for (let attempt = 0; attempt < 8 && !this.#stopped; attempt++) {
      const latest = await this.#client.mdnsServices();
      const target = latest.find(
        (s) =>
          s.serviceType.includes('_adb-tls-connect._tcp') &&
          s.host === pairingEndpoint.host,
      );
      if (target) {
        const connRes = await this.#client.connect(target.address);
        if (connRes.exitCode === 0) {
          connectedAddress = target.address;
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    if (this.#stopped) return;
    this.#onState({
      stage: 'paired',
      message: connectedAddress
        ? `配对并连接成功：${connectedAddress}`
        : `配对成功（${pairingEndpoint.address}），设备将自动上线`,
      pairedAddress: pairingEndpoint.address,
      ...(connectedAddress ? { connectedAddress } : {}),
    });
    this.stop();
  }
}
