import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

import * as larkSdk from '@larksuiteoapi/node-sdk';
import { WebSocketServer } from 'ws';

import { createFeishu, FeishuAdapterError } from '../src/feishu.js';
import { MAX_INCOMING_FILE_BYTES, MAX_OUTGOING_FILE_BYTES } from '../src/files.js';

const SDK_SILENT_LOGGER = Object.freeze({
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
});

function encodeVarint(value) {
  let current = BigInt(value);
  const bytes = [];
  while (current >= 0x80n) {
    bytes.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  bytes.push(Number(current));
  return Buffer.from(bytes);
}

function encodeVarintField(number, value) {
  return Buffer.concat([encodeVarint((number << 3) | 0), encodeVarint(value)]);
}

function encodeBytesField(number, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([
    encodeVarint((number << 3) | 2),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

function encodeWsEventFrame(event, frameId = 'ws_message_fixture') {
  const headers = [
    ['message_id', frameId],
    ['sum', '1'],
    ['seq', '0'],
    ['type', 'event'],
    ['trace_id', `${frameId}_trace`],
  ];
  return Buffer.concat([
    encodeVarintField(1, 1),
    encodeVarintField(2, 0),
    encodeVarintField(3, 0),
    encodeVarintField(4, 1),
    ...headers.map(([key, value]) =>
      encodeBytesField(
        5,
        Buffer.concat([
          encodeBytesField(1, Buffer.from(key)),
          encodeBytesField(2, Buffer.from(value)),
        ]),
      ),
    ),
    encodeBytesField(8, Buffer.from(JSON.stringify(event))),
  ]);
}

function baseConfig(overrides = {}) {
  return {
    appId: 'cli_0123456789abcdef',
    appSecret: 'test-secret-sentinel',
    allowedOpenIds: ['ou_owner'],
    workspace: '/tmp/lark-bridge-workspace',
    copilotPath: '/usr/local/bin/copilot',
    ...overrides,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error('condition was not met before timeout');
}

function createClient(overrides = {}) {
  const calls = {
    messageCreate: [],
    messageDelete: [],
    messagePatch: [],
    messageResourceGet: [],
    fileCreate: [],
    cardCreate: [],
    cardUpdate: [],
    cardElementContent: [],
    cardSettings: [],
  };
  let messageNumber = 0;
  let cardNumber = 0;

  const client = {
    im: {
      v1: {
        message: {
          create:
            overrides.messageCreate ||
            (async (payload) => {
              calls.messageCreate.push(payload);
              messageNumber += 1;
              return { code: 0, data: { message_id: `om_${messageNumber}` } };
            }),
          delete:
            overrides.messageDelete ||
            (async (payload) => {
              calls.messageDelete.push(payload);
              return { code: 0, data: {} };
            }),
          patch:
            overrides.messagePatch ||
            (async (payload) => {
              calls.messagePatch.push(payload);
              return { code: 0, data: {} };
            }),
        },
        messageResource: {
          get:
            overrides.messageResourceGet ||
            (async (payload) => {
              calls.messageResourceGet.push(payload);
              const stream = Readable.from([Buffer.from('resource')]);
              return { getReadableStream: () => stream, headers: {} };
            }),
        },
        file: {
          create:
            overrides.fileCreate ||
            (async (payload) => {
              calls.fileCreate.push(payload);
              return { code: 0, data: { file_key: 'file_key_1' } };
            }),
        },
      },
    },
    cardkit: {
      v1: {
        card: {
          create:
            overrides.cardCreate ||
            (async (payload) => {
              calls.cardCreate.push(payload);
              cardNumber += 1;
              return { code: 0, data: { card_id: `card_${cardNumber}` } };
            }),
          update:
            overrides.cardUpdate ||
            (async (payload) => {
              calls.cardUpdate.push(payload);
              return { code: 0, data: {} };
            }),
          settings:
            overrides.cardSettings ||
            (async (payload) => {
              calls.cardSettings.push(payload);
              return { code: 0, data: {} };
            }),
        },
        cardElement: {
          content:
            overrides.cardElementContent ||
            (async (payload) => {
              calls.cardElementContent.push(payload);
              return { code: 0, data: {} };
            }),
        },
      },
    },
  };

  return { client, calls };
}

function createFakeSdk() {
  const calls = {
    events: {},
    wsOptions: null,
    wsStarted: false,
    wsClosed: [],
  };

  class EventDispatcher {
    constructor(options) {
      calls.dispatcherOptions = options;
    }

    register(handlers) {
      calls.events = handlers;
      return this;
    }
  }

  class WSClient {
    constructor(options) {
      calls.wsOptions = options;
    }

    start(params) {
      calls.wsStarted = true;
      calls.startParams = params;
      return Promise.resolve();
    }

    close(params) {
      calls.wsClosed.push(params);
    }
  }

  class Client {
    constructor() {
      throw new Error('injected client should be used');
    }
  }

  return {
    sdk: {
      Client,
      EventDispatcher,
      WSClient,
      Domain: { Feishu: 0, Lark: 1 },
      LoggerLevel: { fatal: 0, error: 1 },
    },
    calls,
  };
}

test('createFeishu validates configuration without exposing secrets', () => {
  const secret = 'test-secret-sentinel';
  assert.throws(
    () => createFeishu(baseConfig({ appId: ' ', appSecret: secret })),
    (error) => {
      assert.ok(error instanceof FeishuAdapterError);
      assert.equal(error.code, 'feishu_config_error');
      assert.equal(String(error.stack).includes(secret), false);
      return true;
    },
  );
  assert.throws(
    () => createFeishu(baseConfig({ appSecret: '' })),
    (error) => error.code === 'feishu_config_error',
  );

  const { client } = createClient();
  const minimal = createFeishu(
    { appId: 'cli_0123456789abcdef', appSecret: 'only-required-by-feishu' },
    { client },
  );
  assert.equal(typeof minimal.createReply, 'function');
});

test('start wires the raw receive event quickly and stop closes the socket', async () => {
  const { client } = createClient();
  const { sdk, calls } = createFakeSdk();
  const feishu = createFeishu(baseConfig(), { sdk, client });
  const seen = [];
  let release;
  const handlerReturned = [];

  await feishu.start((event) => {
    seen.push(event);
    return new Promise((resolve) => {
      release = resolve;
    });
  });

  assert.equal(calls.wsStarted, true);
  assert.equal(calls.wsOptions.domain, 0);
  assert.equal(calls.wsOptions.loggerLevel, 0);
  assert.equal(calls.dispatcherOptions.loggerLevel, 0);
  assert.equal(typeof calls.events['im.message.receive_v1'], 'function');
  assert.equal(typeof calls.events['application.bot.menu_v6'], 'function');

  const raw = {
    sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
    message: { message_id: 'om_raw', chat_id: 'oc_private', chat_type: 'p2p' },
  };
  const returnValue = calls.events['im.message.receive_v1'](raw);
  assert.equal(returnValue, undefined);
  await Promise.resolve();
  assert.equal(seen.length, 1);
  assert.equal(seen[0], raw);
  assert.equal(
    calls.events['application.bot.menu_v6']({
      event_id: 'evt_ignored_without_callback',
      event_key: 'new_session',
      operator: { operator_id: { open_id: 'ou_owner' } },
      timestamp: 1_669_364_458,
    }),
    undefined,
  );
  release();

  await feishu.stop();
  assert.deepEqual(calls.wsClosed, [{ force: true }]);
  await feishu.stop();
  assert.equal(calls.wsClosed.length, 1);
});

test('start forwards flattened and wrapped menu events without losing header.event_id', async () => {
  const { client } = createClient();
  const { sdk, calls } = createFakeSdk();
  const feishu = createFeishu(baseConfig(), { sdk, client });
  const seen = [];
  let release;

  await feishu.start(
    () => {},
    (event) => {
      seen.push(event);
      if (seen.length === 1) {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
    },
  );

  const flat = {
    schema: '2.0',
    event_id: 'evt_menu_flat_0123456789abcdef',
    event_type: 'application.bot.menu_v6',
    app_id: 'cli_0123456789abcdef',
    operator: {
      operator_id: {
        open_id: 'ou_owner',
        union_id: 'on_owner',
      },
    },
    event_key: 'new_session',
    timestamp: 1_669_364_458,
  };
  const flatReturn = calls.events['application.bot.menu_v6'](flat);
  assert.equal(flatReturn, undefined);
  await Promise.resolve();
  assert.equal(seen[0], flat);
  assert.equal(seen[0].event_id, 'evt_menu_flat_0123456789abcdef');

  const wrapped = {
    schema: '2.0',
    header: {
      event_id: 'evt_menu_wrapped_0123456789abcdef',
      event_type: 'application.bot.menu_v6',
      app_id: 'cli_0123456789abcdef',
      tenant_key: 'tenant_key',
    },
    event: {
      operator: {
        operator_id: { open_id: 'ou_owner' },
      },
      event_key: 'new_session',
      timestamp: 1_669_364_459,
    },
  };
  const wrappedReturn = calls.events['application.bot.menu_v6'](wrapped);
  assert.equal(wrappedReturn, undefined);
  await Promise.resolve();
  assert.equal(seen[1].event_id, 'evt_menu_wrapped_0123456789abcdef');
  assert.equal(seen[1].event_type, 'application.bot.menu_v6');
  assert.equal(seen[1].app_id, 'cli_0123456789abcdef');
  assert.equal(seen[1].event_key, 'new_session');
  assert.deepEqual(seen[1].operator, {
    operator_id: { open_id: 'ou_owner' },
  });

  release();
  await feishu.stop();
});

test('concurrent starts cannot open two sockets or dispatch stale events after restart', async () => {
  const { client } = createClient();
  const { sdk, calls } = createFakeSdk();
  const feishu = createFeishu(baseConfig(), { sdk, client });
  const seen = [];
  const first = feishu.start(() => seen.push('first'));
  await assert.rejects(feishu.start(() => {}), { code: 'feishu_config_error' });
  await first;
  const stale = calls.events;
  await feishu.stop();

  await feishu.start(() => seen.push('second'));
  const raw = { sender: {}, message: {} };
  stale['im.message.receive_v1'](raw);
  calls.events['im.message.receive_v1'](raw);
  assert.deepEqual(seen, ['second']);
  await feishu.stop();
  assert.equal(calls.wsClosed.length, 2);
});

test('stop interrupts a pending handshake and the next start can succeed', async () => {
  const { client } = createClient();
  const { sdk, calls } = createFakeSdk();
  const started = Promise.withResolvers();
  const original = sdk.WSClient;
  sdk.WSClient = class extends original {
    start() {
      started.resolve();
      return new Promise(() => {});
    }
  };
  const feishu = createFeishu(baseConfig(), { sdk, client });
  const pending = feishu.start(() => {});
  await started.promise;
  await feishu.stop();
  sdk.WSClient = original;
  const next = feishu.start(() => {});
  await assert.rejects(pending, { code: 'feishu_transport_error' });
  await next;
  assert.equal(calls.wsClosed.length, 1);
  await feishu.stop();
  assert.equal(calls.wsClosed.length, 2);
});

test('start reports a WebSocket handshake timeout without waiting forever', async () => {
  const { client } = createClient();
  const closeCalls = [];
  class EventDispatcher {
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class WSClient {
    start() {
      return Promise.resolve();
    }

    getConnectionStatus() {
      return { state: 'connecting' };
    }

    close(params) {
      closeCalls.push(params);
    }
  }
  const sdk = {
    Client: class {},
    EventDispatcher,
    WSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0 },
  };
  const feishu = createFeishu(baseConfig(), { sdk, client, timeoutMs: 15 });

  await assert.rejects(
    () => feishu.start(() => {}),
    (error) => error.code === 'feishu_timeout',
  );
  assert.deepEqual(closeCalls, [{ force: true }]);
});

test('download delegates to messageResource.get and returns a readable stream', async () => {
  const stream = Readable.from([Buffer.from('payload')]);
  const requests = [];
  const { client } = createClient({
    messageResourceGet: async (payload) => {
      requests.push(payload);
      return { getReadableStream: () => stream, headers: { 'content-length': '7' } };
    },
  });
  const feishu = createFeishu(baseConfig(), { client });

  const readable = await feishu.download('om_message', 'file_key', 'file');
  assert.equal(readable, stream);
  assert.deepEqual(requests, [
    { params: { type: 'file' }, path: { message_id: 'om_message', file_key: 'file_key' } },
  ]);

  await assert.rejects(
    () => feishu.download('om_message', 'image_key', 'video'),
    (error) => error.code === 'feishu_input_error',
  );
});

test('download rejects a declared resource over the incoming limit and releases the stream', async () => {
  const stream = Readable.from([Buffer.from('payload')]);
  const { client } = createClient({
    messageResourceGet: async () => ({
      getReadableStream: () => stream,
      headers: { 'content-length': String(MAX_INCOMING_FILE_BYTES + 1) },
    }),
  });
  const feishu = createFeishu(baseConfig(), { client });

  await assert.rejects(
    () => feishu.download('om_message', 'file_key', 'file'),
    (error) => error.code === 'feishu_download_too_large',
  );
  assert.equal(stream.destroyed, true);
});

test('download surfaces non-zero API codes and timeouts without server text', async () => {
  const { client: codeClient } = createClient({
    messageResourceGet: async () => ({
      code: 234037,
      msg: 'server-secret-message',
    }),
  });
  const codeFeishu = createFeishu(baseConfig(), { client: codeClient });
  await assert.rejects(
    () => codeFeishu.download('om_message', 'file_key', 'file'),
    (error) => {
      assert.equal(error.code, 'feishu_api_error');
      assert.equal(error.apiCode, 234037);
      assert.equal(String(error.stack).includes('server-secret-message'), false);
      return true;
    },
  );

  const { client: slowClient } = createClient({
    messageResourceGet: () => new Promise(() => {}),
  });
  const slowFeishu = createFeishu(baseConfig(), {
    client: slowClient,
    transferTimeoutMs: 15,
  });
  await assert.rejects(
    () => slowFeishu.download('om_message', 'file_key', 'image'),
    (error) => error.code === 'feishu_timeout',
  );
});

test('sendText sanitizes control sequences and splits long text in order', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });

  await feishu.sendText('oc_private', '\u001B[31mhello\u0000\r\nworld');
  let content = JSON.parse(calls.messageCreate[0].data.content);
  assert.equal(content.text, 'hello\nworld');
  assert.equal(calls.messageCreate[0].params.receive_id_type, 'chat_id');
  assert.equal(calls.messageCreate[0].data.receive_id, 'oc_private');
  assert.equal(typeof calls.messageCreate[0].data.uuid, 'string');

  calls.messageCreate.length = 0;
  const longText = 'x'.repeat(7_200);
  await feishu.sendText('oc_private', longText);
  assert.equal(calls.messageCreate.length, 3);
  assert.equal(
    calls.messageCreate.map((call) => JSON.parse(call.data.content).text).join(''),
    longText,
  );
  assert.equal(new Set(calls.messageCreate.map((call) => call.data.uuid)).size, 3);
});

test('sendText checks API codes and timeouts', async () => {
  const { client } = createClient({
    messageCreate: async () => ({ code: 230025, msg: 'private-body' }),
  });
  const feishu = createFeishu(baseConfig(), { client });
  await assert.rejects(
    () => feishu.sendText('oc_private', 'hello'),
    (error) => {
      assert.equal(error.code, 'feishu_api_error');
      assert.equal(error.apiCode, 230025);
      assert.equal(String(error.stack).includes('private-body'), false);
      return true;
    },
  );

  const { client: slowClient } = createClient({
    messageCreate: () => new Promise(() => {}),
  });
  const slowFeishu = createFeishu(baseConfig(), {
    client: slowClient,
    timeoutMs: 15,
  });
  await assert.rejects(
    () => slowFeishu.sendText('oc_private', 'slow'),
    (error) => error.code === 'feishu_timeout',
  );
});

test('sendTextToOpenId addresses the owner by open_id and preserves text safety', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });

  await feishu.sendTextToOpenId(
    'ou_owner',
    '\u001B[31m已新开对话，上下文已清空\u0000',
  );
  assert.equal(calls.messageCreate.length, 1);
  assert.deepEqual(calls.messageCreate[0].params, {
    receive_id_type: 'open_id',
  });
  assert.equal(calls.messageCreate[0].data.receive_id, 'ou_owner');
  assert.equal(calls.messageCreate[0].data.msg_type, 'text');
  assert.deepEqual(JSON.parse(calls.messageCreate[0].data.content), {
    text: '已新开对话，上下文已清空',
  });
  assert.equal(typeof calls.messageCreate[0].data.uuid, 'string');

  await feishu.sendTextToOpenId('ou_owner', '');
  assert.equal(calls.messageCreate.length, 1);
});

test('sendSessionCard and updateSessionCard use card JSON directly and update by message_id', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });
  const nonce = 'n'.repeat(32);
  const key = 'sk_' + 'A'.repeat(24);
  const listView = {
    kind: 'list',
    page: 0,
    hasNext: true,
    title: '最近会话',
    nonce,
    items: [
      {
        key,
        title: '会话 A',
        current: false,
        updatedAt: 1_700_000_000_000,
      },
    ],
  };

  const messageId = await feishu.sendSessionCard('oc_private', listView);
  assert.equal(messageId, 'om_1');
  assert.equal(calls.messageCreate.length, 1);
  assert.deepEqual(calls.messageCreate[0].params, { receive_id_type: 'chat_id' });
  assert.equal(calls.messageCreate[0].data.receive_id, 'oc_private');
  assert.equal(calls.messageCreate[0].data.msg_type, 'interactive');
  assert.equal(typeof calls.messageCreate[0].data.uuid, 'string');
  const sentCard = JSON.parse(calls.messageCreate[0].data.content);
  assert.equal(sentCard.schema, '2.0');
  assert.equal(sentCard.config.update_multi, true);
  assert.equal(sentCard.config.enable_forward, false);
  assert.ok(Buffer.byteLength(calls.messageCreate[0].data.content, 'utf8') <= 30_000);
  assert.equal(calls.messageCreate[0].data.content.includes('sessionId'), false);

  const historyView = {
    kind: 'history',
    page: 1,
    hasNext: false,
    title: '会话 A',
    key,
    current: false,
    nonce,
    items: [
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '你好，请说。' },
    ],
  };
  const updatedId = await feishu.updateSessionCard(messageId, historyView);
  assert.equal(updatedId, messageId);
  assert.equal(calls.messagePatch.length, 1);
  assert.deepEqual(calls.messagePatch[0].path, { message_id: messageId });
  const updatedCard = JSON.parse(calls.messagePatch[0].data.content);
  assert.equal(updatedCard.schema, '2.0');
  assert.equal(updatedCard.config.update_multi, true);
  assert.ok(Buffer.byteLength(calls.messagePatch[0].data.content, 'utf8') <= 30_000);
});

test('updateSessionCard surfaces sanitized API failures', async () => {
  const { client } = createClient({
    messagePatch: async () => ({ code: 230025, msg: 'private-update-error' }),
  });
  const feishu = createFeishu(baseConfig(), { client });

  await assert.rejects(
    () =>
      feishu.updateSessionCard('om_private', {
        kind: 'history',
        page: 0,
        hasNext: false,
        items: [],
        title: '记录',
        key: 'sk_' + 'A'.repeat(24),
        nonce: 'n'.repeat(32),
      }),
    (error) => {
      assert.equal(error.code, 'feishu_api_error');
      assert.equal(error.apiCode, 230025);
      assert.equal(String(error.stack).includes('private-update-error'), false);
      return true;
    },
  );
});

test('onSessionAction ACKs card callbacks before running the listener asynchronously', async () => {
  const { client } = createClient();
  const { sdk, calls } = createFakeSdk();
  const feishu = createFeishu(baseConfig(), { sdk, client });
  const seen = [];
  const unregister = feishu.onSessionAction((action) => {
    seen.push(action);
  });
  await feishu.start(() => {});

  assert.equal(typeof calls.events['card.action.trigger'], 'function');
  const event = {
    schema: '2.0',
    event_type: 'card.action.trigger',
    event_id: 'evt_action_0123456789',
    open_message_id: 'om_card',
    open_chat_id: 'oc_private',
    operator: { open_id: 'ou_owner' },
    action: {
      tag: 'button',
      value: {
        action: 'list',
        page: 1,
        nonce: 'n'.repeat(32),
      },
    },
  };

  const ack = calls.events['card.action.trigger'](event);
  assert.equal(ack.toast.type, 'info');
  assert.equal(seen.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, [
    {
      action: 'list',
      page: 1,
      nonce: 'n'.repeat(32),
      openId: 'ou_owner',
      chatId: 'oc_private',
      messageId: 'om_card',
      eventId: 'evt_action_0123456789',
    },
  ]);

  const invalidAck = calls.events['card.action.trigger']({
    event_type: 'card.action.trigger',
    operator: { open_id: 'ou_owner' },
  });
  assert.equal(invalidAck.toast.type, 'error');
  unregister();
  const unavailableAck = calls.events['card.action.trigger'](event);
  assert.equal(unavailableAck.toast.type, 'error');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1);
  await feishu.stop();
});

test('sendFile uploads a Buffer as an ordinary file before creating the message', async () => {
  const events = [];
  const { client, calls } = createClient({
    fileCreate: async (payload) => {
      events.push('upload');
      calls.fileCreate.push(payload);
      return { code: 0, data: { file_key: 'file_uploaded' } };
    },
    messageCreate: async (payload) => {
      events.push('send');
      calls.messageCreate.push(payload);
      return { code: 0, data: { message_id: 'om_file' } };
    },
  });
  const feishu = createFeishu(baseConfig(), { client });
  const data = Buffer.from('file-data');

  await feishu.sendFile('oc_private', '/reports/quarterly.pdf', data);
  assert.deepEqual(events, ['upload', 'send']);
  assert.equal(calls.fileCreate[0].data.file_type, 'pdf');
  assert.equal(calls.fileCreate[0].data.file_name, 'quarterly.pdf');
  assert.equal(calls.fileCreate[0].data.file, data);
  assert.equal(calls.fileCreate[0].data.duration, undefined);
  assert.equal(calls.messageCreate[0].data.msg_type, 'file');
  assert.deepEqual(JSON.parse(calls.messageCreate[0].data.content), {
    file_key: 'file_uploaded',
  });

  await assert.rejects(
    () => feishu.sendFile('oc_private', 'empty.txt', Buffer.alloc(0)),
    (error) => error.code === 'feishu_upload_empty',
  );
  await assert.rejects(
    () => feishu.sendFile('oc_private', 'too-large.bin', Buffer.alloc(MAX_OUTGOING_FILE_BYTES + 1)),
    (error) => error.code === 'feishu_upload_too_large',
  );
});

test('sendFile maps document extensions and generic files to compatible upload types', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });
  const cases = [
    ['brief.docx', 'doc'],
    ['budget.xlsx', 'xls'],
    ['deck.pptx', 'ppt'],
    ['archive.bin', 'stream'],
  ];
  for (const [name, expectedType] of cases) {
    await feishu.sendFile('oc_private', name, Buffer.from(name));
    assert.equal(calls.fileCreate.at(-1).data.file_type, expectedType);
    assert.equal(calls.fileCreate.at(-1).data.file_name, name);
    assert.equal(calls.messageCreate.at(-1).data.msg_type, 'file');
  }
});

test('sendFile preserves upload API codes without leaking server messages', async () => {
  const { client, calls } = createClient({
    fileCreate: async () => ({ code: 234006, msg: 'upload-secret' }),
  });
  const feishu = createFeishu(baseConfig(), { client });
  await assert.rejects(
    () => feishu.sendFile('oc_private', 'big.bin', Buffer.from('x')),
    (error) => {
      assert.equal(error.code, 'feishu_api_error');
      assert.equal(error.apiCode, 234006);
      assert.equal(String(error.stack).includes('upload-secret'), false);
      return true;
    },
  );
  assert.equal(calls.messageCreate.length, 0);
});

test('createReply streams with monotonic sequence, coalescing and a throttled serial queue', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const { client, calls } = createClient({
    cardElementContent: async (payload) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.cardElementContent.push(payload);
      await new Promise((resolve) => setTimeout(resolve, 8));
      inFlight -= 1;
      return { code: 0, data: {} };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 20,
    streamBatchChars: 1_000,
  });
  const reply = feishu.createReply('oc_private');

  const first = reply.update('a');
  const second = reply.update('ab');
  const third = reply.update('abc');
  await Promise.all([first, second, third]);

  assert.equal(maxInFlight, 1);
  assert.equal(calls.cardCreate.length, 1);
  const createdCard = JSON.parse(calls.cardCreate[0].data.data);
  assert.equal(calls.cardCreate[0].data.type, 'card_json');
  assert.equal(createdCard.schema, '2.0');
  assert.equal(createdCard.config.update_multi, true);
  assert.equal(createdCard.config.streaming_mode, true);
  assert.equal(createdCard.body.elements[0].tag, 'markdown');
  assert.equal(createdCard.body.elements[0].element_id, 'streaming_md');
  assert.deepEqual(
    calls.cardElementContent.map((call) => call.data.content),
    ['a', 'abc'],
  );
  assert.deepEqual(calls.cardElementContent[0].path, {
    card_id: 'card_1',
    element_id: 'streaming_md',
  });
  assert.equal(calls.cardElementContent[0].data.uuid, 'c_card_1_1');
  assert.deepEqual(
    calls.cardElementContent.map((call) => call.data.sequence),
    [1, 2],
  );
  assert.equal(
    new Set(calls.messageCreate[0].data.content && [calls.messageCreate[0].data.uuid]).size,
    1,
  );

  await reply.finish('abcd');
  assert.equal(calls.cardElementContent.at(-1).data.content, 'abcd');
  assert.equal(calls.cardElementContent.at(-1).data.sequence, 3);
  assert.equal(calls.cardSettings.length, 1);
  assert.deepEqual(calls.cardSettings[0].path, { card_id: 'card_1' });
  assert.equal(calls.cardSettings[0].data.uuid, 's_card_1_4');
  assert.equal(calls.cardSettings[0].data.sequence, 4);
  assert.equal(
    JSON.parse(calls.cardSettings[0].data.settings).config.streaming_mode,
    false,
  );
  assert.equal(calls.messageCreate.length, 1);

  await assert.rejects(
    () => reply.update('later'),
    (error) => error.code === 'feishu_stream_closed',
  );
});

test('createReply shows immediate loading feedback before the first visible token and replaces it in place', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
    loadingFrameIntervalMs: 10_000,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  assert.equal(calls.cardCreate.length, 1);
  assert.equal(calls.messageCreate.length, 1);
  assert.equal(calls.messageCreate[0].data.msg_type, 'interactive');
  const loadingCard = JSON.parse(calls.cardCreate[0].data.data);
  assert.equal(loadingCard.schema, '2.0');
  assert.equal(loadingCard.config.streaming_mode, true);
  assert.equal(loadingCard.body.elements.length, 1);
  assert.equal(loadingCard.body.elements[0].tag, 'markdown');
  assert.equal(loadingCard.body.elements[0].element_id, 'streaming_loading');
  assert.equal(loadingCard.body.elements[0].content, '◐ 正在生成');
  assert.equal(loadingCard.body.elements[0].icon, undefined);

  await reply.update('');
  await reply.update(' \n\t\u200B\uFEFF');
  await reply.update('\u001B[31m \r\n\t\u200B\u001B[0m');
  assert.equal(calls.cardUpdate.length, 0);
  assert.equal(calls.cardElementContent.length, 0);
  assert.equal(calls.messageCreate.length, 1);

  await reply.update(' \n\u200B你');
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.messageCreate.length, 1);
  assert.deepEqual(calls.cardUpdate[0].path, { card_id: 'card_1' });
  assert.equal(calls.cardUpdate[0].data.sequence, 1);
  assert.equal(calls.cardUpdate[0].data.uuid, 'r_card_1_1');
  assert.equal(calls.cardUpdate[0].data.card.type, 'card_json');
  const firstTextCard = JSON.parse(calls.cardUpdate[0].data.card.data);
  assert.equal(firstTextCard.config.streaming_mode, true);
  assert.equal(firstTextCard.body.elements.length, 1);
  assert.equal(firstTextCard.body.elements[0].tag, 'markdown');
  assert.equal(firstTextCard.body.elements[0].element_id, 'streaming_md');
  assert.equal(firstTextCard.body.elements[0].content, ' \n\u200B你');

  await reply.update(' \n\u200B你好');
  assert.equal(calls.cardElementContent.length, 1);
  assert.equal(calls.cardElementContent[0].data.sequence, 2);
  assert.equal(calls.cardElementContent[0].data.uuid, 'c_card_1_2');
  assert.equal(calls.cardElementContent[0].data.content, ' \n\u200B你好');

  await reply.finish(' \n\u200B你好！');
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.cardElementContent.length, 2);
  assert.equal(calls.cardElementContent.at(-1).data.sequence, 3);
  assert.equal(calls.cardElementContent.at(-1).data.content, ' \n\u200B你好！');
  assert.equal(calls.cardSettings.length, 1);
  assert.equal(calls.cardSettings[0].data.sequence, 4);
  assert.equal(calls.messageCreate.length, 1);
});

test('createReply rotates loading ring frames serially and stops them on the first visible token', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  async function tracked(operation) {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await sleep(5);
      return await operation();
    } finally {
      inFlight -= 1;
    }
  }
  const { client, calls } = createClient({
    cardElementContent: async (payload) =>
      tracked(async () => {
        calls.cardElementContent.push(payload);
        return { code: 0, data: {} };
      }),
    cardUpdate: async (payload) =>
      tracked(async () => {
        calls.cardUpdate.push(payload);
        return { code: 0, data: {} };
      }),
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
    loadingFrameIntervalMs: 20,
    loadingAnimationTimeoutMs: 500,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  assert.equal(calls.cardElementContent.length, 0);
  await waitFor(() => calls.cardElementContent.length >= 3);
  const animationCallCount = calls.cardElementContent.length;
  assert.equal(maxInFlight, 1);
  assert.deepEqual(
    calls.cardElementContent.slice(0, 3).map((call) => ({
      element: call.path.element_id,
      content: call.data.content,
      sequence: call.data.sequence,
      uuid: call.data.uuid,
    })),
    [
      {
        element: 'streaming_loading',
        content: '◓ 正在生成',
        sequence: 1,
        uuid: 'l_card_1_1',
      },
      {
        element: 'streaming_loading',
        content: '◑ 正在生成',
        sequence: 2,
        uuid: 'l_card_1_2',
      },
      {
        element: 'streaming_loading',
        content: '◒ 正在生成',
        sequence: 3,
        uuid: 'l_card_1_3',
      },
    ],
  );

  await reply.update('first token');
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(
    calls.cardUpdate[0].data.sequence,
    animationCallCount + 1,
  );
  assert.equal(calls.cardElementContent.length, animationCallCount);
  assert.equal(
    JSON.parse(calls.cardUpdate[0].data.card.data).body.elements[0].element_id,
    'streaming_md',
  );

  await sleep(60);
  assert.equal(calls.cardElementContent.length, animationCallCount);
  assert.equal(calls.messageCreate.length, 1);

  await reply.finish('first token final');
  assert.equal(
    calls.cardElementContent.at(-1).data.sequence,
    animationCallCount + 2,
  );
  assert.equal(
    calls.cardSettings[0].data.sequence,
    animationCallCount + 3,
  );
  assert.equal(maxInFlight, 1);
});

test('createReply stops a timed-out loading frame without blocking the first token', async () => {
  const { client, calls } = createClient({
    cardElementContent: async (payload) => {
      calls.cardElementContent.push(payload);
      if (payload.path.element_id === 'streaming_loading') {
        return new Promise(() => {});
      }
      return { code: 0, data: {} };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    loadingFrameTimeoutMs: 15,
    streamThrottleMs: 0,
    loadingFrameIntervalMs: 10,
    loadingAnimationTimeoutMs: 1_000,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await waitFor(() => calls.cardElementContent.length === 1);
  await sleep(50);
  assert.equal(calls.cardElementContent.length, 1);

  await reply.update('first');
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.cardUpdate[0].data.sequence, 2);
  assert.equal(calls.cardUpdate[0].data.uuid, 'r_card_1_2');
  assert.equal(
    JSON.parse(calls.cardUpdate[0].data.card.data).body.elements[0].content,
    'first',
  );

  await reply.finish('first final');
  assert.equal(calls.cardElementContent.at(-1).data.sequence, 3);
  assert.equal(calls.cardElementContent.at(-1).data.uuid, 'c_card_1_3');
  assert.equal(calls.cardSettings[0].data.sequence, 4);
  assert.equal(calls.messageCreate.length, 1);
});

test('createReply stops loading rotation after a frame API error and keeps the static frame', async () => {
  const { client, calls } = createClient({
    cardElementContent: async (payload) => {
      calls.cardElementContent.push(payload);
      if (payload.path.element_id === 'streaming_loading') {
        return { code: 230099, msg: 'frame-secret' };
      }
      return { code: 0, data: {} };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
    loadingFrameIntervalMs: 10,
    loadingAnimationTimeoutMs: 500,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await waitFor(() => calls.cardElementContent.length === 1);
  await sleep(40);
  assert.equal(calls.cardElementContent.length, 1);

  await reply.update('first');
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.cardUpdate[0].data.sequence, 2);
  assert.equal(calls.cardUpdate[0].data.uuid, 'r_card_1_2');
  assert.equal(calls.messageDelete.length, 0);

  await reply.finish('first final');
  assert.equal(calls.cardElementContent.at(-1).data.sequence, 3);
  assert.equal(calls.cardSettings[0].data.sequence, 4);
  assert.equal(calls.messageCreate.length, 1);
});

test('createReply cancel stops an active loading rotation before recalling', async () => {
  const { client, calls } = createClient({
    cardElementContent: async (payload) => {
      calls.cardElementContent.push(payload);
      await sleep(5);
      return { code: 0, data: {} };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    loadingFrameIntervalMs: 10,
    loadingAnimationTimeoutMs: 500,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await waitFor(() => calls.cardElementContent.length >= 1);
  await reply.cancel();
  const stoppedCount = calls.cardElementContent.length;
  await sleep(50);

  assert.equal(calls.cardElementContent.length, stoppedCount);
  assert.equal(calls.messageDelete.length, 1);
  assert.equal(calls.messageCreate.length, 1);
});

test('createReply cleans up and degrades when the loading animation timeout expires', async () => {
  const { client, calls } = createClient({
    cardElementContent: async (payload) => {
      calls.cardElementContent.push(payload);
      return { code: 230099, msg: 'frame-secret' };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
    loadingFrameIntervalMs: 10,
    loadingAnimationTimeoutMs: 30,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await waitFor(() => calls.messageDelete.length === 1);
  const stoppedCount = calls.cardElementContent.length;
  await sleep(50);

  assert.equal(calls.cardElementContent.length, stoppedCount);
  await reply.update('ignored after timeout');
  assert.equal(calls.cardUpdate.length, 0);
  await reply.finish('late final');
  assert.equal(calls.messageDelete.length, 1);
  assert.equal(calls.cardUpdate.length, 0);
  assert.equal(calls.cardSettings.length, 0);
  assert.deepEqual(
    calls.messageCreate.map((call) => call.data.msg_type),
    ['interactive', 'text'],
  );
  assert.equal(
    JSON.parse(calls.messageCreate[1].data.content).text,
    'late final',
  );
});

test('createReply replaces a loading card with a final answer in one full-card update', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.finish('final answer');

  assert.equal(calls.messageCreate.length, 1);
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.cardElementContent.length, 0);
  assert.equal(calls.cardSettings.length, 1);
  assert.equal(
    JSON.parse(calls.cardUpdate[0].data.card.data).body.elements[0].content,
    'final answer',
  );
});

test('createReply cancel removes loading status and supports full old-message recall', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
  });
  const loadingReply = feishu.createReply('oc_private');

  await loadingReply.start();
  await loadingReply.update(' \n\u200B');
  await loadingReply.cancel();
  assert.equal(calls.messageDelete.length, 1);
  assert.deepEqual(calls.messageDelete[0], {
    path: { message_id: 'om_1' },
  });
  assert.equal(calls.cardUpdate.length, 0);
  assert.equal(calls.cardElementContent.length, 0);
  assert.equal(calls.cardSettings.length, 0);
  assert.equal(calls.messageCreate.length, 1);
  await assert.rejects(
    () => loadingReply.update('late token'),
    (error) => error.code === 'feishu_stream_closed',
  );
  await loadingReply.finish('must not send');
  assert.equal(calls.messageCreate.length, 1);

  const partialReply = feishu.createReply('oc_private');
  await partialReply.start();
  await partialReply.update('partial');
  await partialReply.cancel();
  assert.equal(calls.messageDelete.length, 1);
  assert.equal(calls.cardSettings.length, 1);
  await partialReply.cancel({ recall: true });
  assert.equal(calls.messageDelete.length, 2);
  assert.deepEqual(calls.messageDelete[1], {
    path: { message_id: 'om_2' },
  });
  assert.equal(calls.cardSettings.length, 1);
  assert.equal(calls.messageCreate.length, 2);
});

test('createReply cancel closes a visible streaming card by default and leaves no cursor', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.update('partial answer');
  await reply.cancel();

  assert.equal(calls.messageDelete.length, 0);
  assert.equal(calls.cardSettings.length, 1);
  assert.equal(
    JSON.parse(calls.cardSettings[0].data.settings).config.streaming_mode,
    false,
  );
  assert.equal(calls.messageCreate.length, 1);
  assert.equal(calls.cardElementContent.length, 0);
});

test('createReply cancel waits for an in-flight streaming update and blocks late writes', async () => {
  const contentStarted = Promise.withResolvers();
  const releaseContent = Promise.withResolvers();
  const { client, calls } = createClient({
    cardElementContent: async (payload) => {
      calls.cardElementContent.push(payload);
      if (calls.cardElementContent.length === 1) {
        contentStarted.resolve();
        await releaseContent.promise;
      }
      return { code: 0, data: {} };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.update('a');
  const pendingUpdate = reply.update('ab');
  await contentStarted.promise;
  const cancelling = reply.cancel();
  releaseContent.resolve();
  await Promise.all([pendingUpdate, cancelling]);

  assert.equal(calls.cardElementContent.length, 1);
  assert.equal(calls.cardSettings.length, 1);
  assert.equal(calls.messageDelete.length, 0);
  await reply.cancel();
  assert.equal(calls.cardSettings.length, 1);
  await assert.rejects(
    () => reply.update('abc'),
    (error) => error.code === 'feishu_stream_closed',
  );
  assert.equal(calls.cardElementContent.length, 1);
});

test('createReply empty finish recalls the loading message instead of recording it', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.finish('  \n\u200B');

  assert.equal(calls.messageDelete.length, 1);
  assert.equal(calls.messageCreate.length, 1);
  assert.equal(calls.cardUpdate.length, 0);
  assert.equal(calls.cardSettings.length, 0);
});

test('createReply cleanup falls back to a settled blank card when recall fails', async () => {
  const { client, calls } = createClient({
    messageDelete: async (payload) => {
      calls.messageDelete.push(payload);
      return { code: 230001, msg: 'recall-secret' };
    },
  });
  const feishu = createFeishu(baseConfig(), { client });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.cancel();

  assert.equal(calls.messageDelete.length, 1);
  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.cardUpdate[0].data.sequence, 1);
  assert.equal(calls.cardUpdate[0].data.uuid, 'e_card_1_1');
  const settledCard = JSON.parse(calls.cardUpdate[0].data.card.data);
  assert.equal(settledCard.config.streaming_mode, false);
  assert.deepEqual(settledCard.body.elements, []);
  assert.equal(calls.cardSettings.length, 0);
});

test('createReply recalls a failed loading replacement before plain-text fallback', async () => {
  const { client, calls } = createClient({
    cardUpdate: async (payload) => {
      calls.cardUpdate.push(payload);
      return { code: 10002, msg: 'replace-secret' };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    streamThrottleMs: 0,
  });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.update('partial');
  await reply.finish('final');

  assert.equal(calls.cardUpdate.length, 1);
  assert.equal(calls.messageDelete.length, 1);
  assert.equal(calls.cardElementContent.length, 0);
  assert.equal(calls.cardSettings.length, 0);
  assert.deepEqual(
    calls.messageCreate.map((call) => call.data.msg_type),
    ['interactive', 'text'],
  );
  assert.equal(
    JSON.parse(calls.messageCreate[1].data.content).text,
    'final',
  );
});

test('createReply start failure leaves plain-text completion available', async () => {
  const { client, calls } = createClient({
    cardCreate: async (payload) => {
      calls.cardCreate.push(payload);
      return { code: 230099, msg: 'create-secret' };
    },
  });
  const feishu = createFeishu(baseConfig(), { client });
  const reply = feishu.createReply('oc_private');

  await reply.start();
  await reply.update('partial');
  await reply.finish('final');

  assert.equal(calls.cardCreate.length, 1);
  assert.equal(calls.messageCreate.length, 1);
  assert.equal(calls.messageCreate[0].data.msg_type, 'text');
  assert.equal(
    JSON.parse(calls.messageCreate[0].data.content).text,
    'final',
  );
  assert.equal(calls.messageDelete.length, 0);
});

test('createReply falls back to the final text when streaming cannot start', async () => {
  const { client, calls } = createClient({
    cardCreate: async (payload) => {
      calls.cardCreate.push(payload);
      return { code: 230099, msg: 'card-secret' };
    },
  });
  const feishu = createFeishu(baseConfig(), { client });
  const reply = feishu.createReply('oc_private');

  await reply.update('partial');
  await reply.finish('complete final answer');

  assert.equal(calls.cardCreate.length, 1);
  assert.equal(calls.cardSettings.length, 0);
  assert.equal(calls.messageCreate.length, 1);
  assert.equal(calls.messageCreate[0].data.msg_type, 'text');
  assert.equal(
    JSON.parse(calls.messageCreate[0].data.content).text,
    'complete final answer',
  );
});

test('createReply falls back when an incremental or final card update fails', async () => {
  for (const failAt of [1, 2]) {
    let updateCount = 0;
    const events = [];
    const { client } = createClient({
      messageCreate: async (payload) => {
        events.push(payload.data.msg_type);
        return { code: 0, data: { message_id: `om_${events.length}` } };
      },
      cardElementContent: async () => {
        updateCount += 1;
        if (updateCount >= failAt) {
          return { code: 10002, msg: 'update-secret' };
        }
        return { code: 0, data: {} };
      },
    });
    const feishu = createFeishu(baseConfig(), { client });
    const reply = feishu.createReply('oc_private');

    await reply.update('partial');
    await reply.finish(`full-${failAt}`);
    assert.equal(events.at(-1), 'text');
  }
});

test('createReply sends plain text when finish is called without updates', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client });
  await feishu.createReply('oc_private').finish('short final');

  assert.equal(calls.cardCreate.length, 0);
  assert.equal(calls.messageCreate.length, 1);
  assert.equal(
    JSON.parse(calls.messageCreate[0].data.content).text,
    'short final',
  );
});

test('createReply rolls long streaming output across cards and closes each card', async () => {
  const { client, calls } = createClient();
  const feishu = createFeishu(baseConfig(), { client, streamThrottleMs: 0 });
  const reply = feishu.createReply('oc_private');
  const text = 'line\n'.repeat(12_000);

  await reply.update(text);
  await reply.finish(text);

  assert.ok(calls.cardCreate.length >= 2);
  assert.equal(calls.cardCreate.length, calls.cardSettings.length);
  assert.equal(
    calls.cardElementContent.map((call) => call.data.content).join(''),
    text,
  );
  for (let index = 0; index < calls.cardElementContent.length; index += 1) {
    assert.equal(
      calls.cardElementContent[index].data.sequence,
      1,
      `first write to card ${index}`,
    );
  }
  for (let index = 0; index < calls.cardSettings.length; index += 1) {
    assert.equal(calls.cardSettings[index].data.sequence, 2);
  }
});

test('long plain-text fallback remains ordered and complete', async () => {
  const texts = [];
  const { client } = createClient({
    messageCreate: async (payload) => {
      texts.push(JSON.parse(payload.data.content).text);
      return { code: 0, data: { message_id: `om_${texts.length}` } };
    },
  });
  const feishu = createFeishu(baseConfig(), {
    client,
    timeoutMs: 1_000,
  });
  const reply = feishu.createReply('oc_private');
  const text = 'z'.repeat(7_200);
  await reply.finish(text);

  assert.equal(texts.length, 3);
  assert.equal(texts.join(''), text);
});

test('installed SDK Client emits the exact IM, resource and CardKit request contracts', async () => {
  const captured = [];
  let messageCount = 0;
  let cardCount = 0;
  const fakeHttpInstance = {
    async post(url, body) {
      captured.push({ kind: 'token', url, data: body });
      return { code: 0, tenant_access_token: 'tenant-test-token', expire: 7_200 };
    },
    async request(config) {
      captured.push({ kind: 'request', ...config });
      const url = String(config.url);
      if (url.includes('/resources/')) {
        return {
          data: Readable.from([Buffer.from('resource-bytes')]),
          headers: { 'content-type': 'application/octet-stream' },
        };
      }
      if (url.endsWith('/open-apis/im/v1/files')) {
        return { code: 0, data: { file_key: 'uploaded_file_key' } };
      }
      if (url.endsWith('/open-apis/cardkit/v1/cards')) {
        cardCount += 1;
        return { code: 0, data: { card_id: `card_${cardCount}` } };
      }
      if (url.includes('/cardkit/v1/cards/')) {
        return { code: 0, data: {} };
      }
      if (url.includes('/open-apis/im/v1/messages/')) {
        return { code: 0, data: {} };
      }
      if (url.endsWith('/open-apis/im/v1/messages')) {
        messageCount += 1;
        return { code: 0, data: { message_id: `om_${messageCount}` } };
      }
      throw new Error('unexpected request');
    },
  };
  const client = new larkSdk.Client({
    appId: 'cli_bbbbbbbbbbbbbbbb',
    appSecret: 'fake-http-instance-secret',
    domain: larkSdk.Domain.Feishu,
    httpInstance: fakeHttpInstance,
    logger: SDK_SILENT_LOGGER,
    loggerLevel: larkSdk.LoggerLevel.fatal,
  });
  const feishu = createFeishu(
    {
      appId: 'cli_bbbbbbbbbbbbbbbb',
      appSecret: 'fake-http-instance-secret',
    },
    {
      sdk: larkSdk,
      client,
      streamThrottleMs: 0,
    },
  );

  const fileBytes = Buffer.from('uploaded-buffer');
  await feishu.sendText('oc_private', 'hello');
  await feishu.sendFile('oc_private', 'report.pdf', fileBytes);
  const readable = await feishu.download('om_source', 'file_source', 'file');
  const downloaded = [];
  for await (const chunk of readable) downloaded.push(chunk);
  const reply = feishu.createReply('oc_private');
  await reply.start();
  await reply.update('partial');
  await reply.finish('final');
  const cancelledReply = feishu.createReply('oc_private');
  await cancelledReply.start();
  await cancelledReply.cancel();
  await feishu.sendTextToOpenId('ou_menu_owner', 'reset complete');
  const sdkNonce = 's'.repeat(32);
  const sdkSessionKey = 'sk_' + 'C'.repeat(24);
  const sdkCardMessageId = await feishu.sendSessionCard('oc_private', {
    kind: 'list',
    page: 0,
    hasNext: false,
    title: '最近会话',
    nonce: sdkNonce,
    items: [{
      key: sdkSessionKey,
      title: 'SDK 会话',
      current: true,
      updatedAt: 1_700_000_000_000,
    }],
  });
  await feishu.updateSessionCard(sdkCardMessageId, {
    kind: 'history',
    page: 0,
    hasNext: false,
    title: 'SDK 会话',
    key: sdkSessionKey,
    current: true,
    nonce: sdkNonce,
    items: [{ role: 'user', text: '你好' }],
  });
  const requests = captured.filter((entry) => entry.kind === 'request');
  assert.deepEqual(
    requests.map((entry) => `${entry.method} ${new URL(entry.url).pathname}`),
    [
      'POST /open-apis/im/v1/messages',
      'POST /open-apis/im/v1/files',
      'POST /open-apis/im/v1/messages',
      'GET /open-apis/im/v1/messages/om_source/resources/file_source',
      'POST /open-apis/cardkit/v1/cards',
      'POST /open-apis/im/v1/messages',
      'PUT /open-apis/cardkit/v1/cards/card_1',
      'PUT /open-apis/cardkit/v1/cards/card_1/elements/streaming_md/content',
      'PATCH /open-apis/cardkit/v1/cards/card_1/settings',
      'POST /open-apis/cardkit/v1/cards',
      'POST /open-apis/im/v1/messages',
      'DELETE /open-apis/im/v1/messages/om_4',
      'POST /open-apis/im/v1/messages',
      'POST /open-apis/im/v1/messages',
      'PATCH /open-apis/im/v1/messages/om_6',
    ],
  );
  assert.deepEqual(requests[0].params, { receive_id_type: 'chat_id' });
  assert.equal(requests[0].data.receive_id, 'oc_private');
  assert.equal(requests[0].data.msg_type, 'text');
  assert.deepEqual(JSON.parse(requests[0].data.content), { text: 'hello' });
  assert.match(requests[0].data.uuid, /^[0-9a-f-]{36}$/);

  assert.equal(requests[1].headers['Content-Type'], 'multipart/form-data');
  assert.equal(requests[1].data.file_type, 'pdf');
  assert.equal(requests[1].data.file_name, 'report.pdf');
  assert.equal(requests[1].data.file, fileBytes);
  assert.equal(Buffer.isBuffer(requests[1].data.file), true);

  assert.equal(requests[3].responseType, 'stream');
  assert.deepEqual(requests[3].params, { type: 'file' });
  assert.equal(Buffer.concat(downloaded).toString(), 'resource-bytes');

  const createdCard = JSON.parse(requests[4].data.data);
  assert.equal(requests[4].data.type, 'card_json');
  assert.equal(createdCard.schema, '2.0');
  assert.equal(createdCard.config.streaming_mode, true);
  assert.equal(createdCard.config.streaming_config.print_frequency_ms.android, 70);
  assert.equal(createdCard.body.elements[0].element_id, 'streaming_loading');
  assert.equal(createdCard.body.elements[0].content, '◐ 正在生成');
  assert.equal(createdCard.body.elements[0].icon, undefined);
  assert.deepEqual(requests[5].data.content, JSON.stringify({
    type: 'card',
    data: { card_id: 'card_1' },
  }));

  assert.equal(requests[6].data.card.type, 'card_json');
  assert.equal(requests[6].data.sequence, 1);
  assert.equal(requests[6].data.uuid, 'r_card_1_1');
  const replacedCard = JSON.parse(requests[6].data.card.data);
  assert.equal(replacedCard.body.elements[0].element_id, 'streaming_md');
  assert.equal(replacedCard.body.elements[0].content, 'partial');
  assert.equal(requests[7].data.sequence, 2);
  assert.equal(requests[7].data.content, 'final');
  assert.equal(requests[7].data.uuid, 'c_card_1_2');
  assert.equal(requests[8].data.sequence, 3);
  assert.equal(requests[8].data.uuid, 's_card_1_3');
  assert.deepEqual(JSON.parse(requests[8].data.settings), {
    config: { streaming_mode: false },
  });
  assert.equal(
    JSON.parse(requests[9].data.data).body.elements[0].element_id,
    'streaming_loading',
  );
  assert.deepEqual(requests[12].params, { receive_id_type: 'open_id' });
  assert.equal(requests[12].data.receive_id, 'ou_menu_owner');
  assert.equal(requests[12].data.msg_type, 'text');
  assert.deepEqual(JSON.parse(requests[12].data.content), {
    text: 'reset complete',
  });
  assert.equal(requests[13].data.msg_type, 'interactive');
  const sdkSessionCard = JSON.parse(requests[13].data.content);
  assert.equal(sdkSessionCard.schema, '2.0');
  assert.equal(sdkSessionCard.config.update_multi, true);
  assert.equal(JSON.stringify(sdkSessionCard).includes('"tag":"button"'), true);
  assert.equal(new URL(requests[14].url).pathname, '/open-apis/im/v1/messages/om_6');
  const sdkUpdatedSessionCard = JSON.parse(requests[14].data.content);
  assert.equal(sdkUpdatedSessionCard.schema, '2.0');
  assert.equal(sdkUpdatedSessionCard.config.update_multi, true);
  assert.equal(sdkUpdatedSessionCard.header.title.content, 'SDK 会话');
});

test('installed SDK default HTTP transport serializes Buffer uploads as multipart/form-data', async () => {
  const uploaded = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      if (request.url === '/open-apis/im/v1/files') {
        uploaded.push({
          contentType: request.headers['content-type'],
          body,
        });
      }
      response.setHeader('content-type', 'application/json');
      if (request.url?.includes('tenant_access_token')) {
        response.end(JSON.stringify({
          code: 0,
          tenant_access_token: 'local-token',
          expire: 7_200,
        }));
      } else if (request.url === '/open-apis/im/v1/files') {
        response.end(JSON.stringify({
          code: 0,
          data: { file_key: 'local_file_key' },
        }));
      } else {
        response.end(JSON.stringify({
          code: 0,
          data: { message_id: 'om_local_file' },
        }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const client = new larkSdk.Client({
      appId: 'cli_aaaaaaaaaaaaaaaa',
      appSecret: 'local-http-secret',
      domain: `http://127.0.0.1:${address.port}`,
      logger: SDK_SILENT_LOGGER,
      loggerLevel: larkSdk.LoggerLevel.fatal,
    });
    const feishu = createFeishu(
      {
        appId: 'cli_aaaaaaaaaaaaaaaa',
        appSecret: 'local-http-secret',
      },
      { sdk: larkSdk, client },
    );
    await feishu.sendFile('oc_local', 'report.pdf', Buffer.from('pdf-bytes'));

    assert.equal(uploaded.length, 1);
    assert.match(uploaded[0].contentType, /^multipart\/form-data; boundary=/);
    const multipart = uploaded[0].body.toString('utf8');
    assert.match(multipart, /name="file_type"\r\n\r\npdf/);
    assert.match(multipart, /name="file_name"\r\n\r\nreport\.pdf/);
    assert.match(multipart, /name="file"/);
    assert.match(multipart, /pdf-bytes/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('installed SDK WSClient dispatches private messages, menu events and card actions', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const event = {
    schema: '2.0',
    header: {
      event_type: 'im.message.receive_v1',
      event_id: 'ws_event_1',
      create_time: '1',
      token: 'ws-token',
      app_id: 'cli_cccccccccccccccc',
      tenant_key: 'tenant_key',
    },
    event: {
      sender: {
        sender_id: { open_id: 'ou_ws_owner' },
        sender_type: 'user',
      },
      message: {
        message_id: 'om_ws_message',
        chat_id: 'oc_ws_private',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello over loopback' }),
      },
    },
  };
  const cardEvent = {
    schema: '2.0',
    header: {
      event_type: 'card.action.trigger',
      event_id: 'ws_card_event_0123456789',
      create_time: '3',
      token: 'ws-card-token',
      app_id: 'cli_cccccccccccccccc',
      tenant_key: 'tenant_key',
    },
    event: {
      operator: { open_id: 'ou_ws_owner' },
      action: {
        tag: 'button',
        value: {
          action: 'list',
          page: 1,
          nonce: 'w'.repeat(32),
        },
      },
      context: {
        open_message_id: 'om_ws_card',
        open_chat_id: 'oc_ws_private',
      },
    },
  };

  const menuEvent = {
    schema: '2.0',
    header: {
      event_type: 'application.bot.menu_v6',
      event_id: 'ws_menu_event_0123456789abcdef',
      create_time: '2',
      token: 'ws-menu-token',
      app_id: 'cli_cccccccccccccccc',
      tenant_key: 'tenant_key',
    },
    event: {
      operator: {
        operator_id: {
          open_id: 'ou_ws_owner',
          union_id: 'on_ws_owner',
        },
      },
      event_key: 'new_session',
      timestamp: 1_669_364_459,
    },
  };

  server.on('connection', (socket) => {
    socket.on('message', () => {});
    setTimeout(() => {
      socket.send(encodeWsEventFrame(event, 'ws_message_receive_frame'));
      socket.send(encodeWsEventFrame(menuEvent, 'ws_menu_event_frame'));
      socket.send(encodeWsEventFrame(cardEvent, 'ws_card_action_frame'));
    }, 25);
  });

  const httpInstance = {
    async post() {
      return { code: 0, tenant_access_token: 'local-token', expire: 7_200 };
    },
    async request(config) {
      assert.ok(String(config.url).endsWith('/callback/ws/endpoint'));
      return {
        code: 0,
        msg: 'ok',
        data: {
          URL: `ws://127.0.0.1:${address.port}/?device_id=dev&service_id=svc`,
          ClientConfig: {
            PingInterval: 30,
            ReconnectCount: 1,
            ReconnectInterval: 1,
            ReconnectNonce: 0,
          },
        },
      };
    },
  };
  const client = new larkSdk.Client({
    appId: 'cli_cccccccccccccccc',
    appSecret: 'fake-ws-secret',
    domain: larkSdk.Domain.Feishu,
    httpInstance,
    logger: SDK_SILENT_LOGGER,
    loggerLevel: larkSdk.LoggerLevel.fatal,
  });
  const feishu = createFeishu(
    {
      appId: 'cli_cccccccccccccccc',
      appSecret: 'fake-ws-secret',
    },
    {
      sdk: larkSdk,
      client,
      httpInstance,
      timeoutMs: 1_000,
    },
  );

  let resolveEvent;
  const received = new Promise((resolve) => {
    resolveEvent = resolve;
  });
  let resolveMenu;
  const receivedMenu = new Promise((resolve) => {
    resolveMenu = resolve;
  });
  let resolveCard;
  const receivedCard = new Promise((resolve) => {
    resolveCard = resolve;
  });
  feishu.onSessionAction((action) => {
    resolveCard(action);
  });
  let eventTimeout;
  try {
    await feishu.start(
      (rawEvent) => {
        resolveEvent(rawEvent);
      },
      (rawMenuEvent) => {
        resolveMenu(rawMenuEvent);
      },
    );
    const [raw, menu, cardAction] = await Promise.race([
      Promise.all([received, receivedMenu, receivedCard]),
      new Promise((_, reject) => {
        eventTimeout = setTimeout(
          () => reject(new Error('timed out waiting for loopback events')),
          2_000,
        );
      }),
    ]);
    assert.equal(raw.sender.sender_id.open_id, 'ou_ws_owner');
    assert.equal(raw.message.message_id, 'om_ws_message');
    assert.equal(raw.message.chat_id, 'oc_ws_private');
    assert.equal(menu.event_id, 'ws_menu_event_0123456789abcdef');
    assert.equal(menu.event_type, 'application.bot.menu_v6');
    assert.equal(menu.app_id, 'cli_cccccccccccccccc');
    assert.equal(menu.event_key, 'new_session');
    assert.deepEqual(menu.operator, {
      operator_id: {
        open_id: 'ou_ws_owner',
        union_id: 'on_ws_owner',
      },
    });
    assert.equal(menu.timestamp, 1_669_364_459);
    assert.equal(cardAction.eventId, 'ws_card_event_0123456789');
    assert.equal(cardAction.action, 'list');
    assert.equal(cardAction.page, 1);
    assert.equal(cardAction.openId, 'ou_ws_owner');
    assert.equal(cardAction.chatId, 'oc_ws_private');
    assert.equal(cardAction.messageId, 'om_ws_card');
  } finally {
    clearTimeout(eventTimeout);
    await feishu.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});
