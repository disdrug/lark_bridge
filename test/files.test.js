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
  readOutgoing,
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
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) {
      t.skip(`Symbolic links unavailable: ${error.code}`);
      return false;
    }
    throw error;
  }
}

test('exports the bidirectional 20 MiB limit', () => {
  assert.equal(MAX_FILE_BYTES, 20 * 1024 * 1024);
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

test('workspace path aliases canonicalize inbox paths for /send and restricted tools', async (t) => {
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
  assert.equal(segments[0], 'inbox');
  assert.match(segments[1], /^msg-/u);
  assert.equal(segments[2], '别名路径报告.xlsx');

  const root = await resolveWorkspacePath(workspaceAlias, '.', {
    allowDirectory: true,
  });
  assert.equal(root, canonicalWorkspace);
  assert.deepEqual(await readdir(root), ['inbox']);

  const inbox = await resolveWorkspacePath(workspaceAlias, 'inbox', {
    allowDirectory: true,
  });
  assert.equal(inbox, path.join(canonicalWorkspace, 'inbox'));

  const messageDirectory = await resolveWorkspacePath(
    workspaceAlias,
    `inbox/${segments[1]}`,
    { allowDirectory: true },
  );
  assert.equal(
    messageDirectory,
    path.join(canonicalWorkspace, 'inbox', segments[1]),
  );

  const restrictedResolved = await resolveWorkspacePath(
    workspaceAlias,
    relative,
  );
  assert.equal(restrictedResolved, saved);

  const outgoing = await readOutgoing(workspaceAlias, relative);
  assert.equal(outgoing.fileName, '别名路径报告.xlsx');
  assert.equal(outgoing.data.toString('utf8'), 'alias-safe-content');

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
    await assert.rejects(
      readOutgoing(workspaceAlias, 'escape-link/outside.txt'),
      /Symbolic links are not allowed/u,
    );
  }

  const internalInboxLink = path.join(realWorkspace, 'inbox-link');
  if (await maybeSymlink(t, inbox, internalInboxLink, 'dir')) {
    await assert.rejects(
      resolveWorkspacePath(workspaceAlias, 'inbox-link', {
        allowDirectory: true,
      }),
      /Symbolic links are not allowed/u,
    );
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

test('saveIncoming writes Chinese Office and ordinary files into fresh inbox directories', async (t) => {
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
    const parts = relative.split(path.sep);
    assert.equal(parts[0], 'inbox');
    assert.equal(parts.length, 3);
    assert.match(parts[1], /^msg-/u);
    assert.deepEqual(await readFile(saved), content);
    assert.equal(
      await resolveWorkspacePath(workspace, relative),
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

test('saveIncoming under lark_file keeps legacy inbox and original files untouched', async (t) => {
  const { workspace } = await createWorkspace(t);
  const fileRoot = path.join(workspace, 'lark_file');
  const legacyFile = path.join(workspace, 'inbox', 'msg-legacy', 'legacy.xlsx');
  const originalFile = path.join(workspace, 'original.txt');
  const existingUpload = path.join(
    fileRoot,
    'inbox',
    'msg-existing',
    'report.xlsx',
  );
  await mkdir(path.dirname(legacyFile), { recursive: true });
  await mkdir(path.dirname(existingUpload), { recursive: true });
  await writeFile(legacyFile, 'legacy bytes');
  await writeFile(originalFile, 'original bytes');
  await writeFile(existingUpload, 'existing upload bytes');

  const first = await saveIncoming(
    fileRoot,
    'report.xlsx',
    streamOf('first upload'),
  );
  const second = await saveIncoming(
    fileRoot,
    'report.xlsx',
    streamOf('second upload'),
  );

  assert.notEqual(first, second);
  assert.notEqual(first, existingUpload);
  assert.notEqual(second, existingUpload);
  for (const saved of [first, second]) {
    assert.equal(path.dirname(path.dirname(saved)), path.join(fileRoot, 'inbox'));
    assert.equal(path.basename(path.dirname(saved)).startsWith('msg-'), true);
    assert.equal(path.basename(saved), 'report.xlsx');
  }
  assert.equal(await readFile(first, 'utf8'), 'first upload');
  assert.equal(await readFile(second, 'utf8'), 'second upload');
  assert.equal(await readFile(existingUpload, 'utf8'), 'existing upload bytes');
  assert.equal(await readFile(legacyFile, 'utf8'), 'legacy bytes');
  assert.equal(await readFile(originalFile, 'utf8'), 'original bytes');
});

test('file tools reject a symlink lark_file root without touching its target', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  const symlinkRoot = path.join(workspace, 'lark_file');
  await mkdir(outside);
  await writeFile(path.join(outside, 'outside.txt'), 'outside sentinel');
  if (!(await maybeSymlink(t, outside, symlinkRoot, 'dir'))) {
    return;
  }

  await assert.rejects(
    resolveWorkspacePath(symlinkRoot, '.', { allowDirectory: true }),
    /Invalid workspace/u,
  );
  await assert.rejects(
    saveIncoming(symlinkRoot, 'blocked.txt', streamOf('blocked')),
    /Invalid workspace/u,
  );
  await assert.rejects(
    readOutgoing(symlinkRoot, 'outside.txt'),
    /Invalid workspace/u,
  );
  assert.deepEqual(await readdir(outside), ['outside.txt']);
  assert.equal(
    await readFile(path.join(outside, 'outside.txt'), 'utf8'),
    'outside sentinel',
  );
});

test('saveIncoming allows sensitive-looking names inside inbox while outgoing rejects them', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  const saved = await saveIncoming(
    workspace,
    'config.json',
    streamOf('{"fake":true}'),
  );

  assert.equal(path.basename(saved), 'config.json');
  assert.equal(await readFile(saved, 'utf8'), '{"fake":true}');
  const relative = path.relative(canonicalWorkspace, saved);
  await assert.rejects(
    readOutgoing(workspace, relative),
    /Protected path is not allowed/u,
  );
});

test('saveIncoming accepts exactly MAX_FILE_BYTES and aborts early above it without residue', async (t) => {
  const { workspace } = await createWorkspace(t);
  const exactPath = await saveIncoming(
    workspace,
    'exact.bin',
    Readable.from(
      Array.from({ length: 20 }, () => Buffer.alloc(1024 * 1024)),
    ),
  );
  assert.equal((await lstat(exactPath)).size, MAX_FILE_BYTES);

  let chunksRequested = 0;
  let returnCalled = false;
  const oversized = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          chunksRequested += 1;
          return {
            done: false,
            value: Buffer.alloc(4 * 1024 * 1024),
          };
        },
        async return() {
          returnCalled = true;
          return { done: true, value: undefined };
        },
      };
    },
  };

  const inboxEntriesBefore = await readdir(path.join(workspace, 'inbox'));
  await assert.rejects(
    saveIncoming(workspace, 'oversized.bin', oversized),
    /File too large/u,
  );
  const inboxEntriesAfter = await readdir(path.join(workspace, 'inbox'));

  assert.equal(returnCalled, true);
  assert.equal(chunksRequested, 6);
  assert.deepEqual(inboxEntriesAfter, inboxEntriesBefore);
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

  assert.deepEqual(await readdir(path.join(workspace, 'inbox')), []);
});

test('saveIncoming rejects a symlink inbox without writing to its target', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  if (!(await maybeSymlink(t, outside, path.join(workspace, 'inbox'), 'dir'))) {
    return;
  }

  await assert.rejects(
    saveIncoming(workspace, 'file.txt', streamOf('blocked')),
    /Invalid inbox directory/u,
  );
  assert.deepEqual(await readdir(outside), []);
});

test('resolveWorkspacePath and readOutgoing reject linked directories and directories', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'outside-data.txt'), 'OUTSIDE_SENTINEL');
  await mkdir(path.join(workspace, 'real-dir'));

  if (!(await maybeSymlink(t, outside, path.join(workspace, 'linked-dir'), 'dir'))) {
    return;
  }

  await assert.rejects(
    resolveWorkspacePath(workspace, 'linked-dir/outside-data.txt'),
    /Symbolic links are not allowed/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'linked-dir/outside-data.txt'),
    /Symbolic links are not allowed/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'real-dir'),
    /Directory path is not allowed/u,
  );
});

test('resolveWorkspacePath and readOutgoing reject symbolic file links', async (t) => {
  const { base, workspace } = await createWorkspace(t);
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'outside-data.txt'), 'OUTSIDE_SENTINEL');

  if (
    !(await maybeSymlink(
      t,
      path.join(outside, 'outside-data.txt'),
      path.join(workspace, 'linked.txt'),
      'file',
    ))
  ) {
    return;
  }

  await assert.rejects(
    resolveWorkspacePath(workspace, 'linked.txt'),
    /Symbolic links are not allowed/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'linked.txt'),
    /Symbolic links are not allowed/u,
  );
});

test('readOutgoing returns exact Buffer data for a normal nested file', async (t) => {
  const { workspace, canonicalWorkspace } = await createWorkspace(t);
  await mkdir(path.join(workspace, '交付 文件'));
  const content = Buffer.from([0, 10, 20, 30, 255, 128, 1, 2, 3]);
  const fileName = '最终 结果.pptx';
  const filePath = path.join(workspace, '交付 文件', fileName);
  await writeFile(filePath, content);

  const result = await readOutgoing(workspace, '交付 文件/最终 结果.pptx');
  assert.equal(result.fileName, fileName);
  assert.ok(Buffer.isBuffer(result.data));
  assert.deepEqual(result.data, content);
  assert.equal(
    createHash('sha256').update(result.data).digest('hex'),
    createHash('sha256').update(content).digest('hex'),
  );
  assert.equal(
    await resolveWorkspacePath(workspace, '交付 文件/最终 结果.pptx'),
    path.join(canonicalWorkspace, '交付 文件', fileName),
  );
});

test('readOutgoing rejects hidden, sensitive, traversal and oversized files', async (t) => {
  const { workspace } = await createWorkspace(t);
  await writeFile(path.join(workspace, '.env'), 'FAKE_SENTINEL');
  await writeFile(path.join(workspace, 'config.json'), '{"fake":true}');
  await writeFile(path.join(workspace, 'audit.log'), 'fake log');
  await mkdir(path.join(workspace, 'state'));
  await writeFile(path.join(workspace, 'state', 'job.json'), '{}');
  const oversized = path.join(workspace, 'oversized.bin');
  await writeFile(oversized, '');
  await truncate(oversized, MAX_FILE_BYTES + 1);

  const rejected = [
    '.env',
    '.hidden',
    'config.json',
    'audit.log',
    'state/job.json',
    '../outside.txt',
    '%2e%2e%2foutside.txt',
    path.join(workspace, 'clover.txt'),
  ];

  for (const candidate of rejected) {
    await assert.rejects(readOutgoing(workspace, candidate), candidate);
  }

  await assert.rejects(readOutgoing(workspace, 'oversized.bin'), /File too large/u);
});

test('readOutgoing accepts exactly MAX_FILE_BYTES', async (t) => {
  const { workspace } = await createWorkspace(t);
  const filePath = path.join(workspace, 'exact.bin');
  const content = Buffer.alloc(MAX_FILE_BYTES, 0x5a);
  await writeFile(filePath, content);

  const result = await readOutgoing(workspace, 'exact.bin');
  assert.equal(result.fileName, 'exact.bin');
  assert.equal(result.data.length, MAX_FILE_BYTES);
  assert.equal(result.data[0], 0x5a);
  assert.equal(result.data.at(-1), 0x5a);
});

test('readOutgoing rejects hard-linked files', async (t) => {
  const { workspace } = await createWorkspace(t);
  const original = path.join(workspace, 'original.txt');
  const alias = path.join(workspace, 'alias.txt');
  await writeFile(original, 'hard-link sentinel');
  await link(original, alias);

  await assert.rejects(
    readOutgoing(workspace, 'alias.txt'),
    /Hard links are not allowed/u,
  );
  await assert.rejects(
    readOutgoing(workspace, 'original.txt'),
    /Hard links are not allowed/u,
  );
});
