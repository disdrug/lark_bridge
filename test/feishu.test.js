import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

import * as larkSdk from '@larksuiteoapi/node-sdk';
import { WebSocketServer } from 'ws';

import { createFeishu, FeishuAdapterError } from '../src/feishu.js';
import { MAX_FILE_BYTES } from '../src/files.js';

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

function createClient(overrides = {}) {
  const calls = {
    messageCreate: [],
    messageResourceGet: [],
    fileCreate: [],
    cardCreate: [],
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

  await feishu.sendTextToOpenId('ou_owner', '\u001B[31m会话已重置。\u0000');
  assert.equal(calls.messageCreate.length, 1);
  assert.deepEqual(calls.messageCreate[0].params, {
    receive_id_type: 'open_id',
  });
  assert.equal(calls.messageCreate[0].data.receive_id, 'ou_owner');
  assert.equal(calls.messageCreate[0].data.msg_type, 'text');
  assert.deepEqual(JSON.parse(calls.messageCreate[0].data.content), {
    text: '会话已重置。',
  });
  assert.equal(typeof calls.messageCreate[0].data.uuid, 'string');

  await feishu.sendTextToOpenId('ou_owner', '');
  assert.equal(calls.messageCreate.length, 1);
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
    () => feishu.sendFile('oc_private', 'too-large.bin', Buffer.alloc(MAX_FILE_BYTES + 1)),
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
  await reply.update('partial');
  await reply.finish('final');
  await feishu.sendTextToOpenId('ou_menu_owner', 'reset complete');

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
      'PUT /open-apis/cardkit/v1/cards/card_1/elements/streaming_md/content',
      'PUT /open-apis/cardkit/v1/cards/card_1/elements/streaming_md/content',
      'PATCH /open-apis/cardkit/v1/cards/card_1/settings',
      'POST /open-apis/im/v1/messages',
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
  assert.equal(createdCard.body.elements[0].element_id, 'streaming_md');
  assert.deepEqual(requests[5].data.content, JSON.stringify({
    type: 'card',
    data: { card_id: 'card_1' },
  }));

  assert.deepEqual(requests[6].path, undefined);
  assert.equal(requests[6].data.sequence, 1);
  assert.equal(requests[6].data.content, 'partial');
  assert.equal(requests[6].data.uuid, 'c_card_1_1');
  assert.equal(requests[7].data.sequence, 2);
  assert.equal(requests[7].data.content, 'final');
  assert.equal(requests[7].data.uuid, 'c_card_1_2');
  assert.equal(requests[8].data.sequence, 3);
  assert.equal(requests[8].data.uuid, 's_card_1_3');
  assert.deepEqual(JSON.parse(requests[8].data.settings), {
    config: { streaming_mode: false },
  });
  assert.deepEqual(requests[9].params, { receive_id_type: 'open_id' });
  assert.equal(requests[9].data.receive_id, 'ou_menu_owner');
  assert.equal(requests[9].data.msg_type, 'text');
  assert.deepEqual(JSON.parse(requests[9].data.content), {
    text: 'reset complete',
  });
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

test('installed SDK WSClient dispatches private messages and flattened menu events', async () => {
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
    const [raw, menu] = await Promise.race([
      Promise.all([received, receivedMenu]),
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
  } finally {
    clearTimeout(eventTimeout);
    await feishu.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});
