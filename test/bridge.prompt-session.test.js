import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { createCopilotAdapter } from '../src/copilot-core.js';

const OWNER_OPEN_ID = 'ou_prompt_session_owner';
const NEW_SESSION_TEXT = '已新开对话，上下文已清空';
const RESET_FAILED_TEXT = '会话重置失败，请稍后重试。';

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
      const inbox = path.join(workspace, 'inbox');
      await mkdir(inbox, { recursive: true });
      const messageDirectory = await mkdtemp(path.join(inbox, 'msg-'));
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

async function createBridgeHarness(t, { reset } = {}) {
  const root = await makeTempRoot(t);
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const deps = createDependencies();
  if (reset) {
    deps.copilot.reset = reset;
  }
  const bridge = await createBridge({
    config: {
      appId: 'cli_prompt_session',
      appSecret: 'synthetic-not-a-secret',
      allowedOpenIds: [OWNER_OPEN_ID],
      workspace,
      copilotPath: path.join(root, 'synthetic-copilot'),
    },
    feishu: deps.feishu,
    copilot: deps.copilot,
    files: deps.files,
  });
  t.after(() => bridge.stop({ drain: false }));
  return { bridge, workspace, calls: deps.calls };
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
      relative_path: `inbox/${messageDirectory}/${fileName}`,
      local_path: path.join(
        workspace,
        'inbox',
        messageDirectory,
        fileName,
      ),
    }],
  });
  assert.match(
    calls.prompts[1].attachments[0].relative_path,
    /^inbox\/msg-[^/]+\/季度 计划\.xlsx$/u,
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

test('direct Copilot /new returns the same exact success text', async (t) => {
  const root = await makeTempRoot(t);
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace);
  let cleared = 0;
  const adapter = await createCopilotAdapter({
    appId: 'cli_direct_new',
    appSecret: 'synthetic-not-a-secret',
    allowedOpenIds: [OWNER_OPEN_ID],
    workspace,
    copilotPath: path.join(root, 'synthetic-copilot'),
  }, {
    verifyExecutable: async () => {},
    createClient: () => ({}),
    makeRuntimeConnection: () => ({}),
    defineTool: defineFakeTool,
    ToolSet: FakeToolSet,
    resolveWorkspacePath: async (_workspace, relativePath) => relativePath,
    resolveWorkspaceRoot: () => realpath(workspace),
    stateDirectory: runtime,
    sourceEnv: {},
    sessionStore: {
      async load() {
        return null;
      },
      async save() {},
      async clear() {
        cleared += 1;
      },
    },
  });
  t.after(() => adapter.stop());

  assert.equal(await adapter.ask('/new'), NEW_SESSION_TEXT);
  assert.equal(cleared, 1);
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
