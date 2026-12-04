import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface InstallApkOptions {
  /** `-r`: replace existing application (default true). */
  readonly replace?: boolean;
  /** `-d`: allow version code downgrade. */
  readonly downgrade?: boolean;
  /** `-g`: grant all runtime permissions. */
  readonly grantPermissions?: boolean;
  /** `-t`: allow test packages. */
  readonly testOnly?: boolean;
}

export interface LocalApkEntry {
  readonly name: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/**
 * Normalize a user-typed, pasted, or Finder drag-and-dropped APK path:
 * - strips matching surrounding single/double quotes
 * - unescapes shell-escaped spaces (`\ `)
 * - expands leading `~`
 * - resolves relative paths against `cwd`
 */
export function normalizeApkPath(
  rawInput: string,
  cwd: string = process.cwd(),
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  let cleaned = rawInput.trim();
  if (!cleaned) {
    throw new Error('请输入或拖入 .apk 文件路径');
  }

  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Unescape POSIX Finder/shell backslash-escaped spaces & punctuation (never mangle Windows paths)
  if (platform !== 'win32') {
    cleaned = cleaned.replace(/\\([ ()[\]'"])/g, '$1');
  }

  if (cleaned === '~') {
    cleaned = homeDir;
  } else if (cleaned.startsWith('~/') || (platform === 'win32' && cleaned.startsWith('~\\'))) {
    cleaned =
      platform === 'win32'
        ? path.win32.join(homeDir, cleaned.slice(2))
        : path.join(homeDir, cleaned.slice(2));
  }

  const resolved =
    platform === 'win32' ? path.win32.resolve(cwd, cleaned) : path.resolve(cwd, cleaned);
  if (!resolved.toLowerCase().endsWith('.apk')) {
    throw new Error(`文件不是 .apk 安装包：${resolved}`);
  }
  return resolved;
}

/**
 * Build the `adb` subcommand arguments for `adb -s <serial> install [flags] <apkPath>`.
 */
export function buildInstallApkArgs(
  apkPath: string,
  options: InstallApkOptions = {},
): string[] {
  const args: string[] = ['install'];
  if (options.replace ?? true) args.push('-r');
  if (options.downgrade) args.push('-d');
  if (options.grantPermissions) args.push('-g');
  if (options.testOnly) args.push('-t');
  args.push(apkPath);
  return args;
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.gradle',
  '.idea',
  'Library',
  'Temp',
]);

/**
 * Scan `rootDir` (up to `maxDepth` levels) for `.apk` files, sorted newest first.
 */
export async function scanLocalApks(
  rootDir: string = process.cwd(),
  maxDepth = 3,
  maxResults = 12,
): Promise<LocalApkEntry[]> {
  const found: LocalApkEntry[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || found.length >= maxResults * 2) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.apk')) {
        const fullPath = path.join(dir, entry.name);
        try {
          const stat = await fs.stat(fullPath);
          found.push({
            name: entry.name,
            path: fullPath,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  await walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxResults);
}
