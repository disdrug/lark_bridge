import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import {
  ConfigError,
  WORKSPACE_FILES_DIRECTORY,
  loadConfig,
  validateConfig,
} from "../../src/config.js";
import {
  InstallerError,
  LABEL,
  assertNodeVersion,
  createChildEnv,
  createLaunchctl,
  createServiceEnv,
  resolveCopilotExecutable,
  resolveExecutable,
  resolveNpmExecutable,
  verifyExecutableRuns,
} from "./common.js";
import { renderLaunchAgentPlist } from "./plist.js";

const RUNTIME_ROOT_FILES = ["package.json", "package-lock.json"];
const RUNTIME_SOURCE_DIR = "src";
const REQUIRED_RUNTIME_FILES = [
  "package.json",
  "package-lock.json",
  "src/index.js",
  "src/config.js",
  "src/copilot.js",
];
const MANIFEST_NAME = "install-manifest.json";
const NPM_CI_ARGS = [
  "ci",
  "--omit=dev",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
];

export { NPM_CI_ARGS };

function randomSuffix() {
  return `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
}

export async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function assertRelativeInside(pathImpl, parent, candidate) {
  const relative = pathImpl.relative(parent, candidate);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${pathImpl.sep}`) ||
    pathImpl.isAbsolute(relative)
  ) {
    throw new InstallerError(
      "UNSAFE_PATH",
      "refusing to modify a path outside the installer-owned directory",
    );
  }
}

export async function ensureOwnedDirectory(
  directory,
  {
    pathImpl = path,
    mode = 0o700,
    posixSecurity = true,
    uid = typeof process.geteuid === "function" ? process.geteuid() : null,
    chmodExisting = true,
  } = {},
) {
  const before = await lstatOrNull(directory);
  if (before) {
    if (before.isSymbolicLink() || !before.isDirectory()) {
      throw new InstallerError(
        "UNSAFE_DIRECTORY",
        "installer-owned path must be a real directory",
      );
    }
  } else {
    await fsp.mkdir(directory, { recursive: true, mode });
  }
  const stats = await fsp.lstat(directory);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new InstallerError(
      "UNSAFE_DIRECTORY",
      "installer-owned path must be a real directory",
    );
  }
  if (posixSecurity) {
    if (
      typeof stats.uid === "number" &&
      uid !== null &&
      stats.uid !== uid
    ) {
      throw new InstallerError(
        "DIRECTORY_OWNER",
        "installer-owned directory is not owned by the current user",
      );
    }
    if ((stats.mode & 0o077) !== 0) {
      throw new InstallerError(
        "DIRECTORY_PERMISSIONS",
        "installer-owned directory permissions are too broad",
      );
    }
  }
  if (!before || chmodExisting) {
    await fsp.chmod(directory, mode);
  }
  return stats;
}

export async function atomicWriteFile(
  target,
  contents,
  mode,
  { pathImpl = path } = {},
) {
  const existing = await lstatOrNull(target);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new InstallerError(
      "UNSAFE_TARGET_FILE",
      "installer-owned file target is not a regular file",
    );
  }
  const parent = pathImpl.dirname(target);
  const temporary = pathImpl.join(
    parent,
    `.${pathImpl.basename(target)}.tmp-${randomSuffix()}`,
  );
  let handle;
  try {
    handle = await fsp.open(temporary, "wx", mode);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(temporary, target);
    await fsp.chmod(target, mode);
  } catch {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Best effort cleanup.
      }
    }
    try {
      await fsp.unlink(temporary);
    } catch {
      // Best effort cleanup.
    }
    throw new InstallerError(
      "FILE_WRITE_FAILED",
      "failed to write an installer-owned file",
    );
  }
}

export function serializeConfig(config) {
  const ordered = {
    appId: config.appId,
    appSecret: config.appSecret,
    allowedOpenIds: [...config.allowedOpenIds],
  };
  if (typeof config.workspaceEnabled === "boolean") {
    ordered.workspaceEnabled = config.workspaceEnabled;
  }
  if (config.workspaceEnabled !== false) {
    ordered.workspace =
      typeof config.workingDirectory === "string"
        ? config.workingDirectory
        : config.workspace;
  }
  if (config.copilotPath !== undefined) {
    ordered.copilotPath = config.copilotPath;
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

async function hashFile(filePath) {
  const data = await fsp.readFile(filePath);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    size: data.byteLength,
  };
}

async function copyRequiredRegularFile(source, destination, expectedMode) {
  const stats = await fsp.lstat(source);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new InstallerError(
      "RUNTIME_SOURCE_INVALID",
      "runtime files must be regular non-symlink files",
    );
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await fsp.copyFile(source, destination);
  await fsp.chmod(destination, expectedMode);
}

export async function copyRuntimeFiles(repoRoot, stageDir) {
  const sourceRoot = path.resolve(repoRoot);
  const targetRoot = path.resolve(stageDir);
  const copied = [];

  for (const name of RUNTIME_ROOT_FILES) {
    const destination = path.join(targetRoot, name);
    await copyRequiredRegularFile(
      path.join(sourceRoot, name),
      destination,
      0o600,
    );
    copied.push(name);
  }

  const sourceDirectory = path.join(sourceRoot, RUNTIME_SOURCE_DIR);
  const sourceStats = await fsp.lstat(sourceDirectory);
  if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    throw new InstallerError(
      "RUNTIME_SOURCE_INVALID",
      "runtime src directory is missing or unsafe",
    );
  }
  const destinationDirectory = path.join(targetRoot, RUNTIME_SOURCE_DIR);
  await fsp.mkdir(destinationDirectory, { recursive: true, mode: 0o700 });

  async function visit(currentSource, currentDestination, relativePrefix) {
    const entries = await fsp.readdir(currentSource, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const sourcePath = path.join(currentSource, entry.name);
      const destinationPath = path.join(currentDestination, entry.name);
      const stats = await fsp.lstat(sourcePath);
      if (stats.isSymbolicLink()) {
        throw new InstallerError(
          "RUNTIME_SYMLINK",
          "runtime source must not contain symlinks",
        );
      }
      const relativePosix = `${relativePrefix}/${entry.name}`;
      if (stats.isDirectory()) {
        await fsp.mkdir(destinationPath, { recursive: true, mode: 0o700 });
        await visit(sourcePath, destinationPath, relativePosix);
      } else if (stats.isFile()) {
        await copyRequiredRegularFile(sourcePath, destinationPath, 0o600);
        copied.push(relativePosix);
      } else {
        throw new InstallerError(
          "RUNTIME_SOURCE_INVALID",
          "runtime source contains an unsupported file type",
        );
      }
    }
  }

  await visit(sourceDirectory, destinationDirectory, RUNTIME_SOURCE_DIR);
  const copiedSet = new Set(copied);
  for (const required of REQUIRED_RUNTIME_FILES) {
    if (!copiedSet.has(required)) {
      throw new InstallerError(
        "RUNTIME_SOURCE_INCOMPLETE",
        `runtime source is missing ${required}`,
      );
    }
  }
  return copied.sort();
}

export async function applyOwnerOnlyPermissions(rootDirectory) {
  const root = await fsp.realpath(rootDirectory);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;

  async function visit(current) {
    const stats = await fsp.lstat(current);
    if (stats.isSymbolicLink()) {
      const resolved = await fsp.realpath(current);
      if (resolved !== root && !resolved.startsWith(rootWithSep)) {
        throw new InstallerError(
          "RUNTIME_SYMLINK_ESCAPE",
          "installed runtime contains an escaping symlink",
        );
      }
      return;
    }
    if (stats.isDirectory()) {
      await fsp.chmod(current, 0o700);
      const entries = await fsp.readdir(current);
      for (const entry of entries) {
        await visit(path.join(current, entry));
      }
      return;
    }
    if (stats.isFile()) {
      const mode = (stats.mode & 0o111) !== 0 ? 0o700 : 0o600;
      await fsp.chmod(current, mode);
      return;
    }
    throw new InstallerError(
      "RUNTIME_FILE_TYPE",
      "installed runtime contains an unsupported file type",
    );
  }

  await visit(root);
}

function runNpmCiDefault({ npmPath, stageDir, env }) {
  const result = spawnSync(npmPath, NPM_CI_ARGS, {
    cwd: stageDir,
    env,
    stdio: "ignore",
    timeout: 15 * 60 * 1000,
  });
  if (result.error || result.status !== 0) {
    throw new InstallerError(
      "NPM_CI_FAILED",
      "npm ci failed; verify the committed lock file and npm source",
    );
  }
}

async function checkCopilotAuthDefault(stageDir, copilotPath) {
  const copilotModulePath = path.join(stageDir, "src", "copilot.js");
  let copilotModule;
  try {
    const moduleUrl = `${pathToFileURL(copilotModulePath).href}?install=${randomSuffix()}`;
    copilotModule = await import(moduleUrl);
  } catch {
    throw new InstallerError(
      "COPILOT_MODULE_LOAD",
      "failed to load the Copilot adapter from the staged runtime",
    );
  }
  if (typeof copilotModule.checkCopilotAuth !== "function") {
    throw new InstallerError(
      "COPILOT_AUTH_CONTRACT",
      "Copilot adapter does not export checkCopilotAuth",
    );
  }
  try {
    await copilotModule.checkCopilotAuth(copilotPath);
  } catch {
    throw new InstallerError(
      "COPILOT_AUTH_FAILED",
      "Copilot CLI login check failed",
    );
  }
  return true;
}

async function readPackageVersion(repoRoot) {
  let parsed;
  try {
    parsed = JSON.parse(
      await fsp.readFile(path.join(repoRoot, "package.json"), "utf8"),
    );
  } catch {
    throw new InstallerError(
      "PACKAGE_INVALID",
      "package.json is missing or invalid",
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(parsed.version)
  ) {
    throw new InstallerError(
      "PACKAGE_VERSION_INVALID",
      "package.json has no valid semantic version",
    );
  }
  return parsed.version;
}

async function writeManifest(
  stageDir,
  { version, runtimeFiles, nodePath, copilotPath, now },
) {
  const entries = [];
  for (const relative of [...runtimeFiles].sort()) {
    const absolute = path.join(stageDir, ...relative.split("/"));
    const digest = await hashFile(absolute);
    entries.push({ path: relative, ...digest });
  }
  const nodeModulesPath = path.join(stageDir, "node_modules");
  let nodeModulesStats;
  try {
    nodeModulesStats = await fsp.lstat(nodeModulesPath);
  } catch {
    throw new InstallerError(
      "NODE_MODULES_MISSING",
      "npm ci did not produce production dependencies",
    );
  }
  if (nodeModulesStats.isSymbolicLink() || !nodeModulesStats.isDirectory()) {
    throw new InstallerError(
      "NODE_MODULES_UNSAFE",
      "node_modules is not a real directory",
    );
  }
  const manifest = {
    schemaVersion: 1,
    version,
    installedAt: now(),
    nodePath,
    copilotPath,
    runtimeDirectories: ["node_modules"],
    runtimeFiles: entries,
  };
  const target = path.join(stageDir, MANIFEST_NAME);
  try {
    await fsp.writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await fsp.chmod(target, 0o600);
  } catch {
    throw new InstallerError(
      "MANIFEST_WRITE_FAILED",
      "failed to write the installation manifest",
    );
  }
  return manifest;
}

function validationOptions({
  layout,
  repoRoot,
  posixSecurity,
  posixForbiddenWorkspaceRoots,
}) {
  const options = {
    pathImpl: layout.pathImpl,
    homeDir: layout.homeDir,
    appSupportDir: layout.appSupportDir,
    logsDir: layout.logsDir,
    protectedPaths: [repoRoot],
    enforcePermissions: posixSecurity,
  };
  if (Array.isArray(posixForbiddenWorkspaceRoots)) {
    options.posixForbiddenWorkspaceRoots = posixForbiddenWorkspaceRoots;
  }
  return options;
}

function isPathWithin(pathImpl, parent, candidate) {
  const relative = pathImpl.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${pathImpl.sep}`) &&
      !pathImpl.isAbsolute(relative))
  );
}

async function resolveDesiredConfig({
  configMode,
  layout,
  repoRoot,
  posixSecurity,
  posixForbiddenWorkspaceRoots,
}) {
  const options = validationOptions({
    layout,
    repoRoot,
    posixSecurity,
    posixForbiddenWorkspaceRoots,
  });
  if (configMode.type === "preserve") {
    return loadConfig(layout.configPath, options);
  }
  if (configMode.type === "file") {
    const config = await loadConfig(configMode.path, {
      ...options,
      checkParentPermissions: false,
    });
    if (
      isPathWithin(
        layout.pathImpl,
        layout.pathImpl.normalize(config.workingDirectory),
        layout.pathImpl.normalize(configMode.path),
      )
    ) {
      throw new ConfigError(
        "CONFIG_SOURCE_IN_WORKSPACE",
        "pre-provisioned config file must not be inside the workspace",
      );
    }
    return config;
  }
  if (configMode.type === "object") {
    return validateConfig(configMode.raw, options);
  }
  throw new InstallerError("CONFIG_MODE_INVALID", "invalid config source");
}

export async function ensureConfiguredWorkspace(
  config,
  {
    layout,
    repoRoot,
    posixSecurity,
    uid,
    posixForbiddenWorkspaceRoots,
    create = true,
  },
) {
  const options = validationOptions({
    layout,
    repoRoot,
    posixSecurity,
    posixForbiddenWorkspaceRoots,
  });
  const pathImpl = layout.pathImpl;

  async function prepareDirectory(directory, { privateMode = false } = {}) {
    let before = await lstatOrNull(directory);
    if (!before && create) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      before = await fsp.lstat(directory);
    }
    if (!before) {
      throw new ConfigError(
        "CONFIG_WORKSPACE_MISSING",
        "workspace directory does not exist",
      );
    }
    if (before.isSymbolicLink() || !before.isDirectory()) {
      throw new ConfigError(
        "CONFIG_WORKSPACE_NOT_DIRECTORY",
        "workspace must be a real directory",
      );
    }

    let resolved;
    try {
      resolved = await fsp.realpath(directory);
    } catch {
      throw new ConfigError(
        "CONFIG_WORKSPACE_MISSING",
        "workspace directory cannot be resolved",
      );
    }
    const canonical = pathImpl.normalize(resolved);
    const stats = await fsp.lstat(canonical);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new ConfigError(
        "CONFIG_WORKSPACE_NOT_DIRECTORY",
        "workspace must be a real directory",
      );
    }
    if (posixSecurity) {
      if (
        typeof stats.uid === "number" &&
        uid !== null &&
        stats.uid !== uid
      ) {
        throw new ConfigError(
          "CONFIG_WORKSPACE_OWNER",
          "workspace must be owned by the current user",
        );
      }
      if ((stats.mode & (privateMode ? 0o077 : 0o022)) !== 0) {
        throw new ConfigError(
          "CONFIG_WORKSPACE_PERMISSIONS",
          privateMode
            ? "workspace files root must not be accessible by group or other users"
            : "workspace must not be group or world writable",
        );
      }
      try {
        await fsp.access(canonical, fs.constants.W_OK);
      } catch {
        throw new ConfigError(
          "CONFIG_WORKSPACE_NOT_WRITABLE",
          "workspace must be writable by the current user",
        );
      }
    }
    return canonical;
  }

  const canonicalWorkingDirectory = await prepareDirectory(
    config.workingDirectory,
    { privateMode: config.workspaceEnabled === false },
  );
  const expectedFileRoot = pathImpl.join(
    canonicalWorkingDirectory,
    WORKSPACE_FILES_DIRECTORY,
  );
  const canonicalWorkspace = await prepareDirectory(config.workspace, {
    privateMode: true,
  });
  if (
    canonicalWorkspace !== expectedFileRoot ||
    pathImpl.dirname(canonicalWorkspace) !== canonicalWorkingDirectory
  ) {
    throw new ConfigError(
      "CONFIG_WORKSPACE_SYMLINK",
      "workspace files root must not escape the working directory",
    );
  }

  const rawForValidation = {
    appId: config.appId,
    appSecret: config.appSecret,
    allowedOpenIds: [...config.allowedOpenIds],
    workspaceEnabled: config.workspaceEnabled !== false,
  };
  if (config.workspaceEnabled !== false) {
    rawForValidation.workspace = canonicalWorkingDirectory;
  }
  if (config.copilotPath !== undefined) {
    rawForValidation.copilotPath = config.copilotPath;
  }
  const checked = validateConfig(rawForValidation, options);
  return {
    ...checked,
    workingDirectory: canonicalWorkingDirectory,
    workspace: canonicalWorkspace,
  };
}

async function prepareStagedRuntime({
  repoRoot,
  layout,
  nodePath,
  npmPath,
  copilotPath,
  npmEnv,
  checkEnv,
  posixSecurity,
  uid,
  runNpm,
  checkCopilotAuth,
  now,
}) {
  await ensureOwnedDirectory(layout.appSupportDir, {
    pathImpl: layout.pathImpl,
    posixSecurity,
    uid,
  });
  const stageDir = await fsp.mkdtemp(
    layout.pathImpl.join(layout.appSupportDir, ".install-"),
  );
  await fsp.chmod(stageDir, 0o700);
  try {
    const runtimeFiles = await copyRuntimeFiles(repoRoot, stageDir);
    const temporaryDirectory = path.join(stageDir, ".tmp");
    await fsp.mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
    await runNpm({
      npmPath,
      stageDir,
      env: { ...npmEnv, TMPDIR: temporaryDirectory, TMP: temporaryDirectory },
    });
    await fsp.rm(temporaryDirectory, { recursive: true, force: true });
    await applyOwnerOnlyPermissions(stageDir);
    await withProcessEnvironment(checkEnv, () =>
      checkCopilotAuth(stageDir, copilotPath),
    );
    const version = await readPackageVersion(repoRoot);
    const manifest = await writeManifest(stageDir, {
      version,
      runtimeFiles,
      nodePath,
      copilotPath,
      now,
    });
    return { stageDir, version, manifest };
  } catch (error) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function withProcessEnvironment(environment, operation) {
  const previous = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) {
      delete process.env[key];
    }
    Object.assign(process.env, environment);
    return await operation();
  } finally {
    for (const key of Object.keys(process.env)) {
      delete process.env[key];
    }
    Object.assign(process.env, previous);
  }
}

async function removeOwnedTree(
  target,
  ownerRoot,
  { pathImpl = path } = {},
) {
  assertRelativeInside(pathImpl, ownerRoot, target);
  const stats = await lstatOrNull(target);
  if (!stats) {
    return;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await fsp.unlink(target);
    return;
  }
  await fsp.rm(target, {
    recursive: true,
    force: true,
    maxRetries: 3,
  });
}

async function removeRegularFile(target) {
  const stats = await lstatOrNull(target);
  if (!stats) {
    return;
  }
  if (stats.isSymbolicLink() || stats.isFile()) {
    await fsp.unlink(target);
    return;
  }
  throw new InstallerError(
    "UNSAFE_REMOVE_TARGET",
    "refusing to remove a non-file installer target",
  );
}

async function moveExistingFile(target, backup) {
  const stats = await lstatOrNull(target);
  if (!stats) {
    return false;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new InstallerError(
      "UNSAFE_TARGET_FILE",
      "installer target is not a regular file",
    );
  }
  await fsp.rename(target, backup);
  return true;
}

async function moveExistingDirectory(target, backup) {
  const stats = await lstatOrNull(target);
  if (!stats) {
    return false;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new InstallerError(
      "UNSAFE_TARGET_DIRECTORY",
      "installer target is not a real directory",
    );
  }
  await fsp.rename(target, backup);
  return true;
}

const COMPLETE_MARKER_PREFIX = ".install-complete-";
const BACKUP_SUFFIX_PATTERN = /^[A-Za-z0-9-]{1,160}$/;

async function listDirectorySafe(directory) {
  try {
    return await fsp.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function backupSuffix(name, prefix, suffix = "") {
  if (!name.startsWith(prefix) || (suffix && !name.endsWith(suffix))) {
    return null;
  }
  const end = suffix ? name.length - suffix.length : name.length;
  const value = name.slice(prefix.length, end);
  return BACKUP_SUFFIX_PATTERN.test(value) ? value : null;
}

export async function recoverInterruptedInstall(layout, options = {}) {
  const pathImpl = layout.pathImpl;
  const uid =
    options.uid ??
    (typeof process.geteuid === "function" ? process.geteuid() : null);
  const launchctl =
    options.launchctl ??
    createLaunchctl({
      uid,
      spawn: options.spawnLaunchctl ?? spawnSync,
    });
  const sleep = options.sleep;
  const restart = options.restart !== false;

  const appSupportEntries = await listDirectorySafe(layout.appSupportDir);
  const launchAgentEntries = await listDirectorySafe(layout.launchAgentsDir);
  const groups = new Map();
  const markers = new Map();
  const stages = [];

  const groupFor = (suffix) => {
    if (!groups.has(suffix)) {
      groups.set(suffix, { suffix, newest: 0 });
    }
    return groups.get(suffix);
  };
  const noteMtime = async (group, absolute) => {
    try {
      const stats = await fsp.lstat(absolute);
      group.newest = Math.max(group.newest, stats.mtimeMs || 0);
    } catch {
      // A concurrent cleanup or missing artifact needs no recovery.
    }
  };

  for (const entry of appSupportEntries) {
    const absolute = pathImpl.join(layout.appSupportDir, entry.name);
    const markerSuffix = backupSuffix(entry.name, COMPLETE_MARKER_PREFIX);
    if (markerSuffix) {
      markers.set(markerSuffix, absolute);
      continue;
    }
    const appSuffix = backupSuffix(entry.name, ".backup-app-");
    if (appSuffix) {
      const group = groupFor(appSuffix);
      group.appBackup = absolute;
      await noteMtime(group, absolute);
      continue;
    }
    const configSuffix = backupSuffix(entry.name, ".backup-config-");
    if (configSuffix) {
      const group = groupFor(configSuffix);
      group.configBackup = absolute;
      await noteMtime(group, absolute);
      continue;
    }
    if (entry.name.startsWith(".install-")) {
      stages.push(absolute);
    }
  }

  const plistPrefix = `.${LABEL}.backup-`;
  for (const entry of launchAgentEntries) {
    const suffix = backupSuffix(entry.name, plistPrefix, ".plist");
    if (!suffix) {
      continue;
    }
    const group = groupFor(suffix);
    group.plistBackup = pathImpl.join(layout.launchAgentsDir, entry.name);
    await noteMtime(group, group.plistBackup);
  }

  let cleanedCommitted = false;
  for (const [suffix, group] of groups) {
    if (!markers.has(suffix)) {
      continue;
    }
    if (group.appBackup) {
      await removeOwnedTree(group.appBackup, layout.appSupportDir, {
        pathImpl,
      });
    }
    if (group.configBackup) {
      await removeRegularFile(group.configBackup);
    }
    if (group.plistBackup) {
      await removeRegularFile(group.plistBackup);
    }
    await removeRegularFile(markers.get(suffix));
    markers.delete(suffix);
    groups.delete(suffix);
    cleanedCommitted = true;
  }
  for (const markerPath of markers.values()) {
    await removeRegularFile(markerPath);
  }

  const uncommitted = [...groups.values()].sort(
    (left, right) => right.newest - left.newest,
  );
  const chosen = uncommitted.shift() ?? null;
  for (const stale of uncommitted) {
    if (stale.appBackup) {
      await removeOwnedTree(stale.appBackup, layout.appSupportDir, {
        pathImpl,
      });
    }
    if (stale.configBackup) {
      await removeRegularFile(stale.configBackup);
    }
    if (stale.plistBackup) {
      await removeRegularFile(stale.plistBackup);
    }
  }

  if (chosen) {
    await stopLoadedLaunchAgent(launchctl, { sleep });
    if (chosen.appBackup) {
      await removeOwnedTree(layout.appDir, layout.appSupportDir, {
        pathImpl,
      });
      await fsp.rename(chosen.appBackup, layout.appDir);
    }
    if (chosen.configBackup) {
      await removeRegularFile(layout.configPath);
      await fsp.rename(chosen.configBackup, layout.configPath);
    }
    if (chosen.plistBackup) {
      await removeRegularFile(layout.plistPath);
      await fsp.rename(chosen.plistBackup, layout.plistPath);
    }
    if (
      restart &&
      (await lstatOrNull(layout.plistPath)) &&
      (await lstatOrNull(layout.appDir))
    ) {
      await launchctl.start(layout.plistPath);
    }
  }

  for (const stage of stages) {
    await removeOwnedTree(stage, layout.appSupportDir, { pathImpl });
  }
  return {
    recovered: Boolean(chosen),
    cleanedCommitted,
  };
}

async function prepareLaunchFiles(layout, plistText, config, posixSecurity) {
  await ensureOwnedDirectory(layout.logsDir, {
    pathImpl: layout.pathImpl,
    posixSecurity,
  });
  for (const logPath of [layout.stdoutLogPath, layout.stderrLogPath]) {
    const stats = await lstatOrNull(logPath);
    if (stats && (stats.isSymbolicLink() || !stats.isFile())) {
      throw new InstallerError(
        "UNSAFE_LOG_FILE",
        "log path must be a regular non-symlink file",
      );
    }
    const handle = await fsp.open(logPath, "a", 0o600);
    await handle.close();
    await fsp.chmod(logPath, 0o600);
  }

  const launchAgentsBefore = await lstatOrNull(layout.launchAgentsDir);
  if (launchAgentsBefore) {
    if (
      launchAgentsBefore.isSymbolicLink() ||
      !launchAgentsBefore.isDirectory()
    ) {
      throw new InstallerError(
        "UNSAFE_LAUNCH_AGENTS",
        "LaunchAgents directory is unsafe",
      );
    }
  } else {
    await fsp.mkdir(layout.launchAgentsDir, {
      recursive: true,
      mode: 0o700,
    });
  }
  if (plistText.includes(config.appSecret)) {
    throw new InstallerError(
      "PLIST_SECRET_LEAK",
      "refusing to write a LaunchAgent containing a secret",
    );
  }
  await atomicWriteFile(layout.plistPath, plistText, 0o600, {
    pathImpl: layout.pathImpl,
  });
}

async function stopLoadedLaunchAgent(
  launchctl,
  {
    sleep = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    attempts = 300,
    interval = 100,
  } = {},
) {
  if (!(await launchctl.isLoaded())) {
    return false;
  }
  await launchctl.bootout();
  for (let index = 0; index < attempts; index += 1) {
    if (!(await launchctl.isLoaded())) {
      return true;
    }
    await sleep(interval);
  }
  throw new InstallerError(
    "LAUNCHCTL_STILL_LOADED",
    "LaunchAgent did not stop before the timeout",
  );
}

export async function install(options) {
  const {
    repoRoot,
    layout,
    configMode,
    env = process.env,
    nodePath: suppliedNodePath,
    npmPath: suppliedNpmPath,
    copilotPath: suppliedCopilotPath,
    runNpm = runNpmCiDefault,
    checkCopilotAuth = checkCopilotAuthDefault,
    verifyCli = verifyExecutableRuns,
    posixForbiddenWorkspaceRoots,
    now = () => new Date().toISOString(),
    sleep = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
  } = options;
  if (!repoRoot || !layout || !configMode) {
    throw new InstallerError(
      "INSTALL_OPTIONS_INVALID",
      "installer options are incomplete",
    );
  }
  const pathImpl = layout.pathImpl;
  const posixSecurity = options.posixSecurity ?? true;
  const uid =
    options.uid ??
    (typeof process.geteuid === "function" ? process.geteuid() : null);

  assertNodeVersion(options.nodeVersion ?? process.versions.node);
  if (uid === 0) {
    throw new InstallerError(
      "ROOT_FORBIDDEN",
      "do not run this installer as root",
    );
  }

  const launchctl =
    options.launchctl ??
    createLaunchctl({
      uid,
      spawn: options.spawnLaunchctl ?? spawnSync,
    });
  await recoverInterruptedInstall(layout, {
    uid,
    launchctl,
    sleep,
  });

  let config = await resolveDesiredConfig({
    configMode,
    layout,
    repoRoot,
    posixSecurity,
    posixForbiddenWorkspaceRoots,
  });
  const configHadCopilotPath = config.copilotPath !== undefined;

  const nodePath = resolveExecutable(
    suppliedNodePath ?? process.execPath,
    pathImpl,
  );
  const npmPath = suppliedNpmPath
    ? resolveExecutable(suppliedNpmPath, pathImpl)
    : resolveNpmExecutable({ nodePath, env, pathImpl, layout });
  const copilotPath = suppliedCopilotPath
    ? resolveExecutable(suppliedCopilotPath, pathImpl)
    : resolveCopilotExecutable({ config, env, pathImpl, layout });
  if (!configHadCopilotPath) {
    config = { ...config, copilotPath };
  }

  const serviceEnv = createServiceEnv({
    env,
    layout,
    pathImpl,
    nodePath,
    copilotPath,
  });
  const npmEnv = createChildEnv({
    env,
    layout,
    pathImpl,
    nodePath,
    copilotPath,
  });
  const checkEnv = {
    ...serviceEnv,
    TMPDIR: env.TMPDIR || os.tmpdir(),
  };
  await verifyCli(copilotPath, ["--version"], { env: checkEnv });

  const staged = await prepareStagedRuntime({
    repoRoot,
    layout,
    nodePath,
    npmPath,
    copilotPath,
    npmEnv,
    checkEnv,
    posixSecurity,
    uid,
    runNpm,
    checkCopilotAuth,
    now,
  });
  let stageDir = staged.stageDir;
  let stageMoved = false;

  try {
    config = await ensureConfiguredWorkspace(config, {
      layout,
      repoRoot,
      posixSecurity,
      uid,
      posixForbiddenWorkspaceRoots,
      create: true,
    });

    const desiredConfigText = serializeConfig(config);
    let shouldWriteConfig =
      configMode.type !== "preserve" || !configHadCopilotPath;
    if (shouldWriteConfig) {
      const existingConfig = await lstatOrNull(layout.configPath);
      if (existingConfig) {
        if (existingConfig.isSymbolicLink() || !existingConfig.isFile()) {
          throw new InstallerError(
            "UNSAFE_TARGET_FILE",
            "config target is not a regular file",
          );
        }
        const existingBytes = await fsp.readFile(layout.configPath);
        if (
          Buffer.compare(
            existingBytes,
            Buffer.from(desiredConfigText, "utf8"),
          ) === 0
        ) {
          shouldWriteConfig = false;
        }
      }
    }

    const plistText = renderLaunchAgentPlist({
      label: LABEL,
      nodePath,
      entryPath: pathImpl.join(layout.appDir, "src", "index.js"),
      configPath: layout.configPath,
      appDir: layout.appDir,
      homeDir: layout.homeDir,
      userName: serviceEnv.USER,
      logName: serviceEnv.LOGNAME,
      pathEnv: serviceEnv.PATH,
      lang: serviceEnv.LANG,
      stdoutLogPath: layout.stdoutLogPath,
      stderrLogPath: layout.stderrLogPath,
    });
    if (plistText.includes(config.appSecret)) {
      throw new InstallerError(
        "PLIST_SECRET_LEAK",
        "refusing to write a LaunchAgent containing a secret",
      );
    }

    const wasLoaded = await stopLoadedLaunchAgent(launchctl, { sleep });

    const suffix = randomSuffix();
    const appBackup = pathImpl.join(
      layout.appSupportDir,
      `.backup-app-${suffix}`,
    );
    const configBackup = pathImpl.join(
      layout.appSupportDir,
      `.backup-config-${suffix}`,
    );
    const plistBackup = pathImpl.join(
      layout.launchAgentsDir,
      `.${LABEL}.backup-${suffix}.plist`,
    );
    let oldAppBackup = null;
    let oldConfigBackup = null;
    let oldPlistBackup = null;
    let wroteConfig = false;
    let wrotePlist = false;
    let rollbackFailures = 0;

    try {
      if (await moveExistingDirectory(layout.appDir, appBackup)) {
        oldAppBackup = appBackup;
      }
      if (
        shouldWriteConfig &&
        (await moveExistingFile(layout.configPath, configBackup))
      ) {
        oldConfigBackup = configBackup;
      }
      if (await moveExistingFile(layout.plistPath, plistBackup)) {
        oldPlistBackup = plistBackup;
      }

      await fsp.rename(stageDir, layout.appDir);
      stageMoved = true;
      stageDir = null;

      if (shouldWriteConfig) {
        await atomicWriteFile(
          layout.configPath,
          desiredConfigText,
          0o600,
          { pathImpl },
        );
        wroteConfig = true;
      }
      await prepareLaunchFiles(
        layout,
        plistText,
        config,
        posixSecurity,
      );
      wrotePlist = true;
      await launchctl.start(layout.plistPath);

      const completeMarker = pathImpl.join(
        layout.appSupportDir,
        `${COMPLETE_MARKER_PREFIX}${suffix}`,
      );
      await atomicWriteFile(
        completeMarker,
        `${now()}\n`,
        0o600,
        { pathImpl },
      );
      let backupCleanupComplete = true;
      if (oldAppBackup) {
        try {
          await removeOwnedTree(oldAppBackup, layout.appSupportDir, {
            pathImpl,
          });
        } catch {
          backupCleanupComplete = false;
        }
      }
      if (oldConfigBackup) {
        try {
          await removeRegularFile(oldConfigBackup);
        } catch {
          backupCleanupComplete = false;
        }
      }
      if (oldPlistBackup) {
        try {
          await removeRegularFile(oldPlistBackup);
        } catch {
          backupCleanupComplete = false;
        }
      }
      if (backupCleanupComplete) {
        await removeRegularFile(completeMarker).catch(() => {});
      }
      return {
        version: staged.version,
        configUpdated: wroteConfig,
        serverRestarted: true,
      };
    } catch (installError) {
      const rollback = async (operation) => {
        try {
          await operation();
        } catch {
          rollbackFailures += 1;
        }
      };
      await rollback(async () => {
        await stopLoadedLaunchAgent(launchctl, { sleep });
      });
      if (stageMoved) {
        await rollback(() =>
          removeOwnedTree(layout.appDir, layout.appSupportDir, {
            pathImpl,
          }),
        );
        stageMoved = false;
      }
      if (oldAppBackup) {
        await rollback(() => fsp.rename(oldAppBackup, layout.appDir));
        oldAppBackup = null;
      }
      if (wroteConfig) {
        await rollback(() => removeRegularFile(layout.configPath));
      }
      if (oldConfigBackup) {
        await rollback(() => fsp.rename(oldConfigBackup, layout.configPath));
        oldConfigBackup = null;
      }
      if (wrotePlist) {
        await rollback(() => removeRegularFile(layout.plistPath));
      }
      if (oldPlistBackup) {
        await rollback(() => fsp.rename(oldPlistBackup, layout.plistPath));
        oldPlistBackup = null;
      }
      if (wasLoaded && oldPlistBackup === null) {
        await rollback(() => launchctl.start(layout.plistPath));
      }
      if (rollbackFailures > 0) {
        throw new InstallerError(
          "ROLLBACK_FAILED",
          "installation failed and automatic rollback was incomplete",
        );
      }
      if (installError instanceof InstallerError) {
        throw installError;
      }
      throw new InstallerError(
        "INSTALL_FAILED",
        "installation failed; previous installation was restored",
      );
    }
  } finally {
    if (stageDir) {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function removePathIfOwned(
  target,
  ownerRoot,
  { directory = true, pathImpl = path } = {},
) {
  if (directory) {
    await removeOwnedTree(target, ownerRoot, { pathImpl });
  } else {
    assertRelativeInside(pathImpl, ownerRoot, target);
    await removeRegularFile(target);
  }
}

export async function uninstall(options) {
  const {
    layout,
    purge = false,
    uid =
      typeof process.geteuid === "function" ? process.geteuid() : null,
  } = options;
  if (!layout) {
    throw new InstallerError(
      "UNINSTALL_OPTIONS_INVALID",
      "uninstall options are incomplete",
    );
  }
  const pathImpl = layout.pathImpl;
  const launchctl =
    options.launchctl ?? createLaunchctl({ uid, spawn: options.spawnLaunchctl });

  await recoverInterruptedInstall(layout, {
    uid,
    launchctl,
    sleep: options.sleep,
    restart: false,
  });
  await stopLoadedLaunchAgent(launchctl, { sleep: options.sleep });
  await removeRegularFile(layout.plistPath);
  await removePathIfOwned(layout.appDir, layout.appSupportDir, {
    pathImpl,
  });

  if (purge) {
    await removePathIfOwned(layout.configPath, layout.appSupportDir, {
      directory: false,
      pathImpl,
    });
    await removePathIfOwned(layout.stateDir, layout.appSupportDir, {
      pathImpl,
    });
    await removePathIfOwned(layout.runtimeDir, layout.appSupportDir, {
      pathImpl,
    });
    await removeOwnedTree(layout.logsDir, pathImpl.dirname(layout.logsDir), {
      pathImpl,
    });
    try {
      await fsp.rmdir(layout.appSupportDir);
    } catch {
      // Keep the owned directory when other user data remains.
    }
  }
  return { uninstalled: true, purged: purge };
}

export async function readInstallManifest(appDir) {
  try {
    const parsed = JSON.parse(
      await fsp.readFile(path.join(appDir, MANIFEST_NAME), "utf8"),
    );
    if (!parsed || parsed.schemaVersion !== 1) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function verifyInstallManifest(appDir, manifest) {
  if (
    !manifest ||
    !Array.isArray(manifest.runtimeFiles) ||
    manifest.runtimeFiles.length === 0
  ) {
    return false;
  }
  for (const entry of manifest.runtimeFiles) {
    if (
      !entry ||
      typeof entry.path !== "string" ||
      entry.path.startsWith("/") ||
      entry.path.includes("\\") ||
      entry.path.split("/").includes("..")
    ) {
      return false;
    }
    const absolute = path.join(appDir, ...entry.path.split("/"));
    try {
      const stats = await fsp.lstat(absolute);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        return false;
      }
      const digest = await hashFile(absolute);
      if (digest.sha256 !== entry.sha256 || digest.size !== entry.size) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (!Array.isArray(manifest.runtimeDirectories)) {
    return false;
  }
  for (const relativeDirectory of manifest.runtimeDirectories) {
    if (
      typeof relativeDirectory !== "string" ||
      relativeDirectory.length === 0 ||
      relativeDirectory.startsWith("/") ||
      relativeDirectory.includes("\\") ||
      relativeDirectory.split("/").includes("..")
    ) {
      return false;
    }
    const absolute = path.join(appDir, ...relativeDirectory.split("/"));
    try {
      const stats = await fsp.lstat(absolute);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function toConfigErrorMessage(error) {
  if (error instanceof ConfigError || error instanceof InstallerError) {
    return `${error.code}: ${error.message}`;
  }
  return "INTERNAL_ERROR: operation failed";
}
