export interface FallbackCheckInput {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isStdinTty: boolean;
  readonly isStdoutTty: boolean;
}

export type FallbackReason =
  | 'cli-args'
  | 'multiplexer'
  | 'tsp-disabled'
  | 'non-tty'
  | null;

/**
 * Determine whether `tadb` should immediately fall back to raw `adb` passthrough
 * before attempting a Tern Surface Protocol (TSP) handshake.
 */
export function getFallbackReason(input: FallbackCheckInput): FallbackReason {
  if (input.args.length > 0) {
    return 'cli-args';
  }
  if (input.env['TMUX'] || input.env['ZELLIJ'] || input.env['STY']) {
    return 'multiplexer';
  }
  if (input.env['TERN_TSP'] === '0') {
    return 'tsp-disabled';
  }
  if (!input.isStdinTty || !input.isStdoutTty) {
    return 'non-tty';
  }
  return null;
}

/**
 * Resolve the `adb` executable path, honoring `TADB_ADB_PATH` for overrides/testing.
 */
export function resolveAdbBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env['TADB_ADB_PATH'] || 'adb';
}

/**
 * Execute system `adb` transparently with inherited stdio and return its exit code.
 */
export function passthroughAdb(args: readonly string[]): number {
  const adb = resolveAdbBinary();
  const proc = Bun.spawnSync([adb, ...args], {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return proc.exitCode ?? 1;
}
