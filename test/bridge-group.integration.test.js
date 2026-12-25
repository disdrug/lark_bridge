import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { createGroupCollaboration } from '../src/group-collaboration.js';
import { createGroupSessionFactory, restrictBotSessionConfig } from '../src/group-session.js';
import { extractOwnerDocumentUrls } from '../src/group-session-security.js';

const OWNER = 'ou_owner';
const SELF = 'ou_self_bot';
const BOT = 'ou_worker_bot';
const OTHER = 'ou_other_user';

function mention(openId, name, key, mentionedType = 'bot') {
  return { key, id: { open_id: openId }, name, mentioned_type: mentionedType };
}

const self = () => mention(SELF, '本机', '@_user_1');
const worker = () => mention(BOT, '调研机器人', '@_user_2');

function event({ id, sender = OWNER, type = 'user', text = '你好', mentions = [],
  parentId, chatId = 'oc_group', messageType = 'text', content } = {}) {
  return {
    sender: { sender_type: type, sender_id: { open_id: sender } },
    message: {
      message_id: id,
      chat_id: chatId,
      chat_type: 'group',
      message_type: messageType,
      content: content ?? JSON.stringify({ text }),
      mentions,
      ...(parentId ? { parent_id: parentId } : {}),
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function harness(t, overrides = {}) {
  const calls = { texts: [], replies: [], dispatches: [], groups: [], privateAsks: [], resets: 0, downloads: 0 };
  let owner = overrides.owner === undefined ? OWNER : overrides.owner;
  let info = { userCount: 1, botCount: 2 };
  let users = [OWNER];
  const feishu = {
    async getBotOpenId() { return overrides.selfOpenId ?? SELF; },
    async getGroupInfo() {
      if (info instanceof Error) throw info;
      return info;
    },
    async getGroupUserOpenIds() {
      if (users instanceof Error) throw users;
      return users;
    },
    async sendText(chatId, text) { calls.texts.push({ chatId, text }); },
    async sendTextToOpenId() {},
    async replyBotMention(messageId, openId, name, text) {
      const reply = { messageId, openId, name, text };
      calls.replies.push(reply);
      const resultId = `om_result_${calls.replies.length}`;
      overrides.onBotReply?.(reply, resultId);
      return resultId;
    },
    async sendBotMention(chatId, openId, name, text) {
      const dispatch = { chatId, openId, name, text };
      calls.dispatches.push(dispatch);
      overrides.onDispatch?.(dispatch);
      return 'om_dispatch';
    },
    createReply(chatId) {
      return { async update() {}, async finish(text) { calls.texts.push({ chatId, text }); } };
    },
    async sendFile() {},
    async download() { calls.downloads += 1; throw new Error('unexpected_download'); },
    async stop() {},
  };
  const privateCopilot = {
    async ask(prompt) { calls.privateAsks.push(prompt); return '私聊回复'; },
    async reset() { calls.resets += 1; },
    async stop() {},
  };
  const ownerBinding = {
    getOwnerOpenId: () => owner,
    async authorizeMessage(input) {
      if (input.sender?.sender_type !== 'user' || input.message?.chat_type !== 'p2p' ||
          input.sender?.sender_id?.open_id !== owner) return { reason: 'unauthorized' };
      return { id: input.message.message_id, ownerOpenId: owner, task: {
        kind: 'text', chatId: input.message.chat_id, messageId: input.message.message_id,
        messageType: 'text', content: input.message.content,
      } };
    },
  };
  const collaboration = overrides.collaboration ?? createGroupCollaboration({ feishu, timeoutMs: 1_000 });
  const groupFactory = overrides.createGroupCopilot ?? (async (input) => {
    const record = { ...input, prompts: [], stopped: 0 };
    calls.groups.push(record);
    return {
      async ask(prompt) { record.prompts.push(JSON.parse(prompt)); return '群任务完成'; },
      async stop() { record.stopped += 1; },
    };
  });
  const bridge = await createBridge({
    config: { workspace: path.resolve('.'), allowedOpenIds: [] },
    ownerBinding,
    feishu,
    copilot: privateCopilot,
    files: { async saveIncoming() { throw new Error('unexpected'); }, async readOutgoing() { throw new Error('unexpected'); } },
    groupCollaboration: collaboration,
    createGroupCopilot: groupFactory,
    maxContentChars: overrides.maxContentChars,
  });
  t.after(() => bridge.stop({ drain: false }));
  return { bridge, calls, feishu, collaboration,
    setOwner(value) { owner = value; },
    setInfo(value) { info = value; },
    setUsers(value) { users = value; },
  };
}

test('owner group routing follows count and exact structured mentions', async (t) => {
  const h = await harness(t);
  h.bridge.onEvent(event({ id: 'om_1' }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);

  h.setInfo({ userCount: 1, botCount: 1 });
  h.bridge.onEvent(event({ id: 'om_2' }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 2);

  for (const [id, info] of [
    ['om_3', { userCount: 1, botCount: 3 }],
    ['om_4', { userCount: 2, botCount: 1 }],
    ['om_5', { userCount: 1, botCount: null }],
    ['om_6', new Error('unavailable')],
  ]) {
    h.setInfo(info);
    h.bridge.onEvent(event({ id }));
  }
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 2);

  h.bridge.onEvent(event({ id: 'om_7', text: '@_user_1 明确提问', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 3, 'explicit self mention survives count failure');
  assert.equal(h.calls.groups[2].prompts[0].text, '明确提问');

  h.setInfo({ userCount: 2, botCount: 5 });
  h.bridge.onEvent(event({ id: 'om_8', text: '@_user_1 多人群', mentions: [self()] }));
  h.bridge.onEvent(event({ id: 'om_9', text: '@_user_2 不找本机', mentions: [worker()] }));
  h.bridge.onEvent(event({ id: 'om_10', text: '@_all', mentions: [{ key: '@_all' }] }));
  h.bridge.onEvent(event({ id: 'om_11', sender: OTHER, text: '@_user_1', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 4);
  assert.equal(h.calls.privateAsks.length, 0);
  assert.ok(h.calls.groups.every((group) => group.stopped === 1));
});

test('an oversized explicit owner mention gets one fixed reply without starting a session', async (t) => {
  const h = await harness(t, { maxContentChars: 30 });
  const oversized = event({ id: 'om_large', text: '@_user_1 ' + 'x'.repeat(80), mentions: [self()] });
  h.bridge.onEvent(oversized);
  h.bridge.onEvent(oversized);
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 0);
  assert.deepEqual(h.calls.texts, [{ chatId: 'oc_group', text: '消息内容过大，本次未处理。' }]);
});

test('only bots mentioned in this owner message become delegation targets after owner membership verification', async (t) => {
  const h = await harness(t);
  const mentions = [self(), worker(), worker(), mention(OTHER, '另一位真人', '@_user_3', 'user'),
    { key: '@_all' }, mention(OWNER, '本人', '@_user_4', 'user')];
  h.bridge.onEvent(event({ id: 'om_targets', text: '@_user_1 请问 @_user_2', mentions }));
  await h.bridge.flush();
  assert.deepEqual(h.calls.groups[0].bots, [{ openId: BOT, name: '调研机器人', description: '' }]);
  assert.match(h.calls.groups[0].prompts[0].text, /调研机器人/u);
  assert.equal(h.calls.groups[0].prompts[0].coordination.self_name, '本机');
  assert.match(h.calls.groups[0].prompts[0].coordination.instruction, /不要重复执行/u);

  h.setUsers([OTHER]);
  h.bridge.onEvent(event({ id: 'om_wrong_member', text: '@_user_1 @_user_2', mentions: [self(), worker()] }));
  await h.bridge.flush();
  assert.deepEqual(h.calls.groups[1].bots, []);

  h.setInfo(new Error('count unavailable'));
  h.bridge.onEvent(event({ id: 'om_unknown_member', text: '@_user_1 @_user_2', mentions: [self(), worker()] }));
  await h.bridge.flush();
  assert.deepEqual(h.calls.groups[2].bots, []);
  assert.equal(h.calls.groups.length, 3, 'mention still receives a reply without verified membership');
});

test('only owner URLs from the current message are passed as document authorization', async (t) => {
  const h = await harness(t);
  h.bridge.onEvent(event({
    id: 'om_owner_urls',
    text: '@_user_1 阅读 https://tenant.feishu.cn/docx/Doc123?from=chat，和 https://tenant.feishu.cn/wiki/Wiki456。另有 https://tenant.feishu.cn/file/File789',
    mentions: [self()],
  }));
  await h.bridge.flush();
  assert.deepEqual([...extractOwnerDocumentUrls(h.calls.groups[0].originalOwnerMessage)], [
    'https://tenant.feishu.cn/docx/Doc123?from=chat',
    'https://tenant.feishu.cn/wiki/Wiki456',
  ]);
  assert.deepEqual(h.calls.groups[0].originalOwnerMessage, {
    source: 'feishu-owner-raw-v1',
    messageType: 'text',
    rawContent: JSON.stringify({ text: '@_user_1 阅读 https://tenant.feishu.cn/docx/Doc123?from=chat，和 https://tenant.feishu.cn/wiki/Wiki456。另有 https://tenant.feishu.cn/file/File789' }),
  });
  assert.deepEqual(h.calls.groups[0].prompts[0].attachments, []);

  h.bridge.onEvent(event({
    id: 'om_bot_url', sender: BOT, type: 'bot', mentions: [self()],
    text: '@_user_1 读取 https://tenant.feishu.cn/docx/BotProvided',
  }));
  await h.bridge.flush();
  assert.equal(h.calls.groups[1].originalOwnerMessage, undefined);
  assert.deepEqual(h.calls.groups[1].prompts[0].attachments, []);
});

test('group attachments are never downloaded and accompanying text is still processed', async (t) => {
  const h = await harness(t);
  const content = JSON.stringify({ zh_cn: { content: [[
    { tag: 'at', user_id: SELF },
    { tag: 'text', text: '请处理正文，并查看 ' },
    { tag: 'a', text: '文档', href: 'https://tenant.feishu.cn/wiki/DocLink' },
    { tag: 'file', file_key: 'unread_file', file_name: 'private.txt' },
    { tag: 'code_block', text: 'https://tenant.feishu.cn/docx/CodeSample' },
  ]] } });
  h.bridge.onEvent(event({ id: 'om_post_attachment', messageType: 'post', content, mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.downloads, 0);
  assert.match(h.calls.groups[0].prompts[0].text, /请处理正文/u);
  assert.deepEqual(h.calls.groups[0].prompts[0].attachments, []);
  assert.deepEqual([...extractOwnerDocumentUrls(h.calls.groups[0].originalOwnerMessage)],
    ['https://tenant.feishu.cn/wiki/DocLink']);
  assert.equal(h.calls.groups[0].originalOwnerMessage.messageType, 'post');
  assert.equal(h.calls.groups[0].originalOwnerMessage.rawContent, content);
  assert.doesNotMatch(JSON.stringify(h.calls.groups[0].prompts[0]), /unread_file|private\.txt/u);
  assert.match(h.calls.texts[0].text, /附件.*私聊/u);

  h.bridge.onEvent(event({ id: 'om_image_only', messageType: 'image', content: JSON.stringify({ image_key: 'unread_image' }), mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);
  assert.equal(h.calls.downloads, 0);
  assert.match(h.calls.texts[1].text, /附件.*私聊/u);

  h.bridge.onEvent(event({ id: 'om_bot_attachment', sender: BOT, type: 'bot', messageType: 'file',
    content: JSON.stringify({ file_key: 'unread_bot_file', file_name: 'bot.txt' }), mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);
  assert.equal(h.calls.downloads, 0);
  assert.match(h.calls.replies[0].text, /附件.*私聊/u);
});

test('document access is limited to this owner message and bot replies cannot grant new URLs', async (t) => {
  const ownerUrl = 'https://tenant.feishu.cn/docx/OwnerDoc?from=chat';
  const botUrl = 'https://tenant.feishu.cn/wiki/BotDoc';
  const reads = [];
  const outcomes = [];
  const collaboration = {
    createTool() {
      return { name: 'delegate_to_group_bot', async handler() { return { text: botUrl }; } };
    },
  };
  const createGroupCopilot = createGroupSessionFactory({
    config: { appId: 'cli_test', workspace: path.resolve('.') },
    stateDirectory: path.resolve('.'),
    collaboration,
    createDocumentReader: () => async (document) => {
      reads.push(document);
      return { ok: true };
    },
    async createCopilot(_config, options) {
      const documentTool = options.extraTools.find((tool) => tool.name === 'read_lark_document');
      const delegateTool = options.extraTools.find((tool) => tool.name === 'delegate_to_group_bot');
      return {
        async ask() {
          const botReply = await delegateTool.handler({}, {});
          outcomes.push(await documentTool.handler({ document: ownerUrl }, {}));
          for (const document of [botReply.text, 'OwnerDoc', ownerUrl + '&extra=1']) {
            outcomes.push(await documentTool.handler({ document }, {}));
          }
          return '已处理';
        },
        async stop() {},
      };
    },
  });
  const h = await harness(t, { createGroupCopilot });
  h.bridge.onEvent(event({ id: 'om_owner_doc',
    text: `@_user_1 请处理 ${ownerUrl} 并让 @_user_2 协作`, mentions: [self(), worker()] }));
  await h.bridge.flush();
  assert.deepEqual(reads, [ownerUrl]);
  assert.equal(outcomes[0].ok, true);
  assert.deepEqual(outcomes.slice(1).map((item) => item.error?.code),
    ['not_authorized', 'not_authorized', 'not_authorized']);
  assert.match(h.calls.texts[0].text, /已处理/u);
});

test('bot tasks require the sole bound owner and reply by quoting the original message', async (t) => {
  const h = await harness(t);
  h.bridge.onEvent(event({ id: 'om_bot_task', sender: BOT, type: 'bot',
    text: '@_user_1 帮我处理', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);
  assert.equal(h.calls.groups[0].senderType, 'bot');
  assert.deepEqual(h.calls.groups[0].bots, []);
  assert.equal(h.calls.replies[0].messageId, 'om_bot_task');
  assert.equal(h.calls.replies[0].openId, BOT);
  assert.match(h.calls.replies[0].text, /群任务完成/u);

  h.setUsers([OTHER]);
  h.bridge.onEvent(event({ id: 'om_other_owner', sender: BOT, type: 'bot', mentions: [self()] }));
  h.setInfo({ userCount: 2, botCount: 2 });
  h.bridge.onEvent(event({ id: 'om_many_users', sender: BOT, type: 'bot', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);

  h.setInfo({ userCount: 1, botCount: 2 });
  h.setUsers([OWNER]);
  h.bridge.onEvent(event({ id: 'om_bot_command', sender: BOT, type: 'bot', text: '@_user_1 /new', mentions: [self()] }));
  h.bridge.onEvent(event({ id: 'om_unmentioned_bot', sender: BOT, type: 'bot', text: '闲聊' }));
  h.bridge.onEvent(event({ id: 'om_old_reply', sender: BOT, type: 'bot', text: '@_user_1 迟到回执', mentions: [self()], parentId: 'om_old_dispatch' }));
  h.bridge.onEvent(event({ id: 'om_echo', sender: SELF, type: 'bot', text: '@_user_1 自己', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);
  assert.equal(h.calls.resets, 0);
  assert.equal(h.calls.replies.length, 1);
});

test('group routing uses the current owner instead of the startup config snapshot', async (t) => {
  const h = await harness(t, { owner: null });
  h.bridge.onEvent(event({ id: 'om_before_bind', text: '@_user_1', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 0);
  h.setOwner(OWNER);
  h.bridge.onEvent(event({ id: 'om_after_bind', text: '@_user_1 本人', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);
  h.setOwner(OTHER);
  h.bridge.onEvent(event({ id: 'om_old_owner', text: '@_user_1', mentions: [self()] }));
  await h.bridge.flush();
  assert.equal(h.calls.groups.length, 1);
});

test('A delegates to B and B quoted @ reply resolves the tool outside the bridge queue', async (t) => {
  const started = deferred();
  let h;
  const createGroupCopilot = async ({ chatId, senderType, bots, signal, canDelegate }) => {
    assert.equal(senderType, 'user');
    const tool = h.collaboration.createTool({ chatId, bots, signal, canDelegate });
    return {
      async ask(prompt) {
        const input = JSON.parse(prompt);
        assert.match(input.text, /调研机器人/u);
        const result = await tool.handler({ botOpenId: BOT, task: '查证问题' });
        return { text: `汇总：${result.text}` };
      },
      async stop() {},
    };
  };
  h = await harness(t, { onDispatch: started.resolve, createGroupCopilot });
  h.bridge.onEvent(event({ id: 'om_owner_task', text: '@_user_1 请让 @_user_2 调研', mentions: [self(), worker()] }));
  await started.promise;
  h.bridge.onEvent(event({ id: 'om_wrong_parent', sender: BOT, type: 'bot', text: '@_user_1 错误回执', mentions: [self()], parentId: 'om_wrong' }));
  h.bridge.onEvent(event({ id: 'om_no_parent', sender: BOT, type: 'bot', text: '@_user_1 没引用', mentions: [self()] }));
  h.bridge.onEvent(event({ id: 'om_no_mention_wrong', sender: BOT, type: 'bot', text: '错误引用且没有@', parentId: 'om_wrong' }));
  h.bridge.onEvent(event({ id: 'om_unrelated', sender: 'ou_other_bot', type: 'bot', text: '闲聊' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.texts.length, 0);
  h.bridge.onEvent(event({ id: 'om_correct', sender: BOT, type: 'bot', text: '有效结果', parentId: 'om_dispatch' }));
  await h.bridge.flush();
  assert.equal(h.calls.dispatches.length, 1);
  assert.equal(h.calls.texts.length, 1);
  assert.match(h.calls.texts[0].text, /汇总：有效结果/u);
  assert.equal(h.calls.privateAsks.length, 0);
  assert.equal(h.calls.downloads, 0);

  // 模拟重启后没有任务台账：任何迟到的引用回执都不得变成新任务。
  const restarted = await harness(t);
  restarted.bridge.onEvent(event({ id: 'om_late_after_restart', sender: BOT, type: 'bot', text: '@_user_1 迟到', mentions: [self()], parentId: 'om_dispatch' }));
  await restarted.bridge.flush();
  assert.equal(restarted.calls.groups.length, 0);
});

test('two isolated bridges complete A → B → A using real collaboration tool and quoted reply', { timeout: 2_000 }, async (t) => {
  const bOwner = 'ou_owner_in_b';
  const bSelf = 'ou_b_self';
  const aInB = 'ou_a_in_b';
  const started = deferred();
  let a;
  const b = await harness(t, {
    owner: bOwner,
    selfOpenId: bSelf,
    onBotReply(reply, resultId) {
      assert.equal(reply.messageId, 'om_dispatch');
      assert.equal(reply.openId, aInB);
      setImmediate(() => a.bridge.onEvent(event({
        id: resultId, sender: BOT, type: 'bot',
        text: `@_user_1 ${reply.text}`, mentions: [self()], parentId: reply.messageId,
      })));
    },
  });
  b.setUsers([bOwner]);
  const createGroupCopilot = async (input) => {
    const factory = createGroupSessionFactory({
      config: { appId: 'cli_a' }, stateDirectory: path.resolve('.'), collaboration: a.collaboration,
      async createCopilot(config, options) {
        assert.equal(options.extraTools.length, 1);
        return {
          async ask() {
            const result = await options.extraTools[0].handler({ botOpenId: BOT, task: '完成调研' });
            assert.equal(result.status, 'replied');
            return { text: `A 汇总：${result.text}` };
          },
          async stop() {},
        };
      },
    });
    return factory(input);
  };
  a = await harness(t, {
    createGroupCopilot,
    onDispatch(dispatch) {
      assert.equal(dispatch.openId, BOT);
      setImmediate(() => b.bridge.onEvent(event({
        id: 'om_dispatch', sender: aInB, type: 'bot', text: `@_user_1 ${dispatch.text}`,
        mentions: [mention(bSelf, 'B', '@_user_1')],
      })));
      started.resolve();
    },
  });
  a.bridge.onEvent(event({ id: 'om_owner_a', text: '@_user_1 请让 @_user_2 协作', mentions: [self(), worker()] }));
  await started.promise;
  await a.bridge.flush();
  await b.bridge.flush();
  assert.equal(b.calls.groups.length, 1);
  assert.equal(b.calls.groups[0].senderType, 'bot');
  assert.deepEqual(b.calls.groups[0].bots, []);
  assert.equal(b.calls.replies.length, 1);
  assert.equal(a.calls.texts.length, 1);
  assert.match(a.calls.texts[0].text, /A 汇总：.*群任务完成/su);
  assert.equal(a.calls.privateAsks.length, 0);
  assert.equal(b.calls.privateAsks.length, 0);
});

test('group session factory injects the collaboration tool only for owner-mentioned bots and keeps session stores isolated', async () => {
  const calls = [];
  const tool = { name: 'delegate_to_group_bot', handler() {} };
  const collaboration = { createTool(input) { calls.push(input); return tool; } };
  const created = [];
  const factory = createGroupSessionFactory({
    config: { appId: 'cli_test' }, stateDirectory: path.resolve('.'), collaboration,
    async createCopilot(config, options) { created.push({ config, options }); return {}; },
  });
  const signal = new AbortController().signal;
  const canDelegate = async () => true;
  const bots = [{ openId: BOT, name: '调研机器人', description: '' }];
  const sessions = [
    await factory({ chatId: 'oc_group', senderType: 'user', bots, signal, canDelegate }),
    await factory({ chatId: 'oc_group', senderType: 'bot', bots, signal }),
    await factory({ chatId: 'oc_group', senderType: 'user', bots: [], signal }),
  ];
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0], signal: undefined }, { chatId: 'oc_group', bots, signal: undefined, canDelegate });
  assert.equal(typeof calls[0].signal?.addEventListener, 'function');
  assert.deepEqual(created.map((entry) => entry.options.extraTools.map((item) => item.name)), [
    ['delegate_to_group_bot'], [], [],
  ]);
  assert.deepEqual(created.map((entry) => entry.options.groupBotRestricted), [true, true, true]);
  await created[0].options.sessionStore.save({ sessionId: 'group-only' });
  assert.equal(await created[1].options.sessionStore.load(), null);
  assert.equal(await created[2].options.sessionStore.load(), null);
  await Promise.all(sessions.map((session) => session.stop()));
});

test('bot-originated sessions cannot run shell, read documents, share files or delegate', () => {
  const config = restrictBotSessionConfig({
    workingDirectory: path.resolve('.'),
    tools: { definitions: [{ name: 'send_file_to_chat' }, { name: 'read_lark_document' }] },
    permissions: { onRequest: () => ({ kind: 'approve-once' }) },
    enableConfigDiscovery: true,
  });
  assert.equal(config.enableConfigDiscovery, false);
  assert.deepEqual(config.tools.availableTools, []);
  for (const request of [
    { kind: 'shell' }, { kind: 'write' }, { kind: 'mcp' },
    { kind: 'custom-tool', toolName: 'send_file_to_chat' },
    { kind: 'custom-tool', toolName: 'delegate_to_group_bot' },
  ]) assert.equal(config.permissions.onRequest(request).kind, 'reject');
  assert.equal(config.permissions.onRequest({ kind: 'custom-tool', toolName: 'read_lark_document' }).kind, 'reject');
});

test('a bot task is not delivered when the owner or group membership changes during execution', async (t) => {
  const started = deferred();
  const release = deferred();
  const h = await harness(t, { createGroupCopilot: async () => ({
    async ask() { started.resolve(); await release.promise; return '不应发出'; },
    async stop() {},
  }) });
  h.bridge.onEvent(event({ id: 'om_group_changes', sender: BOT, type: 'bot',
    text: '@_user_1 执行任务', mentions: [self()] }));
  await started.promise;
  h.setInfo({ userCount: 2, botCount: 2 });
  h.setUsers([OWNER, OTHER]);
  release.resolve();
  await h.bridge.flush();
  assert.equal(h.calls.replies.length, 0);
});

test('delegation rechecks the live owner and sole human immediately before sending', async (t) => {
  for (const changed of ['membership', 'owner']) {
    await t.test(changed, async (st) => {
      const ready = deferred();
      const release = deferred();
      let outcome;
      let h;
      const createGroupCopilot = async ({ chatId, bots, signal, canDelegate }) => {
        const tool = h.collaboration.createTool({ chatId, bots, signal, canDelegate });
        return {
          async ask() {
            ready.resolve();
            await release.promise;
            outcome = await tool.handler({ botOpenId: BOT, task: '处理工作' });
            return { text: '处理结束' };
          },
          async stop() {},
        };
      };
      h = await harness(st, { createGroupCopilot });
      h.bridge.onEvent(event({ id: `om_before_${changed}`, text: '@_user_1 请 @_user_2 处理', mentions: [self(), worker()] }));
      await ready.promise;
      if (changed === 'membership') {
        h.setInfo({ userCount: 2, botCount: 2 });
        h.setUsers([OWNER, OTHER]);
      } else {
        h.setOwner(OTHER);
      }
      release.resolve();
      await h.bridge.flush();
      assert.equal(outcome.status, 'not_allowed');
      assert.equal(h.calls.dispatches.length, 0);
    });
  }
});

test('a queued bot task rechecks the sole bound owner before starting', async (t) => {
  const firstStarted = deferred();
  const release = deferred();
  let created = 0;
  const h = await harness(t, { createGroupCopilot: async () => {
    created += 1;
    return {
      async ask() { firstStarted.resolve(); await release.promise; return '完成'; },
      async stop() {},
    };
  } });
  h.bridge.onEvent(event({ id: 'om_first_bot', sender: BOT, type: 'bot', text: '@_user_1 开始', mentions: [self()] }));
  await firstStarted.promise;
  h.bridge.onEvent(event({ id: 'om_queued_bot', sender: 'ou_another_bot', type: 'bot', text: '@_user_1 新任务', mentions: [self()] }));
  await new Promise((resolve) => setImmediate(resolve));
  h.setUsers([OWNER, OTHER]);
  h.setInfo({ userCount: 2, botCount: 2 });
  release.resolve();
  await h.bridge.flush();
  assert.equal(created, 1);
  assert.equal(h.calls.replies.length, 0);
});

test('an unrelated bot can queue a new unquoted @ task while an owner task is running', async (t) => {
  const started = deferred();
  const release = deferred();
  const created = [];
  const h = await harness(t, { createGroupCopilot: async ({ senderType }) => {
    created.push(senderType);
    return {
      async ask() {
        if (senderType === 'user') { started.resolve(); await release.promise; }
        return '完成';
      },
      async stop() {},
    };
  } });
  h.bridge.onEvent(event({ id: 'om_owner_running', text: '@_user_1 先处理', mentions: [self()] }));
  await started.promise;
  h.bridge.onEvent(event({ id: 'om_new_bot_task', sender: 'ou_new_bot', type: 'bot',
    text: '@_user_1 新任务', mentions: [self()] }));
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  await h.bridge.flush();
  assert.deepEqual(created, ['user', 'bot']);
  assert.equal(h.calls.replies[0].messageId, 'om_new_bot_task');
});
