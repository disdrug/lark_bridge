import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { getBridgeDirectories } from "../../src/config.js";

export const LABEL = "com.larkbridge.mac";
export const MIN_NODE_VERSION = "22.12.0";
export const COPILOT_INSTALL_COMMAND = "npm install -g @github/copilot";
export const COPILOT_INSTALL_HINT = `\`${COPILOT_INSTALL_COMMAND}\``;

export function copilotUnavailableMessage(
  subject = "GitHub Copilot CLI is unavailable",
) {
  return `${subject}; install it with ${COPILOT_INSTALL_HINT}, then rerun ./scripts/install-mac.sh`;
}
export const STATUS_EXIT = Object.freeze({
  healthy: 0,
  degraded: 2,
  notInstalled: 3,
});

export class InstallerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InstallerError";
    this.code = code;
  }
}

function compareVersions(left, right) {
  const parse = (value) =>
    String(value)
      .replace(/^v/, "")
      .split(/[+-]/, 1)[0]
      .split(".")
      .map((part) => Number.parseInt(part, 10));
  const a = parse(left);
  const b = parse(right);
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) {
    return Number.NaN;
  }
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

export function assertNodeVersion(
  version = process.versions.node,
  minimum = MIN_NODE_VERSION,
) {
  const comparison = compareVersions(version, minimum);
  if (!Number.isFinite(comparison) || comparison < 0) {
    throw new InstallerError(
      "NODE_VERSION",
      `Node.js >=${minimum} is required`,
    );
  }
}

export function createLayout(homeDir = os.homedir(), options = {}) {
  const pathImpl = options.pathImpl ?? path.posix;
  if (
    typeof homeDir !== "string" ||
    !pathImpl.isAbsolute(homeDir) ||
    /[\u0000-\u001f\u007f]/.test(homeDir)
  ) {
    throw new InstallerError("HOME_INVALID", "home directory is invalid");
  }
  const home = pathImpl.normalize(homeDir);
  const directories = getBridgeDirectories(home, { pathImpl });
  const launchAgentsDir = pathImpl.join(home, "Library", "LaunchAgents");
  return {
    pathImpl,
    homeDir: directories.homeDir,
    appSupportDir: directories.appSupportDir,
    appDir: pathImpl.join(directories.appSupportDir, "app"),
    configPath: pathImpl.join(directories.appSupportDir, "config.json"),
    stateDir: pathImpl.join(directories.appSupportDir, "state"),
    runtimeDir: pathImpl.join(directories.appSupportDir, "runtime"),
    defaultWorkspace: pathImpl.join(directories.homeDir, "LarkBridgeWorkspace"),
    managedWorkingDirectory: directories.managedWorkingDirectory,
    logsDir: directories.logsDir,
    stdoutLogPath: pathImpl.join(directories.logsDir, "stdout.log"),
    stderrLogPath: pathImpl.join(directories.logsDir, "stderr.log"),
    launchAgentsDir,
    plistPath: pathImpl.join(launchAgentsDir, `${LABEL}.plist`),
  };
}

export function buildLaunchPath({
  env = process.env,
  nodePath,
  copilotPath,
  pathImpl = path.posix,
  homeDir,
}) {
  const entries = [];
  const add = (entry) => {
    if (
      typeof entry === "string" &&
      entry.length > 0 &&
      !/[\u0000-\u001f\u007f]/.test(entry) &&
      !entries.includes(entry)
    ) {
      entries.push(entry);
    }
  };
  if (nodePath) {
    add(pathImpl.dirname(nodePath));
  }
  if (copilotPath) {
    add(pathImpl.dirname(copilotPath));
  }
  if (homeDir) {
    add(pathImpl.join(homeDir, ".local", "bin"));
  }
  for (const fallback of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]) {
    add(fallback);
  }
  const existingPath = env?.PATH ?? "";
  for (const entry of existingPath.split(pathImpl.delimiter)) {
    add(entry);
  }
  return entries.join(pathImpl.delimiter);
}

export function createChildEnv({
  env = process.env,
  layout,
  pathImpl = layout.pathImpl,
  nodePath = process.execPath,
  copilotPath,
}) {
  const child = createServiceEnv({
    env,
    layout,
    pathImpl,
    nodePath,
    copilotPath,
  });
  const optionalKeys = [
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "npm_config_registry",
    "npm_config_cache",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "GIT_SSL_CAINFO",
  ];
  for (const key of optionalKeys) {
    if (typeof env[key] === "string" && env[key].length > 0) {
      child[key] = env[key];
    }
  }
  if (!child.TMPDIR) {
    child.TMPDIR = layout.runtimeDir;
  }
  return child;
}

export function createServiceEnv({
  env = process.env,
  layout,
  pathImpl = layout.pathImpl,
  nodePath,
  copilotPath,
}) {
  const userName =
    env.USER ||
    env.LOGNAME ||
    pathImpl.basename(layout.homeDir) ||
    "user";
  return {
    HOME: layout.homeDir,
    USER: userName,
    LOGNAME: env.LOGNAME || userName,
    PATH: buildLaunchPath({
      env,
      nodePath,
      copilotPath,
      pathImpl,
      homeDir: layout.homeDir,
    }),
    LANG: env.LANG || "en_US.UTF-8",
  };
}

function realAbsoluteExecutable(
  candidate,
  pathImpl,
  { allowMissing = false } = {},
) {
  if (!pathImpl.isAbsolute(candidate)) {
    return null;
  }
  let resolved;
  let stats;
  try {
    resolved = fs.realpathSync(candidate);
    stats = fs.statSync(resolved);
    fs.accessSync(resolved, fs.constants.X_OK);
  } catch {
    if (allowMissing) {
      return null;
    }
    throw new InstallerError(
      "EXECUTABLE_NOT_RUNNABLE",
      "required executable is missing or not executable",
    );
  }
  if (!stats.isFile()) {
    if (allowMissing) {
      return null;
    }
    throw new InstallerError(
      "EXECUTABLE_NOT_FILE",
      "required executable is not a regular file",
    );
  }
  return resolved;
}

export function resolveExecutable(candidate, pathImpl = path.posix) {
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new InstallerError(
      "EXECUTABLE_NOT_FOUND",
      "required executable was not found",
    );
  }
  const resolved = realAbsoluteExecutable(candidate, pathImpl, {
    allowMissing: true,
  });
  if (!resolved) {
    throw new InstallerError(
      "EXECUTABLE_NOT_RUNNABLE",
      "required executable is missing or not executable",
    );
  }
  return resolved;
}

function findOnPath(name, directories, pathImpl) {
  for (const directory of directories) {
    if (typeof directory !== "string" || directory.length === 0) {
      continue;
    }
    const candidate = pathImpl.join(directory, name);
    const found = realAbsoluteExecutable(candidate, pathImpl, {
      allowMissing: true,
    });
    if (found) {
      return found;
    }
  }
  return null;
}

export function resolveNodeExecutable(nodePath = process.execPath) {
  return resolveExecutable(nodePath, path.posix);
}

export function resolveNpmExecutable({
  nodePath,
  env = process.env,
  pathImpl = path.posix,
  layout,
}) {
  const preferred = [pathImpl.dirname(nodePath)];
  preferred.push("/opt/homebrew/bin", "/usr/local/bin");
  const envPath = env.PATH ?? "";
  const found = findOnPath(
    "npm",
    [...preferred, ...envPath.split(pathImpl.delimiter)],
    pathImpl,
  );
  if (!found) {
    throw new InstallerError(
      "NPM_NOT_FOUND",
      "npm executable was not found",
    );
  }
  return found;
}

export function resolveCopilotExecutables({
  env = process.env,
  pathImpl = path.posix,
  layout,
} = {}) {
  const search = [];
  if (layout) {
    search.push(pathImpl.join(layout.homeDir, ".local", "bin"));
  }
  const envPath = env.PATH ?? "";
  search.push(...envPath.split(pathImpl.delimiter));
  search.push("/opt/homebrew/bin", "/usr/local/bin");
  const found = [];
  for (const directory of search) {
    if (typeof directory !== "string" || directory.length === 0) continue;
    const resolved = realAbsoluteExecutable(
      pathImpl.join(directory, "copilot"),
      pathImpl,
      { allowMissing: true },
    );
    if (resolved && !found.includes(resolved)) found.push(resolved);
  }
  return found;
}

export function resolveCopilotExecutable({
  config,
  env = process.env,
  pathImpl = path.posix,
  layout,
}) {
  if (config.copilotPath) {
    return resolveExecutable(config.copilotPath, pathImpl);
  }
  const [found] = resolveCopilotExecutables({ env, pathImpl, layout });
  if (!found) {
    throw new InstallerError(
      "COPILOT_NOT_FOUND",
      copilotUnavailableMessage(),
    );
  }
  return found;
}

export function verifyExecutableRuns(
  executable,
  args = ["--version"],
  { env, spawn = spawnSync, timeout = 15_000 } = {},
) {
  const result = spawn(executable, args, {
    env,
    stdio: "ignore",
    timeout,
  });
  if (result.error || result.status !== 0) {
    throw new InstallerError(
      "EXECUTABLE_RUN_FAILED",
      "required executable could not be started in the service environment",
    );
  }
  return true;
}

export function createLaunchctl({
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  spawn = spawnSync,
  launchctlPath = "/bin/launchctl",
} = {}) {
  if (!Number.isInteger(uid) || uid < 0) {
    throw new InstallerError("UID_INVALID", "current user id is unavailable");
  }
  const domain = `gui/${uid}`;
  const service = `${domain}/${LABEL}`;
  const run = (args) =>
    spawn(launchctlPath, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
  const requireSuccess = (result, code, message) => {
    if (result.error || result.status !== 0) {
      throw new InstallerError(code, message);
    }
  };
  return {
    domain,
    service,
    async inspect() {
      const result = run(["print", service]);
      if (result.error || result.status !== 0) {
        return { loaded: false, stdout: "" };
      }
      return { loaded: true, stdout: result.stdout ?? "" };
    },
    async isLoaded() {
      const result = run(["print", service]);
      return !result.error && result.status === 0;
    },
    async bootout() {
      requireSuccess(
        run(["bootout", service]),
        "LAUNCHCTL_BOOTOUT",
        "failed to stop the LaunchAgent",
      );
    },
    async start(plistPath) {
      requireSuccess(
        run(["bootstrap", domain, plistPath]),
        "LAUNCHCTL_BOOTSTRAP",
        "failed to load the LaunchAgent",
      );
      requireSuccess(
        run(["kickstart", "-k", service]),
        "LAUNCHCTL_KICKSTART",
        "failed to start the LaunchAgent",
      );
      const loaded = run(["print", service]);
      requireSuccess(
        loaded,
        "LAUNCHCTL_VERIFY",
        "LaunchAgent did not remain loaded",
      );
      return loaded.stdout ?? "";
    },
  };
}

export function assertNotRoot(uid) {
  if (uid === 0) {
    throw new InstallerError(
      "ROOT_FORBIDDEN",
      "do not run this installer as root",
    );
  }
}
