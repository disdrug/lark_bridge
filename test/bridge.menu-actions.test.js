import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import {
  MENU_EVENT_KEYS,
  MENU_HELP_TEXT,
} from '../src/bridge-menu.js';
import { classifyMenu, classifyMessage } from '../src/bridge-events.js';

const OWNER_OPEN_ID = 'ou_owner_menu_actions';
const OTHER_OPEN_ID = 'ou_other_menu_actions';
const APP_SECRET = 'menu-actions-test-secret';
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

function createLoggerRecorder() {
  const entries = [];
  const record = (level) => (event, fields = {}) => {
    entries.push({ level, event, ...fields });
  };
  return {
    entries,
    logger: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
  };
}

function createFeishuStub(handlers = {}) {
  const calls = {
    texts: [],
    openIdTexts: [],
    files: [],
    replies: [],
    stops: 0,
  };
  const feishu = {
    createReply(chatId) {
      const reply = {
        chatId,
        updates: [],
        finishes: [],
        cancelled: false,
      };
      calls.replies.push(reply);
      return {
        async start() {
          if (handlers.start) await handlers.start(chatId);
        },
        async update(text) {
          reply.updates.push(text);
          if (handlers.update) await handlers.update(text, chatId);
        },
        async finish(text) {
          reply.finishes.push(text);
          if (handlers.finish) await handlers.finish(text, chatId);
        },
        async cancel() {
          reply.cancelled = true;
          if (handlers.cancel) await handlers.cancel(chatId);
        },
      };
    },
    async sendText(chatId, text) {
      calls.texts.push({ chatId, text });
      if (handlers.sendText) await handlers.sendText({ chatId, text });
    },
    async sendTextToOpenId(openId, text) {
      calls.openIdTexts.push({ openId, text });
      if (handlers.sendTextToOpenId) {
        await handlers.sendTextToOpenId({ openId, text });
      }
    },
    async sendFile(chatId, fileName, data) {
      calls.files.push({ chatId, fileName, data });
      if (handlers.sendFile) await handlers.sendFile({ chatId, fileName, data });
    },
    async download() {
      throw new Error('download is not expected in menu tests');
    },
    async stop() {
      calls.stops += 1;
    },
  };
  return { feishu, calls };
}

function createCopilotStub(handlers = {}) {
  const calls = {
    prompts: [],
    resets: 0,
    stops: 0,
  };
  const copilot = {
    async ask(prompt, onDelta, sendFile, options) {
      calls.prompts.push(prompt);
      if (handlers.ask) {
        return handlers.ask(prompt, onDelta, sendFile, options);
      }
      return 'copilot reply';
    },
    async reset() {
      calls.resets += 1;
      if (handlers.reset) return handlers.reset();
    },
    async stop() {
      calls.stops += 1;
    },
  };
  return { copilot, calls };
}

function createFilesStub(handlers = {}) {
  const calls = {
    reads: [],
    saves: [],
  };
  const files = {
    async saveIncoming(workspace, fileName, stream) {
      calls.saves.push({ workspace, fileName, stream });
      if (handlers.saveIncoming) {
        return handlers.saveIncoming({ workspace, fileName, stream });
      }
      throw new Error('saveIncoming is not expected in menu tests');
    },
    async readOutgoing(workspace, relativePath) {
      calls.reads.push({ workspace, relativePath });
      if (handlers.readOutgoing) {
        return handlers.readOutgoing({ workspace, relativePath });
      }
      throw new Error('readOutgoing is not expected in menu tests');
    },
  };
  return { files, calls };
}

async function createHarness({
  root,
  workspace,
  statePath,
  feishuHandlers,
  copilotHandlers,
  filesHandlers,
} = {}) {
  const ownsRoot = root === undefined;
  const resolvedRoot =
    root ?? (await mkdtemp(path.join(tmpdir(), 'lark-menu-basic-')));
  const resolvedWorkspace =
    workspace ?? path.join(resolvedRoot, 'workspace');
  await mkdir(resolvedWorkspace, { recursive: true });

  const log = createLoggerRecorder();
  const feishuStub = createFeishuStub(feishuHandlers);
  const copilotStub = createCopilotStub(copilotHandlers);
  const filesStub = createFilesStub(filesHandlers);
  const config = {
    appId: 'cli_menu_test',
    appSecret: APP_SECRET,
    allowedOpenIds: [],
    workspace: resolvedWorkspace,
    copilotPath: '/synthetic/copilot',
  };

  const bridge = await createBridge({
    config,
    feishu: feishuStub.feishu,
    copilot: copilotStub.copilot,
    files: filesStub.files,
    ownerBinding: createOwnerBinding(OWNER_OPEN_ID),
    statePath:
      statePath ?? path.join(resolvedRoot, 'state', 'dedupe-state.json'),
    logger: log.logger,
  });

  return {
    root: resolvedRoot,
    ownsRoot,
    workspace: resolvedWorkspace,
    bridge,
    logs: log.entries,
    calls: {
      feishu: feishuStub.calls,
      copilot: copilotStub.calls,
      files: filesStub.calls,
    },
  };
}

async function trackHarness(t, options = {}) {
  const harness = await createHarness(options);
  t.after(async () => {
    await harness.bridge.stop({ drain: false }).catch(() => {});
    if (harness.ownsRoot) {
      await rm(harness.root, { recursive: true, force: true });
    }
  });
  return harness;
}

function menuEvent({
  eventId = 'evt_menu_owner_1',
  eventKey = MENU_EVENT_KEYS.help,
  openId = OWNER_OPEN_ID,
  operator,
  extra = {},
} = {}) {
  return {
    event_id: eventId,
    event_key: eventKey,
    operator: operator ?? { operator_id: { open_id: openId } },
    timestamp: 1669364458,
    ...extra,
  };
}

function messageEvent(messageId, text) {
  return {
    sender: {
      sender_type: 'user',
      sender_id: { open_id: OWNER_OPEN_ID },
    },
    message: {
      message_id: messageId,
      chat_id: 'oc_menu_private_chat',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

function assertNoCanary(value, canaries) {
  const serialized = JSON.stringify(value);
  for (const canary of canaries) {
    assert.equal(
      serialized.includes(canary),
      false,
      `unexpected raw value in output: ${canary}`,
    );
  }
}

test('owner help and new_session return the exact safe copy without attachment actions', async (t) => {
  const harness = await trackHarness(t);

  harness.bridge.onMenuEvent(
    menuEvent({ eventId: 'evt_owner_help', eventKey: 'help' }),
  );
  harness.bridge.onMenuEvent(
    menuEvent({ eventId: 'evt_owner_new', eventKey: 'new_session' }),
  );
  await harness.bridge.flush();

  assert.equal(harness.calls.copilot.resets, 1);
  assert.deepEqual(
    harness.calls.feishu.openIdTexts.map((entry) => entry.openId),
    [OWNER_OPEN_ID, OWNER_OPEN_ID],
  );
  const replies = harness.calls.feishu.openIdTexts.map((entry) => entry.text);
  assert.equal(replies[0], MENU_HELP_TEXT);
  assert.equal(
    replies[0],
    [
      '帮助',
      '可直接发送文字、图片或文件。',
      '需要把文件回传到当前聊天时，直接用自然语言说明文件即可，例如：“把周报.xlsx 发给我”。',
      '发送 /new 新建会话；发送 /sessions 查看本次启动后的会话并恢复。',
    ].join('\n'),
  );
  assert.equal(replies[0].includes('/send'), false);
  assert.equal(replies[1], '已新建会话');

  assert.deepEqual(harness.calls.feishu.texts, []);
  assert.deepEqual(harness.calls.feishu.files, []);
  assert.deepEqual(harness.calls.files.reads, []);
  assert.deepEqual(harness.calls.files.saves, []);
  assertNoCanary(
    { logs: harness.logs, replies },
    ['evt_owner_help', 'evt_owner_new', OWNER_OPEN_ID, APP_SECRET],
  );
});

test('help shares the existing FIFO queue with messages', async (t) => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const timeline = [];

  const harness = await trackHarness(t, {
    copilotHandlers: {
      async ask(prompt) {
        const text = JSON.parse(prompt).text;
        if (text === 'before') {
          timeline.push('before-start');
          firstStarted.resolve();
          await releaseFirst.promise;
          timeline.push('before-end');
          return 'done-before';
        }
        timeline.push(`ask:${text}`);
        return `done-${text}`;
      },
    },
    feishuHandlers: {
      sendTextToOpenId({ text }) {
        if (text === MENU_HELP_TEXT) timeline.push('help-reply');
      },
    },
  });

  harness.bridge.onEvent(messageEvent('om_before_help', 'before'));
  await firstStarted.promise;
  harness.bridge.onMenuEvent(
    menuEvent({ eventId: 'evt_help_in_fifo', eventKey: 'help' }),
  );
  harness.bridge.onEvent(messageEvent('om_after_help', 'after'));

  const flushing = harness.bridge.flush();
  releaseFirst.resolve();
  await flushing;

  assert.deepEqual(timeline, [
    'before-start',
    'before-end',
    'help-reply',
    'ask:after',
  ]);
  assert.deepEqual(harness.calls.feishu.texts, []);
});

test('menu classification accepts only new_session and help', () => {
  const newSession = classifyMenu(
    menuEvent({ eventId: 'evt_classify_new', eventKey: 'new_session' }),
    OWNER_OPEN_ID,
  );
  assert.deepEqual(newSession, {
    id: 'menu:evt_classify_new',
    task: { kind: 'menu_reset' },
  });

  const help = classifyMenu(
    menuEvent({ eventId: 'evt_classify_help', eventKey: 'help' }),
    OWNER_OPEN_ID,
  );
  assert.deepEqual(help, {
    id: 'menu:evt_classify_help',
    task: { kind: 'menu_help' },
  });

  for (const eventKey of [
    'more',
    'current_status',
    'recent_files',
    'status',
    'new_dialog',
    'stop',
    '',
    null,
  ]) {
    assert.deepEqual(
      classifyMenu(menuEvent({ eventKey }), OWNER_OPEN_ID),
      { reason: 'unsupported_key' },
    );
  }
  assert.deepEqual(
    classifyMenu(
      menuEvent({ eventKey: 'help', openId: OTHER_OPEN_ID }),
      OWNER_OPEN_ID,
    ),
    { reason: 'unauthorized', stage: 'open_id_mismatch' },
  );
});

test('unauthorized, malformed, and unsupported menu events are ignored without consuming IDs', async (t) => {
  const harness = await trackHarness(t);
  const ignored = [
    menuEvent({
      eventId: 'evt_denied_retryable',
      eventKey: 'help',
      openId: OTHER_OPEN_ID,
    }),
    menuEvent({
      eventId: 'evt_conflicting_operator',
      eventKey: 'help',
      operator: {
        operator_id: { open_id: OWNER_OPEN_ID },
        open_id: OTHER_OPEN_ID,
      },
    }),
    menuEvent({
      eventId: 'evt_missing_operator_id',
      eventKey: 'help',
      operator: { operator_id: {} },
    }),
    menuEvent({
      eventId: 'evt_invalid id',
      eventKey: 'new_session',
    }),
    menuEvent({
      eventId: 'evt_unsupported_retryable',
      eventKey: 'more',
    }),
    menuEvent({
      eventId: 'evt_unsupported_status',
      eventKey: 'current_status',
    }),
    menuEvent({
      eventId: 'evt_unsupported_recent',
      eventKey: 'recent_files',
    }),
  ];
  const missingEventId = menuEvent({ eventKey: 'help' });
  delete missingEventId.event_id;
  ignored.push(missingEventId);

  for (const event of ignored) {
    assert.equal(harness.bridge.onMenuEvent(event), undefined);
  }

  harness.bridge.onMenuEvent(
    menuEvent({
      eventId: 'evt_denied_retryable',
      eventKey: 'help',
    }),
  );
  harness.bridge.onMenuEvent(
    menuEvent({
      eventId: 'evt_unsupported_retryable',
      eventKey: 'help',
    }),
  );
  await harness.bridge.flush();

  assert.equal(harness.calls.copilot.resets, 0);
  assert.equal(harness.calls.feishu.openIdTexts.length, 2);
  assert.ok(
    harness.calls.feishu.openIdTexts.every(
      (entry) =>
        entry.openId === OWNER_OPEN_ID && entry.text === MENU_HELP_TEXT,
    ),
  );
  assert.deepEqual(harness.calls.feishu.texts, []);
  assert.ok(
    harness.logs.some(
      (entry) =>
        entry.event === 'menu_event_ignored' &&
        entry.reason === 'unsupported_key',
    ),
  );
  assert.ok(
    harness.logs.some(
      (entry) =>
        entry.event === 'menu_event_ignored' &&
        entry.reason === 'unauthorized' &&
        entry.stage === 'operator_id_invalid',
    ),
  );
  assertNoCanary(
    harness.logs,
    [
      'evt_denied_retryable',
      'evt_conflicting_operator',
      'evt_unsupported_retryable',
      OWNER_OPEN_ID,
      OTHER_OPEN_ID,
    ],
  );
});

test('duplicate help events are idempotent in memory and after restart without raw IDs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'lark-menu-dedupe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const statePath = path.join(root, 'state', 'dedupe-state.json');
  const eventId = 'evt_help_duplicate_after_restart';

  const first = await createHarness({ root, workspace, statePath });
  first.bridge.onMenuEvent(
    menuEvent({ eventId, eventKey: 'help' }),
  );
  first.bridge.onMenuEvent(
    menuEvent({ eventId, eventKey: 'help' }),
  );
  first.bridge.onMenuEvent(
    menuEvent({ eventId, eventKey: 'new_session' }),
  );
  await first.bridge.flush();

  assert.equal(first.calls.feishu.openIdTexts.length, 1);
  assert.equal(first.calls.feishu.openIdTexts[0].text, MENU_HELP_TEXT);
  assert.equal(first.calls.copilot.resets, 0);
  const persisted = await readFile(statePath, 'utf8');
  assert.equal(persisted.includes(eventId), false);
  assert.equal(persisted.includes(OWNER_OPEN_ID), false);
  assert.match(persisted, /[a-f0-9]{64}/u);
  await first.bridge.stop();

  const second = await createHarness({ root, workspace, statePath });
  second.bridge.onMenuEvent(
    menuEvent({ eventId, eventKey: 'help' }),
  );
  second.bridge.onMenuEvent(
    menuEvent({ eventId, eventKey: 'new_session' }),
  );
  await second.bridge.flush();

  assert.deepEqual(second.calls.feishu.openIdTexts, []);
  assert.equal(second.calls.copilot.resets, 0);
  assert.equal(
    second.logs.filter(
      (entry) =>
        entry.event === 'menu_event_ignored' &&
        entry.reason === 'duplicate',
    ).length,
    2,
  );
  await second.bridge.stop();
});

test('state persistence failure for help replies only to the configured owner', async (t) => {
  const harness = await trackHarness(t);
  const statePath = path.join(harness.root, 'state', 'dedupe-state.json');
  await mkdir(statePath, { recursive: true });

  harness.bridge.onMenuEvent(
    menuEvent({
      eventId: 'evt_help_state_failure',
      eventKey: 'help',
      extra: { chat_id: 'oc_must_not_fallback' },
    }),
  );
  await harness.bridge.flush();

  assert.deepEqual(harness.calls.feishu.texts, []);
  assert.equal(harness.calls.feishu.openIdTexts.length, 1);
  assert.equal(
    harness.calls.feishu.openIdTexts[0].openId,
    OWNER_OPEN_ID,
  );
  assert.match(
    harness.calls.feishu.openIdTexts[0].text,
    /本地状态保存失败/u,
  );
  assertNoCanary(
    {
      logs: harness.logs,
      texts: harness.calls.feishu.openIdTexts.map((entry) => entry.text),
    },
    ['evt_help_state_failure', 'oc_must_not_fallback', OWNER_OPEN_ID],
  );
});

test('help transport failure is sanitized and never falls back to event chat fields', async (t) => {
  const canary = 'CANARY_MENU_HELP_TRANSPORT';
  const harness = await trackHarness(t, {
    feishuHandlers: {
      sendTextToOpenId() {
        throw new Error(canary);
      },
    },
  });

  harness.bridge.onMenuEvent(
    menuEvent({
      eventId: 'evt_help_transport_failure',
      eventKey: 'help',
      extra: { chat_id: 'oc_spoofed_menu_chat' },
    }),
  );
  await harness.bridge.flush();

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
    {
      logs: harness.logs,
      replies: harness.calls.feishu.openIdTexts.map((entry) => entry.text),
    },
    [
      canary,
      'evt_help_transport_failure',
      'oc_spoofed_menu_chat',
      OWNER_OPEN_ID,
    ],
  );
});
