import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pkg from '../package.json';
import { parseZip, readZipEntryData } from './adb/apk-zip.ts';
import { resolveTernBinary } from './adb/shell-launcher.ts';

export const DEFAULT_REPO = 'pumachen/tadb';
export const CURRENT_VERSION: string = pkg.version;

export interface ReleaseTarget {
  readonly os: 'darwin' | 'linux' | 'windows';
  readonly arch: 'arm64' | 'x64';
  readonly archiveExt: 'tar.gz' | 'zip';
  readonly assetName: string;
  readonly binaryName: 'tadb' | 'tadb.exe';
}

export interface UpdateCliOptions {
  readonly version: string;
  readonly checkOnly: boolean;
  readonly force: boolean;
  readonly skipPlugin: boolean;
  readonly installDir?: string;
  readonly help: boolean;
}

export interface ReleaseAssetInfo {
  readonly tagName: string;
  readonly assetUrl: string;
  readonly checksumsUrl: string | null;
  readonly htmlUrl?: string;
}

export interface RunUpdateDependencies {
  readonly fetchFn?: typeof fetch;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly execPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly currentVersion?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly updatePluginFn?: (pluginDir: string, env: Readonly<Record<string, string | undefined>>) => Promise<boolean>;
}

const UPDATE_HELP_TEXT = `tadb update — 自动下载并安装 GitHub Release 更新

用法:
  tadb update [选项]

选项:
  --version <tag>   安装指定 Release 标签（例如 v0.2.0，默认 latest）
  --check           仅检查是否有可用更新，不下载或安装
  -f, --force       即使已是最新版本也强制重新下载安装
  --dir <path>      指定二进制安装目录（默认覆盖当前运行的 tadb）
  --no-plugin       跳过更新 Tern 宿主插件
  -h, --help        显示此帮助信息

环境变量:
  TADB_REPO         GitHub 仓库（默认 pumachen/tadb）
  TADB_INSTALL_DIR  默认安装目录
  TADB_SKIP_PLUGIN  设为 1 跳过 Tern 插件更新
  TADB_TERN_PATH    自定义 tern CLI 路径`;

export function parseUpdateArgs(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): UpdateCliOptions {
  let version = 'latest';
  let checkOnly = false;
  let force = false;
  let skipPlugin = env['TADB_SKIP_PLUGIN'] === '1';
  let installDir: string | undefined = env['TADB_INSTALL_DIR'] || undefined;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    switch (arg) {
      case '-h':
      case '--help':
        help = true;
        break;
      case '--check':
        checkOnly = true;
        break;
      case '-f':
      case '--force':
        force = true;
        break;
      case '--no-plugin':
        skipPlugin = true;
        break;
      case '--version':
      case '-v': {
        const next = args[i + 1];
        if (!next || next.startsWith('-')) {
          throw new Error(`${arg} 需要指定 Release 标签（例如 v0.2.0）`);
        }
        version = next.trim();
        i++;
        break;
      }
      case '--dir': {
        const next = args[i + 1];
        if (!next || next.startsWith('-')) {
          throw new Error('--dir 需要指定目标目录路径');
        }
        installDir = next.trim();
        i++;
        break;
      }
      default:
        throw new Error(`未知参数：${arg}（运行 tadb update --help 查看用法）`);
    }
  }

  return {
    version,
    checkOnly,
    force,
    skipPlugin,
    ...(installDir !== undefined ? { installDir } : {}),
    help,
  };
}

export function detectReleaseTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseTarget {
  let osName: ReleaseTarget['os'];
  let archiveExt: ReleaseTarget['archiveExt'];
  let binaryName: ReleaseTarget['binaryName'];

  switch (platform) {
    case 'darwin':
      osName = 'darwin';
      archiveExt = 'tar.gz';
      binaryName = 'tadb';
      break;
    case 'linux':
      osName = 'linux';
      archiveExt = 'tar.gz';
      binaryName = 'tadb';
      break;
    case 'win32':
      osName = 'windows';
      archiveExt = 'zip';
      binaryName = 'tadb.exe';
      break;
    default:
      throw new Error(`不支持的操作系统：${platform}`);
  }

  let normArch: ReleaseTarget['arch'];
  if (arch === 'arm64' || arch === 'aarch64') {
    normArch = 'arm64';
  } else if (arch === 'x64' || arch === 'x86_64' || arch === 'amd64') {
    normArch = 'x64';
  } else {
    throw new Error(`不支持的 CPU 架构：${arch}`);
  }

  if (osName === 'windows' && normArch !== 'x64') {
    throw new Error(`Windows 目前仅提供 x64 预编译包，暂不支持 ${normArch}`);
  }

  return {
    os: osName,
    arch: normArch,
    archiveExt,
    assetName: `tadb-${osName}-${normArch}.${archiveExt}`,
    binaryName,
  };
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | null;
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    prerelease: match[4] ?? null,
  };
}

/**
 * Compare two semver version strings (with or without leading `v`).
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.replace(/^v/i, '').localeCompare(b.replace(/^v/i, ''));
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

/**
 * Parse `checksums.txt` (`<sha256>  <filename>` or `<sha256> *<filename>`) into a map.
 */
export function parseChecksums(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const file = match[2]!.trim();
    if (file) map[file] = hash;
  }
  return map;
}

export function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Resolve where the updated `tadb` binary should be installed.
 * Prefers replacing the currently running compiled `tadb` binary in-place;
 * falls back to `~/.local/bin/tadb` (or `%LOCALAPPDATA%\tadb\bin\tadb.exe`) when running via `bun`.
 */
export async function resolveTargetBinaryPath(options: {
  readonly installDir?: string;
  readonly execPath?: string;
  readonly binaryName: 'tadb' | 'tadb.exe';
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (options.installDir) {
    const resolvedDir =
      platform === 'win32'
        ? path.win32.resolve(options.installDir)
        : path.resolve(options.installDir);
    return platform === 'win32'
      ? path.win32.join(resolvedDir, options.binaryName)
      : path.join(resolvedDir, options.binaryName);
  }

  const execPath = options.execPath ?? process.execPath;
  const execBase = (platform === 'win32' ? path.win32.basename(execPath) : path.basename(execPath)).toLowerCase();
  const isCompiledTadb = execBase === 'tadb' || execBase === 'tadb.exe';
  if (isCompiledTadb) {
    try {
      return await fs.realpath(execPath);
    } catch {
      return execPath;
    }
  }

  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA'] || path.win32.join(os.homedir(), 'AppData', 'Local');
    return path.win32.join(localAppData, 'tadb', 'bin', options.binaryName);
  }
  return path.join(os.homedir(), '.local', 'bin', options.binaryName);
}

/**
 * Query GitHub Releases API for release metadata & download URLs, falling back to
 * direct `releases/latest/download` URLs if the GitHub API is rate-limited.
 */
export async function fetchReleaseInfo(
  repo: string,
  version: string,
  target: ReleaseTarget,
  fetchFn: typeof fetch = fetch,
): Promise<ReleaseAssetInfo> {
  const isLatest = version === 'latest';
  const apiUrl = isLatest
    ? `https://api.github.com/repos/${repo}/releases/latest`
    : `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(version)}`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `tadb/${CURRENT_VERSION}`,
  };

  try {
    const resp = await fetchFn(apiUrl, { headers });
    if (resp.ok) {
      const data = (await resp.json()) as {
        tag_name?: string;
        html_url?: string;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      };
      const tagName = data.tag_name || version;
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const matchingAsset = assets.find((a) => a.name === target.assetName);
      const checksumsAsset = assets.find((a) => a.name === 'checksums.txt');
      if (!matchingAsset?.browser_download_url) {
        throw new Error(`Release ${tagName} 中未找到适用于当前平台的安装包：${target.assetName}`);
      }
      return {
        tagName,
        assetUrl: matchingAsset.browser_download_url,
        checksumsUrl: checksumsAsset?.browser_download_url ?? null,
        ...(data.html_url ? { htmlUrl: data.html_url } : {}),
      };
    }

    if (resp.status === 404) {
      throw new Error(
        isLatest
          ? `仓库 ${repo} 尚未发布任何 GitHub Release`
          : `未找到 Release 标签：${version}（仓库 ${repo}）`,
      );
    }

    // Fall through to direct download URL on rate-limit (403/429) or transient API errors
  } catch (err) {
    if (err instanceof Error && (err.message.includes('未找到') || err.message.includes('尚未发布'))) {
      throw err;
    }
  }

  const baseUrl = isLatest
    ? `https://github.com/${repo}/releases/latest/download`
    : `https://github.com/${repo}/releases/download/${encodeURIComponent(version)}`;
  return {
    tagName: version,
    assetUrl: `${baseUrl}/${target.assetName}`,
    checksumsUrl: `${baseUrl}/checksums.txt`,
  };
}

async function extractArchive(
  archivePath: string,
  extractDir: string,
  archiveExt: ReleaseTarget['archiveExt'],
): Promise<void> {
  await fs.mkdir(extractDir, { recursive: true });

  if (archiveExt === 'tar.gz') {
    const proc = Bun.spawn(['tar', '-xzf', archivePath, '-C', extractDir], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`解压 ${path.basename(archivePath)} 失败：${stderr.trim() || `tar exit ${exitCode}`}`);
    }
    return;
  }

  // Pure TypeScript ZIP extraction for Windows packages
  const zipBytes = await fs.readFile(archivePath);
  const parsed = parseZip(zipBytes);
  const resolvedRoot = path.resolve(extractDir);

  for (const entry of parsed.entries) {
    const normalized = entry.name.replace(/\\/g, '/');
    const dest = path.resolve(extractDir, normalized);
    if (!dest.startsWith(resolvedRoot + path.sep) && dest !== resolvedRoot) {
      throw new Error(`压缩包包含不安全路径：${entry.name}`);
    }
    if (normalized.endsWith('/')) {
      await fs.mkdir(dest, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const content = readZipEntryData(entry);
      await fs.writeFile(dest, content);
    }
  }
}

async function replaceBinaryAtomically(
  sourceBin: string,
  targetBin: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const targetDir = path.dirname(targetBin);
  await fs.mkdir(targetDir, { recursive: true });

  const stagePath = path.join(targetDir, `.tadb-update-${process.pid}-${Date.now()}.tmp`);
  await fs.copyFile(sourceBin, stagePath);

  if (platform !== 'win32') {
    await fs.chmod(stagePath, 0o755);
    await fs.rename(stagePath, targetBin);
    return;
  }

  // Windows: rename running executable out of the way before placing the new binary
  const backupPath = `${targetBin}.old`;
  await fs.rm(backupPath, { force: true }).catch(() => {});
  let movedOld = false;
  try {
    await fs.rename(targetBin, backupPath);
    movedOld = true;
  } catch {
    // Target may not exist yet
  }

  try {
    await fs.rename(stagePath, targetBin);
  } catch (err) {
    if (movedOld) {
      await fs.rename(backupPath, targetBin).catch(() => {});
    }
    await fs.rm(stagePath, { force: true }).catch(() => {});
    throw err;
  }

  await fs.rm(backupPath, { force: true }).catch(() => {});
}

async function defaultUpdateTernPlugin(
  pluginDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const candidates = [resolveTernBinary(env)];
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Tern.app/Contents/MacOS/tern');
  } else if (process.platform === 'win32' && env['LOCALAPPDATA']) {
    candidates.push(path.win32.join(env['LOCALAPPDATA'], 'Programs', 'Tern', 'tern.exe'));
  }

  for (const ternBin of candidates) {
    try {
      const proc = Bun.spawn([ternBin, 'plugin', 'install', pluginDir, '--force'], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const exitCode = await proc.exited;
      if (exitCode === 0) return true;
    } catch {
      // Try next candidate
    }
  }
  return false;
}

/**
 * Execute `tadb update` CLI command and return process exit code.
 */
export async function runUpdateCommand(
  args: readonly string[],
  deps: RunUpdateDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const fetchFn = deps.fetchFn ?? fetch;
  const currentVersion = deps.currentVersion ?? CURRENT_VERSION;

  let options: UpdateCliOptions;
  try {
    options = parseUpdateArgs(args, env);
  } catch (err) {
    stderr(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (options.help) {
    stdout(UPDATE_HELP_TEXT);
    return 0;
  }

  const repo = env['TADB_REPO']?.trim() || DEFAULT_REPO;
  let target: ReleaseTarget;
  try {
    target = detectReleaseTarget(platform, arch);
  } catch (err) {
    stderr(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  stdout(`==> 正在检查 ${repo} Release 更新（当前版本 v${currentVersion.replace(/^v/i, '')}）...`);

  let release: ReleaseAssetInfo;
  try {
    release = await fetchReleaseInfo(repo, options.version, target, fetchFn);
  } catch (err) {
    stderr(`✗ 获取 Release 信息失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const hasConcreteTag = release.tagName !== 'latest';
  const isUpToDate =
    hasConcreteTag &&
    options.version === 'latest' &&
    compareSemver(release.tagName, currentVersion) <= 0;

  if (isUpToDate && !options.force) {
    stdout(`✓ tadb 已是最新版本（${release.tagName}）`);
    return 0;
  }

  if (options.checkOnly) {
    stdout(
      `==> 发现可用版本：${release.tagName}（当前 v${currentVersion.replace(/^v/i, '')}）`,
    );
    if (release.htmlUrl) {
      stdout(`    Release 页面：${release.htmlUrl}`);
    }
    stdout(`    运行 \`tadb update\` 即可自动下载安装。`);
    return 0;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-update-'));
  try {
    stdout(`==> 正在下载 ${target.assetName}（${release.tagName}）...`);
    const assetResp = await fetchFn(release.assetUrl, {
      headers: { 'User-Agent': `tadb/${currentVersion}` },
      redirect: 'follow',
    });
    if (!assetResp.ok) {
      throw new Error(`下载失败（HTTP ${assetResp.status}）：${release.assetUrl}`);
    }

    const assetBytes = new Uint8Array(await assetResp.arrayBuffer());
    const archivePath = path.join(tempDir, target.assetName);
    await fs.writeFile(archivePath, assetBytes);

    // Verify SHA-256 checksum if checksums.txt is available
    if (release.checksumsUrl) {
      try {
        const sumResp = await fetchFn(release.checksumsUrl, {
          headers: { 'User-Agent': `tadb/${currentVersion}` },
          redirect: 'follow',
        });
        if (sumResp.ok) {
          const checksums = parseChecksums(await sumResp.text());
          const expected = checksums[target.assetName];
          if (expected) {
            const actual = sha256Hex(assetBytes);
            if (actual !== expected) {
              throw new Error(
                `SHA-256 校验失败（期望 ${expected}，实际 ${actual}）`,
              );
            }
            stdout(`✓ SHA-256 校验通过（${target.assetName}）`);
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('SHA-256 校验失败')) {
          throw err;
        }
        // Non-fatal if checksums.txt cannot be fetched
      }
    }

    const extractDir = path.join(tempDir, 'extract');
    await extractArchive(archivePath, extractDir, target.archiveExt);

    const extractedBin = path.join(extractDir, target.binaryName);
    try {
      const stat = await fs.stat(extractedBin);
      if (!stat.isFile()) {
        throw new Error('not a file');
      }
    } catch {
      throw new Error(`压缩包内未找到可执行文件：${target.binaryName}`);
    }

    const targetBin = await resolveTargetBinaryPath({
      ...(options.installDir !== undefined ? { installDir: options.installDir } : {}),
      ...(deps.execPath !== undefined ? { execPath: deps.execPath } : {}),
      binaryName: target.binaryName,
      platform,
      env,
    });

    await replaceBinaryAtomically(extractedBin, targetBin, platform);
    stdout(`✓ 已安装 tadb ${release.tagName} 到 ${targetBin}`);

    // Update Tern host plugin if bundled and enabled
    if (!options.skipPlugin) {
      const extractedPlugin = path.join(extractDir, 'tern-plugin');
      let hasPlugin = false;
      try {
        hasPlugin = (await fs.stat(extractedPlugin)).isDirectory();
      } catch {
        hasPlugin = false;
      }

      if (hasPlugin) {
        const updatePlugin = deps.updatePluginFn ?? defaultUpdateTernPlugin;
        const ok = await updatePlugin(extractedPlugin, env);
        if (ok) {
          stdout('✓ 已同步更新 Tern 宿主插件（重启 Tern 窗口生效）');
        }
      }
    }

    return 0;
  } catch (err) {
    stderr(`✗ 更新失败：${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
