import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionBrowser } from '../src/session-browser.js';
import { createSessionIntegration } from '../src/session-integration.js';

function fixture(overrides = {}) {
  const calls = {
    auth: [],
    list: [],
    recorded: [],
    newSessions: [],
    actions: [],
    sentCards: [],
    updatedCards: [],
    texts: [],
    resumed: [],
  };
  let listener = null;
  const browser = {
    recordTurn(input) { calls.recorded.push(input); },
    recordNewSession(input) { calls.newSessions.push(input); },
    list(input) {
      calls.list.push(input);
      return { type: 'sessions', item: 'one' };
    },
    async handleAction(action, context) {
      calls.actions.push({ action, context });
      if (action.type === 'resume') {
        await context.resume('s_target');
      }
      return { type: 'sessions', selected: action.sessionId ?? null };
    },
    ...overrides.browser,
  };
  const feishu = {
    onSessionAction(handler) {
      listener = handler;
      return () => { listener = null; };
    },
    async sendSessionCard(chatId, view) { calls.sentCards.push({ chatId, view }); },
    async updateSessionCard(messageId, view) { calls.updatedCards.push({ messageId, view }); },
    async sendText(chatId, text) { calls.texts.push({ chatId, text }); },
  };
  const integration = createSessionIntegration({
    browser,
    feishu,
    authorizeAction: overrides.authorizeAction ?? (async (raw) => {
      calls.auth.push(raw);
      return {
        id: raw.id,
        ownerOpenId: 'ou_owner',
        chatId: 'oc_chat',
        messageId: 'om_card',
        action: raw.value,
      };
    }),
    getTurnContext: overrides.getTurnContext ?? (() => ({
      currentSessionId: 's_current',
      busy: false,
    })),
    resumeSession: overrides.resumeSession ?? (async (sessionId) => {
      calls.resumed.push(sessionId);
      return { sessionId };
    }),
  });
  return { integration, calls, emit: (action) => listener(action) };
}

test('registers a fast-ack handler and updates the source card', async () => {
  const f = fixture();
  f.integration.start();
  const accepted = f.emit({
    id: 'evt_1',
    value: { action: 'list', key: undefined, page: 1, nonce: 'n', openId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_card' },
  });
  assert.equal(accepted, undefined);
  await f.integration.flush();
  assert.equal(f.calls.actions.length, 1);
  assert.equal(f.calls.actions[0].context.ownerOpenId, 'ou_owner');
  assert.equal(f.calls.actions[0].context.currentSessionId, 's_current');
  assert.deepEqual(f.calls.updatedCards, [{
    messageId: 'om_card',
    view: { type: 'sessions', selected: null },
  }]);
});

test('deduplicates authorized action events and serializes distinct actions', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const started = [];
  const f = fixture({
    browser: {
      recordTurn() {},
      async list() { return { type: 'sessions' }; },
      async handleAction(action) {
        started.push(action.id);
        if (action.id === 1) await firstGate;
        return { type: 'sessions', id: action.id };
      },
    },
  });
  f.integration.start();
  f.emit({ id: 'evt_same', value: { action: 'list', key: undefined, page: 0, nonce: 'n', openId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_card', id: 1 } });
  f.emit({ id: 'evt_same', value: { action: 'list', key: undefined, page: 0, nonce: 'n', openId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_card', id: 1 } });
  f.emit({ id: 'evt_next', value: { action: 'list', key: undefined, page: 1, nonce: 'n', openId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_card', id: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(started, [1]);
  releaseFirst();
  await f.integration.flush();
  assert.deepEqual(started, [1, 2]);
  assert.equal(f.calls.updatedCards.length, 2);
});

test('rejects resume while a turn is active without invoking SDK resume', async () => {
  const f = fixture({
    browser: {
      recordTurn() {},
      list() { return { type: 'sessions' }; },
      async handleAction(action, context) {
        try {
          await context.resume('s_target');
        } catch (error) {
          return { error: { message: error.message } };
        }
      },
    },
    getTurnContext: () => ({ currentSessionId: 's_current', busy: true }),
  });
  f.integration.start();
  f.emit({ id: 'evt_busy', value: { action: 'resume', key: 'sk_aaaaaaaaaaaaaaaaaaaaaaaa', page: 0, nonce: 'n', openId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_card' } });
  await f.integration.flush();
  assert.deepEqual(f.calls.resumed, []);
  assert.equal(f.calls.texts.length, 1);
  assert.match(f.calls.texts[0].text, /当前任务仍在执行/);
});

test('accepts resume only when the SDK returns the exact selected session ID', async () => {
  const f = fixture({
    browser: {
      recordTurn() {},
      list() { return { type: 'sessions' }; },
      async handleAction(action, context) {
        try {
          await context.resume('s_target');
          return { kind: 'history', current: true };
        } catch (error) {
          return { error: { message: error.message } };
        }
      },
    },
    resumeSession: async () => ({ sessionId: 's_wrong' }),
  });
  f.integration.start();
  f.emit({ id: 'evt_exact', value: { action: 'resume', key: 'sk_aaaaaaaaaaaaaaaaaaaaaaaa', page: 0, nonce: 'n', openId: 'ou_owner', chatId: 'oc_chat', messageId: 'om_card' } });
  await f.integration.flush();
  assert.equal(f.calls.texts.length, 1);
  assert.match(f.calls.texts[0].text, /不一致/);
  assert.equal(f.calls.updatedCards.length, 0);
});

test('lists on demand and delegates turn and new-session recording', async () => {
  const f = fixture();
  const view = await f.integration.openSessions({
    ownerOpenId: 'ou_owner',
    chatId: 'oc_chat',
    currentSessionId: null,
  });
  assert.deepEqual(view, { type: 'sessions', item: 'one' });
  assert.deepEqual(f.calls.sentCards, [{
    chatId: 'oc_chat',
    view: { type: 'sessions', item: 'one' },
  }]);
  const turn = { sessionId: 's_created', userText: 'x', assistantText: 'y' };
  const created = { sessionId: 's_new' };
  f.integration.recordTurn(turn);
  f.integration.recordNewSession(created);
  assert.deepEqual(f.calls.recorded, [turn]);
  assert.deepEqual(f.calls.newSessions, [created]);
});




test('uses the session-browser action protocol for paging, history, and exact key-based resume', async () => {
  const browser = createSessionBrowser();
  const records = [];
  for (let index = 0; index <= 6; index += 1) {
    records.push(browser.recordTurn({
      sessionId: `session-${index}`,
      openId: 'ou_owner',
      chatId: 'oc_chat',
      userText: `user-${index}`,
      assistantText: `assistant-${index}`,
    }));
  }
  let listener = null;
  const sentCards = [];
  const updatedCards = [];
  const resumed = [];
  const feishu = {
    onSessionAction(handler) {
      listener = handler;
      return () => { listener = null; };
    },
    async sendSessionCard(chatId, view) { sentCards.push({ chatId, view }); },
    async updateSessionCard(messageId, view) { updatedCards.push({ messageId, view }); },
    async sendText() {},
  };
  const integration = createSessionIntegration({
    browser,
    feishu,
    authorizeAction: (action) => ({
      id: action.eventId,
      ownerOpenId: action.openId,
      chatId: action.chatId,
      messageId: action.messageId,
      action,
    }),
    getTurnContext: () => ({ currentSessionId: 'session-0', busy: false }),
    resumeSession: async (sessionId) => {
      resumed.push(sessionId);
      return { sessionId, createdInProcess: true };
    },
  });
  integration.start();

  const listView = await integration.openSessions({
    ownerOpenId: 'ou_owner',
    chatId: 'oc_chat',
    currentSessionId: 'session-0',
  });
  assert.equal(listView.hasNext, true);
  assert.equal(listView.items.length, 5);

  listener({
    action: 'list',
    page: 1,
    nonce: listView.nonce,
    openId: 'ou_owner',
    chatId: 'oc_chat',
    messageId: 'om_session_card',
    eventId: 'evt_page_two',
  });
  await integration.flush();
  assert.equal(updatedCards.at(-1).view.page, 1);

  const target = records[3];
  listener({
    action: 'history',
    key: target.key,
    page: 0,
    nonce: listView.nonce,
    openId: 'ou_owner',
    chatId: 'oc_chat',
    messageId: 'om_session_card',
    eventId: 'evt_history',
  });
  await integration.flush();
  assert.equal(updatedCards.at(-1).view.kind, 'history');
  assert.equal(updatedCards.at(-1).view.current, false);

  listener({
    action: 'resume',
    key: target.key,
    sessionId: 'session-must-not-be-read',
    page: 0,
    nonce: listView.nonce,
    openId: 'ou_owner',
    chatId: 'oc_chat',
    messageId: 'om_session_card',
    eventId: 'evt_resume_key',
  });
  await integration.flush();
  assert.deepEqual(resumed, ['session-3']);
  assert.equal(updatedCards.at(-1).view.kind, 'history');
  assert.equal(updatedCards.at(-1).view.current, true);
  integration.stop();
});
