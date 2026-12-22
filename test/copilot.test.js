import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  rm,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ToolSet } from '@microsoft/copilot-sdk';

import {
  checkCopilotAuth,
  createCopilot,
} from '../src/copilot.js';

async function createPaths(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lark-copilot-public-test-'));
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace, runtime };
}

function syntheticConfig(root, workspace) {
  return {
    appId: 'cli_public_test_app',
    appSecret: 'public-test-secret-sentinel',
    allowedOpenIds: ['ou_public_test_owner'],
    workspace,
    copilotPath: process.execPath,
  };
}

test('public copilot module loads with the pinned SDK and rejects relative executable paths safely', async () => {
  const available = new ToolSet()
    .addCustom('workspace_list')
    .addCustom('workspace_read_text')
    .addCustom('workspace_write_text');
  const excluded = new ToolSet().addBuiltIn('*').addMcp('*');
  assert.deepEqual(available.toArray(), [
    'custom:workspace_list',
    'custom:workspace_read_text',
    'custom:workspace_write_text',
  ]);
  assert.deepEqual(excluded.toArray(), ['builtin:*', 'mcp:*']);

  await assert.rejects(
    checkCopilotAuth('relative/copilot'),
    (error) => {
      assert.equal(error.code, 'COPILOT_CLI_PATH_INVALID');
      assert.equal(error.message.includes('relative/copilot'), false);
      return true;
    },
  );
});

test('createCopilot validates config before starting any runtime and returns only ask/reset/stop', async (t) => {
  const { root, workspace, runtime } = await createPaths(t);
  await assert.rejects(
    createCopilot({
      ...syntheticConfig(root, workspace),
      allowedOpenIds: [],
    }),
    (error) => error.code === 'COPILOT_CONFIG_INVALID',
  );

  const copilot = await createCopilot(
    syntheticConfig(root, workspace),
    { stateDirectory: runtime },
  );
  assert.deepEqual(Object.keys(copilot).sort(), ['ask', 'reset', 'stop']);
  await copilot.stop();
  await copilot.stop();
});

test('createCopilot allows runtime state inside the workspace', async (t) => {
  const { root, workspace } = await createPaths(t);
  const copilot = await createCopilot(
    syntheticConfig(root, workspace),
    { stateDirectory: path.join(workspace, 'runtime') },
  );
  assert.deepEqual(Object.keys(copilot).sort(), ['ask', 'reset', 'stop']);
  await copilot.stop();
});
