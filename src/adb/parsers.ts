export type DeviceState =
  | 'device'
  | 'offline'
  | 'unauthorized'
  | 'recovery'
  | 'sideload'
  | 'bootloader'
  | 'authorizing'
  | 'connecting'
  | (string & {});

export type ConnectionType = 'usb' | 'wifi' | 'emulator' | 'unknown';

export interface AdbDevice {
  readonly serial: string;
  readonly state: DeviceState;
  readonly connection: ConnectionType;
  readonly product?: string;
  readonly model?: string;
  readonly device?: string;
  readonly transportId?: string;
  readonly batteryLevel?: number;
  readonly batteryTemp?: number;
}

export interface TrackedDeviceEntry {
  readonly serial: string;
  readonly state: DeviceState;
}

/**
 * Infer how a device is connected from its serial and optional `usb:` token.
 */
export function inferConnectionType(serial: string, hasUsbToken = false): ConnectionType {
  if (serial.startsWith('emulator-')) {
    return 'emulator';
  }
  if (
    /:\d+$/.test(serial) ||
    serial.includes('._adb-tls-connect._tcp') ||
    serial.includes('._adb-tls-pairing._tcp')
  ) {
    return 'wifi';
  }
  if (hasUsbToken || serial.length > 0) {
    return 'usb';
  }
  return 'unknown';
}

/**
 * Parse `adb devices -l` output into structured `AdbDevice` records.
 */
export function parseDevicesLong(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices attached') || line.startsWith('* ')) {
      continue;
    }

    const tokens = line.split(/\s+/);
    if (tokens.length < 2) continue;

    const serial = tokens[0]!;
    const state = tokens[1]! as DeviceState;

    let product: string | undefined;
    let model: string | undefined;
    let device: string | undefined;
    let transportId: string | undefined;
    let hasUsbToken = false;

    for (let i = 2; i < tokens.length; i++) {
      const token = tokens[i]!;
      const colonIdx = token.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = token.slice(0, colonIdx);
      const val = token.slice(colonIdx + 1);
      if (!val) continue;

      switch (key) {
        case 'product':
          product = val;
          break;
        case 'model':
          model = val.replace(/_/g, ' ');
          break;
        case 'device':
          device = val;
          break;
        case 'transport_id':
          transportId = val;
          break;
        case 'usb':
          hasUsbToken = true;
          break;
      }
    }

    devices.push({
      serial,
      state,
      connection: inferConnectionType(serial, hasUsbToken),
      ...(product !== undefined ? { product } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(device !== undefined ? { device } : {}),
      ...(transportId !== undefined ? { transportId } : {}),
    });
  }

  return devices;
}

/**
 * Parse a `host:track-devices` frame payload (`<serial>\t<state>\n`).
 */
export function parseTrackDevicesPayload(payload: string): TrackedDeviceEntry[] {
  const entries: TrackedDeviceEntry[] = [];
  for (const rawLine of payload.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    entries.push({
      serial: parts[0]!,
      state: parts[1]! as DeviceState,
    });
  }
  return entries;
}

/**
 * Encode a command using the ADB server TCP protocol: 4-char lowercase hex length + command.
 */
export function encodeAdbProtocolRequest(command: string): string {
  const byteLen = Buffer.byteLength(command, 'utf8');
  if (byteLen > 0xffff) {
    throw new RangeError(`ADB protocol request too long: ${byteLen} bytes`);
  }
  return `${byteLen.toString(16).padStart(4, '0')}${command}`;
}

export type AdbStreamEvent =
  | { readonly type: 'okay' }
  | { readonly type: 'fail'; readonly message: string }
  | { readonly type: 'payload'; readonly data: string };

/**
 * Stateful incremental parser for ADB server TCP protocol streams
 * (`OKAY` / `FAIL<len><msg>` followed by length-prefixed `<4-hex><utf8-payload>` frames).
 */
export class AdbStreamFrameParser {
  #buffer: Buffer = Buffer.alloc(0);
  #phase: 'status' | 'fail-len' | 'fail-body' | 'frame-len' | 'frame-body' = 'status';
  #expectedBytes = 0;

  push(chunk: Buffer | Uint8Array): AdbStreamEvent[] {
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.#buffer = this.#buffer.length === 0 ? incoming : Buffer.concat([this.#buffer, incoming]);

    const events: AdbStreamEvent[] = [];

    while (true) {
      if (this.#phase === 'status') {
        if (this.#buffer.length < 4) break;
        const status = this.#buffer.subarray(0, 4).toString('ascii');
        this.#buffer = this.#buffer.subarray(4);
        if (status === 'OKAY') {
          events.push({ type: 'okay' });
          this.#phase = 'frame-len';
        } else if (status === 'FAIL') {
          this.#phase = 'fail-len';
        } else {
          events.push({ type: 'fail', message: `Unexpected ADB server status: ${status}` });
          this.#buffer = Buffer.alloc(0);
          break;
        }
      } else if (this.#phase === 'fail-len') {
        if (this.#buffer.length < 4) break;
        const hex = this.#buffer.subarray(0, 4).toString('ascii');
        const len = Number.parseInt(hex, 16);
        this.#buffer = this.#buffer.subarray(4);
        if (!Number.isFinite(len) || len < 0) {
          events.push({ type: 'fail', message: `Invalid FAIL length header: ${hex}` });
          this.#buffer = Buffer.alloc(0);
          break;
        }
        this.#expectedBytes = len;
        this.#phase = 'fail-body';
      } else if (this.#phase === 'fail-body') {
        if (this.#buffer.length < this.#expectedBytes) break;
        const message = this.#buffer.subarray(0, this.#expectedBytes).toString('utf8');
        this.#buffer = this.#buffer.subarray(this.#expectedBytes);
        events.push({ type: 'fail', message });
        this.#phase = 'status';
        break;
      } else if (this.#phase === 'frame-len') {
        if (this.#buffer.length < 4) break;
        const hex = this.#buffer.subarray(0, 4).toString('ascii');
        const len = Number.parseInt(hex, 16);
        this.#buffer = this.#buffer.subarray(4);
        if (!Number.isFinite(len) || len < 0) {
          events.push({ type: 'fail', message: `Invalid frame length header: ${hex}` });
          this.#buffer = Buffer.alloc(0);
          break;
        }
        this.#expectedBytes = len;
        this.#phase = 'frame-body';
      } else if (this.#phase === 'frame-body') {
        if (this.#buffer.length < this.#expectedBytes) break;
        const data = this.#buffer.subarray(0, this.#expectedBytes).toString('utf8');
        this.#buffer = this.#buffer.subarray(this.#expectedBytes);
        events.push({ type: 'payload', data });
        this.#phase = 'frame-len';
      }
    }

    return events;
  }
}

/**
 * Parse `adb shell pm list packages -3` output into sorted package names.
 */
export function parseThirdPartyPackages(output: string): string[] {
  const packages: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('package:')) continue;
    const pkg = line.slice('package:'.length).trim();
    if (pkg) packages.push(pkg);
  }
  packages.sort((a, b) => a.localeCompare(b));
  return packages;
}

/**
 * Parse `adb shell pm path <package>` output into remote APK file paths.
 */
export function parsePackagePaths(output: string): string[] {
  const paths: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('package:')) continue;
    const apkPath = line.slice('package:'.length).trim();
    if (apkPath) paths.push(apkPath);
  }
  return paths;
}

/**
 * Parse `adb shell dumpsys package <package>` output to check whether the package
 * has the `DEBUGGABLE` application flag enabled.
 * Returns `true` if `DEBUGGABLE` is present, `false` if flags were found without it,
 * or `null` if the package flags could not be determined.
 */
export function parsePackageDebuggable(output: string): boolean | null {
  let sawFlags = false;
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /\b(?:pkgFlags|flags)=\[([^\]]*)\]/.exec(rawLine);
    if (!match) continue;
    sawFlags = true;
    const tokens = match[1]!.trim().split(/\s+/);
    if (tokens.includes('DEBUGGABLE')) {
      return true;
    }
  }
  return sawFlags ? false : null;
}

export interface BatteryInfo {
  readonly level?: number;
  readonly scale?: number;
  readonly temperatureC?: number;
  readonly status?: number;
  readonly acPowered?: boolean;
  readonly usbPowered?: boolean;
  readonly wirelessPowered?: boolean;
}

/**
 * Parse `adb shell dumpsys battery` output into structured battery metrics.
 */
export function parseBatteryInfo(output: string): BatteryInfo {
  let level: number | undefined;
  let scale: number | undefined;
  let temperatureC: number | undefined;
  let status: number | undefined;
  let acPowered: boolean | undefined;
  let usbPowered: boolean | undefined;
  let wirelessPowered: boolean | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();

    switch (key) {
      case 'level': {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) level = n;
        break;
      }
      case 'scale': {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) scale = n;
        break;
      }
      case 'temperature': {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) temperatureC = n / 10;
        break;
      }
      case 'status': {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) status = n;
        break;
      }
      case 'AC powered':
        acPowered = val === 'true';
        break;
      case 'USB powered':
        usbPowered = val === 'true';
        break;
      case 'Wireless powered':
        wirelessPowered = val === 'true';
        break;
    }
  }

  return {
    ...(level !== undefined ? { level } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(temperatureC !== undefined ? { temperatureC } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(acPowered !== undefined ? { acPowered } : {}),
    ...(usbPowered !== undefined ? { usbPowered } : {}),
    ...(wirelessPowered !== undefined ? { wirelessPowered } : {}),
  };
}

export interface MemInfo {
  readonly pid?: number;
  readonly processName?: string;
  readonly totalPssKb?: number;
  readonly totalPssMb?: number;
  readonly javaHeapKb?: number;
  readonly nativeHeapKb?: number;
  readonly graphicsKb?: number;
  readonly notRunning?: boolean;
}

/**
 * Parse `adb shell dumpsys meminfo <pkg>` output into structured PSS & heap metrics.
 */
export function parseMemInfo(output: string): MemInfo {
  if (/No process found for:/i.test(output)) {
    return { notRunning: true };
  }

  let pid: number | undefined;
  let processName: string | undefined;
  let totalPssKb: number | undefined;
  let javaHeapKb: number | undefined;
  let nativeHeapKb: number | undefined;
  let graphicsKb: number | undefined;

  const headerMatch = /\*\*\s*MEMINFO in pid\s+(\d+)\s+\[([^\]]+)\]/i.exec(output);
  if (headerMatch) {
    const parsedPid = Number.parseInt(headerMatch[1]!, 10);
    if (Number.isFinite(parsedPid)) pid = parsedPid;
    processName = headerMatch[2]!.trim();
  }

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // App Summary format: `TOTAL PSS:   123456            TOTAL RSS:   234567`
    const totalPssMatch = /^TOTAL\s+PSS:\s+(\d+)/i.exec(line);
    if (totalPssMatch) {
      const kb = Number.parseInt(totalPssMatch[1]!, 10);
      if (Number.isFinite(kb)) totalPssKb = kb;
      continue;
    }

    // Classic table format: `TOTAL   123456    98765 ...` (skip `TOTAL SWAP`)
    if (totalPssKb === undefined) {
      const totalRowMatch = /^TOTAL\s+(\d+)\s+\d+/.exec(line);
      if (totalRowMatch) {
        const kb = Number.parseInt(totalRowMatch[1]!, 10);
        if (Number.isFinite(kb)) totalPssKb = kb;
        continue;
      }
    }

    const javaMatch = /^Java Heap:\s+(\d+)/i.exec(line);
    if (javaMatch) {
      const kb = Number.parseInt(javaMatch[1]!, 10);
      if (Number.isFinite(kb)) javaHeapKb = kb;
      continue;
    }

    const nativeMatch = /^Native Heap:\s+(\d+)/i.exec(line);
    if (nativeMatch) {
      const kb = Number.parseInt(nativeMatch[1]!, 10);
      if (Number.isFinite(kb)) nativeHeapKb = kb;
      continue;
    }

    const graphicsMatch = /^Graphics:\s+(\d+)/i.exec(line);
    if (graphicsMatch) {
      const kb = Number.parseInt(graphicsMatch[1]!, 10);
      if (Number.isFinite(kb)) graphicsKb = kb;
      continue;
    }
  }

  return {
    ...(pid !== undefined ? { pid } : {}),
    ...(processName !== undefined ? { processName } : {}),
    ...(totalPssKb !== undefined
      ? { totalPssKb, totalPssMb: Number((totalPssKb / 1024).toFixed(2)) }
      : {}),
    ...(javaHeapKb !== undefined ? { javaHeapKb } : {}),
    ...(nativeHeapKb !== undefined ? { nativeHeapKb } : {}),
    ...(graphicsKb !== undefined ? { graphicsKb } : {}),
  };
}
