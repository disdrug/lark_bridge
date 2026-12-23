import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  classifyMessage,
  inspectMessageIdentity,
  isValidOwnerOpenId,
} from './bridge-events.js';
import { readSmallFile } from './private-files.js';

const OWNER_BINDINGS_DIRECTORY = 'owner-bindings';
const BINDING_FILENAME = 'binding.json';
const DEFAULT_MAX_CONTENT_CHARS = 256 * 1024;
const MAX_BINDING_BYTES = 4 * 1024;
const MAX_FIELD_LENGTH = 4096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export class OwnerBindingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OwnerBindingError';
    this.code = code;
  }
}

function fixedError(code, message) {
  return new OwnerBindingError(code, message);
}

function validateAppId(appId) {
  if (
    typeof appId !== 'string' ||
    appId.length === 0 ||
    appId.length > MAX_FIELD_LENGTH ||
    appId.trim() !== appId ||
    /\s/.test(appId) ||
    CONTROL_CHAR_PATTERN.test(appId)
  ) {
    throw fixedError(
      'OWNER_BINDING_CONFIG_INVALID',
      'owner binding configuration is invalid',
    );
  }
  return appId;
}

function validateStateDirectory(stateDirectory, pathImpl) {
  if (
    typeof stateDirectory !== 'string' ||
    stateDirectory.length === 0 ||
    stateDirectory.length > MAX_FIELD_LENGTH ||
    stateDirectory.trim() !== stateDirectory ||
    CONTROL_CHAR_PATTERN.test(stateDirectory) ||
    !pathImpl.isAbsolute(stateDirectory)
  ) {
    throw fixedError(
      'OWNER_BINDING_STATE_PATH_INVALID',
      'owner binding state path is invalid',
    );
  }
  return pathImpl.normalize(stateDirectory);
}

function hashAppId(appId) {
  return createHash('sha256').update(appId, 'utf8').digest('hex');
}

function bindingRecordFor(appIdHash, ownerOpenId) {
  return {
    version: 1,
    appIdHash,
    ownerOpenId,
  };
}

function validateBindingRecord(record, appIdHash) {
  if (
    !record ||
    typeof record !== 'object' ||
    Array.isArray(record) ||
    Object.keys(record).length !== 3 ||
    record.version !== 1 ||
    record.appIdHash !== appIdHash ||
    !isValidOwnerOpenId(record.ownerOpenId)
  ) {
    throw fixedError(
      'OWNER_BINDING_STATE_INVALID',
      'owner binding state is invalid',
    );
  }
  return record.ownerOpenId;
}

function isPrivateModeEnabled() {
  return process.platform !== 'win32';
}

function assertPrivateDirectory(stats, code) {
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
    throw fixedError(code, 'owner binding state is invalid');
  }
  if (isPrivateModeEnabled()) {
    if ((stats.mode & 0o077) !== 0) {
      throw fixedError(code, 'owner binding state permissions are too broad');
    }
    if (
      typeof stats.uid === 'number' &&
      typeof process.geteuid === 'function' &&
      stats.uid !== process.geteuid()
    ) {
      throw fixedError(code, 'owner binding state owner is invalid');
    }
  }
}

function assertPrivateFile(stats, code) {
  if (!stats || stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
    throw fixedError(code, 'owner binding state is invalid');
  }
  if (isPrivateModeEnabled()) {
    if ((stats.mode & 0o077) !== 0) {
      throw fixedError(code, 'owner binding state permissions are too broad');
    }
    if (
      typeof stats.uid === 'number' &&
      typeof process.geteuid === 'function' &&
      stats.uid !== process.geteuid()
    ) {
      throw fixedError(code, 'owner binding state owner is invalid');
    }
  }
}

async function lstatOptional(target, fsApi) {
  try {
    return await fsApi.lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export function getOwnerBindingPath({
  stateDirectory,
  appId,
  pathImpl = path,
} = {}) {
  const normalizedStateDirectory = validateStateDirectory(
    stateDirectory,
    pathImpl,
  );
  const appIdHash = hashAppId(validateAppId(appId));
  return pathImpl.join(
    normalizedStateDirectory,
    OWNER_BINDINGS_DIRECTORY,
    appIdHash,
    BINDING_FILENAME,
  );
}

// 自动绑定使用完整临时目录写入后再原子重命名到最终 hash 目录。
// 多个进程同时首次到达时，最终目录只会出现一份完整绑定，后到者读取胜者。
export function createOwnerBinding({
  config,
  stateDirectory,
  maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
  pathImpl = path,
  fsApi = fs,
} = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw fixedError(
      'OWNER_BINDING_CONFIG_INVALID',
      'owner binding configuration is invalid',
    );
  }
  const appId = validateAppId(config.appId);
  const rawAllowedOpenIds =
    config.allowedOpenIds === undefined ? [] : config.allowedOpenIds;
  if (!Array.isArray(rawAllowedOpenIds) || rawAllowedOpenIds.length > 1) {
    throw fixedError(
      'OWNER_BINDING_CONFIG_INVALID',
      'owner binding configuration is invalid',
    );
  }
  const configuredOwnerOpenId =
    rawAllowedOpenIds.length === 1 ? rawAllowedOpenIds[0] : null;
  if (
    configuredOwnerOpenId !== null &&
    !isValidOwnerOpenId(configuredOwnerOpenId)
  ) {
    throw fixedError(
      'OWNER_BINDING_CONFIG_INVALID',
      'owner binding configuration is invalid',
    );
  }
  if (
    !Number.isSafeInteger(maxContentChars) ||
    maxContentChars <= 0
  ) {
    throw fixedError(
      'OWNER_BINDING_CONFIG_INVALID',
      'owner binding configuration is invalid',
    );
  }

  const normalizedStateDirectory = validateStateDirectory(
    stateDirectory,
    pathImpl,
  );
  const appIdHash = hashAppId(appId);
  const ownerRoot = pathImpl.join(
    normalizedStateDirectory,
    OWNER_BINDINGS_DIRECTORY,
  );
  const finalDirectory = pathImpl.join(ownerRoot, appIdHash);
  const bindingPath = getOwnerBindingPath({
    stateDirectory: normalizedStateDirectory,
    appId,
    pathImpl,
  });

  let loaded = false;
  let ownerOpenId = configuredOwnerOpenId;
  let lockTail = Promise.resolve();

  function withLock(operation) {
    const result = lockTail.then(operation, operation);
    lockTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function readOwnerFromDirectory() {
    let directoryStats;
    try {
      directoryStats = await fsApi.lstat(finalDirectory);
    } catch {
      throw fixedError(
        'OWNER_BINDING_READ_FAILED',
        'unable to read owner binding state',
      );
    }
    assertPrivateDirectory(directoryStats, 'OWNER_BINDING_STATE_INVALID');

    let fileStats;
    try {
      fileStats = await fsApi.lstat(bindingPath);
    } catch {
      throw fixedError(
        'OWNER_BINDING_STATE_INVALID',
        'owner binding state is invalid',
      );
    }
    assertPrivateFile(fileStats, 'OWNER_BINDING_STATE_INVALID');
    if (fileStats.size > MAX_BINDING_BYTES) {
      throw fixedError(
        'OWNER_BINDING_STATE_INVALID',
        'owner binding state is invalid',
      );
    }

    let raw;
    try {
      raw = await readSmallFile(bindingPath, MAX_BINDING_BYTES, {
        fsApi,
        expected: fileStats,
      });
    } catch {
      throw fixedError(
        'OWNER_BINDING_READ_FAILED',
        'unable to read owner binding state',
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw fixedError(
        'OWNER_BINDING_STATE_INVALID',
        'owner binding state is invalid',
      );
    }
    return validateBindingRecord(parsed, appIdHash);
  }

  async function load() {
    if (loaded) {
      return ownerOpenId;
    }
    if (configuredOwnerOpenId !== null) {
      ownerOpenId = configuredOwnerOpenId;
      loaded = true;
      return ownerOpenId;
    }

    try {
      const stateStats = await lstatOptional(normalizedStateDirectory, fsApi);
      if (!stateStats) {
        ownerOpenId = null;
        loaded = true;
        return null;
      }
      assertPrivateDirectory(stateStats, 'OWNER_BINDING_STATE_INVALID');

      const rootStats = await lstatOptional(ownerRoot, fsApi);
      if (!rootStats) {
        ownerOpenId = null;
        loaded = true;
        return null;
      }
      assertPrivateDirectory(rootStats, 'OWNER_BINDING_STATE_INVALID');

      const finalStats = await lstatOptional(finalDirectory, fsApi);
      if (!finalStats) {
        ownerOpenId = null;
        loaded = true;
        return null;
      }
      ownerOpenId = await readOwnerFromDirectory();
      loaded = true;
      return ownerOpenId;
    } catch (error) {
      if (error instanceof OwnerBindingError) {
        throw error;
      }
      throw fixedError(
        'OWNER_BINDING_READ_FAILED',
        'unable to read owner binding state',
      );
    }
  }

  function requireLoaded() {
    if (!loaded) {
      throw fixedError(
        'OWNER_BINDING_NOT_LOADED',
        'owner binding state has not been loaded',
      );
    }
  }

  function getOwnerOpenId() {
    requireLoaded();
    return ownerOpenId;
  }

  async function ensureOwnerRoot() {
    let stateStats = await lstatOptional(normalizedStateDirectory, fsApi);
    if (!stateStats) {
      try {
        await fsApi.mkdir(normalizedStateDirectory, {
          recursive: true,
          mode: 0o700,
        });
      } catch {
        throw fixedError(
          'OWNER_BINDING_PERSIST_FAILED',
          'unable to persist owner binding state',
        );
      }
      stateStats = await lstatOptional(normalizedStateDirectory, fsApi);
    }
    if (!stateStats || stateStats.isSymbolicLink() || !stateStats.isDirectory()) {
      throw fixedError(
        'OWNER_BINDING_PERSIST_FAILED',
        'unable to persist owner binding state',
      );
    }

    let rootStats = await lstatOptional(ownerRoot, fsApi);
    if (!rootStats) {
      try {
        await fsApi.mkdir(ownerRoot, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw fixedError(
            'OWNER_BINDING_PERSIST_FAILED',
            'unable to persist owner binding state',
          );
        }
      }
      rootStats = await lstatOptional(ownerRoot, fsApi);
    }
    assertPrivateDirectory(rootStats, 'OWNER_BINDING_PERSIST_FAILED');
  }

  async function persistCandidate(candidateOpenId) {
    await ensureOwnerRoot();

    const existingFinal = await lstatOptional(finalDirectory, fsApi);
    if (existingFinal) {
      return {
        created: false,
        ownerOpenId: await readOwnerFromDirectory(),
      };
    }

    const temporaryDirectory = pathImpl.join(
      ownerRoot,
      `.binding-${appIdHash.slice(0, 16)}-${process.pid}-${randomBytes(12).toString('hex')}`,
    );
    const temporaryBinding = pathImpl.join(temporaryDirectory, BINDING_FILENAME);
    let renamed = false;

    try {
      await fsApi.mkdir(temporaryDirectory, { mode: 0o700 });
      let handle;
      try {
        handle = await fsApi.open(temporaryBinding, 'wx', 0o600);
        await handle.writeFile(
          JSON.stringify(bindingRecordFor(appIdHash, candidateOpenId)),
          'utf8',
        );
        await handle.sync();
      } finally {
        if (handle) {
          await handle.close();
        }
      }

      // 原子重命名不会覆盖另一个进程已经发布的非空绑定目录。
      try {
        await fsApi.rename(temporaryDirectory, finalDirectory);
        renamed = true;
        return { created: true, ownerOpenId: candidateOpenId };
      } catch (error) {
        const racedFinal = await lstatOptional(finalDirectory, fsApi);
        if (!racedFinal) {
          throw error;
        }
        return {
          created: false,
          ownerOpenId: await readOwnerFromDirectory(),
        };
      }
    } catch (error) {
      if (error instanceof OwnerBindingError) {
        throw error;
      }
      throw fixedError(
        'OWNER_BINDING_PERSIST_FAILED',
        'unable to persist owner binding state',
      );
    } finally {
      if (!renamed) {
        try {
          await fsApi.rm(temporaryDirectory, { recursive: true, force: true });
        } catch {
          // The binding was never published when this cleanup runs.
        }
      }
    }
  }

  async function authorizeMessage(input, options = {}) {
    requireLoaded();
    const effectiveMaxContentChars =
      options.maxContentChars === undefined
        ? maxContentChars
        : options.maxContentChars;
    if (
      !Number.isSafeInteger(effectiveMaxContentChars) ||
      effectiveMaxContentChars <= 0
    ) {
      throw fixedError(
        'OWNER_BINDING_CONFIG_INVALID',
        'owner binding configuration is invalid',
      );
    }

    const identity = inspectMessageIdentity(input);
    if (identity.reason) {
      return identity;
    }
    if (!isValidOwnerOpenId(identity.openId)) {
      return { reason: 'unauthorized', stage: 'open_id_invalid' };
    }

    const asOwnerResult = (result, boundNow = false) => {
      if (result.reason) {
        return result;
      }
      return boundNow
        ? { ...result, ownerOpenId, boundNow: true }
        : { ...result, ownerOpenId };
    };

    if (configuredOwnerOpenId !== null) {
      return asOwnerResult(
        classifyMessage(
          input,
          configuredOwnerOpenId,
          effectiveMaxContentChars,
        ),
      );
    }
    if (ownerOpenId !== null) {
      return asOwnerResult(
        classifyMessage(input, ownerOpenId, effectiveMaxContentChars),
      );
    }

    return withLock(async () => {
      if (ownerOpenId !== null) {
        return asOwnerResult(
          classifyMessage(input, ownerOpenId, effectiveMaxContentChars),
        );
      }

      const candidate = classifyMessage(
        input,
        identity.openId,
        effectiveMaxContentChars,
      );
      if (candidate.reason) {
        return candidate;
      }
      // 不支持的正文或超限消息可以拒绝通知，但不能用来建立身份绑定。
      if (candidate.task?.kind !== 'text' && candidate.task?.kind !== 'attachment') {
        return { reason: 'binding_required' };
      }

      let outcome;
      try {
        outcome = await persistCandidate(identity.openId);
      } catch {
        // 写盘未成功时不提交内存所有者，后续消息可以重试，也不会被伪绑定者抢占。
        return { reason: 'binding_unavailable', stage: 'persist_failed' };
      }

      ownerOpenId = outcome.ownerOpenId;
      if (outcome.ownerOpenId !== identity.openId) {
        return asOwnerResult(
          classifyMessage(input, ownerOpenId, effectiveMaxContentChars),
        );
      }
      return asOwnerResult(candidate, outcome.created);
    });
  }

  return {
    load,
    getOwnerOpenId,
    authorizeMessage,
  };
}
