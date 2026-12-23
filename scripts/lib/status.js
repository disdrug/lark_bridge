import { promises as fsp } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { readSmallFile } from "../../src/private-files.js";
import { loadConfig } from "../../src/config.js";
import {
  LABEL,
  STATUS_EXIT,
  createLaunchctl,
  resolveCopilotExecutable,
  resolveExecutable,
} from "./common.js";
import { xmlEscape } from "./plist.js";
import {
  ensureConfiguredWorkspace,
  lstatOrNull,
  readInstallManifest,
  verifyInstallManifest,
} from "./installer.js";

const SEMVER_PATTERN = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const ISO_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CATEGORY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_STATUS_FILE_BYTES = 64 * 1024;

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isPathInside(pathImpl, parent, candidate) {
  if (typeof candidate !== "string" || !pathImpl.isAbsolute(candidate)) {
    return false;
  }
  const relative = pathImpl.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${pathImpl.sep}`) &&
      !pathImpl.isAbsolute(relative))
  );
}

function safeTimestamp(value) {
  return typeof value === "string" && ISO_PATTERN.test(value) ? value : null;
}

function safeCategory(value) {
  return typeof value === "string" && CATEGORY_PATTERN.test(value)
    ? value
    : null;
}

async function readRuntimeStatus(stateDir, { posixSecurity, uid }) {
  const empty = (state) => ({
    state,
    updatedAt: null,
    connected: null,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    reconnectCount: null,
    pendingCount: null,
    failedCount: null,
    deliveryUncertainCount: null,
    lastErrorCategory: null,
  });
  const file = path.join(stateDir, "status.json");
  let stats;
  try {
    stats = await fsp.lstat(file);
  } catch (error) {
    return empty(error?.code === "ENOENT" ? "missing" : "invalid");
  }
  if (
    stats.isSymbolicLink() ||
    !stats.isFile() ||
    stats.size > MAX_STATUS_FILE_BYTES
  ) {
    return empty("invalid");
  }
  if (
    posixSecurity &&
    ((stats.mode & 0o077) !== 0 ||
      (typeof stats.uid === "number" &&
        uid !== null &&
        stats.uid !== uid))
  ) {
    return empty("invalid");
  }
  let parsed;
  try {
    parsed = JSON.parse(await readSmallFile(file, MAX_STATUS_FILE_BYTES, { expected: stats }));
  } catch {
    return empty("invalid");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof parsed.connected !== "boolean"
  ) {
    return empty("invalid");
  }
  let updatedAt;
  if (Object.prototype.hasOwnProperty.call(parsed, "updatedAt")) {
    updatedAt = safeTimestamp(parsed.updatedAt);
    if (updatedAt === null) {
      return empty("invalid");
    }
  } else {
    updatedAt = Number.isFinite(stats.mtimeMs)
      ? new Date(stats.mtimeMs).toISOString()
      : null;
  }
  return {
    state: "valid",
    updatedAt,
    connected: parsed.connected,
    lastConnectedAt: safeTimestamp(parsed.lastConnectedAt),
    lastDisconnectedAt: safeTimestamp(parsed.lastDisconnectedAt),
    reconnectCount: safeCount(parsed.reconnectCount),
    pendingCount: safeCount(parsed.pendingCount),
    failedCount: safeCount(parsed.failedCount),
    deliveryUncertainCount: safeCount(parsed.deliveryUncertainCount),
    lastErrorCategory: safeCategory(parsed.lastErrorCategory),
  };
}

function defaultCopilotVersion(executable, env) {
  const result = spawnSync(executable, ["--version"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
    maxBuffer: 16 * 1024,
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  const match = String(result.stdout ?? "").match(SEMVER_PATTERN);
  return match ? match[1] : null;
}

function defaultCountInstances(layout) {
  const entryPath = layout.pathImpl.join(layout.appDir, "src", "index.js");
  const result = spawnSync(
    "/bin/ps",
    ["-axo", "pid=,command="],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    return 0;
  }
  return String(result.stdout ?? "")
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.includes(entryPath) &&
        line.includes("--config") &&
        line.includes(layout.configPath),
    ).length;
}

async function defaultCheckInstalledCopilot(layout, copilotPath) {
  const modulePath = path.join(layout.appDir, "src", "copilot.js");
  try {
    const moduleUrl = `${pathToFileURL(modulePath).href}?status=${Date.now()}`;
    const module = await import(moduleUrl);
    if (typeof module.checkCopilotAuth !== "function") {
      return false;
    }
    await module.checkCopilotAuth(copilotPath);
    return true;
  } catch {
    return false;
  }
}

function processIsRunning(launchInfo) {
  if (!launchInfo.loaded) {
    return false;
  }
  const output = String(launchInfo.stdout ?? "");
  if (!output) {
    return true;
  }
  return /\bstate\s*=\s*running\b/.test(output) && /\bpid\s*=\s*\d+\b/.test(output);
}

export async function collectStatus(options) {
  const {
    layout,
    env = process.env,
    repoRoot,
    posixSecurity = true,
    uid =
      typeof process.geteuid === "function" ? process.geteuid() : null,
  } = options;
  const pathImpl = layout.pathImpl;
  const launchctl =
    options.launchctl ??
    createLaunchctl({
      uid,
      spawn: options.spawnLaunchctl ?? spawnSync,
    });

  const appStats = await lstatOrNull(layout.appDir);
  const appDirectorySafe =
    Boolean(appStats) && !appStats.isSymbolicLink() && appStats.isDirectory();
  const manifest = appDirectorySafe
    ? await readInstallManifest(layout.appDir)
    : null;
  const installed = Boolean(appDirectorySafe && manifest);
  const manifestComplete =
    installed && (await verifyInstallManifest(layout.appDir, manifest));
  const version =
    manifest &&
    typeof manifest.version === "string" &&
    /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version)
      ? manifest.version
      : null;
  const installMode =
    manifest?.installMode === "offline" || manifest?.installMode === "online"
      ? manifest.installMode
      : null;

  const plistStats = await lstatOrNull(layout.plistPath);
  const agentInstalled =
    Boolean(plistStats) &&
    !plistStats.isSymbolicLink() &&
    plistStats.isFile();
  let plistText = "";
  if (agentInstalled) {
    try {
      plistText = await fsp.readFile(layout.plistPath, "utf8");
    } catch {
      plistText = "";
    }
  }
  const entryPath = pathImpl.join(layout.appDir, "src", "index.js");
  const entryPathXml = xmlEscape(entryPath, "entryPath");
  const standalone =
    agentInstalled &&
    plistText.includes(`<string>${entryPathXml}</string>`) &&
    (!repoRoot || !plistText.includes(repoRoot));

  let config = null;
  let configError = null;
  const configStats = await lstatOrNull(layout.configPath);
  const configPresent =
    Boolean(configStats) &&
    !configStats.isSymbolicLink() &&
    configStats.isFile();
  if (configPresent) {
    try {
      config = await loadConfig(layout.configPath, {
        pathImpl,
        homeDir: layout.homeDir,
        appSupportDir: layout.appSupportDir,
        logsDir: layout.logsDir,
        enforcePermissions: posixSecurity,
      });
    } catch (error) {
      configError =
        typeof error?.code === "string" ? error.code : "CONFIG_INVALID";
    }
  } else {
    configError = "CONFIG_MISSING";
  }

  let workspaceValid = false;
  if (config) {
    try {
      await ensureConfiguredWorkspace(config, {
        layout,
        create: false,
      });
      workspaceValid = true;
    } catch {
      workspaceValid = false;
    }
  }

  let permissionsOk = false;
  if (!posixSecurity) {
    permissionsOk = configPresent && Boolean(appDirectorySafe);
  } else {
    const appSupportStats = await lstatOrNull(layout.appSupportDir);
    const configFileStats = await lstatOrNull(layout.configPath);
    const logsStats = await lstatOrNull(layout.logsDir);
    const stateStats = await lstatOrNull(layout.stateDir);
    const runtimeStats = await lstatOrNull(layout.runtimeDir);
    const ownedPrivateDirectory = (stats) =>
      Boolean(stats) &&
      stats.isDirectory() &&
      !stats.isSymbolicLink() &&
      (stats.mode & 0o077) === 0 &&
      (typeof stats.uid !== "number" || uid === null || stats.uid === uid);
    const ownedPrivateFile = (stats) =>
      Boolean(stats) &&
      stats.isFile() &&
      !stats.isSymbolicLink() &&
      (stats.mode & 0o077) === 0 &&
      (typeof stats.uid !== "number" || uid === null || stats.uid === uid);
    permissionsOk =
      ownedPrivateDirectory(appSupportStats) &&
      configPresent &&
      config !== null &&
      ownedPrivateFile(configFileStats) &&
      ownedPrivateDirectory(appStats) &&
      ownedPrivateFile(plistStats) &&
      (!logsStats || ownedPrivateDirectory(logsStats)) &&
      (!stateStats || ownedPrivateDirectory(stateStats)) &&
      (!runtimeStats || ownedPrivateDirectory(runtimeStats));
  }

  const launchInfo = launchctl.inspect
    ? await launchctl.inspect()
    : {
        loaded: await launchctl.isLoaded(),
        stdout: "",
      };
  const agentLoaded = Boolean(launchInfo.loaded);
  const processRunning = processIsRunning(launchInfo);
  const countInstances =
    options.countInstances ?? (() => defaultCountInstances(layout));
  let instanceCount = 0;
  try {
    instanceCount = Math.max(0, Number(countInstances(layout)) || 0);
  } catch {
    instanceCount = 0;
  }
  const multipleInstances = instanceCount > 1;

  const nodeExecutable = manifest?.nodePath ?? process.execPath;
  let nodeOk = false;
  try {
    resolveExecutable(nodeExecutable, pathImpl);
    nodeOk = true;
  } catch {
    nodeOk = false;
  }

  let copilotOk = false;
  let copilotPath = null;
  if (config) {
    try {
      const preferredCopilotPath = [
        config.copilotPath,
        manifest?.copilotPath,
      ].find(
        (candidate) =>
          typeof candidate === "string" &&
          pathImpl.isAbsolute(candidate) &&
          !isPathInside(pathImpl, layout.appDir, candidate),
      );
      copilotPath = preferredCopilotPath
        ? resolveExecutable(preferredCopilotPath, pathImpl)
        : resolveCopilotExecutable({
            config: { ...config, copilotPath: undefined },
            env,
            pathImpl,
            layout,
          });
      copilotOk = true;
    } catch {
      copilotOk = false;
    }
  }

  let copilotLoginOk = false;
  let copilotVersion = null;
  if (installed && copilotOk && copilotPath) {
    const probe =
      options.checkInstalledCopilot ??
      defaultCheckInstalledCopilot;
    try {
      copilotLoginOk = Boolean(await probe(layout, copilotPath));
    } catch {
      copilotLoginOk = false;
    }
    try {
      copilotVersion = options.readCopilotVersion
        ? await options.readCopilotVersion(copilotPath)
        : defaultCopilotVersion(copilotPath, env);
      if (
        typeof copilotVersion !== "string" ||
        !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(copilotVersion)
      ) {
        copilotVersion = null;
      }
    } catch {
      copilotVersion = null;
    }
  }

  const runtime = await readRuntimeStatus(layout.stateDir, {
    posixSecurity,
    uid,
  });
  const runtimeState = runtime.state;
  const plistSecretFree =
    config && agentInstalled ? !plistText.includes(config.appSecret) : null;

  const healthy =
    installed &&
    manifestComplete &&
    standalone &&
    config !== null &&
    workspaceValid &&
    permissionsOk &&
    agentInstalled &&
    agentLoaded &&
    processRunning &&
    !multipleInstances &&
    nodeOk &&
    copilotOk &&
    copilotLoginOk &&
    plistSecretFree === true &&
    runtimeState === "valid" &&
    runtime.connected === true;
  const result = {
    status: !installed ? "not_installed" : healthy ? "healthy" : "degraded",
    exitCode: !installed
      ? STATUS_EXIT.notInstalled
      : healthy
        ? STATUS_EXIT.healthy
        : STATUS_EXIT.degraded,
    installed,
    version,
    installMode,
    manifestComplete,
    standalone,
    configPresent,
    configValid: config !== null,
    configError: configError === null ? null : safeCategory(configError),
    workspaceValid,
    permissionsOk,
    plistSecretFree,
    agentLabel: LABEL,
    agentInstalled,
    agentLoaded,
    processRunning,
    multipleInstances,
    nodeOk,
    nodeVersion: process.versions.node,
    copilotOk,
    copilotLoginOk,
    copilotVersion,
    runtimeState,
    runtime,
  };
  return result;
}
