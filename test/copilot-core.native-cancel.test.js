import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createCopilotAdapter } from '../src/copilot-core.js';
import { resolveWorkspacePath } from '../src/files.js';

const OWNER_OPEN_ID = 'ou_copilot_native_cancel_owner';
const REQUIRED_MODEL = Object.freeze({
  id: 'claude-sonnet-5.5',
  capabilities: {
    supports: {
      toolCalls: true,
      reasoningEffort: true,
    },
  },
  supportedReasoningEfforts: ['high'],
  supportedContextTiers: ['default'],
  billing: {
    tokenPrices: {
      maxPromptTokens: 200_000,
    },
  },
});
const CURRENT_MODEL = Object.freeze({
  modelId: 'claude-sonnet-5.5',
  reasoningEffort: 'high',
  contextTier: 'default',
});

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

function fakeDefineTool(name, options) {
  return { name, ...options };
}

function tick() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function assertAskResult(result, expectedText) {
  assert.equal(result?.text, expectedText);
  assert.ok(result?.usage && typeof result.usage === 'object');
  assert.equal(Array.isArray(result.usage), false);
}

async function createHarness(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lark-copilot-native-cancel-'));
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace);
  t.after(() => rm(root, { recursive: true, force: true }));

  const state = {
    startCalls: 0,
    createCalls: 0,
    resumeCalls: [],
    stopCalls: 0,
    sessions: [],
  };
  let storedSession = null;

  class FakeSession {
    constructor(sessionId) {
      this.sessionId = sessionId;
      this.handlers = new Map();
      this.sendCalls = [];
      this.abortCalls = 0;
      this.disconnectCalls = 0;
      this.rpc = {
        model: {
          getCurrent: async () => CURRENT_MODEL,
        },
      };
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
      this.sendCalls.push({ options, timeout });
      if (overrides.onSend) {
        return overrides.onSend(this, options, this.sendCalls.length);
      }
      return { data: { content: 'ok' } };
    }

    async abort() {
      this.abortCalls += 1;
      if (overrides.onAbort) {
        return overrides.onAbort(this);
      }
      return undefined;
    }

    async disconnect() {
      this.disconnectCalls += 1;
    }
  }

  class FakeClient {
    async start() {
      state.startCalls += 1;
    }

    async listModels() {
      return [REQUIRED_MODEL];
    }

    async createSession() {
      state.createCalls += 1;
      const session = new FakeSession(`session-${state.createCalls}`);
      state.sessions.push(session);
      return session;
    }

    async resumeSession(sessionId) {
      state.resumeCalls.push(sessionId);
      const session = new FakeSession(sessionId);
      state.sessions.push(session);
      return session;
    }

    async stop() {
      state.stopCalls += 1;
      return [];
    }
  }

  const sessionStore = {
    async load() {
      return storedSession ? { ...storedSession } : null;
    },
    async save(record) {
      storedSession = { ...record };
    },
    async clear() {
      storedSession = null;
    },
    peek() {
      return storedSession ? { ...storedSession } : null;
    },
  };

  const adapter = await createCopilotAdapter({
    appId: 'cli_native_cancel_test',
    appSecret: 'synthetic-not-a-secret',
    allowedOpenIds: [OWNER_OPEN_ID],
    workspace,
    copilotPath: path.join(root, 'synthetic-copilot'),
  }, {
    verifyExecutable: async () => {},
    createClient: () => new FakeClient(),
    makeRuntimeConnection: () => ({}),
    defineTool: fakeDefineTool,
    ToolSet: FakeToolSet,
    resolveWorkspacePath,
    resolveWorkspaceRoot: () => realpath(workspace),
    stateDirectory: runtime,
    sourceEnv: {},
    timeoutMs: 1_000,
    startTimeoutMs: 1_000,
    sessionTimeoutMs: 1_000,
    stopTimeoutMs: 100,
    sessionStore,
  });
  t.after(() => adapter.stop());

  return { adapter, workspace, runtime, state, sessionStore };
}

test('native file attachments use only validated lark_file relative paths', async (t) => {
  const { adapter, workspace, state } = await createHarness(t);
  const incomingDirectory = path.join(workspace, 'lark_file', 'msg-native-test');
  await mkdir(incomingDirectory, { recursive: true });
  const savedPath = path.join(incomingDirectory, 'report.txt');
  await writeFile(savedPath, 'trusted lark_file bytes', 'utf8');
  const prompt = JSON.stringify({
    message_type: 'file',
    text: '',
    attachments: [{
      type: 'file',
      name: 'report.txt',
      relative_path: 'lark_file/msg-native-test/report.txt',
      local_path: '/must-never-be-forwarded/elsewhere.txt',
    }],
  });

  assertAskResult(await adapter.ask(prompt), 'ok');
  const call = state.sessions[0].sendCalls[0];
  assert.equal(call.options.prompt, prompt);
  assert.deepEqual(call.options.attachments, [{
    type: 'file',
    path: await realpath(savedPath),
    displayName: 'report.txt',
  }]);
});

test('native attachment fallback never forwards arbitrary or incomplete paths', async (t) => {
  const { adapter, workspace, state } = await createHarness(t);
  const incomingDirectory = path.join(workspace, 'lark_file', 'msg-native-test');
  await mkdir(incomingDirectory, { recursive: true });
  await writeFile(path.join(incomingDirectory, 'report.txt'), 'lark_file', 'utf8');
  const notesDirectory = path.join(workspace, 'notes');
  await mkdir(notesDirectory, { recursive: true });
  await writeFile(path.join(notesDirectory, 'valid.txt'), 'notes', 'utf8');
  const localFile = path.join(incomingDirectory, 'report.txt');

  const invalidAttachments = [
    {
      type: 'file',
      name: 'report.txt',
      relative_path: localFile,
      local_path: localFile,
    },
    {
      type: 'file',
      name: 'outside.txt',
      relative_path: '../outside.txt',
      local_path: localFile,
    },
    {
      type: 'file',
      name: 'valid.txt',
      relative_path: 'notes/valid.txt',
      local_path: path.join(notesDirectory, 'valid.txt'),
    },
    {
      type: 'file',
      name: 'config.json',
      relative_path: 'lark_file/msg-native-test/config.json',
      local_path: localFile,
    },
    {
      type: 'file',
      name: 'missing.txt',
      relative_path: 'lark_file/msg-native-test/missing.txt',
      local_path: localFile,
    },
  ];

  for (const [index, attachment] of invalidAttachments.entries()) {
    const prompt = JSON.stringify({
      message_type: 'file',
      text: 'follow my text',
      attachments: [attachment],
    });
    assertAskResult(await adapter.ask(prompt), 'ok');
  }

  const mixedPrompt = JSON.stringify({
    message_type: 'post',
    text: 'mixed attachments must fall back together',
    attachments: [
      {
        type: 'file',
        name: 'report.txt',
        relative_path: 'lark_file/msg-native-test/report.txt',
        local_path: localFile,
      },
      {
        type: 'file',
        name: 'outside.txt',
        relative_path: '../outside.txt',
        local_path: localFile,
      },
    ],
  });
  assertAskResult(await adapter.ask(mixedPrompt), 'ok');

  const sendCalls = state.sessions[0].sendCalls;
  assert.equal(sendCalls.length, invalidAttachments.length + 1);
  for (const call of sendCalls) {
    assert.equal(call.options.attachments, undefined);
  }
});

test('native attachment fallback rejects symlinks and hard links', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { adapter, workspace, state } = await createHarness(t);
  const incomingDirectory = path.join(workspace, 'lark_file', 'msg-links');
  await mkdir(incomingDirectory, { recursive: true });
  const outside = path.join(workspace, 'outside.txt');
  await writeFile(outside, 'outside bytes', 'utf8');
  await symlink(outside, path.join(incomingDirectory, 'symlink.txt'));
  await link(outside, path.join(incomingDirectory, 'hardlink.txt'));

  for (const fileName of ['symlink.txt', 'hardlink.txt']) {
    const prompt = JSON.stringify({
      message_type: 'file',
      text: '',
      attachments: [{
        type: 'file',
        name: fileName,
        relative_path: `lark_file/msg-links/${fileName}`,
        local_path: path.join(incomingDirectory, fileName),
      }],
    });
    assertAskResult(await adapter.ask(prompt), 'ok');
  }
  for (const call of state.sessions[0].sendCalls) {
    assert.equal(call.options.attachments, undefined);
  }
});

test('AbortSignal cancels only the active SDK turn and keeps the conversation', async (t) => {
  let resolveFirst;
  const { adapter, state } = await createHarness(t, {
    onSend(session, _options, callNumber) {
      if (callNumber === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      session.emit('assistant.message_delta', {
        data: { deltaContent: 'next' },
      });
      return { data: { content: 'next final' } };
    },
  });
  const controller = new AbortController();
  const seen = [];
  const pending = adapter.ask('long task', {
    signal: controller.signal,
    onDelta: (delta) => seen.push(delta),
  });
  await waitFor(
    () => state.sessions[0]?.sendCalls.length === 1,
    'first send',
  );
  const session = state.sessions[0];

  controller.abort();
  await assert.rejects(
    pending,
    (error) => error.code === 'COPILOT_ABORTED',
  );
  assert.equal(session.abortCalls, 1);
  assert.equal(session.disconnectCalls, 0);
  assert.deepEqual(seen, []);

  resolveFirst({ data: { content: 'stale response' } });
  session.emit('assistant.message_delta', {
    data: { deltaContent: 'late delta' },
  });
  await tick();
  assert.deepEqual(seen, []);
  assert.equal(session.sendCalls.length, 1);

  const next = await adapter.ask(
    'next task',
    (delta) => seen.push(delta),
  );
  assertAskResult(next, 'next final');
  assert.deepEqual(seen, ['next']);
  assert.equal(session.sendCalls.length, 2);
  assert.equal(state.createCalls, 1);
  assert.deepEqual(state.resumeCalls, []);
  assert.equal(session.disconnectCalls, 0);
});

test('AbortSignal works in the fourth options argument and never starts a pre-aborted turn', async (t) => {
  const { adapter, state } = await createHarness(t, {
    onSend() {
      return new Promise(() => {});
    },
  });
  const controller = new AbortController();
  const pending = adapter.ask(
    'cancel this',
    () => {},
    undefined,
    { signal: controller.signal },
  );
  await waitFor(
    () => state.sessions[0]?.sendCalls.length === 1,
    'fourth-argument send',
  );
  controller.abort();
  await assert.rejects(
    pending,
    (error) => error.code === 'COPILOT_ABORTED',
  );
  assert.equal(state.sessions[0].abortCalls, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    adapter.ask('must not start', { signal: preAborted.signal }),
    (error) => error.code === 'COPILOT_ABORTED',
  );
  assert.equal(state.sessions[0].sendCalls.length, 1);

  await assert.rejects(
    adapter.ask('bad signal', { signal: {} }),
    (error) => error.code === 'COPILOT_SIGNAL_INVALID',
  );
  assert.equal(state.sessions[0].sendCalls.length, 1);
});

test('failed SDK abort disconnects without deleting the stored conversation', async (t) => {
  let rejectNext = false;
  let sends = 0;
  const { adapter, sessionStore } = await createHarness(t, {
    onSend() {
      sends += 1;
      if (sends === 2) {
        rejectNext = true;
        return new Promise(() => {});
      }
      return { data: { content: sends === 1 ? 'ok' : 'resumed' } };
    },
    onAbort() {
      if (rejectNext) {
        throw new Error('synthetic abort failure');
      }
    },
  });
  assertAskResult(await adapter.ask('first'), 'ok');
  const sessionId = sessionStore.peek().sessionId;
  const controller = new AbortController();
  const pending = adapter.ask('cancel after answer', {
    signal: controller.signal,
  });
  while (sends < 2) {
    await tick();
  }
  controller.abort();
  await assert.rejects(
    pending,
    (error) => error.code === 'COPILOT_ABORTED',
  );

  assert.equal(sessionStore.peek().sessionId, sessionId);
  assertAskResult(await adapter.ask('continue'), 'resumed');
});
