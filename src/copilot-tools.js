import { constants as fsConstants } from 'node:fs';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const COPILOT_TOOL_NAMES = Object.freeze([
  'workspace_list',
  'workspace_read_text',
  'workspace_write_text',
]);

export const COPILOT_TOOL_NAME_SET = new Set(COPILOT_TOOL_NAMES);

const DEFAULT_MAX_LIST_ENTRIES = 200;
const DEFAULT_MAX_TEXT_READ_BYTES = 512 * 1024;
const DEFAULT_MAX_TEXT_WRITE_BYTES = 512 * 1024;
const NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const BLOCKED_WRITE_SEGMENTS = new Set([
  'inbox',
  'node_modules',
]);

const BLOCKED_WRITE_EXTENSIONS = new Set([
  '.7z',
  '.avi',
  '.avif',
  '.bin',
  '.bmp',
  '.dat',
  '.dll',
  '.doc',
  '.docm',
  '.docx',
  '.dylib',
  '.exe',
  '.gif',
  '.heic',
  '.ico',
  '.jpeg',
  '.jpg',
  '.mov',
  '.mp3',
  '.mp4',
  '.ods',
  '.odt',
  '.pdf',
  '.png',
  '.ppt',
  '.pptm',
  '.pptx',
  '.rar',
  '.so',
  '.tar',
  '.tgz',
  '.tif',
  '.tiff',
  '.webp',
  '.woff',
  '.woff2',
  '.xls',
  '.xlsb',
  '.xlsm',
  '.xlsx',
  '.zip',
]);

const LIST_PARAMETERS = {
  type: 'object',
  properties: {
    relativePath: {
      type: 'string',
      description: 'Workspace-relative directory path. Defaults to "." for the workspace root.',
    },
  },
  additionalProperties: false,
};

const READ_PARAMETERS = {
  type: 'object',
  properties: {
    relativePath: {
      type: 'string',
      description: 'Workspace-relative path of a UTF-8 text file.',
    },
  },
  required: ['relativePath'],
  additionalProperties: false,
};

const WRITE_PARAMETERS = {
  type: 'object',
  properties: {
    relativePath: {
      type: 'string',
      description: 'Workspace-relative path for a normal UTF-8 text file.',
    },
    content: {
      type: 'string',
      description: 'Complete UTF-8 text content to write.',
    },
  },
  required: ['relativePath', 'content'],
  additionalProperties: false,
};

export class CopilotToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CopilotToolError';
    this.code = code;
  }
}

function toolError(code, message) {
  return new CopilotToolError(code, message);
}

function validateLimit(name, value, fallback) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function hasUnsafeControl(value) {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}

function validateRelativePath(value, { optional = false } = {}) {
  if (value === undefined && optional) {
    return '.';
  }
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    hasUnsafeControl(value)
  ) {
    throw toolError('INVALID_PATH', 'A valid workspace-relative path is required.');
  }
  return value.replaceAll('\\', '/');
}

function toPosixRelative(value) {
  return value.split(path.sep).join('/');
}

function normalizeDisplayPath(value) {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/u, '');
  return normalized.length === 0 ? '.' : normalized;
}

function validateWritablePath(relativePath) {
  const segments = relativePath.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw toolError('PATH_NOT_WRITABLE', 'The workspace root cannot be written as a file.');
  }
  for (const segment of segments) {
    if (
      segment.startsWith('.') ||
      BLOCKED_WRITE_SEGMENTS.has(segment.toLowerCase())
    ) {
      throw toolError('PATH_NOT_WRITABLE', 'This path is not writable.');
    }
  }
  const extension = path.posix.extname(segments.at(-1)).toLowerCase();
  if (BLOCKED_WRITE_EXTENSIONS.has(extension)) {
    throw toolError('FILE_TYPE_NOT_WRITABLE', 'Only ordinary text files may be written.');
  }
}

function validateTextContent(content, maxBytes) {
  if (typeof content !== 'string') {
    throw toolError('INVALID_CONTENT', 'Text content must be a string.');
  }
  if (
    content.includes('\u0000') ||
    (typeof content.toWellFormed === 'function' && content.toWellFormed() !== content)
  ) {
    throw toolError('INVALID_CONTENT', 'Content is not valid Unicode text.');
  }
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > maxBytes) {
    throw toolError('CONTENT_TOO_LARGE', 'Text content is too large to write.');
  }
  return bytes;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasErrorCode(error, code) {
  return Boolean(error && typeof error === 'object' && error.code === code);
}

function requireSingleLinkFile(info, nonFileCode, nonFilePathMessage) {
  if (!info.isFile()) {
    throw toolError(nonFileCode, nonFilePathMessage);
  }
  if (info.nlink !== 1) {
    throw toolError('FILE_NOT_SINGLE_LINK', 'Hard-linked files are not allowed.');
  }
}

async function readBoundedText(fsApi, resolvedPath, maxBytes) {
  let handle;
  try {
    handle = await fsApi.open(resolvedPath, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch {
    throw toolError('FILE_READ_FAILED', 'Unable to read the requested file.');
  }

  try {
    let info;
    try {
      info = await handle.stat();
    } catch {
      throw toolError('FILE_READ_FAILED', 'Unable to inspect the requested file.');
    }
    requireSingleLinkFile(
      info,
      'NOT_A_FILE',
      'The requested path is not a regular file.',
    );
    if (info.size > maxBytes) {
      throw toolError('FILE_TOO_LARGE', 'The requested file is too large to read as text.');
    }

    const chunkSize = Math.max(1, Math.min(64 * 1024, maxBytes + 1));
    const buffer = Buffer.alloc(chunkSize);
    const chunks = [];
    let total = 0;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
      if (total > maxBytes) {
        throw toolError('FILE_TOO_LARGE', 'The requested file is too large to read as text.');
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }

    const bytes = Buffer.concat(chunks, total);
    if (bytes.includes(0)) {
      throw toolError('FILE_NOT_TEXT', 'The requested file is not ordinary UTF-8 text.');
    }
    try {
      return {
        text: UTF8_DECODER.decode(bytes),
        bytes: total,
      };
    } catch {
      throw toolError('FILE_NOT_TEXT', 'The requested file is not ordinary UTF-8 text.');
    }
  } finally {
    try {
      await handle.close();
    } catch {
      // The read result is already determined.
    }
  }
}

async function verifyExistingWritableTarget(fsApi, resolvedPath) {
  let handle;
  try {
    handle = await fsApi.open(resolvedPath, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return;
    }
    throw toolError('FILE_WRITE_FAILED', 'Unable to write the requested file.');
  }

  try {
    let info;
    try {
      info = await handle.stat();
    } catch {
      throw toolError('FILE_WRITE_FAILED', 'Unable to write the requested file.');
    }
    requireSingleLinkFile(
      info,
      'FILE_WRITE_FAILED',
      'Unable to write the requested file.',
    );
  } finally {
    try {
      await handle.close();
    } catch {
      // The validation result is already determined.
    }
  }
}

async function writeTextAtomically(fsApi, resolvedPath, bytes) {
  await verifyExistingWritableTarget(fsApi, resolvedPath);
  const parent = path.dirname(resolvedPath);
  const tempPath = path.join(
    parent,
    `.larkbridge-write-${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
  );
  let handle = null;
  let renamed = false;

  try {
    try {
      handle = await fsApi.open(
        tempPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      await handle.writeFile(bytes);
      if (typeof handle.sync === 'function') {
        await handle.sync();
      }
      await handle.close();
      handle = null;
      await fsApi.rename(tempPath, resolvedPath);
      renamed = true;
    } catch {
      throw toolError('FILE_WRITE_FAILED', 'Unable to write the requested file.');
    }
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Best-effort cleanup.
      }
    }
    if (!renamed) {
      try {
        await fsApi.unlink(tempPath);
      } catch {
        // The temporary file may not have been created.
      }
    }
  }
}

export function createWorkspaceTools({
  workspace,
  resolveWorkspacePath,
  fsApi = fs,
  limits = {},
} = {}) {
  if (
    typeof workspace !== 'string' ||
    workspace.length === 0 ||
    !path.isAbsolute(workspace) ||
    typeof resolveWorkspacePath !== 'function'
  ) {
    throw new TypeError('workspace and resolveWorkspacePath are required');
  }

  const maxListEntries = validateLimit(
    'limits.maxListEntries',
    limits.maxListEntries,
    DEFAULT_MAX_LIST_ENTRIES,
  );
  const maxTextReadBytes = validateLimit(
    'limits.maxTextReadBytes',
    limits.maxTextReadBytes,
    DEFAULT_MAX_TEXT_READ_BYTES,
  );
  const maxTextWriteBytes = validateLimit(
    'limits.maxTextWriteBytes',
    limits.maxTextWriteBytes,
    DEFAULT_MAX_TEXT_WRITE_BYTES,
  );
  let toolTail = Promise.resolve();

  function serialized(handler) {
    return (args) => {
      const run = toolTail.then(
        () => handler(args),
        () => handler(args),
      );
      toolTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };
  }

  async function resolvePath(relativePath, options) {
    try {
      return await resolveWorkspacePath(workspace, relativePath, options);
    } catch {
      throw toolError('PATH_REJECTED', 'The requested path is not allowed in the workspace.');
    }
  }

  async function listTool(rawArgs) {
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      throw toolError('INVALID_ARGUMENTS', 'Directory arguments must be an object.');
    }
    const relativePath = validateRelativePath(rawArgs?.relativePath, {
      optional: true,
    });
    const directoryPath = await resolvePath(relativePath, {
      allowDirectory: true,
    });

    let entries;
    try {
      entries = await fsApi.readdir(directoryPath, { withFileTypes: true });
    } catch {
      throw toolError('DIRECTORY_READ_FAILED', 'Unable to list the requested directory.');
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));

    const resultEntries = [];
    let truncated = false;
    for (const entry of entries) {
      if (resultEntries.length >= maxListEntries) {
        truncated = true;
        break;
      }
      if (
        typeof entry.name !== 'string' ||
        entry.name.length === 0 ||
        entry.name.startsWith('.') ||
        entry.isSymbolicLink()
      ) {
        continue;
      }

      const displayParent = normalizeDisplayPath(relativePath);
      const childRelative = displayParent === '.'
        ? entry.name
        : `${displayParent}/${entry.name}`;

      let childResolved;
      try {
        childResolved = await resolveWorkspacePath(
          workspace,
          childRelative,
          { allowDirectory: true },
        );
      } catch {
        continue;
      }

      let info;
      try {
        info = await fsApi.lstat(childResolved);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) {
        continue;
      }
      if (info.isDirectory()) {
        resultEntries.push({
          path: toPosixRelative(childRelative),
          type: 'directory',
        });
      } else if (info.isFile()) {
        resultEntries.push({
          path: toPosixRelative(childRelative),
          type: 'file',
          size: info.size,
        });
      }
    }

    return {
      path: normalizeDisplayPath(relativePath),
      entries: resultEntries,
      truncated,
    };
  }

  async function readTextTool(rawArgs) {
    if (!isPlainObject(rawArgs)) {
      throw toolError('INVALID_ARGUMENTS', 'Read arguments must be an object.');
    }
    const relativePath = validateRelativePath(rawArgs.relativePath);
    const resolvedPath = await resolvePath(relativePath, {
      allowDirectory: false,
    });
    const result = await readBoundedText(fsApi, resolvedPath, maxTextReadBytes);
    return {
      path: toPosixRelative(normalizeDisplayPath(relativePath)),
      content: result.text,
      bytes: result.bytes,
    };
  }

  async function writeTextTool(rawArgs) {
    if (!isPlainObject(rawArgs)) {
      throw toolError('INVALID_ARGUMENTS', 'Write arguments must be an object.');
    }
    const relativePath = validateRelativePath(rawArgs.relativePath);
    validateWritablePath(relativePath);
    const bytes = validateTextContent(rawArgs.content, maxTextWriteBytes);
    const resolvedPath = await resolvePath(relativePath, {
      allowMissing: true,
      allowDirectory: false,
    });
    await writeTextAtomically(fsApi, resolvedPath, bytes);
    return {
      path: toPosixRelative(normalizeDisplayPath(relativePath)),
      bytes: bytes.length,
    };
  }

  return [
    {
      name: 'workspace_list',
      description: 'List a directory inside the dedicated workspace. Does not read file contents.',
      parameters: LIST_PARAMETERS,
      idempotent: true,
      handler: serialized(listTool),
    },
    {
      name: 'workspace_read_text',
      description: 'Read a bounded ordinary UTF-8 text file inside the dedicated workspace.',
      parameters: READ_PARAMETERS,
      idempotent: true,
      handler: serialized(readTextTool),
    },
    {
      name: 'workspace_write_text',
      description: 'Create or replace a bounded ordinary UTF-8 text file inside the dedicated workspace.',
      parameters: WRITE_PARAMETERS,
      handler: serialized(writeTextTool),
    },
  ];
}
