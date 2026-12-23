import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SESSION_BROWSER_ERROR_CODES as CODES,
  SESSION_BROWSER_HISTORY_PAGE_SIZE,
  SESSION_BROWSER_LIST_PAGE_SIZE,
  SESSION_BROWSER_MAX_VIEW_BYTES,
  createSessionBrowser,
} from '../src/session-browser.js';

const OWNER = 'ou_owner_session_browser';
const OTHER_OWNER = 'ou_other_session_browser';
const CHAT = 'oc_chat_session_browser';
const OTHER_CHAT = 'oc_other_session_browser';

function recordTurn(browser, patch = {}) {
  return browser.recordTurn({
    sessionId: 'session-1',
    openId: OWNER,
    chatId: CHAT,
    userText: '请查看当前任务',
    assistantText: '这是最终答复',
    ...patch,
  });
}

function actionFromView(view, action, extra = {}) {
  return {
    action,
    key: extra.key ?? view.key,
    page: extra.page ?? view.page,
    nonce: view.nonce,
    openId: OWNER,
    chatId: CHAT,
    messageId: `message-${action}`,
    ...extra,
  };
}

test('new browser instances are empty and use distinct process nonces', () => {
  const first = createSessionBrowser();
  const second = createSessionBrowser();

  const firstView = first.list({ openId: OWNER, chatId: CHAT, currentSessionId: null });
  const secondView = second.list({ openId: OWNER, chatId: CHAT, currentSessionId: null });

  assert.deepEqual(Object.keys(firstView).sort(), [
    'hasNext',
    'items',
    'kind',
    'nonce',
    'page',
    'title',
  ]);
  assert.equal(firstView.kind, 'list');
  assert.equal(firstView.page, 0);
  assert.equal(firstView.hasNext, false);
  assert.deepEqual(firstView.items, []);
  assert.equal(firstView.title, '最近会话');
  assert.notEqual(firstView.nonce, secondView.nonce);

  const aliasView = first.list({
    ownerOpenId: OWNER,
    chatId: CHAT,
    currentSessionId: null,
  });
  assert.deepEqual(aliasView, firstView);
});

test('recordTurn lists only matching owner and chat with the fixed list item shape', () => {
  const browser = createSessionBrowser();
  const before = Date.now();
  const recorded = recordTurn(browser, {
    sessionId: 'real-session-alpha',
    userText: '第一条\n用户消息',
    assistantText: '第一条最终答复',
    systemText: '绝不能显示的系统提示',
    memory: '绝不能显示的记忆',
    toolEvents: [{ text: '绝不能显示的工具输出' }],
    historicalText: '绝不能显示的本机历史',
  });
  const after = Date.now();

  recordTurn(browser, {
    sessionId: 'real-session-beta',
    openId: OTHER_OWNER,
    userText: '别人的会话',
    assistantText: '不应泄露',
  });
  recordTurn(browser, {
    sessionId: 'real-session-gamma',
    chatId: OTHER_CHAT,
    userText: '另一聊天的会话',
    assistantText: '不应混入',
  });

  const view = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'real-session-alpha',
  });

  assert.equal(view.kind, 'list');
  assert.equal(view.page, 0);
  assert.equal(view.hasNext, false);
  assert.equal(view.title, '最近会话');
  assert.equal(view.items.length, 1);
  assert.deepEqual(Object.keys(view.items[0]).sort(), ['current', 'key', 'title', 'updatedAt']);
  assert.match(view.items[0].key, /^sk_[A-Za-z0-9_-]{24}$/u);
  assert.equal(view.items[0].title, '第一条 用户消息');
  assert.equal(view.items[0].current, true);
  assert.ok(Number.isInteger(view.items[0].updatedAt));
  assert.ok(view.items[0].updatedAt >= before && view.items[0].updatedAt <= after);
  assert.equal(view.items[0].key, recorded.key);
  assert.equal(JSON.stringify(view).includes('real-session-alpha'), false);
  assert.equal(JSON.stringify(view).includes('绝不能显示'), false);
});

test('recent sessions page through deterministic list actions and preserve owner isolation', async () => {
  const browser = createSessionBrowser();
  const total = SESSION_BROWSER_LIST_PAGE_SIZE * 2 + 1;
  for (let index = 0; index < total; index += 1) {
    recordTurn(browser, {
      sessionId: `session-list-${index}`,
      userText: `会话 ${index}`,
      assistantText: `答复 ${index}`,
    });
  }

  const first = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: `session-list-${total - 2}`,
  });
  assert.equal(first.items.length, SESSION_BROWSER_LIST_PAGE_SIZE);
  assert.equal(first.hasNext, true);
  assert.equal(first.items[0].title, `会话 ${total - 1}`);
  assert.equal(first.items.filter((item) => item.current).length, 1);

  const second = await browser.handleAction(
    actionFromView(first, 'list', { page: 1 }),
    { ownerOpenId: OWNER, currentSessionId: 'session-list-3', resume: async () => {} },
  );
  assert.equal(second.kind, 'list');
  assert.equal(second.page, 1);
  assert.equal(second.items.length, SESSION_BROWSER_LIST_PAGE_SIZE);
  assert.equal(second.hasNext, true);

  const third = await browser.handleAction(
    actionFromView(first, 'list', { page: 2 }),
    { ownerOpenId: OWNER, currentSessionId: 'session-list-0', resume: async () => {} },
  );
  assert.equal(third.items.length, 1);
  assert.equal(third.hasNext, false);
  assert.equal(third.items[0].current, true);

  const otherChat = await browser.handleAction(
    actionFromView(first, 'list', {
      page: 0,
      openId: OWNER,
      chatId: OTHER_CHAT,
      nonce: first.nonce,
    }),
    { ownerOpenId: OWNER, currentSessionId: null, resume: async () => {} },
  );
  assert.equal(otherChat.kind, 'list');
  assert.deepEqual(otherChat.items, []);
});

test('recordNewSession supports empty /new sessions and rejects reassignment conflicts', () => {
  const browser = createSessionBrowser();
  const first = browser.recordNewSession({
    sessionId: 'empty-new-session',
    openId: OWNER,
    chatId: CHAT,
  });
  const second = browser.recordNewSession({
    sessionId: 'empty-new-session',
    openId: OWNER,
    chatId: CHAT,
  });
  assert.equal(first.key, second.key);

  const view = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'empty-new-session',
  });
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].title, '新会话');
  assert.equal(view.items[0].current, true);

  assert.throws(
    () =>
      browser.recordNewSession({
        sessionId: 'empty-new-session',
        openId: OTHER_OWNER,
        chatId: CHAT,
      }),
    (error) => error?.code === CODES.CHAT_MISMATCH,
  );
  assert.throws(
    () =>
      recordTurn(browser, {
        sessionId: 'empty-new-session',
        openId: OWNER,
        chatId: OTHER_CHAT,
      }),
    (error) => error?.code === CODES.CHAT_MISMATCH,
  );
  assert.equal(
    browser.list({ openId: OWNER, chatId: CHAT, currentSessionId: null }).items.length,
    1,
  );
});

test('history snapshots contain only visible user and final assistant text', async () => {
  const browser = createSessionBrowser();
  recordTurn(browser, {
    sessionId: 'session-history',
    userText: '  用户第一行\r\n用户第二行  ',
    assistantText: '\t最终助手答复\n第二行',
    systemText: 'system secret',
    memoryText: 'memory secret',
    toolText: 'tool secret',
    events: [{ role: 'system', text: 'event secret' }],
  });
  recordTurn(browser, {
    sessionId: 'session-history',
    userText: '第二轮问题',
    assistantText: '',
  });

  const listView = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'session-history',
  });
  const item = listView.items[0];
  const history = await browser.handleAction(
    actionFromView(listView, 'history', { key: item.key, page: 0 }),
    { ownerOpenId: OWNER, currentSessionId: 'session-history', resume: async () => {} },
  );

  assert.deepEqual(Object.keys(history).sort(), [
    'current',
    'hasNext',
    'items',
    'key',
    'kind',
    'nonce',
    'page',
    'title',
  ]);
  assert.equal(history.kind, 'history');
  assert.equal(history.page, 0);
  assert.equal(history.hasNext, false);
  assert.equal(history.key, item.key);
  assert.equal(history.current, true);
  assert.equal(history.title, '用户第一行 用户第二行');
  assert.deepEqual(history.items, [
    { role: 'user', text: '  用户第一行\n用户第二行  ' },
    { role: 'assistant', text: '\t最终助手答复\n第二行' },
    { role: 'user', text: '第二轮问题' },
  ]);
  assert.deepEqual(
    history.items.map((entry) => Object.keys(entry).sort()),
    [
      ['role', 'text'],
      ['role', 'text'],
      ['role', 'text'],
    ],
  );
  assert.equal(JSON.stringify(history).includes('secret'), false);
});

test('stale nonce, wrong owner/chat, forged key, and invalid pages return explicit errors', async () => {
  const browser = createSessionBrowser();
  const otherBrowser = createSessionBrowser();
  recordTurn(browser, { sessionId: 'session-security', userText: '安全测试' });
  const listView = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: null,
  });
  const item = listView.items[0];
  const historyAction = actionFromView(listView, 'history', { key: item.key });

  const stale = await otherBrowser.handleAction(historyAction, {
    ownerOpenId: OWNER,
    currentSessionId: null,
    resume: async () => {},
  });
  assert.equal(stale.error.code, CODES.NONCE_MISMATCH);

  const wrongOwner = await browser.handleAction(historyAction, {
    ownerOpenId: OTHER_OWNER,
    currentSessionId: null,
    resume: async () => {},
  });
  assert.equal(wrongOwner.error.code, CODES.OWNER_MISMATCH);

  const wrongChat = await browser.handleAction(
    { ...historyAction, chatId: OTHER_CHAT, openId: OWNER },
    { ownerOpenId: OWNER, currentSessionId: null, resume: async () => {} },
  );
  assert.equal(wrongChat.error.code, CODES.CHAT_MISMATCH);

  const realIdAsKey = await browser.handleAction(
    { ...historyAction, key: 'session-security' },
    { ownerOpenId: OWNER, currentSessionId: null, resume: async () => {} },
  );
  assert.equal(realIdAsKey.error.code, CODES.INVALID_KEY);

  const fabricatedKey = await browser.handleAction(
    { ...historyAction, key: `sk_${'A'.repeat(24)}` },
    { ownerOpenId: OWNER, currentSessionId: null, resume: async () => {} },
  );
  assert.equal(fabricatedKey.error.code, CODES.INVALID_KEY);

  const badPage = await browser.handleAction(
    { ...historyAction, page: 99 },
    { ownerOpenId: OWNER, currentSessionId: null, resume: async () => {} },
  );
  assert.equal(badPage.error.code, CODES.PAGE_OUT_OF_RANGE);

  const malformed = await browser.handleAction(
    { ...historyAction, messageId: '' },
    { ownerOpenId: OWNER, currentSessionId: null, resume: async () => {} },
  );
  assert.equal(malformed.error.code, CODES.INVALID_ACTION);
});

test('long Unicode messages are split without loss and every page stays below 30 KB', async () => {
  const browser = createSessionBrowser();
  const longText = `${'长消息🙂"\\\n'.repeat(3_000)}结尾`;
  recordTurn(browser, {
    sessionId: 'session-long',
    userText: longText,
    assistantText: '已收到',
  });

  const listView = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'session-long',
  });
  const item = listView.items[0];
  const baseAction = actionFromView(listView, 'history', { key: item.key });
  const collected = [];
  let page = 0;
  let sawMore = true;

  while (sawMore) {
    const view = await browser.handleAction(
      { ...baseAction, page },
      { ownerOpenId: OWNER, currentSessionId: 'session-long', resume: async () => {} },
    );
    assert.equal(view.kind, 'history');
    assert.equal(view.page, page);
    assert.ok(Buffer.byteLength(JSON.stringify(view), 'utf8') <= SESSION_BROWSER_MAX_VIEW_BYTES);
    assert.ok(view.items.length <= SESSION_BROWSER_HISTORY_PAGE_SIZE);
    for (const entry of view.items) {
      assert.doesNotMatch(entry.text, /\uFFFD/u);
    }
    collected.push(...view.items);
    sawMore = view.hasNext;
    page += 1;
    assert.ok(page < 100, 'long message pagination should terminate');
  }

  assert.ok(page > 2);
  const joinedUserText = collected
    .filter((entry) => entry.role === 'user')
    .map((entry) => entry.text)
    .join('');
  assert.equal(joinedUserText, longText);
  assert.equal(collected.at(-1).text, '已收到');
});

test('resume uses the injected SDK callback and returns the selected history as current', async () => {
  const browser = createSessionBrowser();
  recordTurn(browser, { sessionId: 'old-session', userText: '旧会话' });
  recordTurn(browser, { sessionId: 'target-session', userText: '目标会话' });
  const listView = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'old-session',
  });
  const target = listView.items.find((item) => item.title === '目标会话');
  const calls = [];

  const view = await browser.handleAction(
    actionFromView(listView, 'resume', { key: target.key, page: 0 }),
    {
      ownerOpenId: OWNER,
      currentSessionId: 'old-session',
      resume: async (sessionId) => {
        calls.push(sessionId);
      },
    },
  );

  assert.deepEqual(calls, ['target-session']);
  assert.equal(view.kind, 'history');
  assert.equal(view.key, target.key);
  assert.equal(view.current, true);
  assert.equal(view.items[0].text, '目标会话');

  const missing = await browser.handleAction(
    actionFromView(listView, 'resume', { key: target.key, page: 0 }),
    { ownerOpenId: OWNER, currentSessionId: 'old-session' },
  );
  assert.equal(missing.error.code, CODES.RESUME_UNAVAILABLE);
});

test('failed and concurrent resume attempts leave the original current session intact', async () => {
  const browser = createSessionBrowser();
  recordTurn(browser, { sessionId: 'old-session', userText: '旧会话', assistantText: '旧答复' });
  recordTurn(browser, { sessionId: 'new-session', userText: '新会话', assistantText: '新答复' });
  const listView = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'old-session',
  });
  const target = listView.items.find((item) => item.title === '新会话');
  const resumeAction = actionFromView(listView, 'resume', { key: target.key, page: 0 });

  const failed = await browser.handleAction(resumeAction, {
    ownerOpenId: OWNER,
    currentSessionId: 'old-session',
    resume: async () => {
      throw new Error('synthetic resume failure contains private-session-id');
    },
  });
  assert.deepEqual(Object.keys(failed), ['error']);
  assert.equal(failed.error.code, CODES.RESUME_FAILED);
  assert.equal(failed.error.message, '会话切换失败，当前会话未改变。');
  assert.equal(JSON.stringify(failed).includes('private-session-id'), false);

  const afterFailure = browser.list({
    openId: OWNER,
    chatId: CHAT,
    currentSessionId: 'old-session',
  });
  assert.equal(afterFailure.items.find((item) => item.title === '旧会话').current, true);
  assert.equal(afterFailure.items.find((item) => item.title === '新会话').current, false);
  assert.equal(
    browser.list({ openId: OWNER, chatId: CHAT, currentSessionId: null }).items.length,
    2,
  );

  const gate = Promise.withResolvers();
  const firstResume = browser.handleAction(resumeAction, {
    ownerOpenId: OWNER,
    currentSessionId: 'old-session',
    resume: () => gate.promise,
  });
  await Promise.resolve();
  const concurrent = await browser.handleAction(resumeAction, {
    ownerOpenId: OWNER,
    currentSessionId: 'old-session',
    resume: async () => {},
  });
  assert.equal(concurrent.error.code, CODES.RESUME_IN_PROGRESS);
  gate.resolve();
  const resumed = await firstResume;
  assert.equal(resumed.kind, 'history');
  assert.equal(resumed.current, true);
});
