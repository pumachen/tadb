import { describe, expect, test } from 'bun:test';
import {
  buildInteractiveShellArgs,
  resolveTernBinary,
} from '../src/adb/shell-launcher.ts';

describe('interactive shell escape hatch', () => {
  test('uses tern split right when TERN_PANE is set', () => {
    const args = buildInteractiveShellArgs('emulator-5554', {
      TERN_PANE: 'pane-42',
      TADB_ADB_PATH: '/opt/homebrew/bin/adb',
    });
    expect(args).toEqual([
      'split',
      'pane-42',
      'right',
      '--',
      '/opt/homebrew/bin/adb',
      '-s',
      'emulator-5554',
      'shell',
    ]);
  });

  test('falls back to tern new tab when TERN_PANE is absent', () => {
    const args = buildInteractiveShellArgs('192.168.1.50:5555', {});
    expect(args).toEqual([
      'new',
      'tab',
      '--',
      'adb',
      '-s',
      '192.168.1.50:5555',
      'shell',
    ]);
  });

  test('rejects blank serial to uphold multi-device safety', () => {
    expect(() => buildInteractiveShellArgs('', { TERN_PANE: 'p1' })).toThrow();
  });

  test('resolves tern binary override', () => {
    expect(resolveTernBinary({})).toBe('tern');
    expect(resolveTernBinary({ TADB_TERN_PATH: '/usr/local/bin/tern' })).toBe(
      '/usr/local/bin/tern',
    );
  });
});
