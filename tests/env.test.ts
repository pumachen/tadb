import { describe, expect, test } from 'bun:test';
import { getFallbackReason, resolveAdbBinary } from '../src/env.ts';

describe('env fallback detection', () => {
  const baseInput = {
    args: [] as string[],
    env: {} as Record<string, string | undefined>,
    isStdinTty: true,
    isStdoutTty: true,
  };

  test('returns null in clean interactive TTY without args or multiplexers', () => {
    expect(getFallbackReason(baseInput)).toBeNull();
  });

  test('falls back on any CLI argument', () => {
    expect(getFallbackReason({ ...baseInput, args: ['devices'] })).toBe('cli-args');
    expect(getFallbackReason({ ...baseInput, args: ['-s', 'abc', 'shell'] })).toBe('cli-args');
  });

  test('falls back inside TMUX, ZELLIJ, or STY multiplexers', () => {
    expect(getFallbackReason({ ...baseInput, env: { TMUX: '/tmp/tmux-1000/default,1,0' } })).toBe('multiplexer');
    expect(getFallbackReason({ ...baseInput, env: { ZELLIJ: '0' } })).toBe('multiplexer');
    expect(getFallbackReason({ ...baseInput, env: { STY: '1234.pts-0.host' } })).toBe('multiplexer');
  });

  test('falls back when TERN_TSP=0', () => {
    expect(getFallbackReason({ ...baseInput, env: { TERN_TSP: '0' } })).toBe('tsp-disabled');
  });

  test('falls back when stdin or stdout is not a TTY', () => {
    expect(getFallbackReason({ ...baseInput, isStdinTty: false })).toBe('non-tty');
    expect(getFallbackReason({ ...baseInput, isStdoutTty: false })).toBe('non-tty');
  });

  test('resolves adb binary override from TADB_ADB_PATH', () => {
    expect(resolveAdbBinary({})).toBe('adb');
    expect(resolveAdbBinary({ TADB_ADB_PATH: '/custom/adb' })).toBe('/custom/adb');
  });
});
