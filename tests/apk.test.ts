import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  buildInstallApkArgs,
  normalizeApkPath,
  scanLocalApks,
} from '../src/adb/apk.ts';

describe('APK installer helpers', () => {
  test('normalizeApkPath handles quotes, shell-escaped spaces, tilde and relative paths', () => {
    expect(
      normalizeApkPath("'/tmp/My App/release.apk'", '/work', '/Users/dev'),
    ).toBe('/tmp/My App/release.apk');

    expect(
      normalizeApkPath('/tmp/My\\ App/debug.apk', '/work', '/Users/dev'),
    ).toBe('/tmp/My App/debug.apk');

    expect(
      normalizeApkPath('~/Downloads/game.APK', '/work', '/Users/dev'),
    ).toBe('/Users/dev/Downloads/game.APK');

    expect(
      normalizeApkPath('./build/app.apk', '/work', '/Users/dev', 'darwin'),
    ).toBe('/work/build/app.apk');

    expect(
      normalizeApkPath('"C:\\Users\\dev\\My App\\app-release.apk"', 'C:\\work', 'C:\\Users\\dev', 'win32'),
    ).toBe('C:\\Users\\dev\\My App\\app-release.apk');

    expect(
      normalizeApkPath('~\\Downloads\\game.apk', 'C:\\work', 'C:\\Users\\dev', 'win32'),
    ).toBe('C:\\Users\\dev\\Downloads\\game.apk');
  });

  test('normalizeApkPath rejects empty or non-apk paths', () => {
    expect(() => normalizeApkPath('')).toThrow();
    expect(() => normalizeApkPath('/tmp/not-an-apk.zip')).toThrow();
  });

  test('buildInstallApkArgs constructs adb install flags accurately', () => {
    expect(buildInstallApkArgs('/tmp/app.apk')).toEqual([
      'install',
      '-r',
      '/tmp/app.apk',
    ]);

    expect(
      buildInstallApkArgs('/tmp/app.apk', {
        replace: true,
        downgrade: true,
        grantPermissions: true,
        testOnly: true,
      }),
    ).toEqual(['install', '-r', '-d', '-g', '-t', '/tmp/app.apk']);

    expect(buildInstallApkArgs('/tmp/app.apk', { replace: false })).toEqual([
      'install',
      '/tmp/app.apk',
    ]);
  });

  test('scanLocalApks discovers .apk files sorted newest first and ignores node_modules', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-apk-test-'));
    try {
      const subDir = path.join(tmpDir, 'builds');
      const ignoredDir = path.join(tmpDir, 'node_modules');
      await fs.mkdir(subDir, { recursive: true });
      await fs.mkdir(ignoredDir, { recursive: true });

      const older = path.join(tmpDir, 'old.apk');
      const newer = path.join(subDir, 'new.apk');
      const ignored = path.join(ignoredDir, 'ignored.apk');
      const other = path.join(tmpDir, 'readme.txt');

      await fs.writeFile(older, 'old');
      await fs.writeFile(newer, 'newer-content');
      await fs.writeFile(ignored, 'skip');
      await fs.writeFile(other, 'text');

      const now = Date.now() / 1000;
      await fs.utimes(older, now - 100, now - 100);
      await fs.utimes(newer, now, now);

      const apks = await scanLocalApks(tmpDir);
      expect(apks.map((a) => a.name)).toEqual(['new.apk', 'old.apk']);
      expect(apks[0]!.sizeBytes).toBe('newer-content'.length);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
