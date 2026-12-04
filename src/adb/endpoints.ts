import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeHostPort, type NormalizedHostPort } from './pairing.ts';

export interface RecentEndpoint {
  readonly address: string;
  readonly host: string;
  readonly port: number;
  readonly label?: string;
  readonly lastConnectedAt: string;
}

/**
 * Combine separate IP/host and port inputs into a validated `NormalizedHostPort`.
 * If the user pastes `host:port` (or `[ipv6]:port`) into `hostInput` while `portInput`
 * is empty or still at the default port, the embedded port wins.
 */
export function combineHostAndPort(
  hostInput: string,
  portInput: string,
  defaultPort = 5555,
): NormalizedHostPort {
  const rawHost = hostInput.trim();
  const rawPort = portInput.trim();

  if (!rawHost) {
    throw new Error('请输入设备 IP 地址（例如 192.168.1.42）');
  }
  if (/\s/.test(rawHost) || /\s/.test(rawPort)) {
    throw new Error('IP 与端口不能包含空格');
  }

  // Detect embedded `host:port` or `[ipv6]:port` inside hostInput
  const hasEmbeddedPort =
    /^\[[^\]]+\]:\d+$/.test(rawHost) ||
    (!rawHost.startsWith('[') &&
      rawHost.indexOf(':') === rawHost.lastIndexOf(':') &&
      rawHost.includes(':'));

  if (hasEmbeddedPort && (!rawPort || rawPort === String(defaultPort))) {
    return normalizeHostPort(rawHost);
  }

  const portStr = rawPort || String(defaultPort);
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`无效的端口号：${portStr}（应为 1–65535 的数字）`);
  }

  const hostForAddr =
    rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  return normalizeHostPort(`${hostForAddr}:${portStr}`);
}

/**
 * Extract a non-loopback IPv4 address from Android `ip -f inet addr show wlan0`
 * or `ip route` output.
 */
export function parseDeviceWlanIp(output: string): string | null {
  // Match `inet 192.168.1.42/24`
  for (const match of output.matchAll(/\binet\s+(\d{1,3}(?:\.\d{1,3}){3})(?:\/\d+)?\b/g)) {
    const ip = match[1]!;
    if (!ip.startsWith('127.')) return ip;
  }

  // Match `src 192.168.1.42` from `ip route`
  for (const match of output.matchAll(/\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
    const ip = match[1]!;
    if (!ip.startsWith('127.')) return ip;
  }

  return null;
}

export function resolveConfigDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env['TADB_CONFIG_DIR']) {
    return env['TADB_CONFIG_DIR'];
  }
  if (platform === 'win32') {
    const base = env['APPDATA'] || env['LOCALAPPDATA'] || os.homedir();
    return path.win32.join(base, 'tadb');
  }
  return path.join(os.homedir(), '.config', 'tadb');
}

/**
 * Lightweight JSON persistence for recently connected wireless `host:port` endpoints.
 */
export class RecentEndpointsStore {
  readonly #filePath: string;
  readonly #maxItems: number;

  constructor(configDir: string = resolveConfigDir(), maxItems = 10) {
    this.#filePath = path.join(configDir, 'recent-endpoints.json');
    this.#maxItems = maxItems;
  }

  async load(): Promise<RecentEndpoint[]> {
    try {
      const raw = await fs.readFile(this.#filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out: RecentEndpoint[] = [];
      for (const item of parsed) {
        if (
          typeof item === 'object' &&
          item !== null &&
          typeof (item as Record<string, unknown>)['address'] === 'string' &&
          typeof (item as Record<string, unknown>)['host'] === 'string' &&
          typeof (item as Record<string, unknown>)['port'] === 'number' &&
          typeof (item as Record<string, unknown>)['lastConnectedAt'] === 'string'
        ) {
          const rec = item as Record<string, unknown>;
          out.push({
            address: rec['address'] as string,
            host: rec['host'] as string,
            port: rec['port'] as number,
            ...(typeof rec['label'] === 'string' ? { label: rec['label'] } : {}),
            lastConnectedAt: rec['lastConnectedAt'] as string,
          });
        }
      }
      return out.slice(0, this.#maxItems);
    } catch {
      return [];
    }
  }

  async record(endpoint: NormalizedHostPort, label?: string): Promise<RecentEndpoint[]> {
    const existing = await this.load();
    const prev = existing.find((e) => e.address === endpoint.address);
    const nextItem: RecentEndpoint = {
      address: endpoint.address,
      host: endpoint.host,
      port: endpoint.port,
      ...(label ?? prev?.label ? { label: label ?? prev?.label } : {}),
      lastConnectedAt: new Date().toISOString(),
    };
    const updated = [
      nextItem,
      ...existing.filter((e) => e.address !== endpoint.address),
    ].slice(0, this.#maxItems);
    await this.#write(updated);
    return updated;
  }

  async remove(address: string): Promise<RecentEndpoint[]> {
    const existing = await this.load();
    const updated = existing.filter((e) => e.address !== address);
    await this.#write(updated);
    return updated;
  }

  async #write(items: readonly RecentEndpoint[]): Promise<void> {
    await fs.mkdir(path.dirname(this.#filePath), { recursive: true });
    await fs.writeFile(this.#filePath, `${JSON.stringify(items, null, 2)}\n`, 'utf8');
  }
}
