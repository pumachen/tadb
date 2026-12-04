import fs from 'node:fs/promises';
import { resolveAdbBinary } from '../env.ts';
import { buildInstallApkArgs, type InstallApkOptions } from './apk.ts';
import { parseDeviceWlanIp } from './endpoints.ts';
import { parseMdnsServices, type MdnsService } from './pairing.ts';
import {
  parseBatteryInfo,
  parseDevicesLong,
  parseMemInfo,
  parsePackageDebuggable,
  parsePackagePaths,
  parseThirdPartyPackages,
  type AdbDevice,
  type BatteryInfo,
  type MemInfo,
} from './parsers.ts';

export interface AdbCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface AdbBinaryResult {
  readonly data: Uint8Array;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface AdbExecOptions {
  readonly timeoutMs?: number;
}

/**
 * Construct an `adb` argument array with mandatory `-s <serial>` scoping.
 * Throws if `serial` is blank so multi-device commands can never target a default device.
 */
export function buildDeviceCommandArgs(
  serial: string,
  args: readonly string[],
): string[] {
  const trimmed = serial.trim();
  if (!trimmed) {
    throw new Error('ADB device command requires a non-empty serial (-s <serial>).');
  }
  return ['-s', trimmed, ...args];
}

export class AdbClient {
  readonly #adbBin: string;

  constructor(adbBin: string = resolveAdbBinary()) {
    this.#adbBin = adbBin;
  }

  /**
   * Run a host-level ADB command (e.g., `start-server`, `devices -l`).
   */
  async execHost(
    args: readonly string[],
    options: AdbExecOptions = {},
  ): Promise<AdbCommandResult> {
    return this.#runText(args, options.timeoutMs ?? 10_000);
  }

  /**
   * Run a device-scoped ADB command, strictly injecting `-s <serial>`.
   */
  async exec(
    serial: string,
    args: readonly string[],
    options: AdbExecOptions = {},
  ): Promise<AdbCommandResult> {
    const fullArgs = buildDeviceCommandArgs(serial, args);
    return this.#runText(fullArgs, options.timeoutMs ?? 15_000);
  }

  /**
   * Run a device-scoped ADB command and capture raw binary stdout (e.g., `exec-out screencap -p`).
   */
  async execBinary(
    serial: string,
    args: readonly string[],
    options: AdbExecOptions = {},
  ): Promise<AdbBinaryResult> {
    const fullArgs = buildDeviceCommandArgs(serial, args);
    const timeoutMs = options.timeoutMs ?? 15_000;
    const proc = Bun.spawn([this.#adbBin, ...fullArgs], {
      stdout: 'pipe',
      stderr: 'pipe',
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // Ignore if already exited
      }
    }, timeoutMs);

    try {
      const [stdoutBuf, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        return {
          data: new Uint8Array(0),
          stderr: `ADB command timed out after ${timeoutMs}ms`,
          exitCode: 124,
        };
      }
      return {
        data: new Uint8Array(stdoutBuf),
        stderr,
        exitCode,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async startServer(): Promise<AdbCommandResult> {
    return this.execHost(['start-server'], { timeoutMs: 15_000 });
  }

  async devicesLong(): Promise<AdbDevice[]> {
    const res = await this.execHost(['devices', '-l']);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `adb devices -l exited with ${res.exitCode}`);
    }
    return parseDevicesLong(res.stdout);
  }

  async pair(address: string, code: string): Promise<AdbCommandResult> {
    return this.execHost(['pair', address, code], { timeoutMs: 20_000 });
  }

  async connect(address: string): Promise<AdbCommandResult> {
    return this.execHost(['connect', address], { timeoutMs: 15_000 });
  }

  async disconnect(address: string): Promise<AdbCommandResult> {
    return this.execHost(['disconnect', address], { timeoutMs: 10_000 });
  }

  async mdnsServices(): Promise<MdnsService[]> {
    const res = await this.execHost(['mdns', 'services'], { timeoutMs: 5_000 });
    if (res.exitCode !== 0) {
      return [];
    }
    return parseMdnsServices(res.stdout);
  }

  /**
   * Capture a device screenshot directly in memory as PNG bytes (zero disk writes).
   */
  async screencap(serial: string): Promise<Uint8Array> {
    const res = await this.execBinary(serial, ['exec-out', 'screencap', '-p'], {
      timeoutMs: 20_000,
    });
    if (res.exitCode !== 0 || res.data.length === 0) {
      throw new Error(res.stderr.trim() || `screencap failed (exit ${res.exitCode})`);
    }
    // Verify PNG magic signature (89 50 4E 47 0D 0A 1A 0A)
    if (
      res.data.length < 8 ||
      res.data[0] !== 0x89 ||
      res.data[1] !== 0x50 ||
      res.data[2] !== 0x4e ||
      res.data[3] !== 0x47
    ) {
      throw new Error('screencap did not return a valid PNG stream');
    }
    return res.data;
  }

  async listThirdPartyPackages(serial: string): Promise<string[]> {
    const res = await this.exec(serial, ['shell', 'pm', 'list', 'packages', '-3']);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `pm list packages failed (exit ${res.exitCode})`);
    }
    return parseThirdPartyPackages(res.stdout);
  }

  async forceStop(serial: string, packageName: string): Promise<AdbCommandResult> {
    return this.exec(serial, ['shell', 'am', 'force-stop', packageName]);
  }

  async clearPackageData(serial: string, packageName: string): Promise<AdbCommandResult> {
    return this.exec(serial, ['shell', 'pm', 'clear', packageName]);
  }

  async restartPackage(serial: string, packageName: string): Promise<AdbCommandResult> {
    const stopRes = await this.forceStop(serial, packageName);
    if (stopRes.exitCode !== 0) {
      return stopRes;
    }
    return this.exec(serial, [
      'shell',
      'monkey',
      '-p',
      packageName,
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ]);
  }

  async shell(serial: string, command: string): Promise<AdbCommandResult> {
    return this.exec(serial, ['shell', command], { timeoutMs: 20_000 });
  }

  async getBatteryInfo(serial: string): Promise<BatteryInfo> {
    const res = await this.exec(serial, ['shell', 'dumpsys', 'battery']);
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `dumpsys battery failed (exit ${res.exitCode})`);
    }
    return parseBatteryInfo(res.stdout);
  }

  async getMemInfo(serial: string, packageName: string): Promise<MemInfo> {
    const res = await this.exec(serial, ['shell', 'dumpsys', 'meminfo', packageName], {
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `dumpsys meminfo failed (exit ${res.exitCode})`);
    }
    return parseMemInfo(res.stdout);
  }

  async enableTcpip(serial: string, port = 5555): Promise<AdbCommandResult> {
    return this.exec(serial, ['tcpip', String(port)], { timeoutMs: 10_000 });
  }

  async getDeviceWlanIp(serial: string): Promise<string | null> {
    const wlanRes = await this.exec(
      serial,
      ['shell', 'ip', '-f', 'inet', 'addr', 'show', 'wlan0'],
      { timeoutMs: 5_000 },
    );
    const fromWlan = parseDeviceWlanIp(wlanRes.stdout);
    if (fromWlan) return fromWlan;

    const routeRes = await this.exec(serial, ['shell', 'ip', 'route'], {
      timeoutMs: 5_000,
    });
    return parseDeviceWlanIp(routeRes.stdout);
  }

  async getPackagePaths(serial: string, packageName: string): Promise<string[]> {
    const res = await this.exec(serial, ['shell', 'pm', 'path', packageName], {
      timeoutMs: 15_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `pm path ${packageName} failed (exit ${res.exitCode})`);
    }
    return parsePackagePaths(res.stdout);
  }

  async isPackageDebuggable(serial: string, packageName: string): Promise<boolean | null> {
    const res = await this.exec(serial, ['shell', 'dumpsys', 'package', packageName], {
      timeoutMs: 15_000,
    });
    if (res.exitCode !== 0) {
      return null;
    }
    return parsePackageDebuggable(res.stdout);
  }

  async pullFile(
    serial: string,
    remotePath: string,
    localPath: string,
  ): Promise<AdbCommandResult> {
    return this.exec(serial, ['pull', remotePath, localPath], { timeoutMs: 120_000 });
  }

  async uninstallPackage(serial: string, packageName: string): Promise<AdbCommandResult> {
    return this.exec(serial, ['uninstall', packageName], { timeoutMs: 30_000 });
  }

  async installApk(
    serial: string,
    apkPath: string,
    options: InstallApkOptions = {},
  ): Promise<AdbCommandResult> {
    try {
      const stat = await fs.stat(apkPath);
      if (!stat.isFile()) {
        return { stdout: '', stderr: `路径不是有效文件：${apkPath}`, exitCode: 1 };
      }
    } catch {
      return { stdout: '', stderr: `找不到 APK 文件：${apkPath}`, exitCode: 1 };
    }

    const args = buildInstallApkArgs(apkPath, options);
    return this.exec(serial, args, { timeoutMs: 120_000 });
  }

  async installMultipleApks(
    serial: string,
    apkPaths: readonly string[],
    options: InstallApkOptions = {},
  ): Promise<AdbCommandResult> {
    if (apkPaths.length === 0) {
      return { stdout: '', stderr: '未提供待安装的 APK 文件列表', exitCode: 1 };
    }
    if (apkPaths.length === 1) {
      return this.installApk(serial, apkPaths[0]!, options);
    }
    const args: string[] = ['install-multiple'];
    if (options.replace ?? true) args.push('-r');
    if (options.downgrade) args.push('-d');
    if (options.grantPermissions) args.push('-g');
    if (options.testOnly) args.push('-t');
    args.push(...apkPaths);
    return this.exec(serial, args, { timeoutMs: 180_000 });
  }

  async #runText(args: readonly string[], timeoutMs: number): Promise<AdbCommandResult> {
    const proc = Bun.spawn([this.#adbBin, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // Ignore if already exited
      }
    }, timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        return {
          stdout,
          stderr: `ADB command timed out after ${timeoutMs}ms`,
          exitCode: 124,
        };
      }
      return { stdout, stderr, exitCode };
    } finally {
      clearTimeout(timer);
    }
  }
}
