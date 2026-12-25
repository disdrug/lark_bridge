import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCopilotAdapter } from '../src/copilot-core.js';
import { resolveWorkspacePath } from '../src/files.js';

async function createTestDirs(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lark-copilot-session-test-'));
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace);
  await mkdir(runtime);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, workspace, runtime };
}

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function createMemorySessionStore(initial = null) {
  let record = initial ? { ...initial } : null;
  return {
    async load() {
      return record ? { ...record } : null;
    },
    async save(next) {
      record = { ...next };
    },
    async clear() {
      record = null;
    },
    peek() {
      return record ? { ...record } : null;
    },
  };
}

function createHarness(overrides = {}) {
  const state = {
    createSessionCalls: 0,
    resumeCalls: [],
    sessionConfigs: [],
    sessions: [],
    startCalls: 0,
    stopCalls: 0,
    listModelsCalls: 0,
    currentModelCalls: 0,
    onTurn: null,
    resumeImpl: null,
    createSessionImpl: null,
  };

  state.onTurn = (session) => {
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'answer', messageId: 'message-final' },
    });
    return { data: { content: 'answer', messageId: 'message-final' } };
  };

  class FakeSession {
    constructor(sessionId) {
      this.sessionId = sessionId;
      this.handlers = new Map();
      this.sendCalls = [];
      this.optionUpdates = [];
      this.abortCalls = 0;
      this.disconnectCalls = 0;
      this.rpc = {
        options: {
          update: async (params) => {
            this.optionUpdates.push(params);
            return { success: true };
          },
        },
        model: {
          getCurrent: async () => {
            state.currentModelCalls += 1;
            return { modelId: 'claude-sonnet-5.5' };
          },
        },
      };
      if (overrides.eventDrivenSession) {
        this.send = async (options) => {
          this.sendCalls.push({ options });
          const index = this.sendCalls.length;
          void Promise.resolve()
            .then(() => state.onTurn(this, options, index))
            .then(
              (message) => {
                if (message?.data?.content) {
                  this.emit('assistant.message', message);
                }
                this.emit('session.idle', { data: { mode: 'default' } });
              },
              (error) => {
                this.emit('session.error', {
                  data: { message: error?.message ?? 'synthetic error' },
                });
              },
            );
          return `user-message-${index}`;
        };
      }
    }

    on(type, handler) {
      const handlers = this.handlers.get(type) ?? [];
      handlers.push(handler);
      this.handlers.set(type, handlers);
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

    async sendAndWait(options, timeout) {
      const normalizedOptions =
        typeof options === 'string' ? { prompt: options } : options;
      this.sendCalls.push({ options: normalizedOptions, timeout });
      return state.onTurn(this, normalizedOptions, this.sendCalls.length);
    }

    async abort() {
      this.abortCalls += 1;
    }

    async disconnect() {
      this.disconnectCalls += 1;
    }
  }

  const makeSession = (sessionId) => new FakeSession(sessionId);

  class FakeClient {
    async start() {
      state.startCalls += 1;
    }

    async createSession(config) {
      state.createSessionCalls += 1;
      state.sessionConfigs.push(config);
      if (state.createSessionImpl) {
        return state.createSessionImpl(config);
      }
      const session = new FakeSession(`session-${state.createSessionCalls}`);
      state.sessions.push(session);
      return session;
    }

    async resumeSession(sessionId, config) {
      state.resumeCalls.push(sessionId);
      state.sessionConfigs.push(config);
      if (state.resumeImpl) {
        return state.resumeImpl(sessionId, config);
      }
      const session = new FakeSession(sessionId);
      state.sessions.push(session);
      return session;
    }

    async listModels() {
      state.listModelsCalls += 1;
      return [{ id: 'claude-sonnet-5.5' }];
    }

    async stop() {
      state.stopCalls += 1;
    }
  }

  const sessionStore = overrides.sessionStore ?? createMemorySessionStore();
  const deps = {
    verifyExecutable: async () => {},
    createClient: () => new FakeClient(),
    makeRuntimeConnection: (options) => ({ kind: 'fake', ...options }),
    defineTool: (name, config) => ({ name, ...config }),
    ToolSet: class {},
    resolveWorkspacePath,
    resolveWorkspaceRoot: async (workspace) => realpath(workspace),
    stateDirectory: overrides.stateDirectory,
    sourceEnv: {},
    timeoutMs: overrides.timeoutMs ?? 300,
    startTimeoutMs: 200,
    sessionTimeoutMs: 200,
    stopTimeoutMs: 200,
    sessionStore,
  };
  for (const [key, value] of Object.entries(overrides.deps ?? {})) {
    deps[key] = value;
  }
  state.makeSession = makeSession;
  return { state, deps, sessionStore };
}

function config(workspace, copilotPath) {
  return {
    appId: 'cli_session_test_app',
    appSecret: 'synthetic-secret',
    allowedOpenIds: [],
    workspace,
    copilotPath,
  };
}

test('ask injects the latest memory each turn and returns usage metadata once', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const prompts = [];
  const memoryBlocks = [
    '<user_memory>\n- 偏好：先给结论\n</user_memory>',
    '<user_memory>\n- 偏好：用表格\n</user_memory>',
  ];
  let memoryIndex = 0;
  const order = [];
  const usageCalls = [];
  harness.state.onTurn = (_session, options) => {
    order.push('send');
    prompts.push(options.prompt);
    return { data: { content: 'answer' } };
  };
  const memoryStore = {
    async readForInjection() {
      order.push('memory');
      return memoryBlocks[memoryIndex++];
    },
  };
  const usageTracker = {
    reset() {
      order.push('reset');
    },
    async beginTurn(session, options) {
      order.push('begin');
      usageCalls.push({ sessionId: session.sessionId, ...options });
      return {
        async finish() {
          order.push('finish');
          return {
            visible: true,
            verified: true,
            text: '本消息花费 0.25 credit',
            totalNanoAiu: 250_000_000,
            credits: 0.25,
            source: 'rpc-delta',
            reason: null,
          };
        },
      };
    },
  };
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore,
    usageTracker,
  });

  const first = await adapter.ask('first question');
  const second = await adapter.ask('second question');
  assert.deepEqual(first, {
    text: 'answer',
    usage: {
      visible: true,
      verified: true,
      text: '本消息花费 0.25 credit',
      totalNanoAiu: 250_000_000,
      credits: 0.25,
      source: 'rpc-delta',
      reason: null,
    },
  });
  assert.equal(second.text, 'answer');
  assert.equal(first.text.includes('本消息花费'), false);
  assert.equal(prompts[0], `${memoryBlocks[0]}\n\nfirst question`);
  assert.equal(prompts[1], `${memoryBlocks[1]}\n\nsecond question`);
  assert.deepEqual(usageCalls, [
    { sessionId: 'session-1', freshSession: true },
    { sessionId: 'session-1', freshSession: false },
  ]);
  assert.deepEqual(
    order.filter((event) => event !== 'reset'),
    ['memory', 'begin', 'send', 'finish', 'memory', 'begin', 'send', 'finish'],
  );
  assert.match(
    harness.state.sessionConfigs[0].systemMessage.content,
    /本轮最新用户记忆随当前消息提供/,
  );
  assert.equal(
    harness.state.sessionConfigs[0].systemMessage.content.includes('先给结论'),
    false,
  );
  await adapter.stop();
});

test('memory and usage failures fail open without inventing Credits', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const prompts = [];
  harness.state.onTurn = (_session, options) => {
    prompts.push(options.prompt);
    return { data: { content: 'plain answer' } };
  };
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore: {
      async readForInjection() {
        throw new Error('memory failure');
      },
    },
    usageTracker: {
      reset() {},
      async beginTurn() {
        throw new Error('usage failure');
      },
    },
  });

  const result = await adapter.ask('original prompt');
  assert.equal(result.text, 'plain answer');
  assert.equal(result.usage.text, null);
  assert.equal(result.usage.visible, false);
  assert.deepEqual(prompts, ['original prompt']);
  await adapter.stop();
});

test('exact resume failure preserves the old active session and saved record', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const canonicalWorkspace = await realpath(workspace);
  const harness = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), harness.deps);

  await adapter.ask('first');
  assert.equal(await adapter.getCurrentSessionId(), 'session-1');
  assert.equal(harness.sessionStore.peek().sessionId, 'session-1');

  let mismatchedDisconnects = 0;
  harness.state.resumeImpl = async () => ({
    sessionId: 'session-wrong',
    async disconnect() {
      mismatchedDisconnects += 1;
    },
  });
  await assert.rejects(
    adapter.resumeSession('session-target'),
    { code: 'COPILOT_SESSION_RESUME_FAILED' },
  );
  assert.equal(mismatchedDisconnects, 1);
  assert.equal(await adapter.getCurrentSessionId(), 'session-1');
  assert.equal(harness.sessionStore.peek().sessionId, 'session-1');

  harness.state.resumeImpl = async () => {
    throw new Error('raw resume failure');
  };
  await assert.rejects(
    adapter.resumeSession('session-target'),
    { code: 'COPILOT_SESSION_RESUME_FAILED' },
  );
  assert.equal(await adapter.getCurrentSessionId(), 'session-1');
  assert.deepEqual(harness.sessionStore.peek(), {
    version: 1,
    sessionId: 'session-1',
    workspace: canonicalWorkspace,
  });

  harness.state.resumeImpl = null;
  const resumed = await adapter.resumeSession('session-target');
  assert.deepEqual(resumed, {
    sessionId: 'session-target',
    createdInProcess: false,
    active: true,
  });
  assert.equal(harness.sessionStore.peek().sessionId, 'session-target');
  assert.equal(harness.state.sessions[0].disconnectCalls, 1);
  await adapter.stop();
});

test('same-process created sessions stay marked new after switching away and back', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const created = [];
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    onSessionCreated: (input) => created.push(input),
  });

  assert.deepEqual(await adapter.createNewSession(), {
    sessionId: 'session-1',
    createdInProcess: true,
    active: true,
  });
  assert.deepEqual(await adapter.resumeSession('session-external'), {
    sessionId: 'session-external',
    createdInProcess: false,
    active: true,
  });
  assert.deepEqual(await adapter.resumeSession('session-1'), {
    sessionId: 'session-1',
    createdInProcess: true,
    active: true,
  });
  assert.equal(harness.state.createSessionCalls, 1);
  assert.deepEqual(created, [
    { sessionId: 'session-1', workspace: await realpath(workspace) },
  ]);
  await adapter.stop();
});

test('an auto-restored persisted session is never reported as created in this process', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const canonicalWorkspace = await realpath(workspace);
  const store = createMemorySessionStore({
    version: 1,
    sessionId: 'session-previous-process',
    workspace: canonicalWorkspace,
  });
  const harness = createHarness({ stateDirectory: runtime, sessionStore: store });
  const created = [];
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    onSessionCreated: (input) => created.push(input),
  });

  assert.equal((await adapter.ask('continue')).text, 'answer');
  assert.deepEqual(harness.state.resumeCalls, ['session-previous-process']);
  assert.deepEqual(created, []);
  assert.deepEqual(await adapter.getSessionInfo(), {
    sessionId: 'session-previous-process',
    createdInProcess: false,
    active: true,
  });
  assert.equal(await adapter.getCurrentSessionId(), 'session-previous-process');
  await adapter.stop();
});

test('new session connects while old-session memory summary stays isolated in background', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  let oldSendFileHandler = null;
  let summaryInput = null;
  let summaryOutput = null;
  let releaseSummary;
  let summaryEnteredResolve;
  let summaryDoneResolve;
  const summaryGate = new Promise((resolve) => {
    releaseSummary = resolve;
  });
  const summaryEntered = new Promise((resolve) => {
    summaryEnteredResolve = resolve;
  });
  const summaryDone = new Promise((resolve) => {
    summaryDoneResolve = resolve;
  });
  harness.state.onTurn = (session, options) => {
    if (options.prompt === '汇总旧会话') {
      return { data: { content: '# 用户记忆\n\n- 偏好：简洁' } };
    }
    if (session.sessionId === 'session-1' && !oldSendFileHandler) {
      oldSendFileHandler = harness.state.sessionConfigs[0].tools.definitions
        .find((tool) => tool.name === 'send_file_to_chat').handler;
    }
    return { data: { content: 'answer' } };
  };
  let usageBegins = 0;
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore: {
      async readForInjection() {
        return '<user_memory>\n- 偏好：先结论\n</user_memory>';
      },
      async summarizeOnReset(input) {
        summaryInput = input;
        summaryEnteredResolve();
        await summaryGate;
        summaryOutput = await input.summarize({
          prompt: '汇总旧会话',
          signal: new AbortController().signal,
          timeoutMs: 200,
        });
        summaryDoneResolve();
        return { status: 'updated' };
      },
    },
    usageTracker: {
      reset() {},
      async beginTurn() {
        usageBegins += 1;
        return { async finish() { return null; } };
      },
    },
  });

  await adapter.ask('old turn');
  assert.equal(usageBegins, 1);
  const newInfo = await adapter.createNewSession();
  assert.deepEqual(newInfo, {
    sessionId: 'session-2',
    createdInProcess: true,
    active: true,
  });
  assert.equal(harness.state.createSessionCalls, 2);
  await summaryEntered;
  assert.equal(summaryInput.hadConversation, true);
  assert.deepEqual(harness.state.sessions[0].optionUpdates, [
    { tools: { availableTools: [] } },
  ]);
  assert.deepEqual(
    await oldSendFileHandler(
      { relativePath: 'anything.txt' },
      { sessionId: 'session-1' },
    ),
    { status: 'not_requested' },
  );
  assert.equal(usageBegins, 1);

  releaseSummary();
  await summaryDone;
  await waitFor(() => harness.state.sessions[0].disconnectCalls === 1, 'summary cleanup');
  assert.equal(summaryOutput, '# 用户记忆\n\n- 偏好：简洁');
  assert.equal(harness.state.sessions[0].sendCalls.length, 2);
  assert.equal(harness.state.sessions[0].sendCalls[1].options.prompt, '汇总旧会话');
  assert.equal(usageBegins, 1);

  assert.equal((await adapter.ask('new turn')).text, 'answer');
  assert.equal(usageBegins, 2);
  assert.equal(await adapter.getCurrentSessionId(), 'session-2');
  await adapter.stop();
});

test('no old record skips memory summary while still creating a new session', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  let summarizeCalls = 0;
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore: {
      async readForInjection() {
        return null;
      },
      async summarizeOnReset() {
        summarizeCalls += 1;
        return { status: 'updated', count: 0 };
      },
    },
  });

  assert.deepEqual(await adapter.createNewSession(), {
    sessionId: 'session-1',
    createdInProcess: true,
    active: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(summarizeCalls, 0);
  assert.equal(harness.state.createSessionCalls, 1);
  await adapter.stop();
});

test('background summary failure cannot block or invalidate the new session', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  let summarySettled = false;
  harness.state.onTurn = (_session, options) => {
    if (options.prompt === 'failed summary') {
      throw new Error('synthetic summary failure');
    }
    return { data: { content: 'healthy answer' } };
  };
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore: {
      async readForInjection() {
        return null;
      },
      async summarizeOnReset({ summarize }) {
        try {
          await summarize({
            prompt: 'failed summary',
            signal: new AbortController().signal,
            timeoutMs: 200,
          });
        } catch {
          // Mirrors memoryStore failure isolation.
        } finally {
          summarySettled = true;
        }
        return { status: 'failed', count: 0 };
      },
    },
  });

  await adapter.ask('old turn');
  assert.equal((await adapter.createNewSession()).sessionId, 'session-2');
  await waitFor(() => summarySettled, 'failed summary settlement');
  assert.equal((await adapter.ask('new turn')).text, 'healthy answer');
  assert.equal(await adapter.getCurrentSessionId(), 'session-2');
  await adapter.stop();
});

test('event-driven session.send allows progress beyond the idle timeout without a fixed wall-clock cap', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({
    stateDirectory: runtime,
    timeoutMs: 35,
    eventDrivenSession: true,
  });
  harness.state.onTurn = async (session) => {
    for (let index = 0; index < 5; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 12));
      session.emit('tool.execution_progress', { data: { index } });
    }
    return { data: { content: 'finished after progress' } };
  };
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), harness.deps);

  const result = await adapter.ask('long running task');
  assert.equal(result.text, 'finished after progress');
  assert.equal(harness.state.sessions[0].abortCalls, 0);
  assert.equal(harness.state.sessions[0].sendCalls.length, 1);
  assert.equal(harness.state.sessions[0].sendCalls[0].timeout, undefined);
  await adapter.stop();
});

test('maps the real SDK session.idle timeout text to a sanitized timeout with partial output', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  harness.state.onTurn = (session) => {
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'partial but useful' },
    });
    return Promise.reject(
      new Error('Timeout after 60000ms waiting for session.idle'),
    );
  };
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), harness.deps);

  await assert.rejects(adapter.ask('slow task'), (error) => {
    assert.equal(error.code, 'COPILOT_TIMEOUT');
    assert.equal(error.partialText, 'partial but useful');
    assert.equal(error.message.includes('60000ms'), false);
    assert.equal(error.usage.text, null);
    return true;
  });
  await adapter.stop();
});

test('switching back to a session waits until its background summary has finished', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const order = [];
  let releaseSummary;
  let summaryEnteredResolve;
  const gate = new Promise((resolve) => {
    releaseSummary = resolve;
  });
  const summaryEntered = new Promise((resolve) => {
    summaryEnteredResolve = resolve;
  });
  harness.state.onTurn = (_session, options) => {
    if (options.prompt === '汇总旧会话') {
      order.push('summary:start');
      return { data: { content: '# 用户记忆' } };
    }
    return { data: { content: 'answer' } };
  };
  harness.state.resumeImpl = async (sessionId) => {
    order.push(`resume:${sessionId}`);
    return harness.state.makeSession(sessionId);
  };
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore: {
      async readForInjection() {
        return null;
      },
      async summarizeOnReset({ summarize }) {
        summaryEnteredResolve();
        await gate;
        await summarize({
          prompt: '汇总旧会话',
          signal: new AbortController().signal,
          timeoutMs: 200,
        });
        order.push('summary:complete');
        return { status: 'updated', count: 1 };
      },
    },
  });

  await adapter.ask('old turn');
  await adapter.createNewSession();
  await summaryEntered;

  const resumePromise = adapter.resumeSession('session-1');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(order, []);
  assert.equal(order.some((entry) => entry.startsWith('resume:')), false);

  releaseSummary();
  const resumed = await resumePromise;
  assert.deepEqual(resumed, {
    sessionId: 'session-1',
    createdInProcess: true,
    active: true,
  });
  assert.deepEqual(order, ['summary:start', 'summary:complete', 'resume:session-1']);
  await adapter.stop();
});

test('explicit resume is rejected while a user turn is active', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  let releaseTurn;
  harness.state.onTurn = (session) => {
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'working', messageId: 'message-final' },
    });
    return new Promise((resolve) => {
      releaseTurn = () => resolve({
        data: { content: 'done', messageId: 'message-final' },
      });
    });
  };
  const adapter = await createCopilotAdapter(
    config(workspace, path.join(root, 'copilot')),
    harness.deps,
  );

  const pending = adapter.ask('busy turn');
  await waitFor(() => harness.state.sessions[0]?.sendCalls.length === 1, 'busy send');
  await assert.rejects(
    adapter.resumeSession('session-other'),
    { code: 'COPILOT_TURN_BUSY' },
  );
  assert.deepEqual(harness.state.resumeCalls, []);
  releaseTurn();
  assert.equal((await pending).text, 'done');
  await adapter.stop();
});

test('background summary resume disables discovery and tools before touching a persisted old session', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const canonicalWorkspace = await realpath(workspace);
  const store = createMemorySessionStore({
    version: 1,
    sessionId: 'session-persisted-old',
    workspace: canonicalWorkspace,
  });
  const harness = createHarness({ stateDirectory: runtime, sessionStore: store });
  let releaseSummary;
  let enteredResolve;
  const gate = new Promise((resolve) => {
    releaseSummary = resolve;
  });
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  const adapter = await createCopilotAdapter(config(workspace, path.join(root, 'copilot')), {
    ...harness.deps,
    memoryStore: {
      async readForInjection() {
        return null;
      },
      async summarizeOnReset() {
        enteredResolve();
        await gate;
        return { status: 'updated', count: 0 };
      },
    },
  });

  assert.equal((await adapter.createNewSession()).sessionId, 'session-1');
  await entered;
  assert.deepEqual(harness.state.resumeCalls, ['session-persisted-old']);
  assert.equal(harness.state.sessionConfigs.length, 2);
  const summaryConfig = harness.state.sessionConfigs[1];
  assert.equal(summaryConfig.enableConfigDiscovery, false);
  assert.deepEqual(summaryConfig.tools.availableTools, []);
  assert.equal(
    summaryConfig.permissions.onRequest({ kind: 'shell' }).kind,
    'reject',
  );
  const oldSession = harness.state.sessions.find(
    (session) => session.sessionId === 'session-persisted-old',
  );
  assert.deepEqual(oldSession.optionUpdates, [
    { tools: { availableTools: [] } },
  ]);
  assert.equal(await adapter.getCurrentSessionId(), 'session-1');

  releaseSummary();
  await waitFor(() => oldSession.disconnectCalls === 1, 'old summary session cleanup');
  await adapter.stop();
});
