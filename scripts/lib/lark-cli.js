import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  compareLarkCliVersions,
  findLarkCliCandidates,
  isSupportedLarkCliVersion,
  parseLarkCliVersion,
  SUPPORTED_LARK_CLI_VERSION,
} from '../../src/lark-document.js';
import { createChildEnv, resolveNpmExecutable } from './common.js';

// This is a separate optional installation; it must not change Bridge's locked
// production dependencies or run arbitrary npm dependency lifecycle scripts.
export const LARK_CLI_VERSION = SUPPORTED_LARK_CLI_VERSION;
export const LARK_CLI_MARKER = '.larkbridge-managed';
export const LARK_CLI_MARKER_CONTENT = 'LarkBridge managed official CLI\n';
const CLI_PACKAGE = '@larksuite/cli';
const VERSION_QUERY_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 45_000;
const PROBE_TIMEOUT_MS = 5_000;

export function documentReadStatus(larkCli, platform = process.platform) {
  // The packaged Bridge SDK supplies the read-only app-identity API on macOS.
  // This reports the configured backend, not a remote permission check.
  if (platform === 'darwin') return { status: 'available', backend: 'feishu_api' };
  if (larkCli?.status === 'available' || larkCli?.status === 'installed') {
    return { status: 'available' };
  }
  return { status: 'unavailable', reason: larkCli?.reason ?? 'cli_unavailable' };
}

export async function isManagedLarkCli(appSupportDir) {
  try {
    const directory = path.join(appSupportDir, 'lark-cli');
    const dir = await fs.lstat(directory);
    const markerPath = path.join(directory, LARK_CLI_MARKER);
    const marker = await fs.lstat(markerPath);
    return dir.isDirectory() && !dir.isSymbolicLink() && marker.isFile() &&
      !marker.isSymbolicLink() && marker.nlink === 1 && marker.size <= 128 &&
      await fs.readFile(markerPath, 'utf8') === LARK_CLI_MARKER_CONTENT;
  } catch {
    return false;
  }
}

function run(executable, args, env, spawn = spawnSync, timeout = INSTALL_TIMEOUT_MS) {
  const result = spawn(executable, args, {
    env, stdio: 'ignore', timeout, shell: false,
  });
  return !result.error && result.status === 0;
}

function probeCandidate(executable, env, spawn) {
  const version = spawn(executable, ['--version'], {
    env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
    maxBuffer: 16 * 1024, timeout: PROBE_TIMEOUT_MS, shell: false,
  });
  if (version.error || version.status !== 0) return null;
  const parsed = parseLarkCliVersion(version.stdout);
  if (!isSupportedLarkCliVersion(version.stdout) ||
      !run(executable, ['docs', '+fetch', '--help'], env, spawn, PROBE_TIMEOUT_MS)) {
    return null;
  }
  return parsed;
}

async function findBestCandidate(candidates, env, spawn) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let probeDir;
  try {
    probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lark-cli-probe-'));
    const probeEnv = { ...env, HOME: probeDir, TMPDIR: probeDir,
      LARKSUITE_CLI_CONFIG_DIR: path.join(probeDir, 'config') };
    let best = null;
    for (const candidate of candidates) {
      try {
        const version = probeCandidate(candidate, probeEnv, spawn);
        if (version && (!best || compareLarkCliVersions(version, best.version) > 0)) {
          best = { executable: candidate, version };
        }
      } catch {
        // A damaged candidate does not prevent trying the next one.
      }
    }
    return best;
  } finally {
    if (probeDir) await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}

function queryLatestLarkCliVersion(npm, env, spawn) {
  const result = spawn(npm, [
    'view', CLI_PACKAGE, 'dist-tags.latest', '--json',
    '--fetch-retries=0', '--fetch-timeout=5000',
  ], {
    env: { ...env, npm_config_fetch_retries: '0', npm_config_fetch_timeout: '5000',
      npm_config_update_notifier: 'false' },
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
    maxBuffer: 16 * 1024, timeout: VERSION_QUERY_TIMEOUT_MS, shell: false,
  });
  if (result.error || result.status !== 0) return null;
  let output = result.stdout?.trim();
  if (!output) return null;
  try {
    const parsed = JSON.parse(output);
    if (typeof parsed === 'string') output = parsed;
  } catch {
    // Some npm versions print the version without JSON quoting.
  }
  const version = parseLarkCliVersion(output);
  return version && !version.includes('-') ? version : null;
}

async function lstatOrNull(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function installManagedLarkCli({ layout, targetVersion, npmPath, nodePath,
  childEnv, spawn }) {
  const destination = path.join(layout.appSupportDir, 'lark-cli');
  const lock = path.join(layout.appSupportDir, '.lark-cli-install-lock');
  let stage;
  let locked = false;
  let previous;
  try {
    await fs.mkdir(lock, { mode: 0o700 });
    locked = true;
    const existing = await lstatOrNull(destination);
    if (existing && !await isManagedLarkCli(layout.appSupportDir)) {
      return { status: 'unavailable', reason: 'existing_install_unusable' };
    }
    stage = await fs.mkdtemp(path.join(layout.appSupportDir, '.lark-cli-stage-'));
    const temp = path.join(stage, 'tmp');
    await fs.mkdir(temp, { mode: 0o700 });
    const installEnv = { ...childEnv, TMPDIR: temp,
      npm_config_cache: path.join(stage, 'npm-cache'),
      npm_config_fetch_retries: '0', npm_config_fetch_timeout: '15000',
      npm_config_update_notifier: 'false', LARK_CLI_RUN: '1' };
    if (!run(npmPath, ['install', '--prefix', stage, '--no-save', '--no-package-lock',
      '--ignore-scripts', '--no-audit', '--no-fund', `${CLI_PACKAGE}@${targetVersion}`],
    installEnv, spawn, INSTALL_TIMEOUT_MS)) {
      return { status: 'unavailable', reason: 'install_failed' };
    }
    const packageDir = path.join(stage, 'node_modules', '@larksuite', 'cli');
    // The official package's own installer fetches and verifies its platform
    // binary using its published checksum; all other lifecycle scripts stay off.
    if (!run(nodePath, [path.join(packageDir, 'scripts', 'install.js')], installEnv,
      spawn, INSTALL_TIMEOUT_MS)) {
      return { status: 'unavailable', reason: 'install_failed' };
    }
    const binary = path.join(packageDir, 'bin', 'lark-cli');
    const verifyEnv = { ...installEnv, HOME: temp,
      LARKSUITE_CLI_CONFIG_DIR: path.join(temp, 'config') };
    const verifiedVersion = probeCandidate(binary, verifyEnv, spawn);
    if (!verifiedVersion || compareLarkCliVersions(verifiedVersion, targetVersion) !== 0) {
      return { status: 'unavailable', reason: 'install_failed' };
    }
    await fs.rm(path.join(stage, 'npm-cache'), { recursive: true, force: true });
    await fs.rm(temp, { recursive: true, force: true });
    await fs.writeFile(path.join(stage, LARK_CLI_MARKER), LARK_CLI_MARKER_CONTENT,
      { flag: 'wx', mode: 0o600 });
    if (existing) {
      previous = `${stage}-previous`;
      await fs.rename(destination, previous);
    }
    try {
      await fs.rename(stage, destination);
      stage = null;
    } catch (error) {
      if (previous) {
        try {
          await fs.rename(previous, destination);
          previous = null;
        } catch {
          // Preserve the previous installation for manual recovery.
        }
      }
      throw error;
    }
    if (previous) await fs.rm(previous, { recursive: true, force: true }).catch(() => {});
    return { status: 'installed', version: targetVersion };
  } catch {
    return { status: 'unavailable', reason: 'install_failed' };
  } finally {
    if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    if (locked) await fs.rmdir(lock).catch(() => {});
  }
}

export async function ensureLarkCli({ layout, env = process.env,
  nodePath = process.execPath, npmPath, spawn = spawnSync,
  findCandidates = findLarkCliCandidates } = {}) {
  const childEnv = createChildEnv({ env, layout, nodePath });
  const candidates = findCandidates({ env: childEnv, homeDir: layout.homeDir,
    appSupportDir: layout.appSupportDir });
  const best = await findBestCandidate(candidates, childEnv, spawn);
  const destination = path.join(layout.appSupportDir, 'lark-cli');
  let destinationEntry;
  try {
    destinationEntry = await lstatOrNull(destination);
  } catch {
    destinationEntry = null;
  }
  const destinationManaged = destinationEntry ? await isManagedLarkCli(layout.appSupportDir) : false;
  if (destinationEntry && !destinationManaged && !best) {
    return { status: 'unavailable', reason: 'existing_install_unusable' };
  }

  let resolvedNpm = npmPath;
  if (!resolvedNpm) {
    try {
      resolvedNpm = resolveNpmExecutable({ nodePath, env: childEnv, layout });
    } catch {
      return best ? { status: 'available', version: best.version }
        : { status: 'unavailable', reason: 'npm_missing' };
    }
  }

  let latest = null;
  try {
    latest = queryLatestLarkCliVersion(resolvedNpm, childEnv, spawn);
  } catch {
    latest = null;
  }
  if (!latest) {
    return best ? { status: 'available', version: best.version }
      : { status: 'unavailable', reason: 'version_query_failed' };
  }
  if (best && compareLarkCliVersions(best.version, latest) >= 0) {
    return { status: 'available', version: best.version };
  }
  if (destinationEntry && !destinationManaged) {
    return { status: 'available', version: best.version, reason: 'existing_install_unusable' };
  }

  const installed = await installManagedLarkCli({ layout, targetVersion: latest,
    npmPath: resolvedNpm, nodePath, childEnv, spawn });
  if (installed.status === 'installed') return installed;
  return best ? { status: 'available', version: best.version } : installed;
}
