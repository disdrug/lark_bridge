import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { readSmallFile } from "./private-files.js";

export const DEFAULT_COPILOT_MODEL = "claude-sonnet-5.5";

const CONFIG_KEYS = new Set([
  "appId",
  "appSecret",
  "allowedOpenIds",
  "workspaceEnabled",
  "workspace",
  "copilotPath",
  "model",
]);

// 本地定制：文件工具根目录即整个工作区（上游默认为 "lark_file" 子目录）。
export const WORKSPACE_FILES_DIRECTORY = ".";
const MANAGED_WORKING_DIRECTORY_NAME = "workspace";
const PLACEHOLDER_PATTERN =
  /^(?:<[^>]*>|(?:your|replace|change)[_-].*|placeholder(?:[_-].*)?|example(?:[_-].*)?|dummy(?:[_-].*)?|test(?:[_-].*)?|todo(?:[_-].*)?)$/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_FIELD_LENGTH = 4096;

export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

function canonicalPath(pathImpl, value) {
  const normalized = pathImpl.normalize(value);
  const parsed = pathImpl.parse(normalized);
  if (normalized === parsed.root) {
    return parsed.root;
  }
  let end = normalized.length;
  while (end > parsed.root.length && normalized[end - 1] === pathImpl.sep) {
    end -= 1;
  }
  return normalized.slice(0, end);
}

function safeKeyName(key) {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(key) ? key : "<invalid>";
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isPlaceholder(value) {
  return PLACEHOLDER_PATTERN.test(value);
}

function assertSecretString(field, value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_FIELD_LENGTH ||
    value.trim() !== value ||
    /\s/.test(value) ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new ConfigError("CONFIG_FIELD_INVALID", `${field} must be a non-empty string`);
  }
  if (isPlaceholder(value)) {
    throw new ConfigError("CONFIG_PLACEHOLDER", `${field} must not be a placeholder`);
  }
  return value;
}

function assertAbsolutePath(pathImpl, field, value, options = {}) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_FIELD_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHAR_PATTERN.test(value) ||
    value.includes("\\") ||
    value.includes("<") ||
    value.includes(">") ||
    isPlaceholder(value)
  ) {
    throw new ConfigError("CONFIG_PATH_INVALID", `${field} must be a clean absolute path`);
  }
  if (!pathImpl.isAbsolute(value)) {
    throw new ConfigError("CONFIG_PATH_RELATIVE", `${field} must be an absolute path`);
  }
  const normalized = canonicalPath(pathImpl, value);
  const root = pathImpl.parse(normalized).root;
  if (normalized === root) {
    throw new ConfigError("CONFIG_PATH_UNSAFE", `${field} must not be a filesystem root`);
  }
  if (options.rejectRootChildren !== false) {
    const relative = pathImpl.relative(root, normalized);
    const parts = relative.split(pathImpl.sep).filter(Boolean);
    if (parts.length < 2) {
      throw new ConfigError(
        "CONFIG_PATH_UNSAFE",
        `${field} must not be a top-level shared directory`,
      );
    }
  }
  return normalized;
}

function getDirectories(homeDir, options = {}) {
  const pathImpl = options.pathImpl ?? path.posix;
  if (
    typeof homeDir !== "string" ||
    !pathImpl.isAbsolute(homeDir) ||
    CONTROL_CHAR_PATTERN.test(homeDir)
  ) {
    throw new ConfigError("CONFIG_HOME_INVALID", "home directory is not absolute");
  }
  const home = canonicalPath(pathImpl, homeDir);
  const appSupportDir = canonicalPath(
    pathImpl,
    options.appSupportDir ??
      pathImpl.join(
        home,
        "Library",
        "Application Support",
        "LarkBridgeMac",
      ),
  );
  const logsDir = canonicalPath(
    pathImpl,
    options.logsDir ?? pathImpl.join(home, "Library", "Logs", "LarkBridgeMac"),
  );
  const managedWorkingDirectory = canonicalPath(
    pathImpl,
    pathImpl.join(appSupportDir, MANAGED_WORKING_DIRECTORY_NAME),
  );
  return { homeDir: home, appSupportDir, logsDir, managedWorkingDirectory };
}

export function getBridgeDirectories(homeDir = os.homedir(), options = {}) {
  return getDirectories(homeDir, options);
}

function validateWorkspacePath(rawWorkspace, pathImpl) {
  if (
    typeof rawWorkspace !== "string" ||
    rawWorkspace.length === 0 ||
    !pathImpl.isAbsolute(rawWorkspace)
  ) {
    throw new ConfigError(
      "CONFIG_PATH_RELATIVE",
      "workspace must be an absolute path",
    );
  }
  const workspace = canonicalPath(pathImpl, rawWorkspace);
  if (workspace === pathImpl.parse(workspace).root) {
    throw new ConfigError(
      "CONFIG_PATH_UNSAFE",
      "workspace must not be a filesystem root",
    );
  }
  return workspace;
}

export function validateConfig(raw, options = {}) {
  if (!isPlainObject(raw)) {
    throw new ConfigError("CONFIG_TYPE", "config must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new ConfigError(
        "CONFIG_UNKNOWN_FIELD",
        `unknown config field: ${safeKeyName(key)}`,
      );
    }
  }

  const pathImpl = options.pathImpl ?? path.posix;
  const appId = assertSecretString("appId", raw.appId);
  const appSecret = assertSecretString("appSecret", raw.appSecret);
  const model = Object.prototype.hasOwnProperty.call(raw, "model")
    ? assertSecretString("model", raw.model)
    : DEFAULT_COPILOT_MODEL;
  const rawAllowedOpenIds =
    Object.prototype.hasOwnProperty.call(raw, "allowedOpenIds")
      ? raw.allowedOpenIds
      : [];
  if (!Array.isArray(rawAllowedOpenIds)) {
    throw new ConfigError(
      "CONFIG_ALLOWED_IDS",
      "allowedOpenIds must be an array",
    );
  }
  // 空数组或省略字段表示新装后的首条有效私聊自动绑定模式。
  // 旧配置仍可用单个显式 owner open_id 固定身份。
  if (rawAllowedOpenIds.length > 1) {
    throw new ConfigError(
      "CONFIG_ALLOWED_IDS",
      "allowedOpenIds must contain at most one owner open_id",
    );
  }
  const normalizedOpenIds = [];
  for (const openId of rawAllowedOpenIds) {
    if (
      typeof openId !== "string" ||
      openId.length > 256 ||
      !OPEN_ID_PATTERN.test(openId) ||
      isPlaceholder(openId.slice(3))
    ) {
      throw new ConfigError(
        "CONFIG_ALLOWED_ID_INVALID",
        "allowedOpenIds contains an invalid open_id",
      );
    }
    normalizedOpenIds.push(openId);
  }

  const workspaceEnabled = Object.prototype.hasOwnProperty.call(
    raw,
    "workspaceEnabled",
  )
    ? raw.workspaceEnabled
    : true;
  if (typeof workspaceEnabled !== "boolean") {
    throw new ConfigError(
      "CONFIG_WORKSPACE_ENABLED_INVALID",
      "workspaceEnabled must be a boolean",
    );
  }

  let workingDirectory;
  if (workspaceEnabled) {
    workingDirectory = validateWorkspacePath(raw.workspace, pathImpl);
  } else {
    if (Object.prototype.hasOwnProperty.call(raw, "workspace")) {
      throw new ConfigError(
        "CONFIG_WORKSPACE_UNEXPECTED",
        "workspace must be omitted when workspaceEnabled is false",
      );
    }
    const directories = getDirectories(
      options.homeDir ?? os.homedir(),
      options,
    );
    workingDirectory = directories.managedWorkingDirectory;
  }
  const workspace = canonicalPath(
    pathImpl,
    pathImpl.join(workingDirectory, WORKSPACE_FILES_DIRECTORY),
  );
  const result = {
    appId,
    appSecret,
    allowedOpenIds: normalizedOpenIds,
    model,
    workspaceEnabled,
    workingDirectory,
    workspace,
  };
  if (Object.prototype.hasOwnProperty.call(raw, "copilotPath")) {
    result.copilotPath = assertAbsolutePath(
      pathImpl,
      "copilotPath",
      raw.copilotPath,
      { rejectRootChildren: false },
    );
  }
  return result;
}

export async function loadConfig(configPath, options = {}) {
  const pathImpl = options.pathImpl ?? path.posix;
  const normalizedConfigPath = assertAbsolutePath(
    pathImpl,
    "configPath",
    configPath,
    { rejectRootChildren: false },
  );

  let stats;
  try {
    stats = await fs.lstat(normalizedConfigPath);
  } catch {
    throw new ConfigError("CONFIG_NOT_FOUND", "config file is not readable");
  }
  if (!stats.isFile() || stats.nlink !== 1) {
    throw new ConfigError(
      "CONFIG_FILE_TYPE",
      "config file must be a single-link regular file",
    );
  }
  if (stats.size > MAX_CONFIG_BYTES) {
    throw new ConfigError("CONFIG_TOO_LARGE", "config file is too large");
  }

  if (options.enforcePermissions !== false) {
    if (options.checkParentPermissions !== false) {
      let parentStats;
      try {
        parentStats = await fs.lstat(pathImpl.dirname(normalizedConfigPath));
      } catch {
        throw new ConfigError(
          "CONFIG_DIRECTORY",
          "config directory is not readable",
        );
      }
      if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
        throw new ConfigError(
          "CONFIG_DIRECTORY",
          "config directory must be a real directory",
        );
      }
      if ((parentStats.mode & 0o077) !== 0) {
        throw new ConfigError(
          "CONFIG_DIRECTORY_PERMISSIONS",
          "config directory must not be accessible by group or other users",
        );
      }
      if (
        typeof parentStats.uid === "number" &&
        typeof process.geteuid === "function" &&
        parentStats.uid !== process.geteuid()
      ) {
        throw new ConfigError(
          "CONFIG_DIRECTORY_OWNER",
          "config directory must be owned by the current user",
        );
      }
    }
    if ((stats.mode & 0o077) !== 0) {
      throw new ConfigError(
        "CONFIG_PERMISSIONS",
        "config file must not be accessible by group or other users",
      );
    }
    if (
      typeof stats.uid === "number" &&
      typeof process.geteuid === "function" &&
      stats.uid !== process.geteuid()
    ) {
      throw new ConfigError(
        "CONFIG_OWNER",
        "config file must be owned by the current user",
      );
    }
  }

  let text;
  try {
    text = await readSmallFile(normalizedConfigPath, MAX_CONFIG_BYTES, { expected: stats });
  } catch {
    throw new ConfigError("CONFIG_READ", "unable to read config file");
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError("CONFIG_JSON", "config file is not valid JSON");
  }
  return validateConfig(parsed, options);
}
