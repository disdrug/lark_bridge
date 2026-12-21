import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  COPILOT_TOOL_NAMES,
  COPILOT_TOOL_NAME_SET,
  createWorkspaceTools,
} from './copilot-tools.js';

export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_AUTH_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_STOP_TIMEOUT_MS = 5 * 1000;
const CLEANUP_TIMEOUT_MS = 2 * 1000;
const SESSION_SETUP_TIMEOUT_MS = 30 * 1000;
const MAX_SESSION_STATE_BYTES = 4096;
const EXPECTED_PROTOCOL_VERSION = 4;
const NEW_SESSION_REPLY = 'Started a new Copilot session.';
const PERMISSION_REJECTION = 'This operation is not allowed by LarkBridge.';
const COPILOT_MODEL_ID = 'claude-sonnet-5.5';
const COPILOT_CONTEXT_TIER = 'default';
const COPILOT_REASONING_EFFORT = 'high';
const COPILOT_DEFAULT_PROMPT_TOKEN_BUDGET = 200_000;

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
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'PROGRAMFILES',
  'ProgramFiles',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'USERNAME',
  'USERDOMAIN',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'SystemDrive',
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

function isRequiredCopilotModel(model) {
  if (!model || typeof model !== 'object') {
    return false;
  }
  const supports = model.capabilities?.supports;
  const supportedContextTiers = model.supportedContextTiers;
  return (
    model.id === COPILOT_MODEL_ID &&
    supports?.toolCalls === true &&
    supports?.reasoningEffort === true &&
    Array.isArray(model.supportedReasoningEfforts) &&
    model.supportedReasoningEfforts.includes(COPILOT_REASONING_EFFORT) &&
    (!Array.isArray(supportedContextTiers) ||
      supportedContextTiers.includes(COPILOT_CONTEXT_TIER)) &&
    model.billing?.tokenPrices?.maxPromptTokens ===
      COPILOT_DEFAULT_PROMPT_TOKEN_BUDGET
  );
}

function isRequiredCurrentModel(model) {
  return (
    model &&
    typeof model === 'object' &&
    model.modelId === COPILOT_MODEL_ID &&
    model.reasoningEffort === COPILOT_REASONING_EFFORT &&
    model.contextTier === COPILOT_CONTEXT_TIER
  );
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

  return {
    appIdHash: hashAppId(config.appId),
    workspace: path.resolve(config.workspace),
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
        content = await fsApi.readFile(statePath, 'utf8');
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'ENOENT') {
          return null;
        }
        throw bridgeError(
          'COPILOT_SESSION_STATE_READ_FAILED',
          'Unable to read Copilot session state.',
        );
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_SESSION_STATE_BYTES) {
        throw bridgeError('COPILOT_SESSION_STATE_INVALID', 'Copilot session state is invalid.');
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
      try {
        await fsApi.mkdir(stateDirectory, { recursive: true, mode: 0o700 });
        if (typeof fsApi.chmod === 'function') {
          await fsApi.chmod(stateDirectory, 0o700).catch(() => {});
        }
        const tempPath = path.join(
          stateDirectory,
          `session-${appIdHash}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
        );
        try {
          await fsApi.writeFile(
            tempPath,
            JSON.stringify(valid),
            { encoding: 'utf8', mode: 0o600, flag: 'wx' },
          );
          await fsApi.rename(tempPath, statePath);
        } catch {
          await fsApi.unlink(tempPath).catch(() => {});
          throw new Error('state write failed');
        }
      } catch {
        throw bridgeError(
          'COPILOT_SESSION_STATE_WRITE_FAILED',
          'Unable to save Copilot session state.',
        );
      }
    },

    async clear() {
      try {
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

  const { appIdHash, workspace, copilotPath } = validateAdapterConfig(config);

  try {
    await deps.verifyExecutable(copilotPath);
  } catch {
    throw bridgeError(
      'COPILOT_CLI_UNAVAILABLE',
      'Copilot CLI executable is unavailable.',
    );
  }

  let canonicalWorkspace;
  try {
    canonicalWorkspace = await deps.resolveWorkspaceRoot(workspace);
  } catch {
    throw bridgeError('COPILOT_WORKSPACE_INVALID', 'Copilot workspace is invalid.');
  }
  if (
    typeof canonicalWorkspace !== 'string' ||
    !path.isAbsolute(canonicalWorkspace)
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
  const toolDefinitions = createWorkspaceTools({
    workspace: canonicalWorkspace,
    resolveWorkspacePath: deps.resolveWorkspacePath,
    fsApi: deps.fsApi,
    limits: deps.toolLimits,
  });
  const tools = toolDefinitions.map((tool) =>
    deps.defineTool(tool.name, {
      description: tool.description,
      parameters: tool.parameters,
      handler: tool.handler,
      defer: 'never',
      ...(tool.idempotent ? { idempotent: true } : {}),
    }),
  );

  const availableTools = new deps.ToolSet();
  for (const name of COPILOT_TOOL_NAMES) {
    availableTools.addCustom(name);
  }
  const excludedTools = new deps.ToolSet();
  excludedTools.addBuiltIn('*');
  excludedTools.addMcp('*');

  const onPermissionRequest = (request) => {
    if (!request || typeof request !== 'object') {
      return { kind: 'reject', feedback: PERMISSION_REJECTION };
    }
    if (request.managedApprovalRequired === true) {
      return { kind: 'user-not-available' };
    }
    if (
      request.kind === 'custom-tool' &&
      COPILOT_TOOL_NAME_SET.has(request.toolName)
    ) {
      return { kind: 'approve-once' };
    }
    return { kind: 'reject', feedback: PERMISSION_REJECTION };
  };

  const makeSessionConfig = () => ({
    model: COPILOT_MODEL_ID,
    workingDirectory: canonicalWorkspace,
    inference: {
      allowMultipleToolCalls: false,
      reasoningEffort: COPILOT_REASONING_EFFORT,
      contextTier: COPILOT_CONTEXT_TIER,
    },
    tools: {
      definitions: tools,
      availableTools,
      excludedTools,
    },
    permissions: {
      mode: 'manual',
      onRequest: onPermissionRequest,
    },
    events: {
      streaming: true,
      includeSubAgentStreamingEvents: false,
    },
    agents: {
      definitions: [],
      includedBuiltinAgents: [],
    },
    skills: {
      enabled: false,
      directories: [],
      includedBuiltinSkills: [],
    },
    mcp: {
      servers: {},
      oauthTokenStorage: 'in-memory',
    },
    instructions: {
      skipCustomInstructions: true,
      onDemandDiscovery: false,
      directories: [],
    },
    filesystem: {
      additionalDirectories: [],
    },
    hooks: {
      directories: [],
      enableRepositoryHooks: false,
      enableHostHooks: false,
    },
    plugins: {
      directories: [],
    },
    git: {
      coauthorEnabled: false,
      enableHostGitOperations: false,
    },
    state: {
      enableCrossSessionStore: false,
      memory: { enabled: false },
      skipEmbeddingRetrieval: true,
      embeddingCacheStorage: 'in-memory',
    },
    github: {
      telemetryEnabled: false,
      interactiveUser: false,
    },
    experiments: {
      enableExperimentalMode: false,
    },
    enableConfigDiscovery: false,
  });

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
  let activeAttempt = null;
  let sessionCleanupPromise = null;
  let modelValidationPromise = null;
  let queueTail = Promise.resolve();
  let stopped = false;
  let stopPromise = null;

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

  function enqueue(task) {
    if (stopped) {
      return Promise.reject(stoppedError());
    }
    const run = (async () => {
      await queueTail;
      if (stopped) {
        throw stoppedError();
      }
      return task();
    })();
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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

    if (record) {
      if (record.workspace !== canonicalWorkspace) {
        throw bridgeError(
          'COPILOT_SESSION_STATE_INVALID',
          'Copilot session state does not match this workspace.',
        );
      }
      let resumed;
      try {
        resumed = await withTimeout(
          Promise.resolve().then(() =>
            client.resumeSession(record.sessionId, makeSessionConfig()),
          ),
          sessionTimeoutMs,
          bridgeError('COPILOT_SESSION_TIMEOUT', 'Copilot session resume timed out.'),
        );
      } catch (error) {
        if (stopped) {
          throw stoppedError();
        }
        if (error instanceof CopilotBridgeError) {
          throw error;
        }
        throw bridgeError(
          'COPILOT_SESSION_RESUME_FAILED',
          'Unable to resume the existing Copilot session.',
        );
      }
      if (stopped) {
        await disconnectBestEffort(resumed);
        throw stoppedError();
      }
      try {
        await verifyCurrentModel(resumed);
      } catch (error) {
        await disconnectBestEffort(resumed);
        throw error;
      }
      activeSession = resumed;
      return resumed;
    }

    let created;
    try {
      created = await withTimeout(
        Promise.resolve().then(() =>
          client.createSession(makeSessionConfig()),
        ),
        sessionTimeoutMs,
        bridgeError('COPILOT_SESSION_TIMEOUT', 'Copilot session creation timed out.'),
      );
    } catch (error) {
      if (stopped) {
        throw stoppedError();
      }
      if (error instanceof CopilotBridgeError) {
        throw error;
      }
      throw bridgeError(
        'COPILOT_SESSION_CREATE_FAILED',
        'Unable to create a Copilot session.',
      );
    }
    if (stopped) {
      await disconnectBestEffort(created);
      throw stoppedError();
    }
    try {
      await verifyCurrentModel(created);
    } catch (error) {
      await disconnectBestEffort(created);
      throw error;
    }

    const sessionId = created && created.sessionId;
    if (!isSafeNonEmptyString(sessionId, 200)) {
      await disconnectBestEffort(created);
      throw bridgeError(
        'COPILOT_SESSION_CREATE_FAILED',
        'Copilot did not return a usable session identifier.',
      );
    }

    try {
      await sessionStore.save({
        version: 1,
        sessionId,
        workspace: canonicalWorkspace,
      });
    } catch (error) {
      await disconnectBestEffort(created);
      throw mapError(
        error,
        'COPILOT_SESSION_STATE_WRITE_FAILED',
        'Unable to save Copilot session state.',
      );
    }
    if (stopped) {
      await disconnectBestEffort(created);
      throw stoppedError();
    }

    activeSession = created;
    return created;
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

  function runTurn(session, prompt, onDelta) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let unsubscribe = null;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof unsubscribe === 'function') {
          try {
            unsubscribe();
          } catch {
            // Listener cleanup is best effort.
          }
          unsubscribe = null;
        }
        if (activeAttempt === attempt) {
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

      const attempt = {
        cancel(code = 'COPILOT_STOPPED', message = 'Copilot request was stopped.') {
          settleReject(bridgeError(code, message));
        },
      };
      activeAttempt = attempt;

      try {
        unsubscribe = session.on('assistant.message_delta', (event) => {
          if (settled || !event || event.agentId) {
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

      timer = setTimeout(() => {
        settleReject(
          bridgeError('COPILOT_TIMEOUT', 'Copilot request timed out.'),
        );
      }, timeoutMs);

      Promise.resolve()
        .then(() => session.sendAndWait({ prompt }, timeoutMs + 1000))
        .then(
          (message) => {
            if (settled) {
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
            settleReject(
              bridgeError('COPILOT_RUN_FAILED', 'Copilot request failed.'),
            );
          },
        );
    });
  }

  async function runAsk(prompt, onDelta) {
    if (prompt.trim() === '/new') {
      await resetInternal();
      return NEW_SESSION_REPLY;
    }

    try {
      await ensureClientStarted();
      await ensureModelAvailable();
      const session = await ensureSession();
      return await runTurn(session, prompt, onDelta);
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
          'COPILOT_ABORTED',
          'COPILOT_SEND_FAILED',
          'COPILOT_EMPTY_RESPONSE',
        ].includes(safeError.code)
      ) {
        await invalidateActiveSession({ abort: true });
      }
      throw safeError;
    }
  }

  function ask(prompt, onDelta) {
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
    if (onDelta !== undefined && typeof onDelta !== 'function') {
      return Promise.reject(
        bridgeError('COPILOT_CALLBACK_INVALID', 'onDelta must be a function.'),
      );
    }
    return enqueue(() => runAsk(prompt, onDelta));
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
