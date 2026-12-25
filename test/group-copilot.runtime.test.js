import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_COPILOT_MODEL } from '../src/config.js';
import { createCopilotAdapter } from '../src/copilot-core.js';
import { createGroupSessionFactory } from '../src/group-session.js';

test('real Copilot adapter keeps group sessions separate and restricts all group tools', async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'lark-group-runtime-'));
  const workspace = path.join(temporaryRoot, 'workspace');
  const stateDirectory = path.join(temporaryRoot, 'state');
  await mkdir(workspace);
  await mkdir(stateDirectory);
  t.after(async () => {
    assert.equal(path.dirname(temporaryRoot), path.resolve(os.tmpdir()));
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  const configs = [];
  const resumed = [];
  const created = [];
  const prompts = [];
  class FakeSession {
    constructor(sessionId) {
      this.sessionId = sessionId;
      this.rpc = { model: { getCurrent: async () => ({ modelId: DEFAULT_COPILOT_MODEL }) } };
    }
    on() { return () => {}; }
    async sendAndWait(input) {
      prompts.push({ sessionId: this.sessionId, ...input });
      return { data: { content: '模拟结果' } };
    }
    async disconnect() {}
    async abort() {}
  }
  class FakeClient {
    async start() {}
    async listModels() { return [{ id: DEFAULT_COPILOT_MODEL }]; }
    async createSession(config) {
      configs.push(config);
      const id = `group-session-${created.length + 1}`;
      created.push(id);
      return new FakeSession(id);
    }
    async resumeSession(id, config) {
      configs.push(config);
      resumed.push(id);
      return new FakeSession(id);
    }
    async stop() { return []; }
    async forceStop() {}
  }
  const deps = {
    verifyExecutable: async () => {},
    createClient: () => new FakeClient(),
    makeRuntimeConnection: () => ({}),
    defineTool: (name, definition) => ({ name, ...definition }),
    ToolSet: class {},
    resolveWorkspacePath: async () => null,
    resolveWorkspaceRoot: realpath,
    stateDirectory,
    sourceEnv: {},
    timeoutMs: 500,
    startTimeoutMs: 200,
    sessionTimeoutMs: 200,
    stopTimeoutMs: 200,
  };
  const config = {
    appId: 'cli_synthetic_group',
    appSecret: 'synthetic-secret',
    allowedOpenIds: [],
    model: DEFAULT_COPILOT_MODEL,
    workspace,
    copilotPath: path.join(temporaryRoot, 'copilot'),
  };
  let privateRecord = { version: 1, sessionId: 'private-session', workspace: await realpath(workspace) };
  const privateAdapter = await createCopilotAdapter(config, {
    ...deps,
    memoryStore: { async readForInjection() { return 'PRIVATE_MEMORY_SENTINEL'; } },
    sessionStore: {
      async load() { return privateRecord; },
      async save(value) { privateRecord = value; },
    },
  });
  await privateAdapter.ask('私聊内容');

  const tool = { name: 'delegate_to_group_bot', handler() {} };
  const groupFactory = createGroupSessionFactory({
    config,
    stateDirectory,
    collaboration: { createTool: () => tool },
    createCopilot: (groupConfig, options) => createCopilotAdapter(groupConfig, { ...deps, ...options }),
  });
  const signal = new AbortController().signal;
  const ownerGroup = await groupFactory({
    chatId: 'oc_group', senderType: 'user', signal,
    bots: [{ openId: 'ou_worker', name: 'worker', description: '' }],
    canDelegate: async () => true,
  });
  const botGroup = await groupFactory({ chatId: 'oc_group', senderType: 'bot', bots: [], signal });
  await ownerGroup.ask('本人群任务');
  await botGroup.ask('机器人群任务');
  await privateAdapter.ask('私聊后续');

  assert.deepEqual(resumed, ['private-session']);
  assert.equal(created.length, 2);
  assert.equal(privateRecord.sessionId, 'private-session');
  assert.equal(configs[0].tools.definitions.some((item) => item.name === 'delegate_to_group_bot'), false);
  assert.deepEqual(configs[1].tools.availableTools, ['custom:delegate_to_group_bot']);
  assert.equal(configs[1].enableConfigDiscovery, false);
  assert.equal(configs[1].permissions.onRequest({ kind: 'shell' }).kind, 'reject');
  assert.equal(configs[1].tools.definitions.some((item) => item.name === 'read_lark_document'), false);
  assert.notEqual(configs[1].workingDirectory, workspace);
  assert.equal(configs[1].state.memory.enabled, false);
  assert.equal(configs[2].enableConfigDiscovery, false);
  assert.deepEqual(configs[2].tools.availableTools, []);
  assert.deepEqual(configs[2].tools.definitions, []);
  assert.equal(configs[2].permissions.onRequest({ kind: 'shell' }).kind, 'reject');
  assert.match(prompts.find((item) => item.sessionId === 'private-session').prompt, /PRIVATE_MEMORY_SENTINEL/u);
  for (const item of prompts.filter((entry) => entry.sessionId !== 'private-session')) {
    assert.doesNotMatch(item.prompt, /PRIVATE_MEMORY_SENTINEL/u);
    assert.equal(item.attachments, undefined);
  }
  await Promise.all([ownerGroup.stop(), botGroup.stop(), privateAdapter.stop()]);
});
