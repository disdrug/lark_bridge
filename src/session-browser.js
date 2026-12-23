import { randomBytes } from 'node:crypto';

export const SESSION_BROWSER_MAX_VIEW_BYTES = 30_000;
export const SESSION_BROWSER_LIST_PAGE_SIZE = 5;
export const SESSION_BROWSER_HISTORY_PAGE_SIZE = 6;
export const SESSION_BROWSER_MAX_SEGMENT_BYTES = 4_000;

export const SESSION_BROWSER_ERROR_CODES = Object.freeze({
  INVALID_ACTION: 'INVALID_ACTION',
  NONCE_MISMATCH: 'NONCE_MISMATCH',
  OWNER_MISMATCH: 'OWNER_MISMATCH',
  CHAT_MISMATCH: 'CHAT_MISMATCH',
  INVALID_KEY: 'INVALID_KEY',
  PAGE_OUT_OF_RANGE: 'PAGE_OUT_OF_RANGE',
  RESUME_UNAVAILABLE: 'RESUME_UNAVAILABLE',
  RESUME_IN_PROGRESS: 'RESUME_IN_PROGRESS',
  RESUME_FAILED: 'RESUME_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

const ERROR_MESSAGES = Object.freeze({
  [SESSION_BROWSER_ERROR_CODES.INVALID_ACTION]: '会话操作无效，请重新打开会话列表。',
  [SESSION_BROWSER_ERROR_CODES.NONCE_MISMATCH]: '会话卡片已过期，请重新打开会话列表。',
  [SESSION_BROWSER_ERROR_CODES.OWNER_MISMATCH]: '无权操作该会话。',
  [SESSION_BROWSER_ERROR_CODES.CHAT_MISMATCH]: '该会话不属于当前聊天。',
  [SESSION_BROWSER_ERROR_CODES.INVALID_KEY]: '会话标识无效或已失效。',
  [SESSION_BROWSER_ERROR_CODES.PAGE_OUT_OF_RANGE]: '会话内容页码无效。',
  [SESSION_BROWSER_ERROR_CODES.RESUME_UNAVAILABLE]: '当前运行环境不支持会话切换。',
  [SESSION_BROWSER_ERROR_CODES.RESUME_IN_PROGRESS]: '正在切换会话，请稍后重试。',
  [SESSION_BROWSER_ERROR_CODES.RESUME_FAILED]: '会话切换失败，当前会话未改变。',
  [SESSION_BROWSER_ERROR_CODES.INTERNAL_ERROR]: '会话服务暂时不可用。',
});

const MAX_ID_LENGTH = 512;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_ACTION_ID_LENGTH = 1_024;
const MAX_TITLE_CHARS = 60;
const MAX_TITLE_BYTES = 180;
const OPAQUE_KEY_PATTERN = /^sk_[A-Za-z0-9_-]{24}$/u;
const ID_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/u;
const DISPLAY_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;
const LINE_BREAK_PATTERN = /\r\n?/gu;
const BOM_PATTERN = /\uFEFF/gu;
const WHITESPACE_PATTERN = /\s+/gu;
const ACTION_NAMES = new Set(['list', 'history', 'resume']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeIdentifier(value, maxLength = MAX_ID_LENGTH) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !ID_CONTROL_PATTERN.test(value)
  );
}

function inputError(code, message) {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

function codedError(code, message = ERROR_MESSAGES[code] ?? ERROR_MESSAGES.INTERNAL_ERROR) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function errorResult(code) {
  return {
    error: {
      code,
      message: ERROR_MESSAGES[code] ?? ERROR_MESSAGES[SESSION_BROWSER_ERROR_CODES.INTERNAL_ERROR],
    },
  };
}

function normalizeDisplayText(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value
    .replace(BOM_PATTERN, '')
    .replace(LINE_BREAK_PATTERN, '\n')
    .replace(DISPLAY_CONTROL_PATTERN, '');
  return normalized.trim().length > 0 ? normalized : null;
}

function clipTitle(text) {
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  let prefix = '';
  let chars = 0;
  let bytes = 0;
  let clipped = false;

  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (chars + 1 > MAX_TITLE_CHARS || bytes + characterBytes > MAX_TITLE_BYTES) {
      clipped = true;
      break;
    }
    prefix += character;
    chars += 1;
    bytes += characterBytes;
  }

  if (!clipped) {
    return prefix;
  }

  let shortened = '';
  let shortenedChars = 0;
  let shortenedBytes = 0;
  for (const character of prefix) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (
      shortenedChars + 1 > MAX_TITLE_CHARS - 1 ||
      shortenedBytes + characterBytes > MAX_TITLE_BYTES - ellipsisBytes
    ) {
      break;
    }
    shortened += character;
    shortenedChars += 1;
    shortenedBytes += characterBytes;
  }
  return `${shortened}${ellipsis}`;
}

function deriveTitle(record) {
  const preferred = record.messages[0]?.text ?? '新会话';
  const collapsed = preferred.replace(WHITESPACE_PATTERN, ' ').trim();
  return collapsed ? clipTitle(collapsed) : '新会话';
}

function splitUtf8(text, maxBytes) {
  const chunks = [];
  let chunk = '';
  let chunkBytes = 0;

  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (chunk.length > 0 && chunkBytes + characterBytes > maxBytes) {
      chunks.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += character;
    chunkBytes += characterBytes;
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }
  return chunks;
}

function viewByteLength(view) {
  return Buffer.byteLength(JSON.stringify(view), 'utf8');
}

function assertViewFits(view) {
  if (viewByteLength(view) > SESSION_BROWSER_MAX_VIEW_BYTES) {
    throw codedError(SESSION_BROWSER_ERROR_CODES.INTERNAL_ERROR, 'Session view exceeded its byte limit.');
  }
}

/**
 * Create an in-process session browser for exactly one bridge workspace.
 *
 * The instance keeps no disk state. A new instance always starts with an empty
 * index and a new nonce. Callers must only pass sessions created by this bridge
 * process to recordTurn/recordNewSession; auto-resumed sessions from an earlier
 * process must not be recorded here.
 */
export function createSessionBrowser() {
  const nonce = randomBytes(24).toString('base64url');
  const recordsBySessionId = new Map();
  const recordsByKey = new Map();
  let sequence = 0;
  let resumeInFlight = false;

  function nextSequence() {
    sequence += 1;
    return sequence;
  }

  function timestamp() {
    const value = Date.now();
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
  }

  function makeKey() {
    let key;
    do {
      key = `sk_${randomBytes(18).toString('base64url')}`;
    } while (recordsByKey.has(key));
    return key;
  }

  function assertOwnership(record, openId, chatId) {
    if (record.openId !== openId || record.chatId !== chatId) {
      throw codedError(
        SESSION_BROWSER_ERROR_CODES.CHAT_MISMATCH,
        'A session cannot be reassigned to another owner or chat.',
      );
    }
  }

  function createRecord({ sessionId, openId, chatId }) {
    const record = {
      key: makeKey(),
      sessionId,
      openId,
      chatId,
      createdAt: timestamp(),
      updatedAt: timestamp(),
      activitySequence: nextSequence(),
      version: 0,
      messages: [],
      historyLayout: null,
    };
    recordsBySessionId.set(sessionId, record);
    recordsByKey.set(record.key, record);
    return record;
  }

  function validateRecordInput(input, { requireTexts }) {
    if (!isPlainObject(input)) {
      throw inputError('INVALID_ARGUMENT', 'Session record input must be an object.');
    }
    const { sessionId, openId, chatId, userText, assistantText } = input;
    if (!isSafeIdentifier(sessionId, MAX_SESSION_ID_LENGTH)) {
      throw inputError('INVALID_ARGUMENT', 'sessionId must be a safe non-empty string.');
    }
    if (!isSafeIdentifier(openId)) {
      throw inputError('INVALID_ARGUMENT', 'openId must be a safe non-empty string.');
    }
    if (!isSafeIdentifier(chatId)) {
      throw inputError('INVALID_ARGUMENT', 'chatId must be a safe non-empty string.');
    }
    if (requireTexts) {
      if (typeof userText !== 'string') {
        throw inputError('INVALID_ARGUMENT', 'userText must be a string.');
      }
      if (
        assistantText !== undefined &&
        assistantText !== null &&
        typeof assistantText !== 'string'
      ) {
        throw inputError('INVALID_ARGUMENT', 'assistantText must be a string, null, or undefined.');
      }
    }
    return { sessionId, openId, chatId, userText, assistantText };
  }

  function validateCurrentSessionId(currentSessionId) {
    if (currentSessionId === undefined || currentSessionId === null) {
      return null;
    }
    if (!isSafeIdentifier(currentSessionId, MAX_SESSION_ID_LENGTH)) {
      throw inputError('INVALID_ARGUMENT', 'currentSessionId must be a safe non-empty string.');
    }
    return currentSessionId;
  }

  /**
   * Register a session created in this process before it has a completed turn.
   * This is intended for /new and other explicit creation points.
   */
  function recordNewSession(input) {
    const parsed = validateRecordInput(input, { requireTexts: false });
    const existing = recordsBySessionId.get(parsed.sessionId);
    if (existing) {
      assertOwnership(existing, parsed.openId, parsed.chatId);
      return { key: existing.key, updatedAt: existing.updatedAt };
    }
    const record = createRecord(parsed);
    return { key: record.key, updatedAt: record.updatedAt };
  }

  /**
   * Record one completed turn for a session newly created by this bridge
   * process. Only userText and the final assistantText are retained.
   */
  function recordTurn(input) {
    const parsed = validateRecordInput(input, { requireTexts: true });
    let record = recordsBySessionId.get(parsed.sessionId);
    if (record) {
      assertOwnership(record, parsed.openId, parsed.chatId);
    } else {
      record = createRecord({
        sessionId: parsed.sessionId,
        openId: parsed.openId,
        chatId: parsed.chatId,
      });
    }

    const userText = normalizeDisplayText(parsed.userText);
    const assistantText = normalizeDisplayText(parsed.assistantText);
    record.updatedAt = timestamp();
    record.activitySequence = nextSequence();
    if (userText !== null) {
      record.messages.push({ role: 'user', text: userText });
    }
    if (assistantText !== null) {
      record.messages.push({ role: 'assistant', text: assistantText });
    }
    if (userText !== null || assistantText !== null) {
      record.version += 1;
      record.historyLayout = null;
    }
    return { key: record.key, updatedAt: record.updatedAt };
  }

  function buildListPage({ openId, chatId, currentSessionId, page }) {
    const matches = Array.from(recordsBySessionId.values())
      .filter((record) => record.openId === openId && record.chatId === chatId)
      .sort(
        (left, right) =>
          right.updatedAt - left.updatedAt ||
          right.activitySequence - left.activitySequence,
      );
    const totalPages = Math.ceil(matches.length / SESSION_BROWSER_LIST_PAGE_SIZE);
    if (page > 0 && page >= totalPages) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.PAGE_OUT_OF_RANGE);
    }

    const start = page * SESSION_BROWSER_LIST_PAGE_SIZE;
    const items = matches
      .slice(start, start + SESSION_BROWSER_LIST_PAGE_SIZE)
      .map((record) => ({
        key: record.key,
        title: deriveTitle(record),
        current: record.sessionId === currentSessionId,
        updatedAt: record.updatedAt,
      }));
    const view = {
      kind: 'list',
      page,
      hasNext: (page + 1) * SESSION_BROWSER_LIST_PAGE_SIZE < matches.length,
      items,
      title: '最近会话',
      nonce,
    };
    assertViewFits(view);
    return view;
  }

  function buildHistoryLayout(record) {
    if (record.historyLayout?.version === record.version) {
      return record.historyLayout;
    }

    const segments = [];
    for (const message of record.messages) {
      for (const text of splitUtf8(message.text, SESSION_BROWSER_MAX_SEGMENT_BYTES)) {
        segments.push({ role: message.role, text });
      }
    }

    const title = deriveTitle(record);
    const pages = [];
    if (segments.length === 0) {
      pages.push([]);
    } else {
      let cursor = 0;
      while (cursor < segments.length) {
        const page = pages.length;
        const pageSegments = [];
        while (cursor < segments.length && pageSegments.length < SESSION_BROWSER_HISTORY_PAGE_SIZE) {
          const candidateSegments = [...pageSegments, segments[cursor]];
          const candidateView = {
            kind: 'history',
            page,
            // false is one UTF-8 byte longer than true, so this is conservative.
            hasNext: false,
            items: candidateSegments,
            title,
            key: record.key,
            current: false,
            nonce,
          };
          if (viewByteLength(candidateView) > SESSION_BROWSER_MAX_VIEW_BYTES) {
            if (pageSegments.length === 0) {
              throw codedError(SESSION_BROWSER_ERROR_CODES.INTERNAL_ERROR);
            }
            break;
          }
          pageSegments.push(segments[cursor]);
          cursor += 1;
        }
        pages.push(pageSegments);
      }
    }

    const layout = { version: record.version, title, pages };
    record.historyLayout = layout;
    return layout;
  }

  function buildHistoryPage({ record, page, currentSessionId }) {
    const layout = buildHistoryLayout(record);
    if (page >= layout.pages.length) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.PAGE_OUT_OF_RANGE);
    }
    const items = layout.pages[page].map(({ role, text }) => ({ role, text }));
    const view = {
      kind: 'history',
      page,
      hasNext: page + 1 < layout.pages.length,
      items,
      title: layout.title,
      key: record.key,
      current: record.sessionId === currentSessionId,
      nonce,
    };
    assertViewFits(view);
    return view;
  }

  /**
   * Return page 0 of the current user/chat session list.
   * Additional pages are requested through handleAction({ action: 'list', ... }).
   */
  function list(input) {
    if (!isPlainObject(input)) {
      throw inputError('INVALID_ARGUMENT', 'list input must be an object.');
    }
    const { chatId } = input;
    const openId = input.openId ?? input.ownerOpenId;
    if (
      input.openId !== undefined &&
      input.ownerOpenId !== undefined &&
      input.openId !== input.ownerOpenId
    ) {
      throw inputError('INVALID_ARGUMENT', 'openId and ownerOpenId must match.');
    }
    if (!isSafeIdentifier(openId)) {
      throw inputError('INVALID_ARGUMENT', 'openId must be a safe non-empty string.');
    }
    if (!isSafeIdentifier(chatId)) {
      throw inputError('INVALID_ARGUMENT', 'chatId must be a safe non-empty string.');
    }
    const currentSessionId = validateCurrentSessionId(input.currentSessionId);
    return buildListPage({ openId, chatId, currentSessionId, page: 0 });
  }

  function parseAction(action) {
    if (!isPlainObject(action)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    const { action: actionName, key, page, nonce: actionNonce, openId, chatId, messageId, eventId } =
      action;
    if (!ACTION_NAMES.has(actionName)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (!Number.isInteger(page) || page < 0) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (!isSafeIdentifier(actionNonce, 256)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (!isSafeIdentifier(openId)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (!isSafeIdentifier(chatId)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (!isSafeIdentifier(messageId, MAX_ACTION_ID_LENGTH)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (eventId !== undefined && !isSafeIdentifier(eventId, MAX_ACTION_ID_LENGTH)) {
      throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
    }
    if (actionName === 'history' || actionName === 'resume') {
      if (typeof key !== 'string' || !OPAQUE_KEY_PATTERN.test(key)) {
        throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_KEY);
      }
    }
    return { actionName, key, page, actionNonce, openId, chatId };
  }

  /**
   * Handle a card action. Resolves to either a display view or
   * { error: { code, message } }. No remote exception text is returned.
   */
  async function handleAction(action, context) {
    try {
      const parsed = parseAction(action);
      if (!isPlainObject(context) || !isSafeIdentifier(context.ownerOpenId)) {
        throw codedError(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
      }
      if (parsed.actionNonce !== nonce) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.NONCE_MISMATCH);
      }
      if (parsed.openId !== context.ownerOpenId) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.OWNER_MISMATCH);
      }
      let currentSessionId;
      try {
        currentSessionId = validateCurrentSessionId(context.currentSessionId);
      } catch {
        return errorResult(SESSION_BROWSER_ERROR_CODES.INVALID_ACTION);
      }

      if (parsed.actionName === 'list') {
        return buildListPage({
          openId: parsed.openId,
          chatId: parsed.chatId,
          currentSessionId,
          page: parsed.page,
        });
      }

      const record = recordsByKey.get(parsed.key);
      if (!record) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.INVALID_KEY);
      }
      if (record.openId !== context.ownerOpenId) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.OWNER_MISMATCH);
      }
      if (record.chatId !== parsed.chatId) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.CHAT_MISMATCH);
      }

      if (parsed.actionName === 'history') {
        return buildHistoryPage({ record, page: parsed.page, currentSessionId });
      }

      if (typeof context.resume !== 'function') {
        return errorResult(SESSION_BROWSER_ERROR_CODES.RESUME_UNAVAILABLE);
      }
      if (resumeInFlight) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.RESUME_IN_PROGRESS);
      }

      buildHistoryPage({ record, page: 0, currentSessionId });
      resumeInFlight = true;
      let resumed;
      try {
        resumed = await Promise.resolve().then(() => context.resume(record.sessionId));
      } catch {
        return errorResult(SESSION_BROWSER_ERROR_CODES.RESUME_FAILED);
      } finally {
        resumeInFlight = false;
      }
      if (resumed === false) {
        return errorResult(SESSION_BROWSER_ERROR_CODES.RESUME_FAILED);
      }
      return buildHistoryPage({
        record,
        page: 0,
        currentSessionId: record.sessionId,
      });
    } catch (error) {
      if (error && typeof error.code === 'string' && ERROR_MESSAGES[error.code]) {
        return errorResult(error.code);
      }
      return errorResult(SESSION_BROWSER_ERROR_CODES.INTERNAL_ERROR);
    }
  }

  return {
    recordTurn,
    recordNewSession,
    list,
    handleAction,
  };
}
