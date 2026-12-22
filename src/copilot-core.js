import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createSessionConfigFactory,
  isRequiredCopilotModel,
  isRequiredCurrentModel,
} from './copilot-policy.js';
import { MAX_FILE_BYTES, isSendPath } from './files.js';
import { checkStateDirectory, readSmallFile, writePrivateJson } from './private-files.js';

export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_AUTH_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_STOP_TIMEOUT_MS = 5 * 1000;
const CLEANUP_TIMEOUT_MS = 2 * 1000;
const SESSION_SETUP_TIMEOUT_MS = 30 * 1000;
const MAX_SESSION_STATE_BYTES = 4096;
const EXPECTED_PROTOCOL_VERSION = 4;
const NEW_SESSION_REPLY = '已新开对话，上下文已清空';
const MAX_NATIVE_ATTACHMENTS = 5;
const BRIDGE_MESSAGE_TYPES = new Set(['text', 'image', 'file', 'post']);
const INBOX_MESSAGE_DIRECTORY = /^msg-[A-Za-z0-9._-]{1,64}$/u;
const ABORTED_ERROR_MESSAGE = 'Copilot request was cancelled.';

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

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function pathsOverlap(left, right) {
  return isInside(left, right) || isInside(right, left);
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
      lexicalSegments[0] !== 'inbox' ||
      !INBOX_MESSAGE_DIRECTORY.test(lexicalSegments[1]) ||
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
      nativeSegments[0] !== 'inbox' ||
      !INBOX_MESSAGE_DIRECTORY.test(nativeSegments[1])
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
      info.size > MAX_FILE_BYTES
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
  const normalizedWorkspace = path.resolve(workspace);
  const normalizedState = path.resolve(stateDirectory);
  if (pathsOverlap(normalizedWorkspace, normalizedState)) {
    throw bridgeError(
      'COPILOT_RUNTIME_OVERLAP',
      'Copilot bridge state must not overlap the workspace.',
    );
  }
  return normalizedState;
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
    config.allowedOpenIds.length !== 1 ||
    !isSafeNonEmptyString(config.allowedOpenIds[0], 256)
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
  const workspace = path.resolve(config.workspace);

  return {
    appIdHash: hashAppId(config.appId),
    workspace,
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

async function assertWorkspaceOutsideCopilotHome(canonicalWorkspace) {
  const copilotHome = path.join(os.homedir(), '.copilot');
  let canonicalCopilotHome;
  try {
    canonicalCopilotHome = await canonicalizeProspectivePath(copilotHome);
  } catch {
    throw bridgeError(
      'COPILOT_WORKSPACE_INVALID',
      'Unable to validate the Copilot home directory.',
    );
  }
  if (pathsOverlap(canonicalWorkspace, canonicalCopilotHome)) {
    throw bridgeError(
      'COPILOT_WORKSPACE_INVALID',
      'Copilot workspace must not overlap the Copilot home directory.',
    );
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
    typeof deps.resolveWorkspaceRoot !== 'function'
  ) {
    throw new TypeError('Invalid Copilot adapter dependencies');
  }

  const {
    appIdHash,
    workspace: fileWorkspace,
    workingDirectory,
    copilotPath,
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
    (fileRootRelative.length === 0 ||
      fileRootRelative === '..' ||
      fileRootRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(fileRootRelative))
  ) {
    throw bridgeError('COPILOT_WORKSPACE_INVALID', 'Copilot workspace is invalid.');
  }
  await assertWorkspaceOutsideCopilotHome(canonicalWorkspace);

  let stateDirectory = path.resolve(
    deps.stateDirectory ??
      resolveCopilotStateDirectory(canonicalWorkspace, deps),
  );
  if (pathsOverlap(canonicalWorkspace, stateDirectory)) {
    throw bridgeError(
      'COPILOT_RUNTIME_OVERLAP',
      'Copilot bridge state must not overlap the workspace.',
    );
  }
  try {
    stateDirectory = await canonicalizeProspectivePath(stateDirectory);
  } catch {
    throw bridgeError(
      'COPILOT_RUNTIME_DIRECTORY_FAILED',
      'Unable to prepare Copilot bridge state directory.',
    );
  }
  if (pathsOverlap(canonicalWorkspace, stateDirectory)) {
    throw bridgeError(
      'COPILOT_RUNTIME_OVERLAP',
      'Copilot bridge state must not overlap the workspace.',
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
  let sessionCleanupPromise = null;
  let modelValidationPromise = null;
  let queueTail = Promise.resolve();
  let stopped = false;
  let stopPromise = null;

  let activeAttempt = null;
  const createBaseSessionConfig = createSessionConfigFactory(
    canonicalFileWorkspace,
    deps,
    () => stopped ? null : activeAttempt,
  );
  const makeSessionConfig = () => ({
    ...createBaseSessionConfig(),
    workingDirectory: canonicalWorkspace,
  });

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

  function ensureModelAvailable() {
    if (stopped) {
      return Promise.reject(stoppedError());
    }
    if (!modelValidationPromise) {
      modelValidationPromise = (async () => {
        let models;
        try {
          models = await withTimeout(
            Promise.resolve().then(() => client.listModels()),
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
        if (
          !Array.isArray(models) ||
          !models.some((model) => isRequiredCopilotModel(model))
        ) {
          throw modelUnavailableError();
        }
      })();
    }
    return modelValidationPromise;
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
  }

  async function ensureSession() {
    if (stopped) {
      throw stoppedError();
    }
    if (activeSession) {
      return activeSession;
    }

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
    if (stopped) {
      throw stoppedError();
    }

    if (record && record.workspace !== canonicalWorkspace) {
      throw bridgeError(
        'COPILOT_SESSION_STATE_INVALID',
        'Copilot session state does not match this workspace.',
      );
    }

    // 恢复失败不能静默新建，否则下一条私聊会丢掉上文。
    const session = await openSession(record);
    try {
      if (stopped) throw stoppedError();
      const sessionId = session?.sessionId;
      if (record && sessionId !== record.sessionId) {
        throw bridgeError('COPILOT_SESSION_RESUME_FAILED', 'Unexpected Copilot session.');
      }
      if (!isSafeNonEmptyString(sessionId, 200)) {
        throw bridgeError(
          'COPILOT_SESSION_CREATE_FAILED',
          'Copilot did not return a usable session identifier.',
        );
      }
      await verifyCurrentModel(session);
      if (!record) {
        try {
          await sessionStore.save({ version: 1, sessionId, workspace: canonicalWorkspace });
        } catch (error) {
          throw mapError(
            error,
            'COPILOT_SESSION_STATE_WRITE_FAILED',
            'Unable to save Copilot session state.',
          );
        }
      }
      if (stopped) throw stoppedError();
      activeSession = session;
      return session;
    } catch (error) {
      await disconnectBestEffort(session);
      throw error;
    }
  }

  async function openSession(record) {
    const timeout = bridgeError('COPILOT_SESSION_TIMEOUT', 'Copilot session setup timed out.');
    const pending = Promise.resolve().then(() => record
      ? client.resumeSession(record.sessionId, makeSessionConfig())
      : client.createSession(makeSessionConfig()));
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

  async function clearStoredSession() {
    try {
      await sessionStore.clear();
    } catch (error) {
      throw mapError(
        error,
        'COPILOT_SESSION_STATE_CLEAR_FAILED',
        'Unable to clear Copilot session state.',
      );
    }
  }

  async function resetInternal() {
    await invalidateActiveSession({ abort: false });
    await clearStoredSession();
  }

  function runTurn(session, prompt, onDelta, sendFile, { signal, attachments }) {
    if (signal?.aborted) {
      return Promise.reject(abortedError());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let unsubscribe = null;
      let timer = null;
      let abortListener = null;
      let cancelPromise = null;
      let attempt = null;

      const removeDeltaListener = () => {
        if (typeof unsubscribe === 'function') {
          try {
            unsubscribe();
          } catch {
            // Listener cleanup is best effort.
          }
          unsubscribe = null;
        }
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        removeDeltaListener();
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

      const requestCancel = (code, message) => {
        if (settled) {
          return cancelPromise ?? Promise.resolve();
        }
        if (cancelPromise) {
          return cancelPromise;
        }
        const cancellation = bridgeError(code, message);
        removeDeltaListener();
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
        sendFile,
        cancel(code = 'COPILOT_STOPPED', message = 'Copilot request was stopped.') {
          return requestCancel(code, message);
        },
      };
      activeAttempt = attempt;

      try {
        unsubscribe = session.on('assistant.message_delta', (event) => {
          if (settled || cancelPromise || !event || event.agentId) {
            return;
          }
          const delta = event.data?.deltaContent;
          if (
            typeof delta === 'string' &&
            delta.length > 0 &&
            typeof onDelta === 'function'
          ) {
            try {
              onDelta(delta);
            } catch {
              // UI/card callbacks must not break or leak into the model run.
            }
          }
        });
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

      timer = setTimeout(() => {
        settleReject(
          bridgeError('COPILOT_TIMEOUT', 'Copilot request timed out.'),
        );
      }, timeoutMs);

      const sendOptions = { prompt };
      if (attachments.length > 0) {
        sendOptions.attachments = attachments;
      }

      Promise.resolve()
        .then(() => session.sendAndWait(sendOptions, timeoutMs + 1000))
        .then(
          (message) => {
            if (settled || cancelPromise) {
              return;
            }
            const content = message?.data?.content;
            if (typeof content !== 'string' || content.length === 0) {
              settleReject(
                bridgeError(
                  'COPILOT_EMPTY_RESPONSE',
                  'Copilot returned no text response.',
                ),
              );
              return;
            }
            settleResolve(content);
          },
          () => {
            if (settled || cancelPromise) {
              return;
            }
            settleReject(
              bridgeError('COPILOT_RUN_FAILED', 'Copilot request failed.'),
            );
          },
        );
    });
  }

  async function runAsk(prompt, onDelta, sendFile, signal) {
    if (prompt.trim() === '/new') {
      await resetInternal();
      return NEW_SESSION_REPLY;
    }

    try {
      await ensureClientStarted();
      if (signal?.aborted) {
        throw abortedError();
      }
      await ensureModelAvailable();
      if (signal?.aborted) {
        throw abortedError();
      }
      const session = await ensureSession();
      if (signal?.aborted) {
        throw abortedError();
      }
      const attachments = await resolveNativeAttachments(
        canonicalFileWorkspace,
        deps.resolveWorkspacePath,
        prompt,
      );
      if (signal?.aborted) {
        throw abortedError();
      }
      return await runTurn(session, prompt, onDelta, sendFile, {
        signal,
        attachments,
      });
    } catch (error) {
      const safeError = mapError(
        error,
        'COPILOT_RUN_FAILED',
        'Copilot request failed.',
      );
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
    return enqueue(
      () => runAsk(
        prompt,
        normalized.onDelta,
        normalized.sendFile,
        signal,
      ),
      signal,
    );
  }

  function reset() {
    return enqueue(() => resetInternal());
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
      try {
        await withTimeout(
          queueTail,
          stopTimeoutMs,
          new Error('queue stop timeout'),
        );
      } catch {
        // Continue with forced client cleanup.
      }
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
    stop,
  };
}
