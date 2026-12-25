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
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_FIELD_LENGTH = 4096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const PLACEHOLDER_PATTERN = /^(?:<[^>]*>|(?:your|replace|change)[_-].*|placeholder(?:[_-].*)?|example(?:[_-].*)?|dummy(?:[_-].*)?|test(?:[_-].*)?|todo(?:[_-].*)?)$/i;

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

function validateConfigPath(configPath, pathImpl) {
  if (
    typeof configPath !== 'string' ||
    configPath.length === 0 ||
    configPath.length > MAX_FIELD_LENGTH ||
    configPath.trim() !== configPath ||
    CONTROL_CHAR_PATTERN.test(configPath) ||
    !pathImpl.isAbsolute(configPath) ||
    pathImpl.normalize(configPath) === pathImpl.parse(configPath).root
  ) {
    throw fixedError(
      'OWNER_BINDING_CONFIG_INVALID',
      'owner binding configuration is invalid',
    );
  }
  return pathImpl.normalize(configPath);
}

function isConfiguredOpenId(value) {
  return isValidOwnerOpenId(value) && !PLACEHOLDER_PATTERN.test(value.slice(3));
}

function sameFileSnapshot(before, after) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.ctimeMs === after.ctimeMs &&
    before.mtimeMs === after.mtimeMs &&
    before.size === after.size &&
    before.mode === after.mode &&
    before.uid === after.uid &&
    before.nlink === after.nlink
  );
}

function hashAppId(appId) {
  return createHash('sha256').update(appId, 'utf8').digest('hex');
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

// 配置文件是唯一的运行时授权来源。旧状态只用于一次性升级迁移。
export function createOwnerBinding({
  config,
  configPath,
  stateDirectory,
  maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
  pathImpl = path,
  fsApi = fs,
} = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw fixedError('OWNER_BINDING_CONFIG_INVALID', 'owner binding configuration is invalid');
  }
  const appId = validateAppId(config.appId);
  const allowed = config.allowedOpenIds === undefined ? [] : config.allowedOpenIds;
  if (
    !Array.isArray(allowed) ||
    allowed.length > 1 ||
    (allowed.length === 1 && !isConfiguredOpenId(allowed[0])) ||
    !Number.isSafeInteger(maxContentChars) ||
    maxContentChars <= 0
  ) {
    throw fixedError('OWNER_BINDING_CONFIG_INVALID', 'owner binding configuration is invalid');
  }

  const normalizedConfigPath = validateConfigPath(configPath, pathImpl);
  const normalizedStateDirectory = validateStateDirectory(stateDirectory, pathImpl);
  const configDirectory = pathImpl.dirname(normalizedConfigPath);
  const appIdHash = hashAppId(appId);
  const ownerRoot = pathImpl.join(normalizedStateDirectory, OWNER_BINDINGS_DIRECTORY);
  const finalDirectory = pathImpl.join(ownerRoot, appIdHash);
  const bindingPath = getOwnerBindingPath({
    stateDirectory: normalizedStateDirectory,
    appId,
    pathImpl,
  });
  const migratedPath = pathImpl.join(ownerRoot, appIdHash + '.migrated');
  // 同目录的不同 config 也共享 state，故跨进程锁按目录而非 appId 隔离。
  const diskLockPath = pathImpl.join(configDirectory, '.owner-binding.lock');
  const reaperPath = diskLockPath + '.reaper';

  let loaded = false;
  let ownerOpenId = null;
  let lockTail = Promise.resolve();

  function withLock(operation) {
    const result = lockTail.then(operation, operation);
    lockTail = result.then(() => {}, () => {});
    return result;
  }

  async function removeDeadDiskLock() {
    try {
      await fsApi.mkdir(reaperPath, { mode: 0o700 });
    } catch (error) {
      if (error?.code === 'EEXIST') return;
      throw error;
    }
    try {
      const stats = await lstatOptional(diskLockPath, fsApi);
      if (!stats) return;
      assertPrivateDirectory(stats, 'OWNER_BINDING_PERSIST_FAILED');
      const entries = await fsApi.readdir(diskLockPath);
      // 释放锁与读取目录可能交错；不完整的锁只等待，绝不据此清理。
      if (entries.length !== 1) return;
      const match = /^owner-([1-9][0-9]*)-[a-f0-9]{24}$/.exec(entries[0]);
      const pid = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(pid)) return;
      const marker = await fsApi.lstat(pathImpl.join(diskLockPath, entries[0]));
      assertPrivateFile(marker, 'OWNER_BINDING_PERSIST_FAILED');
      let dead = false;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error?.code === 'ESRCH') dead = true;
        else if (error?.code !== 'EPERM') throw error;
      }
      if (dead) {
        const retired = diskLockPath + '.stale-' + randomBytes(12).toString('hex');
        await fsApi.rename(diskLockPath, retired);
        await fsApi.rm(retired, { recursive: true, force: true });
      }
    } finally {
      await fsApi.rm(reaperPath, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function withDiskLock(operation) {
    const directoryStats = await fsApi.lstat(configDirectory);
    assertPrivateDirectory(directoryStats, 'OWNER_BINDING_PERSIST_FAILED');

    const token = randomBytes(12).toString('hex');
    const temporary = pathImpl.join(
      configDirectory,
      '.owner-binding-' + process.pid + '-' + token,
    );
    let temporaryCreated = false;
    let locked = false;
    try {
      await fsApi.mkdir(temporary, { mode: 0o700 });
      temporaryCreated = true;
      await fsApi.writeFile(
        pathImpl.join(temporary, 'owner-' + process.pid + '-' + token),
        '',
        { flag: 'wx', mode: 0o600 },
      );
      for (let attempt = 0; attempt < 250; attempt += 1) {
        try {
          // 目标目录非空，rename 只能发布一个竞争者，不会覆盖其他持有者。
          await fsApi.rename(temporary, diskLockPath);
          temporaryCreated = false;
          locked = true;
          break;
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error?.code)) {
            throw error;
          }
          if (await lstatOptional(diskLockPath, fsApi)) {
            try {
              await removeDeadDiskLock();
            } catch (recoveryError) {
              // 持有者刚退出时，部分文件系统会短暂阻止重命名；仍保持锁定并重试。
              if (!['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(recoveryError?.code)) {
                throw recoveryError;
              }
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      if (!locked) {
        throw fixedError('OWNER_BINDING_PERSIST_FAILED', 'unable to lock owner binding');
      }
      return await operation();
    } finally {
      if (locked) {
        // 先整体移走锁，再清理私有目录，避免清理过程误删新持有者的锁。
        const released = diskLockPath + '.released-' + token;
        try {
          await fsApi.rename(diskLockPath, released);
          await fsApi.rm(released, { recursive: true, force: true });
        } catch {
          // 异常退出留下的锁由下一次启动按进程状态恢复。
        }
      }
      if (temporaryCreated) {
        await fsApi.rm(temporary, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function readRuntimeConfig() {
    let stats;
    let text;
    try {
      stats = await fsApi.lstat(normalizedConfigPath);
      assertPrivateFile(stats, 'OWNER_BINDING_CONFIG_INVALID');
      if (stats.size > MAX_CONFIG_BYTES) throw new Error('config_too_large');
      text = await readSmallFile(normalizedConfigPath, MAX_CONFIG_BYTES, {
        fsApi,
        expected: stats,
      });
    } catch (error) {
      if (error instanceof OwnerBindingError) throw error;
      throw fixedError('OWNER_BINDING_READ_FAILED', 'unable to read owner binding configuration');
    }

    const hasBom = text.charCodeAt(0) === 0xfeff;
    let raw;
    try {
      raw = JSON.parse(hasBom ? text.slice(1) : text);
    } catch {
      throw fixedError('OWNER_BINDING_CONFIG_INVALID', 'owner binding configuration is invalid');
    }
    const ids = raw?.allowedOpenIds === undefined ? [] : raw.allowedOpenIds;
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      raw.appId !== appId ||
      !Array.isArray(ids) ||
      ids.length > 1 ||
      (ids.length === 1 && !isConfiguredOpenId(ids[0]))
    ) {
      throw fixedError('OWNER_BINDING_CONFIG_INVALID', 'owner binding configuration is invalid');
    }
    return { raw, stats, hasBom, lineEnding: text.includes('\r\n') ? '\r\n' : '\n' };
  }

  async function writeRuntimeOwner(snapshot, openId) {
    const raw = { ...snapshot.raw, allowedOpenIds: [openId] };
    let contents = JSON.stringify(raw, null, 2) + '\n';
    if (snapshot.lineEnding === '\r\n') contents = contents.replace(/\n/g, '\r\n');
    if (snapshot.hasBom) contents = '\ufeff' + contents;
    if (Buffer.byteLength(contents, 'utf8') > MAX_CONFIG_BYTES) {
      throw fixedError('OWNER_BINDING_PERSIST_FAILED', 'unable to persist owner binding configuration');
    }

    const temporary = normalizedConfigPath + '.' + randomBytes(12).toString('hex') + '.tmp';
    let created = false;
    try {
      const handle = await fsApi.open(temporary, 'wx', snapshot.stats.mode & 0o7777);
      created = true;
      try {
        await handle.writeFile(contents, 'utf8');
        await handle.chmod(snapshot.stats.mode & 0o7777);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const current = await fsApi.lstat(normalizedConfigPath);
      if (!sameFileSnapshot(snapshot.stats, current)) {
        throw new Error('config_changed');
      }
      await fsApi.rename(temporary, normalizedConfigPath);
      created = false;
    } catch {
      throw fixedError('OWNER_BINDING_PERSIST_FAILED', 'unable to persist owner binding configuration');
    } finally {
      if (created) await fsApi.unlink(temporary).catch(() => {});
    }
  }

  async function legacyAvailable(snapshot) {
    const stateStats = await lstatOptional(normalizedStateDirectory, fsApi);
    if (!stateStats) return { available: false };
    assertPrivateDirectory(stateStats, 'OWNER_BINDING_STATE_INVALID');
    const rootStats = await lstatOptional(ownerRoot, fsApi);
    if (!rootStats) return { available: false };
    assertPrivateDirectory(rootStats, 'OWNER_BINDING_STATE_INVALID');
    const markerStats = await lstatOptional(migratedPath, fsApi);
    if (markerStats) {
      assertPrivateFile(markerStats, 'OWNER_BINDING_STATE_INVALID');
      let marker;
      try {
        marker = JSON.parse(await readSmallFile(migratedPath, MAX_BINDING_BYTES, {
          fsApi,
          expected: markerStats,
        }));
      } catch {
        throw fixedError('OWNER_BINDING_STATE_INVALID', 'owner binding state is invalid');
      }
      if (
        !marker ||
        marker.version !== 1 ||
        (marker.kind !== 'consumed' && marker.kind !== 'pending') ||
        (marker.kind === 'pending' && (!marker.before || typeof marker.before !== 'object'))
      ) {
        throw fixedError('OWNER_BINDING_STATE_INVALID', 'owner binding state is invalid');
      }
      if (
        marker.kind === 'pending' &&
        !(snapshot.raw.allowedOpenIds?.length) &&
        sameFileSnapshot(marker.before, snapshot.stats)
      ) {
        if (!(await lstatOptional(finalDirectory, fsApi))) {
          throw fixedError('OWNER_BINDING_STATE_INVALID', 'owner binding state is invalid');
        }
        return { available: true, marked: true };
      }
      return { available: false };
    }
    return { available: Boolean(await lstatOptional(finalDirectory, fsApi)), marked: false };
  }

  async function readLegacyOwner() {
    const directoryStats = await fsApi.lstat(finalDirectory);
    assertPrivateDirectory(directoryStats, 'OWNER_BINDING_STATE_INVALID');
    const fileStats = await lstatOptional(bindingPath, fsApi);
    if (!fileStats || fileStats.size > MAX_BINDING_BYTES) {
      throw fixedError('OWNER_BINDING_STATE_INVALID', 'owner binding state is invalid');
    }
    assertPrivateFile(fileStats, 'OWNER_BINDING_STATE_INVALID');
    let record;
    try {
      const text = await readSmallFile(bindingPath, MAX_BINDING_BYTES, {
        fsApi,
        expected: fileStats,
      });
      record = JSON.parse(text);
    } catch {
      throw fixedError('OWNER_BINDING_STATE_INVALID', 'owner binding state is invalid');
    }
    const result = validateBindingRecord(record, appIdHash);
    if (!isConfiguredOpenId(result)) {
      throw fixedError('OWNER_BINDING_STATE_INVALID', 'owner binding state is invalid');
    }
    return result;
  }

  async function markLegacyConsumed(snapshot = null) {
    const marker = snapshot
      ? {
          version: 1,
          kind: 'pending',
          before: {
            dev: snapshot.stats.dev,
            ino: snapshot.stats.ino,
            ctimeMs: snapshot.stats.ctimeMs,
            mtimeMs: snapshot.stats.mtimeMs,
            size: snapshot.stats.size,
            mode: snapshot.stats.mode,
            uid: snapshot.stats.uid,
            nlink: snapshot.stats.nlink,
          },
        }
      : { version: 1, kind: 'consumed' };
    const temporary = migratedPath + '.' + randomBytes(12).toString('hex') + '.tmp';
    let created = false;
    try {
      const handle = await fsApi.open(temporary, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(JSON.stringify(marker), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsApi.rename(temporary, migratedPath);
      created = false;
    } catch {
      throw fixedError('OWNER_BINDING_PERSIST_FAILED', 'unable to persist owner binding migration');
    } finally {
      if (created) await fsApi.unlink(temporary).catch(() => {});
    }
  }

  async function resolveOwner(candidateOpenId = null) {
    const snapshot = await readRuntimeConfig();
    const configured = snapshot.raw.allowedOpenIds?.[0] ?? null;
    const legacy = await legacyAvailable(snapshot);

    if (configured !== null) {
      // 即使旧记录损坏，显式配置仍优先；先标记旧记录，之后清空配置不会复活。
      if (legacy.available && !legacy.marked) await markLegacyConsumed();
      return { ownerOpenId: configured, created: false };
    }
    if (legacy.available) {
      const previousOwner = await readLegacyOwner();
      // 标记记录写入前的文件快照：中断后仅当配置完全未变才重试迁移。
      if (!legacy.marked) await markLegacyConsumed(snapshot);
      await writeRuntimeOwner(snapshot, previousOwner);
      return { ownerOpenId: previousOwner, created: false };
    }
    if (candidateOpenId !== null) {
      await writeRuntimeOwner(snapshot, candidateOpenId);
      return { ownerOpenId: candidateOpenId, created: true };
    }
    return { ownerOpenId: null, created: false };
  }

  async function load() {
    return withLock(async () => {
      if (loaded) return ownerOpenId;
      let result;
      try {
        result = await withDiskLock(() => resolveOwner());
      } catch (error) {
        if (error instanceof OwnerBindingError) throw error;
        throw fixedError('OWNER_BINDING_READ_FAILED', 'unable to load owner binding');
      }
      ownerOpenId = result.ownerOpenId;
      loaded = true;
      return ownerOpenId;
    });
  }

  function requireLoaded() {
    if (!loaded) {
      throw fixedError('OWNER_BINDING_NOT_LOADED', 'owner binding state has not been loaded');
    }
  }

  function getOwnerOpenId() {
    requireLoaded();
    return ownerOpenId;
  }

  async function authorizeMessage(input, options = {}) {
    requireLoaded();
    const effectiveMaxContentChars = options.maxContentChars === undefined
      ? maxContentChars
      : options.maxContentChars;
    if (!Number.isSafeInteger(effectiveMaxContentChars) || effectiveMaxContentChars <= 0) {
      throw fixedError('OWNER_BINDING_CONFIG_INVALID', 'owner binding configuration is invalid');
    }

    const identity = inspectMessageIdentity(input);
    if (identity.reason) return identity;
    if (!isConfiguredOpenId(identity.openId)) {
      return { reason: 'unauthorized', stage: 'open_id_invalid' };
    }

    const asOwnerResult = (result, boundNow = false) => {
      if (result.reason) return result;
      return boundNow
        ? { ...result, ownerOpenId, boundNow: true }
        : { ...result, ownerOpenId };
    };

    if (ownerOpenId !== null) {
      return asOwnerResult(classifyMessage(input, ownerOpenId, effectiveMaxContentChars));
    }

    return withLock(async () => {
      if (ownerOpenId !== null) {
        return asOwnerResult(classifyMessage(input, ownerOpenId, effectiveMaxContentChars));
      }
      const candidate = classifyMessage(input, identity.openId, effectiveMaxContentChars);
      if (candidate.reason) return candidate;
      if (candidate.task?.kind !== 'text' && candidate.task?.kind !== 'attachment') {
        return { reason: 'binding_required' };
      }

      let outcome;
      try {
        outcome = await withDiskLock(() => resolveOwner(identity.openId));
      } catch {
        // 只有确认 config 原子写入成功，才在内存中提交所有者。
        return { reason: 'binding_unavailable', stage: 'persist_failed' };
      }

      ownerOpenId = outcome.ownerOpenId;
      if (outcome.ownerOpenId !== identity.openId) {
        return asOwnerResult(classifyMessage(input, ownerOpenId, effectiveMaxContentChars));
      }
      return asOwnerResult(candidate, outcome.created);
    });
  }

  return { load, getOwnerOpenId, authorizeMessage };
}
