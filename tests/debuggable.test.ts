import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import {
  generateDebugSigningKey,
  loadOrCreateDebugSigningKey,
  signApkV2,
  verifyApkV2,
} from '../src/adb/apk-signer.ts';
import { buildSimpleZip, parseZip, readZipEntryData, rebuildApkZip } from '../src/adb/apk-zip.ts';
import {
  ANDROID_ATTR_DEBUGGABLE_RES_ID,
  ANDROID_NAMESPACE,
  inspectAxmlDebuggable,
  patchAxmlDebuggable,
} from '../src/adb/axml.ts';
import type { AdbClient, AdbCommandResult } from '../src/adb/client.ts';
import { enablePackageDebuggable, patchApkBufferDebuggable } from '../src/adb/debuggable.ts';
import { parsePackageDebuggable, parsePackagePaths } from '../src/adb/parsers.ts';

/**
 * Helper to synthesize a minimal valid Android Binary XML (AXML) manifest for testing.
 */
function buildSyntheticManifestAxml(options: {
  readonly utf8?: boolean;
  readonly debuggableAttr?: 'absent' | 'false' | 'true';
}): Buffer {
  const isUtf8 = options.utf8 ?? false;
  const debuggableAttr = options.debuggableAttr ?? 'absent';

  const strings: string[] = ['label'];
  const resIds: number[] = [0x01010001]; // android:label

  let debuggableIdx = -1;
  if (debuggableAttr !== 'absent') {
    debuggableIdx = strings.length;
    strings.push('debuggable');
    resIds.push(ANDROID_ATTR_DEBUGGABLE_RES_ID);
  }

  const nsIdx = strings.length;
  strings.push(ANDROID_NAMESPACE);
  const appIdx = strings.length;
  strings.push('application');
  const manifestIdx = strings.length;
  strings.push('manifest');
  const labelValIdx = strings.length;
  strings.push('TestApp');

  // Encode RES_STRING_POOL_TYPE
  const offsets = Buffer.alloc(strings.length * 4);
  const strParts: Buffer[] = [];
  let cursor = 0;
  for (let i = 0; i < strings.length; i++) {
    const s = strings[i]!;
    offsets.writeUInt32LE(cursor, i * 4);
    let entry: Buffer;
    if (isUtf8) {
      const b = Buffer.from(s, 'utf8');
      entry = Buffer.concat([Buffer.from([s.length, b.length]), b, Buffer.from([0])]);
    } else {
      const b = Buffer.from(s, 'utf16le');
      const lenBuf = Buffer.alloc(2);
      lenBuf.writeUInt16LE(s.length, 0);
      entry = Buffer.concat([lenBuf, b, Buffer.from([0, 0])]);
    }
    strParts.push(entry);
    cursor += entry.length;
  }
  const pad = (4 - (cursor % 4)) % 4;
  if (pad > 0) {
    strParts.push(Buffer.alloc(pad, 0));
    cursor += pad;
  }

  const stringsStart = 28 + strings.length * 4;
  const spSize = stringsStart + cursor;
  const spHeader = Buffer.alloc(28);
  spHeader.writeUInt16LE(0x0001, 0);
  spHeader.writeUInt16LE(28, 2);
  spHeader.writeUInt32LE(spSize, 4);
  spHeader.writeUInt32LE(strings.length, 8);
  spHeader.writeUInt32LE(0, 12);
  spHeader.writeUInt32LE(isUtf8 ? 1 << 8 : 0, 16);
  spHeader.writeUInt32LE(stringsStart, 20);
  spHeader.writeUInt32LE(0, 24);
  const stringPoolChunk = Buffer.concat([spHeader, offsets, ...strParts]);

  // Encode RES_XML_RESOURCE_MAP_TYPE
  const resMapChunk = Buffer.alloc(8 + resIds.length * 4);
  resMapChunk.writeUInt16LE(0x0180, 0);
  resMapChunk.writeUInt16LE(8, 2);
  resMapChunk.writeUInt32LE(resMapChunk.length, 4);
  for (let i = 0; i < resIds.length; i++) {
    resMapChunk.writeUInt32LE(resIds[i]!, 8 + i * 4);
  }

  // Encode <manifest> START_ELEMENT (0 attrs)
  const manifestStart = Buffer.alloc(36);
  manifestStart.writeUInt16LE(0x0102, 0);
  manifestStart.writeUInt16LE(16, 2);
  manifestStart.writeUInt32LE(36, 4);
  manifestStart.writeUInt32LE(1, 8);
  manifestStart.writeInt32LE(-1, 12);
  manifestStart.writeInt32LE(-1, 16);
  manifestStart.writeInt32LE(manifestIdx, 20);
  manifestStart.writeUInt16LE(20, 24);
  manifestStart.writeUInt16LE(20, 26);
  manifestStart.writeUInt16LE(0, 28);

  // Encode <application> START_ELEMENT
  const attrs: Buffer[] = [];
  // android:label="TestApp"
  const labelAttr = Buffer.alloc(20);
  labelAttr.writeInt32LE(nsIdx, 0);
  labelAttr.writeInt32LE(0, 4);
  labelAttr.writeInt32LE(labelValIdx, 8);
  labelAttr.writeUInt16LE(8, 12);
  labelAttr.writeUInt8(0, 14);
  labelAttr.writeUInt8(0x03, 15); // TYPE_STRING
  labelAttr.writeInt32LE(labelValIdx, 16);
  attrs.push(labelAttr);

  if (debuggableAttr !== 'absent') {
    const dbgAttr = Buffer.alloc(20);
    dbgAttr.writeInt32LE(nsIdx, 0);
    dbgAttr.writeInt32LE(debuggableIdx, 4);
    dbgAttr.writeInt32LE(-1, 8);
    dbgAttr.writeUInt16LE(8, 12);
    dbgAttr.writeUInt8(0, 14);
    dbgAttr.writeUInt8(0x12, 15); // TYPE_INT_BOOLEAN
    dbgAttr.writeInt32LE(debuggableAttr === 'true' ? -1 : 0, 16);
    attrs.push(dbgAttr);
  }

  const appHead = Buffer.alloc(36);
  appHead.writeUInt16LE(0x0102, 0);
  appHead.writeUInt16LE(16, 2);
  appHead.writeUInt32LE(36 + attrs.length * 20, 4);
  appHead.writeUInt32LE(2, 8);
  appHead.writeInt32LE(-1, 12);
  appHead.writeInt32LE(-1, 16);
  appHead.writeInt32LE(appIdx, 20);
  appHead.writeUInt16LE(20, 24);
  appHead.writeUInt16LE(20, 26);
  appHead.writeUInt16LE(attrs.length, 28);
  const appStart = Buffer.concat([appHead, ...attrs]);

  // Root RES_XML_TYPE
  const body = Buffer.concat([stringPoolChunk, resMapChunk, manifestStart, appStart]);
  const rootHeader = Buffer.alloc(8);
  rootHeader.writeUInt16LE(0x0003, 0);
  rootHeader.writeUInt16LE(8, 2);
  rootHeader.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([rootHeader, body]);
}

describe('package path & debuggable parsers', () => {
  it('parsePackagePaths extracts single and split APK paths', () => {
    const out = [
      'package:/data/app/~~abc==/com.demo.game-xyz==/base.apk',
      'package:/data/app/~~abc==/com.demo.game-xyz==/split_config.arm64_v8a.apk',
      '',
    ].join('\n');
    expect(parsePackagePaths(out)).toEqual([
      '/data/app/~~abc==/com.demo.game-xyz==/base.apk',
      '/data/app/~~abc==/com.demo.game-xyz==/split_config.arm64_v8a.apk',
    ]);
  });

  it('parsePackageDebuggable detects DEBUGGABLE flag accurately', () => {
    expect(
      parsePackageDebuggable('    pkgFlags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ]\n'),
    ).toBe(true);
    expect(
      parsePackageDebuggable('    flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP ]\n'),
    ).toBe(false);
    expect(parsePackageDebuggable('Unable to find package: com.missing\n')).toBeNull();
  });
});

describe('AXML binary manifest debuggable patcher', () => {
  it('adds android:debuggable="true" when absent (UTF-16LE string pool)', () => {
    const raw = buildSyntheticManifestAxml({ utf8: false, debuggableAttr: 'absent' });
    expect(inspectAxmlDebuggable(raw)).toBeNull();

    const res = patchAxmlDebuggable(raw);
    expect(res.alreadyDebuggable).toBe(false);
    expect(res.modified).toBe(true);
    expect(inspectAxmlDebuggable(res.buffer)).toBe(true);
  });

  it('flips android:debuggable="false" to "true" in-place (UTF-8 string pool)', () => {
    const raw = buildSyntheticManifestAxml({ utf8: true, debuggableAttr: 'false' });
    expect(inspectAxmlDebuggable(raw)).toBe(false);

    const res = patchAxmlDebuggable(raw);
    expect(res.alreadyDebuggable).toBe(false);
    expect(res.modified).toBe(true);
    expect(res.buffer.length).toBe(raw.length);
    expect(inspectAxmlDebuggable(res.buffer)).toBe(true);
  });

  it('recognizes manifests that already have android:debuggable="true"', () => {
    const raw = buildSyntheticManifestAxml({ utf8: true, debuggableAttr: 'true' });
    expect(inspectAxmlDebuggable(raw)).toBe(true);

    const res = patchAxmlDebuggable(raw);
    expect(res.alreadyDebuggable).toBe(true);
    expect(res.modified).toBe(false);
  });
});

describe('APK ZIP alignment & APK Signature Scheme v2', () => {
  it('strips old v1 signatures, aligns resources.arsc (4B) and .so (16KB), and signs with verifiable v2 block', () => {
    const manifest = buildSyntheticManifestAxml({ utf8: false, debuggableAttr: 'absent' });
    const apk = buildSimpleZip([
      { name: 'AndroidManifest.xml', data: manifest },
      { name: 'resources.arsc', data: Buffer.from('ARSC-PAYLOAD-12345'), store: true },
      { name: 'lib/arm64-v8a/libunity.so', data: Buffer.from('ELF-SO-DATA'), store: true },
      { name: 'META-INF/MANIFEST.MF', data: Buffer.from('Manifest-Version: 1.0\n') },
      { name: 'META-INF/CERT.SF', data: Buffer.from('Signature-Version: 1.0\n') },
      { name: 'META-INF/CERT.RSA', data: Buffer.from([1, 2, 3, 4]) },
    ]);

    const key = generateDebugSigningKey();
    const { signedApk, alreadyDebuggable } = patchApkBufferDebuggable(apk, key);
    expect(alreadyDebuggable).toBe(false);

    const parsed = parseZip(signedApk);
    const names = parsed.entries.map((e) => e.name);
    expect(names).not.toContain('META-INF/MANIFEST.MF');
    expect(names).not.toContain('META-INF/CERT.SF');
    expect(names).not.toContain('META-INF/CERT.RSA');

    const arsc = parsed.entries.find((e) => e.name === 'resources.arsc')!;
    expect(arsc.dataOffset % 4).toBe(0);

    const so = parsed.entries.find((e) => e.name === 'lib/arm64-v8a/libunity.so')!;
    expect(so.dataOffset % 16384).toBe(0);

    const patchedManifest = readZipEntryData(
      parsed.entries.find((e) => e.name === 'AndroidManifest.xml')!,
    );
    expect(inspectAxmlDebuggable(patchedManifest)).toBe(true);

    expect(verifyApkV2(signedApk)).toEqual({ valid: true });

    // Tampering with 1 byte invalidates the v2 signature
    const tampered = Buffer.from(signedApk);
    tampered[arsc.dataOffset] = (tampered[arsc.dataOffset]! ^ 0xff) & 0xff;
    expect(verifyApkV2(tampered).valid).toBe(false);
  });

  it('persists and reloads the debug signing key from configDir', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-key-test-'));
    try {
      const k1 = await loadOrCreateDebugSigningKey(tmp);
      const k2 = await loadOrCreateDebugSigningKey(tmp);
      expect(k2.certDer.equals(k1.certDer)).toBe(true);
      expect(k2.publicKeySpkiDer.equals(k1.publicKeySpkiDer)).toBe(true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('enablePackageDebuggable end-to-end flow', () => {
  it('handles Split APKs, signature-mismatch uninstall fallback, and post-install verification', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-e2e-test-'));
    try {
      const baseApk = buildSimpleZip([
        {
          name: 'AndroidManifest.xml',
          data: buildSyntheticManifestAxml({ utf8: true, debuggableAttr: 'absent' }),
        },
        { name: 'resources.arsc', data: Buffer.from('arsc'), store: true },
      ]);
      const splitApk = buildSimpleZip([
        { name: 'lib/arm64-v8a/libgame.so', data: Buffer.from('elf'), store: true },
      ]);

      let installAttempts = 0;
      let uninstalled = false;
      const installedFiles: string[] = [];

      const mockClient = {
        getPackagePaths: async () => [
          '/data/app/com.demo.game/base.apk',
          '/data/app/com.demo.game/split_config.arm64_v8a.apk',
        ],
        pullFile: async (_serial: string, remote: string, local: string): Promise<AdbCommandResult> => {
          await fs.writeFile(local, remote.endsWith('base.apk') ? baseApk : splitApk);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
        installMultipleApks: async (
          _serial: string,
          apkPaths: readonly string[],
        ): Promise<AdbCommandResult> => {
          installAttempts++;
          if (installAttempts === 1) {
            return {
              stdout: '',
              stderr: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match]',
              exitCode: 1,
            };
          }
          for (const p of apkPaths) {
            const bytes = await fs.readFile(p);
            expect(verifyApkV2(bytes)).toEqual({ valid: true });
            installedFiles.push(path.basename(p));
          }
          return { stdout: 'Success\n', stderr: '', exitCode: 0 };
        },
        uninstallPackage: async (): Promise<AdbCommandResult> => {
          uninstalled = true;
          return { stdout: 'Success\n', stderr: '', exitCode: 0 };
        },
        isPackageDebuggable: async () => true,
      } as unknown as AdbClient;

      const result = await enablePackageDebuggable({
        client: mockClient,
        serial: 'EMU-5554',
        packageName: 'com.demo.game',
        mode: 'reinstall',
        configDir: tmp,
      });

      expect(uninstalled).toBe(true);
      expect(installAttempts).toBe(2);
      expect(result.splitCount).toBe(2);
      expect(result.uninstalledFirst).toBe(true);
      expect(result.verifiedDebuggable).toBe(true);
      expect(installedFiles[0]).toContain('base.apk');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('supports export mode without uninstalling or reinstalling', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-export-test-'));
    try {
      const baseApk = buildSimpleZip([
        {
          name: 'AndroidManifest.xml',
          data: buildSyntheticManifestAxml({ utf8: false, debuggableAttr: 'false' }),
        },
      ]);

      const mockClient = {
        getPackagePaths: async () => ['/data/app/com.solo.app/base.apk'],
        pullFile: async (_serial: string, _remote: string, local: string): Promise<AdbCommandResult> => {
          await fs.writeFile(local, baseApk);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      } as unknown as AdbClient;

      const result = await enablePackageDebuggable({
        client: mockClient,
        serial: 'EMU-5554',
        packageName: 'com.solo.app',
        mode: 'export',
        exportDir: tmp,
        configDir: tmp,
      });

      expect(result.exportedPaths?.length).toBe(1);
      const exportedBytes = await fs.readFile(result.exportedPaths![0]!);
      expect(verifyApkV2(exportedBytes)).toEqual({ valid: true });
      const parsed = parseZip(exportedBytes);
      const manifest = readZipEntryData(
        parsed.entries.find((e) => e.name === 'AndroidManifest.xml')!,
      );
      expect(inspectAxmlDebuggable(manifest)).toBe(true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
