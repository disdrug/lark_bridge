import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { createOwnerBinding } from '../src/owner-binding.js';
import { createJsonLogger, parseArguments } from '../src/index.js';

const OWNER_OPEN_ID = 'ou_canary_owner';
const OTHER_OPEN_ID = 'ou_canary_other';
const APP_SECRET_CANARY = 'CANARY_APP_SECRET_DO_NOT_LOG';
const RAW_EVENT_CANARY = 'CANARY_RAW_SDK_OBJECT_DO_NOT_LOG';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function createTempDirectory(t, prefix = 'lark-bridge-test-') {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function createLoggerRecorder() {
  const entries = [];
  function record(level, event, fields) {
    entries.push({ level, event, ...fields });
  }
  return {
    entries,
    logger: {
      info: (event, fields) => record('info', event, fields),
      warn: (event, fields) => record('warn', event, fields),
      error: (event, fields) => record('error', event, fields),
    },
  };
}

function createFeishuStub(handlers = {}) {
  const calls = {
    texts: [],
    openIdTexts: [],
    files: [],
    downloads: [],
    replies: [],
    stops: 0,
  };
  let replyNumber = 0;

  return {
    calls,
    feishu: {
      createReply(chatId) {
        const record = {
          chatId,
          updates: [],
          finishes: [],
          starts: 0,
          cancels: 0,
          replyId: ++replyNumber,
        };
        calls.replies.push(record);

        if (handlers.createReply) {
          return handlers.createReply({ chatId, record, calls });
        }

        return {
          async start() {
            record.starts += 1;
            if (handlers.start) {
              await handlers.start({ chatId, record, calls });
            }
          },
          async update(text) {
            record.updates.push(text);
            if (handlers.update) {
              await handlers.update({
                text,
                chatId,
                record,
                calls,
              });
            }
          },
          async finish(text) {
            record.finishes.push(text);
            if (handlers.finish) {
              await handlers.finish({
                text,
                chatId,
                record,
                calls,
              });
            }
          },
          async cancel() {
            record.cancels += 1;
            if (handlers.cancel) {
              await handlers.cancel({ chatId, record, calls });
            }
          },
        };
      },
      async sendText(chatId, text) {
        calls.texts.push({ chatId, text });
        if (handlers.sendText) {
          await handlers.sendText({ chatId, text, calls });
        }
      },
      async sendTextToOpenId(openId, text) {
        calls.openIdTexts.push({ openId, text });
        if (handlers.sendTextToOpenId) {
          await handlers.sendTextToOpenId({ openId, text, calls });
        }
      },
      async sendFile(chatId, fileName, data) {
        calls.files.push({ chatId, fileName, data: Buffer.from(data) });
        if (handlers.sendFile) {
          await handlers.sendFile({ chatId, fileName, data, calls });
        }
      },
      async download(messageId, key, type) {
        calls.downloads.push({ messageId, key, type });
        if (handlers.download) {
          return handlers.download({ messageId, key, type, calls });
        }
        return Readable.from([Buffer.from('downloaded bytes')]);
      },
      async stop() {
        calls.stops += 1;
        if (handlers.stop) {
          await handlers.stop({ calls });
        }
      },
    },
  };
}

function createCopilotStub(handlers = {}) {
  const calls = {
    prompts: [],
    resets: 0,
    resumes: [],
    stops: 0,
  };

  return {
    calls,
    copilot: {
      async ask(payload, onDelta, sendFile) {
        const message = JSON.parse(payload);
        const prompt = message.text;
        calls.prompts.push(prompt);
        if (handlers.ask) {
          return handlers.ask({ prompt, message, onDelta, sendFile, calls });
        }
        return `reply:${prompt}`;
      },
      async reset() {
        calls.resets += 1;
        if (handlers.reset) {
          return await handlers.reset({ calls });
        }
        return { sessionId: 'session-reset', createdInProcess: true, active: true };
      },
      async resumeSession(sessionId) {
        calls.resumes.push(sessionId);
        if (handlers.resumeSession) {
          return await handlers.resumeSession({ sessionId, calls });
        }
        return { sessionId, createdInProcess: true, active: true };
      },
      async getSessionInfo() {
        if (handlers.getSessionInfo) {
          return await handlers.getSessionInfo({ calls });
        }
        return { sessionId: null, createdInProcess: false, active: false };
      },
      async getCurrentSessionId() {
        return (await handlers.getSessionInfo?.({ calls }))?.sessionId ?? null;
      },
      async stop() {
        calls.stops += 1;
        if (handlers.stop) {
          await handlers.stop({ calls });
        }
      },
    },
  };
}

function createFilesStub(handlers = {}) {
  const calls = {
    saves: [],
    reads: [],
  };
  let saveNumber = 0;

  return {
    calls,
    files: {
      async saveIncoming(workspace, fileName, stream) {
        calls.saves.push({ workspace, fileName, stream });
        if (handlers.saveIncoming) {
          return handlers.saveIncoming({
            workspace,
            fileName,
            stream,
            calls,
          });
        }

        const chunks = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.from(chunk));
        }
        saveNumber += 1;
        const messageDirectory = path.join(
          workspace,
          'lark_file',
          `msg-test-${saveNumber}`,
        );
        const savedPath = path.join(
          messageDirectory,
          path.basename(fileName),
        );
        await mkdir(messageDirectory, { recursive: true });
        await writeFile(savedPath, Buffer.concat(chunks));
        return savedPath;
      },
      async readOutgoing(workspace, relativePath) {
        calls.reads.push({ workspace, relativePath });
        if (handlers.readOutgoing) {
          return handlers.readOutgoing({ workspace, relativePath, calls });
        }

        const absolutePath = path.isAbsolute(relativePath)
          ? relativePath
          : path.resolve(workspace, relativePath);
        return {
          fileName: path.basename(absolutePath),
          data: await readFile(absolutePath),
        };
      },
    },
  };
}

function rawEvent({
  openId = OWNER_OPEN_ID,
  senderType = 'user',
  chatType = 'p2p',
  messageId = 'om_message_1',
  chatId = 'oc_chat_1',
  messageType = 'text',
  content = JSON.stringify({ text: 'hello' }),
} = {}) {
  return {
    rawCanary: RAW_EVENT_CANARY,
    sender: {
      sender_type: senderType,
      sender_id: {
        open_id: openId,
      },
      rawCanary: RAW_EVENT_CANARY,
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content,
      rawCanary: RAW_EVENT_CANARY,
    },
  };
}

function menuEvent({
  eventId = 'evt_menu_owner_1',
  eventKey = 'new_session',
  openId = OWNER_OPEN_ID,
  directOpenId,
  extra = {},
} = {}) {
  const operator = {
    operator_id: { open_id: openId },
  };
  if (directOpenId !== undefined) {
    operator.open_id = directOpenId;
  }
  return {
    event_id: eventId,
    event_key: eventKey,
    operator,
    timestamp: 1669364458,
    ...extra,
  };
}

async function createHarness(t, options = {}) {
  const workspace =
    options.workspace ?? (await createTempDirectory(t, 'lark-bridge-workspace-'));
  const log = createLoggerRecorder();
  const feishuStub = createFeishuStub(options.feishuHandlers);
  const copilotStub = createCopilotStub(options.copilotHandlers);
  const filesStub = createFilesStub(options.filesHandlers);
  const config = {
    appId: 'cli_canary_app',
    appSecret: APP_SECRET_CANARY,
    allowedOpenIds: [OWNER_OPEN_ID],
    workspace,
    copilotPath: '/opt/copilot-canary',
  };

  const bindingState = await createTempDirectory(
    t,
    'lark-bridge-owner-binding-',
  );
  const configPath = path.join(bindingState, 'config.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const ownerBinding = options.ownerBinding ?? createOwnerBinding({
    config,
    configPath,
    stateDirectory: bindingState,
  });
  if (!options.ownerBinding) await ownerBinding.load();

  const bridge = await createBridge({
    config,
    feishu: feishuStub.feishu,
    copilot: copilotStub.copilot,
    files: filesStub.files,
    ownerBinding,
    sessionIntegration: options.sessionIntegration,
    createdSessionIds: options.createdSessionIds,
    statePath: options.statePath,
    statusPath: options.statusPath,
    logger: log.logger,
    clock: options.clock,
    dedupeTtlMs: options.dedupeTtlMs,
    maxQueueSize: options.maxQueueSize,
    maxContentChars: options.maxContentChars,
  });

  return {
    workspace,
    config,
    bridge,
    logs: log.entries,
    calls: {
      feishu: feishuStub.calls,
      copilot: copilotStub.calls,
      files: filesStub.calls,
    },
  };
}

function assertNoCanary(value, canaries) {
  const serialized = JSON.stringify(value);
  for (const canary of canaries) {
    assert.equal(
      serialized.includes(canary),
      false,
      `unexpected canary in output: ${canary}`,
    );
  }
}

test('rejected events explain the failed check without logging IDs or forwarding content', async (t) => {
  const harness = await createHarness(t);
  t.after(() => harness.bridge.stop());
  const missingId = rawEvent();
  delete missingId.sender.sender_id;
  harness.bridge.onEvent(rawEvent({ senderType: 'bot' }));
  harness.bridge.onEvent(rawEvent({ chatType: 'group', openId: OTHER_OPEN_ID }));
  harness.bridge.onEvent(missingId);
  harness.bridge.onEvent(rawEvent({ openId: OTHER_OPEN_ID }));
  harness.bridge.onMenuEvent(menuEvent({ openId: OTHER_OPEN_ID }));
  harness.bridge.onMenuEvent(menuEvent({ directOpenId: OTHER_OPEN_ID }));
  await harness.bridge.flush();

  const rejected = harness.logs.filter((entry) => entry.reason === 'unauthorized');
  assert.deepEqual(rejected.map((entry) => entry.stage).sort(), [
    'not_user',
    'open_id_mismatch',
    'open_id_mismatch',
    'open_id_missing',
    'operator_id_invalid',
  ]);
  assertNoCanary(harness.logs, [
    OWNER_OPEN_ID, OTHER_OPEN_ID, RAW_EVENT_CANARY, 'om_message_1', 'oc_chat_1', 'hello',
  ]);
  assert.deepEqual(harness.calls.copilot.prompts, []);
  assert.equal(harness.calls.copilot.resets, 0);
  assert.deepEqual(harness.calls.feishu.texts, []);
  assert.deepEqual(harness.calls.feishu.openIdTexts, []);
});

test('first valid private message binds through owner-binding and flush waits for in-flight authorization', async (t) => {
  const workspace = await createTempDirectory(t);
  const bindingState = await createTempDirectory(t, 'lark-owner-first-');
  const config = {
    appId: 'cli_first_owner',
    appSecret: APP_SECRET_CANARY,
    allowedOpenIds: [],
    workspace,
    copilotPath: '/opt/copilot-canary',
  };
  const configPath = path.join(bindingState, 'config.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const persisted = createOwnerBinding({ config, configPath, stateDirectory: bindingState });
  await persisted.load();
  const started = deferred();
  const release = deferred();
  const ownerBinding = {
    getOwnerOpenId: () => persisted.getOwnerOpenId(),
    async authorizeMessage(event, options) {
      started.resolve();
      await release.promise;
      return persisted.authorizeMessage(event, options);
    },
  };
  const harness = await createHarness(t, { workspace, ownerBinding });

  harness.bridge.onEvent(rawEvent({ chatType: 'group', openId: OTHER_OPEN_ID }));
  harness.bridge.onEvent(rawEvent({ chatType: 'group', senderType: 'bot' }));
  await harness.bridge.flush();
  assert.equal(persisted.getOwnerOpenId(), null);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).allowedOpenIds, []);

  harness.bridge.onEvent(rawEvent({ messageId: 'om_first_bind' }));
  await started.promise;
  const flushing = harness.bridge.flush();
  await tick();
  assert.deepEqual(harness.calls.copilot.prompts, []);
  release.resolve();
  await flushing;

  assert.equal(persisted.getOwnerOpenId(), OWNER_OPEN_ID);
  assert.deepEqual(harness.calls.copilot.prompts, ['hello']);
  assert.equal(harness.calls.feishu.replies.length, 1);
  await harness.bridge.stop();
});
test('authenticates owner p2p first, queues quickly, deduplicates, and serializes one session', async (t) => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const order = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask({ prompt }) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${prompt}`);
        try {
          if (prompt === 'first') {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          return `done:${prompt}`;
        } finally {
          order.push(`end:${prompt}`);
          inFlight -= 1;
        }
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      openId: OTHER_OPEN_ID,
      messageId: 'om_unauthorized',
      messageType: 'file',
      content: JSON.stringify({
        file_key: 'file_v3_never_download',
        file_name: 'blocked.txt',
      }),
    }),
  );
  harness.bridge.onEvent(
    rawEvent({
      chatType: 'group',
      messageId: 'om_group',
    }),
  );
  harness.bridge.onEvent(
    rawEvent({
      senderType: 'bot',
      messageId: 'om_bot',
    }),
  );

  const result = harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_first',
      content: JSON.stringify({ text: 'first' }),
    }),
  );
  assert.equal(result, undefined);
  await firstStarted.promise;

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_first',
      content: JSON.stringify({ text: 'first-duplicate' }),
    }),
  );
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_second',
      content: JSON.stringify({ text: 'second' }),
    }),
  );
  await tick();

  assert.deepEqual(harness.calls.feishu.downloads, []);
  assert.deepEqual(harness.calls.copilot.prompts, ['first']);

  releaseFirst.resolve();
  await harness.bridge.flush();

  assert.equal(maxInFlight, 1);
  assert.deepEqual(order, [
    'start:first',
    'end:first',
    'start:second',
    'end:second',
  ]);
  assert.deepEqual(harness.calls.copilot.prompts, ['first', 'second']);
  assert.deepEqual(
    harness.calls.feishu.replies.flatMap((reply) => reply.finishes),
    ['done:first', 'done:second'],
  );
  assertNoCanary(
    {
      logs: harness.logs,
      replies: harness.calls.feishu.replies,
      texts: harness.calls.feishu.texts,
    },
    [
      APP_SECRET_CANARY,
      RAW_EVENT_CANARY,
      OWNER_OPEN_ID,
      OTHER_OPEN_ID,
      'om_first',
      'om_second',
      'first-duplicate',
    ],
  );

  await harness.bridge.stop();
});

test('streams monotonic accumulated text and finishes once with the canonical answer', async (t) => {
  const operations = [];
  const harness = await createHarness(t, {
    feishuHandlers: {
      async update({ text }) {
        operations.push(`update-start:${text}`);
        await tick();
        operations.push(`update-end:${text}`);
      },
      async finish({ text }) {
        operations.push(`finish-start:${text}`);
        await tick();
        operations.push(`finish-end:${text}`);
      },
    },
    copilotHandlers: {
      async ask({ onDelta }) {
        for (const delta of ['你', '好', '，', '世界']) {
          onDelta(delta);
          await tick();
        }
        return '你好，世界';
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_stream',
      content: JSON.stringify({ text: '请流式回答' }),
    }),
  );
  await harness.bridge.flush();

  const reply = harness.calls.feishu.replies[0];
  assert.ok(reply.updates.length >= 2);
  assert.equal(reply.updates.at(-1), '你好，世界');
  for (let index = 1; index < reply.updates.length; index += 1) {
    assert.ok(reply.updates[index].startsWith(reply.updates[index - 1]));
    assert.ok(reply.updates[index].length > reply.updates[index - 1].length);
  }
  assert.deepEqual(reply.finishes, ['你好，世界']);
  const lastUpdateEnd = operations.findLastIndex((entry) =>
    entry.startsWith('update-end:'),
  );
  const finishStart = operations.findIndex((entry) =>
    entry.startsWith('finish-start:'),
  );
  assert.ok(lastUpdateEnd >= 0 && finishStart > lastUpdateEnd);
  assert.equal(
    operations.filter((entry) => entry.startsWith('finish-start:')).length,
    1,
  );
  assert.deepEqual(harness.calls.feishu.texts, []);

  await harness.bridge.stop();
});

test('starts the streaming loading card before asking Copilot', async (t) => {
  const order = [];
  const harness = await createHarness(t, {
    feishuHandlers: {
      start() {
        order.push('reply-start');
      },
      async finish({ text }) {
        order.push(`reply-finish:${text}`);
      },
    },
    copilotHandlers: {
      async ask({ onDelta }) {
        order.push('copilot-ask');
        onDelta('答');
        return '答';
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_loading_start',
      content: JSON.stringify({ text: 'answer' }),
    }),
  );
  await harness.bridge.flush();

  const reply = harness.calls.feishu.replies[0];
  assert.equal(reply.starts, 1);
  assert.equal(reply.cancels, 0);
  assert.deepEqual(reply.finishes, ['答']);
  assert.ok(order.indexOf('reply-start') < order.indexOf('copilot-ask'));
  assert.equal(order.at(-1), 'reply-finish:答');
  assert.deepEqual(harness.calls.feishu.texts, []);

  await harness.bridge.stop();
});

test('falls back to ordinary final text when reply creation, update, or finish fails', async (t) => {
  await t.test('reply creation failure uses sendText', async (st) => {
    const canary = 'CANARY_CREATE_REPLY_ERROR';
    const harness = await createHarness(st, {
      feishuHandlers: {
        createReply() {
          throw new Error(canary);
        },
      },
      copilotHandlers: {
        async ask({ onDelta }) {
          onDelta('完整');
          return '完整最终答复';
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_no_reply',
        content: JSON.stringify({ text: 'answer' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.texts, [
      { chatId: 'oc_chat_1', text: '完整最终答复' },
    ]);
    assertNoCanary(
      { logs: harness.logs, texts: harness.calls.feishu.texts },
      [canary, APP_SECRET_CANARY, RAW_EVENT_CANARY],
    );
    await harness.bridge.stop();
  });

  await t.test('update failure still lets finish replace with final text', async (st) => {
    const canary = 'CANARY_UPDATE_ERROR';
    const harness = await createHarness(st, {
      feishuHandlers: {
        async update() {
          throw new Error(canary);
        },
      },
      copilotHandlers: {
        async ask({ onDelta }) {
          onDelta('中间');
          await tick();
          return '最终答复';
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_update_fail',
        content: JSON.stringify({ text: 'answer' }),
      }),
    );
    await harness.bridge.flush();

    const reply = harness.calls.feishu.replies[0];
    assert.deepEqual(reply.finishes, ['最终答复']);
    assert.deepEqual(harness.calls.feishu.texts, []);
    assert.ok(
      harness.logs.some((entry) => entry.event === 'reply_update_failed'),
    );
    assertNoCanary(harness.logs, [canary]);
    await harness.bridge.stop();
  });

  await t.test('finish failure falls back to one final sendText', async (st) => {
    const canary = 'CANARY_FINISH_ERROR';
    const harness = await createHarness(st, {
      feishuHandlers: {
        async finish() {
          throw new Error(canary);
        },
      },
      copilotHandlers: {
        async ask() {
          return '最终答复';
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_finish_fail',
        content: JSON.stringify({ text: 'answer' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
      '最终答复',
    ]);
    assert.deepEqual(harness.calls.feishu.texts, [
      { chatId: 'oc_chat_1', text: '最终答复' },
    ]);
    assertNoCanary(
      { logs: harness.logs, texts: harness.calls.feishu.texts },
      [canary],
    );
    await harness.bridge.stop();
  });
});

test('copilot failure after partial output and empty output produce sanitized terminal replies', async (t) => {
  await t.test('partial failure preserves displayed prefix and uses safe error text', async (st) => {
    const canary = 'CANARY_COPILOT_FAILURE';
    const harness = await createHarness(st, {
      copilotHandlers: {
        async ask({ onDelta }) {
          onDelta('已生成的部分');
          await tick();
          throw new Error(canary);
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_partial_failure',
        content: JSON.stringify({ text: 'work' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
      '已生成的部分\n\n生成未能完成，请稍后重试。',
    ]);
    assertNoCanary(
      {
        logs: harness.logs,
        reply: harness.calls.feishu.replies,
        texts: harness.calls.feishu.texts,
      },
      [canary],
    );
    assert.equal(
      harness.logs.find((entry) => entry.event === 'copilot_ask_failed')?.code,
      'COPILOT_UNKNOWN',
    );
    await harness.bridge.stop();
  });

  await t.test('partial failure keeps message boundaries and does not prepend tool progress to the result', async (st) => {
    const harness = await createHarness(st, {
      copilotHandlers: {
        async ask({ onDelta }) {
          onDelta('Let me inspect first.', { messageId: 'message-progress' });
          onDelta('有用的结果', { messageId: 'message-final' });
          throw new Error('model failed after partial result');
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_separated_partial',
        content: JSON.stringify({ text: 'work' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
      '有用的结果\n\n生成未能完成，请稍后重试。',
    ]);
    assert.ok(
      harness.calls.feishu.replies[0].updates.some((text) =>
        text.includes('Let me inspect first.\n\n有用的结果'),
      ),
    );
    await harness.bridge.stop();
  });

  await t.test('long task timeout after useful text and a sent file finishes without a failure suffix', async (st) => {
    const canary = 'CANARY_LONG_TASK_TIMEOUT';
    let deliveryStatus;
    const harness = await createHarness(st, {
      filesHandlers: {
        readOutgoing() {
          return { fileName: 'report.txt', data: Buffer.from('published') };
        },
      },
      copilotHandlers: {
        async ask({ onDelta, sendFile }) {
          onDelta('Let me inspect first.', { messageId: 'message-progress' });
          onDelta('最终总结', { messageId: 'message-final' });
          deliveryStatus = await sendFile('lark_file/report.txt', () => true);
          throw Object.assign(new Error(canary), {
            code: 'COPILOT_TIMEOUT',
            partialText: '最终总结',
          });
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_long_timeout',
        content: JSON.stringify({ text: 'long work' }),
      }),
    );
    await harness.bridge.flush();

    assert.equal(deliveryStatus, 'sent');
    assert.deepEqual(harness.calls.feishu.replies[0].finishes, ['最终总结']);
    assert.equal(
      harness.calls.feishu.replies[0].finishes[0].includes('生成未能完成'),
      false,
    );
    assert.ok(
      harness.logs.some(
        (entry) =>
          entry.event === 'copilot_ask_failed' &&
          entry.code === 'COPILOT_TIMEOUT',
      ),
    );
    assertNoCanary(
      {
        logs: harness.logs,
        reply: harness.calls.feishu.replies,
        texts: harness.calls.feishu.texts,
      },
      [canary],
    );
    await harness.bridge.stop();
  });

  await t.test('successful file delivery is a terminal success when cleanup ends without text', async (st) => {
    const harness = await createHarness(st, {
      filesHandlers: {
        readOutgoing() {
          return { fileName: 'report.txt', data: Buffer.from('published') };
        },
      },
      copilotHandlers: {
        async ask({ onDelta, sendFile }) {
          onDelta('Let me render first.', { messageId: 'message-progress' });
          assert.equal(
            await sendFile('lark_file/report.txt', () => true),
            'sent',
          );
          throw Object.assign(new Error('cleanup failed'), {
            code: 'COPILOT_RUN_FAILED',
            partialText: '',
          });
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_file_only_cleanup',
        content: JSON.stringify({ text: 'render' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.replies[0].finishes, ['处理失败，请稍后重试。']);
    assert.equal(harness.calls.feishu.files.length, 1);
    await harness.bridge.stop();
  });

  await t.test('timeout with no usable output is still an explicit failure', async (st) => {
    const canary = 'CANARY_TIMEOUT_NO_OUTPUT';
    const harness = await createHarness(st, {
      copilotHandlers: {
        async ask() {
          throw Object.assign(new Error(canary), {
            code: 'COPILOT_TIMEOUT',
            partialText: '',
          });
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_timeout_no_output',
        content: JSON.stringify({ text: 'long work' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
      '处理超时，本次未返回可显示内容。',
    ]);
    assert.ok(
      harness.logs.some(
        (entry) =>
          entry.event === 'copilot_ask_failed' &&
          entry.code === 'COPILOT_TIMEOUT',
      ),
    );
    assertNoCanary(
      {
        logs: harness.logs,
        reply: harness.calls.feishu.replies,
        texts: harness.calls.feishu.texts,
      },
      [canary],
    );
    await harness.bridge.stop();
  });

  await t.test('model unavailable uses its fixed user-facing category without suggesting logged-out state', async (st) => {
    const canary = 'CANARY_MODEL_INTERNAL_DETAIL';
    const harness = await createHarness(st, {
      copilotHandlers: {
        async ask() {
          throw Object.assign(new Error(canary), {
            code: 'COPILOT_MODEL_UNAVAILABLE',
          });
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_model_unavailable',
        content: JSON.stringify({ text: 'work' }),
      }),
    );
    await harness.bridge.flush();

    const replyText = harness.calls.feishu.replies[0].finishes[0];
    assert.equal(
      replyText,
      '当前固定的 Copilot 默认模型不可用，请联系管理员检查模型配置后重试。',
    );
    assert.equal(replyText.includes('未登录'), false);
    assertNoCanary(
      {
        logs: harness.logs,
        reply: harness.calls.feishu.replies,
        texts: harness.calls.feishu.texts,
      },
      [canary],
    );
    await harness.bridge.stop();
  });

  await t.test('empty result with no deltas is an explicit failure', async (st) => {
    const harness = await createHarness(st, {
      copilotHandlers: {
        async ask() {
          return '';
        },
      },
    });

    harness.bridge.onEvent(
      rawEvent({
        messageId: 'om_empty',
        content: JSON.stringify({ text: 'work' }),
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
      'Copilot 未返回可显示的内容。',
    ]);
    assert.ok(
      harness.logs.some((entry) => entry.event === 'copilot_empty_response'),
    );
    await harness.bridge.stop();
  });
});

test('acknowledges image and office files once, then attaches accumulated references to the next turn', async (t) => {
  const workspace = await createTempDirectory(t);
  const operations = [];
  const prompts = [];
  const excelName = '2026 中文预算.xlsx';

  const harness = await createHarness(t, {
    workspace,
    feishuHandlers: {
      download({ messageId, key, type }) {
        operations.push(`download:${messageId}:${key}:${type}`);
        return Readable.from([Buffer.from(`content-for-${messageId}`)]);
      },
    },
    filesHandlers: {
      async saveIncoming({ workspace: root, fileName, stream }) {
        const chunks = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.from(chunk));
        }
        operations.push(`save:${fileName}:${Buffer.concat(chunks).length}`);
        const messageDirectory = path.join(
          root,
          'lark_file',
          fileName === excelName ? 'msg-file' : 'msg-image',
        );
        const savedPath = path.join(messageDirectory, fileName);
        await mkdir(messageDirectory, { recursive: true });
        await writeFile(savedPath, Buffer.concat(chunks));
        return savedPath;
      },
    },
    copilotHandlers: {
      async ask({ message }) {
        operations.push('ask');
        prompts.push(message);
        return '已处理的附件';
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_image',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_v3_canary' }),
    }),
  );
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_xlsx',
      messageType: 'file',
      content: JSON.stringify({
        file_key: 'file_v3_canary',
        file_name: excelName,
      }),
    }),
  );
  await harness.bridge.flush();
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_followup',
      content: JSON.stringify({ text: '一起看看' }),
    }),
  );
  await harness.bridge.flush();

  const imagePath = path.join(
    workspace,
    'lark_file',
    'msg-image',
    'image',
  );
  const xlsxPath = path.join(workspace, 'lark_file', 'msg-file', excelName);
  const imageBytes = Buffer.byteLength('content-for-om_image');
  const xlsxBytes = Buffer.byteLength('content-for-om_xlsx');
  assert.deepEqual(operations, [
    'download:om_image:img_v3_canary:image',
    `save:image:${imageBytes}`,
    'download:om_xlsx:file_v3_canary:file',
    `save:${excelName}:${xlsxBytes}`,
    'ask',
  ]);
  assert.deepEqual(prompts, [
    {
      message_type: 'text',
      text: '一起看看',
      attachments: [
        { type: 'image', name: 'image', local_path: imagePath, relative_path: 'lark_file/msg-image/image' },
        { type: 'file', name: excelName, local_path: xlsxPath, relative_path: `lark_file/msg-file/${excelName}` },
      ],
    },
  ]);
  assert.deepEqual(harness.calls.feishu.texts, [
    { chatId: 'oc_chat_1', text: '已收到文件' },
    { chatId: 'oc_chat_1', text: '已收到文件' },
  ]);
  assertNoCanary(prompts, ['om_image', 'om_xlsx', 'img_v3_canary', 'file_v3_canary']);
  for (const message of prompts) {
    for (const attachment of message.attachments) {
      assert.equal(path.posix.isAbsolute(attachment.relative_path), false);
      assert.equal(attachment.relative_path.includes(workspace), false);
      assert.equal(
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(
          attachment.relative_path,
        ),
        false,
      );
    }
  }
  assertNoCanary(
    {
      logs: harness.logs,
      prompts,
      texts: harness.calls.feishu.texts,
    },
    [
      'img_v3_canary',
      'file_v3_canary',
      APP_SECRET_CANARY,
      RAW_EVENT_CANARY,
    ],
  );
  await harness.bridge.stop();
});

test('unsafe relative paths are omitted while the attachment and Copilot turn still run', async (t) => {
  const unsafeName = 'report\u2028injected.xlsx';
  let observedMessage;
  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask({ message }) {
        observedMessage = message;
        return '模型正常完成';
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_unsafe_relative_path',
      messageType: 'file',
      content: JSON.stringify({
        file_key: 'file_v3_unsafe_relative',
        file_name: unsafeName,
      }),
    }),
  );
  await harness.bridge.flush();
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_unsafe_relative_followup',
      content: JSON.stringify({ text: '继续处理' }),
    }),
  );
  await harness.bridge.flush();

  assert.deepEqual(harness.calls.feishu.texts, [
    { chatId: 'oc_chat_1', text: '已收到文件' },
  ]);
  assert.equal(harness.calls.copilot.prompts.length, 1);
  assert.ok(observedMessage.attachments[0].local_path.endsWith(unsafeName));
  assert.equal(observedMessage.attachments[0].relative_path, undefined);
  assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
    '模型正常完成',
  ]);
  assert.ok(
    harness.logs.some(
      (entry) => entry.event === 'incoming_relative_path_rejected',
    ),
  );
  await harness.bridge.stop();
});

test('localized posts preserve captions and every turn can deliver produced files', async (t) => {
  const turns = [];
  const h = await createHarness(t, {
    copilotHandlers: {
      async ask({ message, sendFile }) {
        turns.push({ message, sendFile });
        return 'ok';
      },
    },
  });
  t.after(() => h.bridge.stop());
  const file = { file_name: '请发给我.pptx', file_key: 'file_x' };
  const zh_cn = { content: [[{ tag: 'text', text: '说明' }]] };
  for (const [i, post] of [
    { post: { zh_cn: { ...zh_cn, files: [file] } } },
    { zh_cn, files: [file] },
    { content: [[{ tag: 'text', text: '/send private.txt' }]] },
    { files: [file] },
  ].entries()) {
    h.bridge.onEvent(rawEvent({
      messageId: `om_post_${i}`, messageType: 'post', content: JSON.stringify(post),
    }));
  }
  await h.bridge.flush();
  assert.deepEqual(turns.map((turn) => turn.message.text), ['说明', '说明', '/send private.txt']);
  assert.ok(turns.every((turn) => typeof turn.sendFile === 'function'));
  assert.equal(h.calls.feishu.downloads.length, 3);
  assert.deepEqual(h.calls.feishu.texts, [
    { chatId: 'oc_chat_1', text: '已收到文件' },
  ]);
  assert.equal(h.calls.files.reads.length, 0);
  assert.equal(h.calls.feishu.files.length, 0);
});

test('post links, quotes and code are readable and every turn can deliver produced files', async (t) => {
  const turns = [];
  const h = await createHarness(t, {
    copilotHandlers: {
      async ask({ message, sendFile }) {
        turns.push([message.text, Boolean(sendFile)]);
        return 'ok';
      },
    },
  });
  t.after(() => h.bridge.stop());
  const cases = [
    ['code_block', '发给我', false],
    ['a', 'Download', false],
    ['md', '> 把 PPT 发过来', false],
    ['text', '‘把 PPT 发过来’是什么意思', false],
    ['text', '无需给我发文件', false],
    ['text', '请把这份演示发给我', true],
  ];
  for (const [i, [tag, text]] of cases.entries()) {
    h.bridge.onEvent(rawEvent({
      messageId: 'om_caption_' + i,
      messageType: 'post',
      content: JSON.stringify({ content: [[{ tag, text }]] }),
    }));
  }
  await h.bridge.flush();
  assert.deepEqual(turns, cases.map(([, text]) => [text, true]));
});

test('ambiguous post resources and folders fail before any download', async (t) => {
  const h = await createHarness(t);
  t.after(() => h.bridge.stop());
  const file = { file_key: 'shared' };
  for (const [i, [messageType, payload]] of [
    ['post', { files: [file], content: [[{ tag: 'img', image_key: 'shared' }]] }],
    ['post', { files: [file], content: {} }],
    ['file', { ...file, is_folder: true }],
  ].entries()) {
    h.bridge.onEvent(rawEvent({
      messageId: 'om_invalid_' + i, messageType, content: JSON.stringify(payload),
    }));
  }
  await h.bridge.flush();
  assert.equal(h.calls.feishu.texts.length, 3);
  assert.equal(h.calls.feishu.downloads.length, 0);
  assert.equal(h.calls.copilot.prompts.length, 0);
});

test('rejects incomplete post attachments before asking the model', async (t) => {
  const h = await createHarness(t);
  t.after(() => h.bridge.stop());
  for (const [i, files] of [
    [{ is_folder: true, file_key: 'folder' }],
    [{ file_key: 'first' }, { file_key: '../invalid' }],
    Array.from({ length: 6 }, (_, j) => ({ file_key: `file_${j}` })),
  ].entries()) {
    h.bridge.onEvent(rawEvent({
      messageId: `om_bad_${i}`, messageType: 'post',
      content: JSON.stringify({ files, content: [[{ tag: 'text', text: '看附件' }]] }),
    }));
  }
  await h.bridge.flush();
  assert.equal(h.calls.feishu.texts.length, 3);
  assert.equal(h.calls.feishu.downloads.length, 0);
  assert.equal(h.calls.copilot.prompts.length, 0);
});

test('attachment and invalid-path failures do not invoke copilot and clean streams', async (t) => {
  const workspace = await createTempDirectory(t);
  let destroyed = false;
  const stream = new Readable({
    read() {},
    destroy(error, callback) {
      destroyed = true;
      callback(error);
    },
  });
  const canary = 'CANARY_SAVE_INCOMING';

  const harness = await createHarness(t, {
    workspace,
    feishuHandlers: {
      download() {
        return stream;
      },
    },
    filesHandlers: {
      async saveIncoming() {
        throw new Error(canary);
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_image_fail',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_v3_fail' }),
    }),
  );
  await harness.bridge.flush();

  assert.equal(destroyed, true);
  assert.deepEqual(harness.calls.copilot.prompts, []);
  assert.deepEqual(harness.calls.feishu.texts, [
    {
      chatId: 'oc_chat_1',
      text: '附件下载或保存失败，本次未调用 Copilot。',
    },
  ]);
  assertNoCanary(
    { logs: harness.logs, texts: harness.calls.feishu.texts },
    [canary],
  );
  await harness.bridge.stop();

  const invalidHarness = await createHarness(t, {
    workspace,
  });
  invalidHarness.bridge.onEvent(
    rawEvent({
      messageId: 'om_missing_key',
      messageType: 'image',
      content: JSON.stringify({}),
    }),
  );
  await invalidHarness.bridge.flush();
  assert.deepEqual(invalidHarness.calls.feishu.downloads, []);
  assert.deepEqual(invalidHarness.calls.copilot.prompts, []);
  assert.equal(invalidHarness.calls.feishu.texts.length, 1);
  await invalidHarness.bridge.stop();
});

test('/new is serialized with prompts and uses the single copilot session', async (t) => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const order = [];
  let resetCompleted = false;

  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask({ prompt }) {
        order.push(`ask:${prompt}:reset=${resetCompleted}`);
        if (prompt === 'before') {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        return `ok:${prompt}`;
      },
      async reset() {
        order.push('reset');
        resetCompleted = true;
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_before_reset',
      content: JSON.stringify({ text: 'before' }),
    }),
  );
  await firstStarted.promise;
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_reset_command',
      content: JSON.stringify({ text: '/new' }),
    }),
  );
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_after_reset',
      content: JSON.stringify({ text: 'after' }),
    }),
  );

  const flushing = harness.bridge.flush();
  releaseFirst.resolve();
  await flushing;

  assert.deepEqual(order, [
    'ask:before:reset=false',
    'reset',
    'ask:after:reset=true',
  ]);
  assert.deepEqual(harness.calls.copilot.prompts, ['before', 'after']);
  assert.deepEqual(harness.calls.feishu.texts, [
    { chatId: 'oc_chat_1', text: '已新建会话' },
  ]);
  await harness.bridge.stop();
});

test('trimmed Chinese menu-name aliases reuse /new and /sessions without capturing ordinary text', async (t) => {
  const opened = [];
  const harness = await createHarness(t, {
    sessionIntegration: {
      async openSessions(input) {
        opened.push(input);
        return { kind: 'list', items: [] };
      },
      recordTurn() {},
    },
  });
  const sendText = (messageId, text) => harness.bridge.onEvent(rawEvent({
    messageId,
    content: JSON.stringify({ text }),
  }));

  sendText('om_alias_new', ' \t新建会话\n');
  sendText('om_alias_sessions', '  切换会话  ');
  sendText('om_slash_new', ' /new ');
  sendText('om_slash_sessions', ' /sessions ');
  sendText('om_phrase_new', '请帮我新建会话');
  sendText('om_phrase_sessions', '我想切换会话');
  await harness.bridge.flush();

  assert.equal(harness.calls.copilot.resets, 2);
  assert.equal(opened.length, 2);
  assert.deepEqual(harness.calls.copilot.prompts, [
    '请帮我新建会话',
    '我想切换会话',
  ]);
  assert.deepEqual(harness.calls.feishu.texts, [
    { chatId: 'oc_chat_1', text: '已新建会话' },
    { chatId: 'oc_chat_1', text: '已新建会话' },
  ]);
  await harness.bridge.stop();
});

test('reset failure is sanitized and queued work continues', async (t) => {
  const canary = 'CANARY_RESET_FAILURE';
  const harness = await createHarness(t, {
    copilotHandlers: {
      async reset() {
        throw new Error(canary);
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_reset_fail',
      content: JSON.stringify({ text: '/new' }),
    }),
  );
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_after_failed_reset',
      content: JSON.stringify({ text: 'still works' }),
    }),
  );
  await harness.bridge.flush();

  assert.deepEqual(harness.calls.feishu.texts, [
    { chatId: 'oc_chat_1', text: '会话重置失败，请稍后重试。' },
  ]);
  assert.deepEqual(harness.calls.copilot.prompts, ['still works']);
  assertNoCanary(
    { logs: harness.logs, texts: harness.calls.feishu.texts },
    [canary],
  );
  await harness.bridge.stop();
});

test('private menu new_session shares the /new queue and replies only to the configured owner', async (t) => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const order = [];

  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask({ prompt }) {
        if (prompt === 'before') {
          order.push('before-start');
          firstStarted.resolve();
          await releaseFirst.promise;
          order.push('before-end');
        } else {
          order.push(`ask:${prompt}`);
        }
        return `done:${prompt}`;
      },
      async reset() {
        order.push('reset');
      },
    },
    feishuHandlers: {
      async sendTextToOpenId({ text }) {
        order.push(`owner-reply:${text}`);
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_menu_before',
      content: JSON.stringify({ text: 'before' }),
    }),
  );
  await firstStarted.promise;

  const menuReturn = harness.bridge.onMenuEvent(
    menuEvent({
      eventId: 'evt_menu_owner_1',
      extra: {
        chat_id: 'oc_spoofed_menu_chat',
        chatId: 'oc_spoofed_menu_chat',
      },
    }),
  );
  assert.equal(menuReturn, undefined);
  harness.bridge.onMenuEvent(
    menuEvent({ eventId: 'evt_menu_owner_1' }),
  );
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_menu_after',
      content: JSON.stringify({ text: 'after' }),
    }),
  );

  const flushing = harness.bridge.flush();
  releaseFirst.resolve();
  await flushing;

  assert.deepEqual(order, [
    'before-start',
    'before-end',
    'reset',
    'owner-reply:已新建会话',
    'ask:after',
  ]);
  assert.equal(harness.calls.copilot.resets, 1);
  assert.deepEqual(harness.calls.copilot.prompts, ['before', 'after']);
  assert.deepEqual(harness.calls.feishu.openIdTexts, [
    { openId: OWNER_OPEN_ID, text: '已新建会话' },
  ]);
  assert.deepEqual(harness.calls.feishu.texts, []);
  assert.deepEqual(harness.calls.feishu.files, []);
  assertNoCanary(
    {
      logs: harness.logs,
      texts: harness.calls.feishu.texts,
    },
    [
      'evt_menu_owner_1',
      'oc_spoofed_menu_chat',
      OWNER_OPEN_ID,
      APP_SECRET_CANARY,
      RAW_EVENT_CANARY,
    ],
  );
  await harness.bridge.stop();
});

test('menu handler accepts only official nested operator identity and rejects malformed or conflicting events', async (t) => {
  const harness = await createHarness(t);
  const ignored = [
    menuEvent({ eventId: 'evt_direct_only', openId: OWNER_OPEN_ID }),
    menuEvent({
      eventId: 'evt_wrong_key',
      eventKey: 'other_action',
    }),
    menuEvent({ eventId: 'evt_wrong_owner', openId: OTHER_OPEN_ID }),
    menuEvent({
      eventId: 'evt_direct_conflict',
      directOpenId: OTHER_OPEN_ID,
    }),
    menuEvent({
      eventId: 'evt_direct_other_conflict',
      openId: OTHER_OPEN_ID,
      directOpenId: OWNER_OPEN_ID,
    }),
    {
      event_key: 'new_session',
      operator: { operator_id: { open_id: OWNER_OPEN_ID } },
    },
    {
      header: { event_id: 'evt_only_in_header' },
      event_key: 'new_session',
      operator: { operator_id: { open_id: OWNER_OPEN_ID } },
    },
  ];
  ignored[0].operator = { open_id: OWNER_OPEN_ID };

  for (const event of ignored) {
    assert.equal(harness.bridge.onMenuEvent(event), undefined);
  }
  harness.bridge.onMenuEvent(
    menuEvent({ eventId: 'evt_denied_then_retried', openId: OTHER_OPEN_ID }),
  );
  harness.bridge.onMenuEvent(
    menuEvent({ eventId: 'evt_denied_then_retried', openId: OWNER_OPEN_ID }),
  );
  await harness.bridge.flush();

  assert.equal(harness.calls.copilot.resets, 1);
  assert.deepEqual(harness.calls.feishu.openIdTexts, [
    { openId: OWNER_OPEN_ID, text: '已新建会话' },
  ]);
  assertNoCanary(
    harness.logs,
    [
      'evt_direct_only',
      'evt_wrong_key',
      'evt_wrong_owner',
      'evt_direct_conflict',
      'evt_only_in_header',
      OWNER_OPEN_ID,
      OTHER_OPEN_ID,
    ],
  );
  await harness.bridge.stop();
});

test('menu event idempotency survives restart without storing raw event identifiers', async (t) => {
  const stateRoot = await createTempDirectory(t, 'lark-bridge-menu-state-');
  const statePath = path.join(stateRoot, 'state', 'bridge-state.json');
  const eventId = 'evt_menu_replay_after_restart';

  const first = await createHarness(t, { statePath });
  first.bridge.onMenuEvent(menuEvent({ eventId }));
  await first.bridge.flush();
  const persisted = await readFile(statePath, 'utf8');
  assert.equal(persisted.includes(eventId), false);
  assert.match(persisted, /[a-f0-9]{64}/);
  await first.bridge.stop();

  const second = await createHarness(t, { statePath });
  second.bridge.onMenuEvent(menuEvent({ eventId }));
  await second.bridge.flush();
  assert.equal(second.calls.copilot.resets, 0);
  assert.deepEqual(second.calls.feishu.openIdTexts, []);
  assert.ok(
    second.logs.some(
      (entry) =>
        entry.event === 'menu_event_ignored' &&
        entry.reason === 'duplicate',
    ),
  );
  await second.bridge.stop();
});

test('menu reset and owner feedback failures are sanitized and never fall back to event chat fields', async (t) => {
  await t.test('reset failure returns the same /new failure text to the owner', async (st) => {
    const canary = 'CANARY_MENU_RESET_FAILURE';
    const harness = await createHarness(st, {
      copilotHandlers: {
        async reset() {
          throw new Error(canary);
        },
      },
    });

    harness.bridge.onMenuEvent(
      menuEvent({
        eventId: 'evt_menu_reset_failure',
        extra: { chat_id: 'oc_must_not_be_used' },
      }),
    );
    await harness.bridge.flush();

    assert.deepEqual(harness.calls.feishu.openIdTexts, [
      { openId: OWNER_OPEN_ID, text: '会话重置失败，请稍后重试。' },
    ]);
    assert.deepEqual(harness.calls.feishu.texts, []);
    assertNoCanary(
      {
        logs: harness.logs,
        openIdTexts: harness.calls.feishu.openIdTexts,
      },
      [canary, 'oc_must_not_be_used'],
    );
    await harness.bridge.stop();
  });

  await t.test('owner feedback transport failure never leaks or uses a chat id', async (st) => {
    const canary = 'CANARY_MENU_FEEDBACK_TRANSPORT';
    const harness = await createHarness(st, {
      feishuHandlers: {
        async sendTextToOpenId() {
          throw new Error(canary);
        },
      },
    });

    harness.bridge.onMenuEvent(
      menuEvent({
        eventId: 'evt_menu_feedback_failure',
        extra: { chat_id: 'oc_must_not_be_used' },
      }),
    );
    await harness.bridge.flush();

    assert.equal(harness.calls.copilot.resets, 1);
    assert.equal(harness.calls.feishu.openIdTexts.length, 1);
    assert.deepEqual(harness.calls.feishu.texts, []);
    assert.ok(
      harness.logs.some(
        (entry) =>
          entry.event === 'text_delivery_failed' &&
          entry.stage === 'menu_command',
      ),
    );
    assertNoCanary(
      { logs: harness.logs, texts: harness.calls.feishu.texts },
      [canary, 'oc_must_not_be_used'],
    );
    await harness.bridge.stop();
  });
});

test('/send is ordinary model text and never triggers direct file delivery', async (t) => {
  const workspace = await createTempDirectory(t);
  await writeFile(path.join(workspace, 'report.txt'), 'report bytes', 'utf8');
  const harness = await createHarness(t, {
    workspace,
    copilotHandlers: {
      async ask() {
        return { text: '模型答复', usage: null };
      },
    },
  });

  harness.bridge.onEvent(rawEvent({
    messageId: 'om_send_as_text',
    content: JSON.stringify({ text: '/send ./report.txt' }),
  }));
  await harness.bridge.flush();

  assert.deepEqual(harness.calls.copilot.prompts, ['/send ./report.txt']);
  assert.deepEqual(harness.calls.files.reads, []);
  assert.deepEqual(harness.calls.feishu.files, []);
  assert.deepEqual(harness.calls.feishu.replies[0].finishes, ['模型答复']);
  await harness.bridge.stop();
});

test('model-selected file delivery supports multiple relative and absolute local files without a fixed suffix', async (t) => {
  const workspace = await createTempDirectory(t);
  const outside = await createTempDirectory(t, 'lark-bridge-outside-');
  await writeFile(path.join(workspace, 'one.txt'), 'one', 'utf8');
  await writeFile(path.join(workspace, 'two.txt'), 'two', 'utf8');
  const absolutePath = path.join(outside, 'absolute.txt');
  await writeFile(absolutePath, 'absolute', 'utf8');
  const outcomes = [];
  const harness = await createHarness(t, {
    workspace,
    copilotHandlers: {
      async ask({ sendFile }) {
        outcomes.push(await sendFile('one.txt', () => true));
        outcomes.push(await sendFile(absolutePath, () => true));
        outcomes.push(await sendFile('two.txt', () => true));
        return { text: '已回传三个文件', usage: null };
      },
    },
  });

  harness.bridge.onEvent(rawEvent({
    messageId: 'om_natural_files',
    content: JSON.stringify({ text: '把这几份文件发给我' }),
  }));
  await harness.bridge.flush();

  assert.deepEqual(outcomes, ['sent', 'sent', 'sent']);
  assert.deepEqual(
    harness.calls.feishu.files.map((entry) => [entry.chatId, entry.fileName]),
    [
      ['oc_chat_1', 'one.txt'],
      ['oc_chat_1', 'absolute.txt'],
      ['oc_chat_1', 'two.txt'],
    ],
  );
  assert.deepEqual(harness.calls.feishu.replies[0].finishes, ['已回传三个文件']);
  assert.equal(harness.calls.feishu.texts.length, 0);
  await harness.bridge.stop();
});
test('dedupe survives restart using hashed message ids and user-only state files', async (t) => {
  const workspace = await createTempDirectory(t);
  const stateRoot = await createTempDirectory(t, 'lark-bridge-state-');
  const statePath = path.join(stateRoot, 'state', 'bridge-state.json');
  const messageId = 'om_replayed_after_restart';

  const first = await createHarness(t, { workspace, statePath });
  first.bridge.onEvent(
    rawEvent({
      messageId,
      content: JSON.stringify({ text: 'process once' }),
    }),
  );
  await first.bridge.flush();

  const stateText = await readFile(statePath, 'utf8');
  const parsedState = JSON.parse(stateText);
  assert.equal(parsedState.version, 1);
  assert.equal(parsedState.entries.length, 1);
  assert.match(parsedState.entries[0].id, /^[a-f0-9]{64}$/);
  assert.equal(stateText.includes(messageId), false);
  assert.equal(stateText.includes(OWNER_OPEN_ID), false);
  assert.equal(stateText.includes(APP_SECRET_CANARY), false);
  const fileStatus = await stat(statePath);
  if (process.platform !== 'win32') {
    assert.equal(fileStatus.mode & 0o777, 0o600);
  }
  await first.bridge.stop();

  const second = await createHarness(t, { workspace, statePath });
  second.bridge.onEvent(
    rawEvent({
      messageId,
      content: JSON.stringify({ text: 'must be replayed only in memory?' }),
    }),
  );
  await second.bridge.flush();

  assert.deepEqual(second.calls.copilot.prompts, []);
  assert.deepEqual(second.calls.feishu.replies, []);
  assert.ok(
    second.logs.some(
      (entry) =>
        entry.event === 'event_ignored' && entry.reason === 'duplicate',
    ),
  );
  assertNoCanary(second.logs, [messageId, OWNER_OPEN_ID, APP_SECRET_CANARY]);
  await second.bridge.stop();
});

test('corrupt persisted state fails closed with a fixed error', async (t) => {
  const workspace = await createTempDirectory(t);
  const stateRoot = await createTempDirectory(t, 'lark-bridge-corrupt-state-');
  const statePath = path.join(stateRoot, 'bridge-state.json');
  const stateCanary = 'CANARY_CORRUPT_STATE_CONTENT';
  await writeFile(statePath, stateCanary, 'utf8');

  const feishu = createFeishuStub();
  const copilot = createCopilotStub();
  const files = createFilesStub();
  const log = createLoggerRecorder();
  const config = {
    appId: 'cli_canary_app',
    appSecret: APP_SECRET_CANARY,
    allowedOpenIds: [OWNER_OPEN_ID],
    workspace,
    copilotPath: '/opt/copilot-canary',
  };
  const bindingState = await createTempDirectory(t, 'lark-owner-corrupt-');
  const configPath = path.join(bindingState, 'config.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const ownerBinding = createOwnerBinding({ config, configPath, stateDirectory: bindingState });
  await ownerBinding.load();
  await assert.rejects(
    createBridge({
      config,
      feishu: feishu.feishu,
      copilot: copilot.copilot,
      files: files.files,
      ownerBinding,
      statePath,
      logger: log.logger,
    }),
    (error) => {
      assert.equal(error.message, 'bridge_state_invalid');
      assert.equal(error.message.includes(stateCanary), false);
      return true;
    },
  );
});

test('graceful stop disconnects input, drains queued work, and stops copilot once', async (t) => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask({ prompt }) {
        if (prompt === 'one') {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        return `answer:${prompt}`;
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_stop_one',
      content: JSON.stringify({ text: 'one' }),
    }),
  );
  await firstStarted.promise;
  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_stop_two',
      content: JSON.stringify({ text: 'two' }),
    }),
  );

  const stopping = harness.bridge.stop();
  await tick();
  assert.equal(harness.calls.feishu.stops, 1);
  assert.equal(harness.calls.copilot.stops, 0);

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_after_stop',
      content: JSON.stringify({ text: 'must not run' }),
    }),
  );
  releaseFirst.resolve();
  await stopping;
  await harness.bridge.stop();

  assert.deepEqual(harness.calls.copilot.prompts, ['one', 'two']);
  assert.equal(harness.calls.feishu.stops, 1);
  assert.equal(harness.calls.copilot.stops, 1);
});

test('forced stop aborts an active copilot request without leaking its error or sending a fallback', async (t) => {
  const started = deferred();
  const abort = deferred();
  const canary = 'CANARY_ABORT_COPILOT';
  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask() {
        started.resolve();
        await abort.promise;
      },
      async stop() {
        abort.reject(new Error(canary));
      },
    },
  });

  harness.bridge.onEvent(
    rawEvent({
      messageId: 'om_force_stop',
      content: JSON.stringify({ text: 'long task' }),
    }),
  );
  await started.promise;

  const graceful = harness.bridge.stop();
  const forced = harness.bridge.stop({ drain: false });
  await Promise.all([forced, graceful]);

  assert.deepEqual(
    harness.calls.feishu.replies.flatMap((reply) => [
      ...reply.updates,
      ...reply.finishes,
    ]),
    [],
  );
  assert.equal(harness.calls.feishu.replies[0].starts, 1);
  assert.equal(harness.calls.feishu.replies[0].cancels, 1);
  assert.deepEqual(harness.calls.feishu.texts, []);
  assert.equal(harness.calls.copilot.stops, 1);
  assertNoCanary(harness.logs, [canary, APP_SECRET_CANARY, RAW_EVENT_CANARY]);
});

test('appends verified per-turn usage once at the end of the final reply', async (t) => {
  const harness = await createHarness(t, {
    copilotHandlers: {
      async ask({ onDelta }) {
        onDelta('生成过程');
        return {
          text: '最终答复',
          usage: { text: '本消息花费 0.25 credit' },
        };
      },
    },
  });
  harness.bridge.onEvent(rawEvent({
    messageId: 'om_usage_once',
    content: JSON.stringify({ text: '统计一次' }),
  }));
  await harness.bridge.flush();

  assert.deepEqual(harness.calls.feishu.replies[0].updates, ['生成过程']);
  assert.deepEqual(harness.calls.feishu.replies[0].finishes, [
    '最终答复\n\n本消息花费 0.25 credit',
  ]);
  await harness.bridge.stop();
});

test('/sessions opens an on-demand card using the actual bound owner and current chat', async (t) => {
  const opened = [];
  const integration = {
    async openSessions(input) {
      opened.push(input);
      return { kind: 'list', items: [] };
    },
    recordTurn() {},
  };
  const harness = await createHarness(t, {
    sessionIntegration: integration,
    copilotHandlers: {
      async getSessionInfo() {
        return { sessionId: 'session-current', createdInProcess: false, active: true };
      },
    },
  });
  harness.bridge.onEvent(rawEvent({
    messageId: 'om_sessions',
    content: JSON.stringify({ text: '/sessions' }),
  }));
  await harness.bridge.flush();

  assert.deepEqual(opened, [{
    ownerOpenId: OWNER_OPEN_ID,
    chatId: 'oc_chat_1',
    currentSessionId: 'session-current',
  }]);
  assert.deepEqual(harness.calls.copilot.prompts, []);
  assert.equal(harness.calls.copilot.resets, 0);
  await harness.bridge.stop();
});

test('/new reports the fixed confirmation and records only the newly created session', async (t) => {
  const created = [];
  const integration = {
    async openSessions() { return { kind: 'list', items: [] }; },
    recordTurn() {},
    async recordNewSession(input) { created.push(input); },
  };
  const harness = await createHarness(t, {
    sessionIntegration: integration,
    copilotHandlers: {
      async reset() {
        return { sessionId: 'session-new', createdInProcess: true, active: true };
      },
    },
  });
  harness.bridge.onEvent(rawEvent({
    messageId: 'om_new_fixed',
    content: JSON.stringify({ text: '/new' }),
  }));
  await harness.bridge.flush();

  assert.deepEqual(harness.calls.feishu.texts, [{
    chatId: 'oc_chat_1',
    text: '已新建会话',
  }]);
  assert.deepEqual(created, [{
    sessionId: 'session-new',
    openId: OWNER_OPEN_ID,
    chatId: 'oc_chat_1',
  }]);
  await harness.bridge.stop();
});

test('records created sessions across explicit resume but excludes auto-resumed legacy sessions', async (t) => {
  const recorded = [];
  const integration = {
    async openSessions() { return { kind: 'list', items: [] }; },
    recordTurn(input) { recorded.push(input); },
  };
  let sessionInfo = { sessionId: 'session-created', createdInProcess: true, active: true };
  const harness = await createHarness(t, {
    sessionIntegration: integration,
    createdSessionIds: new Set(),
    copilotHandlers: {
      async ask({ prompt }) {
        return { text: `answer:${prompt}`, usage: null };
      },
      async getSessionInfo() {
        return sessionInfo;
      },
      async resumeSession({ sessionId }) {
        return { sessionId, createdInProcess: sessionInfo.createdInProcess, active: true };
      },
    },
  });

  harness.bridge.onEvent(rawEvent({
    messageId: 'om_created_first',
    content: JSON.stringify({ text: 'first' }),
  }));
  await harness.bridge.flush();
  await harness.bridge.resumeSession('session-created', {
    ownerOpenId: OWNER_OPEN_ID,
    chatId: 'oc_chat_1',
  });
  harness.bridge.onEvent(rawEvent({
    messageId: 'om_created_second',
    content: JSON.stringify({ text: 'second' }),
  }));
  await harness.bridge.flush();
  assert.equal(recorded.length, 2);

  sessionInfo = { sessionId: 'session-legacy', createdInProcess: false, active: true };
  harness.bridge.onEvent(rawEvent({
    messageId: 'om_legacy_resumed',
    content: JSON.stringify({ text: 'legacy' }),
  }));
  await harness.bridge.flush();
  assert.equal(recorded.length, 2);
  await harness.bridge.stop();
});
test('entry argument parsing requires one absolute --config and keeps invalid values out of errors', () => {
  const validPath = path.resolve('config.json');
  assert.deepEqual(parseArguments(['--config', validPath]), {
    configPath: validPath,
  });

  const relativeCanary = 'CANARY_RELATIVE_CONFIG_PATH';
  for (const argv of [
    [],
    ['--config'],
    ['--config', relativeCanary],
    ['--config', path.resolve('a.json'), '--extra'],
    ['--other', path.resolve('a.json')],
  ]) {
    assert.throws(
      () => parseArguments(argv),
      (error) => {
        assert.match(
          error.message,
          /^(invalid_arguments|invalid_config_path)$/,
        );
        assert.equal(error.message.includes(relativeCanary), false);
        return true;
      },
    );
  }
});

test('JSON logger allowlists fields and drops raw objects and invalid strings', () => {
  const lines = [];
  const logger = createJsonLogger({
    write(chunk) {
      lines.push(chunk);
      return true;
    },
  });
  const canary = 'CANARY_LOG_FIELD_DO_NOT_PRINT';

  logger.info('safe_event', {
    reason: 'unauthorized',
    stage: 'NOT_SAFE_UPPERCASE',
    queueLength: 7,
    secret: canary,
    rawEvent: { nested: canary },
  });
  logger.warn('INVALID EVENT NAME', {
    reason: canary,
    stage: 'stream',
  });

  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  assert.equal(first.event, 'safe_event');
  assert.equal(first.reason, 'unauthorized');
  assert.equal(first.queueLength, 7);
  assert.equal(Object.hasOwn(first, 'stage'), false);
  assert.equal(Object.hasOwn(first, 'secret'), false);
  assert.equal(Object.hasOwn(first, 'rawEvent'), false);

  const second = JSON.parse(lines[1]);
  assert.equal(second.event, 'log_event_invalid');
  assert.equal(Object.hasOwn(second, 'reason'), false);
  assert.equal(second.stage, 'stream');
  assert.equal(lines.join('').includes(canary), false);
});

test('state rejects relative paths, status collisions and oversized snapshots', async (t) => {
  const root = await createTempDirectory(t);
  const statePath = path.join(root, 'state.json');
  await assert.rejects(createHarness(t, { statePath: 'relative.json' }), /invalid_state_path/);
  await assert.rejects(
    createHarness(t, { statePath, statusPath: statePath }),
    /conflicting_state_paths/,
  );
  await writeFile(statePath, ' '.repeat(2 * 1024 * 1024));
  await assert.rejects(createHarness(t, { statePath }), /bridge_state_unreadable/);
});

test('failed state writes allow redelivery, with no duplicate model call after recovery', async (t) => {
  const root = await createTempDirectory(t);
  const statePath = path.join(root, 'dedupe.json');
  const h = await createHarness(t, { statePath });
  t.after(() => h.bridge.stop());

  // 用同名目录模拟原子替换失败，避免依赖测试进程的权限。
  await mkdir(statePath);
  h.bridge.onEvent(rawEvent());
  h.bridge.onEvent(rawEvent());
  await h.bridge.flush();
  assert.equal(h.calls.copilot.prompts.length, 0);
  assert.equal(h.calls.feishu.texts.length, 1);
  assert.match(h.calls.feishu.texts[0].text, /本地状态保存失败/);

  await rm(statePath, { recursive: true });
  h.bridge.onEvent(rawEvent());
  h.bridge.onEvent(rawEvent());
  await h.bridge.flush();
  h.bridge.onEvent(rawEvent());
  await h.bridge.flush();
  assert.deepEqual(h.calls.copilot.prompts, ['hello']);
  const restarted = await createHarness(t, { statePath });
  t.after(() => restarted.bridge.stop());
  restarted.bridge.onEvent(rawEvent());
  await restarted.bridge.flush();
  assert.deepEqual(restarted.calls.copilot.prompts, []);
});
