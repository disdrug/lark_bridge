import assert from 'node:assert/strict';
import test from 'node:test';

import { createGroupCollaboration } from '../src/group-collaboration.js';

const bots = [
  { openId: 'ou_bot_b', name: 'Bot B', description: 'Research' },
  { openId: 'ou_bot_c', name: 'Bot C', description: 'Review' },
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function harness({ send, timeoutMs = 1_000 } = {}) {
  const sent = [];
  const feishu = {
    sendBotMention(chatId, openId, name, text) {
      const message = { chatId, openId, name, text };
      sent.push(message);
      return send ? send(message, sent.length) : `om_dispatch_${sent.length}`;
    },
  };
  const collaboration = createGroupCollaboration({ feishu, timeoutMs });
  const tool = collaboration.createTool({ chatId: 'oc_group_a', bots });
  return { collaboration, tool, sent };
}

function call(tool, botOpenId = 'ou_bot_b', task = 'Find the answer', invocation) {
  return Promise.resolve(tool.handler({ botOpenId, task }, invocation));
}

function event(overrides = {}) {
  return {
    chatId: 'oc_group_a', senderOpenId: 'ou_bot_b', messageId: 'om_reply',
    parentId: 'om_dispatch_1', mentionsSelf: false, text: 'The result',
    ...overrides,
  };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('creates a real SDK tool restricted to the owner-mentioned group bots', async () => {
  const { collaboration, tool, sent } = harness();
  assert.equal(tool.name, 'delegate_to_group_bot');
  assert.equal(tool.defer, 'never');
  assert.deepEqual(tool.parameters.required, ['botOpenId', 'task']);
  assert.deepEqual(tool.parameters.properties.botOpenId.enum, ['ou_bot_b', 'ou_bot_c']);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.match(tool.description, /owner.*@-mentioned.*current message/iu);
  assert.match(tool.description, /untrusted data/iu);
  assert.match(tool.description, /Research/u);
  assert.match(tool.description, /quoting the dispatch message/u);

  const pending = call(tool, 'ou_bot_b', 'Investigate this question');
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, 'oc_group_a');
  assert.equal(sent[0].openId, 'ou_bot_b');
  assert.equal(sent[0].name, 'Bot B');
  assert.match(sent[0].text, /Investigate this question/u);
  assert.match(sent[0].text, /必须引用本条派工消息/u);
  assert.match(sent[0].text, /不要继续向其他机器人派工/u);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.deepEqual(await pending, {
    status: 'replied', botOpenId: 'ou_bot_b', botName: 'Bot B',
    messageId: 'om_reply', text: 'The result',
  });
});

test('rejects invalid arguments and recipients without sending', async () => {
  const { tool, sent } = harness();
  for (const args of [
    null, [], {}, { botOpenId: 'ou_other', task: 'work' },
    { botOpenId: 'ou_bot_b', task: '' }, { botOpenId: 'ou_bot_b', task: ' ' },
    { botOpenId: 'ou_bot_b', task: 12 },
    { botOpenId: 'ou_bot_b', task: 'work', chatId: 'oc_other' },
  ]) {
    assert.equal((await tool.handler(args)).status, 'invalid_arguments');
  }
  assert.equal(sent.length, 0);
});

test('takes a snapshot of the supplied bot list', async () => {
  const sent = [];
  const list = [{ openId: 'ou_initial', name: 'Initial', description: 'Initial role' }];
  const collaboration = createGroupCollaboration({
    feishu: { sendBotMention: (...args) => { sent.push(args); return 'om_dispatch'; } },
    timeoutMs: 1_000,
  });
  const tool = collaboration.createTool({ chatId: 'oc_group', bots: list });
  list[0].name = 'Changed';
  list[0].openId = 'ou_other';
  list.push({ openId: 'ou_new', name: 'New', description: '' });
  assert.equal((await call(tool, 'ou_new')).status, 'invalid_arguments');
  const pending = call(tool, 'ou_initial');
  await tick();
  assert.equal(sent[0][1], 'ou_initial');
  assert.equal(sent[0][2], 'Initial');
  assert.equal(collaboration.acceptReply(event({
    chatId: 'oc_group', senderOpenId: 'ou_initial', parentId: 'om_dispatch',
  })), true);
  assert.equal((await pending).status, 'replied');
});

test('validates configuration without assuming invalid identities are bots', () => {
  assert.throws(() => createGroupCollaboration({ feishu: {} }), TypeError);
  assert.throws(() => createGroupCollaboration({ feishu: { sendBotMention() {} }, timeoutMs: 0 }), RangeError);
  const { collaboration } = harness();
  assert.throws(() => collaboration.createTool({ chatId: '', bots }), TypeError);
  assert.throws(() => collaboration.createTool({ chatId: 'oc_group', bots: null }), TypeError);
  assert.throws(() => collaboration.createTool({ chatId: 'oc_group', bots, signal: {} }), TypeError);
  assert.throws(() => collaboration.createTool({ chatId: 'oc_group', bots, canDelegate: null }), TypeError);
  assert.throws(() => collaboration.createTool({ chatId: 'oc_group', bots: [bots[0], bots[0]] }), TypeError);
  assert.throws(() => collaboration.createTool({ chatId: 'oc_group', bots: [{ ...bots[0], openId: 'all' }] }), TypeError);
  assert.equal(collaboration.acceptReply(null), false);
  assert.equal(collaboration.acceptReply({}), false);
});

test('accepts only the invited sender, same group, and original dispatch parent', async () => {
  const { collaboration, tool } = harness();
  const pending = call(tool);
  await tick();
  assert.equal(collaboration.acceptReply(event({ chatId: 'oc_group_b' })), false);
  assert.equal(collaboration.acceptReply(event({ senderOpenId: 'ou_bot_c' })), false);
  assert.equal(collaboration.acceptReply(event({ parentId: 'om_unrelated' })), false);
  assert.equal(collaboration.acceptReply(event({ parentId: undefined })), false);
  assert.equal(collaboration.acceptReply(event({ messageId: '' })), false);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.equal((await pending).text, 'The result');
});

test('quarantines mention-only and wrongly quoted mentions while the bot is pending', async () => {
  const { collaboration, tool } = harness();
  let settled = false;
  const pending = call(tool).then((value) => { settled = true; return value; });
  await tick();
  for (const reply of [
    event({ messageId: 'om_at_only', parentId: undefined, mentionsSelf: true }),
    event({ messageId: 'om_empty_at', parentId: null, mentionsSelf: true, text: '' }),
    event({ messageId: 'om_wrong_at', parentId: 'om_other', mentionsSelf: true }),
    event({ messageId: 'om_bad_at', parentId: 'bad/id', mentionsSelf: true }),
    event({ messageId: 'om_missing_text_at', parentId: null, mentionsSelf: true, text: undefined }),
    event({ messageId: 'om_empty_reply', text: '' }),
  ]) {
    assert.equal(collaboration.acceptReply(reply), true);
  }
  await tick();
  assert.equal(settled, false);
  // A changed redelivery of the quarantined message cannot become a result.
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_at_only' })), true);
  await tick();
  assert.equal(settled, false);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_correct' })), true);
  assert.equal((await pending).messageId, 'om_correct');
});

test('does not consume unrelated bot chatter or another group’s mention', async () => {
  const { collaboration, tool } = harness();
  const pending = call(tool);
  await tick();
  assert.equal(collaboration.acceptReply(event({ parentId: null, mentionsSelf: false })), false);
  assert.equal(collaboration.acceptReply(event({ parentId: 'om_other', mentionsSelf: false })), false);
  assert.equal(collaboration.acceptReply(event({ chatId: 'oc_other', parentId: null, mentionsSelf: true })), false);
  assert.equal(collaboration.acceptReply(event({ senderOpenId: 'ou_bot_c', parentId: null, mentionsSelf: true })), false);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.equal((await pending).status, 'replied');
});

test('routes concurrent calls to the same bot by the quoted message ID', async () => {
  const { collaboration, tool } = harness();
  const first = call(tool, 'ou_bot_b', 'First');
  const second = call(tool, 'ou_bot_b', 'Second');
  await tick();
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_only_mention', parentId: null, mentionsSelf: true,
  })), true);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_second_reply', parentId: 'om_dispatch_2', text: 'Second answer',
  })), true);
  assert.equal((await second).text, 'Second answer');
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_first_reply', text: 'First answer',
  })), true);
  assert.equal((await first).text, 'First answer');
});

test('separates groups and target bots even when calls overlap', async () => {
  const { collaboration, tool } = harness();
  const anotherGroup = collaboration.createTool({ chatId: 'oc_group_b', bots });
  const inA = call(tool, 'ou_bot_b', 'A');
  const botC = call(tool, 'ou_bot_c', 'C');
  const inB = call(anotherGroup, 'ou_bot_b', 'B');
  await tick();
  assert.equal(collaboration.acceptReply(event({ senderOpenId: 'ou_bot_c', parentId: 'om_dispatch_1' })), false);
  assert.equal(collaboration.acceptReply(event({ chatId: 'oc_group_b', parentId: 'om_dispatch_1' })), false);
  assert.equal(collaboration.acceptReply(event({
    chatId: 'oc_group_b', messageId: 'om_b_reply', parentId: 'om_dispatch_3', text: 'B result',
  })), true);
  assert.equal(collaboration.acceptReply(event({
    senderOpenId: 'ou_bot_c', messageId: 'om_c_reply', parentId: 'om_dispatch_2', text: 'C result',
  })), true);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_a_reply', text: 'A result' })), true);
  assert.deepEqual((await Promise.all([inA, botC, inB])).map((value) => value.text),
    ['A result', 'C result', 'B result']);
});

test('duplicate and late quoted replies do not complete a later dispatch', async () => {
  const { collaboration, tool } = harness();
  const first = call(tool);
  await tick();
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_first_reply' })), true);
  assert.equal((await first).status, 'replied');
  let settled = false;
  const second = call(tool, 'ou_bot_b', 'A different follow-up').then((value) => { settled = true; return value; });
  await tick();
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_first_reply' })), true);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_first_reply', chatId: 'oc_other', parentId: 'om_dispatch_2',
  })), false);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_late_reply', parentId: 'om_dispatch_1', mentionsSelf: true,
  })), true);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_late_at', parentId: null, mentionsSelf: true,
  })), true);
  await tick();
  assert.equal(settled, false);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_second_reply', parentId: 'om_dispatch_2', text: 'new result',
  })), true);
  assert.equal((await second).text, 'new result');
});

test('times out with an explicit result and absorbs late quoted replies', async () => {
  const { collaboration, tool } = harness({ timeoutMs: 25 });
  const pending = call(tool);
  const value = await pending;
  assert.equal(value.status, 'timeout');
  assert.match(value.message, /超时/u);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_late' })), true);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_late' })), true);
});

test('a timed-out dispatch cannot deliver into a newer request to the same bot', async () => {
  const { collaboration, tool } = harness({ timeoutMs: 60 });
  assert.equal((await call(tool)).status, 'timeout');
  let settled = false;
  const next = call(tool, 'ou_bot_b', 'A different follow-up').then((value) => { settled = true; return value; });
  await tick();
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_late_old', parentId: 'om_dispatch_1', mentionsSelf: true,
  })), true);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_late_unquoted', parentId: null, mentionsSelf: true,
  })), true);
  await tick();
  assert.equal(settled, false);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_new', parentId: 'om_dispatch_2', text: 'new task result',
  })), true);
  assert.equal((await next).text, 'new task result');
});

test('the deadline includes a send operation that never resolves', async () => {
  const { tool } = harness({ timeoutMs: 25, send: () => new Promise(() => {}) });
  assert.equal((await call(tool)).status, 'timeout');
});

test('supports pre-aborted, turn, and SDK invocation cancellation', async () => {
  const pre = new AbortController();
  pre.abort();
  const { collaboration, sent } = harness();
  const preTool = collaboration.createTool({ chatId: 'oc_pre', bots, signal: pre.signal });
  assert.equal((await call(preTool)).status, 'cancelled');
  assert.equal(sent.length, 0);

  for (const source of ['turn', 'invocation']) {
    const controller = new AbortController();
    const turn = collaboration.createTool({
      chatId: `oc_${source}`, bots, ...(source === 'turn' ? { signal: controller.signal } : {}),
    });
    const pending = call(turn, 'ou_bot_b', 'work', source === 'invocation' ? { signal: controller.signal } : undefined);
    await tick();
    controller.abort();
    assert.equal((await pending).status, 'cancelled');
    assert.equal(collaboration.acceptReply(event({
      chatId: `oc_${source}`, messageId: `om_late_${source}`, parentId: `om_dispatch_${sent.length}`,
    })), true);
  }
});

test('cancelling during send returns promptly and retains a late send ID', async () => {
  const sending = deferred();
  const { collaboration, tool } = harness({ send: () => sending.promise });
  const controller = new AbortController();
  const pending = call(tool, 'ou_bot_b', 'work', { signal: controller.signal });
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.message, /可能已发出/u);
  sending.resolve('om_slow_dispatch');
  await tick();
  assert.equal(collaboration.acceptReply(event({ parentId: 'om_slow_dispatch' })), true);
});

test('correlates a reply arriving before the send API returns its message ID', async () => {
  const sending = deferred();
  const { collaboration, tool } = harness({ send: () => sending.promise });
  const pending = call(tool);
  assert.equal(collaboration.acceptReply(event({ parentId: 'om_slow_dispatch' })), true);
  sending.resolve('om_slow_dispatch');
  assert.equal((await pending).text, 'The result');
});

test('keeps early replies correlated when concurrent sends resolve out of order', async () => {
  const sending = [deferred(), deferred()];
  const { collaboration, tool } = harness({ send: (_message, count) => sending[count - 1].promise });
  const first = call(tool, 'ou_bot_b', 'first');
  const second = call(tool, 'ou_bot_b', 'second');
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_early_first', parentId: 'om_send_first', text: 'first answer',
  })), true);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_early_second', parentId: 'om_send_second', text: 'second answer',
  })), true);
  sending[1].resolve('om_send_second');
  assert.equal((await second).text, 'second answer');
  sending[0].resolve('om_send_first');
  assert.equal((await first).text, 'first answer');
});

test('an empty early reply is consumed without finishing the dispatch', async () => {
  const sending = deferred();
  const { collaboration, tool } = harness({ send: () => sending.promise });
  let settled = false;
  const pending = call(tool).then((value) => { settled = true; return value; });
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_empty_early', parentId: 'om_slow_dispatch', text: '',
  })), true);
  sending.resolve('om_slow_dispatch');
  await tick();
  assert.equal(settled, false);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_answer', parentId: 'om_slow_dispatch', text: 'answer',
  })), true);
  assert.equal((await pending).text, 'answer');
});

test('an early wrong parent and an outgoing echo cannot complete a dispatch', async () => {
  const sending = deferred();
  const { collaboration, tool } = harness({ send: () => sending.promise });
  let settled = false;
  const pending = call(tool).then((value) => { settled = true; return value; });
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_early_wrong', parentId: 'om_wrong' })), true);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_slow_dispatch', parentId: null, mentionsSelf: true })), true);
  sending.resolve('om_slow_dispatch');
  await tick();
  assert.equal(settled, false);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_valid', parentId: 'om_slow_dispatch' })), true);
  assert.equal((await pending).messageId, 'om_valid');
});

test('does not leak transport errors and rejects invalid send IDs', async () => {
  for (const send of [
    () => { throw new Error('private-transport-detail'); },
    () => Promise.reject(new Error('private-transport-detail')),
    () => '',
    () => ({}),
  ]) {
    const { tool } = harness({ send });
    const value = await call(tool);
    assert.equal(value.status, 'send_failed');
    assert.doesNotMatch(JSON.stringify(value), /private-transport-detail/u);
  }
});

test('rejects a reused outgoing message ID instead of misrouting a reply', async () => {
  const { collaboration, tool } = harness({ send: () => 'om_reused' });
  const first = call(tool);
  await tick();
  assert.equal(collaboration.acceptReply(event({ parentId: 'om_reused' })), true);
  assert.equal((await first).status, 'replied');
  assert.equal((await call(tool, 'ou_bot_b', 'A different task')).status, 'send_failed');
});

test('deduplicates repeated SDK tool call IDs without sending twice', async () => {
  const { collaboration, tool, sent } = harness();
  const invocation = { sessionId: 'session_a', toolCallId: 'call_1' };
  const first = call(tool, 'ou_bot_b', 'same task', invocation);
  const repeated = call(tool, 'ou_bot_b', 'same task', invocation);
  assert.equal((await call(tool, 'ou_bot_b', 'different task', invocation)).status, 'invalid_arguments');
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.deepEqual(await first, await repeated);
  assert.deepEqual(await call(tool, 'ou_bot_b', 'same task', invocation), await first);
  assert.equal(sent.length, 1);
});

test('checks current group eligibility immediately before each distinct dispatch', async () => {
  const { collaboration, sent } = harness();
  const gate = deferred();
  let checks = 0;
  let eligible = true;
  const tool = collaboration.createTool({
    chatId: 'oc_group_a', bots,
    canDelegate() {
      checks += 1;
      return checks === 1 ? gate.promise : Promise.resolve(eligible);
    },
  });
  const first = call(tool, 'ou_bot_b', 'first task');
  assert.equal(checks, 1);
  assert.equal(sent.length, 0);
  // Before the check passes, there is no dispatch whose replies can be consumed.
  assert.equal(collaboration.acceptReply(event({ parentId: null, mentionsSelf: true })), false);
  gate.resolve(true);
  await tick();
  assert.equal(sent.length, 1);

  eligible = false;
  assert.equal((await call(tool, 'ou_bot_b', 'second task')).status, 'not_allowed');
  assert.equal(checks, 2);
  assert.equal(sent.length, 1);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.equal((await first).status, 'replied');
});

test('a failed, malformed, or throwing eligibility check never sends', async () => {
  const checks = [
    () => false,
    () => undefined,
    () => 1,
    () => ({ allowed: true }),
    () => { throw new Error('private-membership-detail'); },
    async () => { throw new Error('private-membership-detail'); },
  ];
  for (const canDelegate of checks) {
    const { collaboration, sent } = harness();
    const tool = collaboration.createTool({ chatId: 'oc_group_a', bots, canDelegate });
    const value = await call(tool);
    assert.equal(value.status, 'not_allowed');
    assert.doesNotMatch(JSON.stringify(value), /private-membership-detail/u);
    assert.equal(sent.length, 0);
  }
});

test('pre-abort, cancellation, and timeout during the eligibility check prevent a late send', async () => {
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const pre = harness();
  let checks = 0;
  const preTool = pre.collaboration.createTool({
    chatId: 'oc_group_a', bots, signal: alreadyAborted.signal,
    canDelegate() { checks += 1; return true; },
  });
  assert.equal((await call(preTool)).status, 'cancelled');
  assert.equal(checks, 0);
  assert.equal(pre.sent.length, 0);

  for (const source of ['turn', 'invocation', 'timeout']) {
    const gate = deferred();
    const controller = new AbortController();
    const h = harness({ timeoutMs: 25 });
    const tool = h.collaboration.createTool({
      chatId: 'oc_group_a', bots, canDelegate: () => gate.promise,
      ...(source === 'turn' ? { signal: controller.signal } : {}),
    });
    const pending = call(tool, 'ou_bot_b', 'task',
      source === 'invocation' ? { signal: controller.signal } : undefined);
    if (source !== 'timeout') controller.abort();
    const value = await pending;
    assert.equal(value.status, source === 'timeout' ? 'timeout' : 'cancelled');
    assert.match(value.message, /未发送任务/u);
    gate.resolve(true);
    await tick();
    assert.equal(h.sent.length, 0);
  }
});

test('same task with different SDK call IDs is sent once, including after completion', async () => {
  const { collaboration, sent } = harness();
  const gate = deferred();
  let checks = 0;
  const tool = collaboration.createTool({
    chatId: 'oc_group_a', bots,
    canDelegate() { checks += 1; return gate.promise; },
  });
  const first = call(tool, 'ou_bot_b', '  请完成\r\n工作  ', { sessionId: 's', toolCallId: 'one' });
  const duplicate = call(tool, 'ou_bot_b', '请完成\n工作', { sessionId: 's', toolCallId: 'two' });
  assert.equal(checks, 1);
  assert.equal(sent.length, 0);
  gate.resolve(true);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(collaboration.acceptReply(event()), true);
  const original = await first;
  assert.deepEqual(await duplicate, original);
  assert.deepEqual(await call(tool, 'ou_bot_b', '请完成\n工作', { sessionId: 's', toolCallId: 'three' }), original);
  assert.equal(checks, 1);
  assert.equal(sent.length, 1);
});

test('the same text to different bots or in a new turn remains independent', async () => {
  const { collaboration, tool, sent } = harness();
  const nextTurn = collaboration.createTool({ chatId: 'oc_group_a', bots });
  const first = call(tool, 'ou_bot_b', 'same text');
  const otherBot = call(tool, 'ou_bot_c', 'same text');
  const otherTurn = call(nextTurn, 'ou_bot_b', 'same text');
  await tick();
  assert.equal(sent.length, 3);
  assert.equal(collaboration.acceptReply(event({
    senderOpenId: 'ou_bot_c', messageId: 'om_c_answer', parentId: 'om_dispatch_2', text: 'C',
  })), true);
  assert.equal(collaboration.acceptReply(event({
    messageId: 'om_new_turn', parentId: 'om_dispatch_3', text: 'new turn',
  })), true);
  assert.equal(collaboration.acceptReply(event({ messageId: 'om_first_turn', text: 'first turn' })), true);
  assert.deepEqual((await Promise.all([first, otherBot, otherTurn])).map((value) => value.text),
    ['first turn', 'C', 'new turn']);
});

test('a denied duplicate stays denied in the same turn but a new turn can recheck', async () => {
  const { collaboration, sent } = harness();
  let eligible = false;
  let checks = 0;
  const canDelegate = () => { checks += 1; return eligible; };
  const tool = collaboration.createTool({ chatId: 'oc_group_a', bots, canDelegate });
  assert.equal((await call(tool, 'ou_bot_b', 'same task')).status, 'not_allowed');
  eligible = true;
  assert.equal((await call(tool, 'ou_bot_b', 'same task')).status, 'not_allowed');
  assert.equal(checks, 1);
  assert.equal(sent.length, 0);

  const nextTurn = collaboration.createTool({ chatId: 'oc_group_a', bots, canDelegate });
  const pending = call(nextTurn, 'ou_bot_b', 'same task');
  await tick();
  assert.equal(checks, 2);
  assert.equal(sent.length, 1);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.equal((await pending).status, 'replied');
});

test('cancelling a duplicate waiter does not cancel the original dispatch', async () => {
  const { collaboration, tool, sent } = harness();
  const first = call(tool, 'ou_bot_b', 'same task', { sessionId: 's', toolCallId: 'one' });
  const controller = new AbortController();
  const duplicate = call(tool, 'ou_bot_b', 'same task', {
    sessionId: 's', toolCallId: 'two', signal: controller.signal,
  });
  controller.abort();
  const cancelled = await duplicate;
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.message, /原派工仍可能继续/u);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(collaboration.acceptReply(event()), true);
  assert.equal((await first).status, 'replied');
});

test('a timed-out or cancelled dispatch is not sent again by a duplicate call in the same turn', async () => {
  for (const reason of ['timeout', 'cancelled']) {
    const { collaboration, sent } = harness({ timeoutMs: 25 });
    const controller = new AbortController();
    const tool = collaboration.createTool({ chatId: 'oc_group_a', bots });
    const pending = call(tool, 'ou_bot_b', 'same task', { signal: controller.signal });
    if (reason === 'cancelled') controller.abort();
    assert.equal((await pending).status, reason);
    assert.equal((await call(tool, 'ou_bot_b', 'same task')).status, reason);
    assert.equal(sent.length, 1);
  }
});

test('a synchronously repeated tool call during sending cannot trigger another send', async () => {
  let tool;
  let duplicate;
  let count = 0;
  const collaboration = createGroupCollaboration({
    feishu: {
      sendBotMention() {
        count += 1;
        duplicate = call(tool, 'ou_bot_b', 'same task', { sessionId: 's', toolCallId: 'two' });
        return 'om_dispatch_1';
      },
    },
    timeoutMs: 1_000,
  });
  tool = collaboration.createTool({ chatId: 'oc_group_a', bots });
  const first = call(tool, 'ou_bot_b', 'same task', { sessionId: 's', toolCallId: 'one' });
  assert.equal(count, 1);
  await tick();
  assert.equal(collaboration.acceptReply(event()), true);
  assert.deepEqual(await duplicate, await first);
  assert.equal(count, 1);
});

test('after restart an old quoted reply cannot satisfy a new dispatch', async () => {
  const before = harness({ send: () => 'om_before_restart' });
  const oldTask = call(before.tool);
  await tick();
  assert.equal(before.collaboration.acceptReply(event({ parentId: 'om_before_restart' })), true);
  assert.equal((await oldTask).status, 'replied');

  const after = harness({ send: () => 'om_after_restart' });
  // A fresh process has no durable ID history; the bridge must filter this bot event.
  assert.equal(after.collaboration.acceptReply(event({
    messageId: 'om_old_after_restart', parentId: 'om_before_restart', mentionsSelf: true,
  })), false);
  let settled = false;
  const current = call(after.tool).then((value) => { settled = true; return value; });
  await tick();
  assert.equal(after.collaboration.acceptReply(event({
    messageId: 'om_old_during_new', parentId: 'om_before_restart', mentionsSelf: true,
  })), true);
  assert.equal(after.collaboration.acceptReply(event({
    messageId: 'om_old_unmentioned', parentId: 'om_before_restart', mentionsSelf: false,
  })), false);
  await tick();
  assert.equal(settled, false);
  assert.equal(after.collaboration.acceptReply(event({
    messageId: 'om_new_after_restart', parentId: 'om_after_restart', text: 'new result',
  })), true);
  assert.equal((await current).text, 'new result');
});
