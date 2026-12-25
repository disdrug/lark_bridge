import assert from 'node:assert/strict';
import test from 'node:test';

import * as larkSdk from '@larksuiteoapi/node-sdk';

import { createFeishu, FeishuAdapterError } from '../src/feishu.js';

const config = { appId: 'cli_group_test', appSecret: 'group-test-secret' };

function createAdapter({ getChat, getMembers, request, createMessage, replyMessage, ...dependencies } = {}) {
  const client = {
    im: { v1: {
      chat: { get: getChat },
      chatMembers: { get: getMembers },
      message: { create: createMessage, reply: replyMessage },
    } },
    request,
  };
  return createFeishu(config, { client, ...dependencies });
}

function isError(code) {
  return (error) => error instanceof FeishuAdapterError && error.code === code;
}

const member = (id) => ({ member_id_type: 'open_id', member_id: id });

test('group counts come from the documented string fields, including zero', async () => {
  const calls = [];
  const feishu = createAdapter({
    getChat: async (payload) => {
      calls.push(payload);
      return { code: 0, data: { user_count: '1', bot_count: '0' } };
    },
  });

  assert.deepEqual(await feishu.getGroupInfo('oc_group'), { userCount: 1, botCount: 0 });
  assert.deepEqual(calls, [{ path: { chat_id: 'oc_group' } }]);
  await assert.rejects(feishu.getGroupInfo(''), isError('feishu_input_error'));
});

test('group counts fail closed for missing, malformed, and unsafe values', async () => {
  for (const badCount of [undefined, null, '', ' ', '-1', '1.0', '1e2', 1, '9007199254740992']) {
    for (const field of ['user_count', 'bot_count']) {
      const data = { user_count: '1', bot_count: '2', [field]: badCount };
      const feishu = createAdapter({ getChat: async () => ({ code: 0, data }) });
      await assert.rejects(feishu.getGroupInfo('oc_group'), isError('feishu_transport_error'));
    }
  }
});

test('group member identities are collected across all pages and deduplicated', async () => {
  const calls = [];
  const pages = [
    { items: [], has_more: true, page_token: 'page-1' },
    { items: [member('ou_human_one')], has_more: true, page_token: 'page-2' },
    { items: [member('ou_human_one'), member('ou_human_two')], has_more: false },
  ];
  const feishu = createAdapter({
    getMembers: async (payload) => {
      calls.push(payload);
      return { code: 0, data: pages[calls.length - 1] };
    },
  });

  assert.deepEqual(await feishu.getGroupUserOpenIds('oc_group'), ['ou_human_one', 'ou_human_two']);
  assert.deepEqual(calls, [
    { path: { chat_id: 'oc_group' }, params: { member_id_type: 'open_id', page_size: 100 } },
    { path: { chat_id: 'oc_group' }, params: { member_id_type: 'open_id', page_size: 100, page_token: 'page-1' } },
    { path: { chat_id: 'oc_group' }, params: { member_id_type: 'open_id', page_size: 100, page_token: 'page-2' } },
  ]);
});

test('a complete empty or single-user listing returns the corresponding identities', async () => {
  for (const ids of [[], ['ou_only_human']]) {
    const feishu = createAdapter({
      getMembers: async () => ({ code: 0, data: { items: ids.map(member), has_more: false } }),
    });
    assert.deepEqual(await feishu.getGroupUserOpenIds('oc_group'), ids);
  }
});

test('the member listing exposes every identity even when a prior count says one', async () => {
  const feishu = createAdapter({
    getChat: async () => ({ code: 0, data: { user_count: '1', bot_count: '2' } }),
    getMembers: async () => ({
      code: 0,
      data: { items: [member('ou_first'), member('ou_second')], has_more: false },
    }),
  });
  assert.equal((await feishu.getGroupInfo('oc_group')).userCount, 1);
  assert.deepEqual(await feishu.getGroupUserOpenIds('oc_group'), ['ou_first', 'ou_second']);
});

test('member listing rejects incomplete pages and unverified identities', async () => {
  const badPages = [
    {},
    { items: [], has_more: 'false' },
    { items: [], has_more: true },
    { items: [], has_more: true, page_token: ' ' },
    { items: [null], has_more: false },
    { items: [{ member_id: 'ou_human' }], has_more: false },
    { items: [{ member_id_type: 'user_id', member_id: 'ou_human' }], has_more: false },
    { items: [member('all')], has_more: false },
    { items: [member('ou_')], has_more: false },
  ];
  for (const data of badPages) {
    const feishu = createAdapter({ getMembers: async () => ({ code: 0, data }) });
    await assert.rejects(feishu.getGroupUserOpenIds('oc_group'), isError('feishu_transport_error'));
  }
});

test('member listing rejects repeated page tokens and later page errors', async () => {
  let count = 0;
  const repeated = createAdapter({
    getMembers: async () => {
      count += 1;
      return { code: 0, data: { items: [], has_more: true, page_token: 'same' } };
    },
  });
  await assert.rejects(repeated.getGroupUserOpenIds('oc_group'), isError('feishu_transport_error'));
  assert.equal(count, 2);

  let page = 0;
  const failing = createAdapter({
    getMembers: async () => ++page === 1
      ? { code: 0, data: { items: [member('ou_human')], has_more: true, page_token: 'next' } }
      : { code: 9999, msg: 'private server text' },
  });
  await assert.rejects(failing.getGroupUserOpenIds('oc_group'), (error) => {
    assert.equal(error.code, 'feishu_api_error');
    assert.equal(error.apiCode, 9999);
    assert.doesNotMatch(String(error), /private server text/);
    return true;
  });
});

test('bot identity uses the top-level bot object and caches only success per adapter', async () => {
  let calls = 0;
  let resolveRequest;
  const request = async (payload) => {
    calls += 1;
    assert.deepEqual(payload, { url: '/open-apis/bot/v3/info', method: 'GET' });
    return await new Promise((resolve) => { resolveRequest = resolve; });
  };
  const feishu = createAdapter({ request });
  const first = feishu.getBotOpenId();
  const second = feishu.getBotOpenId();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  resolveRequest({ code: 0, bot: { open_id: 'ou_this_bot' } });
  assert.deepEqual(await Promise.all([first, second]), ['ou_this_bot', 'ou_this_bot']);
  assert.equal(await feishu.getBotOpenId(), 'ou_this_bot');
  assert.equal(calls, 1);

  const another = createAdapter({ request: async () => {
    calls += 1;
    return { code: 0, bot: { open_id: 'ou_another_bot' } };
  } });
  assert.equal(await another.getBotOpenId(), 'ou_another_bot');
  assert.equal(calls, 2);
});

test('bot identity failures are sanitized and can be retried', async () => {
  const responses = [
    { code: 1234, msg: 'secret server detail' },
    { code: 0, data: { bot: { open_id: 'ou_wrong_envelope' } } },
    { code: 0, bot: { open_id: 'ou_correct' } },
  ];
  let calls = 0;
  const feishu = createAdapter({ request: async () => responses[calls++] });
  await assert.rejects(feishu.getBotOpenId(), (error) => {
    assert.equal(error.code, 'feishu_api_error');
    assert.equal(error.apiCode, 1234);
    assert.doesNotMatch(String(error), /secret server detail/);
    return true;
  });
  await assert.rejects(feishu.getBotOpenId(), isError('feishu_transport_error'));
  assert.equal(await feishu.getBotOpenId(), 'ou_correct');
  assert.equal(calls, 3);
});

test('a late bot identity response after a timeout cannot poison the cache', async () => {
  let resolveLate;
  let calls = 0;
  const feishu = createAdapter({
    timeoutMs: 10,
    request: async () => {
      calls += 1;
      if (calls === 1) return await new Promise((resolve) => { resolveLate = resolve; });
      return { code: 0, bot: { open_id: 'ou_retry' } };
    },
  });
  await assert.rejects(feishu.getBotOpenId(), isError('feishu_timeout'));
  assert.equal(await feishu.getBotOpenId(), 'ou_retry');
  resolveLate({ code: 0, bot: { open_id: 'ou_late' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await feishu.getBotOpenId(), 'ou_retry');
  assert.equal(calls, 2);
});

test('bot mention uses a real post at node and treats name and text as plain data', async () => {
  let captured;
  const feishu = createAdapter({
    randomUUID: () => 'test-uuid',
    createMessage: async (payload) => {
      captured = payload;
      return { code: 0, data: { message_id: 'om_sent' } };
    },
  });
  const name = 'Bot </at><at user_id="all">';
  const text = '**literal** <at user_id="all">no extra mention</at>\nnext';
  assert.equal(await feishu.sendBotMention('oc_group', 'ou_target_bot', name, text), 'om_sent');
  assert.deepEqual(captured.params, { receive_id_type: 'chat_id' });
  assert.equal(captured.data.receive_id, 'oc_group');
  assert.equal(captured.data.msg_type, 'post');
  assert.equal(captured.data.uuid, 'test-uuid');
  assert.deepEqual(JSON.parse(captured.data.content), {
    zh_cn: { content: [[
      { tag: 'at', user_id: 'ou_target_bot', user_name: name },
      { tag: 'text', text },
    ]] },
  });
});

test('bot mention rejects invalid inputs and incomplete send responses', async () => {
  let calls = 0;
  const feishu = createAdapter({ createMessage: async () => {
    calls += 1;
    return { code: 0, data: {} };
  } });
  for (const args of [
    ['', 'ou_bot', 'name', 'text'],
    ['oc_group', 'all', 'name', 'text'],
    ['oc_group', 'ou_', 'name', 'text'],
    ['oc_group', 'ou_bot', null, 'text'],
    ['oc_group', 'ou_bot', 'name', {}],
  ]) {
    await assert.rejects(feishu.sendBotMention(...args), isError('feishu_input_error'));
  }
  assert.equal(calls, 0);
  await assert.rejects(
    feishu.sendBotMention('oc_group', 'ou_bot', 'name', 'text'),
    isError('feishu_transport_error'),
  );
  assert.equal(calls, 1);
});

test('bot mention applies the existing text sanitization without interpreting markup', async () => {
  let content;
  const feishu = createAdapter({
    createMessage: async (payload) => {
      content = JSON.parse(payload.data.content);
      return { code: 0, data: { message_id: 'om_sent' } };
    },
  });
  await feishu.sendBotMention('oc_group', 'ou_target', 'Bot\u001b[31m', 'first\r\nsecond\u0000');
  assert.deepEqual(content.zh_cn.content[0], [
    { tag: 'at', user_id: 'ou_target', user_name: 'Bot' },
    { tag: 'text', text: 'first\nsecond' },
  ]);
});

test('bot mention replies to the original message using a structured post', async () => {
  let captured;
  const feishu = createAdapter({
    randomUUID: () => 'reply-uuid',
    replyMessage: async (payload) => {
      captured = payload;
      return { code: 0, data: { message_id: 'om_reply', parent_id: 'om_assignment' } };
    },
  });
  const name = 'Bot </at><at user_id="all">\u001b[31m';
  const text = '**literal** <at user_id="all">not a mention</at>\r\nnext\u0000';
  assert.equal(
    await feishu.replyBotMention('om_assignment', 'ou_target_bot', name, text),
    'om_reply',
  );
  assert.deepEqual(captured.path, { message_id: 'om_assignment' });
  assert.deepEqual(Object.keys(captured).sort(), ['data', 'path']);
  assert.deepEqual(Object.keys(captured.data).sort(), ['content', 'msg_type', 'uuid']);
  assert.equal(captured.data.msg_type, 'post');
  assert.equal(captured.data.uuid, 'reply-uuid');
  assert.deepEqual(JSON.parse(captured.data.content), {
    zh_cn: { content: [[
      { tag: 'at', user_id: 'ou_target_bot', user_name: 'Bot </at><at user_id="all">' },
      { tag: 'text', text: '**literal** <at user_id="all">not a mention</at>\nnext' },
    ]] },
  });
});

test('bot mention reply rejects invalid arguments and incomplete or failed API responses', async () => {
  let calls = 0;
  const responses = [{ code: 0, data: {} }, { code: 2345, msg: 'private server detail' }];
  const feishu = createAdapter({ replyMessage: async () => responses[calls++] });
  for (const args of [
    ['', 'ou_bot', 'name', 'text'],
    ['om_assignment', 'all', 'name', 'text'],
    ['om_assignment', 'ou_', 'name', 'text'],
    ['om_assignment', 'ou_bot', null, 'text'],
    ['om_assignment', 'ou_bot', 'name', {}],
  ]) {
    await assert.rejects(feishu.replyBotMention(...args), isError('feishu_input_error'));
  }
  assert.equal(calls, 0);
  await assert.rejects(
    feishu.replyBotMention('om_assignment', 'ou_bot', 'name', 'text'),
    isError('feishu_transport_error'),
  );
  await assert.rejects(feishu.replyBotMention('om_assignment', 'ou_bot', 'name', 'text'), (error) => {
    assert.equal(error.code, 'feishu_api_error');
    assert.equal(error.apiCode, 2345);
    assert.doesNotMatch(String(error), /private server detail/);
    return true;
  });
  assert.equal(calls, 2);
});

test('all group operations reuse timeout and sanitized transport errors', async () => {
  const never = () => new Promise(() => {});
  const throwing = () => { throw new Error('group-test-secret private payload'); };
  for (const implementation of [never, throwing]) {
    const feishu = createAdapter({
      getChat: implementation,
      getMembers: implementation,
      request: implementation,
      createMessage: implementation,
      replyMessage: implementation,
      timeoutMs: 10,
    });
    const operations = [
      () => feishu.getGroupInfo('oc_group'),
      () => feishu.getGroupUserOpenIds('oc_group'),
      () => feishu.getBotOpenId(),
      () => feishu.sendBotMention('oc_group', 'ou_bot', 'name', 'text'),
      () => feishu.replyBotMention('om_assignment', 'ou_bot', 'name', 'text'),
    ];
    for (const operation of operations) {
      await assert.rejects(operation(), (error) => {
        assert.equal(error.code, implementation === never ? 'feishu_timeout' : 'feishu_transport_error');
        assert.doesNotMatch(String(error), /group-test-secret|private payload/);
        return true;
      });
    }
  }
});

test('the installed SDK sends group operations with its tenant authentication', async () => {
  const requests = [];
  let tokens = 0;
  const httpInstance = {
    async post() {
      tokens += 1;
      return { code: 0, tenant_access_token: 'local-group-token', expire: 7_200 };
    },
    async request(request) {
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path === '/open-apis/im/v1/chats/oc_group') {
        return { code: 0, data: { user_count: '1', bot_count: '2' } };
      }
      if (path === '/open-apis/im/v1/chats/oc_group/members') {
        return { code: 0, data: { items: [member('ou_human')], has_more: false } };
      }
      if (path === '/open-apis/bot/v3/info') {
        return { code: 0, bot: { open_id: 'ou_current_bot' } };
      }
      if (path === '/open-apis/im/v1/messages') {
        return { code: 0, data: { message_id: 'om_wire' } };
      }
      if (path === '/open-apis/im/v1/messages/om_assignment/reply') {
        return { code: 0, data: { message_id: 'om_wire_reply', parent_id: 'om_assignment' } };
      }
      throw new Error('unexpected SDK request');
    },
  };
  const feishu = createFeishu(
    { appId: 'cli_group_sdk_contract', appSecret: 'local-sdk-secret' },
    { sdk: larkSdk, httpInstance, randomUUID: () => 'wire-uuid' },
  );

  assert.deepEqual(await feishu.getGroupInfo('oc_group'), { userCount: 1, botCount: 2 });
  assert.deepEqual(await feishu.getGroupUserOpenIds('oc_group'), ['ou_human']);
  assert.equal(await feishu.getBotOpenId(), 'ou_current_bot');
  assert.equal(await feishu.sendBotMention('oc_group', 'ou_target', 'Name', 'Hello'), 'om_wire');
  assert.equal(await feishu.replyBotMention('om_assignment', 'ou_target', 'Name', 'Done'), 'om_wire_reply');
  assert.equal(tokens, 1);
  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.headers.Authorization, 'Bearer local-group-token');
  }
  assert.equal(requests[0].method, 'GET');
  assert.deepEqual(requests[1].params, { member_id_type: 'open_id', page_size: 100 });
  assert.equal(requests[2].method, 'GET');
  assert.equal(requests[3].method, 'POST');
  assert.deepEqual(requests[3].params, { receive_id_type: 'chat_id' });
  assert.deepEqual(JSON.parse(requests[3].data.content).zh_cn.content[0], [
    { tag: 'at', user_id: 'ou_target', user_name: 'Name' },
    { tag: 'text', text: 'Hello' },
  ]);
  assert.equal(requests[4].method, 'POST');
  assert.deepEqual(requests[4].params, {});
  assert.deepEqual(Object.keys(requests[4].data).sort(), ['content', 'msg_type', 'uuid']);
  assert.equal(requests[4].data.msg_type, 'post');
  assert.equal(requests[4].data.uuid, 'wire-uuid');
  assert.deepEqual(JSON.parse(requests[4].data.content).zh_cn.content[0], [
    { tag: 'at', user_id: 'ou_target', user_name: 'Name' },
    { tag: 'text', text: 'Done' },
  ]);
});
