#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDeflateRaw, inflateRawSync } from "node:zlib";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = 0x0021;
const INSTALL_COMMAND_NAME = "安装.command";
const ARCHIVE_ROOT = "LarkBridge";
const MANIFEST_NAME = "offline-manifest.json";
const CHECKSUM_NAME = "SHA256SUMS";
const NOTICE_NAME = "THIRD_PARTY_NOTICES.md";

export const NODE_VERSION = "26.15.1";
export const COPILOT_VERSION = "1.0.129";
export const COPILOT_LICENSE = Object.freeze({
  version: COPILOT_VERSION,
  path: "licenses/copilot/LICENSE.md",
  url: `https://raw.githubusercontent.com/github/copilot-cli/v${COPILOT_VERSION}/LICENSE.md`,
  sha256: "c694e2d9b3f3bb40704ca9bdc823dc90269999ab4c013dfd8a52c407046074b4",
});

export const RELEASE_TARGETS = Object.freeze({
  arm64: Object.freeze({
    node: Object.freeze({
      version: NODE_VERSION,
      tag: `v${NODE_VERSION}`,
      archiveName: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
      url: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
      archiveSha256: "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515",
    }),
    copilot: Object.freeze({
      version: COPILOT_VERSION,
      tag: `v${COPILOT_VERSION}`,
      archiveName: `copilot-darwin-arm64.tar.gz`,
      url: `https://github.com/github/copilot-cli/releases/download/v${COPILOT_VERSION}/copilot-darwin-arm64.tar.gz`,
      archiveSha256: "27bfe735803d9b3aabfe1d56a56467e25b651314219c57f7c4657742d6cf1397",
    }),
  }),
  x64: Object.freeze({
    node: Object.freeze({
      version: NODE_VERSION,
      tag: `v${NODE_VERSION}`,
      archiveName: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
      url: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-x64.tar.gz`,
      archiveSha256: "e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32",
    }),
    copilot: Object.freeze({
      version: COPILOT_VERSION,
      tag: `v${COPILOT_VERSION}`,
      archiveName: `copilot-darwin-x64.tar.gz`,
      url: `https://github.com/github/copilot-cli/releases/download/v${COPILOT_VERSION}/copilot-darwin-x64.tar.gz`,
      archiveSha256: "43244295147a8cd36826374d5869d2b81bbf54feab27632fc54ac0dc0c6dc4db",
    }),
  }),
});

export const SOURCE_WHITELIST = Object.freeze({
  files: Object.freeze([
    "package.json",
    "package-lock.json",
    "prompt.md",
    "scripts/install-mac.sh",
    "scripts/install.js",
    "scripts/status-mac.sh",
    "scripts/uninstall-mac.sh",
  ]),
  directories: Object.freeze([
    Object.freeze({ path: "src", extensions: [".js"] }),
    Object.freeze({
      path: "scripts/lib",
      extensions: [".js", ".json", ".applescript", ".sh", ".plist"],
    }),
  ]),
});

export const EXCLUDED_SOURCE_FILES = Object.freeze([
  "src/delivery.js",
  "src/copilot-tools.js",
]);

export const ARTIFACT_TOP_LEVEL = Object.freeze([
  "package.json",
  "package-lock.json",
  "prompt.md",
  "src",
  "scripts",
  "runtime",
  "node_modules",
  "licenses",
  NOTICE_NAME,
  MANIFEST_NAME,
  CHECKSUM_NAME,
  INSTALL_COMMAND_NAME,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function updateCrc32(current, chunk) {
  let value = current >>> 0;
  for (let index = 0; index < chunk.length; index += 1) {
    value = CRC_TABLE[(value ^ chunk[index]) & 0xff] ^ (value >>> 8);
  }
  return value >>> 0;
}

function safeArchiveRelative(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.includes("\u0000")
  ) {
    throw new Error(`unsafe relative path: ${relativePath}`);
  }
  return normalized;
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function assertRegularFile(filePath, label) {
  let stats;
  try {
    stats = await fsp.lstat(filePath);
  } catch {
    throw new Error(`${label} is missing: ${filePath}`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular file: ${filePath}`);
  }
  return stats;
}

async function assertDirectory(directory, label) {
  let stats;
  try {
    stats = await fsp.lstat(directory);
  } catch {
    throw new Error(`${label} is missing: ${directory}`);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a real directory: ${directory}`);
  }
  return stats;
}

async function copyRegularFile(source, destination) {
  const stats = await assertRegularFile(source, "source file");
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await fsp.copyFile(source, destination);
  return stats;
}

async function writeBuffer(fileHandle, position, buffer) {
  let written = 0;
  while (written < buffer.length) {
    const result = await fileHandle.write(buffer, written, buffer.length - written, position + written);
    if (result.bytesWritten === 0) throw new Error("failed to write output");
    written += result.bytesWritten;
  }
  return position + written;
}

async function writeByte(fileHandle, position, buffer) {
  const result = await fileHandle.write(buffer, 0, buffer.length, position);
  if (result.bytesWritten !== buffer.length) throw new Error("short write");
  return position + result.bytesWritten;
}

async function walkFiles(rootDirectory, options = {}) {
  const { skipDirectories = new Set(), filter = () => true } = options;
  const output = [];
  async function visit(current, relative) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const absolutePath = path.join(current, entry.name);
      const stats = await fsp.lstat(absolutePath);
      if (stats.isSymbolicLink()) throw new Error(`symbolic links are not allowed in payload: ${relativePath}`);
      if (stats.isDirectory()) {
        if (!skipDirectories.has(entry.name)) await visit(absolutePath, relativePath);
        continue;
      }
      if (!stats.isFile()) throw new Error(`unsupported file type in payload: ${relativePath}`);
      if (filter(relativePath, entry.name, stats)) output.push(safeArchiveRelative(relativePath));
    }
  }
  await visit(rootDirectory, "");
  return output.sort();
}

function isForbiddenSourceName(name) {
  return (
    name.startsWith(".") ||
    /^config(?:\.|$)/i.test(name) ||
    /^(?:credentials?|secrets?)(?:\.|$)/i.test(name) ||
    /\.(?:env|pem|key|p12|pfx|log|sqlite|db)$/i.test(name)
  );
}

export async function collectWhitelistedSourceFiles(sourceRoot) {
  const files = new Set();
  for (const relative of SOURCE_WHITELIST.files) {
    await assertRegularFile(path.join(sourceRoot, ...relative.split("/")), `required source file ${relative}`);
    files.add(relative);
  }
  for (const rule of SOURCE_WHITELIST.directories) {
    const root = path.join(sourceRoot, ...rule.path.split("/"));
    await assertDirectory(root, `required source directory ${rule.path}`);
    const extensionSet = new Set(rule.extensions);
    const nested = await walkFiles(root, {
      skipDirectories: new Set(["node_modules", ".git", "test", "tests", "coverage"]),
      filter: (_relative, name) =>
        !isForbiddenSourceName(name) && extensionSet.has(path.extname(name).toLowerCase()),
    });
    for (const relative of nested) {
      const packagedPath = safeArchiveRelative(`${rule.path}/${relative}`);
      if (EXCLUDED_SOURCE_FILES.includes(packagedPath)) continue;
      files.add(packagedPath);
    }
  }
  return [...files].sort();
}

function parseVersion(packageJson) {
  if (
    typeof packageJson?.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(packageJson.version)
  ) {
    throw new Error("package.json version must be valid semver");
  }
  return packageJson.version;
}

async function readJson(filePath) {
  return JSON.parse(await fsp.readFile(filePath, "utf8"));
}

function cpuTypeToArch(cpuType) {
  if (cpuType === 0x01000007) return "x64";
  if (cpuType === 0x0100000c) return "arm64";
  return null;
}

export function parseMachOHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const magic = buffer.readUInt32BE(0);
  if (magic === 0xcffaedfe || magic === 0xfeedfacf) {
    if (buffer.length < 16) return null;
    const little = magic === 0xcffaedfe;
    const cpuType = little ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
    const fileType = little ? buffer.readUInt32LE(12) : buffer.readUInt32BE(12);
    const arch = cpuTypeToArch(cpuType);
    return { kind: "macho-thin", architectures: arch ? [arch] : [], cpuType, fileType };
  }
  if (magic === 0xcafebabe || magic === 0xcafebabf) {
    if (buffer.length < 8) return null;
    const fat64 = magic === 0xcafebabf;
    const count = buffer.readUInt32BE(4);
    const entrySize = fat64 ? 32 : 20;
    if (count < 1 || count > 32 || buffer.length < 8 + count * entrySize) return null;
    const architectures = [];
    for (let index = 0; index < count; index += 1) {
      const arch = cpuTypeToArch(buffer.readUInt32BE(8 + index * entrySize));
      if (arch && !architectures.includes(arch)) architectures.push(arch);
    }
    return { kind: fat64 ? "macho-fat64" : "macho-fat", architectures, cpuType: null, fileType: null };
  }
  return null;
}

async function readMachOInfo(filePath) {
  const handle = await fsp.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return parseMachOHeader(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export function machOHeaderBytes(arch, fileType = 2) {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32LE(0xfeedfacf, 0);
  buffer.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
  buffer.writeUInt32LE(0, 8);
  buffer.writeUInt32LE(fileType, 12);
  return buffer;
}

async function validateRuntimeBinary(filePath, arch, label) {
  const stats = await assertRegularFile(filePath, label);
  const info = await readMachOInfo(filePath);
  if (!info) throw new Error(`${label} is not a Mach-O binary`);
  if (!info.architectures.includes(arch)) {
    throw new Error(`${label} does not contain ${arch} (found ${info.architectures.join(", ") || "unknown"})`);
  }
  return { stats, info };
}

function normalizeArchs(value) {
  const archs = Array.isArray(value) ? value : value === "all" || value === undefined ? ["arm64", "x64"] : [value];
  if (archs.length === 0 || archs.some((arch) => arch !== "arm64" && arch !== "x64") || new Set(archs).size !== archs.length) {
    throw new Error("arch must be one of: all, arm64, x64");
  }
  return archs;
}

async function downloadVerified(url, destination, expectedSha256, label, log) {
  if (await pathExists(destination)) {
    const actual = await sha256File(destination);
    if (actual === expectedSha256) {
      log(`${label}: using verified cache ${destination}`);
      return destination;
    }
    await fsp.rm(destination, { force: true });
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.part-${process.pid}`;
  await fsp.rm(temporary, { force: true });
  log(`${label}: downloading ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`${label}: download failed with HTTP ${response.status}`);
  const handle = await fsp.open(temporary, "w");
  const hash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      hash.update(buffer);
      size += buffer.length;
      let offset = 0;
      while (offset < buffer.length) {
        const result = await handle.write(buffer, offset, buffer.length - offset, null);
        if (result.bytesWritten === 0) throw new Error(`${label}: short write`);
        offset += result.bytesWritten;
      }
    }
  } finally {
    await handle.close();
  }
  const actual = hash.digest("hex");
  if (actual !== expectedSha256) {
    await fsp.rm(temporary, { force: true });
    throw new Error(`${label}: checksum mismatch (expected ${expectedSha256}, got ${actual}, bytes ${size})`);
  }
  await fsp.rename(temporary, destination);
  log(`${label}: downloaded ${size} bytes, sha256 ${actual}`);
  return destination;
}

function listTarGz(archive) {
  const result = spawnSync("tar", ["-tzf", archive], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tar listing failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout.split(/\r?\n/u).filter(Boolean);
}

function extractTarMembers(archive, destination, members) {
  if (members.length === 0) throw new Error("no archive members selected for extraction");
  const result = spawnSync("tar", ["-xzf", archive, "-C", destination, ...members], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tar extraction failed (${result.status}): ${result.stderr || result.stdout}`);
}

function selectNodeArchiveMembers(entries) {
  const binary = entries
    .filter((entry) => entry.endsWith("/bin/node"))
    .sort((left, right) => left.length - right.length)[0];
  const license = entries
    .filter((entry) => entry.split("/").length === 2 && entry.endsWith("/LICENSE"))
    .sort((left, right) => left.length - right.length)[0];
  if (!binary || !license) {
    throw new Error("Node archive does not contain the expected top-level LICENSE and bin/node entries");
  }
  return { binary, license };
}

function selectCopilotArchiveMember(entries) {
  const matches = entries.filter((entry) => !entry.endsWith("/") && path.posix.basename(entry) === "copilot");
  if (matches.length !== 1) {
    throw new Error(`Copilot archive must contain exactly one copilot file, found ${matches.length}`);
  }
  return matches[0];
}
async function prepareOfficialInputs({ arch, spec, cacheDir, workDir, log }) {
  const inputsRoot = path.join(workDir, "inputs");
  const archiveDir = path.join(cacheDir, "downloads");
  await fsp.mkdir(inputsRoot, { recursive: true });
  const nodeArchive = await downloadVerified(
    spec.node.url,
    path.join(archiveDir, spec.node.archiveName),
    spec.node.archiveSha256,
    `${arch} Node`,
    log,
  );
  const copilotArchive = await downloadVerified(
    spec.copilot.url,
    path.join(archiveDir, spec.copilot.archiveName),
    spec.copilot.archiveSha256,
    `${arch} Copilot CLI`,
    log,
  );
  const copilotLicense = await downloadVerified(
    COPILOT_LICENSE.url,
    path.join(archiveDir, `copilot-${COPILOT_VERSION}-LICENSE.md`),
    COPILOT_LICENSE.sha256,
    `${arch} Copilot license`,
    log,
  );
  const nodeRoot = path.join(inputsRoot, "node");
  const copilotRoot = path.join(inputsRoot, "copilot");
  await fsp.mkdir(nodeRoot, { recursive: true });
  await fsp.mkdir(copilotRoot, { recursive: true });
  const nodeMembers = selectNodeArchiveMembers(listTarGz(nodeArchive));
  const copilotMember = selectCopilotArchiveMember(listTarGz(copilotArchive));
  extractTarMembers(nodeArchive, nodeRoot, [nodeMembers.binary, nodeMembers.license]);
  extractTarMembers(copilotArchive, copilotRoot, [copilotMember]);
  return {
    nodeBinaryPath: path.join(nodeRoot, ...nodeMembers.binary.split("/")),
    nodeLicensePath: path.join(nodeRoot, ...nodeMembers.license.split("/")),
    copilotBinaryPath: path.join(copilotRoot, ...copilotMember.split("/")),
    copilotLicensePath: copilotLicense,
    nodeVersion: spec.node.version,
    copilotVersion: spec.copilot.version,
  };
}

async function resolveNpmInvocation() {
  const candidates = [];
  if (typeof process.env.npm_execpath === "string" && process.env.npm_execpath.length > 0) {
    candidates.push(process.env.npm_execpath);
  }
  const nodeBin = path.dirname(process.execPath);
  candidates.push(
    path.join(nodeBin, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeBin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  );
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return { command: process.execPath, prefix: [candidate] };
    }
  }
  if (process.platform !== "win32") {
    return { command: "npm", prefix: [] };
  }
  throw new Error("unable to locate npm-cli.js relative to the active Node.js installation");
}

async function stageDependenciesWithNpm({ stageRoot, arch, cacheDir, log }) {
  const npmCache = path.join(cacheDir, "npm-cache");
  await fsp.mkdir(npmCache, { recursive: true });
  const args = [
    "ci",
    "--omit=dev",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--os=darwin",
    `--cpu=${arch}`,
    "--cache",
    npmCache,
  ];
  const npm = await resolveNpmInvocation();
  log(`${arch}: running npm ci for darwin-${arch}`);
  const result = spawnSync(npm.command, [...npm.prefix, ...args], {
    cwd: stageRoot,
    env: { ...process.env, NODE_ENV: "production", npm_config_ignore_scripts: "true" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 20 * 60 * 1000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ci failed (${result.status}): ${result.stderr || result.stdout}`);
}
async function pruneForeignArchitectureDirectories(nodeModulesRoot, arch) {
  const foreignDirectory = arch === "arm64" ? "darwin-x64" : "darwin-arm64";
  const removed = [];
  async function visit(current, relative) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      const parentName = path.basename(current);
      if (entry.name === foreignDirectory && (parentName === "bin" || parentName === "prebuilds")) {
        await fsp.rm(absolute, { recursive: true, force: true });
        removed.push(`node_modules/${nextRelative}`);
        continue;
      }
      await visit(absolute, nextRelative);
    }
  }
  await visit(nodeModulesRoot, "");
  return removed.sort();
}

async function cleanDependencyTree(nodeModulesRoot, arch) {
  await fsp.rm(path.join(nodeModulesRoot, ".bin"), { recursive: true, force: true });
  await fsp.rm(path.join(nodeModulesRoot, ".package-lock.json"), { force: true });
  await fsp.rm(path.join(nodeModulesRoot, ".cache"), { recursive: true, force: true });
  return pruneForeignArchitectureDirectories(nodeModulesRoot, arch);
}
async function scanDependencyTree(nodeModulesRoot, arch) {
  const required = [
    "@larksuiteoapi/node-sdk",
    "@microsoft/copilot-sdk",
    `@microsoft/copilot-sdk-darwin-${arch}`,
  ];
  for (const packageName of required) {
    await assertRegularFile(
      path.join(nodeModulesRoot, ...packageName.split("/"), "package.json"),
      `required dependency ${packageName}`,
    );
  }
  const microsoftRoot = path.join(nodeModulesRoot, "@microsoft");
  const microsoftEntries = await fsp.readdir(microsoftRoot, { withFileTypes: true });
  const platformNames = microsoftEntries
    .filter((entry) => entry.isDirectory() && /^copilot-sdk-(?:darwin|win32|linux)/.test(entry.name))
    .map((entry) => entry.name);
  if (platformNames.length !== 1 || platformNames[0] !== `copilot-sdk-darwin-${arch}`) {
    throw new Error(`dependency tree contains wrong SDK runtime platforms: ${platformNames.join(", ") || "none"}`);
  }
  const files = await walkFiles(nodeModulesRoot);
  const targetPlatformSegment = `/copilot-sdk-darwin-${arch}/`;
  const knownPlatformBinary = /(?:copilot-(?:runtime|launcher)|(?:^|\/)(?:rg|tgrep|myna)$)/;
  const candidateNativeFiles = files.filter((relative) => {
    const lower = relative.toLowerCase();
    return (
      lower.endsWith(".node") ||
      lower.endsWith(".dylib") ||
      (relative.includes(targetPlatformSegment) && knownPlatformBinary.test(relative))
    );
  });
  const machOByPath = new Map();
  for (const relative of candidateNativeFiles) {
    const info = await readMachOInfo(path.join(nodeModulesRoot, ...relative.split("/")));
    if (!info) throw new Error(`native payload is not Mach-O: node_modules/${relative}`);
    if (!info.architectures.includes(arch)) {
      throw new Error(
        `native payload ${relative} does not support ${arch} (found ${info.architectures.join(", ") || "unknown"})`,
      );
    }
    if (info.fileType === 2) machOByPath.set(`node_modules/${relative}`, info);
  }

  // Also validate every Mach-O found anywhere inside the target SDK platform package,
  // including auth libraries whose names do not end in .node or .dylib.
  const platformPackageFiles = files.filter((relative) => relative.includes(targetPlatformSegment));
  for (const relative of platformPackageFiles) {
    if (candidateNativeFiles.includes(relative)) continue;
    const info = await readMachOInfo(path.join(nodeModulesRoot, ...relative.split("/")));
    if (!info) continue;
    if (!info.architectures.includes(arch)) {
      throw new Error(
        `native payload ${relative} does not support ${arch} (found ${info.architectures.join(", ") || "unknown"})`,
      );
    }
    if (info.fileType === 2) machOByPath.set(`node_modules/${relative}`, info);
  }

  const koffiNames = files
    .flatMap((relative) => relative.split("/"))
    .filter((part) => /^koffi-(?:darwin|win32|linux)/.test(part));
  const uniqueKoffiNames = [...new Set(koffiNames)];
  const wrongKoffi = uniqueKoffiNames.filter((name) => name !== `koffi-darwin-${arch}`);
  if (wrongKoffi.length > 0) throw new Error(`dependency tree contains wrong Koffi platforms: ${wrongKoffi.join(", ")}`);
  if (!uniqueKoffiNames.includes(`koffi-darwin-${arch}`)) {
    throw new Error(`dependency tree is missing koffi-darwin-${arch}`);
  }
  return { files, machOByPath };}

async function copyWhitelistedSource(sourceRoot, stageRoot) {
  const files = await collectWhitelistedSourceFiles(sourceRoot);
  for (const relative of files) {
    await copyRegularFile(
      path.join(sourceRoot, ...relative.split("/")),
      path.join(stageRoot, ...relative.split("/")),
    );
  }
  return files;
}

function installCommandText() {
  return [
    "#!/bin/sh",
    "set -eu",
    'SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)',
    'exec "$SCRIPT_DIR/scripts/install-mac.sh" "$@"',
    "",
  ].join("\n");
}

async function writeInstallCommand(stageRoot) {
  await fsp.writeFile(path.join(stageRoot, INSTALL_COMMAND_NAME), installCommandText(), { mode: 0o755 });
}

function isLicenseFile(name) {
  return /(?:^|\.)(?:licen[cs]e|copying|notice|third[-_ ]?party(?:[-_ ]?notices)?)(?:\.|$)/i.test(name);
}

async function collectPackageLicenseFiles(packageRoot) {
  const matches = [];
  async function visit(current, relative) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const absolute = path.join(current, entry.name);
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const stats = await fsp.lstat(absolute);
      if (stats.isDirectory()) await visit(absolute, nextRelative);
      else if (stats.isFile() && isLicenseFile(entry.name)) matches.push(nextRelative);
    }
  }
  await visit(packageRoot, "");
  return matches.sort();
}

async function discoverNpmPackages(nodeModulesRoot) {
  const packages = [];
  async function scanNodeModules(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const entryPath = path.join(directory, entry.name);
      if (entry.name.startsWith("@")) {
        const scoped = await fsp.readdir(entryPath, { withFileTypes: true });
        for (const child of scoped) if (child.isDirectory()) await inspectPackage(path.join(entryPath, child.name));
      } else {
        await inspectPackage(entryPath);
      }
    }
  }
  async function inspectPackage(packageDir) {
    const packageJsonPath = path.join(packageDir, "package.json");
    if (await pathExists(packageJsonPath)) {
      const packageJson = await readJson(packageJsonPath);
      packages.push({
        name: packageJson.name,
        version: packageJson.version,
        license:
          typeof packageJson.license === "string"
            ? packageJson.license
            : JSON.stringify(packageJson.license ?? packageJson.licenses ?? "UNKNOWN"),
        licenseFiles: await collectPackageLicenseFiles(packageDir),
        root: packageDir,
      });
    }
    const nested = path.join(packageDir, "node_modules");
    if (await pathExists(nested)) await scanNodeModules(nested);
  }
  await scanNodeModules(nodeModulesRoot);
  packages.sort((left, right) => `${left.name}@${left.version}`.localeCompare(`${right.name}@${right.version}`));
  return packages;
}

function safePackageDirectory(name, version) {
  return `${String(name).replace(/^@/, "").replace(/[\\/]/g, "__").replace(/[^A-Za-z0-9._@+-]/g, "_")}@${version}`;
}

function markdownEscape(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

async function collectLicenses({ stageRoot, inputs, nodeLicensePath, copilotLicensePath }) {
  const licensesRoot = path.join(stageRoot, "licenses");
  await fsp.mkdir(licensesRoot, { recursive: true });
  await copyRegularFile(nodeLicensePath, path.join(licensesRoot, "node", "LICENSE"));
  await copyRegularFile(copilotLicensePath, path.join(licensesRoot, "copilot", "LICENSE.md"));
  const packages = await discoverNpmPackages(path.join(stageRoot, "node_modules"));
  const noticeRows = [];
  for (const packageInfo of packages) {
    const destinationRoot = path.join(licensesRoot, "npm", safePackageDirectory(packageInfo.name, packageInfo.version));
    const copied = [];
    for (const relative of packageInfo.licenseFiles) {
      await copyRegularFile(
        path.join(packageInfo.root, ...relative.split("/")),
        path.join(destinationRoot, ...relative.split("/")),
      );
      copied.push(`${safePackageDirectory(packageInfo.name, packageInfo.version)}/${relative}`);
    }
    noticeRows.push({
      name: packageInfo.name,
      version: packageInfo.version,
      license: packageInfo.license,
      files: copied,
    });
  }
  const lines = [
    "# Third-Party Notices and Licenses",
    "",
    "This distribution contains the following third-party components.",
    "",
    "## Runtime distributions",
    "",
    `- Node.js ${inputs.nodeVersion}: \`licenses/node/LICENSE\``,
    `- GitHub Copilot CLI ${inputs.copilotVersion}: \`licenses/copilot/LICENSE.md\``,
    "",
    "## npm production dependencies",
    "",
    "| Package | Version | Declared license | Bundled license/notice files |",
    "| --- | --- | --- | --- |",
  ];
  for (const row of noticeRows) {
    const files = row.files.length > 0
      ? row.files.map((file) => `\`licenses/npm/${file}\``).join("<br>")
      : "License field recorded in package.json";
    lines.push(
      `| \`${markdownEscape(row.name)}\` | \`${markdownEscape(row.version)}\` | ${markdownEscape(row.license)} | ${files} |`,
    );
  }
  lines.push(
    "",
    "The original package metadata and lockfile integrity data are retained in `package-lock.json` and the bundled dependency directories.",
    "",
  );
  await fsp.writeFile(path.join(stageRoot, NOTICE_NAME), lines.join("\n"), "utf8");
  return noticeRows;
}

function modeForStagePath(relativePath, machOByPath) {
  if (
    relativePath === "runtime/bin/node" ||
    relativePath === "runtime/bin/copilot" ||
    relativePath === INSTALL_COMMAND_NAME ||
    (relativePath.startsWith("scripts/") && relativePath.endsWith(".sh")) ||
    machOByPath.get(relativePath)?.fileType === 2
  ) {
    return 0o755;
  }
  return 0o644;
}

function modeString(mode) {
  return `0${mode.toString(8).padStart(3, "0")}`.slice(-4);
}

async function createFileEntries(stageRoot, machOByPath) {
  const files = await walkFiles(stageRoot, { skipDirectories: new Set([".git", ".cache"]) });
  const entries = [];
  for (const relative of files) {
    const absolute = path.join(stageRoot, ...relative.split("/"));
    const stats = await assertRegularFile(absolute, relative);
    const mode = modeForStagePath(relative, machOByPath);
    entries.push({
      path: relative,
      size: stats.size,
      sha256: await sha256File(absolute),
      mode,
      modeOctal: modeString(mode),
    });
  }
  return entries;
}

function sourceMetadata(sourceRoot, sourceFingerprint) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: sourceRoot, encoding: "utf8", windowsHide: true });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: sourceRoot, encoding: "utf8", windowsHide: true });
  return {
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
    fingerprint: sourceFingerprint,
  };
}

function dosDateTime() {
  return { time: FIXED_DOS_TIME, date: FIXED_DOS_DATE };
}

function localHeader({ name, flags, method, crc = 0, compressedSize = 0, uncompressedSize = 0 }) {
  const nameBytes = Buffer.from(name, "utf8");
  const header = Buffer.alloc(30);
  const { time, date } = dosDateTime();
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(time, 10);
  header.writeUInt16LE(date, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(compressedSize, 18);
  header.writeUInt32LE(uncompressedSize, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  header.writeUInt16LE(0, 28);
  return { header, nameBytes };
}

function dataDescriptor(crc, compressedSize, uncompressedSize) {
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(compressedSize, 8);
  descriptor.writeUInt32LE(uncompressedSize, 12);
  return descriptor;
}

function centralHeader(entry) {
  const nameBytes = Buffer.from(entry.name, "utf8");
  const header = Buffer.alloc(46);
  const { time, date } = dosDateTime();
  const fileType = entry.isDirectory ? 0o040000 : 0o100000;
  const externalAttributes = (((fileType | entry.mode) << 16) | (entry.isDirectory ? 0x10 : 0)) >>> 0;
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(0x0314, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(entry.flags, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(entry.crc, 16);
  header.writeUInt32LE(entry.compressedSize, 20);
  header.writeUInt32LE(entry.uncompressedSize, 24);
  header.writeUInt16LE(nameBytes.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(externalAttributes, 38);
  header.writeUInt32LE(entry.localOffset, 42);
  return { header, nameBytes };
}

function isZip64Required(size) {
  return !Number.isSafeInteger(size) || size >= 0xffffffff;
}

export async function createZipArchive({ stageRoot, zipPath, fileModes }) {
  const fileList = await walkFiles(stageRoot);
  if (fileList.length + 1 > 0xffff) throw new Error("too many files for ZIP32 output");
  const directorySet = new Set([ARCHIVE_ROOT]);
  for (const relative of fileList) {
    const parts = relative.split("/");
    for (let index = 1; index < parts.length; index += 1) directorySet.add(`${ARCHIVE_ROOT}/${parts.slice(0, index).join("/")}`);
  }
  const directories = [...directorySet].sort((left, right) => left.localeCompare(right, "en"));
  const centralEntries = [];
  const temporaryZip = `${zipPath}.part-${process.pid}`;
  await fsp.mkdir(path.dirname(zipPath), { recursive: true });
  await fsp.rm(temporaryZip, { force: true });
  const handle = await fsp.open(temporaryZip, "w+");
  let position = 0;
  try {
    for (const directoryName of directories) {
      const zipName = `${directoryName}/`;
      const local = localHeader({ name: zipName, flags: 0x0800, method: 0 });
      const localOffset = position;
      position = await writeBuffer(handle, position, Buffer.concat([local.header, local.nameBytes]));
      centralEntries.push({
        name: zipName,
        flags: 0x0800,
        method: 0,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        mode: 0o755,
        isDirectory: true,
        localOffset,
      });
    }
    for (const relative of fileList) {
      const zipName = `${ARCHIVE_ROOT}/${relative}`;
      const absolute = path.join(stageRoot, ...relative.split("/"));
      const stats = await assertRegularFile(absolute, relative);
      if (isZip64Required(stats.size)) throw new Error(`file is too large for ZIP32 output: ${relative}`);
      const mode = fileModes.get(relative) ?? (relative.endsWith(".sh") ? 0o755 : 0o644);
      const flags = 0x0808;
      const local = localHeader({ name: zipName, flags, method: 8 });
      const localOffset = position;
      position = await writeBuffer(handle, position, Buffer.concat([local.header, local.nameBytes]));
      let crcState = 0xffffffff;
      let uncompressedSize = 0;
      let compressedSize = 0;
      const crcTransform = new Transform({
        transform(chunk, _encoding, callback) {
          crcState = updateCrc32(crcState, chunk);
          uncompressedSize += chunk.length;
          callback(null, chunk);
        },
      });
      const sink = new Writable({
        write(chunk, _encoding, callback) {
          writeByte(handle, position, chunk).then((nextPosition) => {
            position = nextPosition;
            compressedSize += chunk.length;
            callback();
          }, callback);
        },
      });
      await pipeline(createReadStream(absolute), crcTransform, createDeflateRaw({ level: 9 }), sink);
      const crc = (crcState ^ 0xffffffff) >>> 0;
      if (uncompressedSize !== stats.size || compressedSize >= 0xffffffff) throw new Error(`invalid ZIP sizes for ${relative}`);
      const descriptor = dataDescriptor(crc, compressedSize, uncompressedSize);
      position = await writeBuffer(handle, position, descriptor);
      centralEntries.push({
        name: zipName,
        flags,
        method: 8,
        crc,
        compressedSize,
        uncompressedSize,
        mode,
        isDirectory: false,
        localOffset,
      });
    }
    const centralOffset = position;
    for (const entry of centralEntries) {
      const central = centralHeader(entry);
      position = await writeBuffer(handle, position, Buffer.concat([central.header, central.nameBytes]));
    }
    const centralSize = position - centralOffset;
    if (centralEntries.length > 0xffff || centralSize >= 0xffffffff || centralOffset >= 0xffffffff) {
      throw new Error("ZIP32 limit exceeded");
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(centralEntries.length, 8);
    end.writeUInt16LE(centralEntries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralOffset, 16);
    end.writeUInt16LE(0, 20);
    position = await writeBuffer(handle, position, end);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsp.rm(zipPath, { force: true });
  await fsp.rename(temporaryZip, zipPath);
  return { entries: centralEntries.length, bytes: position };
}

export async function inspectZip(zipPath) {
  const stats = await fsp.stat(zipPath);
  const handle = await fsp.open(zipPath, "r");
  try {
    const tailLength = Math.min(stats.size, 0xffff + 22);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, stats.size - tailLength);
    let eocdOffset = -1;
    for (let index = tail.length - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) === 0x06054b50) {
        eocdOffset = index;
        break;
      }
    }
    if (eocdOffset < 0) throw new Error("ZIP end-of-central-directory record not found");
    const disk = tail.readUInt16LE(eocdOffset + 4);
    const centralDisk = tail.readUInt16LE(eocdOffset + 6);
    const entriesOnDisk = tail.readUInt16LE(eocdOffset + 8);
    const totalEntries = tail.readUInt16LE(eocdOffset + 10);
    const centralSize = tail.readUInt32LE(eocdOffset + 12);
    const centralOffset = tail.readUInt32LE(eocdOffset + 16);
    if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) throw new Error("multi-disk ZIP archives are unsupported");
    const central = Buffer.alloc(centralSize);
    await handle.read(central, 0, centralSize, centralOffset);
    const entries = [];
    let cursor = 0;
    for (let index = 0; index < totalEntries; index += 1) {
      if (central.readUInt32LE(cursor) !== 0x02014b50) throw new Error("invalid central directory header");
      const madeBy = central.readUInt16LE(cursor + 4);
      const flags = central.readUInt16LE(cursor + 8);
      const method = central.readUInt16LE(cursor + 10);
      const crc = central.readUInt32LE(cursor + 16);
      const compressedSize = central.readUInt32LE(cursor + 20);
      const uncompressedSize = central.readUInt32LE(cursor + 24);
      const nameLength = central.readUInt16LE(cursor + 28);
      const extraLength = central.readUInt16LE(cursor + 30);
      const commentLength = central.readUInt16LE(cursor + 32);
      const externalAttributes = central.readUInt32LE(cursor + 38);
      const localOffset = central.readUInt32LE(cursor + 42);
      const nameStart = cursor + 46;
      const name = central.subarray(nameStart, nameStart + nameLength).toString("utf8");
      cursor = nameStart + nameLength + extraLength + commentLength;
      const unixMode = (externalAttributes >>> 16) & 0xffff;
      entries.push({
        name,
        madeBy,
        flags,
        method,
        crc,
        compressedSize,
        uncompressedSize,
        mode: unixMode & 0o7777,
        unixType: unixMode & 0o170000,
        isDirectory: name.endsWith("/"),
        localOffset,
      });
    }
    return entries;
  } finally {
    await handle.close();
  }
}

export async function readZipEntry(zipPath, entriesOrName, requestedName) {
  let entries;
  let name;
  if (Array.isArray(entriesOrName)) {
    entries = entriesOrName;
    name = requestedName;
  } else if (typeof entriesOrName === "string") {
    entries = await inspectZip(zipPath);
    name = entriesOrName;
  } else {
    entries = [entriesOrName];
    name = entriesOrName?.name;
  }
  const entry = entries.find((candidate) => candidate.name === name);
  if (!entry || entry.isDirectory) return Buffer.alloc(0);
  const handle = await fsp.open(zipPath, "r");
  try {
    const local = Buffer.alloc(30);
    await handle.read(local, 0, 30, entry.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new Error("invalid local file header");
    const nameLength = local.readUInt16LE(26);
    const extraLength = local.readUInt16LE(28);
    const dataOffset = entry.localOffset + 30 + nameLength + extraLength;
    const compressed = Buffer.alloc(entry.compressedSize);
    await handle.read(compressed, 0, compressed.length, dataOffset);
    let data;
    if (entry.method === 0) data = compressed;
    else if (entry.method === 8) data = inflateRawSync(compressed);
    else throw new Error(`unsupported ZIP compression method ${entry.method}`);
    if (data.length !== entry.uncompressedSize) throw new Error(`size mismatch for ZIP entry ${entry.name}`);
    const crc = (updateCrc32(0xffffffff, data) ^ 0xffffffff) >>> 0;
    if (crc !== entry.crc) throw new Error(`CRC mismatch for ZIP entry ${entry.name}`);
    return data;
  } finally {
    await handle.close();
  }
}

async function writeFileAtomic(filePath, content) {
  const temporary = `${filePath}.part-${process.pid}`;
  await fsp.rm(temporary, { force: true });
  await fsp.writeFile(temporary, content, "utf8");
  await fsp.rm(filePath, { force: true });
  await fsp.rename(temporary, filePath);
}

async function verifyGeneratedArchive({ zipPath, version, arch, requiredModes }) {
  const entries = await inspectZip(zipPath);
  const names = new Set(entries.map((entry) => entry.name));
  const allowedTopLevel = new Set(ARTIFACT_TOP_LEVEL);
  for (const entry of entries) {
    if (entry.name === `${ARCHIVE_ROOT}/`) continue;
    if (!entry.name.startsWith(`${ARCHIVE_ROOT}/`)) {
      throw new Error(`archive entry escapes ${ARCHIVE_ROOT}: ${entry.name}`);
    }
    const topLevel = entry.name.slice(ARCHIVE_ROOT.length + 1).split("/")[0];
    if (!allowedTopLevel.has(topLevel)) {
      throw new Error(`archive contains non-whitelisted top-level path: ${topLevel}`);
    }
  }
  const required = [
    `${ARCHIVE_ROOT}/`,
    `${ARCHIVE_ROOT}/package.json`,
    `${ARCHIVE_ROOT}/package-lock.json`,
    `${ARCHIVE_ROOT}/prompt.md`,
    `${ARCHIVE_ROOT}/runtime/bin/node`,
    `${ARCHIVE_ROOT}/runtime/bin/copilot`,
    `${ARCHIVE_ROOT}/node_modules/`,
    `${ARCHIVE_ROOT}/scripts/install-mac.sh`,
    `${ARCHIVE_ROOT}/scripts/install.js`,
    `${ARCHIVE_ROOT}/scripts/status-mac.sh`,
    `${ARCHIVE_ROOT}/scripts/uninstall-mac.sh`,
    `${ARCHIVE_ROOT}/scripts/lib/`,
    `${ARCHIVE_ROOT}/${INSTALL_COMMAND_NAME}`,
    `${ARCHIVE_ROOT}/${MANIFEST_NAME}`,
    `${ARCHIVE_ROOT}/${CHECKSUM_NAME}`,
    `${ARCHIVE_ROOT}/${NOTICE_NAME}`,
  ];
  for (const name of required) if (!names.has(name)) throw new Error(`generated archive is missing ${name}`);
  for (const [name, expectedMode] of Object.entries(requiredModes)) {
    const entry = entries.find((candidate) => candidate.name === `${ARCHIVE_ROOT}/${name}`);
    if (!entry || entry.mode !== expectedMode) {
      throw new Error(
        `generated archive mode mismatch for ${name}: expected ${modeString(expectedMode)}, got ${
          entry ? modeString(entry.mode) : "missing"
        }`,
      );
    }
  }
  const manifest = JSON.parse(
    (await readZipEntry(zipPath, entries, `${ARCHIVE_ROOT}/${MANIFEST_NAME}`)).toString("utf8"),
  );
  if (
    manifest.schemaVersion !== 1 ||
    manifest.version !== version ||
    manifest.arch !== arch ||
    manifest.node?.path !== "runtime/bin/node" ||
    manifest.copilot?.path !== "runtime/bin/copilot"
  ) {
    throw new Error("generated offline-manifest.json failed schema validation");
  }
  return { entryCount: entries.length, manifest };
}

async function buildOneArch({ sourceRoot, outputDir, cacheDir, arch, version, options, log }) {
  const spec = options.releaseTargets?.[arch] ?? RELEASE_TARGETS[arch];
  if (!spec) throw new Error(`missing release target for ${arch}`);
  const workDir = await fsp.mkdtemp(path.join(cacheDir, "work-"));
  try {
    const stageRoot = path.join(workDir, ARCHIVE_ROOT);
    await fsp.mkdir(stageRoot, { recursive: true });
    const inputs = await (options.prepareInputs ?? prepareOfficialInputs)({
      arch,
      spec,
      cacheDir,
      workDir,
      log,
    });
    const sourceFiles = await copyWhitelistedSource(sourceRoot, stageRoot);
    await writeInstallCommand(stageRoot);
    const lockPath = path.join(stageRoot, "package-lock.json");
    const lockBefore = await sha256File(lockPath);

    if (options.stageDependencies) {
      await options.stageDependencies({ stageRoot, arch, cacheDir, sourceRoot, version });
    } else {
      await stageDependenciesWithNpm({ stageRoot, arch, cacheDir, log });
    }
    const lockAfter = await sha256File(lockPath);
    if (lockAfter !== lockBefore) throw new Error("dependency staging modified package-lock.json");

    const nodeModulesRoot = path.join(stageRoot, "node_modules");
    await assertDirectory(nodeModulesRoot, "staged node_modules");
    const prunedDependencyPaths = await cleanDependencyTree(nodeModulesRoot, arch);
    const dependencyScan = await scanDependencyTree(nodeModulesRoot, arch);

    const nodeDestination = path.join(stageRoot, "runtime", "bin", "node");
    const copilotDestination = path.join(stageRoot, "runtime", "bin", "copilot");
    await copyRegularFile(inputs.nodeBinaryPath, nodeDestination);
    await copyRegularFile(inputs.copilotBinaryPath, copilotDestination);
    const nodeValidation = await validateRuntimeBinary(nodeDestination, arch, `${arch} Node binary`);
    const copilotValidation = await validateRuntimeBinary(copilotDestination, arch, `${arch} Copilot CLI binary`);

    const licenseSummary = await collectLicenses({
      stageRoot,
      inputs,
      nodeLicensePath: inputs.nodeLicensePath,
      copilotLicensePath: inputs.copilotLicensePath,
    });

    const machOByPath = new Map(dependencyScan.machOByPath);
    const nodeRelative = "runtime/bin/node";
    const copilotRelative = "runtime/bin/copilot";
    machOByPath.set(nodeRelative, { architectures: nodeValidation.info.architectures, fileType: nodeValidation.info.fileType });
    machOByPath.set(copilotRelative, {
      architectures: copilotValidation.info.architectures,
      fileType: copilotValidation.info.fileType,
    });

    for (const relative of ["licenses/node/LICENSE", "licenses/copilot/LICENSE.md", NOTICE_NAME]) {
      await assertRegularFile(path.join(stageRoot, ...relative.split("/")), relative);
    }

    const payloadFiles = await createFileEntries(stageRoot, machOByPath);
    const sourceFingerprint = sha256Buffer(
      Buffer.from(
        payloadFiles
          .filter((entry) => sourceFiles.includes(entry.path) || entry.path === INSTALL_COMMAND_NAME)
          .map((entry) => `${entry.path}:${entry.sha256}:${entry.modeOctal}`)
          .join("\n"),
        "utf8",
      ),
    );
    const manifest = {
      schemaVersion: 1,
      version,
      arch,
      platform: "darwin",
      rootDirectory: ARCHIVE_ROOT,
      artifact: {
        name: `lark-bridge-mac-${version}-macos-${arch}.zip`,
        format: "zip",
      },
      node: {
        version: String(inputs.nodeVersion).replace(/^v/, ""),
        path: nodeRelative,
        sourceUrl: spec.node.url,
        archiveSha256: spec.node.archiveSha256,
        sha256: await sha256File(nodeDestination),
        size: nodeValidation.stats.size,
        mode: "0755",
        architectures: nodeValidation.info.architectures,
      },
      copilot: {
        version: String(inputs.copilotVersion).replace(/^v/, ""),
        path: copilotRelative,
        sourceUrl: spec.copilot.url,
        archiveSha256: spec.copilot.archiveSha256,
        sha256: await sha256File(copilotDestination),
        size: copilotValidation.stats.size,
        mode: "0755",
        architectures: copilotValidation.info.architectures,
        licensePath: COPILOT_LICENSE.path,
        licenseSha256: await sha256File(path.join(stageRoot, "licenses", "copilot", "LICENSE.md")),
      },
      dependencies: {
        path: "node_modules",
        lockfileSha256: lockAfter,
        packageCount: licenseSummary.length,
        platformPackage: `@microsoft/copilot-sdk-darwin-${arch}`,
        prunedForeignArchitecturePaths: prunedDependencyPaths,
      },
      source: sourceMetadata(sourceRoot, sourceFingerprint),
      files: payloadFiles,
    };

    const manifestPath = path.join(stageRoot, MANIFEST_NAME);
    await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const allForChecksums = [
      ...payloadFiles,
      {
        path: MANIFEST_NAME,
        size: (await fsp.stat(manifestPath)).size,
        sha256: await sha256File(manifestPath),
      },
    ].sort((left, right) => left.path.localeCompare(right.path, "en"));
    const sumsText = allForChecksums.map((entry) => `${entry.sha256}  ${entry.path}`).join("\n") + "\n";
    await writeFileAtomic(path.join(stageRoot, CHECKSUM_NAME), sumsText);

    const fileModes = new Map(payloadFiles.map((entry) => [entry.path, entry.mode]));
    fileModes.set(MANIFEST_NAME, 0o644);
    fileModes.set(CHECKSUM_NAME, 0o644);
    fileModes.set(INSTALL_COMMAND_NAME, 0o755);
    fileModes.set("runtime/bin/node", 0o755);
    fileModes.set("runtime/bin/copilot", 0o755);

    const artifactName = `lark-bridge-mac-${version}-macos-${arch}.zip`;
    const zipPath = path.join(outputDir, artifactName);
    log(`${arch}: writing ${zipPath}`);
    await createZipArchive({ stageRoot, zipPath, fileModes });
    const zipStats = await fsp.stat(zipPath);
    const zipHash = await sha256File(zipPath);
    const sidecarPath = `${zipPath}.sha256`;
    await writeFileAtomic(sidecarPath, `${zipHash}  ${artifactName}\n`);
    const verification = await verifyGeneratedArchive({
      zipPath,
      version,
      arch,
      requiredModes: {
        [INSTALL_COMMAND_NAME]: 0o755,
        "runtime/bin/node": 0o755,
        "runtime/bin/copilot": 0o755,
        "scripts/install-mac.sh": 0o755,
        "scripts/status-mac.sh": 0o755,
        "scripts/uninstall-mac.sh": 0o755,
      },
    });
    return {
      arch,
      zipPath,
      sidecarPath,
      sha256: zipHash,
      bytes: zipStats.size,
      entries: verification.entryCount,
      manifest: {
        schemaVersion: manifest.schemaVersion,
        version: manifest.version,
        arch: manifest.arch,
        nodeVersion: manifest.node.version,
        copilotVersion: manifest.copilot.version,
      },
    };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true });
  }
}

export async function buildOfflineArtifacts(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot ?? REPO_ROOT);
  const outputDir = path.resolve(options.outputDir ?? path.join(REPO_ROOT, "artifacts", "offline"));
  const cacheDir = path.resolve(options.cacheDir ?? path.join(REPO_ROOT, ".cache", "offline-build"));
  const archs = normalizeArchs(options.archs);
  const log = options.log ?? (() => {});
  const packageJson = await readJson(path.join(sourceRoot, "package.json"));
  const version = parseVersion(packageJson);
  const lock = await readJson(path.join(sourceRoot, "package-lock.json"));
  if (lock.version !== version || lock.packages?.[""]?.version !== version) {
    throw new Error("package.json and package-lock.json versions must match");
  }
  await fsp.mkdir(outputDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });
  const artifacts = [];
  for (const arch of archs) {
    artifacts.push(await buildOneArch({ sourceRoot, outputDir, cacheDir, arch, version, options, log }));
  }
  return { version, sourceRoot, outputDir, artifacts };
}

function parseCliArgs(args) {
  const options = { archs: ["arm64", "x64"], help: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--arch") options.archs = normalizeArchs(args[++index]);
    else if (argument === "--output") options.outputDir = path.resolve(args[++index]);
    else if (argument === "--cache") options.cacheDir = path.resolve(args[++index]);
    else if (argument === "--source") options.sourceRoot = path.resolve(args[++index]);
    else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/build-offline.js [options]",
      "",
      "Options:",
      "  --arch all|arm64|x64   Target architectures (default: all)",
      "  --output <dir>         Output directory (default: artifacts/offline)",
      "  --cache <dir>          Verified input cache (default: .cache/offline-build)",
      "  --source <dir>         Source repository (default: this repository)",
      "  -h, --help             Show this help",
      "",
      `Pinned versions: Node.js ${NODE_VERSION}, GitHub Copilot CLI ${COPILOT_VERSION}`,
      "",
    ].join("\n"),
  );
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const result = await buildOfflineArtifacts({
    ...options,
    log: (message) => process.stderr.write(`${message}\n`),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`build-offline failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
