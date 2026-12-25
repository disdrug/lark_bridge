import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_COPILOT_MODEL } from './config.js';
import { restrictBotSessionConfig } from './group-session.js';
import {
  classifyCopilotModelSelection,
  createSessionConfigFactory,
  isRequiredCurrentModel,
} from './copilot-policy.js';
import { MAX_INCOMING_FILE_BYTES, isSendPath } from './files.js';
import { checkStateDirectory, readSmallFile, writePrivateJson } from './private-files.js';

export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_AUTH_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_STOP_TIMEOUT_MS = 5 * 1000;
const CLEANUP_TIMEOUT_MS = 2 * 1000;
const SESSION_SETUP_TIMEOUT_MS = 30 * 1000;
const MAX_SESSION_STATE_BYTES = 4096;
const EXPECTED_PROTOCOL_VERSION = 4;
const NEW_SESSION_REPLY = '已新建会话';
const MAX_NATIVE_ATTACHMENTS = 5;
const BRIDGE_MESSAGE_TYPES = new Set(['text', 'image', 'file', 'post']);
const INCOMING_MESSAGE_DIRECTORY = /^msg-[A-Za-z0-9._-]{1,64}$/u;
const ABORTED_ERROR_MESSAGE = 'Copilot request was cancelled.';
const DYNAMIC_MEMORY_HINT =
  '本轮最新用户记忆随当前消息提供，请以本轮提供的新内容为准。';

// The SDK already supplies its own versioned server arguments. Session-level
// filters and permission guards below enforce the bridge restrictions without
// coupling to CLI flags that differ across Copilot runtime versions.
const SAFE_CLI_ARGS = Object.freeze([]);

const SAFE_RUNTIME_ENV_KEYS = Object.freeze([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'COPILOT_HOME',
  'COPILOT_CACHE_HOME',
  'GH_CONFIG_DIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
  'SECURITYSESSIONID',
  '__CF_USER_TEXT_ENCODING',
  'COMMAND_MODE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'GH_HOST',
  'COPILOT_GH_HOST',
]);

const SAFE_AUTH_TYPES = new Set([
  'user',
  'env',
  'gh-cli',
  'hmac',
  'api-key',
  'token',
  'account',
  'token-provider',
  'copilot-api-token',
]);

export class CopilotBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CopilotBridgeError';
    this.code = code;
  }
}

function bridgeError(code, message) {
  return new CopilotBridgeError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasUnsafeControl(value) {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}

function isSafeNonEmptyString(value, maxLength = 4096) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !hasUnsafeControl(value)
  );
}

function withTimeout(promise, timeoutMs, timeoutError) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(timeoutError);
    }, timeoutMs);

    Promise.resolve(promise).then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function mapError(error, fallbackCode, fallbackMessage) {
  return error instanceof CopilotBridgeError
    ? error
    : bridgeError(fallbackCode, fallbackMessage);
}

function modelUnavailableError() {
  return bridgeError(
    'COPILOT_MODEL_UNAVAILABLE',
    'Required Copilot model configuration is unavailable.',
  );
}

function modelMismatchError(expectedModel, current) {
  const providerId = isSafeNonEmptyString(current?.providerId) &&
    !/\s/u.test(current.providerId)
    ? current.providerId
    : null;
  const reported = providerId && !current.modelId.startsWith(`${providerId}/`)
    ? `${providerId}/${current.modelId}`
    : current.modelId;
  return bridgeError(
    'COPILOT_MODEL_UNAVAILABLE',
    `Copilot model mismatch: configured "${expectedModel}", runtime reported "${reported}".`,
  );
}

function isAbortSignal(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.aborted === 'boolean' &&
      typeof value.addEventListener === 'function' &&
      typeof value.removeEventListener === 'function',
  );
}

function abortedError() {
  return bridgeError('COPILOT_ABORTED', ABORTED_ERROR_MESSAGE);
}

function withPartialOutput(error, partialText) {
  if (typeof partialText === 'string') {
    Object.defineProperty(error, 'partialText', {
      configurable: false,
      enumerable: false,
      value: partialText,
      writable: false,
    });
  }
  return error;
}

function isRunTimeoutError(error) {
  try {
    return Boolean(
      error &&
        typeof error === 'object' &&
        typeof error.message === 'string' &&
        /^Timeout after \d+ms waiting for /u.test(error.message),
    );
  } catch {
    return false;
  }
}

function normalizeAskOptions(onDelta, sendFile, options) {
  if (isPlainObject(onDelta)) {
    if (sendFile !== undefined || options !== undefined) {
      throw bridgeError(
        'COPILOT_OPTIONS_INVALID',
        'Invalid Copilot ask options.',
      );
    }
    return {
      onDelta: onDelta.onDelta,
      sendFile: onDelta.sendFile,
      signal: onDelta.signal,
    };
  }
  if (isPlainObject(sendFile) && options === undefined) {
    return {
      onDelta,
      sendFile: undefined,
      signal: sendFile.signal,
    };
  }
  if (options === undefined) {
    return { onDelta, sendFile, signal: undefined };
  }
  if (!isPlainObject(options)) {
    throw bridgeError(
      'COPILOT_OPTIONS_INVALID',
      'Invalid Copilot ask options.',
    );
  }
  return { onDelta, sendFile, signal: options.signal };
}

function parseBridgeMessage(prompt) {
  if (typeof prompt !== 'string' || !prompt.startsWith('{')) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(prompt);
  } catch {
    return null;
  }
  if (
    !isPlainObject(parsed) ||
    !BRIDGE_MESSAGE_TYPES.has(parsed.message_type) ||
    typeof parsed.text !== 'string' ||
    !Array.isArray(parsed.attachments)
  ) {
    return null;
  }
  return parsed;
}

async function resolveNativeAttachments(
  canonicalWorkspace,
  resolveWorkspacePath,
  prompt,
) {
  const message = parseBridgeMessage(prompt);
  if (
    !message ||
    message.attachments.length === 0 ||
    message.attachments.length > MAX_NATIVE_ATTACHMENTS
  ) {
    return [];
  }

  const attachments = [];
  for (const attachment of message.attachments) {
    if (
      !isPlainObject(attachment) ||
      (attachment.type !== 'file' && attachment.type !== 'image') ||
      typeof attachment.relative_path !== 'string'
    ) {
      return [];
    }
    const relativePath = attachment.relative_path;
    if (!isSendPath(relativePath)) {
      return [];
    }
    const lexicalSegments = relativePath.split('/');
    if (
      lexicalSegments.length !== 3 ||
      lexicalSegments[0] !== 'lark_file' ||
      !INCOMING_MESSAGE_DIRECTORY.test(lexicalSegments[1]) ||
      lexicalSegments[2].length === 0
    ) {
      return [];
    }

    let resolvedPath;
    try {
      resolvedPath = await resolveWorkspacePath(
        canonicalWorkspace,
        relativePath,
        { allowDirectory: false },
      );
    } catch {
      return [];
    }
    if (
      !isSafeNonEmptyString(resolvedPath, 4096) ||
      !path.isAbsolute(resolvedPath)
    ) {
      return [];
    }
    const nativeRelative = path.relative(canonicalWorkspace, resolvedPath);
    const nativeSegments = nativeRelative.split(path.sep);
    if (
      nativeRelative.length === 0 ||
      nativeRelative === '..' ||
      nativeRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(nativeRelative) ||
      nativeSegments.length !== 3 ||
      nativeSegments[0] !== 'lark_file' ||
      !INCOMING_MESSAGE_DIRECTORY.test(nativeSegments[1])
    ) {
      return [];
    }

    let info;
    try {
      info = await fs.lstat(resolvedPath);
    } catch {
      return [];
    }
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > MAX_INCOMING_FILE_BYTES
    ) {
      return [];
    }

    const displayName = path.basename(resolvedPath);
    if (
      !isSafeNonEmptyString(displayName, 255) ||
      Buffer.byteLength(displayName, 'utf8') > 255
    ) {
      return [];
    }
    attachments.push({
      type: 'file',
      path: resolvedPath,
      displayName,
    });
  }
  return attachments;
}

export function buildCopilotRuntimeEnv(sourceEnv = process.env) {
  const source = sourceEnv && typeof sourceEnv === 'object' ? sourceEnv : {};
  const env = {};
  for (const key of SAFE_RUNTIME_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  env.COPILOT_TELEMETRY_DISABLED = 'true';
  env.NO_COLOR = '1';
  return env;
}

export function resolveCopilotStateDirectory(
  workspace,
  { platform = process.platform, homeDir = os.homedir() } = {},
) {
  if (
    typeof workspace !== 'string' ||
    !path.isAbsolute(workspace) ||
    typeof homeDir !== 'string' ||
    !path.isAbsolute(homeDir)
  ) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot runtime paths are invalid.');
  }

  const stateDirectory = platform === 'darwin'
    ? path.join(
        homeDir,
        'Library',
        'Application Support',
        'LarkBridgeMac',
        'state',
        'copilot-session',
      )
    : path.join(
        homeDir,
        '.larkbridge-mac',
        'state',
        'copilot-session',
      );
  return path.resolve(stateDirectory);
}

function hashAppId(appId) {
  return createHash('sha256').update(appId, 'utf8').digest('hex').slice(0, 32);
}

function validateAdapterConfig(config) {
  if (!isPlainObject(config)) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  if (!isSafeNonEmptyString(config.appId)) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  if (!isSafeNonEmptyString(config.appSecret)) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  if (
    !Array.isArray(config.allowedOpenIds) ||
    config.allowedOpenIds.length > 1 ||
    (config.allowedOpenIds.length === 1 &&
      !isSafeNonEmptyString(config.allowedOpenIds[0], 256))
  ) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  if (
    !isSafeNonEmptyString(config.workspace) ||
    !isSafeNonEmptyString(config.copilotPath) ||
    !path.isAbsolute(config.workspace) ||
    !path.isAbsolute(config.copilotPath)
  ) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  if (
    config.workingDirectory !== undefined &&
    (!isSafeNonEmptyString(config.workingDirectory) ||
      !path.isAbsolute(config.workingDirectory))
  ) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  if (
    config.model !== undefined &&
    (!isSafeNonEmptyString(config.model) ||
      config.model.trim() !== config.model ||
      /\s/u.test(config.model))
  ) {
    throw bridgeError('COPILOT_CONFIG_INVALID', 'Copilot configuration is invalid.');
  }
  const workspace = path.resolve(config.workspace);
  const model = config.model === undefined ? DEFAULT_COPILOT_MODEL : config.model;

  return {
    appIdHash: hashAppId(config.appId),
    workspace,
    model,
    workingDirectory:
      config.workingDirectory === undefined
        ? workspace
        : path.resolve(config.workingDirectory),
    copilotPath: path.resolve(config.copilotPath),
  };
}

function validateSessionRecord(record) {
  if (!isPlainObject(record)) {
    throw bridgeError('COPILOT_SESSION_STATE_INVALID', 'Copilot session state is invalid.');
  }
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.includes('version') ||
    !keys.includes('sessionId') ||
    !keys.includes('workspace') ||
    record.version !== 1 ||
    !isSafeNonEmptyString(record.sessionId, 200) ||
    !isSafeNonEmptyString(record.workspace) ||
    !path.isAbsolute(record.workspace)
  ) {
    throw bridgeError('COPILOT_SESSION_STATE_INVALID', 'Copilot session state is invalid.');
  }
  return record;
}

export function createFileSessionStore(
  baseDirectory,
  appIdHash,
  { fsApi = fs } = {},
) {
  if (
    !isSafeNonEmptyString(baseDirectory) ||
    !path.isAbsolute(baseDirectory) ||
    typeof appIdHash !== 'string' ||
    !/^[a-f0-9]{16,64}$/u.test(appIdHash)
  ) {
    throw new TypeError('Invalid session store parameters');
  }
  const stateDirectory = path.join(baseDirectory, 'bridge-state');
  const statePath = path.join(stateDirectory, `session-${appIdHash}.json`);

  return {
    async load() {
      let content;
      try {
        await checkStateDirectory(stateDirectory, fsApi);
        content = await readSmallFile(statePath, MAX_SESSION_STATE_BYTES, { fsApi });
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'ENOENT') {
          return null;
        }
        throw bridgeError(
          'COPILOT_SESSION_STATE_READ_FAILED',
          'Unable to read Copilot session state.',
        );
      }
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw bridgeError('COPILOT_SESSION_STATE_INVALID', 'Copilot session state is invalid.');
      }
      return validateSessionRecord(parsed);
    },

    async save(record) {
      const valid = validateSessionRecord(record);
      // 写入前也执行读取时的容量限制，避免一次保存让后续续聊无法启动。
      if (Buffer.byteLength(JSON.stringify(valid)) > MAX_SESSION_STATE_BYTES) {
        throw bridgeError('COPILOT_SESSION_STATE_INVALID', 'Copilot session state is invalid.');
      }
      try {
        await writePrivateJson(statePath, valid, fsApi);
      } catch {
        throw bridgeError(
          'COPILOT_SESSION_STATE_WRITE_FAILED',
          'Unable to save Copilot session state.',
        );
      }
    },

    async clear() {
      try {
        await checkStateDirectory(stateDirectory, fsApi);
        await fsApi.unlink(statePath);
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'ENOENT') {
          return;
        }
        throw bridgeError(
          'COPILOT_SESSION_STATE_CLEAR_FAILED',
          'Unable to clear Copilot session state.',
        );
      }
    },
  };
}

async function stopClientSafely(client, timeoutMs) {
  if (!client) {
    return;
  }
  let stopped = false;
  try {
    await withTimeout(
      Promise.resolve().then(() => client.stop()),
      timeoutMs,
      new Error('stop timeout'),
    );
    stopped = true;
  } catch {
    stopped = false;
  }
  if (!stopped && typeof client.forceStop === 'function') {
    try {
      await withTimeout(
        Promise.resolve().then(() => client.forceStop()),
        timeoutMs,
        new Error('force stop timeout'),
      );
    } catch {
      // Best-effort cleanup; no raw error is exposed.
    }
  }
}

async function prepareRuntimeDirectory(baseDirectory) {
  try {
    await fs.mkdir(baseDirectory, { recursive: true, mode: 0o700 });
    await fs.chmod(baseDirectory, 0o700).catch(() => {});
  } catch {
    throw bridgeError(
      'COPILOT_RUNTIME_DIRECTORY_FAILED',
      'Unable to prepare Copilot runtime state directory.',
    );
  }
}

async function canonicalizeProspectivePath(targetPath) {
  const missingSegments = [];
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const resolved = await fs.realpath(current);
      return path.join(resolved, ...missingSegments.reverse());
    } catch (error) {
      if (!error || typeof error !== 'object' || error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw error;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export async function checkCopilotAuthWithDeps(copilotPath, deps) {
  if (
    typeof copilotPath !== 'string' ||
    !path.isAbsolute(copilotPath) ||
    hasUnsafeControl(copilotPath) ||
    !deps ||
    typeof deps.createClient !== 'function' ||
    typeof deps.makeRuntimeConnection !== 'function' ||
    typeof deps.makeTempDirectory !== 'function' ||
    typeof deps.removeDirectory !== 'function' ||
    typeof deps.verifyExecutable !== 'function'
  ) {
    throw bridgeError(
      'COPILOT_CLI_PATH_INVALID',
      'Copilot CLI path must be an absolute executable path.',
    );
  }

  try {
    await deps.verifyExecutable(copilotPath);
  } catch {
    throw bridgeError(
      'COPILOT_CLI_UNAVAILABLE',
      'Copilot CLI executable is unavailable.',
    );
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const expectedProtocolVersion =
    deps.expectedProtocolVersion ?? EXPECTED_PROTOCOL_VERSION;
  let tempDirectory = null;
  let client = null;

  try {
    try {
      tempDirectory = await deps.makeTempDirectory();
    } catch {
      throw bridgeError(
        'COPILOT_AUTH_CHECK_FAILED',
        'Unable to prepare Copilot authentication check.',
      );
    }

    const runtimeEnv = buildCopilotRuntimeEnv(deps.sourceEnv ?? process.env);
    let connection;
    try {
      connection = deps.makeRuntimeConnection({
        path: copilotPath,
        env: runtimeEnv,
        args: [...SAFE_CLI_ARGS],
        workingDirectory: tempDirectory,
      });
      client = deps.createClient({
        mode: 'coding-agent',
        runtime: connection,
        github: {
          useLoggedInUser: true,
        },
      });
    } catch {
      throw bridgeError(
        'COPILOT_PROTOCOL_ERROR',
        'Copilot CLI protocol handshake failed.',
      );
    }

    const timeoutError = bridgeError(
      'COPILOT_AUTH_TIMEOUT',
      'Copilot CLI authentication check timed out.',
    );
    try {
      await withTimeout(
        Promise.resolve().then(() => client.start()),
        timeoutMs,
        timeoutError,
      );
    } catch (error) {
      if (error instanceof CopilotBridgeError) {
        throw error;
      }
      throw bridgeError(
        'COPILOT_PROTOCOL_ERROR',
        'Copilot CLI protocol handshake failed.',
      );
    }

    let status;
    try {
      status = await withTimeout(
        Promise.resolve().then(() => client.getStatus()),
        timeoutMs,
        timeoutError,
      );
    } catch (error) {
      if (error instanceof CopilotBridgeError) {
        throw error;
      }
      throw bridgeError(
        'COPILOT_PROTOCOL_ERROR',
        'Copilot CLI protocol handshake failed.',
      );
    }
    if (
      !status ||
      status.protocolVersion !== expectedProtocolVersion
    ) {
      throw bridgeError(
        'COPILOT_PROTOCOL_ERROR',
        'Copilot CLI protocol version is not supported.',
      );
    }

    let auth;
    try {
      auth = await withTimeout(
        Promise.resolve().then(() => client.getAuthStatus()),
        timeoutMs,
        timeoutError,
      );
    } catch (error) {
      if (error instanceof CopilotBridgeError) {
        throw error;
      }
      throw bridgeError(
        'COPILOT_AUTH_CHECK_FAILED',
        'Unable to verify Copilot CLI authentication.',
      );
    }
    if (!auth || auth.isAuthenticated !== true) {
      throw bridgeError(
        'COPILOT_AUTH_REQUIRED',
        'GitHub Copilot CLI is not signed in.',
      );
    }

    const result = {
      authenticated: true,
      protocolVersion: status.protocolVersion,
    };
    if (
      typeof status.version === 'string' &&
      /^[0-9A-Za-z.+_-]{1,64}$/u.test(status.version)
    ) {
      result.version = status.version;
    }
    if (SAFE_AUTH_TYPES.has(auth.authType)) {
      result.authType = auth.authType;
    }
    return result;
  } finally {
    if (client) {
      await stopClientSafely(client, stopTimeoutMs);
    }
    if (tempDirectory) {
      await deps.removeDirectory(tempDirectory).catch(() => {});
    }
  }
}

export async function createCopilotAdapter(config, deps) {
  if (
    !deps ||
    typeof deps.createClient !== 'function' ||
    typeof deps.makeRuntimeConnection !== 'function' ||
    typeof deps.defineTool !== 'function' ||
    typeof deps.ToolSet !== 'function' ||
    typeof deps.verifyExecutable !== 'function' ||
    typeof deps.resolveWorkspacePath !== 'function' ||
    typeof deps.resolveWorkspaceRoot !== 'function' ||
    (deps.getMemoryStore !== undefined &&
      typeof deps.getMemoryStore !== 'function') ||
    (deps.memoryStore !== undefined &&
      (!deps.memoryStore ||
        typeof deps.memoryStore.readForInjection !== 'function')) ||
    (deps.usageTracker !== undefined &&
      (!deps.usageTracker ||
        typeof deps.usageTracker.beginTurn !== 'function' ||
        typeof deps.usageTracker.reset !== 'function')) ||
    (deps.onSessionCreated !== undefined &&
      typeof deps.onSessionCreated !== 'function')
  ) {
    throw new TypeError('Invalid Copilot adapter dependencies');
  }

  const {
    appIdHash,
    workspace: fileWorkspace,
    workingDirectory,
    copilotPath,
    model,
  } = validateAdapterConfig(config);
  const hasSeparateWorkingDirectory = config.workingDirectory !== undefined;

  try {
    await deps.verifyExecutable(copilotPath);
  } catch {
    throw bridgeError(
      'COPILOT_CLI_UNAVAILABLE',
      'Copilot CLI executable is unavailable.',
    );
  }

  let canonicalFileWorkspace;
  let canonicalWorkspace;
  try {
    canonicalFileWorkspace = await deps.resolveWorkspaceRoot(fileWorkspace);
    canonicalWorkspace = await deps.resolveWorkspaceRoot(workingDirectory);
  } catch {
    throw bridgeError('COPILOT_WORKSPACE_INVALID', 'Copilot workspace is invalid.');
  }
  if (
    typeof canonicalFileWorkspace !== 'string' ||
    !path.isAbsolute(canonicalFileWorkspace) ||
    typeof canonicalWorkspace !== 'string' ||
    !path.isAbsolute(canonicalWorkspace)
  ) {
    throw bridgeError('COPILOT_WORKSPACE_INVALID', 'Copilot workspace is invalid.');
  }
  const fileRootRelative = path.relative(
    canonicalWorkspace,
    canonicalFileWorkspace,
  );
  if (
    hasSeparateWorkingDirectory &&
    (fileRootRelative === '..' ||
      fileRootRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(fileRootRelative))
  ) {
    throw bridgeError('COPILOT_WORKSPACE_INVALID', 'Copilot workspace is invalid.');
  }
  let stateDirectory = path.resolve(
    deps.stateDirectory ??
      resolveCopilotStateDirectory(canonicalWorkspace, deps),
  );
  try {
    stateDirectory = await canonicalizeProspectivePath(stateDirectory);
  } catch {
    throw bridgeError(
      'COPILOT_RUNTIME_DIRECTORY_FAILED',
      'Unable to prepare Copilot bridge state directory.',
    );
  }
  await prepareRuntimeDirectory(stateDirectory);

  const timeoutMs = deps.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const startTimeoutMs = deps.startTimeoutMs ?? SESSION_SETUP_TIMEOUT_MS;
  const sessionTimeoutMs = deps.sessionTimeoutMs ?? SESSION_SETUP_TIMEOUT_MS;
  for (const [name, value] of [
    ['timeoutMs', timeoutMs],
    ['stopTimeoutMs', stopTimeoutMs],
    ['startTimeoutMs', startTimeoutMs],
    ['sessionTimeoutMs', sessionTimeoutMs],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`${name} must be a positive integer`);
    }
  }

  const sessionStore =
    deps.sessionStore ??
    createFileSessionStore(stateDirectory, appIdHash);
  const runtimeEnv = buildCopilotRuntimeEnv(deps.sourceEnv ?? process.env);
  let runtimeConnection;
  try {
    runtimeConnection = deps.makeRuntimeConnection({
      path: copilotPath,
      env: runtimeEnv,
      args: [...SAFE_CLI_ARGS],
      workingDirectory: canonicalWorkspace,
    });
  } catch {
    throw bridgeError(
      'COPILOT_PROTOCOL_ERROR',
      'Unable to prepare Copilot CLI connection.',
    );
  }
  const clientOptions = {
    mode: 'coding-agent',
    runtime: runtimeConnection,
    github: {
      useLoggedInUser: true,
    },
  };

  let client = null;
  let clientStarted = false;
  let activeSession = null;
  let activeSessionFresh = false;
  let sessionCleanupPromise = null;
  let queueTail = Promise.resolve();
  let stopped = false;
  let stopPromise = null;

  const createdSessionIds = new Set();
  const backgroundSummaries = new Map();
  const backgroundSessions = new Set();
  let activeAttempt = null;
  let pendingAskCount = 0;
  const createBaseSessionConfig = createSessionConfigFactory(
    canonicalFileWorkspace,
    {
      ...deps,
      userMemory: DYNAMIC_MEMORY_HINT,
      model,
      larkDocument: { config, stateDirectory, env: runtimeEnv, documentApi: deps.documentApi },
    },
    () => stopped ? null : activeAttempt,
  );
  const makeSessionConfig = ({ backgroundSummary = false } = {}) => {
    const config = {
      ...createBaseSessionConfig(),
      workingDirectory: canonicalWorkspace,
    };
    if (!backgroundSummary) {
      return deps.groupBotRestricted === true ? restrictBotSessionConfig(config) : config;
    }
    return {
      ...config,
      enableConfigDiscovery: false,
      tools: {
        ...config.tools,
        availableTools: [],
      },
      permissions: {
        mode: 'manual',
        onRequest: () => ({
          kind: 'reject',
          feedback: 'This operation is not allowed by LarkBridge.',
        }),
      },
    };
  };

  const stoppedError = () =>
    bridgeError('COPILOT_STOPPED', 'Copilot adapter has been stopped.');

  async function disconnectBestEffort(session) {
    if (!session || typeof session.disconnect !== 'function') {
      return;
    }
    try {
      await withTimeout(
        Promise.resolve().then(() => session.disconnect()),
        CLEANUP_TIMEOUT_MS,
        new Error('disconnect timeout'),
      );
    } catch {
      // Best-effort cleanup.
    }
  }

  function sessionInfo(sessionId, active) {
    return Object.freeze({
      sessionId: sessionId ?? null,
      createdInProcess: Boolean(
        typeof sessionId === 'string' && createdSessionIds.has(sessionId),
      ),
      active: Boolean(active),
    });
  }

  function notifySessionCreated(sessionId) {
    if (typeof deps.onSessionCreated !== 'function') {
      return;
    }
    try {
      const pending = deps.onSessionCreated({
        sessionId,
        workspace: canonicalWorkspace,
      });
      if (pending && typeof pending.catch === 'function') {
        void pending.catch(() => {});
      }
    } catch {
      // Indexing failures must not break the Copilot session.
    }
  }

  async function resolveMemoryStore() {
    try {
      const store = typeof deps.getMemoryStore === 'function'
        ? await deps.getMemoryStore()
        : deps.memoryStore;
      if (!store || typeof store.readForInjection !== 'function') {
        return null;
      }
      return store;
    } catch {
      return null;
    }
  }

  async function readMemoryInjection() {
    const store = await resolveMemoryStore();
    if (!store) {
      return null;
    }
    try {
      const value = await store.readForInjection();
      if (typeof value !== 'string' || value.trim().length === 0) {
        return null;
      }
      return value.trim();
    } catch {
      // Memory is optional context and must never block a user turn.
      return null;
    }
  }

  function unavailableUsage(reason = 'unavailable') {
    return Object.freeze({
      visible: false,
      verified: false,
      text: null,
      totalNanoAiu: null,
      credits: null,
      source: 'unavailable',
      reason,
    });
  }

  function normalizeUsageResult(result) {
    if (!result || typeof result !== 'object') {
      return unavailableUsage('missing');
    }
    const verified = result.verified === true;
    const text =
      verified && typeof result.text === 'string' && result.text.trim().length > 0
        ? result.text.trim()
        : null;
    return Object.freeze({
      visible: verified && text !== null,
      verified,
      text,
      totalNanoAiu:
        verified && Number.isFinite(result.totalNanoAiu)
          ? result.totalNanoAiu
          : null,
      credits:
        verified && Number.isFinite(result.credits) ? result.credits : null,
      source:
        typeof result.source === 'string' && result.source.length > 0
          ? result.source
          : verified
            ? 'unknown'
            : 'unavailable',
      reason:
        typeof result.reason === 'string' && result.reason.length > 0
          ? result.reason
          : verified
            ? null
            : 'unknown',
    });
  }

  async function beginUsageTurn(session, freshSession) {
    if (!deps.usageTracker || typeof deps.usageTracker.beginTurn !== 'function') {
      return null;
    }
    try {
      return await deps.usageTracker.beginTurn(session, { freshSession });
    } catch {
      return null;
    }
  }

  async function finishUsageTurn(turn) {
    if (!turn || typeof turn.finish !== 'function') {
      return unavailableUsage();
    }
    try {
      return normalizeUsageResult(await turn.finish());
    } catch {
      return unavailableUsage('error');
    }
  }

  function attachUsageToError(error, usage) {
    if (!error || typeof error !== 'object') {
      return error;
    }
    try {
      Object.defineProperty(error, 'usage', {
        configurable: false,
        enumerable: false,
        value: usage,
        writable: false,
      });
      if (typeof usage.text === 'string' && usage.text.trim().length > 0) {
        Object.defineProperty(error, 'usageText', {
          configurable: false,
          enumerable: false,
          value: usage.text,
          writable: false,
        });
      }
    } catch {
      // Usage metadata is best effort on error paths.
    }
    return error;
  }

  function resetUsageTracker() {
    if (!deps.usageTracker || typeof deps.usageTracker.reset !== 'function') {
      return;
    }
    try {
      deps.usageTracker.reset();
    } catch {
      // Usage tracking must never affect session lifecycle.
    }
  }

  async function disableToolsForSummary(session) {
    const options = session?.rpc?.options;
    if (!options || typeof options.update !== 'function') {
      throw bridgeError(
        'COPILOT_SUMMARY_UNSAFE',
        'Background summary cannot disable Copilot tools.',
      );
    }
    let result;
    try {
      result = await withTimeout(
        Promise.resolve().then(() =>
          options.update({ tools: { availableTools: [] } }),
        ),
        sessionTimeoutMs,
        bridgeError('COPILOT_SUMMARY_UNSAFE', 'Unable to isolate background summary.'),
      );
    } catch (error) {
      throw mapError(
        error,
        'COPILOT_SUMMARY_UNSAFE',
        'Unable to isolate background summary.',
      );
    }
    if (!result || result.success !== true) {
      throw bridgeError(
        'COPILOT_SUMMARY_UNSAFE',
        'Unable to isolate background summary.',
      );
    }
  }

  function runSummaryTurn(session, prompt, { signal, timeoutMs: callTimeoutMs }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let abortListener = null;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && abortListener) {
          try {
            signal.removeEventListener('abort', abortListener);
          } catch {
            // Best-effort listener cleanup.
          }
          abortListener = null;
        }
      };
      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const abortSummary = () => {
        if (settled) return;
        settleReject(abortedError());
        if (typeof session.abort === 'function') {
          void Promise.resolve().then(() => session.abort()).catch(() => {});
        }
      };

      if (signal?.aborted) {
        abortSummary();
        return;
      }
      if (signal) {
        abortListener = abortSummary;
        signal.addEventListener('abort', abortListener, { once: true });
      }
      const timeout = Number.isSafeInteger(callTimeoutMs) && callTimeoutMs > 0
        ? callTimeoutMs
        : 60_000;
      timer = setTimeout(() => {
        abortSummary();
      }, timeout);

      Promise.resolve()
        .then(() => session.sendAndWait(prompt, timeout))
        .then(
          (message) => {
            const content = message?.data?.content;
            if (typeof content === 'string') {
              settleResolve(content);
              return;
            }
            settleReject(new Error('Summary returned no text.'));
          },
          (error) => settleReject(error),
        );
    });
  }

  function startBackgroundSummary(record, sessionHint) {
    const sessionId = record.sessionId;
    const previous = backgroundSummaries.get(sessionId) ?? Promise.resolve();
    let tracked;
    tracked = (async () => {
      await previous.catch(() => {});
      let summarySession = sessionHint ?? null;
      try {
        const store = await resolveMemoryStore();
        if (!store || typeof store.summarizeOnReset !== 'function') {
          return;
        }
        if (!summarySession) {
          await ensureClientStarted();
          summarySession = await openSession(record, { backgroundSummary: true });
          if (summarySession?.sessionId !== sessionId) {
            await disconnectBestEffort(summarySession);
            return;
          }
          await verifyCurrentModel(summarySession);
        }
        await disableToolsForSummary(summarySession);
        backgroundSessions.add(summarySession);
        await store.summarizeOnReset({
          hadConversation: true,
          summarize: (input) =>
            runSummaryTurn(summarySession, input.prompt, {
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
        });
      } catch {
        // Background memory updates are isolated from the new session.
      } finally {
        if (summarySession) {
          backgroundSessions.delete(summarySession);
          if (summarySession !== activeSession) {
            await disconnectBestEffort(summarySession);
          }
        }
      }
    })();
    const settled = tracked.finally(() => {
      if (backgroundSummaries.get(sessionId) === settled) {
        backgroundSummaries.delete(sessionId);
      }
    });
    backgroundSummaries.set(sessionId, settled);
  }

  function enqueue(task, signal) {
    if (stopped) {
      return Promise.reject(stoppedError());
    }
    if (signal?.aborted) {
      return Promise.reject(abortedError());
    }
    const run = (async () => {
      await queueTail;
      if (stopped) {
        throw stoppedError();
      }
      if (signal?.aborted) {
        throw abortedError();
      }
      return task();
    })();
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    if (!signal) {
      return run;
    }
    let abortHandler;
    const aborted = new Promise((_, reject) => {
      abortHandler = () => reject(abortedError());
      signal.addEventListener('abort', abortHandler, { once: true });
    });
    return Promise.race([run, aborted]).finally(() => {
      signal.removeEventListener('abort', abortHandler);
    });
  }

  async function ensureClientStarted() {
    if (stopped) {
      throw stoppedError();
    }
    if (!client) {
      try {
        client = deps.createClient({
          ...clientOptions,
        });
      } catch {
        throw bridgeError('COPILOT_START_FAILED', 'Unable to start Copilot CLI.');
      }
    }
    if (clientStarted) {
      return;
    }
    try {
      await withTimeout(
        Promise.resolve().then(() => client.start()),
        startTimeoutMs,
        bridgeError('COPILOT_START_TIMEOUT', 'Copilot CLI startup timed out.'),
      );
      if (stopped) {
        throw stoppedError();
      }
      clientStarted = true;
    } catch (error) {
      if (stopped) {
        throw stoppedError();
      }
      if (error instanceof CopilotBridgeError) {
        throw error;
      }
      throw bridgeError('COPILOT_START_FAILED', 'Unable to start Copilot CLI.');
    }
  }

  async function invalidateActiveSession({ abort = true } = {}) {
    if (sessionCleanupPromise) {
      return sessionCleanupPromise;
    }
    sessionCleanupPromise = (async () => {
      const session = activeSession;
      activeSession = null;
      if (!session) {
        return;
      }
      const timeoutError = new Error('session cleanup timeout');
      if (abort && typeof session.abort === 'function') {
        try {
          await withTimeout(
            Promise.resolve().then(() => session.abort()),
            CLEANUP_TIMEOUT_MS,
            timeoutError,
          );
        } catch {
          // Best-effort abort.
        }
      }
      if (typeof session.disconnect === 'function') {
        try {
          await withTimeout(
            Promise.resolve().then(() => session.disconnect()),
            CLEANUP_TIMEOUT_MS,
            timeoutError,
          );
        } catch {
          // Best-effort disconnect.
        }
      }
    })();
    try {
      await sessionCleanupPromise;
    } finally {
      sessionCleanupPromise = null;
    }
  }

  async function verifyCurrentModel(session) {
    let current;
    try {
      current = await withTimeout(
        Promise.resolve().then(() => session.rpc.model.getCurrent()),
        sessionTimeoutMs,
        modelUnavailableError(),
      );
    } catch {
      if (stopped) {
        throw stoppedError();
      }
      throw modelUnavailableError();
    }
    if (stopped) {
      throw stoppedError();
    }
    if (!isRequiredCurrentModel(current)) {
      throw modelUnavailableError();
    }
    if (classifyCopilotModelSelection(model, current) === 'mismatch') {
      throw modelMismatchError(model, current);
    }
  }

  async function loadStoredSessionRecord() {
    let record;
    try {
      record = await sessionStore.load();
    } catch (error) {
      throw mapError(
        error,
        'COPILOT_SESSION_STATE_READ_FAILED',
        'Unable to read Copilot session state.',
      );
    }
    if (record && record.workspace !== canonicalWorkspace) {
      throw bridgeError(
        'COPILOT_SESSION_STATE_INVALID',
        'Copilot session state does not match this workspace.',
      );
    }
    return record;
  }

  async function saveStoredSession(record) {
    try {
      await sessionStore.save(record);
    } catch (error) {
      throw mapError(
        error,
        'COPILOT_SESSION_STATE_WRITE_FAILED',
        'Unable to save Copilot session state.',
      );
    }
  }

  async function openSession(record, { backgroundSummary = false } = {}) {
    const timeout = bridgeError('COPILOT_SESSION_TIMEOUT', 'Copilot session setup timed out.');
    const sessionConfig = makeSessionConfig({ backgroundSummary });
    const pending = Promise.resolve().then(() => record
      ? client.resumeSession(record.sessionId, sessionConfig)
      : client.createSession(sessionConfig));
    try {
      return await withTimeout(pending, sessionTimeoutMs, timeout);
    } catch (error) {
      // 超时只结束等待。SDK 稍后若返回会话，仍要断开，避免留下未受管的连接。
      if (error === timeout) void pending.then(disconnectBestEffort, () => {});
      if (stopped) throw stoppedError();
      if (record) {
        throw mapError(error, 'COPILOT_SESSION_RESUME_FAILED', 'Unable to resume the existing Copilot session.');
      }
      throw mapError(error, 'COPILOT_SESSION_CREATE_FAILED', 'Unable to create a Copilot session.');
    }
  }

  async function verifyOpenedSession(session, expectedSessionId, create) {
    const sessionId = session?.sessionId;
    if (
      expectedSessionId !== null &&
      sessionId !== expectedSessionId
    ) {
      throw bridgeError(
        'COPILOT_SESSION_RESUME_FAILED',
        'Unexpected Copilot session.',
      );
    }
    if (!isSafeNonEmptyString(sessionId, 200)) {
      throw bridgeError(
        create ? 'COPILOT_SESSION_CREATE_FAILED' : 'COPILOT_SESSION_RESUME_FAILED',
        create
          ? 'Copilot did not return a usable session identifier.'
          : 'Copilot did not return the selected session.',
      );
    }
    await verifyCurrentModel(session);
    return sessionId;
  }

  async function ensureSession() {
    if (stopped) {
      throw stoppedError();
    }
    if (activeSession) {
      return { session: activeSession, freshSession: activeSessionFresh };
    }

    const record = await loadStoredSessionRecord();
    if (stopped) {
      throw stoppedError();
    }

    // 恢复失败不能静默新建，否则下一条私聊会丢掉上文。
    const session = await openSession(record);
    try {
      if (stopped) throw stoppedError();
      const sessionId = await verifyOpenedSession(
        session,
        record?.sessionId ?? null,
        !record,
      );
      if (!record) {
        await saveStoredSession({
          version: 1,
          sessionId,
          workspace: canonicalWorkspace,
        });
      }
      if (stopped) throw stoppedError();
      activeSession = session;
      activeSessionFresh = !record;
      if (!record) {
        createdSessionIds.add(sessionId);
        notifySessionCreated(sessionId);
      }
      resetUsageTracker();
      return { session, freshSession: activeSessionFresh };
    } catch (error) {
      await disconnectBestEffort(session);
      throw error;
    }
  }

  async function getSessionInfoInternal() {
    if (stopped) {
      throw stoppedError();
    }
    if (activeSession) {
      return sessionInfo(activeSession.sessionId, true);
    }
    const record = await loadStoredSessionRecord();
    if (!record) {
      return sessionInfo(null, false);
    }
    return sessionInfo(record.sessionId, false);
  }

  async function resumeSessionInternal(sessionId) {
    if (stopped) {
      throw stoppedError();
    }
    if (
      !isSafeNonEmptyString(sessionId, 200) ||
      hasUnsafeControl(sessionId)
    ) {
      throw bridgeError(
        'COPILOT_SESSION_ID_INVALID',
        'A valid Copilot session identifier is required.',
      );
    }
    if (activeSession?.sessionId === sessionId) {
      return sessionInfo(sessionId, true);
    }

    const pendingSummary = backgroundSummaries.get(sessionId);
    if (pendingSummary) {
      await pendingSummary.catch(() => {});
    }
    if (stopped) {
      throw stoppedError();
    }

    await ensureClientStarted();
    if (stopped) {
      throw stoppedError();
    }

    const candidate = await openSession({ sessionId });
    try {
      await verifyOpenedSession(candidate, sessionId, false);
      await saveStoredSession({
        version: 1,
        sessionId,
        workspace: canonicalWorkspace,
      });
      if (stopped) {
        throw stoppedError();
      }
      const previousSession = activeSession;
      activeSession = candidate;
      activeSessionFresh = false;
      resetUsageTracker();
      if (previousSession && previousSession !== candidate) {
        await disconnectBestEffort(previousSession);
      }
      return sessionInfo(sessionId, true);
    } catch (error) {
      await disconnectBestEffort(candidate);
      throw mapError(
        error,
        'COPILOT_SESSION_RESUME_FAILED',
        'Unable to resume the selected Copilot session.',
      );
    }
  }

  async function createNewSessionInternal() {
    if (stopped) {
      throw stoppedError();
    }

    const storedRecord = await loadStoredSessionRecord();
    if (stopped) {
      throw stoppedError();
    }
    const previousSession = activeSession;
    const previousRecord = previousSession
      ? {
          version: 1,
          sessionId: previousSession.sessionId,
          workspace: canonicalWorkspace,
        }
      : storedRecord;

    await ensureClientStarted();
    if (stopped) {
      throw stoppedError();
    }

    const candidate = await openSession(null);
    try {
      const sessionId = await verifyOpenedSession(candidate, null, true);
      await saveStoredSession({
        version: 1,
        sessionId,
        workspace: canonicalWorkspace,
      });
      if (stopped) {
        throw stoppedError();
      }
      activeSession = candidate;
      activeSessionFresh = true;
      createdSessionIds.add(sessionId);
      notifySessionCreated(sessionId);
      resetUsageTracker();

      if (
        previousRecord &&
        previousRecord.sessionId !== sessionId
      ) {
        startBackgroundSummary(
          previousRecord,
          previousSession?.sessionId === previousRecord.sessionId
            ? previousSession
            : null,
        );
      } else if (previousSession && previousSession !== candidate) {
        await disconnectBestEffort(previousSession);
      }
      return sessionInfo(sessionId, true);
    } catch (error) {
      await disconnectBestEffort(candidate);
      throw mapError(
        error,
        'COPILOT_SESSION_CREATE_FAILED',
        'Unable to create a new Copilot session.',
      );
    }
  }

  function runTurn(session, prompt, onDelta, sendFile, { signal, attachments }) {
    if (signal?.aborted) {
      return Promise.reject(abortedError());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const unsubscribes = [];
      let timer = null;
      let abortListener = null;
      let cancelPromise = null;
      let attempt = null;
      const streamedMessages = [];
      const streamedMessagesById = new Map();
      let messageOrder = 0;
      let toolBoundary = 0;
      let completedAssistantOutput = '';
      let sendAdmitted = false;
      const deferredCompletionHandlers = [];

      const removeEventListeners = () => {
        for (const unsubscribe of unsubscribes.splice(0)) {
          if (typeof unsubscribe !== 'function') {
            continue;
          }
          try {
            unsubscribe();
          } catch {
            // Listener cleanup is best effort.
          }
        }
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        removeEventListeners();
        if (signal && abortListener) {
          try {
            signal.removeEventListener('abort', abortListener);
          } catch {
            // Signal cleanup is best effort.
          }
          abortListener = null;
        }
        if (attempt && activeAttempt === attempt) {
          activeAttempt = null;
        }
      };

      const settleResolve = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };

      const settleReject = (error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };

      const createMessageRecord = (messageId) => {
        const record = {
          finalContent: '',
          messageId,
          order: messageOrder,
          progress: false,
          text: '',
        };
        messageOrder += 1;
        streamedMessages.push(record);
        if (messageId !== undefined) {
          streamedMessagesById.set(messageId, record);
        }
        return record;
      };

      const usefulStreamedOutput = () => {
        let start = toolBoundary;
        for (let index = 0; index < streamedMessages.length; index += 1) {
          if (streamedMessages[index].progress) {
            start = Math.max(start, index + 1);
          }
        }
        return streamedMessages
          .slice(start)
          .filter((record) => !record.progress)
          .map((record) =>
            record.finalContent.trim().length > 0
              ? record.finalContent
              : record.text,
          )
          .filter((value) => value.trim().length > 0)
          .join('\n\n');
      };

      const armIdleTimer = () => {
        if (settled || cancelPromise) {
          return;
        }
        if (timer) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          settleReject(
            withPartialOutput(
              bridgeError(
                'COPILOT_TIMEOUT',
                'Copilot request made no progress before timing out.',
              ),
              usefulStreamedOutput(),
            ),
          );
        }, timeoutMs);
      };

      const noteDelta = (event) => {
        if (settled || cancelPromise || !event || event.agentId) {
          return;
        }
        armIdleTimer();
        const delta = event.data?.deltaContent;
        if (typeof delta !== 'string' || delta.length === 0) {
          return;
        }
        const messageId =
          typeof event.data?.messageId === 'string' &&
          event.data.messageId.length > 0
            ? event.data.messageId
            : undefined;
        let record =
          messageId === undefined
            ? streamedMessages.findLast((entry) => entry.messageId === undefined)
            : streamedMessagesById.get(messageId);
        if (!record) {
          record = createMessageRecord(messageId);
        }
        record.text += delta;
        if (typeof onDelta === 'function') {
          try {
            onDelta(delta, { messageId: record.messageId });
          } catch {
            // UI/card callbacks must not break or leak into the model run.
          }
        }
      };

      const noteAssistantMessage = (event) => {
        if (settled || cancelPromise || !event || event.agentId) {
          return;
        }
        armIdleTimer();
        const data = event.data;
        const content =
          typeof data?.content === 'string' ? data.content : '';
        const messageId =
          typeof data?.messageId === 'string' && data.messageId.length > 0
            ? data.messageId
            : undefined;
        const hasToolRequests =
          Array.isArray(data?.toolRequests) && data.toolRequests.length > 0;
        let record =
          messageId === undefined
            ? streamedMessages.findLast((entry) => entry.messageId === undefined)
            : streamedMessagesById.get(messageId);
        if (!record && content.length > 0) {
          record = createMessageRecord(messageId);
        }
        if (record) {
          record.progress = record.progress || hasToolRequests;
          if (content.length > 0) {
            record.finalContent = content;
          }
        }
        if (!hasToolRequests && content.trim().length > 0) {
          completedAssistantOutput = usefulStreamedOutput() || content;
        }
      };

      const noteToolActivity = (isStart = false) => {
        if (settled || cancelPromise) {
          return;
        }
        if (isStart) {
          toolBoundary = streamedMessages.length;
        }
        armIdleTimer();
      };

      const rejectRunWithPartial = (error) => {
        if (settled || cancelPromise) {
          return;
        }
        if (completedAssistantOutput.trim().length > 0) {
          settleResolve(completedAssistantOutput);
          return;
        }
        const partialText = usefulStreamedOutput();
        if (isRunTimeoutError(error)) {
          settleReject(
            withPartialOutput(
              bridgeError('COPILOT_TIMEOUT', 'Copilot request timed out.'),
              partialText,
            ),
          );
          return;
        }
        settleReject(
          withPartialOutput(
            bridgeError('COPILOT_RUN_FAILED', 'Copilot request failed.'),
            partialText,
          ),
        );
      };

      const completeFromSessionEvents = () => {
        if (settled || cancelPromise) {
          return;
        }
        const content =
          completedAssistantOutput.trim().length > 0
            ? completedAssistantOutput
            : usefulStreamedOutput();
        if (content.trim().length > 0) {
          settleResolve(content);
          return;
        }
        settleReject(
          bridgeError(
            'COPILOT_EMPTY_RESPONSE',
            'Copilot returned no text response.',
          ),
        );
      };

      const whenSendAdmitted = (handler) => {
        if (sendAdmitted) {
          handler();
        } else {
          deferredCompletionHandlers.push(handler);
        }
      };

      const noteSessionIdle = (event) => {
        if (settled || cancelPromise || !event || event.agentId) {
          return;
        }
        whenSendAdmitted(() => {
          if (event.data?.mode === 'autopilot') {
            return;
          }
          if (event.data?.aborted === true) {
            rejectRunWithPartial(
              bridgeError('COPILOT_ABORTED', ABORTED_ERROR_MESSAGE),
            );
            return;
          }
          completeFromSessionEvents();
        });
      };

      const noteAutopilotStopped = (event) => {
        if (settled || cancelPromise || !event || event.agentId) {
          return;
        }
        whenSendAdmitted(() => {
          const reason = event.data?.reason;
          if (reason === 'aborted') {
            rejectRunWithPartial(
              bridgeError('COPILOT_ABORTED', ABORTED_ERROR_MESSAGE),
            );
            return;
          }
          if (reason === 'error') {
            rejectRunWithPartial(
              bridgeError('COPILOT_RUN_FAILED', 'Copilot request failed.'),
            );
            return;
          }
          completeFromSessionEvents();
        });
      };

      const noteSessionError = (event) => {
        if (settled || cancelPromise || !event || event.agentId) {
          return;
        }
        whenSendAdmitted(() => {
          rejectRunWithPartial(
            bridgeError('COPILOT_RUN_FAILED', 'Copilot request failed.'),
          );
        });
      };

      const requestCancel = (code, message) => {
        if (settled) {
          return cancelPromise ?? Promise.resolve();
        }
        if (cancelPromise) {
          return cancelPromise;
        }
        const cancellation = bridgeError(code, message);
        removeEventListeners();
        cancelPromise = (async () => {
          if (code !== 'COPILOT_STOPPED') {
            let aborted = false;
            if (typeof session.abort === 'function') {
              try {
                await withTimeout(
                  Promise.resolve().then(() => session.abort()),
                  stopTimeoutMs,
                  new Error('session abort timeout'),
                );
                aborted = true;
              } catch {
                aborted = false;
              }
            }
            if (!aborted) {
              await invalidateActiveSession({ abort: true }).catch(() => {});
            }
          }
          settleReject(cancellation);
        })();
        return cancelPromise;
      };

      attempt = {
        sessionId: session.sessionId,
        sendFile:
          typeof sendFile === 'function'
            ? async (...args) => {
                const result = await sendFile(...args);
                if (!settled && !cancelPromise) {
                  armIdleTimer();
                }
                return result;
              }
            : sendFile,
        cancel(code = 'COPILOT_STOPPED', message = 'Copilot request was stopped.') {
          return requestCancel(code, message);
        },
      };
      activeAttempt = attempt;

      try {
        for (const [type, handler] of [
          ['assistant.message_delta', noteDelta],
          ['assistant.message', noteAssistantMessage],
          ['tool.execution_start', () => noteToolActivity(true)],
          ['tool.execution_progress', () => noteToolActivity()],
          ['tool.execution_complete', () => noteToolActivity()],
          ['session.idle', noteSessionIdle],
          ['session.autopilot_stopped', noteAutopilotStopped],
          ['session.error', noteSessionError],
        ]) {
          const unsubscribe = session.on(type, handler);
          if (typeof unsubscribe === 'function') {
            unsubscribes.push(unsubscribe);
          }
        }
      } catch {
        settleReject(
          bridgeError(
            'COPILOT_RUN_FAILED',
            'Unable to subscribe to Copilot streaming events.',
          ),
        );
        return;
      }

      if (signal) {
        abortListener = () => {
          void requestCancel('COPILOT_ABORTED', ABORTED_ERROR_MESSAGE);
        };
        signal.addEventListener('abort', abortListener, { once: true });
        if (signal.aborted) {
          abortListener();
          return;
        }
      }

      armIdleTimer();

      const sendOptions = { prompt };
      if (attachments.length > 0) {
        sendOptions.attachments = attachments;
      }
      if (typeof session.send === 'function') {
        Promise.resolve()
          .then(() => session.send(sendOptions))
          .then(
            () => {
              if (settled || cancelPromise) {
                return;
              }
              sendAdmitted = true;
              for (const handler of deferredCompletionHandlers.splice(0)) {
                try {
                  handler();
                } catch {
                  // Completion handlers must not break event dispatch.
                }
              }
              armIdleTimer();
            },
            (error) => rejectRunWithPartial(error),
          );
      } else {
        // Compatibility for non-SDK test doubles. Real SDK sessions use send()
        // above so a long-running turn has no fixed six-hour hard deadline.
        Promise.resolve()
          .then(() => session.sendAndWait(sendOptions, Number.MAX_SAFE_INTEGER))
          .then(
            (message) => {
              if (settled || cancelPromise) {
                return;
              }
              const content = message?.data?.content;
              if (typeof content === 'string' && content.trim().length > 0) {
                settleResolve(content);
                return;
              }
              completeFromSessionEvents();
            },
            (error) => rejectRunWithPartial(error),
          );
      }
    });
  }

  async function runAsk(prompt, onDelta, sendFile, signal) {
    if (prompt.trim() === '/new') {
      await createNewSessionInternal();
      return {
        text: NEW_SESSION_REPLY,
        usage: unavailableUsage('not-applicable'),
      };
    }

    let usageTurn = null;
    try {
      await ensureClientStarted();
      if (signal?.aborted) {
        throw abortedError();
      }
      if (signal?.aborted) {
        throw abortedError();
      }
      const opened = await ensureSession();
      if (signal?.aborted) {
        throw abortedError();
      }
      const attachments = await resolveNativeAttachments(
        canonicalFileWorkspace,
        deps.resolveWorkspacePath,
        prompt,
      );
      const memoryInjection = await readMemoryInjection();
      if (signal?.aborted) {
        throw abortedError();
      }
      const modelPrompt = memoryInjection
        ? `${memoryInjection}\n\n${prompt}`
        : prompt;
      usageTurn = await beginUsageTurn(opened.session, opened.freshSession);
      activeSessionFresh = false;
      const text = await runTurn(
        opened.session,
        modelPrompt,
        onDelta,
        sendFile,
        { signal, attachments },
      );
      const usage = await finishUsageTurn(usageTurn);
      return { text, usage };
    } catch (error) {
      const usage = await finishUsageTurn(usageTurn);
      const safeError = mapError(
        error,
        'COPILOT_RUN_FAILED',
        'Copilot request failed.',
      );
      attachUsageToError(safeError, usage);
      if (
        [
          'COPILOT_TIMEOUT',
          'COPILOT_STOPPED',
          'COPILOT_RUN_FAILED',
          'COPILOT_SEND_FAILED',
          'COPILOT_EMPTY_RESPONSE',
        ].includes(safeError.code)
      ) {
        await invalidateActiveSession({ abort: true });
      }
      throw safeError;
    }
  }

  function ask(prompt, onDelta, sendFile, options) {
    if (
      typeof prompt !== 'string' ||
      prompt.length === 0 ||
      prompt.length > 1024 * 1024 ||
      hasUnsafeControl(prompt.replace(/[\n\r\t]/gu, ''))
      || prompt.trim().length === 0
    ) {
      return Promise.reject(
        bridgeError('COPILOT_PROMPT_INVALID', 'A non-empty prompt string is required.'),
      );
    }
    let normalized;
    try {
      normalized = normalizeAskOptions(onDelta, sendFile, options);
    } catch (error) {
      return Promise.reject(error);
    }
    const { signal } = normalized;
    if (
      (normalized.onDelta !== undefined &&
        typeof normalized.onDelta !== 'function') ||
      (normalized.sendFile !== undefined &&
        typeof normalized.sendFile !== 'function')
    ) {
      return Promise.reject(
        bridgeError('COPILOT_CALLBACK_INVALID', 'onDelta must be a function.'),
      );
    }
    if (signal !== undefined && !isAbortSignal(signal)) {
      return Promise.reject(
        bridgeError(
          'COPILOT_SIGNAL_INVALID',
          'signal must be an AbortSignal.',
        ),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(abortedError());
    }
    pendingAskCount += 1;
    return enqueue(
      () => runAsk(
        prompt,
        normalized.onDelta,
        normalized.sendFile,
        signal,
      ),
      signal,
    ).finally(() => {
      pendingAskCount = Math.max(0, pendingAskCount - 1);
    });
  }

  function createNewSession() {
    return enqueue(() => createNewSessionInternal());
  }

  function reset() {
    return createNewSession();
  }

  function resumeSession(sessionId) {
    if (activeAttempt || pendingAskCount > 0) {
      return Promise.reject(
        bridgeError(
          'COPILOT_TURN_BUSY',
          'A Copilot turn is still running.',
        ),
      );
    }
    return enqueue(() => resumeSessionInternal(sessionId));
  }

  function getSessionInfo() {
    return getSessionInfoInternal();
  }

  async function getCurrentSessionId() {
    return (await getSessionInfoInternal()).sessionId;
  }

  function stop() {
    if (stopPromise) {
      return stopPromise;
    }
    stopped = true;
    stopPromise = (async () => {
      if (activeAttempt) {
        activeAttempt.cancel(
          'COPILOT_STOPPED',
          'Copilot adapter has been stopped.',
        );
      }
      for (const session of backgroundSessions) {
        if (typeof session?.abort === 'function') {
          void Promise.resolve().then(() => session.abort()).catch(() => {});
        }
      }
      try {
        await withTimeout(
          queueTail,
          stopTimeoutMs,
          new Error('queue stop timeout'),
        );
      } catch {
        // Continue with forced client cleanup.
      }
      try {
        await withTimeout(
          Promise.allSettled([...backgroundSummaries.values()]),
          stopTimeoutMs,
          new Error('background summary stop timeout'),
        );
      } catch {
        // Summary cleanup is best effort during shutdown.
      }
      resetUsageTracker();
      await invalidateActiveSession({ abort: true });
      await stopClientSafely(client, stopTimeoutMs);
      client = null;
      clientStarted = false;
    })();
    return stopPromise;
  }

  return {
    ask,
    reset,
    createNewSession,
    resumeSession,
    getCurrentSessionId,
    getSessionInfo,
    stop,
  };
}
