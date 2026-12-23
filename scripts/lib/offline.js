import { promises as fsp } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { InstallerError } from "./common.js";

const OFFLINE_MANIFEST_NAME = "offline-manifest.json";
const SUPPORTED_ARCHITECTURES = new Set(["arm64", "x64"]);
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const TOOL_VERSION_PATTERN = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
export const REQUIRED_RUNTIME_FILES = [
  "package.json",
  "package-lock.json",
  "prompt.md",
  "src/index.js",
  "src/config.js",
  "src/private-files.js",
  "src/files.js",
  "src/feishu.js",
  "src/feishu-post.js",
  "src/copilot.js",
  "src/copilot-core.js",
  "src/copilot-policy.js",
  "src/bridge.js",
  "src/bridge-events.js",
  "src/bridge-menu.js",
  "src/bridge-state.js",
  "src/attachment-context.js",
  "src/owner-binding.js",
  "src/memory.js",
  "src/usage.js",
  "src/session-browser.js",
  "src/session-cards.js",
  "src/session-integration.js",
];
export const RETIRED_RUNTIME_FILES = [
  "src/delivery.js",
  "src/copilot-tools.js",
];
const REQUIRED_OFFLINE_PATHS = [
  ...REQUIRED_RUNTIME_FILES,
  "node_modules/@microsoft/copilot-sdk",
  "node_modules/@larksuiteoapi/node-sdk",
  "scripts/install-mac.sh",
  "scripts/install.js",
  "scripts/status-mac.sh",
  "scripts/uninstall-mac.sh",
  "scripts/lib/close-terminal-tab.applescript",
  "scripts/lib/common.js",
  "scripts/lib/copilot-preflight.js",
  "scripts/lib/installer.js",
  "scripts/lib/offline.js",
  "scripts/lib/plist.js",
  "scripts/lib/select-node.sh",
  "scripts/lib/status.js",
  "scripts/lib/terminal-launcher.js",
];

async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function offlineError(code, message) {
  return new InstallerError(code, message);
}

function validateRelativePath(value, field) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value ||
    value.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(value) ||
    path.posix.isAbsolute(value)
  ) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      `${field} must be a safe relative path`,
    );
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      `${field} must be a safe relative path`,
    );
  }
  return segments.join("/");
}

function validateToolEntry(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      `${field} must include version and path`,
    );
  }
  const version = value.version;
  if (typeof version !== "string" || !TOOL_VERSION_PATTERN.test(version)) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      `${field}.version is invalid`,
    );
  }
  if (value.mode !== "0755") {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      `${field}.mode must be 0755`,
    );
  }
  return {
    version,
    relativePath: validateRelativePath(value.path, `${field}.path`),
  };
}

export function parseOfflineManifest(text, { expectedVersion } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "offline-manifest.json is not valid JSON",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "offline-manifest.json must contain an object",
    );
  }
  if (parsed.schemaVersion !== 1) {
    throw offlineError(
      "OFFLINE_MANIFEST_VERSION",
      "offline-manifest.json schema is unsupported",
    );
  }
  if (typeof parsed.version !== "string" || !SEMVER_PATTERN.test(parsed.version)) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "offline-manifest.json version is invalid",
    );
  }
  if (
    typeof expectedVersion === "string" &&
    parsed.version !== expectedVersion
  ) {
    throw offlineError(
      "OFFLINE_VERSION_MISMATCH",
      "offline package version does not match package.json",
    );
  }
  if (!SUPPORTED_ARCHITECTURES.has(parsed.arch)) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "offline-manifest.json architecture is invalid",
    );
  }
  if (parsed.platform !== "darwin" || parsed.rootDirectory !== "LarkBridge") {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "offline-manifest.json platform or root directory is invalid",
    );
  }
  const node = validateToolEntry(parsed.node, "node");
  const copilot = validateToolEntry(parsed.copilot, "copilot");
  if (node.relativePath === copilot.relativePath) {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "node and copilot must use different paths",
    );
  }
  return {
    schemaVersion: 1,
    version: parsed.version,
    arch: parsed.arch,
    platform: parsed.platform,
    rootDirectory: parsed.rootDirectory,
    node,
    copilot,
  };
}

export function detectHostArchitecture({
  platform = process.platform,
  spawn = spawnSync,
} = {}) {
  if (platform !== "darwin") {
    return null;
  }
  const translated = spawn(
    "/usr/sbin/sysctl",
    ["-n", "hw.optional.arm64"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
  );
  if (!translated.error && translated.status === 0) {
    const value = String(translated.stdout ?? "").trim();
    if (value === "1") {
      return "arm64";
    }
    if (value === "0") {
      return "x64";
    }
  }
  const result = spawn(
    "/usr/bin/uname",
    ["-m"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
  );
  if (result.error || result.status !== 0) {
    throw offlineError(
      "OFFLINE_HOST_ARCH_UNKNOWN",
      "unable to determine the macOS host architecture",
    );
  }
  const machine = String(result.stdout ?? "").trim().toLowerCase();
  if (machine === "arm64" || machine === "aarch64") {
    return "arm64";
  }
  if (machine === "x86_64" || machine === "amd64") {
    return "x64";
  }
  throw offlineError(
    "OFFLINE_HOST_ARCH_UNKNOWN",
    "unable to determine the macOS host architecture",
  );
}

function resolveInside(root, relativePath) {
  return path.join(root, ...relativePath.split("/"));
}

async function requireRegularFile(root, relativePath, { executable = false } = {}) {
  const absolute = resolveInside(root, relativePath);
  let stats;
  try {
    stats = await fsp.lstat(absolute);
  } catch {
    throw offlineError(
      "OFFLINE_BUNDLE_INCOMPLETE",
      `offline package is missing ${relativePath}`,
    );
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw offlineError(
      "OFFLINE_BUNDLE_UNSAFE",
      `offline package file is unsafe: ${relativePath}`,
    );
  }
  if (executable && (stats.mode & 0o111) === 0) {
    throw offlineError(
      "OFFLINE_BUNDLE_INCOMPLETE",
      `offline package executable is not runnable: ${relativePath}`,
    );
  }
  return absolute;
}

async function requireDirectory(root, relativePath) {
  const absolute = resolveInside(root, relativePath);
  let stats;
  try {
    stats = await fsp.lstat(absolute);
  } catch {
    throw offlineError(
      "OFFLINE_BUNDLE_INCOMPLETE",
      `offline package is missing ${relativePath}`,
    );
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw offlineError(
      "OFFLINE_BUNDLE_UNSAFE",
      `offline package directory is unsafe: ${relativePath}`,
    );
  }
  return absolute;
}

async function readPackageVersion(repoRoot) {
  const packagePath = resolveInside(repoRoot, "package.json");
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(packagePath, "utf8"));
  } catch {
    throw offlineError(
      "OFFLINE_BUNDLE_INCOMPLETE",
      "offline package is missing a valid package.json",
    );
  }
  if (typeof parsed?.version !== "string" || !SEMVER_PATTERN.test(parsed.version)) {
    throw offlineError(
      "OFFLINE_BUNDLE_INCOMPLETE",
      "offline package package.json version is invalid",
    );
  }
  return parsed.version;
}

export async function detectOfflinePackage(
  repoRoot,
  {
    hostArchitecture,
    platform = process.platform,
    processArchitecture = process.arch,
    processExecutable = process.execPath,
    requireBundledNode = false,
    spawn = spawnSync,
  } = {},
) {
  const root = path.resolve(repoRoot);
  const manifestPath = resolveInside(root, OFFLINE_MANIFEST_NAME);
  const manifestStats = await lstatOrNull(manifestPath);
  const runtimeStats = await lstatOrNull(resolveInside(root, "runtime"));
  if (!manifestStats && !runtimeStats) {
    return null;
  }
  if (!manifestStats) {
    throw offlineError(
      "OFFLINE_MANIFEST_MISSING",
      "offline package is missing offline-manifest.json",
    );
  }
  if (
    manifestStats.isSymbolicLink() ||
    !manifestStats.isFile() ||
    !runtimeStats ||
    runtimeStats.isSymbolicLink() ||
    !runtimeStats.isDirectory()
  ) {
    throw offlineError(
      "OFFLINE_BUNDLE_UNSAFE",
      "offline package layout is unsafe or incomplete",
    );
  }

  let manifestText;
  try {
    manifestText = await fsp.readFile(manifestPath, "utf8");
  } catch {
    throw offlineError(
      "OFFLINE_MANIFEST_INVALID",
      "offline-manifest.json is not readable",
    );
  }
  const expectedVersion = await readPackageVersion(root);
  const manifest = parseOfflineManifest(manifestText, { expectedVersion });
  const actualHostArchitecture =
    hostArchitecture ?? detectHostArchitecture({ platform, spawn });
  if (
    actualHostArchitecture &&
    manifest.arch !== actualHostArchitecture
  ) {
    throw offlineError(
      "OFFLINE_ARCH_MISMATCH",
      "offline package architecture does not match this Mac",
    );
  }

  for (const relativePath of REQUIRED_OFFLINE_PATHS) {
    if (relativePath.startsWith("node_modules/")) {
      await requireDirectory(root, relativePath);
    } else {
      await requireRegularFile(root, relativePath);
    }
  }
  const nodePath = await requireRegularFile(root, manifest.node.relativePath, {
    executable: true,
  });
  const copilotPath = await requireRegularFile(
    root,
    manifest.copilot.relativePath,
    { executable: true },
  );
  const nodeModulesPath = await requireDirectory(root, "node_modules");

  if (requireBundledNode) {
    let activeNode;
    let bundledNode;
    try {
      [activeNode, bundledNode] = await Promise.all([
        fsp.realpath(processExecutable),
        fsp.realpath(nodePath),
      ]);
    } catch {
      throw offlineError(
        "OFFLINE_NODE_MISSING",
        "bundled Node.js is unavailable",
      );
    }
    if (activeNode !== bundledNode) {
      throw offlineError(
        "OFFLINE_NODE_NOT_BUNDLED",
        "run scripts/install-mac.sh so the bundled Node.js is used",
      );
    }
    if (processArchitecture !== manifest.arch) {
      throw offlineError(
        "OFFLINE_ARCH_MISMATCH",
        "bundled Node.js architecture does not match offline-manifest.json",
      );
    }
  }

  return {
    root,
    manifest,
    nodePath,
    copilotPath,
    nodeModulesPath,
    node: manifest.node,
    copilot: manifest.copilot,
  };
}
