import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';

import {
  createSessionActionController,
  MAX_SESSION_CARD_BYTES,
  parseSessionCardAction,
  renderSessionCard,
  SessionCardError,
} from '../src/session-cards.js';

const NONCE = 'n'.repeat(32);
const KEY_A = `sk_${'A'.repeat(24)}`;
const KEY_B = `sk_${'B'.repeat(24)}`;

function walk(value, visitor) {
  if (Array.isArray(value)) {
    for (const entry of value) walk(entry, visitor);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  visitor(value);
  for (const entry of Object.values(value)) walk(entry, visitor);
}

function buttons(card) {
  const found = [];
  walk(card, (node) => {
    if (node.tag !== 'button') return;
    found.push({
      label: node.text?.content,
      value: node.behaviors?.find((behavior) => behavior.type === 'callback')?.value,
      type: node.type,
    });
  });
  return found;
}

function cardText(card) {
  const parts = [];
  walk(card, (node) => {
    if (node.tag === 'plain_text' && typeof node.content === 'string') {
      parts.push(node.content);
    }
  });
  return parts.join('\n');
}

function actionEvent(value, overrides = {}) {
  return {
    event_type: 'card.action.trigger',
    event_id: 'evt_card_0123456789',
    operator: { open_id: 'ou_owner' },
    action: { tag: 'button', value },
    context: {
      open_message_id: 'om_card_0123456789',
      open_chat_id: 'oc_card_0123456789',
    },
    ...overrides,
  };
}

test('renders a card 2.0 list with safe plain text, opaque keys and pagination actions', () => {
  const title = '# 标题 <at id=all></at> [链接](https://example.invalid) \u001B[31m红色';
  const card = renderSessionCard({
    kind: 'list',
    page: 0,
    hasNext: true,
    title: '最近会话',
    nonce: NONCE,
    items: [
      {
        key: KEY_A,
        title,
        current: true,
        updatedAt: 1_700_000_000_000,
      },
      {
        key: KEY_B,
        title: '第二个会话',
        current: false,
        updatedAt: 1_700_000_060_000,
      },
    ],
  });

  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.config.enable_forward, false);
  assert.equal(card.config.enable_forward_interaction, false);
  assert.ok(Buffer.byteLength(JSON.stringify(card), 'utf8') <= MAX_SESSION_CARD_BYTES);

  let hasRichText = false;
  walk(card, (node) => {
    if (node.tag === 'markdown' || node.tag === 'lark_md') hasRichText = true;
  });
  assert.equal(hasRichText, false);

  const text = cardText(card);
  assert.ok(text.includes('# 标题 <at id=all></at> [链接](https://example.invalid) 红色'));
  assert.equal(text.includes('\u001B'), false);
  assert.ok(text.includes('当前会话'));
  assert.ok(text.includes('2023-11-14 22:13 UTC'));

  const renderedButtons = buttons(card);
  assert.deepEqual(
    renderedButtons.map((item) => item.label),
    ['对话记录', '对话记录', '继续对话', '下一页'],
  );
  assert.deepEqual(renderedButtons[0].value, {
    action: 'history',
    page: 0,
    nonce: NONCE,
    key: KEY_A,
  });
  assert.deepEqual(renderedButtons[1].value, {
    action: 'history',
    page: 0,
    nonce: NONCE,
    key: KEY_B,
  });
  assert.deepEqual(renderedButtons[2].value, {
    action: 'resume',
    page: 0,
    nonce: NONCE,
    key: KEY_B,
  });
  assert.deepEqual(renderedButtons[3].value, {
    action: 'list',
    page: 1,
    nonce: NONCE,
  });

  for (const item of renderedButtons) {
    assert.deepEqual(
      Object.keys(item.value).filter((name) =>
        ['action', 'key', 'page', 'nonce'].includes(name),
      ).length,
      Object.keys(item.value).length,
    );
    assert.equal(Object.hasOwn(item.value, 'sessionId'), false);
    assert.equal(Object.hasOwn(item.value, 'openId'), false);
    assert.equal(Object.hasOwn(item.value, 'chatId'), false);
    assert.equal(Object.hasOwn(item.value, 'messageId'), false);
  }
});

test('renders history paging and resume controls on the original card model', () => {
  const card = renderSessionCard({
    kind: 'history',
    page: 1,
    hasNext: true,
    items: [
      { role: 'user', text: '**不是粗体** <at id=all></at>' },
      { role: 'assistant', text: '回答' },
    ],
    title: '会话标题',
    key: KEY_A,
    current: false,
    nonce: NONCE,
  });

  assert.equal(card.header.title.tag, 'plain_text');
  assert.equal(card.header.title.content, '会话标题');
  const text = cardText(card);
  assert.ok(text.includes('你\n**不是粗体** <at id=all></at>'));
  assert.ok(text.includes('助手\n回答'));

  const renderedButtons = buttons(card);
  assert.deepEqual(
    renderedButtons.map((item) => item.label),
    ['上一页', '下一页', '返回列表', '继续对话'],
  );
  assert.deepEqual(renderedButtons[0].value, {
    action: 'history',
    page: 0,
    nonce: NONCE,
    key: KEY_A,
  });
  assert.deepEqual(renderedButtons[1].value, {
    action: 'history',
    page: 2,
    nonce: NONCE,
    key: KEY_A,
  });
  assert.deepEqual(renderedButtons[2].value, {
    action: 'list',
    page: 0,
    nonce: NONCE,
  });
  assert.deepEqual(renderedButtons[3].value, {
    action: 'resume',
    page: 0,
    nonce: NONCE,
    key: KEY_A,
  });

  const currentCard = renderSessionCard({
    kind: 'history',
    page: 0,
    hasNext: false,
    items: [],
    title: '当前',
    key: KEY_A,
    current: true,
    nonce: NONCE,
  });
  assert.deepEqual(
    buttons(currentCard).map((item) => item.label),
    ['返回列表'],
  );
});

test('keeps oversized history and list content under 30 KB with a visible truncation notice', () => {
  const longText = `${'长消息🙂"\\\n'.repeat(2_000)}`;
  const historyCard = renderSessionCard({
    kind: 'history',
    page: 0,
    hasNext: true,
    items: Array.from({ length: 6 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: longText,
    })),
    title: '超长会话',
    key: KEY_A,
    current: false,
    nonce: NONCE,
  });

  assert.ok(Buffer.byteLength(JSON.stringify(historyCard), 'utf8') <= MAX_SESSION_CARD_BYTES);
  assert.ok(cardText(historyCard).includes('已按飞书卡片大小限制截断'));
  assert.doesNotMatch(cardText(historyCard), /\uFFFD/u);
  assert.equal(buttons(historyCard).some((item) => item.label === '下一页'), true);

  const listCard = renderSessionCard({
    kind: 'list',
    page: 0,
    hasNext: false,
    items: Array.from({ length: 80 }, (_, index) => ({
      key: `sk_${String(index).padStart(24, 'A')}`,
      title: `${'长标题'.repeat(80)}${index}`,
      current: index === 0,
      updatedAt: 1_700_000_000_000 + index,
    })),
    title: '大量会话',
    nonce: NONCE,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(listCard), 'utf8') <= MAX_SESSION_CARD_BYTES);
  assert.ok(cardText(listCard).includes('已按飞书卡片大小限制截断'));
});

test('rejects malformed views instead of constructing an unsafe button callback', () => {
  const invalidViews = [
    null,
    {},
    { kind: 'list', page: -1, hasNext: false, items: [], nonce: NONCE },
    { kind: 'list', page: Number.MAX_SAFE_INTEGER, hasNext: true, items: [], nonce: NONCE },
    { kind: 'history', page: 0, hasNext: 'no', items: [], nonce: NONCE },
    { kind: 'history', page: 0, hasNext: false, items: [], nonce: 'bad nonce' },
    {
      kind: 'list',
      page: 0,
      hasNext: false,
      nonce: NONCE,
      items: [{ key: 'contains space', title: 'x', current: false, updatedAt: 1 }],
    },
    {
      kind: 'list',
      page: 0,
      hasNext: false,
      nonce: NONCE,
      items: [{ key: KEY_A, title: 'x', current: false, updatedAt: Number.NaN }],
    },
    {
      kind: 'history',
      page: 0,
      hasNext: false,
      nonce: NONCE,
      key: 'bad key',
      items: [],
    },
  ];

  for (const view of invalidViews) {
    assert.throws(
      () => renderSessionCard(view),
      (error) =>
        error instanceof SessionCardError && error.code === 'SESSION_CARD_VIEW_INVALID',
    );
  }
});

test('parses flattened and nested card.action.trigger events into the exact bridge action shape', () => {
  const value = {
    action: 'history',
    key: KEY_A,
    page: 2,
    nonce: NONCE,
  };
  const flattened = parseSessionCardAction(actionEvent(value));
  assert.deepEqual(flattened, {
    action: 'history',
    page: 2,
    nonce: NONCE,
    openId: 'ou_owner',
    chatId: 'oc_card_0123456789',
    messageId: 'om_card_0123456789',
    key: KEY_A,
    eventId: 'evt_card_0123456789',
  });

  const wrapped = {
    schema: '2.0',
    header: {
      event_type: 'card.action.trigger',
      event_id: 'evt_wrapped_0123456789',
    },
    event: {
      operator: { open_id: 'ou_wrapped' },
      action: { tag: 'button', value },
      context: {
        open_message_id: 'om_wrapped',
        open_chat_id: 'oc_wrapped',
      },
    },
  };
  assert.deepEqual(parseSessionCardAction(wrapped), {
    action: 'history',
    page: 2,
    nonce: NONCE,
    openId: 'ou_wrapped',
    chatId: 'oc_wrapped',
    messageId: 'om_wrapped',
    key: KEY_A,
    eventId: 'evt_wrapped_0123456789',
  });

  assert.deepEqual(
    parseSessionCardAction(
      actionEvent({ action: 'list', page: 1, nonce: NONCE }, { event_id: undefined }),
    ),
    {
      action: 'list',
      page: 1,
      nonce: NONCE,
      openId: 'ou_owner',
      chatId: 'oc_card_0123456789',
      messageId: 'om_card_0123456789',
    },
  );
});

test('card action parsing rejects real session identifiers, extra fields, conflicts and wrong events', () => {
  const invalidEvents = [
    actionEvent({ action: 'list', page: 0, nonce: NONCE, sessionId: 'real-session-id' }),
    actionEvent({ action: 'history', page: 0, nonce: NONCE }),
    actionEvent({ action: 'resume', page: 0, nonce: NONCE, key: 'bad key' }),
    actionEvent({ action: 'delete', page: 0, nonce: NONCE }),
    actionEvent({ action: 'list', page: -1, nonce: NONCE }),
    actionEvent({ action: 'list', page: 0, nonce: NONCE }, { event_type: 'im.message.receive_v1' }),
    actionEvent(
      { action: 'list', page: 0, nonce: NONCE },
      { open_message_id: 'om_conflicting' },
    ),
    actionEvent(
      { action: 'list', page: 0, nonce: NONCE },
      { operator: { open_id: '' } },
    ),
  ];

  for (const event of invalidEvents) {
    assert.throws(
      () => parseSessionCardAction(event),
      (error) =>
        error instanceof SessionCardError && error.code === 'SESSION_CARD_ACTION_INVALID',
    );
  }
});

test('action controller ACKs synchronously and runs business listeners asynchronously', async () => {
  const logs = [];
  const controller = createSessionActionController({
    logger: { warn: (event) => logs.push(event) },
  });
  const seen = [];
  const unregister = controller.onSessionAction((action) => {
    seen.push(action);
  });
  const raw = actionEvent({ action: 'list', page: 1, nonce: NONCE });

  const ack = controller.handleActionEvent(raw);
  assert.equal(ack.toast.type, 'info');
  assert.equal(seen.length, 0);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'list');
  assert.equal(seen[0].page, 1);
  assert.equal(seen[0].openId, 'ou_owner');
  assert.equal(seen[0].messageId, 'om_card_0123456789');

  const invalidAck = controller.handleActionEvent({ event_type: 'card.action.trigger' });
  assert.equal(invalidAck.toast.type, 'error');
  assert.match(invalidAck.toast.content, /过期|无效/);

  unregister();
  assert.equal(controller.handleActionEvent(raw).toast.type, 'error');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1);
  assert.deepEqual(logs, ['session_card_action_invalid', 'session_card_action_unhandled']);
});

test('action listener failures are contained and never log action payloads', async () => {
  const logs = [];
  const controller = createSessionActionController({
    logger: { warn: (event) => logs.push(event) },
  });
  controller.onSessionAction(() => {
    throw new Error('private-owner-ou_secret');
  });
  const ack = controller.handleActionEvent(
    actionEvent({ action: 'resume', key: KEY_B, page: 0, nonce: NONCE }),
  );
  assert.equal(ack.toast.type, 'info');
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(logs, ['session_card_action_listener_failed']);
  assert.equal(JSON.stringify(logs).includes('ou_secret'), false);
  assert.equal(JSON.stringify(logs).includes(KEY_B), false);
});
