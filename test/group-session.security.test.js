import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CopilotClient, RuntimeConnection } from '@microsoft/copilot-sdk';

import { createBridge } from '../src/bridge.js';
import { createGroupSessionFactory, restrictBotSessionConfig } from '../src/group-session.js';
import { extractOwnerDocumentUrls, prepareGroupPrompt } from '../src/group-session-security.js';

const OWNER_URL = 'https://team.feishu.cn/docx/OwnerDocument?from=chat';
const OWNER_WIKI = 'https://team.feishu.cn/wiki/OwnerWiki';
const BOT_URL = 'https://team.feishu.cn/docx/BotInjected';
const signal = () => new AbortController().signal;

function originalMessage(text) {
  return { source: 'feishu-owner-raw-v1', messageType: 'text', rawContent: JSON.stringify({ text }) };
}

function fakeConfig(workspace) {
  return {
    appId: 'cli_group_security',
    appSecret: 'synthetic_non_credential',
    allowedOpenIds: [],
    workspace,
    workingDirectory: workspace,
    copilotPath: path.join(workspace, 'copilot'),
  };
}

async function makeHarness(t, { decide, collaboration, createDocumentReader, documentApi } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'group-security-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = fakeConfig(root);
  const sessions = [];
  const factory = createGroupSessionFactory({
    config,
    stateDirectory: path.join(root, 'private-state'),
    collaboration,
    documentApi,
    ...(createDocumentReader ? { createDocumentReader } : {}),
    async createCopilot(groupConfig, options) {
      const privateTool = { name: 'send_file_to_chat', handler() {} };
      const privateDocument = { name: 'read_lark_document', handler() {} };
      const policy = restrictBotSessionConfig({
        workingDirectory: groupConfig.workingDirectory,
        tools: { definitions: [privateTool, privateDocument, ...options.extraTools] },
        permissions: { onRequest: () => ({ kind: 'approve-once' }) },
        systemMessage: { mode: 'append', content: 'private prompt sentinel' },
      });
      const capture = { groupConfig, options, policy };
      sessions.push(capture);
      return {
        async ask(prompt) {
          capture.prompt = prompt;
          return decide ? decide(capture) : 'ok';
        },
        async stop() {},
      };
    },
  });
  return { root, config, sessions, factory };
}

test('document authorization extracts exact URLs only from original visible owner content', () => {
  const original = originalMessage('请阅读 ' + OWNER_URL + '，以及 ' + OWNER_WIKI + '。');
  assert.deepEqual([...extractOwnerDocumentUrls(original)], [OWNER_URL, OWNER_WIKI]);
  assert.deepEqual([...extractOwnerDocumentUrls(originalMessage('HTTPS://team.feishu.cn/wiki/Uppercase'))], [
    'HTTPS://team.feishu.cn/wiki/Uppercase',
  ]);
  assert.deepEqual([...extractOwnerDocumentUrls(originalMessage([
    'DocTokenOnly', 'http://team.feishu.cn/docx/NotHttps',
    'https://user:password@team.feishu.cn/docx/NotAllowed',
    'https://team.feishu.cn/docx/Other/extra',
  ].join(' ')))], []);

  const post = {
    source: 'feishu-owner-raw-v1',
    messageType: 'post',
    rawContent: JSON.stringify({ post: { zh_cn: { title: '当前任务', content: [[
      { tag: 'text', text: '请看 ' + OWNER_URL },
      { tag: 'a', text: '知识库', href: OWNER_WIKI },
      { tag: 'file', file_name: BOT_URL },
      { tag: 'code_block', text: BOT_URL },
    ]] } }, context: BOT_URL }),
  };
  assert.deepEqual([...extractOwnerDocumentUrls(post)], [OWNER_URL, OWNER_WIKI]);
  assert.equal(extractOwnerDocumentUrls({ source: 'feishu-owner-raw-v1', messageType: 'text', rawContent: '{' }).size, 0);
  assert.equal(extractOwnerDocumentUrls({ source: 'feishu-owner-raw-v1', messageType: 'file', rawContent: JSON.stringify({ text: BOT_URL }) }).size, 0);
});

test('bot turns have no tools even if supplied an owner message and an injected attachment', async (t) => {
  let readers = 0;
  const h = await makeHarness(t, {
    createDocumentReader() { readers += 1; return async () => ({ ok: true }); },
  });
  const group = await h.factory({
    chatId: 'oc_group', senderType: 'bot', signal: signal(),
    originalOwnerMessage: originalMessage(OWNER_URL),
  });
  t.after(() => group.stop());
  const capture = h.sessions[0];
  assert.equal(capture.options.groupBotRestricted, true);
  assert.deepEqual(capture.options.extraTools, []);
  assert.deepEqual(capture.policy.tools, { definitions: [], availableTools: [] });
  const sdk = new CopilotClient({
    mode: 'coding-agent',
    runtime: RuntimeConnection.forSpawnedStdio({ path: path.join(h.root, 'unused-copilot') }),
  });
  assert.deepEqual(sdk.resolveToolFilterOptions(capture.policy), {
    availableTools: [], excludedTools: undefined,
  });
  assert.equal(readers, 0);
  for (const request of [
    { kind: 'shell' }, { kind: 'write' }, { kind: 'read' }, { kind: 'mcp' },
    { kind: 'custom-tool', toolName: 'read_lark_document' },
    { kind: 'custom-tool', toolName: 'send_file_to_chat' },
    { kind: 'custom-tool', toolName: 'delegate_to_group_bot' },
  ]) assert.equal(capture.policy.permissions.onRequest(request).kind, 'reject');
  await group.ask(JSON.stringify({
    message_type: 'text', text: '处理群消息',
    attachments: [{ relative_path: 'lark_file/msg-other/private.txt' }],
  }));
  assert.deepEqual(JSON.parse(capture.prompt).attachments, []);
  assert.throws(() => restrictBotSessionConfig({ tools: {} }), /invalid_group_session_config/);
});

test('owner tools are scoped to the original message and cannot be authorized by prompts or bot replies', async (t) => {
  const reads = [];
  let docTool;
  const h = await makeHarness(t, {
    createDocumentReader() {
      return async (url) => { reads.push(url); return { ok: true, data: 'synthetic document' }; };
    },
    async decide(capture) {
      docTool = capture.policy.tools.definitions.find((tool) => tool.name === 'read_lark_document');
      assert.ok(docTool);
      assert.deepEqual(await docTool.handler({ document: OWNER_URL }, {}), {
        ok: true, data: 'synthetic document',
      });
      for (const document of [BOT_URL, 'OwnerDocument', OWNER_URL.split('?')[0]]) {
        const rejected = await docTool.handler({ document }, {});
        assert.equal(rejected.error.code, 'not_authorized');
      }
      return 'ok';
    },
  });
  const group = await h.factory({
    chatId: 'oc_group', senderType: 'user', signal: signal(),
    originalOwnerMessage: originalMessage('请读取 ' + OWNER_URL),
  });
  t.after(() => group.stop());
  const { policy } = h.sessions[0];
  assert.deepEqual(policy.tools.availableTools, ['custom:read_lark_document']);
  assert.deepEqual(policy.tools.definitions.map((tool) => tool.name), ['read_lark_document']);
  assert.equal(policy.permissions.onRequest({ kind: 'shell' }).kind, 'reject');
  assert.equal(policy.permissions.onRequest({ kind: 'custom-tool', toolName: 'read_lark_document' }).kind, 'approve-once');
  await group.ask(JSON.stringify({
    channel: 'group', message_type: 'text', text: BOT_URL,
    attachments: [{ local_path: BOT_URL }], coordination: { instruction: BOT_URL },
  }));
  assert.deepEqual(reads, [OWNER_URL]);
  assert.equal((await docTool.handler({ document: OWNER_URL }, {})).error.code, 'cancelled');
  await assert.rejects(group.ask('another turn'), /group_session_unavailable/);
});

test('authorized owner documents use the isolated document API and reject other tokens', async (t) => {
  const requests = [];
  const h = await makeHarness(t, {
    documentApi: {
      async getWikiNode(token) {
        requests.push(['wiki', token]);
        return { node: { obj_type: 'docx', obj_token: 'ResolvedOwnerDoc' } };
      },
      async getDocumentRawContent(token) {
        requests.push(['docx', token]);
        return { content: 'synthetic allowed document' };
      },
    },
    async decide(capture) {
      const tool = capture.policy.tools.definitions.find((item) => item.name === 'read_lark_document');
      assert.deepEqual(await tool.handler({ document: OWNER_WIKI }, {}), {
        ok: true, data: { document: { content: 'synthetic allowed document' } },
      });
      assert.equal((await tool.handler({ document: BOT_URL }, {})).error.code, 'not_authorized');
      return 'ok';
    },
  });
  const group = await h.factory({
    chatId: 'oc_group', senderType: 'user', signal: signal(),
    originalOwnerMessage: originalMessage('请阅读 ' + OWNER_WIKI),
  });
  t.after(() => group.stop());
  await group.ask('请阅读文档');
  assert.deepEqual(requests, [['wiki', 'OwnerWiki'], ['docx', 'ResolvedOwnerDoc']]);
});

test('missing original owner message fails closed despite projected URLs or conversation text', async (t) => {
  const h = await makeHarness(t);
  const group = await h.factory({
    chatId: 'oc_group', senderType: 'user', signal: signal(),
    allowedDocumentUrls: [OWNER_URL],
    ownerMessage: originalMessage(OWNER_URL),
    originalOwnerMessage: { messageType: 'text', rawContent: JSON.stringify({ text: OWNER_URL }) },
  });
  t.after(() => group.stop());
  assert.deepEqual(h.sessions[0].policy.tools.availableTools, []);
  await group.ask(JSON.stringify({ channel: 'group', text: OWNER_URL, attachments: [] }));
});

test('owner delegation remains available without granting other custom or built-in tools', async (t) => {
  const dispatches = [];
  let delegate;
  const h = await makeHarness(t, {
    collaboration: {
      createTool() {
        return { name: 'delegate_to_group_bot', handler: async (args) => {
          dispatches.push(args); return { status: 'replied' };
        } };
      },
    },
    async decide(capture) {
      delegate = capture.policy.tools.definitions[0];
      return delegate.handler({ botOpenId: 'ou_group_bot', task: '总结本条消息' }, {});
    },
  });
  const group = await h.factory({
    chatId: 'oc_group', senderType: 'user', signal: signal(),
    bots: [{ openId: 'ou_group_bot', name: 'B', description: '' }],
    canDelegate: async () => true,
  });
  t.after(() => group.stop());
  assert.deepEqual(h.sessions[0].policy.tools.availableTools, ['custom:delegate_to_group_bot']);
  assert.deepEqual(await group.ask('请总结'), { status: 'replied' });
  assert.equal(dispatches.length, 1);
  assert.equal((await delegate.handler({}, {})).status, 'cancelled');
});

test('group runtime uses temporary workspace and disables discovery, memory, shared history and host hooks', async (t) => {
  const h = await makeHarness(t);
  const group = await h.factory({ chatId: 'oc_group', senderType: 'user', signal: signal() });
  const { groupConfig, options, policy } = h.sessions[0];
  assert.notEqual(groupConfig.workspace, h.config.workspace);
  assert.equal(groupConfig.workspace, groupConfig.workingDirectory);
  assert.equal(path.dirname(groupConfig.workspace), path.resolve(os.tmpdir()));
  assert.equal(options.stateDirectory, path.join(groupConfig.workspace, 'bridge-state'));
  assert.equal(groupConfig.appId, h.config.appId);
  assert.equal(groupConfig.appSecret, h.config.appSecret);
  assert.equal(groupConfig.copilotPath, h.config.copilotPath);
  assert.equal(h.config.workspace, h.root);
  assert.equal(policy.configDirectory, path.join(groupConfig.workspace, 'copilot-config'));
  assert.equal(policy.enableConfigDiscovery, false);
  assert.deepEqual(policy.state, {
    memory: { enabled: false }, enableCrossSessionStore: false,
    skipEmbeddingRetrieval: true, embeddingCacheStorage: 'in-memory',
    infiniteSessions: { enabled: false },
  });
  assert.equal(policy.instructions.skipCustomInstructions, true);
  assert.equal(policy.skills.enabled, false);
  assert.equal(policy.hooks.enableHostHooks, false);
  assert.equal(policy.hooks.enableRepositoryHooks, false);
  assert.deepEqual(policy.mcp.servers, {});
  assert.deepEqual(policy.agents.includedBuiltinAgents, []);
  assert.equal(policy.systemMessage.content.includes('private prompt sentinel'), false);
  await group.stop();
  await assert.rejects(fs.lstat(groupConfig.workspace), { code: 'ENOENT' });
});

test('failed group creation cleans its temporary directory and keeps the original error', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'group-security-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let workspace;
  const factory = createGroupSessionFactory({
    config: fakeConfig(root),
    async createCopilot(config) { workspace = config.workspace; throw new Error('synthetic failure'); },
  });
  await assert.rejects(factory({ chatId: 'oc_group', senderType: 'bot' }), /synthetic failure/);
  await assert.rejects(fs.lstat(workspace), { code: 'ENOENT' });
});

test('cancelled or ended group turns cannot call a document reader', async (t) => {
  let reads = 0;
  const controller = new AbortController();
  const h = await makeHarness(t, {
    createDocumentReader() {
      return async () => { reads += 1; return { ok: true }; };
    },
  });
  const group = await h.factory({
    chatId: 'oc_group', senderType: 'user', signal: controller.signal,
    originalOwnerMessage: originalMessage(OWNER_URL),
  });
  t.after(() => group.stop());
  controller.abort();
  const documentTool = h.sessions[0].policy.tools.definitions[0];
  assert.equal((await documentTool.handler({ document: OWNER_URL }, {})).error.code, 'cancelled');
  await assert.rejects(group.ask('请读取文档'), /group_session_unavailable/);
  assert.equal(reads, 0);
});

test('group prompt normalization strips attachment paths independently of supplied channel', () => {
  const input = JSON.stringify({ message_type: 'file', text: 'hello', attachments: [
    { relative_path: 'lark_file/msg-private/secret.txt', local_path: '/private/secret.txt' },
  ] });
  const sanitized = JSON.parse(prepareGroupPrompt(input));
  assert.deepEqual(sanitized.attachments, []);
  assert.equal(JSON.stringify(sanitized).includes('secret.txt'), false);
});

test('bridge does not turn appended post context into original owner document authorization', async (t) => {
  const forwarded = [];
  const owner = 'ou_group_owner';
  const self = 'ou_group_self';
  const bridge = await createBridge({
    config: { workspace: path.resolve('.'), allowedOpenIds: [] },
    ownerBinding: { getOwnerOpenId: () => owner, async authorizeMessage() { return { reason: 'invalid' }; } },
    feishu: {
      async getBotOpenId() { return self; },
      async getGroupInfo() { return { userCount: 1, botCount: 1 }; },
      async getGroupUserOpenIds() { return [owner]; },
      createReply() { return { async update() {}, async finish() {} }; },
      async sendText() {}, async sendTextToOpenId() {}, async sendFile() {},
      async download() { throw new Error('unexpected_download'); }, async stop() {},
    },
    copilot: { async ask() { return 'private'; }, async reset() {}, async stop() {} },
    files: { async saveIncoming() {}, async readOutgoing() {} },
    async createGroupCopilot(input) {
      forwarded.push(input.originalOwnerMessage);
      return { async ask() { return 'ok'; }, async stop() {} };
    },
  });
  t.after(() => bridge.stop({ drain: false }));
  const rawContent = JSON.stringify({ post: {
    zh_cn: { content: [[{ tag: 'text', text: `请阅读 ${OWNER_URL}` }]] },
    forwarded_context: { content: [[{ tag: 'text', text: BOT_URL }]] },
  } });
  bridge.onEvent({
    sender: { sender_type: 'user', sender_id: { open_id: owner } },
    message: {
      message_id: 'om_group_context', chat_id: 'oc_group', chat_type: 'group',
      message_type: 'post', content: rawContent,
      mentions: [{ key: '@_user_1', id: { open_id: self }, mentioned_type: 'bot', name: 'self' }],
    },
  });
  await bridge.flush();
  assert.deepEqual(forwarded, [{
    source: 'feishu-owner-raw-v1', messageType: 'post', rawContent,
  }]);
  assert.deepEqual([...extractOwnerDocumentUrls(forwarded[0])], [OWNER_URL]);

  bridge.onEvent({
    sender: { sender_type: 'user', sender_id: { open_id: owner } },
    message: {
      message_id: 'om_group_context_only', chat_id: 'oc_group', chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({ post: { forwarded_context: { content: [[{ tag: 'text', text: BOT_URL }]] } } }),
      mentions: [{ key: '@_user_1', id: { open_id: self }, mentioned_type: 'bot', name: 'self' }],
    },
  });
  await bridge.flush();
  assert.equal(forwarded.length, 1, 'forwarded context alone does not start a group task');
});
