import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { classifyMessage } from '../src/bridge-events.js';
import { createCopilotAdapter } from '../src/copilot-core.js';

const OWNER_OPEN_ID = 'ou_prompt_session_owner';
const NEW_SESSION_TEXT = '已新建会话';
const DIRECT_NEW_SESSION_TEXT = '已新建会话';
const RESET_FAILED_TEXT = '会话重置失败，请稍后重试。';
const MAX_CONTENT_CHARS = 256 * 1024;

function createOwnerBinding(ownerOpenId) {
  return {
    getOwnerOpenId() {
      return ownerOpenId;
    },
    async authorizeMessage(event, options = {}) {
      const result = classifyMessage(
        event,
        ownerOpenId,
        options.maxContentChars ?? MAX_CONTENT_CHARS,
      );
      return result.reason ? result : { ...result, ownerOpenId };
    },
  };
}

class FakeToolSet {
  constructor() {
    this.items = [];
  }

  addCustom(name) {
    this.items.push(`custom:${name}`);
    return this;
  }

  addBuiltIn(name) {
    this.items.push(`builtin:${name}`);
    return this;
  }

  addMcp(name) {
    this.items.push(`mcp:${name}`);
    return this;
  }
}

function defineFakeTool(name, options) {
  return { name, ...options };
}

async function makeTempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'lark-prompt-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function privateEvent({
  messageId,
  messageType = 'text',
  content,
  chatId = 'oc_prompt_session_chat',
}) {
  return {
    sender: {
      sender_type: 'user',
      sender_id: { open_id: OWNER_OPEN_ID },
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: messageType,
      content: JSON.stringify(content),
    },
  };
}

function menuEvent(eventId) {
  return {
    event_id: eventId,
    event_key: 'new_session',
    operator: {
      operator_id: { open_id: OWNER_OPEN_ID },
    },
  };
}

function createDependencies() {
  const calls = {
    texts: [],
    openIdTexts: [],
    replies: [],
    prompts: [],
    resets: 0,
  };
  const feishu = {
    createReply() {
      return {
        async update() {},
        async finish(text) {
          calls.replies.push(text);
        },
      };
    },
    async sendText(chatId, text) {
      calls.texts.push({ chatId, text });
    },
    async sendTextToOpenId(openId, text) {
      calls.openIdTexts.push({ openId, text });
    },
    async sendFile() {
      throw new Error('sendFile must not be called');
    },
    async download() {
      return Readable.from([Buffer.from('synthetic attachment')]);
    },
    async stop() {},
  };
  const copilot = {
    async ask(prompt) {
      const message = JSON.parse(prompt);
      calls.prompts.push(message);
      return '模型完成';
    },
    async reset() {
      calls.resets += 1;
    },
    async stop() {},
  };
  const files = {
    async saveIncoming(workspace, fileName, stream) {
      const chunks = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      const incoming = path.join(workspace, 'lark_file');
      await mkdir(incoming, { recursive: true });
      const messageDirectory = await mkdtemp(path.join(incoming, 'msg-'));
      const savedPath = path.join(messageDirectory, fileName);
      await writeFile(savedPath, Buffer.concat(chunks));
      return savedPath;
    },
    async readOutgoing() {
      throw new Error('readOutgoing must not be called');
    },
  };
  return { calls, feishu, copilot, files };
}

async function createBridgeHarness(t, { reset, sessionIntegration = null } = {}) {
  const root = await makeTempRoot(t);
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const deps = createDependencies();
  if (reset) {
    deps.copilot.reset = reset;
  }
  const config = {
    appId: 'cli_prompt_session',
    appSecret: 'synthetic-not-a-secret',
    allowedOpenIds: [],
    workspace,
    copilotPath: path.join(root, 'synthetic-copilot'),
  };
  const bridge = await createBridge({
    config,
    feishu: deps.feishu,
    copilot: deps.copilot,
    files: deps.files,
    ownerBinding: createOwnerBinding(OWNER_OPEN_ID),
    sessionIntegration,
  });
  t.after(() => bridge.stop({ drain: false }));
  return { bridge, workspace, calls: deps.calls };
}

async function createDirectCopilotHarness(t, {
  storedSessionId = null,
  startError = null,
  createSessionError = null,
} = {}) {
  const root = await makeTempRoot(t);
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace);
  await mkdir(runtime);
  const canonicalWorkspace = await realpath(workspace);
  let record = storedSessionId
    ? { version: 1, sessionId: storedSessionId, workspace: canonicalWorkspace }
    : null;
  const calls = {
    starts: 0,
    stops: 0,
    listModels: 0,
    creates: 0,
    aborts: 0,
    disconnects: 0,
    saves: [],
    clears: 0,
  };
  const session = {
    sessionId: 'session-fresh',
    rpc: {
      model: {
        async getCurrent() {
          return { modelId: 'claude-sonnet-5.5' };
        },
      },
    },
    async abort() {
      calls.aborts += 1;
    },
    async disconnect() {
      calls.disconnects += 1;
    },
  };
  const client = {
    async start() {
      calls.starts += 1;
      if (startError) throw startError;
    },
    async listModels() {
      calls.listModels += 1;
      return [{ id: 'local-model' }];
    },
    async createSession() {
      calls.creates += 1;
      if (createSessionError) throw createSessionError;
      return session;
    },
    async resumeSession() {
      throw new Error('resume must not be used by /new');
    },
    async stop() {
      calls.stops += 1;
      return [];
    },
    async forceStop() {},
  };
  const adapter = await createCopilotAdapter({
    appId: 'cli_direct_new',
    appSecret: 'synthetic-not-a-secret',
    allowedOpenIds: [OWNER_OPEN_ID],
    workspace,
    copilotPath: path.join(root, 'synthetic-copilot'),
  }, {
    verifyExecutable: async () => {},
    createClient: () => client,
    makeRuntimeConnection: () => ({}),
    defineTool: defineFakeTool,
    ToolSet: FakeToolSet,
    resolveWorkspacePath: async (_workspace, relativePath) => relativePath,
    resolveWorkspaceRoot: (value) => realpath(value),
    stateDirectory: runtime,
    sourceEnv: {},
    sessionStore: {
      async load() {
        return record ? { ...record } : null;
      },
      async save(next) {
        record = { ...next };
        calls.saves.push({ ...next });
      },
      async clear() {
        calls.clears += 1;
        record = null;
      },
    },
  });
  t.after(() => adapter.stop());
  return { adapter, calls, peekRecord: () => record, workspace };
}

test('attachment wrapping keeps original text and file references without extra instruction text', async (t) => {
  const { bridge, workspace, calls } = await createBridgeHarness(t);
  const originalText = '请保留这句原话';
  const fileName = '季度 计划.xlsx';

  bridge.onEvent(privateEvent({
    messageId: 'om_original_text',
    content: { text: originalText },
  }));
  bridge.onEvent(privateEvent({
    messageId: 'om_post_attachment',
    messageType: 'post',
    content: {
      content: [
        [{ tag: 'text', text: originalText }],
        [{ tag: 'file', file_key: 'file_reference', file_name: fileName }],
      ],
    },
  }));
  await bridge.flush();

  assert.equal(calls.prompts.length, 2);
  assert.deepEqual(calls.prompts[0], {
    message_type: 'text',
    text: originalText,
    attachments: [],
  });
  const attachment = calls.prompts[1].attachments[0];
  const messageDirectory = path.basename(path.dirname(attachment.local_path));
  assert.deepEqual(calls.prompts[1], {
    message_type: 'post',
    text: originalText,
    attachments: [{
      type: 'file',
      name: fileName,
      relative_path: `lark_file/${messageDirectory}/${fileName}`,
      local_path: path.join(
        workspace,
        'lark_file',
        messageDirectory,
        fileName,
      ),
    }],
  });
  assert.match(
    calls.prompts[1].attachments[0].relative_path,
    /^lark_file\/msg-[^/]+\/季度 计划\.xlsx$/u,
  );
  assert.deepEqual(calls.texts, []);
  assert.deepEqual(calls.openIdTexts, []);
  assert.deepEqual(calls.replies, ['模型完成', '模型完成']);
});

test('all new-session success entry points use the exact user-facing text', async (t) => {
  const { bridge, calls } = await createBridgeHarness(t);

  bridge.onEvent(privateEvent({
    messageId: 'om_new_session',
    content: { text: '/new' },
  }));
  bridge.onMenuEvent(menuEvent('evt_new_session_menu'));
  await bridge.flush();

  assert.equal(calls.resets, 2);
  assert.deepEqual(calls.texts, [{
    chatId: 'oc_prompt_session_chat',
    text: NEW_SESSION_TEXT,
  }]);
  assert.deepEqual(calls.openIdTexts, [{
    openId: OWNER_OPEN_ID,
    text: NEW_SESSION_TEXT,
  }]);
  assert.equal(calls.prompts.length, 0);
});

test('direct Copilot /new prewarms the client and persists the new session', async (t) => {
  const harness = await createDirectCopilotHarness(t);
  const result = await harness.adapter.ask('/new');

  assert.equal(result.text, DIRECT_NEW_SESSION_TEXT);
  assert.equal(harness.calls.starts, 1);
  assert.equal(harness.calls.listModels, 0);
  assert.equal(harness.calls.creates, 1);
  assert.equal(harness.calls.saves.length, 1);
  assert.equal(harness.calls.saves[0].sessionId, 'session-fresh');
  assert.equal(harness.calls.clears, 0);
});

test('direct Copilot /new keeps the stored session when the new client cannot connect', async (t) => {
  const harness = await createDirectCopilotHarness(t, {
    storedSessionId: 'session-original',
    createSessionError: new Error('disconnected before session creation'),
  });
  const original = harness.peekRecord();

  await assert.rejects(
    harness.adapter.ask('/new'),
    (error) => error.code === 'COPILOT_SESSION_CREATE_FAILED',
  );
  assert.deepEqual(harness.peekRecord(), original);
  assert.equal(harness.calls.clears, 0);
});

test('new-session failures report failure and never emit the success text', async (t) => {
  const { bridge, calls } = await createBridgeHarness(t, {
    reset: async () => {
      throw new Error('synthetic reset failure');
    },
  });

  bridge.onEvent(privateEvent({
    messageId: 'om_new_session_failure',
    content: { text: '/new' },
  }));
  bridge.onMenuEvent(menuEvent('evt_new_session_failure_menu'));
  await bridge.flush();

  assert.deepEqual(calls.texts, [{
    chatId: 'oc_prompt_session_chat',
    text: RESET_FAILED_TEXT,
  }]);
  assert.deepEqual(calls.openIdTexts, [{
    openId: OWNER_OPEN_ID,
    text: RESET_FAILED_TEXT,
  }]);
  assert.equal(
    [...calls.texts, ...calls.openIdTexts]
      .some((entry) => entry.text.includes(NEW_SESSION_TEXT)),
    false,
  );
});

test('/sessions opens the in-process session list and reports when it is unavailable', async (t) => {
  const opened = [];
  const h = await createBridgeHarness(t, {
    sessionIntegration: {
      async openSessions(input) {
        opened.push(input);
      },
      async recordTurn() {},
    },
  });

  h.bridge.onEvent(privateEvent({
    messageId: 'om_sessions_open',
    content: { text: '/sessions' },
  }));
  await h.bridge.flush();

  assert.deepEqual(opened, [{
    ownerOpenId: OWNER_OPEN_ID,
    chatId: 'oc_prompt_session_chat',
    currentSessionId: null,
  }]);
  assert.equal(h.calls.prompts.length, 0);
  assert.deepEqual(h.calls.texts, []);

  const unavailable = await createBridgeHarness(t);
  unavailable.bridge.onEvent(privateEvent({
    messageId: 'om_sessions_unavailable',
    content: { text: '/sessions' },
  }));
  await unavailable.bridge.flush();

  assert.deepEqual(unavailable.calls.texts, [{
    chatId: 'oc_prompt_session_chat',
    text: '当前无法打开会话列表，请稍后重试。',
  }]);
  assert.equal(unavailable.calls.prompts.length, 0);
});
