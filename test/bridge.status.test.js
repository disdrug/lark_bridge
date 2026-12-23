import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { classifyMessage } from '../src/bridge-events.js';

const OWNER_OPEN_ID = 'ou_status_owner_canary';
const APP_SECRET = 'STATUS_SECRET_CANARY';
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function delay(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function readStatus(statusPath) {
  return JSON.parse(await readFile(statusPath, 'utf8'));
}

async function waitForStatus(statusPath, predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const value = await readStatus(statusPath);
      if (predicate(value)) {
        return value;
      }
    } catch {
      // The first atomic write may still be in progress.
    }
    await delay(5);
  }
  throw new Error('runtime status did not reach the expected state');
}

async function setupHarness(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'lark-bridge-status-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const stateDirectory = path.join(root, 'state');
  const statePath = path.join(stateDirectory, 'bridge-state.json');
  const statusPath = path.join(stateDirectory, 'status.json');
  const logs = [];
  let now = options.now ?? Date.parse('2026-12-22T01:02:03.456Z');
  const calls = {
    prompts: [],
    replies: [],
    texts: [],
  };
  const logger = {
    info: (event, fields) => logs.push({ level: 'info', event, ...fields }),
    warn: (event, fields) => logs.push({ level: 'warn', event, ...fields }),
    error: (event, fields) => logs.push({ level: 'error', event, ...fields }),
  };

  const feishu = {
    createReply(chatId) {
      const reply = { chatId, updates: [], finishes: [] };
      calls.replies.push(reply);
      return {
        async update(text) {
          reply.updates.push(text);
        },
        async finish(text) {
          reply.finishes.push(text);
        },
      };
    },
    async sendText(chatId, text) {
      calls.texts.push({ chatId, text });
    },
    async sendFile() {},
    async download() {
      throw new Error('download not expected');
    },
    async stop() {},
  };
  const copilot = {
    async ask(payload, onDelta) {
      const prompt = JSON.parse(payload).text;
      calls.prompts.push(prompt);
      if (options.ask) {
        return options.ask({ prompt, onDelta });
      }
      return `reply:${prompt}`;
    },
    async reset() {},
    async stop() {},
  };
  const files = {
    async saveIncoming() {
      throw new Error('save not expected');
    },
    async readOutgoing() {
      throw new Error('read not expected');
    },
  };

  const config = {
    appId: 'cli_status_canary',
    appSecret: APP_SECRET,
    allowedOpenIds: [OWNER_OPEN_ID],
    workspace,
  };
  const bridge = await createBridge({
    config,
    feishu,
    copilot,
    files,
    ownerBinding: createOwnerBinding(OWNER_OPEN_ID),
    statePath,
    statusPath,
    clock: () => now,
    logger,
  });

  t.after(async () => {
    await bridge.stop({ drain: false });
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  return {
    bridge,
    calls,
    logs,
    root,
    statusPath,
    stateDirectory,
    workspace,
    setNow(value) {
      now = value;
    },
  };
}

function statusEvent({
  messageId,
  chatId = 'oc_status_chat_canary',
  text,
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
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

test('writes the initial unknown-free status privately and records verified connection time', async (t) => {
  const connectedAt = '2026-12-22T01:02:03.456Z';
  const harness = await setupHarness(t, { now: Date.parse(connectedAt) });

  assert.deepEqual(await readStatus(harness.statusPath), {
    connected: false,
    pendingCount: 0,
    failedCount: 0,
  });

  const directoryStats = await stat(harness.stateDirectory);
  const fileStats = await stat(harness.statusPath);
  if (process.platform !== 'win32') {
    assert.equal(directoryStats.mode & 0o777, 0o700);
    assert.equal(fileStats.mode & 0o777, 0o600);
  }

  await harness.bridge.setConnected(true);
  const connected = await readStatus(harness.statusPath);
  assert.deepEqual(connected, {
    connected: true,
    pendingCount: 0,
    failedCount: 0,
    lastConnectedAt: connectedAt,
  });
  assert.equal(Object.hasOwn(connected, 'reconnectCount'), false);
  assert.equal(Object.hasOwn(connected, 'deliveryUncertainCount'), false);

  const serialized = JSON.stringify(connected);
  for (const forbidden of [
    OWNER_OPEN_ID,
    APP_SECRET,
    harness.workspace,
    harness.root,
    'oc_status_chat_canary',
    'message_id',
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('tracks queued plus active tasks and never writes status for streaming deltas', async (t) => {
  const tokensAllowed = deferred();
  const tokensDone = deferred();
  const releaseFirst = deferred();
  const harness = await setupHarness(t, {
    ask: async ({ prompt, onDelta }) => {
      if (prompt === 'first') {
        await tokensAllowed.promise;
        for (let index = 0; index < 200; index += 1) {
          onDelta(`token-${index} `);
        }
        tokensDone.resolve();
        await releaseFirst.promise;
      }
      return `done:${prompt}`;
    },
  });
  await harness.bridge.setConnected(true);

  harness.bridge.onEvent(
    statusEvent({ messageId: 'om_status_first', text: 'first' }),
  );
  harness.bridge.onEvent(
    statusEvent({ messageId: 'om_status_second', text: 'second' }),
  );
  await waitForStatus(
    harness.statusPath,
    (status) => status.pendingCount === 2,
  );
  const beforeTokens = await stat(harness.statusPath);

  tokensAllowed.resolve();
  await tokensDone.promise;
  await delay(30);
  const afterTokens = await stat(harness.statusPath);
  assert.equal(afterTokens.mtimeMs, beforeTokens.mtimeMs);

  releaseFirst.resolve();
  await harness.bridge.flush();
  const settled = await readStatus(harness.statusPath);
  assert.equal(settled.pendingCount, 0);
  assert.equal(settled.failedCount, 0);
  assert.deepEqual(harness.calls.prompts, ['first', 'second']);
  assert.equal(
    JSON.stringify(settled).includes('token-'),
    false,
  );
});

test('records one sanitized failure category per failed task while preserving earlier counts', async (t) => {
  const errorCanary = 'STATUS_ERROR_BODY_CANARY';
  const harness = await setupHarness(t, {
    ask: async ({ prompt }) => {
      if (prompt === 'fail') {
        throw new Error(errorCanary);
      }
      return 'recovered';
    },
  });
  await harness.bridge.setConnected(true);

  harness.bridge.onEvent(
    statusEvent({
      messageId: 'om_status_failure',
      text: 'fail',
    }),
  );
  await harness.bridge.flush();
  const failed = await readStatus(harness.statusPath);
  assert.equal(failed.pendingCount, 0);
  assert.equal(failed.failedCount, 1);
  assert.equal(failed.lastErrorCategory, 'copilot_failed');

  harness.bridge.onEvent(
    statusEvent({
      messageId: 'om_status_success',
      text: 'success',
    }),
  );
  await harness.bridge.flush();
  const recovered = await readStatus(harness.statusPath);
  assert.equal(recovered.failedCount, 1);
  assert.equal(recovered.lastErrorCategory, 'copilot_failed');

  const serialized = JSON.stringify({
    status: recovered,
    logs: harness.logs,
  });
  for (const forbidden of [
    errorCanary,
    'om_status_failure',
    'om_status_success',
    'oc_status_chat_canary',
    OWNER_OPEN_ID,
    APP_SECRET,
    harness.workspace,
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.equal(
    JSON.stringify(harness.calls.replies).includes(errorCanary),
    false,
  );
});

test('writes disconnect invalidation and timestamps once on stop', async (t) => {
  let now = Date.parse('2026-12-22T01:02:03.456Z');
  const harness = await setupHarness(t, { now });
  await harness.bridge.setConnected(true);

  now = Date.parse('2026-12-22T01:03:04.789Z');
  harness.setNow(now);
  await harness.bridge.stop();
  const stopped = await readStatus(harness.statusPath);
  assert.deepEqual(stopped, {
    connected: false,
    pendingCount: 0,
    failedCount: 0,
    lastConnectedAt: '2026-12-22T01:02:03.456Z',
    lastDisconnectedAt: '2026-12-22T01:03:04.789Z',
  });

  harness.setNow(Date.parse('2026-12-22T01:04:05.678Z'));
  await harness.bridge.stop();
  assert.deepEqual(await readStatus(harness.statusPath), stopped);
});
