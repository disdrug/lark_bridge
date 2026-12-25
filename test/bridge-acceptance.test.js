import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import {
  createCopilotAdapter,
} from '../src/copilot-core.js';
import * as files from '../src/files.js';
import { createMemoryStore } from '../src/memory.js';
import { createOwnerBinding } from '../src/owner-binding.js';
import { createSessionActionController } from '../src/session-cards.js';
import { createSessionBrowser } from '../src/session-browser.js';
import { createSessionIntegration } from '../src/session-integration.js';
import { createUsageTracker } from '../src/usage.js';

const OWNER_OPEN_ID = 'ou_acceptance_owner';
const OTHER_OPEN_ID = 'ou_acceptance_other';
const CHAT_ID = 'oc_acceptance_private_chat';
const APP_ID = 'cli_acceptance_synthetic_app';
const APP_SECRET = 'synthetic-non-secret-value';
const CREDIT = 1_000_000_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out waiting for ${label}`));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitFor(predicate, label, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await pause(5);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`,
  );
}

function privateMessage({
  messageId,
  openId = OWNER_OPEN_ID,
  chatId = CHAT_ID,
  chatType = 'p2p',
  senderType = 'user',
  messageType = 'text',
  content,
}) {
  return {
    sender: {
      sender_type: senderType,
      sender_id: { open_id: openId },
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content,
    },
  };
}

function textMessage(messageId, text, options = {}) {
  return privateMessage({
    messageId,
    content: JSON.stringify({ text }),
    ...options,
  });
}

function fileMessage(messageId, key, name, options = {}) {
  return privateMessage({
    messageId,
    messageType: 'file',
    content: JSON.stringify({ file_key: key, file_name: name }),
    ...options,
  });
}

function cardActionEvent({
  eventId,
  view,
  action,
  key,
  page = 0,
  nonce = view.nonce,
  openId = OWNER_OPEN_ID,
  chatId = CHAT_ID,
  messageId,
}) {
  const value = { action, page, nonce };
  if (key !== undefined) value.key = key;
  return {
    header: {
      event_id: eventId,
      event_type: 'card.action.trigger',
    },
    event: {
      operator: { open_id: openId },
      context: {
        open_message_id: messageId,
        open_chat_id: chatId,
      },
      action: { value },
    },
  };
}

function createFeishuMock() {
  const actionController = createSessionActionController();
  const calls = {
    texts: [],
    openIdTexts: [],
    files: [],
    downloads: [],
    replies: [],
    sessionCards: [],
    sessionCardUpdates: [],
    stops: 0,
  };
  const downloads = new Map();
  let replyNumber = 0;
  let cardNumber = 0;

  function registerDownload(messageId, key, type, data) {
    downloads.set(
      `${messageId}\u0000${type}\u0000${key}`,
      Buffer.from(data),
    );
  }

  const feishu = {
    createReply(chatId) {
      const record = {
        chatId,
        replyId: ++replyNumber,
        starts: 0,
        updates: [],
        finishes: [],
        cancels: 0,
      };
      calls.replies.push(record);
      return {
        async start() {
          record.starts += 1;
        },
        async update(text) {
          record.updates.push(text);
        },
        async finish(text) {
          record.finishes.push(text);
        },
        async cancel() {
          record.cancels += 1;
        },
      };
    },
    async sendText(chatId, text) {
      calls.texts.push({ chatId, text });
    },
    async sendTextToOpenId(openId, text) {
      calls.openIdTexts.push({ openId, text });
    },
    async sendFile(chatId, fileName, data) {
      calls.files.push({
        chatId,
        fileName,
        data: Buffer.from(data),
      });
    },
    async download(messageId, key, type) {
      calls.downloads.push({ messageId, key, type });
      const data = downloads.get(`${messageId}\u0000${type}\u0000${key}`);
      if (!data) throw new Error('synthetic download is not registered');
      return Readable.from([data]);
    },
    async sendSessionCard(chatId, view) {
      const messageId = `om_acceptance_card_${++cardNumber}`;
      calls.sessionCards.push({ chatId, messageId, view });
      return messageId;
    },
    async updateSessionCard(messageId, view) {
      calls.sessionCardUpdates.push({ messageId, view });
      return messageId;
    },
    onSessionAction(listener) {
      return actionController.onSessionAction(listener);
    },
    async stop() {
      calls.stops += 1;
    },
  };

  return {
    feishu,
    calls,
    registerDownload,
    deliverRawCardEvent(rawEvent) {
      return actionController.handleActionEvent(rawEvent);
    },
  };
}

function createFakeCopilotSdk() {
  const state = {
    nextSessionNumber: 0,
    createdSessionIds: [],
    resumeCalls: [],
    sessions: [],
    turns: [],
    summaryCalls: [],
    metricSnapshots: new Map(),
    optionsUpdates: [],
    sessionsListRpcCalls: 0,
    externalSessions: [],
    messageNumber: 0,
    onSend: null,
    onSummary: null,
    complete(session, text) {
      const messageId = `synthetic_message_${++state.messageNumber}`;
      session.emit('assistant.message_delta', {
        data: { deltaContent: text, messageId },
      });
      session.emit('assistant.message', {
        data: { content: text, messageId },
      });
      session.emit('session.idle', { data: {} });
    },
  };

  state.onSend = async (session) => {
    state.complete(session, '已处理');
  };
  state.onSummary = async () => ({
    data: { content: '# 用户记忆' },
  });

  class FakeSession {
    constructor(sessionId, config) {
      this.sessionId = sessionId;
      this.config = config;
      this.handlers = new Map();
      this.sendCalls = [];
      this.summaryCalls = [];
      this.abortCalls = 0;
      this.disconnectCalls = 0;
      this.rpc = {
        model: {
          getCurrent: async () => ({ modelId: 'claude-sonnet-5.5' }),
        },
        usage: {
          getMetrics: async () => ({
            totalNanoAiu: state.metricSnapshots.get(this.sessionId) ?? 0,
            aiCreditsStatus: 'complete',
          }),
        },
        options: {
          update: async (value) => {
            state.optionsUpdates.push({
              sessionId: this.sessionId,
              value,
            });
            return { success: true };
          },
        },
        sessions: {
          list: async () => {
            state.sessionsListRpcCalls += 1;
            return { sessions: state.externalSessions };
          },
        },
      };
      state.sessions.push(this);
    }

    on(type, handler) {
      const registered = this.handlers.get(type) ?? [];
      registered.push(handler);
      this.handlers.set(type, registered);
      return () => {
        const current = this.handlers.get(type) ?? [];
        this.handlers.set(
          type,
          current.filter((entry) => entry !== handler),
        );
      };
    }

    emit(type, event) {
      for (const handler of [...(this.handlers.get(type) ?? [])]) {
        handler(event);
      }
    }

    async send(options) {
      this.sendCalls.push(options);
      state.turns.push({
        sessionId: this.sessionId,
        prompt: options.prompt,
        options,
      });
      await state.onSend(this, options);
    }

    async sendAndWait(promptOrOptions, timeout) {
      if (typeof promptOrOptions === 'string') {
        this.summaryCalls.push(promptOrOptions);
        state.summaryCalls.push({
          sessionId: this.sessionId,
          prompt: promptOrOptions,
          timeout,
        });
        return state.onSummary(this, promptOrOptions, timeout);
      }
      await this.send(promptOrOptions);
      return { data: { content: '' } };
    }

    async abort() {
      this.abortCalls += 1;
    }

    async disconnect() {
      this.disconnectCalls += 1;
    }
  }

  const client = {
    async start() {},
    async createSession(config) {
      const sessionId = `session-${++state.nextSessionNumber}`;
      state.createdSessionIds.push(sessionId);
      return new FakeSession(sessionId, config);
    },
    async resumeSession(sessionId, config) {
      state.resumeCalls.push(sessionId);
      return new FakeSession(sessionId, config);
    },
    async listModels() {
      return [{ id: 'synthetic-default-model' }];
    },
    async stop() {},
    async forceStop() {},
  };

  class FakeToolSet {
    addBuiltIn() { return this; }
    addMcp() { return this; }
    addCustom() { return this; }
  }

  const deps = {
    verifyExecutable: async () => {},
    createClient: () => client,
    makeRuntimeConnection: (options) => ({ kind: 'synthetic', ...options }),
    defineTool: (name, config) => ({ name, ...config }),
    ToolSet: FakeToolSet,
    resolveWorkspacePath: files.resolveWorkspacePath,
    resolveWorkspaceRoot: async (workspace) => realpath(workspace),
    sourceEnv: { HOME: '/synthetic/home', PATH: '/synthetic/bin' },
  };

  return { state, deps };
}

async function createAcceptanceHarness(t, options = {}) {
  const root = await mkdtemp(
    path.join(tmpdir(), 'lark-bridge-acceptance-'),
  );
  const workspace = path.join(root, 'workspace');
  const stateDirectory = path.join(root, 'state');
  const configPath = path.join(root, 'config.json');
  await mkdir(workspace, { recursive: true });
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(stateDirectory, 0o700);
  }

  const config = {
    appId: APP_ID,
    appSecret: APP_SECRET,
    allowedOpenIds: options.allowedOpenIds ?? [],
    workspace,
    copilotPath: path.join(root, 'synthetic-copilot'),
  };
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const ownerBinding = createOwnerBinding({ config, configPath, stateDirectory });
  await ownerBinding.load();

  const createdSessionIds = new Set();
  const sessionCreatedEvents = [];
  const feishuMock = createFeishuMock();
  const sdk = createFakeCopilotSdk();
  const usageTracker = options.usageTracker
    ? createUsageTracker({ rpcTimeoutMs: 200 })
    : undefined;
  const memoryStores = new Map();

  async function getMemoryStore() {
    if (!options.memory) return null;
    const userId = ownerBinding.getOwnerOpenId();
    if (!userId) return null;
    let store = memoryStores.get(userId);
    if (!store) {
      store = createMemoryStore({ configPath, userId, timeoutMs: 500 });
      memoryStores.set(userId, store);
    }
    return store;
  }

  const copilot = await createCopilotAdapter(config, {
    ...sdk.deps,
    stateDirectory,
    timeoutMs: options.timeoutMs ?? 1_000,
    stopTimeoutMs: 200,
    startTimeoutMs: 200,
    sessionTimeoutMs: 200,
    ...(usageTracker ? { usageTracker } : {}),
    ...(options.memory ? { getMemoryStore } : {}),
    onSessionCreated(info) {
      if (info && typeof info.sessionId === 'string') {
        createdSessionIds.add(info.sessionId);
        sessionCreatedEvents.push({ ...info });
      }
    },
  });

  const sessionBrowser = createSessionBrowser();
  let sessionIntegration = null;
  const sessionFacade = {
    openSessions: (input) => sessionIntegration.openSessions(input),
    recordTurn: (input) => sessionIntegration.recordTurn(input),
    recordNewSession: (input) => sessionIntegration.recordNewSession(input),
    flush: () => sessionIntegration?.flush() ?? Promise.resolve(),
    stop: () => sessionIntegration?.stop(),
  };

  const bridge = await createBridge({
    config,
    feishu: feishuMock.feishu,
    copilot,
    files,
    ownerBinding,
    sessionIntegration: sessionFacade,
    createdSessionIds,
    statePath: path.join(stateDirectory, 'bridge-state.json'),
    statusPath: path.join(stateDirectory, 'status.json'),
  });

  sessionIntegration = createSessionIntegration({
    browser: sessionBrowser,
    feishu: feishuMock.feishu,
    authorizeAction(action) {
      const ownerOpenId = ownerBinding.getOwnerOpenId();
      if (!ownerOpenId || !action || action.openId !== ownerOpenId) {
        return { authorized: false };
      }
      const fallbackId = [
        'card',
        action.messageId,
        action.nonce,
        action.action,
        action.page,
        action.key ?? 'none',
      ].join(':');
      return {
        id: action.eventId ?? fallbackId,
        ownerOpenId,
        chatId: action.chatId,
        messageId: action.messageId,
        action,
      };
    },
    getTurnContext: (context) => bridge.getSessionActionContext(context),
    resumeSession: (sessionId, context) =>
      bridge.resumeSession(sessionId, context),
  });
  sessionIntegration.start();

  const cleanupHooks = [];
  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    for (const hook of cleanupHooks.reverse()) {
      try {
        await hook();
      } catch {
        // Test cleanup must continue to bridge shutdown and temp removal.
      }
    }
    await bridge.stop({ drain: false }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
  t.after(dispose);

  async function deliverCard(rawEvent) {
    const ack = feishuMock.deliverRawCardEvent(rawEvent);
    await new Promise((resolve) => setImmediate(resolve));
    await sessionIntegration.flush();
    return ack;
  }

  return {
    root,
    workspace,
    stateDirectory,
    configPath,
    config,
    ownerBinding,
    bridge,
    copilot,
    sessionBrowser,
    sessionIntegration,
    feishu: feishuMock.feishu,
    feishuMock,
    calls: feishuMock.calls,
    sdk,
    createdSessionIds,
    sessionCreatedEvents,
    usageTracker,
    getMemoryStore,
    deliverCard,
    deferCleanup(hook) {
      cleanupHooks.push(hook);
    },
  };
}

function outboundText(harness) {
  return JSON.stringify({
    texts: harness.calls.texts,
    openIdTexts: harness.calls.openIdTexts,
    replies: harness.calls.replies.map((reply) => ({
      updates: reply.updates,
      finishes: reply.finishes,
    })),
    cards: harness.calls.sessionCards,
    cardUpdates: harness.calls.sessionCardUpdates,
  });
}

test('首条有效私聊绑定唯一 owner，附件有提示且真实工具可回传工作区外可读文件', async (t) => {
  const h = await createAcceptanceHarness(t);
  const outsideDirectory = path.join(h.root, 'outside');
  const outsideFile = path.join(outsideDirectory, 'synthetic-report.txt');
  const outsideBytes = Buffer.from('synthetic external report');
  const attachmentBytes = Buffer.from('synthetic attachment bytes');
  await mkdir(outsideDirectory, { recursive: true });
  await writeFile(outsideFile, outsideBytes);

  h.feishuMock.registerDownload(
    'om_acceptance_attachment',
    'file_acceptance_attachment',
    'file',
    attachmentBytes,
  );
  const toolOutcomes = [];
  h.sdk.state.onSend = async (session, options) => {
    const message = JSON.parse(options.prompt);
    if (message.text === '首条绑定消息') {
      h.sdk.state.complete(session, '绑定完成');
      return;
    }
    assert.equal(message.text, '把附件处理完并回传报告');
    const tool = session.config.tools.definitions.find(
      (definition) => definition.name === 'send_file_to_chat',
    );
    assert.ok(tool, 'core must expose send_file_to_chat to the real session');
    toolOutcomes.push(await tool.handler(
      { relativePath: outsideFile },
      { sessionId: session.sessionId },
    ));
    h.sdk.state.complete(session, '报告已回传');
  };

  h.bridge.onEvent(textMessage('om_acceptance_bind', '首条绑定消息'));
  await h.bridge.flush();
  assert.equal(h.ownerBinding.getOwnerOpenId(), OWNER_OPEN_ID);

  h.bridge.onEvent(textMessage(
    'om_acceptance_other_denied',
    '另一个人不应进入模型',
    { openId: OTHER_OPEN_ID },
  ));
  await h.bridge.flush();
  assert.equal(h.sdk.state.turns.length, 1);
  assert.equal(h.calls.replies.length, 1);
  assert.equal(h.calls.texts.length, 0);
  const persisted = createOwnerBinding({
    config: h.config,
    configPath: h.configPath,
    stateDirectory: h.stateDirectory,
  });
  assert.equal(await persisted.load(), OWNER_OPEN_ID);
  assert.deepEqual(
    JSON.parse(await readFile(h.configPath, 'utf8')).allowedOpenIds,
    [OWNER_OPEN_ID],
  );
  if (process.platform !== 'win32') {
    assert.equal((await stat(h.stateDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(h.configPath)).mode & 0o777, 0o600);
  }

  h.bridge.onEvent(fileMessage(
    'om_acceptance_attachment',
    'file_acceptance_attachment',
    '输入.txt',
  ));
  await h.bridge.flush();
  assert.ok(h.calls.texts.some(
    (entry) => entry.chatId === CHAT_ID && entry.text === '已收到文件',
  ));
  assert.equal(h.sdk.state.turns.length, 1);

  h.bridge.onEvent(textMessage(
    'om_acceptance_use_attachment',
    '把附件处理完并回传报告',
  ));
  await h.bridge.flush();

  assert.deepEqual(toolOutcomes, [{ status: 'sent' }]);
  assert.equal(h.calls.files.length, 1);
  assert.equal(h.calls.files[0].chatId, CHAT_ID);
  assert.equal(h.calls.files[0].fileName, 'synthetic-report.txt');
  assert.deepEqual(h.calls.files[0].data, outsideBytes);

  const attachmentTurn = h.sdk.state.turns.at(-1);
  const message = JSON.parse(attachmentTurn.prompt);
  assert.equal(message.attachments.length, 1);
  assert.match(
    message.attachments[0].relative_path,
    /^lark_file\/msg-[^/]+\/输入\.txt$/u,
  );
  const canonicalWorkspace = await realpath(h.workspace);
  const canonicalAttachment = await realpath(message.attachments[0].local_path);
  assert.equal(
    path.relative(canonicalWorkspace, canonicalAttachment)
      .split(path.sep)
      .join('/'),
    message.attachments[0].relative_path,
  );
  assert.equal(h.sdk.state.turns.some(
    (turn) => turn.prompt.includes('另一个人不应进入模型'),
  ), false);
});

test('长任务靠工具进度保持存活，成功正文只追加一次本轮用量且没有失败误报', async (t) => {
  const h = await createAcceptanceHarness(t, {
    usageTracker: true,
    timeoutMs: 250,
  });
  h.sdk.state.metricSnapshots.set('session-1', 5 * CREDIT);
  h.sdk.state.onSend = async (session) => {
    session.emit('tool.execution_start', {
      data: { toolCallId: 'tool-long-task', toolName: 'synthetic_tool' },
    });
    for (let index = 0; index < 4; index += 1) {
      await pause(90);
      session.emit('tool.execution_progress', {
        data: { toolCallId: 'tool-long-task', index },
      });
    }
    h.sdk.state.metricSnapshots.set(session.sessionId, 6.75 * CREDIT);
    session.emit('assistant.usage', {
      id: 'usage-long-task',
      type: 'assistant.usage',
      data: {
        totalNanoAiu: 1.75 * CREDIT,
        aiCreditsStatus: 'complete',
        accounting: {
          usageId: 'usage-long-task-1',
          sourceSessionId: session.sessionId,
          sequence: 1,
        },
      },
    });
    h.sdk.state.complete(session, '耗时任务已经完成');
  };

  h.bridge.onEvent(textMessage(
    'om_acceptance_long_task',
    '请运行一个持续汇报进度的长任务',
  ));
  await h.bridge.flush();

  assert.equal(h.calls.replies.length, 1);
  assert.equal(h.calls.replies[0].finishes.length, 1);
  const finalText = h.calls.replies[0].finishes[0];
  assert.equal(
    finalText,
    '耗时任务已经完成\n\n本消息花费 1.75 credit',
  );
  assert.equal((finalText.match(/本消息花费/gu) ?? []).length, 1);
  assert.doesNotMatch(
    finalText,
    /处理失败|生成未能完成|处理超时|Copilot 未返回/u,
  );
  assert.equal(h.calls.texts.length, 0);
  assert.equal(h.calls.replies[0].cancels, 0);
});

test('/new 不等待旧会话总结，新会话立即可用且总结只写内部记忆不外发', async (t) => {
  const h = await createAcceptanceHarness(t, { memory: true });
  const summaryStarted = deferred();
  const summaryGate = deferred();
  let summaryReleased = false;
  h.deferCleanup(() => {
    summaryReleased = true;
    summaryGate.resolve();
  });

  h.sdk.state.onSummary = async (session, prompt, timeout) => {
    summaryStarted.resolve({ sessionId: session.sessionId, prompt, timeout });
    await summaryGate.promise;
    return {
      data: {
        content: '# 用户记忆\n- 偏好：回答保持简洁直接',
      },
    };
  };
  h.sdk.state.onSend = async (session, options) => {
    const message = JSON.parse(options.prompt);
    h.sdk.state.complete(
      session,
      message.text === '新会话消息' ? '新会话答复' : '旧会话答复',
    );
  };

  h.bridge.onEvent(textMessage('om_acceptance_old_turn', '旧会话消息'));
  await h.bridge.flush();
  assert.deepEqual(h.sdk.state.createdSessionIds, ['session-1']);

  h.bridge.onEvent(textMessage('om_acceptance_new_command', '/new'));
  await withTimeout(h.bridge.flush(), 1_000, '/new confirmation');
  assert.ok(h.calls.texts.some(
    (entry) => entry.chatId === CHAT_ID && entry.text === '已新建会话',
  ));

  const started = await withTimeout(
    summaryStarted.promise,
    1_000,
    'background summary start',
  );
  assert.equal(started.sessionId, 'session-1');
  assert.equal(summaryReleased, false);
  assert.deepEqual(h.sdk.state.createdSessionIds, ['session-1', 'session-2']);

  h.bridge.onEvent(textMessage('om_acceptance_new_turn', '新会话消息'));
  await h.bridge.flush();
  assert.equal(
    h.sdk.state.turns.at(-1).sessionId,
    'session-2',
  );
  assert.equal(JSON.parse(h.sdk.state.turns.at(-1).prompt).text, '新会话消息');

  summaryGate.resolve();
  await waitFor(
    async () => {
      const store = await h.getMemoryStore();
      const injected = await store.readForInjection();
      return typeof injected === 'string' && injected.includes('回答保持简洁直接');
    },
    'validated memory update',
  );

  assert.equal(h.sdk.state.summaryCalls.length, 1);
  assert.notEqual(h.sdk.state.summaryCalls[0].sessionId, 'session-2');
  const outbound = outboundText(h);
  assert.equal(outbound.includes('长期记忆整理器'), false);
  assert.equal(outbound.includes('# 用户记忆'), false);
  assert.equal(outbound.includes('回答保持简洁直接'), false);
  assert.deepEqual(
    h.sessionCreatedEvents.map((event) => event.sessionId),
    ['session-1', 'session-2'],
  );
});

test('/sessions 只列本进程会话，查看/继续精确回旧会话，非法或过期点击不误切', async (t) => {
  const h = await createAcceptanceHarness(t);
  h.sdk.state.externalSessions = [{
    resumeId: 'external-process-only-session',
    name: '不应出现在卡片中',
  }];
  const responses = new Map([
    ['旧会话问题', '旧会话答复'],
    ['当前会话问题', '当前会话答复'],
    ['回到旧会话后的问题', '旧会话后续答复'],
  ]);
  h.sdk.state.onSend = async (session, options) => {
    const message = JSON.parse(options.prompt);
    h.sdk.state.complete(session, responses.get(message.text) ?? '已处理');
  };

  h.bridge.onEvent(textMessage('om_acceptance_session_one', '旧会话问题'));
  await h.bridge.flush();
  h.bridge.onEvent(textMessage('om_acceptance_session_reset', '/new'));
  await h.bridge.flush();
  h.bridge.onEvent(textMessage('om_acceptance_session_two', '当前会话问题'));
  await h.bridge.flush();

  h.bridge.onEvent(textMessage('om_acceptance_sessions_list', '/sessions'));
  await h.bridge.flush();
  assert.equal(h.calls.sessionCards.length, 1);
  const card = h.calls.sessionCards[0];
  assert.equal(card.chatId, CHAT_ID);
  const listView = card.view;
  assert.equal(listView.kind, 'list');
  assert.equal(listView.items.length, 2);
  assert.deepEqual(
    listView.items.map((item) => item.title).sort(),
    ['当前会话问题', '旧会话问题'].sort(),
  );
  assert.equal(
    listView.items.find((item) => item.title === '当前会话问题').current,
    true,
  );
  const listJson = JSON.stringify(listView);
  assert.equal(listJson.includes('external-process-only-session'), false);
  assert.equal(listJson.includes('不应出现在卡片中'), false);
  assert.equal(h.sdk.state.sessionsListRpcCalls, 0);

  const oldItem = listView.items.find((item) => item.title === '旧会话问题');
  const historyAck = await h.deliverCard(cardActionEvent({
    eventId: 'evt_acceptance_history_old',
    view: listView,
    action: 'history',
    key: oldItem.key,
    messageId: card.messageId,
  }));
  assert.equal(historyAck.toast?.type, 'info');
  const historyView = h.calls.sessionCardUpdates.at(-1).view;
  assert.equal(historyView.kind, 'history');
  assert.equal(historyView.current, false);
  assert.deepEqual(
    historyView.items.map((item) => item.text),
    ['旧会话问题', '旧会话答复'],
  );
  assert.deepEqual(h.sdk.state.resumeCalls, []);

  const resumeAck = await h.deliverCard(cardActionEvent({
    eventId: 'evt_acceptance_resume_old',
    view: listView,
    action: 'resume',
    key: oldItem.key,
    messageId: card.messageId,
  }));
  assert.equal(resumeAck.toast?.type, 'info');
  assert.deepEqual(h.sdk.state.resumeCalls, ['session-1']);
  assert.equal(h.calls.sessionCardUpdates.at(-1).view.current, true);
  assert.deepEqual(await h.copilot.getSessionInfo(), {
    sessionId: 'session-1',
    createdInProcess: true,
    active: true,
  });

  h.bridge.onEvent(textMessage(
    'om_acceptance_after_resume',
    '回到旧会话后的问题',
  ));
  await h.bridge.flush();
  assert.equal(h.sdk.state.turns.at(-1).sessionId, 'session-1');
  assert.equal(
    JSON.parse(h.sdk.state.turns.at(-1).prompt).text,
    '回到旧会话后的问题',
  );
  assert.deepEqual(
    h.sessionCreatedEvents.map((event) => event.sessionId),
    ['session-1', 'session-2'],
  );

  const resumeCallsBeforeInvalid = [...h.sdk.state.resumeCalls];
  const invalidKeyAck = await h.deliverCard(cardActionEvent({
    eventId: 'evt_acceptance_invalid_key',
    view: listView,
    action: 'resume',
    key: `sk_${'a'.repeat(24)}`,
    messageId: card.messageId,
  }));
  assert.equal(invalidKeyAck.toast?.type, 'info');
  assert.ok(h.calls.texts.some(
    (entry) => entry.text.includes('会话标识无效'),
  ));
  assert.deepEqual(h.sdk.state.resumeCalls, resumeCallsBeforeInvalid);
  assert.equal((await h.copilot.getSessionInfo()).sessionId, 'session-1');

  const expiredAck = await h.deliverCard(cardActionEvent({
    eventId: 'evt_acceptance_expired_nonce',
    view: listView,
    action: 'resume',
    key: listView.items.find(
      (item) => item.title === '当前会话问题',
    ).key,
    nonce: 'expired_card_nonce',
    messageId: card.messageId,
  }));
  assert.equal(expiredAck.toast?.type, 'info');
  assert.ok(h.calls.texts.some(
    (entry) => entry.text.includes('会话卡片已过期'),
  ));
  assert.deepEqual(h.sdk.state.resumeCalls, resumeCallsBeforeInvalid);
  assert.equal((await h.copilot.getSessionInfo()).sessionId, 'session-1');

  const malformedRaw = cardActionEvent({
    eventId: 'evt_acceptance_malformed',
    view: listView,
    action: 'resume',
    key: oldItem.key,
    messageId: card.messageId,
  });
  delete malformedRaw.event.action.value.nonce;
  const malformedAck = await h.deliverCard(malformedRaw);
  assert.equal(malformedAck.toast?.type, 'error');
  assert.deepEqual(h.sdk.state.resumeCalls, resumeCallsBeforeInvalid);
  assert.equal((await h.copilot.getSessionInfo()).sessionId, 'session-1');
});
