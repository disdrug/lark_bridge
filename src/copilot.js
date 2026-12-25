import { constants as fsConstants } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CopilotClient,
  RuntimeConnection,
  ToolSet,
  defineTool,
} from '@microsoft/copilot-sdk';

import {
  CopilotBridgeError,
  checkCopilotAuthWithDeps,
  createCopilotAdapter,
} from './copilot-core.js';
import { resolveWorkspacePath } from './files.js';

const SDK_PROTOCOL_VERSION = 4;
const AUTH_TEMP_PREFIX = 'larkbridge-copilot-auth-';

async function verifyCopilotExecutable(copilotPath) {
  if (
    typeof copilotPath !== 'string' ||
    !path.isAbsolute(copilotPath) ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(copilotPath)
  ) {
    throw new CopilotBridgeError(
      'COPILOT_CLI_PATH_INVALID',
      'Copilot CLI path must be absolute.',
    );
  }

  try {
    const stats = await fs.stat(copilotPath);
    if (!stats.isFile()) throw new Error('not a regular file');
    await fs.access(copilotPath, fsConstants.X_OK);
  } catch {
    throw new CopilotBridgeError(
      'COPILOT_CLI_UNAVAILABLE',
      'Copilot CLI executable is unavailable.',
    );
  }
}

async function makeAuthTempDirectory() {
  return fs.mkdtemp(path.join(os.tmpdir(), AUTH_TEMP_PREFIX));
}

async function removeAuthTempDirectory(directory) {
  const resolvedDirectory = path.resolve(directory);
  const resolvedTempRoot = path.resolve(os.tmpdir());
  if (
    path.dirname(resolvedDirectory) !== resolvedTempRoot ||
    !path.basename(resolvedDirectory).startsWith(AUTH_TEMP_PREFIX)
  ) {
    throw new Error('invalid temporary directory');
  }
  await fs.rm(resolvedDirectory, { recursive: true, force: true });
}

export async function checkCopilotAuth(copilotPath) {
  return checkCopilotAuthWithDeps(copilotPath, {
    verifyExecutable: verifyCopilotExecutable,
    createClient: (options) => new CopilotClient(options),
    makeRuntimeConnection: (options) =>
      RuntimeConnection.forSpawnedStdio(options),
    makeTempDirectory: makeAuthTempDirectory,
    removeDirectory: removeAuthTempDirectory,
    sourceEnv: process.env,
    expectedProtocolVersion: SDK_PROTOCOL_VERSION,
  });
}

export async function createCopilot(config, options = {}) {
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options)
  ) {
    throw new CopilotBridgeError(
      'COPILOT_CONFIG_INVALID',
      'Copilot options are invalid.',
    );
  }
  let stateDirectory;
  if (options.stateDirectory !== undefined) {
    if (
      typeof options.stateDirectory !== 'string' ||
      !path.isAbsolute(options.stateDirectory)
    ) {
      throw new CopilotBridgeError(
        'COPILOT_RUNTIME_DIRECTORY_FAILED',
        'Copilot state directory must be absolute.',
      );
    }
    stateDirectory = options.stateDirectory;
  }

  const adapterDeps = {
    verifyExecutable: verifyCopilotExecutable,
    createClient: (clientOptions) => new CopilotClient(clientOptions),
    makeRuntimeConnection: (connectionOptions) =>
      RuntimeConnection.forSpawnedStdio(connectionOptions),
    defineTool,
    ToolSet,
    resolveWorkspacePath,
    resolveWorkspaceRoot: (workspace) =>
      resolveWorkspacePath(workspace, '.', { allowDirectory: true }),
    stateDirectory,
    sourceEnv: process.env,
  };
  for (const key of [
    'memoryStore',
    'getMemoryStore',
    'usageTracker',
    'onSessionCreated',
    'sessionStore',
    'extraTools',
    'groupBotRestricted',
    'documentApi',
  ]) {
    if (Object.hasOwn(options, key)) {
      adapterDeps[key] = options[key];
    }
  }
  return createCopilotAdapter(config, adapterDeps);
}
