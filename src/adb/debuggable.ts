import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateDebugSigningKey, signApkV2, type DebugSigningKey } from './apk-signer.ts';
import { parseZip, readZipEntryData, rebuildApkZip } from './apk-zip.ts';
import { patchAxmlDebuggable } from './axml.ts';
import type { AdbClient } from './client.ts';
import { resolveConfigDir } from './endpoints.ts';

export type DebuggableMode = 'reinstall' | 'export';

export interface EnableDebuggableOptions {
  readonly client: AdbClient;
  readonly serial: string;
  readonly packageName: string;
  readonly mode: DebuggableMode;
  readonly exportDir?: string;
  readonly configDir?: string;
  readonly onProgress?: (message: string) => void;
}

export interface EnableDebuggableResult {
  readonly packageName: string;
  readonly mode: DebuggableMode;
  readonly alreadyDebuggable: boolean;
  readonly splitCount: number;
  readonly uninstalledFirst?: boolean;
  readonly verifiedDebuggable?: boolean | null;
  readonly exportedPaths?: readonly string[];
}

export interface PatchApkResult {
  readonly signedApk: Buffer;
  readonly alreadyDebuggable: boolean;
}

const SIGNATURE_MISMATCH_RE =
  /INSTALL_FAILED_UPDATE_INCOMPATIBLE|INSTALL_FAILED_SHARED_USER_INCOMPATIBLE|signatures do not match/i;

/**
 * Patch `AndroidManifest.xml` inside an APK buffer to enable `android:debuggable="true"`,
 * rebuild with Android zipalign (4B / 16KB), strip old v1 signatures, and sign with APK v2.
 */
export function patchApkBufferDebuggable(
  apkBytes: Uint8Array,
  key: DebugSigningKey,
): PatchApkResult {
  const parsed = parseZip(apkBytes);
  const manifestEntry = parsed.entries.find((e) => e.name === 'AndroidManifest.xml');
  if (!manifestEntry) {
    throw new Error('APK 中未找到 AndroidManifest.xml');
  }

  const manifestData = readZipEntryData(manifestEntry);
  const patched = patchAxmlDebuggable(manifestData);

  const aligned = rebuildApkZip(apkBytes, {
    replacements: {
      'AndroidManifest.xml': patched.buffer,
    },
    stripV1Signatures: true,
  });

  const signedApk = signApkV2(aligned, key);
  return {
    signedApk,
    alreadyDebuggable: patched.alreadyDebuggable,
  };
}

/**
 * Rebuild a split APK with alignment, strip old v1 signatures, and sign with the same v2 key
 * so Android accepts all splits together.
 */
export function resignSplitApkBuffer(apkBytes: Uint8Array, key: DebugSigningKey): Buffer {
  const aligned = rebuildApkZip(apkBytes, { stripV1Signatures: true });
  return signApkV2(aligned, key);
}

/**
 * Check whether an APK buffer contains `<application>` in its `AndroidManifest.xml`
 * (distinguishing `base.apk` from split APKs).
 */
function hasApplicationManifest(apkBytes: Uint8Array): boolean {
  try {
    const parsed = parseZip(apkBytes);
    const manifestEntry = parsed.entries.find((e) => e.name === 'AndroidManifest.xml');
    if (!manifestEntry) return false;
    const data = readZipEntryData(manifestEntry);
    // Throws if <application> is absent
    patchAxmlDebuggable(data);
    return true;
  } catch {
    return false;
  }
}

/**
 * End-to-end workflow to enable `android:debuggable="true"` on an app already installed
 * on a connected Android device (supports both single APK and Split APKs).
 */
export async function enablePackageDebuggable(
  options: EnableDebuggableOptions,
): Promise<EnableDebuggableResult> {
  const {
    client,
    serial,
    packageName,
    mode,
    exportDir = process.cwd(),
    configDir = resolveConfigDir(),
    onProgress,
  } = options;

  onProgress?.(`1/4 正在查询 ${packageName} 的 APK 路径…`);
  const remotePaths = await client.getPackagePaths(serial, packageName);
  if (remotePaths.length === 0) {
    throw new Error(`未在设备 ${serial} 上找到 ${packageName} 的 APK 路径`);
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-debuggable-'));
  try {
    const pulledPaths: string[] = [];
    for (let i = 0; i < remotePaths.length; i++) {
      const remote = remotePaths[i]!;
      const baseName = path.posix.basename(remote) || `apk-${i}.apk`;
      const localPath = path.join(tempDir, `${i}-${baseName}`);
      onProgress?.(
        `1/4 正在拉取 APK (${i + 1}/${remotePaths.length})：${baseName}…`,
      );
      const pullRes = await client.pullFile(serial, remote, localPath);
      if (pullRes.exitCode !== 0) {
        throw new Error(
          `拉取 ${baseName} 失败：${pullRes.stderr.trim() || pullRes.stdout.trim() || `exit ${pullRes.exitCode}`}`,
        );
      }
      pulledPaths.push(localPath);
    }

    onProgress?.('2/4 正在准备调试签名证书并修改 AndroidManifest.xml…');
    const signingKey = await loadOrCreateDebugSigningKey(configDir);

    // Identify base APK (prefer file named base.apk, otherwise inspect manifests)
    let baseIndex = pulledPaths.findIndex((p) =>
      path.basename(p).toLowerCase().endsWith('-base.apk'),
    );
    if (baseIndex === -1) {
      for (let i = 0; i < pulledPaths.length; i++) {
        const bytes = await fs.readFile(pulledPaths[i]!);
        if (hasApplicationManifest(bytes)) {
          baseIndex = i;
          break;
        }
      }
    }
    if (baseIndex === -1) {
      baseIndex = 0;
    }

    const signedPaths: string[] = [];
    let alreadyDebuggable = false;

    for (let i = 0; i < pulledPaths.length; i++) {
      const srcPath = pulledPaths[i]!;
      const rawBytes = await fs.readFile(srcPath);
      const origName = path.basename(srcPath).replace(/^\d+-/, '');
      const outPath = path.join(tempDir, `signed-${i}-${origName}`);

      if (i === baseIndex) {
        onProgress?.(`3/4 正在修改 ${origName} 并执行 zipalign + v2 签名…`);
        const patched = patchApkBufferDebuggable(rawBytes, signingKey);
        alreadyDebuggable = patched.alreadyDebuggable;
        await fs.writeFile(outPath, patched.signedApk);
      } else {
        onProgress?.(
          `3/4 正在重签 Split APK (${i + 1}/${pulledPaths.length})：${origName}…`,
        );
        const resigned = resignSplitApkBuffer(rawBytes, signingKey);
        await fs.writeFile(outPath, resigned);
      }
      signedPaths.push(outPath);
    }

    // Ensure base APK is first in install-multiple argument list
    if (baseIndex > 0) {
      const [baseSigned] = signedPaths.splice(baseIndex, 1);
      signedPaths.unshift(baseSigned!);
    }

    if (mode === 'export') {
      onProgress?.('4/4 正在导出 Debuggable APK…');
      const safePkg = packageName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const exportedPaths: string[] = [];

      if (signedPaths.length === 1) {
        const dest = path.resolve(exportDir, `${safePkg}-debuggable.apk`);
        await fs.copyFile(signedPaths[0]!, dest);
        exportedPaths.push(dest);
      } else {
        const destDir = path.resolve(exportDir, `${safePkg}-debuggable`);
        await fs.mkdir(destDir, { recursive: true });
        for (const signed of signedPaths) {
          const cleanName = path.basename(signed).replace(/^signed-\d+-/, '');
          const dest = path.join(destDir, cleanName);
          await fs.copyFile(signed, dest);
          exportedPaths.push(dest);
        }
      }

      return {
        packageName,
        mode,
        alreadyDebuggable,
        splitCount: signedPaths.length,
        exportedPaths,
      };
    }

    // Reinstall mode
    onProgress?.(`4/4 正在重装 ${packageName} 到设备 ${serial}…`);
    let uninstalledFirst = false;
    let installRes = await client.installMultipleApks(serial, signedPaths, {
      replace: true,
      downgrade: true,
      testOnly: true,
    });
    let installOut = `${installRes.stdout}\n${installRes.stderr}`.trim();

    if (
      (installRes.exitCode !== 0 || /failure/i.test(installOut)) &&
      SIGNATURE_MISMATCH_RE.test(installOut)
    ) {
      onProgress?.(`4/4 检测到签名变更，正在卸载原应用并重新安装 ${packageName}…`);
      const uninstRes = await client.uninstallPackage(serial, packageName);
      const uninstOut = `${uninstRes.stdout}\n${uninstRes.stderr}`.trim();
      if (uninstRes.exitCode !== 0 || /failure/i.test(uninstOut)) {
        throw new Error(`卸载原应用失败：${uninstOut || `exit ${uninstRes.exitCode}`}`);
      }
      uninstalledFirst = true;

      installRes = await client.installMultipleApks(serial, signedPaths, {
        replace: false,
        testOnly: true,
      });
      installOut = `${installRes.stdout}\n${installRes.stderr}`.trim();
    }

    if (installRes.exitCode !== 0 || /failure/i.test(installOut)) {
      throw new Error(`重装 APK 失败：${installOut || `exit ${installRes.exitCode}`}`);
    }

    const verifiedDebuggable = await client.isPackageDebuggable(serial, packageName);

    return {
      packageName,
      mode,
      alreadyDebuggable,
      splitCount: signedPaths.length,
      uninstalledFirst,
      verifiedDebuggable,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {
      // Ignore temp cleanup errors
    });
  }
}
