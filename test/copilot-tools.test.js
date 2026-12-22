import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COPILOT_TOOL_NAMES,
  createWorkspaceTools,
} from '../src/copilot-tools.js';
import { resolveWorkspacePath } from '../src/files.js';

async function createWorkspaceFixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'lark-copilot-tools-test-'));
  const workspace = path.join(base, 'workspace');
  await mkdir(workspace);
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return { base, workspace };
}

async function createWorkspace(t) {
  return (await createWorkspaceFixture(t)).workspace;
}

function createTools(workspace, limits = {}) {
  const definitions = createWorkspaceTools({
    workspace,
    resolveWorkspacePath,
    limits,
  });
  return Object.fromEntries(definitions.map((tool) => [tool.name, tool]));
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

test('exposes exactly three minimal workspace tools', async (t) => {
  const workspace = await createWorkspace(t);
  const definitions = createWorkspaceTools({
    workspace,
    resolveWorkspacePath,
  });

  assert.deepEqual(
    definitions.map((tool) => tool.name),
    COPILOT_TOOL_NAMES,
  );
  assert.deepEqual([...COPILOT_TOOL_NAMES].sort(), [
    'workspace_list',
    'workspace_read_text',
    'workspace_write_text',
  ]);
  for (const tool of definitions) {
    assert.equal(typeof tool.handler, 'function');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.skipPermission, undefined);
  }
});

test('workspace_list lists safe files and preserves image/Office paths without reading them', async (t) => {
  const workspace = await createWorkspace(t);
  await mkdir(path.join(workspace, 'notes'));
  await mkdir(path.join(workspace, 'inbox'));
  await writeFile(path.join(workspace, 'notes', 'plain.txt'), 'text');
  await writeFile(path.join(workspace, 'inbox', 'photo.png'), Buffer.from([0x89, 0x50, 0x00]));
  await writeFile(path.join(workspace, 'inbox', 'sheet.xlsx'), Buffer.from([0x50, 0x4b, 0x00]));
  await writeFile(path.join(workspace, '.hidden'), 'hidden');

  const tools = createTools(workspace);
  const root = await tools.workspace_list.handler();
  assert.equal(root.path, '.');
  assert.deepEqual(root.entries.map((entry) => entry.path), ['inbox', 'notes']);
  assert.equal(root.truncated, false);

  const inbox = await tools.workspace_list.handler({ relativePath: 'inbox' });
  assert.deepEqual(
    inbox.entries.map((entry) => [entry.path, entry.type]),
    [
      ['inbox/photo.png', 'file'],
      ['inbox/sheet.xlsx', 'file'],
    ],
  );
  assert.ok(inbox.entries.every((entry) => Number.isInteger(entry.size)));
});

test('workspace_list skips hidden entries and enforces its entry limit', async (t) => {
  const workspace = await createWorkspace(t);
  await writeFile(path.join(workspace, 'a.txt'), 'a');
  await writeFile(path.join(workspace, 'b.txt'), 'b');
  await writeFile(path.join(workspace, 'c.txt'), 'c');
  await writeFile(path.join(workspace, '.secret'), 'hidden');

  const tools = createTools(workspace, { maxListEntries: 2 });
  const listing = await tools.workspace_list.handler({ relativePath: '.' });
  assert.equal(listing.entries.length, 2);
  assert.equal(listing.truncated, true);
  assert.ok(listing.entries.every((entry) => !entry.path.includes('.secret')));
});

test('workspace_read_text reads UTF-8 text and rejects binary, directories, and overflow', async (t) => {
  const workspace = await createWorkspace(t);
  await mkdir(path.join(workspace, 'notes'));
  await writeFile(path.join(workspace, 'notes', 'readme.txt'), 'hello 世界\n');
  await writeFile(path.join(workspace, 'inbox.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));

  const tools = createTools(workspace);
  const result = await tools.workspace_read_text.handler({
    relativePath: 'notes/readme.txt',
  });
  assert.deepEqual(result, {
    path: 'notes/readme.txt',
    content: 'hello 世界\n',
    bytes: Buffer.byteLength('hello 世界\n'),
  });

  await assert.rejects(
    tools.workspace_read_text.handler({ relativePath: 'inbox.png' }),
    (error) => error.code === 'FILE_NOT_TEXT',
  );
  await assert.rejects(
    tools.workspace_read_text.handler({ relativePath: 'notes' }),
    (error) => error.code === 'PATH_REJECTED',
  );

  const limited = createTools(workspace, { maxTextReadBytes: 4 });
  await assert.rejects(
    limited.workspace_read_text.handler({ relativePath: 'notes/readme.txt' }),
    (error) => error.code === 'FILE_TOO_LARGE',
  );
});

test('workspace_write_text creates and replaces ordinary text files atomically', async (t) => {
  const workspace = await createWorkspace(t);
  await mkdir(path.join(workspace, 'notes'));
  const tools = createTools(workspace);

  const first = await tools.workspace_write_text.handler({
    relativePath: 'notes/new.txt',
    content: 'first',
  });
  assert.deepEqual(first, { path: 'notes/new.txt', bytes: 5 });
  assert.equal(
    await readFile(path.join(workspace, 'notes', 'new.txt'), 'utf8'),
    'first',
  );

  const second = await tools.workspace_write_text.handler({
    relativePath: 'notes/new.txt',
    content: 'second text',
  });
  assert.equal(second.bytes, Buffer.byteLength('second text'));
  assert.equal(
    await readFile(path.join(workspace, 'notes', 'new.txt'), 'utf8'),
    'second text',
  );
  assert.deepEqual(await readdir(path.join(workspace, 'notes')), ['new.txt']);
});

test('restricted file tools stay under lark_file and leave parent files untouched', async (t) => {
  const { workspace } = await createWorkspaceFixture(t);
  const fileRoot = path.join(workspace, 'lark_file');
  const legacyInbox = path.join(workspace, 'inbox');
  const originalFile = path.join(workspace, 'original.txt');
  await mkdir(path.join(fileRoot, 'notes'), { recursive: true });
  await mkdir(legacyInbox);
  await writeFile(path.join(legacyInbox, 'legacy.txt'), 'legacy bytes');
  await writeFile(originalFile, 'original user bytes');
  const tools = createTools(fileRoot);

  const written = await tools.workspace_write_text.handler({
    relativePath: 'notes/result.txt',
    content: 'inside lark_file',
  });
  assert.deepEqual(written, { path: 'notes/result.txt', bytes: 16 });
  assert.equal(
    await readFile(path.join(fileRoot, 'notes', 'result.txt'), 'utf8'),
    'inside lark_file',
  );
  assert.deepEqual(
    (await tools.workspace_list.handler()).entries.map((entry) => entry.path),
    ['notes'],
  );

  await assert.rejects(
    tools.workspace_read_text.handler({ relativePath: '../original.txt' }),
    (error) => error.code === 'PATH_REJECTED',
  );
  await assert.rejects(
    tools.workspace_write_text.handler({
      relativePath: '../original.txt',
      content: 'must not replace',
    }),
    (error) =>
      error.code === 'PATH_NOT_WRITABLE' ||
      error.code === 'PATH_REJECTED',
  );
  assert.equal(await readFile(originalFile, 'utf8'), 'original user bytes');
  assert.equal(
    await readFile(path.join(legacyInbox, 'legacy.txt'), 'utf8'),
    'legacy bytes',
  );
});

test('restricted file tools reject a symlink lark_file root', async (t) => {
  const { base, workspace } = await createWorkspaceFixture(t);
  const outside = path.join(base, 'outside');
  const fileRoot = path.join(workspace, 'lark_file');
  await mkdir(outside);
  await writeFile(path.join(outside, 'outside.txt'), 'outside sentinel');
  if (!(await maybeSymlink(t, outside, fileRoot, 'dir'))) {
    return;
  }
  const tools = createTools(fileRoot);

  await assert.rejects(
    tools.workspace_list.handler(),
    (error) => error.code === 'PATH_REJECTED',
  );
  await assert.rejects(
    tools.workspace_read_text.handler({ relativePath: 'outside.txt' }),
    (error) => error.code === 'PATH_REJECTED',
  );
  await assert.rejects(
    tools.workspace_write_text.handler({
      relativePath: 'blocked.txt',
      content: 'blocked',
    }),
    (error) => error.code === 'PATH_REJECTED',
  );
  assert.deepEqual(await readdir(outside), ['outside.txt']);
  assert.equal(
    await readFile(path.join(outside, 'outside.txt'), 'utf8'),
    'outside sentinel',
  );
});

test('workspace text tools reject hard-linked files without changing the outside target', async (t) => {
  const { base, workspace } = await createWorkspaceFixture(t);
  const outsidePath = path.join(base, 'outside.txt');
  const linkedPath = path.join(workspace, 'linked.txt');
  await writeFile(outsidePath, 'outside sentinel', 'utf8');
  await link(outsidePath, linkedPath);
  const tools = createTools(workspace);

  await assert.rejects(
    tools.workspace_read_text.handler({ relativePath: 'linked.txt' }),
    (error) => error.code === 'FILE_NOT_SINGLE_LINK',
  );
  await assert.rejects(
    tools.workspace_write_text.handler({
      relativePath: 'linked.txt',
      content: 'replacement',
    }),
    (error) => error.code === 'FILE_NOT_SINGLE_LINK',
  );

  assert.equal(await readFile(outsidePath, 'utf8'), 'outside sentinel');
  assert.equal(await readFile(linkedPath, 'utf8'), 'outside sentinel');
  assert.deepEqual(await readdir(workspace), ['linked.txt']);
});

test('workspace_write_text rejects protected, binary, and oversized writes', async (t) => {
  const workspace = await createWorkspace(t);
  await mkdir(path.join(workspace, 'inbox'));
  await mkdir(path.join(workspace, 'node_modules'));
  const tools = createTools(workspace, { maxTextWriteBytes: 4 });

  for (const relativePath of [
    'inbox/new.txt',
    'node_modules/pkg.js',
    'photo.png',
    'sheet.xlsx',
    '.env',
    '../outside.txt',
  ]) {
    await assert.rejects(
      tools.workspace_write_text.handler({
        relativePath,
        content: 'ok',
      }),
      (error) => [
        'PATH_NOT_WRITABLE',
        'FILE_TYPE_NOT_WRITABLE',
        'PATH_REJECTED',
      ].includes(error.code),
      relativePath,
    );
  }

  await assert.rejects(
    tools.workspace_write_text.handler({
      relativePath: 'notes.txt',
      content: 'a\u0000b',
    }),
    (error) => error.code === 'INVALID_CONTENT',
  );
  await assert.rejects(
    tools.workspace_write_text.handler({
      relativePath: 'notes.txt',
      content: '12345',
    }),
    (error) => error.code === 'CONTENT_TOO_LARGE',
  );
  assert.deepEqual(await readdir(workspace), ['inbox', 'node_modules']);
});

test('workspace tool errors never include absolute workspace paths', async (t) => {
  const workspace = await createWorkspace(t);
  const tools = createTools(workspace);
  for (const invoke of [
    () => tools.workspace_read_text.handler({ relativePath: '../missing.txt' }),
    () => tools.workspace_read_text.handler({ relativePath: 'missing.txt' }),
    () => tools.workspace_list.handler({ relativePath: 'missing-dir' }),
  ]) {
    await assert.rejects(invoke(), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(workspace), false);
      return true;
    });
  }
});
