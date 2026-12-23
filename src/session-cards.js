import { Buffer } from 'node:buffer';

export const MAX_SESSION_CARD_BYTES = 30_000;

const MAX_TITLE_BYTES = 180;
const MAX_RENDER_ITEMS = 20;
const MAX_SOURCE_TEXT_BYTES = 64 * 1024;
const ACTION_NAMES = new Set(['list', 'history', 'resume']);
const ACTION_VALUE_KEYS = new Set(['action', 'key', 'page', 'nonce']);
const SAFE_IDENTIFIER = /^[^\s\u0000-\u001f\u007f]{1,1024}$/u;
const SAFE_OPAQUE_TOKEN = /^[A-Za-z0-9._~-]{1,256}$/u;
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;

const ACK_PENDING = Object.freeze({
  toast: Object.freeze({ type: 'info', content: '正在处理会话操作…' }),
});
const ACK_INVALID = Object.freeze({
  toast: Object.freeze({
    type: 'error',
    content: '卡片已过期或操作无效，请重新发送 /sessions 打开会话列表。',
  }),
});
const ACK_UNAVAILABLE = Object.freeze({
  toast: Object.freeze({ type: 'error', content: '会话操作暂不可用，请稍后重试。' }),
});

const ERROR_MESSAGES = Object.freeze({
  SESSION_CARD_VIEW_INVALID: 'Session card view is invalid',
  SESSION_CARD_ACTION_INVALID: 'Session card action is invalid',
  SESSION_CARD_TOO_LARGE: 'Session card cannot fit within the Feishu size limit',
});

export class SessionCardError extends Error {
  constructor(code, message = ERROR_MESSAGES[code] || 'Session card failed') {
    super(message);
    this.name = 'SessionCardError';
    this.code = code;
  }
}

function invalidView() {
  return new SessionCardError('SESSION_CARD_VIEW_INVALID');
}

function invalidAction() {
  return new SessionCardError('SESSION_CARD_ACTION_INVALID');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeIdentifier(value) {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value);
}

function isOpaqueToken(value) {
  return typeof value === 'string' && SAFE_OPAQUE_TOKEN.test(value);
}

function normalizeDisplayText(value, { multiline = false, maxBytes } = {}) {
  if (typeof value !== 'string') throw invalidView();

  let text = value
    .replace(/\r\n?/gu, '\n')
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/gu, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '');

  // Array.from splits Unicode code points. Discard lone surrogates before the
  // string is serialized so malformed input cannot become replacement text.
  text = Array.from(text, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint >= 0xd800 && codePoint <= 0xdfff ? '' : character;
  }).join('');

  if (multiline) {
    text = text.replace(/[ \t]+\n/gu, '\n').replace(/\n{4,}/gu, '\n\n\n');
  } else {
    text = text.replace(/\s+/gu, ' ').trim();
  }

  if (maxBytes === undefined) return { text, clipped: false };
  const truncated = truncateUtf8(text, maxBytes);
  return { text: truncated.text, clipped: truncated.truncated };
}

function truncateUtf8(text, maxBytes, suffix = '…') {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw invalidView();
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }

  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes < suffixBytes) return { text: '', truncated: true };

  const budget = maxBytes - suffixBytes;
  let used = 0;
  let prefix = '';
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (used + characterBytes > budget) break;
    prefix += character;
    used += characterBytes;
  }
  return { text: `${prefix}${suffix}`, truncated: true };
}

function normalizeTitle(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const normalized = normalizeDisplayText(value, { maxBytes: MAX_TITLE_BYTES });
  return normalized.text || fallback;
}

function formatUpdatedAt(timestamp) {
  const date = new Date(timestamp);
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function normalizeView(view) {
  if (!isPlainObject(view)) throw invalidView();
  const { kind, page, hasNext, items, title, key, current, nonce } = view;

  if (kind !== 'list' && kind !== 'history') throw invalidView();
  if (!Number.isSafeInteger(page) || page < 0) throw invalidView();
  if (typeof hasNext !== 'boolean') throw invalidView();
  if (hasNext && page === Number.MAX_SAFE_INTEGER) throw invalidView();
  if (!Array.isArray(items)) throw invalidView();
  if (!isOpaqueToken(nonce)) throw invalidView();
  if (key !== undefined && !isOpaqueToken(key)) throw invalidView();
  if (current !== undefined && typeof current !== 'boolean') throw invalidView();

  const normalizedTitle =
    title === undefined
      ? kind === 'list'
        ? '最近会话'
        : '对话记录'
      : normalizeTitle(title, kind === 'list' ? '最近会话' : '对话记录');

  if (kind === 'list') {
    const normalizedItems = items.map((item) => {
      if (
        !isPlainObject(item) ||
        !isOpaqueToken(item.key) ||
        typeof item.title !== 'string' ||
        typeof item.current !== 'boolean' ||
        !Number.isSafeInteger(item.updatedAt) ||
        item.updatedAt < 0 ||
        item.updatedAt > MAX_TIMESTAMP_MS
      ) {
        throw invalidView();
      }
      const normalized = normalizeDisplayText(item.title, { maxBytes: MAX_TITLE_BYTES });
      return {
        key: item.key,
        title: normalized.text || '未命名会话',
        current: item.current,
        updatedAt: item.updatedAt,
        sourceClipped: normalized.clipped,
      };
    });
    return {
      kind,
      page,
      hasNext,
      items: normalizedItems,
      title: normalizedTitle,
      nonce,
    };
  }

  const normalizedItems = items.map((item) => {
    if (
      !isPlainObject(item) ||
      (item.role !== 'user' && item.role !== 'assistant') ||
      typeof item.text !== 'string'
    ) {
      throw invalidView();
    }
    const normalized = normalizeDisplayText(item.text, {
      multiline: true,
      maxBytes: MAX_SOURCE_TEXT_BYTES,
    });
    return {
      role: item.role,
      text: normalized.text,
      sourceClipped: normalized.clipped,
    };
  });

  return {
    kind,
    page,
    hasNext,
    items: normalizedItems,
    title: normalizedTitle,
    key,
    current: current === true,
    nonce,
  };
}

function plainTextElement(content, options = {}) {
  const text = {
    tag: 'plain_text',
    content,
  };
  if (options.size) text.text_size = options.size;
  if (options.color) text.text_color = options.color;
  return {
    tag: 'div',
    text,
    ...(options.margin ? { margin: options.margin } : {}),
  };
}

function button(label, { action, key, page, nonce, type = 'default' }) {
  const value = { action, page, nonce };
  if (key !== undefined) value.key = key;
  return {
    tag: 'button',
    type,
    size: 'small',
    text: { tag: 'plain_text', content: label },
    behaviors: [{ type: 'callback', value }],
  };
}

function buttonRow(buttons) {
  if (buttons.length === 0) return null;
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    columns: buttons.map((item) => ({
      tag: 'column',
      width: 'auto',
      weight: 1,
      elements: [item],
    })),
  };
}

function makeCard(view, elements) {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      enable_forward_interaction: false,
      width_mode: 'fill',
      summary: { content: view.kind === 'list' ? '会话列表' : '对话记录' },
    },
    header: {
      template: view.kind === 'list' ? 'wathet' : 'blue',
      title: { tag: 'plain_text', content: view.title },
    },
    body: { elements },
  };
}

function cardByteLength(card) {
  return Buffer.byteLength(JSON.stringify(card), 'utf8');
}

function composeListCard(view, { itemCount, titleLimit, includeNotice }) {
  const visibleItems = view.items.slice(0, itemCount);
  const elements = [
    plainTextElement(`第 ${view.page + 1} 页`, { size: 'notation', color: 'grey' }),
  ];
  let truncated = includeNotice || itemCount < view.items.length;

  if (view.items.length === 0) {
    elements.push(
      plainTextElement('当前工作区在本次桥接启动后还没有会话记录。可发送 /new 新建会话。'),
    );
  } else {
    for (const item of visibleItems) {
      const titleWasLong = Buffer.byteLength(item.title, 'utf8') > titleLimit;
      const fittedTitle = truncateUtf8(item.title, titleLimit);
      const displayTitle = fittedTitle.text || '…';
      if (titleWasLong || fittedTitle.truncated) truncated = true;

      const metadata = item.current
        ? `当前会话 · 更新时间：${formatUpdatedAt(item.updatedAt)}`
        : `更新时间：${formatUpdatedAt(item.updatedAt)}`;
      elements.push(
        plainTextElement(`${displayTitle}\n${metadata}`, { margin: '4px 0px 0px 0px' }),
      );

      const actions = [
        button('对话记录', {
          action: 'history',
          key: item.key,
          page: 0,
          nonce: view.nonce,
        }),
      ];
      if (!item.current) {
        actions.push(
          button('继续对话', {
            action: 'resume',
            key: item.key,
            page: 0,
            nonce: view.nonce,
            type: 'primary',
          }),
        );
      }
      elements.push(buttonRow(actions));
    }

    if (truncated) {
      elements.push(
        plainTextElement('本页内容较长，已按飞书卡片大小限制截断。', {
          size: 'notation',
          color: 'grey',
        }),
      );
    }
  }

  const navigation = [];
  if (view.page > 0) {
    navigation.push(
      button('上一页', { action: 'list', page: view.page - 1, nonce: view.nonce }),
    );
  }
  if (view.hasNext) {
    navigation.push(
      button('下一页', {
        action: 'list',
        page: view.page + 1,
        nonce: view.nonce,
        type: 'primary',
      }),
    );
  }
  if (navigation.length > 0) {
    elements.push({ tag: 'hr' }, buttonRow(navigation));
  }

  return { card: makeCard(view, elements), truncated };
}

function composeHistoryCard(view, { itemCount, textLimit, includeNotice }) {
  const visibleItems = view.items.slice(0, itemCount);
  const elements = [
    plainTextElement(`第 ${view.page + 1} 页`, { size: 'notation', color: 'grey' }),
  ];
  let truncated = includeNotice || itemCount < view.items.length;

  if (view.items.length === 0) {
    elements.push(plainTextElement('这一页没有可展示的对话内容。'));
  } else {
    for (const item of visibleItems) {
      const fitted = truncateUtf8(item.text, textLimit);
      if (fitted.truncated) truncated = true;
      const label = item.role === 'user' ? '你' : '助手';
      const text = fitted.text || (item.text.length === 0 ? '（空消息）' : '…');
      elements.push(
        plainTextElement(`${label}\n${text}`, { margin: '4px 0px 0px 0px' }),
      );
    }

    if (truncated) {
      elements.push(
        plainTextElement('本页内容较长，已按飞书卡片大小限制截断。', {
          size: 'notation',
          color: 'grey',
        }),
      );
    }
  }

  const navigation = [];
  if (view.key !== undefined && view.page > 0) {
    navigation.push(
      button('上一页', {
        action: 'history',
        key: view.key,
        page: view.page - 1,
        nonce: view.nonce,
      }),
    );
  }
  if (view.key !== undefined && view.hasNext) {
    navigation.push(
      button('下一页', {
        action: 'history',
        key: view.key,
        page: view.page + 1,
        nonce: view.nonce,
        type: 'primary',
      }),
    );
  }
  navigation.push(button('返回列表', { action: 'list', page: 0, nonce: view.nonce }));
  if (!view.current && view.key !== undefined) {
    navigation.push(
      button('继续对话', {
        action: 'resume',
        key: view.key,
        page: 0,
        nonce: view.nonce,
        type: 'primary',
      }),
    );
  }

  elements.push({ tag: 'hr' }, buttonRow(navigation));
  return { card: makeCard(view, elements), truncated };
}

function fitPreview({ view, maximumLimit, initialItemCount, compose }) {
  let itemCount = initialItemCount;
  let forceNotice = view.items.slice(0, itemCount).some((item) => item.sourceClipped);

  while (itemCount >= 0) {
    const noticeRequired = forceNotice || itemCount < view.items.length;
    const zero = compose(itemCount, 0, noticeRequired);
    if (cardByteLength(zero.card) <= MAX_SESSION_CARD_BYTES) {
      let low = 0;
      let high = maximumLimit;
      let best = zero;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const candidate = compose(itemCount, middle, noticeRequired);
        if (cardByteLength(candidate.card) <= MAX_SESSION_CARD_BYTES) {
          best = candidate;
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }

      if (
        cardByteLength(best.card) <= MAX_SESSION_CARD_BYTES &&
        best.truncated === noticeRequired
      ) {
        return best.card;
      }

      // Some item can still be shorter than the binary-searched limit. If a
      // truncation notice appeared only after choosing the limit, reserve room
      // for that notice and fit once more.
      if (!noticeRequired && best.truncated) {
        const withNotice = compose(itemCount, 0, true);
        if (cardByteLength(withNotice.card) <= MAX_SESSION_CARD_BYTES) {
          let noticeLow = 0;
          let noticeHigh = maximumLimit;
          let noticeBest = withNotice;
          while (noticeLow <= noticeHigh) {
            const middle = Math.floor((noticeLow + noticeHigh) / 2);
            const candidate = compose(itemCount, middle, true);
            if (cardByteLength(candidate.card) <= MAX_SESSION_CARD_BYTES) {
              noticeBest = candidate;
              noticeLow = middle + 1;
            } else {
              noticeHigh = middle - 1;
            }
          }
          return noticeBest.card;
        }
      }
    }
    itemCount -= 1;
    forceNotice = true;
  }

  const fallback = compose(0, 0, true);
  if (cardByteLength(fallback.card) <= MAX_SESSION_CARD_BYTES) return fallback.card;
  throw new SessionCardError('SESSION_CARD_TOO_LARGE');
}

export function renderSessionCard(view) {
  const normalized = normalizeView(view);
  const itemCount = Math.min(normalized.items.length, MAX_RENDER_ITEMS);

  if (normalized.kind === 'list') {
    const maximumLimit = Math.max(
      1,
      ...normalized.items.slice(0, itemCount).map((item) => Buffer.byteLength(item.title, 'utf8')),
    );
    return fitPreview({
      view: normalized,
      maximumLimit,
      initialItemCount: itemCount,
      compose: (count, limit, notice) =>
        composeListCard(normalized, {
          itemCount: count,
          titleLimit: limit,
          includeNotice: notice,
        }),
    });
  }

  const maximumLimit = Math.max(
    1,
    ...normalized.items
      .slice(0, itemCount)
      .map((item) => Buffer.byteLength(item.text, 'utf8')),
  );
  return fitPreview({
    view: normalized,
    maximumLimit,
    initialItemCount: itemCount,
    compose: (count, limit, notice) =>
      composeHistoryCard(normalized, {
        itemCount: count,
        textLimit: limit,
        includeNotice: notice,
      }),
  });
}

function firstConsistent(values, validator) {
  let selected;
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (!validator(value)) throw invalidAction();
    if (selected === undefined) selected = value;
    else if (selected !== value) throw invalidAction();
  }
  return selected;
}

function eventEnvelope(rawEvent) {
  if (!isPlainObject(rawEvent)) throw invalidAction();
  const header = isPlainObject(rawEvent.header) ? rawEvent.header : null;
  const nestedEvent = isPlainObject(rawEvent.event) ? rawEvent.event : null;
  const event = nestedEvent || rawEvent;

  const eventType = firstConsistent(
    [header?.event_type, rawEvent.event_type, nestedEvent?.event_type],
    (value) => typeof value === 'string',
  );
  if (eventType !== undefined && eventType !== 'card.action.trigger') {
    throw invalidAction();
  }

  const eventId = firstConsistent(
    [header?.event_id, rawEvent.event_id],
    isSafeIdentifier,
  );
  const context = isPlainObject(event.context) ? event.context : null;
  const messageId = firstConsistent(
    [context?.open_message_id, event.open_message_id],
    isSafeIdentifier,
  );
  const chatId = firstConsistent(
    [context?.open_chat_id, event.open_chat_id],
    isSafeIdentifier,
  );
  const operator = isPlainObject(event.operator) ? event.operator : null;
  const openId = firstConsistent(
    [operator?.open_id, operator?.openId],
    isSafeIdentifier,
  );
  if (!messageId || !chatId || !openId) throw invalidAction();

  const actionEnvelope = isPlainObject(event.action) ? event.action : null;
  const actionValue = actionEnvelope?.value;
  if (!isPlainObject(actionValue)) throw invalidAction();
  if (Object.keys(actionValue).some((name) => !ACTION_VALUE_KEYS.has(name))) {
    throw invalidAction();
  }

  const { action, key, page, nonce } = actionValue;
  if (!ACTION_NAMES.has(action)) throw invalidAction();
  if (!Number.isSafeInteger(page) || page < 0) throw invalidAction();
  if (!isOpaqueToken(nonce)) throw invalidAction();
  if (key !== undefined && !isOpaqueToken(key)) throw invalidAction();
  if ((action === 'history' || action === 'resume') && key === undefined) {
    throw invalidAction();
  }

  const parsed = { action, page, nonce, openId, chatId, messageId };
  if (key !== undefined) parsed.key = key;
  if (eventId !== undefined) parsed.eventId = eventId;
  return parsed;
}

export function parseSessionCardAction(rawEvent) {
  return eventEnvelope(rawEvent);
}

export function createSessionActionController({ logger } = {}) {
  const listeners = new Set();

  function log(event) {
    try {
      logger?.warn?.(event);
    } catch {
      // Diagnostics must not change callback outcomes.
    }
  }

  function onSessionAction(listener) {
    if (typeof listener !== 'function') {
      throw new SessionCardError('SESSION_CARD_ACTION_INVALID');
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function handleActionEvent(rawEvent) {
    let action;
    try {
      action = parseSessionCardAction(rawEvent);
    } catch {
      log('session_card_action_invalid');
      return ACK_INVALID;
    }
    if (listeners.size === 0) {
      log('session_card_action_unhandled');
      return ACK_UNAVAILABLE;
    }

    const snapshot = [...listeners];
    // setImmediate runs after the synchronous return is awaited by the SDK and
    // its callback ACK is sent. Business work must never delay that ACK.
    setImmediate(() => {
      for (const listener of snapshot) {
        if (!listeners.has(listener)) continue;
        try {
          const result = listener(action);
          if (result && typeof result.then === 'function') {
            result.catch(() => log('session_card_action_listener_failed'));
          }
        } catch {
          log('session_card_action_listener_failed');
        }
      }
    });
    return ACK_PENDING;
  }

  return { onSessionAction, handleActionEvent };
}
