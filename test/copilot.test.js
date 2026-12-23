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
  const available = new ToolSet().addCustom('send_file_to_chat');
  const excluded = new ToolSet().addBuiltIn('*').addMcp('*');
  assert.deepEqual(available.toArray(), ['custom:send_file_to_chat']);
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

test('createCopilot validates config before starting and exposes the session API', async (t) => {
  const { root, workspace, runtime } = await createPaths(t);
  await assert.rejects(
    createCopilot({
      ...syntheticConfig(root, workspace),
      allowedOpenIds: ['ou_one', 'ou_two'],
    }),
    (error) => error.code === 'COPILOT_CONFIG_INVALID',
  );

  const copilot = await createCopilot(
    {
      ...syntheticConfig(root, workspace),
      allowedOpenIds: [],
    },
    { stateDirectory: runtime },
  );
  assert.deepEqual(Object.keys(copilot).sort(), [
    'ask',
    'createNewSession',
    'getCurrentSessionId',
    'getSessionInfo',
    'reset',
    'resumeSession',
    'stop',
  ]);
  await copilot.stop();
  await copilot.stop();
});

test('createCopilot allows runtime state inside the workspace', async (t) => {
  const { root, workspace } = await createPaths(t);
  const copilot = await createCopilot(
    syntheticConfig(root, workspace),
    { stateDirectory: path.join(workspace, 'runtime') },
  );
  assert.deepEqual(Object.keys(copilot).sort(), [
    'ask',
    'createNewSession',
    'getCurrentSessionId',
    'getSessionInfo',
    'reset',
    'resumeSession',
    'stop',
  ]);
  await copilot.stop();
});
