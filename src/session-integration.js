const DEFAULT_DEDUPE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_DEDUPE_ENTRIES = 2048;
const ID_CONTROL = /[\u0000-\u001f\u007f]/u;

export class SessionIntegrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionIntegrationError';
    this.code = code;
  }
}

function fixedError(code, message) {
  return new SessionIntegrationError(code, message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeId(value, maxLength = 256) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !ID_CONTROL.test(value)
  );
}

function explicitErrorText(result) {
  const error = result?.error;
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim().slice(0, 200);
  }
  if (isObject(error) && typeof error.message === 'string' && error.message.trim().length > 0) {
    return error.message.trim().slice(0, 200);
  }
  if (typeof result?.message === 'string' && result.message.trim().length > 0) {
    return result.message.trim().slice(0, 200);
  }
  return '会话操作未完成，请稍后重试。';
}

function normalizeAuthorization(value) {
  if (!isObject(value) || value.authorized === false) {
    return null;
  }
  if (
    !isSafeId(value.id, 1024) ||
    !isSafeId(value.ownerOpenId) ||
    !isSafeId(value.chatId) ||
    !isSafeId(value.messageId, 1024) ||
    !isObject(value.action)
  ) {
    return null;
  }
  return {
    id: value.id,
    ownerOpenId: value.ownerOpenId,
    chatId: value.chatId,
    messageId: value.messageId,
    action: value.action,
  };
}

function normalizeContext(value) {
  if (!isObject(value) || typeof value.busy !== 'boolean') {
    return null;
  }
  if (value.currentSessionId !== null && !isSafeId(value.currentSessionId)) {
    return null;
  }
  return {
    currentSessionId: value.currentSessionId ?? null,
    busy: value.busy,
  };
}

export function createSessionIntegration({
  browser,
  feishu,
  authorizeAction,
  getTurnContext,
  resumeSession,
  logger = null,
  now = Date.now,
  dedupeTtlMs = DEFAULT_DEDUPE_TTL_MS,
  maxDedupeEntries = DEFAULT_MAX_DEDUPE_ENTRIES,
}) {
  if (
    !browser ||
    typeof browser.recordTurn !== 'function' ||
    typeof browser.list !== 'function' ||
    typeof browser.handleAction !== 'function'
  ) {
    throw fixedError('SESSION_BROWSER_INVALID', 'Session browser is unavailable.');
  }
  if (
    !feishu ||
    typeof feishu.onSessionAction !== 'function' ||
    typeof feishu.sendSessionCard !== 'function' ||
    typeof feishu.updateSessionCard !== 'function'
  ) {
    throw fixedError('FEISHU_SESSION_API_INVALID', 'Session card support is unavailable.');
  }
  if (
    typeof authorizeAction !== 'function' ||
    typeof getTurnContext !== 'function' ||
    typeof resumeSession !== 'function' ||
    !Number.isFinite(dedupeTtlMs) ||
    dedupeTtlMs <= 0 ||
    !Number.isSafeInteger(maxDedupeEntries) ||
    maxDedupeEntries <= 0
  ) {
    throw fixedError('SESSION_INTEGRATION_INVALID', 'Session integration dependencies are invalid.');
  }

  const seen = new Map();
  let started = false;
  let stopped = false;
  let unregister = null;
  let actionTail = Promise.resolve();

  function log(level, event) {
    try {
      logger?.[level]?.(event);
    } catch {
      // Logging must not change action outcomes.
    }
  }

  function pruneSeen(at) {
    for (const [key, expiresAt] of seen) {
      if (expiresAt <= at) {
        seen.delete(key);
      }
    }
    while (seen.size >= maxDedupeEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  function remember(key) {
    const at = now();
    pruneSeen(at);
    const expiresAt = seen.get(key);
    if (expiresAt !== undefined && expiresAt > at) {
      return false;
    }
    seen.set(key, at + dedupeTtlMs);
    return true;
  }

  async function loadContext(auth) {
    let context;
    try {
      context = normalizeContext(await getTurnContext({
        ownerOpenId: auth.ownerOpenId,
        chatId: auth.chatId,
      }));
    } catch {
      context = null;
    }
    if (!context) {
      throw fixedError('SESSION_CONTEXT_UNAVAILABLE', 'Unable to verify the current chat.');
    }
    return context;
  }

  async function runAction(rawAction) {
    let authorization;
    try {
      authorization = normalizeAuthorization(await authorizeAction(rawAction));
    } catch {
      log('warn', 'session_action_auth_failed');
      return;
    }
    if (!authorization) {
      log('warn', 'session_action_unauthorized');
      return;
    }
    if (!remember(`${authorization.ownerOpenId}\u0000${authorization.id}`)) {
      log('info', 'session_action_duplicate');
      return;
    }

    let context;
    try {
      context = await loadContext(authorization);
    } catch (error) {
      const message = error instanceof SessionIntegrationError
        ? error.message
        : '无法确认当前聊天，请稍后重试。';
      try {
        if (typeof feishu.sendText === 'function') {
          await feishu.sendText(authorization.chatId, message);
        }
      } catch {
        log('warn', 'session_action_error_delivery_failed');
      }
      log('warn', 'session_action_context_failed');
      return;
    }
    let actionResult;
    try {
      actionResult = await browser.handleAction(authorization.action, {
        ownerOpenId: authorization.ownerOpenId,
        currentSessionId: context.currentSessionId,
        resume: async (sessionId) => {
          if (!isSafeId(sessionId)) {
            throw fixedError('SESSION_ID_INVALID', '会话标识无效。');
          }
          const live = await loadContext(authorization);
          if (live.busy) {
            throw fixedError('SESSION_TURN_BUSY', '当前任务仍在执行，请稍后再切换会话。');
          }
          const resumed = await resumeSession(sessionId, {
            ownerOpenId: authorization.ownerOpenId,
            chatId: authorization.chatId,
          });
          const resumedId = typeof resumed === 'string' ? resumed : resumed?.sessionId;
          if (resumedId !== sessionId) {
            throw fixedError('SESSION_RESUME_MISMATCH', '会话恢复结果与所选记录不一致。');
          }
          return resumed;
        },
      });
    } catch (error) {
      const message = error instanceof SessionIntegrationError
        ? error.message
        : '会话操作未完成，请稍后重试。';
      try {
        if (typeof feishu.sendText === 'function') {
          await feishu.sendText(authorization.chatId, message);
        }
      } catch {
        log('warn', 'session_action_error_delivery_failed');
      }
      log('warn', error instanceof SessionIntegrationError
        ? 'session_action_rejected'
        : 'session_action_failed');
      return;
    }

    const isExplicitError = isObject(actionResult) && actionResult.error !== undefined;
    const view = isObject(actionResult?.view) ? actionResult.view : actionResult;
    try {
      if (isExplicitError && !isObject(actionResult.view)) {
        if (typeof feishu.sendText === 'function') {
          await feishu.sendText(authorization.chatId, explicitErrorText(actionResult));
        } else {
          await feishu.updateSessionCard(authorization.messageId, view);
        }
      } else {
        if (!isObject(view)) {
          throw fixedError('SESSION_VIEW_INVALID', '会话视图无效。');
        }
        await feishu.updateSessionCard(authorization.messageId, view);
      }
    } catch {
      log('warn', 'session_card_update_failed');
    }
  }

  function enqueue(rawAction) {
    actionTail = actionTail.then(
      () => runAction(rawAction),
      () => runAction(rawAction),
    );
    actionTail = actionTail.catch(() => {
      log('warn', 'session_action_unhandled');
    });
  }

  function onAction(rawAction) {
    if (stopped) return;
    enqueue(rawAction);
  }

  function start() {
    if (started) return;
    if (stopped) {
      throw fixedError('SESSION_INTEGRATION_STOPPED', 'Session integration is stopped.');
    }
    started = true;
    const registration = feishu.onSessionAction(onAction);
    unregister = typeof registration === 'function' ? registration : null;
  }

  async function openSessions({ ownerOpenId, chatId, currentSessionId = null }) {
    if (
      !isSafeId(ownerOpenId) ||
      !isSafeId(chatId) ||
      (currentSessionId !== null && !isSafeId(currentSessionId))
    ) {
      throw fixedError('SESSION_LIST_INVALID', 'Session list request is invalid.');
    }
    const view = await browser.list({ openId: ownerOpenId, chatId, currentSessionId });
    if (!isObject(view)) {
      throw fixedError('SESSION_VIEW_INVALID', 'Session list view is invalid.');
    }
    await feishu.sendSessionCard(chatId, view);
    return view;
  }

  function recordTurn(input) {
    return browser.recordTurn(input);
  }

  function recordNewSession(input) {
    if (typeof browser.recordNewSession !== 'function') {
      return undefined;
    }
    return browser.recordNewSession(input);
  }

  async function flush() {
    await actionTail;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (unregister) {
      try {
        unregister();
      } catch {
        // Listener cleanup is best effort during shutdown.
      }
      unregister = null;
    }
  }

  return {
    start,
    stop,
    openSessions,
    recordTurn,
    recordNewSession,
    flush,
  };
}
