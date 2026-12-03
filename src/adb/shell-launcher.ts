import { resolveAdbBinary } from '../env.ts';
import { buildDeviceCommandArgs } from './client.ts';

export interface ShellLaunchResult {
  readonly ok: boolean;
  readonly command: string;
  readonly error?: string;
}

/**
 * Resolve the `tern` CLI executable path.
 */
export function resolveTernBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env['TADB_TERN_PATH'] || 'tern';
}

/**
 * Build the `tern` CLI argument vector that opens a new normal Tern pane
 * running `adb -s <serial> shell`.
 */
export function buildInteractiveShellArgs(
  serial: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const adbBin = resolveAdbBinary(env);
  const adbArgs = buildDeviceCommandArgs(serial, ['shell']);
  const paneId = env['TERN_PANE']?.trim();

  if (paneId) {
    return ['split', paneId, 'right', '--', adbBin, ...adbArgs];
  }
  return ['new', 'tab', '--', adbBin, ...adbArgs];
}

/**
 * Open an independent native Tern pane running `adb -s <serial> shell`.
 */
export async function openInteractiveShellPane(
  serial: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ShellLaunchResult> {
  const ternBin = resolveTernBinary(env);
  const args = buildInteractiveShellArgs(serial, env);
  const command = [ternBin, ...args].join(' ');

  try {
    const proc = Bun.spawn([ternBin, ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return {
        ok: false,
        command,
        error: stderr.trim() || `tern exited with code ${exitCode}`,
      };
    }
    return { ok: true, command };
  } catch (err) {
    return {
      ok: false,
      command,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
