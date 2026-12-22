import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const MAX_FILE_NAME_BYTES = 200;
const MAX_RELATIVE_PATH_CHARS = 4096;
const READ_CHUNK_BYTES = 64 * 1024;
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;

const PROTECTED_DIRECTORY_NAMES = new Set([
  'state',
  'states',
  'log',
  'logs',
  'queue',
  'queues',
  'secrets',
  'credentials',
  'lark-bridge',
  'lark_bridge',
  'lark_bridge_mac',
  'larkbridge',
  'larkbridgemac',
  'bridge-state',
  'bridge_state',
  'runtime',
]);

const SENSITIVE_FILE_NAMES = new Set([
  'config.json',
  'credentials.json',
  'secrets.json',
  'token.json',
  'tokens.json',
  'auth.json',
  'state.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'known_hosts',
  'authorized_keys',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.crt',
  '.cer',
  '.p12',
  '.pfx',
  '.der',
  '.p8',
  '.jks',
  '.keystore',
  '.mobileprovision',
  '.ppk',
  '.gpg',
  '.asc',
  '.log',
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite3',
  '.sqlite3-wal',
  '.sqlite3-shm',
]);

class SafeFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FileAccessError';
  }
}

function safeError(message) {
  return new SafeFileError(message);
}

function hasControlCharacters(value) {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);
}

function hasErrorCode(error, code) {
  return Boolean(error && typeof error === 'object' && error.code === code);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isSensitiveSegment(segment) {
  const lower = segment.toLowerCase();

  if (
    PROTECTED_DIRECTORY_NAMES.has(lower) ||
    SENSITIVE_FILE_NAMES.has(lower)
  ) {
    return true;
  }

  if (
    /(?:^|[._-])(?:config|credential|credentials|secret|secrets|token|tokens)(?:[._-].*)?$/iu.test(
      lower,
    )
  ) {
    return true;
  }

  if (
    /(?:^|\.)env(?:\.|$)/iu.test(lower) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/iu.test(lower)
  ) {
    return true;
  }

  return lower
    .split('.')
    .slice(1)
    .some((part) => SENSITIVE_EXTENSIONS.has(`.${part}`));
}

function parseSegments(
  rawPath,
  { checkEncoding = true, enforceProtected = true } = {},
) {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_RELATIVE_PATH_CHARS ||
    hasControlCharacters(rawPath)
  ) {
    throw safeError('Invalid path');
  }

  if (
    rawPath.startsWith('~') ||
    path.posix.isAbsolute(rawPath) ||
    rawPath.includes(':')
  ) {
    throw safeError('Path must be relative to the workspace');
  }

  // 拒绝歧义分隔符，不能把一个文件名悄悄改成另一条目录路径。
  if (rawPath.includes('\\')) {
    throw safeError('Path traversal is not allowed');
  }
  let normalized = rawPath;

  if (normalized === '.' || normalized === './') {
    return { segments: [], directoryHint: true };
  }

  const hasTrailingSlash = normalized.endsWith('/');
  const directoryHint = hasTrailingSlash || normalized.endsWith('/.');
  if (hasTrailingSlash) {
    normalized = normalized.slice(0, -1);
  }

  if (normalized.length === 0) {
    throw safeError('Invalid path');
  }

  const segments = [];
  for (const segment of normalized.split('/')) {
    if (segment.length === 0 || segment === '..') {
      throw safeError('Path traversal is not allowed');
    }

    if (segment === '.') {
      continue;
    }

    if (
      hasControlCharacters(segment) ||
      segment.startsWith('.') ||
      /[<>:"|?*]/u.test(segment) ||
      /[. ]$/u.test(segment) ||
      Buffer.byteLength(segment, 'utf8') > 255
    ) {
      throw safeError('Unsafe path segment');
    }

    if (enforceProtected && isSensitiveSegment(segment)) {
      throw safeError('Protected path is not allowed');
    }

    segments.push(segment);
  }

  if (checkEncoding) {
    let variant = rawPath;
    for (let round = 0; round < 5; round += 1) {
      const decoded = variant.replace(/%([0-9a-fA-F]{2})/gu, (_match, hex) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );

      if (decoded === variant) {
        break;
      }

      parseSegments(decoded, { checkEncoding: false, enforceProtected });
      variant = decoded;
    }

    if (variant !== rawPath && /%[0-9a-fA-F]{2}/u.test(variant)) {
      throw safeError('Invalid encoded path');
    }
  }

  return { segments, directoryHint };
}

// 命令和模型工具共用同一套词法规则。这里不访问磁盘，真正读取时仍要
// 重新验证目录链、链接数、文件类型和大小，避免把预检结果当成读权限。
export function isSendPath(value) {
  if (typeof value !== 'string' || value.length > 1024 || value.trim() !== value) {
    return false;
  }
  try {
    const { segments, directoryHint } = parseSegments(value);
    return !directoryHint && segments.length > 0;
  } catch (error) {
    if (error instanceof SafeFileError) return false;
    throw error;
  }
}

async function getWorkspaceRoot(workspace) {
  if (
    typeof workspace !== 'string' ||
    workspace.length === 0 ||
    hasControlCharacters(workspace) ||
    !path.isAbsolute(workspace)
  ) {
    throw safeError('Invalid workspace');
  }

  const rootPath = path.resolve(workspace);
  let canonical;
  let info;
  try {
    const supplied = await lstat(rootPath, { bigint: true });
    if (supplied.isSymbolicLink() || !supplied.isDirectory()) {
      throw safeError('Invalid workspace');
    }
    canonical = await realpath(rootPath);
    info = await lstat(canonical, { bigint: true });
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.dev !== supplied.dev ||
      info.ino !== supplied.ino
    ) {
      throw safeError('Invalid workspace');
    }
  } catch {
    throw safeError('Invalid workspace');
  }

  return { path: canonical, dev: info.dev, ino: info.ino };
}

async function verifyWorkspaceRoot(root) {
  let info;
  try {
    info = await lstat(root.path, { bigint: true });
  } catch {
    throw safeError('Workspace changed');
  }

  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.dev !== root.dev ||
    info.ino !== root.ino
  ) {
    throw safeError('Workspace changed');
  }
}

async function verifyChain(root, steps) {
  await verifyWorkspaceRoot(root);

  for (const step of steps) {
    let current;
    try {
      current = await lstat(step.path, { bigint: true });
    } catch {
      throw safeError('Path changed');
    }

    if (
      current.isSymbolicLink() ||
      current.dev !== step.stat.dev ||
      current.ino !== step.stat.ino ||
      current.isDirectory() !== step.stat.isDirectory() ||
      current.isFile() !== step.stat.isFile()
    ) {
      throw safeError('Path changed');
    }
  }
}

async function resolveDetailed(
  root,
  relativePath,
  {
    allowMissing = false,
    allowDirectory = false,
    enforceProtected = true,
  } = {},
) {
  const { segments, directoryHint } = parseSegments(relativePath, {
    enforceProtected,
  });
  await verifyWorkspaceRoot(root);

  if (segments.length === 0) {
    if (!allowDirectory) {
      throw safeError('Directory path is not allowed');
    }

    const info = await lstat(root.path, { bigint: true });
    return {
      path: root.path,
      requestedPath: root.path,
      stat: info,
      segments,
      missing: false,
    };
  }

  if (directoryHint && !allowDirectory) {
    throw safeError('Directory path is not allowed');
  }

  let current = root.path;
  const steps = [];
  let finalStat = null;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    current = path.join(current, segment);

    let currentStat;
    try {
      currentStat = await lstat(current, { bigint: true });
    } catch (error) {
      const isLast = index === segments.length - 1;
      if (
        hasErrorCode(error, 'ENOENT') &&
        isLast &&
        allowMissing &&
        !directoryHint
      ) {
        const parent = path.dirname(current);
        let realParent;
        try {
          realParent = await realpath(parent);
        } catch {
          throw safeError('Parent directory is unavailable');
        }

        if (!isInside(root.path, realParent)) {
          throw safeError('Path outside workspace');
        }

        await verifyChain(root, steps);
        return {
          path: path.join(realParent, segment),
          requestedPath: current,
          stat: null,
          segments,
          missing: true,
        };
      }

      if (hasErrorCode(error, 'ENOENT')) {
        throw safeError('Path not found');
      }
      if (hasErrorCode(error, 'ENOTDIR')) {
        throw safeError('Invalid parent directory');
      }
      throw safeError('Unable to resolve path');
    }

    if (currentStat.isSymbolicLink()) {
      throw safeError('Symbolic links are not allowed');
    }

    const isLast = index === segments.length - 1;
    if (!isLast) {
      if (!currentStat.isDirectory()) {
        throw safeError('Invalid parent directory');
      }
    } else {
      if (currentStat.isDirectory()) {
        if (!allowDirectory) {
          throw safeError('Directory path is not allowed');
        }
      } else if (!currentStat.isFile()) {
        throw safeError('Unsafe file type');
      } else if (directoryHint) {
        throw safeError('Directory path is not allowed');
      }
      finalStat = currentStat;
    }

    steps.push({ path: current, stat: currentStat });
  }

  let realTarget;
  try {
    realTarget = await realpath(current);
  } catch {
    throw safeError('Path not found');
  }

  if (!isInside(root.path, realTarget)) {
    throw safeError('Path outside workspace');
  }

  await verifyChain(root, steps);

  return {
    path: realTarget,
    requestedPath: current,
    stat: finalStat,
    segments,
    missing: false,
  };
}

export async function resolveWorkspacePath(
  workspace,
  relativePath,
  options = {},
) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw safeError('Invalid options');
  }

  const root = await getWorkspaceRoot(workspace);
  const resolved = await resolveDetailed(root, relativePath, {
    allowMissing: options.allowMissing === true,
    allowDirectory: options.allowDirectory === true,
  });
  return resolved.path;
}

function truncateUtf8(value, maxBytes) {
  let result = '';
  let bytes = 0;

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    result += character;
    bytes += characterBytes;
  }

  return result;
}

function splitSafeExtension(name) {
  const lastDot = name.lastIndexOf('.');
  if (lastDot <= 0) {
    return { base: name, extension: '' };
  }

  const extension = name.slice(lastDot);
  if (
    Buffer.byteLength(extension, 'utf8') <= 32 &&
    /^\.[A-Za-z0-9]{1,16}$/u.test(extension)
  ) {
    return { base: name.slice(0, lastDot), extension };
  }

  return { base: name, extension: '' };
}

function sanitizeIncomingName(fileName) {
  if (typeof fileName !== 'string') {
    throw safeError('Invalid file name');
  }

  let name = fileName;
  if (typeof name.toWellFormed === 'function') {
    name = name.toWellFormed();
  }
  name = name.normalize('NFC');
  name = name.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu,
    '_',
  );
  name = name.replace(/[\/\\<>:"|?*]/gu, '_');
  name = name.replace(/^[.\s]+|[.\s]+$/gu, '');

  if (name.length === 0) {
    name = 'file';
  }

  if (Buffer.byteLength(name, 'utf8') <= MAX_FILE_NAME_BYTES) {
    return name;
  }

  const { base, extension } = splitSafeExtension(name);

  const baseBudget = MAX_FILE_NAME_BYTES - Buffer.byteLength(extension, 'utf8');
  let shortened = truncateUtf8(base, baseBudget).replace(/[. ]+$/gu, '');
  if (shortened.length === 0) {
    shortened = 'file';
  }

  return `${shortened}${extension}`;
}

function nameWithCounter(name, counter) {
  const { base, extension } = splitSafeExtension(name);
  const suffix = ` (${counter})`;
  const budget =
    MAX_FILE_NAME_BYTES -
    Buffer.byteLength(extension, 'utf8') -
    Buffer.byteLength(suffix, 'utf8');
  let shortened = truncateUtf8(base, Math.max(1, budget)).replace(/[. ]+$/gu, '');
  if (shortened.length === 0) {
    shortened = 'file';
  }
  return `${shortened}${suffix}${extension}`;
}

async function validateInbox(root, { create }) {
  await verifyWorkspaceRoot(root);
  const inbox = path.join(root.path, 'inbox');
  let info;

  try {
    info = await lstat(inbox, { bigint: true });
  } catch (error) {
    if (!create || !hasErrorCode(error, 'ENOENT')) {
      throw safeError('Invalid inbox directory');
    }

    try {
      await mkdir(inbox, { mode: 0o700 });
    } catch (mkdirError) {
      if (!hasErrorCode(mkdirError, 'EEXIST')) {
        throw safeError('Unable to create inbox directory');
      }
    }

    try {
      info = await lstat(inbox, { bigint: true });
    } catch {
      throw safeError('Invalid inbox directory');
    }
  }

  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw safeError('Invalid inbox directory');
  }

  let realInbox;
  try {
    realInbox = await realpath(inbox);
  } catch {
    throw safeError('Invalid inbox directory');
  }

  if (
    !isInside(root.path, realInbox) ||
    path.dirname(realInbox) !== root.path ||
    path.basename(realInbox).toLowerCase() !== 'inbox'
  ) {
    throw safeError('Invalid inbox directory');
  }

  await verifyWorkspaceRoot(root);
  return realInbox;
}

async function validateCreatedDirectory(parent, created, prefix) {
  let info;
  let realCreated;
  try {
    info = await lstat(created, { bigint: true });
    realCreated = await realpath(created);
  } catch {
    throw safeError('Unable to create incoming directory');
  }

  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    !isInside(parent, realCreated) ||
    path.dirname(realCreated) !== parent ||
    !path.basename(realCreated).startsWith(prefix)
  ) {
    throw safeError('Unable to create incoming directory');
  }

  return { path: realCreated, dev: info.dev, ino: info.ino, info };
}

function isAsyncIterable(value) {
  return (
    value !== null &&
    value !== undefined &&
    typeof value[Symbol.asyncIterator] === 'function'
  );
}

function chunkToBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, 'utf8');
  }
  if (chunk instanceof ArrayBuffer) {
    return Buffer.from(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return null;
}

function abortStream(stream) {
  if (
    stream &&
    typeof stream.destroy === 'function' &&
    stream.destroyed !== true
  ) {
    try {
      stream.destroy();
    } catch {
      // The caller still receives the safe failure below.
    }
  }
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      null,
    );
    if (bytesWritten <= 0) {
      throw safeError('Unable to save incoming file');
    }
    offset += bytesWritten;
  }
}

async function createTempFile(directory) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const tempPath = path.join(
      directory,
      `.incoming-${randomBytes(12).toString('hex')}.tmp`,
    );
    try {
      const handle = await open(
        tempPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          NO_FOLLOW,
        0o600,
      );
      return { path: tempPath, handle };
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) {
        throw safeError('Unable to create temporary file');
      }
    }
  }

  throw safeError('Unable to create temporary file');
}

async function linkUnique(tempPath, directory, fileName) {
  for (let counter = 0; counter < 10_000; counter += 1) {
    const candidate =
      counter === 0
        ? path.join(directory, fileName)
        : path.join(directory, nameWithCounter(fileName, counter + 1));

    try {
      await link(tempPath, candidate);
      return candidate;
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) {
        throw safeError('Unable to finalize incoming file');
      }
    }
  }

  throw safeError('Unable to allocate an incoming file name');
}

async function removeFileIfSame(filePath, identity) {
  if (!filePath) {
    return;
  }

  try {
    const info = await lstat(filePath, { bigint: true });
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      (identity &&
        (info.dev !== identity.dev || info.ino !== identity.ino))
    ) {
      return;
    }
    await unlink(filePath);
  } catch {
    // Best-effort cleanup must not leak paths or overwrite the primary error.
  }
}

async function removeEmptyDirectoryIfSame(directory, identity) {
  if (!directory || !identity) {
    return;
  }

  try {
    const info = await lstat(directory, { bigint: true });
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      info.dev !== identity.dev ||
      info.ino !== identity.ino
    ) {
      return;
    }
    await rmdir(directory);
  } catch {
    // Leave a non-empty or concurrently replaced directory untouched.
  }
}

export async function saveIncoming(workspace, fileName, stream) {
  const root = await getWorkspaceRoot(workspace);
  const safeName = sanitizeIncomingName(fileName);
  if (!isAsyncIterable(stream)) {
    throw safeError('Invalid incoming stream');
  }

  let messageDirectory = null;
  let messageIdentity = null;
  let tempFile = null;
  let tempIdentity = null;
  let finalFile = null;
  let finalCreated = false;
  let handle = null;
  let inputFinished = false;
  let success = false;

  try {
    const inbox = await validateInbox(root, { create: true });
    const inboxBeforeCreate = await validateInbox(root, { create: false });
    if (inboxBeforeCreate !== inbox) {
      throw safeError('Inbox directory changed');
    }

    messageDirectory = await mkdtemp(path.join(inbox, 'msg-'));
    try {
      const draftInfo = await lstat(messageDirectory, { bigint: true });
      if (draftInfo.isDirectory() && !draftInfo.isSymbolicLink()) {
        messageIdentity = { dev: draftInfo.dev, ino: draftInfo.ino };
      }
    } catch {
      // validateCreatedDirectory below will report the safe failure.
    }

    const created = await validateCreatedDirectory(
      inbox,
      messageDirectory,
      'msg-',
    );
    messageDirectory = created.path;
    messageIdentity = { dev: created.dev, ino: created.ino };

    await chmod(messageDirectory, 0o700);
    const createdTemp = await createTempFile(messageDirectory);
    tempFile = createdTemp.path;
    handle = createdTemp.handle;

    const tempStat = await handle.stat({ bigint: true });
    if (!tempStat.isFile()) {
      throw safeError('Unable to create temporary file');
    }
    tempIdentity = { dev: tempStat.dev, ino: tempStat.ino };

    let totalBytes = 0;
    try {
      for await (const chunk of stream) {
        const buffer = chunkToBuffer(chunk);
        if (!buffer) {
          throw safeError('Invalid incoming stream data');
        }

        if (buffer.length > MAX_FILE_BYTES - totalBytes) {
          throw safeError('File too large');
        }

        if (buffer.length > 0) {
          await writeAll(handle, buffer);
          totalBytes += buffer.length;
        }
      }
      inputFinished = true;
    } catch (error) {
      if (error instanceof SafeFileError) {
        throw error;
      }
      throw safeError('Incoming stream failed');
    }

    const writtenStat = await handle.stat({ bigint: true });
    if (
      !writtenStat.isFile() ||
      writtenStat.dev !== tempIdentity.dev ||
      writtenStat.ino !== tempIdentity.ino ||
      writtenStat.nlink !== 1n ||
      writtenStat.size !== BigInt(totalBytes)
    ) {
      throw safeError('Temporary file changed during write');
    }

    await handle.close();
    handle = null;

    finalFile = await linkUnique(tempFile, messageDirectory, safeName);
    finalCreated = true;
    await unlink(tempFile);
    tempFile = null;

    const resolvedFinal = await resolveDetailed(
      root,
      path.relative(root.path, finalFile),
      {
        allowMissing: false,
        allowDirectory: false,
        enforceProtected: false,
      },
    );

    if (
      !resolvedFinal.stat ||
      !resolvedFinal.stat.isFile() ||
      resolvedFinal.stat.nlink !== 1n ||
      resolvedFinal.stat.dev !== tempIdentity.dev ||
      resolvedFinal.stat.ino !== tempIdentity.ino ||
      resolvedFinal.stat.size !== BigInt(totalBytes)
    ) {
      throw safeError('Incoming file changed before completion');
    }

    success = true;
    return resolvedFinal.path;
  } catch (error) {
    if (!inputFinished) {
      abortStream(stream);
    }

    if (error instanceof SafeFileError) {
      throw error;
    }
    throw safeError('Unable to save incoming file');
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure; cleanup below still runs.
      }
    }

    if (!success) {
      if (finalCreated) {
        await removeFileIfSame(finalFile, tempIdentity);
      }
      await removeFileIfSame(tempFile, tempIdentity);
      await removeEmptyDirectoryIfSame(messageDirectory, messageIdentity);
    }
  }
}

function sameFileState(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.isFile() === right.isFile() &&
    left.isDirectory() === right.isDirectory()
  );
}

export async function readOutgoing(workspace, relativePath) {
  const root = await getWorkspaceRoot(workspace);
  const resolved = await resolveDetailed(root, relativePath, {
    allowMissing: false,
    allowDirectory: false,
  });
  const before = resolved.stat;

  if (!before || !before.isFile()) {
    throw safeError('Unsafe file type');
  }
  if (before.nlink !== 1n) {
    throw safeError('Hard links are not allowed');
  }
  if (before.size > BigInt(MAX_FILE_BYTES)) {
    throw safeError('File too large');
  }

  let handle;
  try {
    handle = await open(
      resolved.requestedPath,
      fsConstants.O_RDONLY | NO_FOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      throw safeError('File not found');
    }
    if (hasErrorCode(error, 'ELOOP')) {
      throw safeError('Symbolic links are not allowed');
    }
    throw safeError('Unable to open outgoing file');
  }

  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameFileState(before, opened) || opened.nlink !== 1n) {
      throw safeError('File changed before read');
    }
    if (opened.size > BigInt(MAX_FILE_BYTES)) {
      throw safeError('File too large');
    }

    const chunks = [];
    let totalBytes = 0;

    while (true) {
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let result;
      try {
        result = await handle.read(buffer, 0, buffer.length, null);
      } catch {
        throw safeError('Unable to read outgoing file');
      }

      if (result.bytesRead === 0) {
        break;
      }

      totalBytes += result.bytesRead;
      if (totalBytes > MAX_FILE_BYTES) {
        throw safeError('File too large');
      }
      chunks.push(buffer.subarray(0, result.bytesRead));
    }

    const after = await handle.stat({ bigint: true });
    if (
      !sameFileState(opened, after) ||
      after.nlink !== 1n ||
      after.size !== BigInt(totalBytes)
    ) {
      throw safeError('File changed during read');
    }

    const rechecked = await resolveDetailed(root, relativePath, {
      allowMissing: false,
      allowDirectory: false,
    });
    if (
      !rechecked.stat ||
      !rechecked.stat.isFile() ||
      rechecked.stat.nlink !== 1n ||
      !sameFileState(rechecked.stat, after)
    ) {
      throw safeError('File changed during read');
    }

    const data = Buffer.concat(chunks, totalBytes);
    return {
      fileName: resolved.segments[resolved.segments.length - 1],
      data,
    };
  } catch (error) {
    if (error instanceof SafeFileError) {
      throw error;
    }
    throw safeError('Unable to read outgoing file');
  } finally {
    try {
      await handle.close();
    } catch {
      // The read result or primary error is already determined.
    }
  }
}
