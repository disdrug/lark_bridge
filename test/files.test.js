import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  MAX_FILE_BYTES,
  MAX_INCOMING_FILE_BYTES,
  MAX_OUTGOING_FILE_BYTES,
  isOutgoingPath,
  readOutgoing,
  resolveOutgoingPath,
  resolveWorkspacePath,
  saveIncoming,
} from '../src/files.js';

async function createWorkspace(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'lark-files-test-'));
  const workspace = path.join(base, '专用 workspace');
  await mkdir(workspace);
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return {
    base,
    workspace,
    canonicalWorkspace: await realpath(workspace),
  };
}

function streamOf(...chunks) {
  return Readable.from(chunks);
}

async function maybeSymlink(t, target, linkPath, type) {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && type === 'dir') {
      try {
        await symlink(target, linkPath, 'junction');
        return true;
      } catch (junctionError) {
        error = junctionError;
      }
    }
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) {
      t.skip(`Symbolic links unavailable: ${error.code}`);
      return false;
    }
    throw error;
  }
}

test('exports separate Feishu upload and non-range download limits', () => {
  assert.equal(MAX_OUTGOING_FILE_BYTES, 30 * 1000 * 1000);
  assert.equal(MAX_INCOMING_FILE_BYTES, 100 * 1000 * 1000 - 1);
  assert.equal(MAX_FILE_BYTES, MAX_OUTGOING_FILE_BYTES);
});

test('resolveWorkspacePath supports workspace root listing and nested non-hidden files', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  await mkdir(path.join(workspace, 'reports'));
  const nestedPath = path.join(workspace, 'reports', '季度 报告.xlsx');
  await writeFile(nestedPath, Buffer.from('fake-xlsx-content'));

  const root = await resolveWorkspacePath(workspace, '.', {
    allowDirectory: true,
  });
  assert.equal(root, canonicalWorkspace);
  assert.deepEqual((await readdir(root)).sort(), ['reports']);

  const nested = await resolveWorkspacePath(
    workspace,
    'reports/季度 报告.xlsx',
  );
  assert.equal(nested, await realpath(nestedPath));
  await assert.rejects(
    resolveWorkspacePath(workspace, 'reports\\季度 报告.xlsx'),
    /traversal/iu,
  );

  const nestedDirectory = await resolveWorkspacePath(workspace, 'reports', {
    allowDirectory: true,
  });
  assert.equal(nestedDirectory, await realpath(path.join(workspace, 'reports')));

  await assert.rejects(
    resolveWorkspacePath(workspace, '.', { allowDirectory: false }),
    /Directory path is not allowed/,
  );
  await assert.rejects(
    resolveWorkspacePath(workspace, 'reports'),
    /Directory path is not allowed/,
  );
  await assert.rejects(
    resolveWorkspacePath(workspace, 'reports/季度 报告.xlsx/', {
      allowDirectory: true,
    }),
    /Directory path is not allowed/u,
  );
  await assert.rejects(
    resolveWorkspacePath(workspace, 'reports/季度 报告.xlsx/.', {
      allowDirectory: true,
    }),
    /Directory path is not allowed/u,
  );
});

test('resolveWorkspacePath allows only a missing final file in an existing safe parent', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  await mkdir(path.join(workspace, 'reports'));

  const missing = await resolveWorkspacePath(
    workspace,
    'reports/new file.txt',
    { allowMissing: true },
  );
  assert.equal(missing, path.join(canonicalWorkspace, 'reports', 'new file.txt'));

  await assert.rejects(
    resolveWorkspacePath(workspace, 'reports/new file.txt'),
    /Path not found/,
  );
  await assert.rejects(
    resolveWorkspacePath(workspace, 'missing/new file.txt', {
      allowMissing: true,
    }),
    /Path not found/,
  );
});

test('workspace aliases canonicalize lark_file uploads and outgoing paths', async (t) => {
  const { base } = await createWorkspace(t);
  const realVar = path.join(base, 'private', 'var');
  const realWorkspace = path.join(realVar, 'workspace');
  await mkdir(realWorkspace, { recursive: true });

  const varAlias = path.join(base, 'var');
  if (!(await maybeSymlink(t, realVar, varAlias, 'dir'))) {
    return;
  }

  const workspaceAlias = path.join(varAlias, 'workspace');
  const canonicalWorkspace = await realpath(workspaceAlias);
  const siblingOutside = path.join(realVar, 'workspace-evil');
  await mkdir(siblingOutside);
  await writeFile(path.join(siblingOutside, 'outside.txt'), 'OUTSIDE_SENTINEL');

  const saved = await saveIncoming(
    workspaceAlias,
    '别名路径报告.xlsx',
    streamOf('alias-safe-content'),
  );
  assert.equal(
    saved.startsWith(canonicalWorkspace + path.sep),
    true,
  );

  const relative = path
    .relative(canonicalWorkspace, saved)
    .split(path.sep)
    .join('/');
  const segments = relative.split('/');
  assert.equal(segments[0], 'lark_file');
  assert.match(segments[1], /^msg-/u);
  assert.equal(segments[2], '别名路径报告.xlsx');

  const root = await resolveWorkspacePath(workspaceAlias, '.', {
    allowDirectory: true,
  });
  assert.equal(root, canonicalWorkspace);
  assert.deepEqual(await readdir(root), ['lark_file']);

  const incomingDirectory = await resolveWorkspacePath(
    workspaceAlias,
    'lark_file',
    { allowDirectory: true },
  );
  assert.equal(incomingDirectory, path.join(canonicalWorkspace, 'lark_file'));

  const messageDirectory = await resolveWorkspacePath(
    workspaceAlias,
    `lark_file/${segments[1]}`,
    { allowDirectory: true },
  );
  assert.equal(
    messageDirectory,
    path.join(canonicalWorkspace, 'lark_file', segments[1]),
  );

  const restrictedResolved = await resolveWorkspacePath(
    workspaceAlias,
    relative,
  );
  assert.equal(restrictedResolved, saved);

  const outgoing = await readOutgoing(workspaceAlias, relative);
  assert.equal(outgoing.fileName, '别名路径报告.xlsx');
  assert.equal(outgoing.data.toString('utf8'), 'alias-safe-content');
  const absoluteOutgoing = await readOutgoing(workspaceAlias, saved);
  assert.equal(absoluteOutgoing.data.toString('utf8'), 'alias-safe-content');
  assert.equal(
    await resolveOutgoingPath(workspaceAlias, relative),
    saved,
  );

  await assert.rejects(
    resolveWorkspacePath(
      workspaceAlias,
      '../workspace-evil/outside.txt',
    ),
    /Path traversal is not allowed/u,
  );

  const escapeLink = path.join(realWorkspace, 'escape-link');
  if (await maybeSymlink(t, siblingOutside, escapeLink, 'dir')) {
    await assert.rejects(
      resolveWorkspacePath(workspaceAlias, 'escape-link/outside.txt'),
      /Symbolic links are not allowed/u,
    );
    const followed = await readOutgoing(workspaceAlias, 'escape-link/outside.txt');
    assert.equal(followed.data.toString('utf8'), 'OUTSIDE_SENTINEL');
  }

  const internalIncomingLink = path.join(realWorkspace, 'lark-file-link');
  if (await maybeSymlink(t, incomingDirectory, internalIncomingLink, 'dir')) {
    await assert.rejects(
      resolveWorkspacePath(workspaceAlias, 'lark-file-link', {
        allowDirectory: true,
      }),
      /Symbolic links are not allowed/u,
    );
    const followed = await readOutgoing(
      workspaceAlias,
      `lark-file-link/${segments[1]}/${segments[2]}`,
    );
    assert.equal(followed.data.toString('utf8'), 'alias-safe-content');
  }
});

test('resolveWorkspacePath rejects traversal, hidden paths, encoded bypasses and absolute paths', async (t) => {
  const { workspace } = await createWorkspace(t);
  await mkdir(path.join(workspace, 'safe'));
  await writeFile(path.join(workspace, 'safe', 'ok.txt'), 'ok');
  await mkdir(path.join(workspace, '.hidden'));
  await writeFile(path.join(workspace, '.env'), 'FAKE_SENTINEL=1');

  const rejected = [
    ['../outside.txt', /traversal/iu],
    ['safe/../../outside.txt', /traversal/iu],
    ['.hidden/file.txt', /Unsafe path segment/u],
    ['.env', /Unsafe path segment/u],
    ['%2e%2e%2foutside.txt', /traversal/iu],
    ['%252e%252e%255coutside.txt', /traversal/iu],
    ['~/.ssh/id_rsa', /relative/iu],
    ['/etc/passwd', /relative/iu],
    ['file:///private/example.txt', /relative/iu],
    ['safe/\u0000bad', /Invalid path/iu],
  ];

  for (const [candidate, pattern] of rejected) {
    await assert.rejects(
      resolveWorkspacePath(workspace, candidate),
      pattern,
      candidate,
    );
  }
});

test('resolveWorkspacePath rejects sensitive configuration, logs, databases and keys', async (t) => {
  const { workspace } = await createWorkspace(t);
  const names = [
    'config.json',
    'config.local.json',
    'config.json.bak',
    'app-config.prod.json',
    'client-secret.txt',
    'refresh-token.json',
    'production.env',
    'logs/today.txt',
    'state/job.json',
    'queue.sqlite',
    'queue.sqlite3-wal',
    'data.db.backup',
    'deploy.pem',
    'id_ed25519',
    'LarkBridgeMac/app/runtime.js',
    'runtime/lock',
  ];

  for (const name of names) {
    await assert.rejects(
      resolveWorkspacePath(workspace, name, { allowMissing: true }),
      /Protected path is not allowed/u,
      name,
    );
  }
});

test('saveIncoming writes Chinese Office and ordinary files into fresh lark_file directories', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  const cases = [
    ['季度 预算.xlsx', Buffer.from('xlsx bytes')],
    ['产品 发布.pptx', Buffer.from('pptx bytes')],
    ['截图 图片.png', Buffer.from([0, 1, 2, 3, 255])],
    ['普通文件.txt', Buffer.from('plain text')],
  ];

  for (const [name, content] of cases) {
    const saved = await saveIncoming(
      workspace,
      name,
      streamOf(content.subarray(0, 2), content.subarray(2)),
    );

    assert.ok(path.isAbsolute(saved));
    assert.ok(saved.startsWith(canonicalWorkspace + path.sep));
    assert.equal(path.basename(saved), name);

    const relative = path.relative(canonicalWorkspace, saved);
    const portableRelative = relative.split(path.sep).join('/');
    const parts = relative.split(path.sep);
    assert.equal(parts[0], 'lark_file');
    assert.equal(parts.length, 3);
    assert.match(parts[1], /^msg-/u);
    assert.deepEqual(await readFile(saved), content);
    assert.equal(
      await resolveWorkspacePath(workspace, portableRelative),
      saved,
    );
  }
});

test('saveIncoming accepts async iterables and empty files', async (t) => {
  const { workspace } = await createWorkspace(t);
  const chunks = [Buffer.from('async '), 'iterable'];

  const iterable = {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  };

  const saved = await saveIncoming(workspace, 'result.txt', iterable);
  assert.equal(await readFile(saved, 'utf8'), 'async iterable');

  const empty = await saveIncoming(workspace, 'empty.bin', streamOf());
  assert.equal((await readFile(empty)).length, 0);
});

test('saveIncoming sanitizes unsafe names and never overwrites duplicate names', async (t) => {
  const { workspace } = await createWorkspace(t);
  const unsafeName = '../../CON:报告\u0007 2026?.xlsx';

  const first = await saveIncoming(workspace, unsafeName, streamOf('first'));
  const second = await saveIncoming(workspace, unsafeName, streamOf('second'));

  assert.notEqual(first, second);
  assert.notEqual(path.dirname(first), path.dirname(second));
  assert.ok(path.basename(first).endsWith('.xlsx'));
  assert.ok(!/[\/\\<>:"|?*\u0000-\u001f]/u.test(path.basename(first)));
  assert.ok(!path.basename(first).startsWith('.'));
  assert.ok(!/^CON(?:\..*)?$/iu.test(path.basename(first)));
  assert.equal(await readFile(first, 'utf8'), 'first');
  assert.equal(await readFile(second, 'utf8'), 'second');
});

test('saveIncoming uses lark_file and leaves legacy inbox and existing files untouched', async (t) => {
  const { workspace } = await createWorkspace(t);
  const incomingDirectory = path.join(workspace, 'lark_file');
  const legacyFile = path.join(workspace, 'inbox', 'msg-legacy', 'legacy.xlsx');
  const originalFile = path.join(workspace, 'original.txt');
  const existingUpload = path.join(
    incomingDirectory,
    'msg-existing',
    'report.xlsx',
  );
  const existingRootFile = path.join(incomingDirectory, 'report.xlsx');
  await mkdir(path.dirname(legacyFile), { recursive: true });
  await mkdir(path.dirname(existingUpload), { recursive: true });
  await writeFile(legacyFile, 'legacy bytes');
  await writeFile(originalFile, 'original bytes');
  await writeFile(existingUpload, 'existing upload bytes');
  await writeFile(existingRootFile, 'existing root bytes');

  const first = await saveIncoming(
    workspace,
    'report.xlsx',
    streamOf('first upload'),
  );
  const second = await saveIncoming(
    workspace,
    'report.xlsx',
    streamOf('second upload'),
  );

  assert.notEqual(first, second);
  assert.notEqual(first, existingUpload);
  assert.notEqual(second, existingUpload);
  assert.notEqual(first, existingRootFile);
  assert.notEqual(second, existingRootFile);
  const canonicalIncomingDirectory = await realpath(incomingDirectory);
  for (const saved of [first, second]) {
    assert.equal(path.dirname(path.dirname(saved)), canonicalIncomingDirectory);
    assert.equal(path.basename(path.dirname(saved)).startsWith('msg-'), true);
    assert.equal(path.basename(saved), 'report.xlsx');
  }
  assert.equal(await readFile(first, 'utf8'), 'first upload');
  assert.equal(await readFile(second, 'utf8'), 'second upload');
  assert.equal(await readFile(existingUpload, 'utf8'), 'existing upload bytes');
  assert.equal(await readFile(existingRootFile, 'utf8'), 'existing root bytes');
  assert.equal(await readFile(legacyFile, 'utf8'), 'legacy bytes');
  assert.equal(await readFile(originalFile, 'utf8'), 'original bytes');
});

test('saveIncoming rejects a symlink lark_file root while absolute outgoing reads still work', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  const outsideFile = path.join(outside, 'outside.txt');
  const symlinkRoot = path.join(workspace, 'lark_file');
  await mkdir(outside);
  await writeFile(outsideFile, 'outside sentinel');
  if (!(await maybeSymlink(t, outside, symlinkRoot, 'dir'))) {
    return;
  }

  await assert.rejects(
    resolveWorkspacePath(symlinkRoot, '.', { allowDirectory: true }),
    /Invalid workspace/u,
  );
  await assert.rejects(
    saveIncoming(workspace, 'blocked.txt', streamOf('blocked')),
    /Invalid lark_file directory/u,
  );
  const outgoing = await readOutgoing(workspace, outsideFile);
  assert.equal(outgoing.data.toString('utf8'), 'outside sentinel');
  assert.deepEqual(await readdir(outside), ['outside.txt']);
});

test('saveIncoming and readOutgoing allow sensitive-looking ordinary files', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  const saved = await saveIncoming(
    workspace,
    'config.json',
    streamOf('{"fake":true}'),
  );

  assert.equal(path.basename(saved), 'config.json');
  assert.equal(await readFile(saved, 'utf8'), '{"fake":true}');
  const relative = path.relative(canonicalWorkspace, saved).split(path.sep).join('/');
  assert.equal((await readOutgoing(workspace, relative)).data.toString('utf8'), '{"fake":true}');
  assert.equal((await readOutgoing(workspace, saved)).data.toString('utf8'), '{"fake":true}');
});

test('saveIncoming enforces the Feishu non-range download limit without residue', async (t) => {
  const { workspace } = await createWorkspace(t);
  const exactChunk = Buffer.alloc(1024 * 1024);
  const exactChunks = Array.from(
    { length: Math.floor(MAX_INCOMING_FILE_BYTES / exactChunk.length) },
    () => exactChunk,
  );
  const remainder = MAX_INCOMING_FILE_BYTES % exactChunk.length;
  if (remainder > 0) exactChunks.push(exactChunk.subarray(0, remainder));
  const exactPath = await saveIncoming(
    workspace,
    'exact.bin',
    Readable.from(exactChunks),
  );
  assert.equal((await lstat(exactPath)).size, MAX_INCOMING_FILE_BYTES);

  let chunksRequested = 0;
  let returnCalled = false;
  const chunk = Buffer.alloc(4 * 1024 * 1024);
  const overflowChunks = Math.floor(MAX_INCOMING_FILE_BYTES / chunk.length) + 1;
  const oversized = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          chunksRequested += 1;
          return {
            done: false,
            value: chunk,
          };
        },
        async return() {
          returnCalled = true;
          return { done: true, value: undefined };
        },
      };
    },
  };

  const incomingEntriesBefore = await readdir(path.join(workspace, 'lark_file'));
  await assert.rejects(
    saveIncoming(workspace, 'oversized.bin', oversized),
    /File too large/u,
  );
  const incomingEntriesAfter = await readdir(path.join(workspace, 'lark_file'));

  assert.equal(returnCalled, true);
  assert.equal(chunksRequested, overflowChunks);
  assert.deepEqual(incomingEntriesAfter, incomingEntriesBefore);
});

test('saveIncoming cleans partial files and does not leak stream error content', async (t) => {
  const { workspace } = await createWorkspace(t);
  const sentinel = 'DO_NOT_ECHO_STREAM_SECRET';
  const failingStream = Readable.from(
    (async function* failing() {
      yield Buffer.from('partial');
      throw new Error(`upstream failed: ${sentinel}`);
    })(),
  );

  await assert.rejects(saveIncoming(workspace, 'partial.txt', failingStream), (error) => {
    assert.match(error.message, /Incoming stream failed/u);
    assert.ok(!error.message.includes(sentinel));
    assert.equal(error.cause, undefined);
    return true;
  });

  assert.deepEqual(await readdir(path.join(workspace, 'lark_file')), []);
});

test('saveIncoming rejects a symlink lark_file directory without writing to its target', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  if (!(await maybeSymlink(t, outside, path.join(workspace, 'lark_file'), 'dir'))) {
    return;
  }

  await assert.rejects(
    saveIncoming(workspace, 'file.txt', streamOf('blocked')),
    /Invalid lark_file directory/u,
  );
  assert.deepEqual(await readdir(outside), []);
});

test('outgoing paths follow linked directories to readable ordinary files', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  const outsideFile = path.join(outside, 'outside-data.txt');
  await mkdir(outside);
  await writeFile(outsideFile, 'OUTSIDE_SENTINEL');
  await mkdir(path.join(workspace, 'real-dir'));

  if (!(await maybeSymlink(t, outside, path.join(workspace, 'linked-dir'), 'dir'))) {
    return;
  }

  await assert.rejects(
    resolveWorkspacePath(workspace, 'linked-dir/outside-data.txt'),
    /Symbolic links are not allowed/u,
  );
  const relative = await readOutgoing(workspace, 'linked-dir/outside-data.txt');
  assert.equal(relative.data.toString('utf8'), 'OUTSIDE_SENTINEL');
  const absolute = await readOutgoing(
    workspace,
    path.join(workspace, 'linked-dir', 'outside-data.txt'),
  );
  assert.equal(absolute.data.toString('utf8'), 'OUTSIDE_SENTINEL');
  await assert.rejects(
    readOutgoing(workspace, 'real-dir'),
    /Directory path is not allowed/u,
  );
  await assert.rejects(
    readOutgoing(workspace, path.join(workspace, 'real-dir')),
    /Directory path is not allowed/u,
  );
});

test('resolveWorkspacePath rejects symbolic file links while readOutgoing follows them', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  const outsideFile = path.join(outside, 'outside-data.txt');
  const linkedFile = path.join(workspace, 'linked.txt');
  await mkdir(outside);
  await writeFile(outsideFile, 'OUTSIDE_SENTINEL');

  if (!(await maybeSymlink(t, outsideFile, linkedFile, 'file'))) {
    return;
  }

  await assert.rejects(
    resolveWorkspacePath(workspace, 'linked.txt'),
    /Symbolic links are not allowed/u,
  );
  for (const candidate of ['linked.txt', linkedFile]) {
    const result = await readOutgoing(workspace, candidate);
    assert.equal(result.fileName, 'linked.txt');
    assert.equal(result.data.toString('utf8'), 'OUTSIDE_SENTINEL');
  }
});

test('readOutgoing returns exact Buffer data for relative and absolute paths', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  await mkdir(path.join(workspace, '交付 文件'));
  const content = Buffer.from([0, 10, 20, 30, 255, 128, 1, 2, 3]);
  const fileName = '最终 结果.pptx';
  const filePath = path.join(workspace, '交付 文件', fileName);
  await writeFile(filePath, content);

  for (const candidate of ['交付 文件/最终 结果.pptx', filePath]) {
    const result = await readOutgoing(workspace, candidate);
    assert.equal(result.fileName, fileName);
    assert.ok(Buffer.isBuffer(result.data));
    assert.deepEqual(result.data, content);
    assert.equal(
      createHash('sha256').update(result.data).digest('hex'),
      createHash('sha256').update(content).digest('hex'),
    );
  }
  assert.equal(
    await resolveWorkspacePath(workspace, '交付 文件/最终 结果.pptx'),
    path.join(canonicalWorkspace, '交付 文件', fileName),
  );
  assert.equal(
    await resolveOutgoingPath(workspace, filePath),
    await realpath(filePath),
  );
});

test('readOutgoing accepts hidden, sensitive-looking and outside ordinary files', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const files = [
    ['.env', 'FAKE_SENTINEL'],
    ['config.json', '{"fake":true}'],
    ['audit.log', 'fake log'],
    [path.join('state', 'job.json'), '{}'],
  ];
  for (const [relative, content] of files) {
    const filePath = path.join(workspace, relative);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
    assert.equal((await readOutgoing(workspace, relative)).data.toString('utf8'), content);
    assert.equal((await readOutgoing(workspace, filePath)).data.toString('utf8'), content);
  }

  const outsideFile = path.join(base, 'outside.txt');
  await writeFile(outsideFile, 'OUTSIDE_SENTINEL');
  const outside = await readOutgoing(workspace, outsideFile);
  assert.equal(outside.fileName, 'outside.txt');
  assert.equal(outside.data.toString('utf8'), 'OUTSIDE_SENTINEL');

  await assert.rejects(
    resolveWorkspacePath(workspace, 'config.json'),
    /Protected path is not allowed/u,
  );
});

test('isOutgoingPath and resolveOutgoingPath support absolute and workspace-relative paths', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const relativePath = path.join(workspace, 'nested', 'report.txt');
  const outsidePath = path.join(base, 'outside.txt');
  await mkdir(path.dirname(relativePath));
  await writeFile(relativePath, 'report');
  await writeFile(outsidePath, 'outside');

  assert.equal(isOutgoingPath(path.join(workspace, 'report.txt')), true);
  assert.equal(isOutgoingPath('nested/config.json'), true);
  assert.equal(isOutgoingPath(relativePath), true);
  assert.equal(isOutgoingPath(outsidePath), true);
  assert.equal(isOutgoingPath('../outside.txt'), false);
  assert.equal(isOutgoingPath('nested/../../outside.txt'), false);
  assert.equal(isOutgoingPath(''), false);
  assert.equal(isOutgoingPath(123), false);
  assert.equal(isOutgoingPath('bad\u0000path'), false);
  assert.equal(isOutgoingPath(path.join(workspace, 'nested') + path.sep), false);

  assert.equal(
    await resolveOutgoingPath(workspace, 'nested/report.txt'),
    await realpath(relativePath),
  );
  assert.equal(
    await resolveOutgoingPath(workspace, relativePath),
    await realpath(relativePath),
  );
  assert.equal(await resolveOutgoingPath(workspace, outsidePath), await realpath(outsidePath));
  await assert.rejects(
    resolveOutgoingPath(workspace, 'nested/missing.txt'),
    /Path not found/u,
  );
});

test('readOutgoing rejects traversal, missing paths, invalid input and oversized files', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outsideFile = path.join(base, 'outside.txt');
  const missing = path.join(base, 'missing.txt');
  const oversized = path.join(workspace, 'oversized.bin');
  await writeFile(outsideFile, 'outside');
  await writeFile(oversized, '');
  await truncate(oversized, MAX_OUTGOING_FILE_BYTES + 1);

  await assert.rejects(
    readOutgoing(workspace, '../outside.txt'),
    /Path traversal is not allowed/u,
  );
  await assert.rejects(
    readOutgoing(workspace, missing),
    /Path not found/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'missing.txt'),
    /Path not found/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'bad\u0000path'),
    /Invalid path/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'oversized.bin'),
    /File too large/u,
  );
  await assert.rejects(
    readOutgoing(workspace, oversized),
    /File too large/u,
  );

  const absoluteOutside = await readOutgoing(workspace, outsideFile);
  assert.equal(absoluteOutside.data.toString('utf8'), 'outside');
});

test('readOutgoing accepts the maximum Feishu upload size', async (t) => {
  const { workspace } = await createWorkspace(t);
  const filePath = path.join(workspace, 'exact.bin');
  const content = Buffer.alloc(MAX_OUTGOING_FILE_BYTES, 0x5a);
  await writeFile(filePath, content);

  const result = await readOutgoing(workspace, 'exact.bin');
  assert.equal(result.fileName, 'exact.bin');
  assert.equal(result.data.length, MAX_OUTGOING_FILE_BYTES);
  assert.equal(result.data[0], 0x5a);
  assert.equal(result.data.at(-1), 0x5a);
});

test('readOutgoing accepts hard-linked files by relative and absolute path', async (t) => {
  const { workspace } = await createWorkspace(t);
  const original = path.join(workspace, 'original.txt');
  const alias = path.join(workspace, 'alias.txt');
  await writeFile(original, 'hard-link sentinel');
  await link(original, alias);

  for (const candidate of ['alias.txt', alias, 'original.txt', original]) {
    const result = await readOutgoing(workspace, candidate);
    assert.equal(result.data.toString('utf8'), 'hard-link sentinel');
  }
});
