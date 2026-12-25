import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { createDedupeStore, createRuntimeStatusStore } from './bridge-state.js';
import { classifyMenu, classifyMessage, inspectGroupMessage } from './bridge-events.js';
import { MENU_HELP_TEXT } from './bridge-menu.js';
import {
  ATTACHMENT_RECEIVED_TEXT,
  createAttachmentContext,
  isWaitingForFileReply,
} from './attachment-context.js';
import { isOutgoingPath } from './files.js';
import { parseFeishuPost } from './feishu-post.js';

const DEFAULT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_DEDUPE_ENTRIES = 10_000;
const DEFAULT_MAX_QUEUE_SIZE = 1_000;
const DEFAULT_MAX_CONTENT_CHARS = 256 * 1024;

const MESSAGES = Object.freeze({
  resetDone: '已新建会话',
  resetFailed: '会话重置失败，请稍后重试。',
  sessionsUnavailable: '当前无法打开会话列表，请稍后重试。',
  attachmentFailed: '附件下载或保存失败，本次未调用 Copilot。',
  unsupported: '请发送文字、图片或普通文件，也可以把说明和附件一起发送。',
  unsupportedPost: '这条图文消息无法完整接收。请单独发送图片或普通文件，不要发送文件夹。',
  tooManyAttachments: '每条消息最多接收 5 个附件，请分开发送。',
  invalidContent: '消息内容无法识别，本次未调用 Copilot。',
  tooLarge: '消息内容过大，本次未处理。',
  statePersistFailed: '本地状态保存失败，本次消息未处理。',
  copilotFailed: '处理失败，请稍后重试。',
  copilotPartialFailed: '生成未能完成，请稍后重试。',
  copilotTimeout: '处理超时，本次未返回可显示内容。',
  copilotEmpty: 'Copilot 未返回可显示的内容。',
  copilotModelUnavailable:
    '当前固定的 Copilot 默认模型不可用，请联系管理员检查模型配置后重试。',
});

const MAX_ATTACHMENTS = 5;
const SAFE_KEY = /^[A-Za-z0-9._-]{1,256}$/;
const SAFE_COPILOT_ERROR_CODE = /^COPILOT_[A-Z0-9_]{1,80}$/;
const BOT_REPLY_PREFIX = '【机器人任务回执】';

function emit(logger, level, event, fields = {}) {
  try {
    logger?.[level]?.(event, fields);
  } catch {
    // Logging must never affect message handling.
  }
}

function fixedError(code) {
  return new Error(code);
}

function requireMethod(object, method, code) {
  if (!object || typeof object[method] !== 'function') {
    throw fixedError(code);
  }
}

function copilotErrorCode(error) {
  try {
    return error &&
      typeof error === 'object' &&
      typeof error.code === 'string'
      ? error.code
      : null;
  } catch {
    return null;
  }
}

function safeCopilotErrorCode(error) {
  const code = copilotErrorCode(error);
  return code && SAFE_COPILOT_ERROR_CODE.test(code)
    ? code
    : 'COPILOT_UNKNOWN';
}

function copilotPartialOutput(error) {
  try {
    return error &&
      typeof error === 'object' &&
      typeof error.partialText === 'string'
      ? error.partialText
      : null;
  } catch {
    return null;
  }
}

function isSafeResourceKey(value) {
  return typeof value === 'string' && SAFE_KEY.test(value);
}

async function inboxRelativePath(workspace, localPath) {
  const canonicalRoot = await realpath(path.resolve(workspace));
  const canonicalFile = await realpath(path.resolve(localPath));
  const nativeRelative = path.relative(canonicalRoot, canonicalFile);

  if (
    nativeRelative.length === 0 ||
    nativeRelative === '..' ||
    nativeRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(nativeRelative)
  ) {
    throw fixedError('receipt_path_outside_workspace');
  }

  const segments = nativeRelative.split(path.sep);
  if (
    segments.length < 3 ||
    segments[0] !== 'lark_file' ||
    !segments[1].startsWith('msg-') ||
    segments.some(
      (segment) => segment.length === 0 || segment === '.' || segment === '..',
    )
  ) {
    throw fixedError('receipt_path_not_in_lark_file');
  }

  const relativePath = segments.join('/');
  const unsafeInboundPath =
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(relativePath) ||
    relativePath.startsWith('~') ||
    relativePath.includes('\\') ||
    relativePath.includes(':') ||
    segments.some(
      (segment) =>
        segment.startsWith('.') ||
        /[<>:"|?*]/u.test(segment) ||
        /[. ]$/u.test(segment) ||
        Buffer.byteLength(segment, 'utf8') > 255,
    );
  if (unsafeInboundPath) {
    throw fixedError('receipt_path_unsafe');
  }
  return relativePath;
}

function parseJsonObject(content) {
  if (typeof content !== 'string' || content.length === 0) {
    throw fixedError('invalid_content');
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw fixedError('invalid_content');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw fixedError('invalid_content');
  }
  return parsed;
}

function validateOptions(options) {
  if (!options || typeof options !== 'object') {
    throw fixedError('invalid_bridge_options');
  }

  const { config, feishu, copilot, files, ownerBinding, clock, logger } = options;
  const configuredOwnerIds = config?.allowedOpenIds;
  if (
    !config ||
    typeof config !== 'object' ||
    typeof config.workspace !== 'string' ||
    !path.isAbsolute(config.workspace) ||
    !Array.isArray(configuredOwnerIds) ||
    configuredOwnerIds.length > 1
  ) {
    throw fixedError('invalid_bridge_config');
  }

  for (const method of [
    'createReply',
    'sendText',
    'sendFile',
    'download',
    'stop',
  ]) {
    requireMethod(feishu, method, 'invalid_feishu_dependency');
  }
  for (const method of ['ask', 'reset', 'stop']) {
    requireMethod(copilot, method, 'invalid_copilot_dependency');
  }
  for (const method of ['saveIncoming', 'readOutgoing']) {
    requireMethod(files, method, 'invalid_files_dependency');
  }
  requireMethod(ownerBinding, 'authorizeMessage', 'invalid_owner_binding_dependency');
  requireMethod(ownerBinding, 'getOwnerOpenId', 'invalid_owner_binding_dependency');
  if (clock !== undefined && typeof clock !== 'function') {
    throw fixedError('invalid_bridge_clock');
  }
  if (
    logger !== undefined &&
    (logger === null || typeof logger !== 'object')
  ) {
    throw fixedError('invalid_bridge_logger');
  }

  return {
    workspace: path.resolve(config.workspace),
  };
}

export async function createBridge(options) {
  const { workspace } = validateOptions(options);
  const {
    feishu,
    copilot,
    files,
    ownerBinding,
    groupCollaboration = null,
    createGroupCopilot = null,
    sessionIntegration = null,
    createdSessionIds = null,
    statePath = null,
    statusPath = null,
    dedupeTtlMs = DEFAULT_DEDUPE_TTL_MS,
    maxDedupeEntries = DEFAULT_MAX_DEDUPE_ENTRIES,
    maxQueueSize = DEFAULT_MAX_QUEUE_SIZE,
    maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
    clock = Date.now,
    logger = null,
  } = options;

  if (
    !Number.isFinite(dedupeTtlMs) ||
    dedupeTtlMs <= 0 ||
    !Number.isSafeInteger(maxDedupeEntries) ||
    maxDedupeEntries <= 0 ||
    !Number.isSafeInteger(maxQueueSize) ||
    maxQueueSize <= 0 ||
    !Number.isSafeInteger(maxContentChars) ||
    maxContentChars <= 0
  ) {
    throw fixedError('invalid_bridge_limits');
  }
  if (statePath !== null && (typeof statePath !== 'string' || !path.isAbsolute(statePath))) {
    throw fixedError('invalid_state_path');
  }
  if (
    statusPath !== null &&
    (typeof statusPath !== 'string' || !path.isAbsolute(statusPath))
  ) {
    throw fixedError('invalid_status_path');
  }

  if (statePath && statusPath && path.resolve(statePath) === path.resolve(statusPath)) {
    throw fixedError('conflicting_state_paths');
  }
  if (sessionIntegration !== null) {
    for (const method of ['openSessions', 'recordTurn']) {
      requireMethod(sessionIntegration, method, 'invalid_session_integration');
    }
  }
  if (groupCollaboration !== null && typeof groupCollaboration.acceptReply !== 'function') {
    throw fixedError('invalid_group_collaboration');
  }
  if (createGroupCopilot !== null && typeof createGroupCopilot !== 'function') {
    throw fixedError('invalid_group_copilot_factory');
  }

  const warn = (event) => emit(logger, 'warn', event);
  const dedupe = createDedupeStore({
    statePath,
    ttlMs: dedupeTtlMs,
    maxEntries: maxDedupeEntries,
    now: clock,
    warn,
  });
  await dedupe.load();
  const runtimeStatus = createRuntimeStatusStore({
    statusPath,
    now: clock,
    warn,
  });
  await runtimeStatus.initialize();

  const queue = [];
  const attachmentContext = createAttachmentContext();
  let accepting = true;
  let forceStopping = false;
  let workerRunning = false;
  let activeTask = false;
  let activeQueueTask = null;
  let currentTaskFailure = null;
  let workerPromise = Promise.resolve();
  let stopPromise = null;
  const authorizations = new Set();
  const activeChatsByOwner = new Map();
  const consumedBotReplies = new Set();
  let activeGroupController = null;
  const processCreatedSessionIds =
    createdSessionIds instanceof Set ? createdSessionIds : new Set();
  const stopFeishuOnce = stopOnce(feishu, 'feishu_stop_failed');
  const stopCopilotOnce = stopOnce(copilot, 'copilot_stop_failed');

  function pendingCount() {
    return queue.length + (activeTask ? 1 : 0);
  }

  function markTaskFailure(category) {
    if (currentTaskFailure === null) {
      currentTaskFailure = category;
    }
  }

  async function sendPlainText(chatId, text, stage) {
    try {
      await feishu.sendText(chatId, text);
      return true;
    } catch {
      emit(logger, 'error', 'text_delivery_failed', { stage });
      return false;
    }
  }

  async function sendOpenIdText(openId, text, stage) {
    try {
      if (typeof feishu.sendTextToOpenId !== 'function') {
        throw fixedError('missing_send_text_to_open_id');
      }
      await feishu.sendTextToOpenId(openId, text);
      return true;
    } catch {
      emit(logger, 'error', 'text_delivery_failed', { stage });
      return false;
    }
  }

  function messageTarget(chatId) {
    return { kind: 'message', chatId };
  }

  function currentOwnerOpenId() {
    try {
      const ownerOpenId = ownerBinding.getOwnerOpenId();
      return typeof ownerOpenId === 'string' && ownerOpenId.length > 0
        ? ownerOpenId
        : null;
    } catch {
      return null;
    }
  }

  function ownerTarget() {
    const openId = currentOwnerOpenId();
    if (!openId) throw fixedError('owner_not_bound');
    return { kind: 'owner', openId };
  }

  async function sendTargetText(target, text, stage) {
    if (target.kind === 'owner') {
      return sendOpenIdText(target.openId, text, stage);
    }
    return sendPlainText(target.chatId, text, stage);
  }

  async function finishReply(reply, chatId, text, stage) {
    if (reply) {
      try {
        await reply.finish(text);
        return;
      } catch {
        emit(logger, 'warn', 'reply_finish_failed', { stage });
      }
    }

    const delivered = await sendPlainText(chatId, text, 'fallback');
    if (delivered) {
      emit(logger, 'info', 'final_reply_fallback_sent', { stage });
    } else if (stage === 'final') {
      markTaskFailure('final_reply_failed');
    }
  }

  async function cancelReply(reply) {
    if (!reply || typeof reply.cancel !== 'function') return;
    try {
      await reply.cancel({ recall: true });
    } catch {
      emit(logger, 'warn', 'reply_cancel_failed');
    }
  }

  function usageNotice(value) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
    if (!value || typeof value !== 'object') return null;
    return typeof value.text === 'string' && value.text.trim().length > 0
      ? value.text.trim()
      : null;
  }

  function normalizeCopilotResult(result) {
    if (typeof result === 'string') {
      return {
        text: result,
        usage: null,
        sessionId: null,
        sessionCreated: false,
      };
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return {
        text: '',
        usage: null,
        sessionId: null,
        sessionCreated: false,
      };
    }
    const text = [result.text, result.content, result.message]
      .find((value) => typeof value === 'string') ?? '';
    const sessionId = [result.sessionId, result.session?.sessionId, result.session?.id]
      .find((value) => typeof value === 'string' && value.length > 0) ?? null;
    const sessionCreated =
      result.sessionCreated === true ||
      result.created === true ||
      result.freshSession === true ||
      result.session?.created === true;
    return {
      text,
      usage: usageNotice(result.usage ?? result.usageResult),
      sessionId,
      sessionCreated,
    };
  }

  function normalizeSessionInfo(value) {
    if (typeof value === 'string' && value.length > 0) {
      return { sessionId: value, createdInProcess: false };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { sessionId: null, createdInProcess: false };
    }
    const sessionId = [value.sessionId, value.session?.sessionId, value.session?.id]
      .find((item) => typeof item === 'string' && item.length > 0) ?? null;
    return {
      sessionId,
      createdInProcess: value.createdInProcess === true || value.sessionCreated === true,
    };
  }

  async function getCopilotSessionInfo() {
    try {
      if (typeof copilot.getSessionInfo === 'function') {
        return normalizeSessionInfo(await copilot.getSessionInfo());
      }
      if (typeof copilot.getCurrentSessionId === 'function') {
        return normalizeSessionInfo(await copilot.getCurrentSessionId());
      }
    } catch {
      // Session introspection is best effort and must not change a reply.
    }
    return { sessionId: null, createdInProcess: false };
  }

  async function getCurrentSessionId() {
    const info = await getCopilotSessionInfo();
    return info.sessionId;
  }

  async function observeCopilotSession(result) {
    let sessionId = result.sessionId;
    let createdInProcess = result.sessionCreated;
    const info = await getCopilotSessionInfo();
    if (!sessionId && info.sessionId) sessionId = info.sessionId;
    if (info.createdInProcess) createdInProcess = true;
    if (sessionId && createdInProcess) {
      processCreatedSessionIds.add(sessionId);
    }
    return { sessionId, sessionCreated: createdInProcess };
  }

  function recordCompletedTurn(task, userText, assistantText, result) {
    if (!sessionIntegration || typeof sessionIntegration.recordTurn !== 'function') return;
    if (!result.sessionId || !processCreatedSessionIds.has(result.sessionId)) return;
    if (
      typeof task.ownerOpenId !== 'string' ||
      task.ownerOpenId.length === 0 ||
      typeof task.chatId !== 'string' ||
      task.chatId.length === 0
    ) {
      return;
    }
    try {
      const pending = sessionIntegration.recordTurn({
        sessionId: result.sessionId,
        openId: task.ownerOpenId,
        chatId: task.chatId,
        userText,
        assistantText,
      });
      void Promise.resolve(pending).catch(() => {
        emit(logger, 'warn', 'session_record_failed');
      });
    } catch {
      emit(logger, 'warn', 'session_record_failed');
    }
  }

  function combineFinalText(text, notice) {
    const cleanText = typeof text === 'string' ? text : '';
    if (cleanText.trim().length === 0) return notice ?? '';
    return notice ? `${cleanText}\n\n${notice}` : cleanText;
  }

  async function respondWithCopilot(
    task,
    text,
    attachments = [],
    caption = text,
    round = null,
    allowFileContinuation = true,
  ) {
    const { chatId, messageType } = task;
    const prompt = JSON.stringify({ message_type: messageType, text, attachments });
    const controller = round ? new AbortController() : null;
    if (
      round &&
      !attachmentContext.setRoundController(round.id, controller)
    ) {
      return 'cancelled';
    }

    let onAbort = null;
    try {
    let accumulated = '';
    const outputSegments = [];
    let currentSegment = null;
    let deliveredFile = false;
    // 一次只允许一条卡片更新在途。积压的增量合并成下一份完整快照，
    // 结束前等待在途更新，避免晚到的局部内容覆盖最终答复。
    let sentLength = 0;
    let pumpPromise = null;
    let streamClosed = false;
    let updateFailed = false;
    let cancelPromise = null;
    let reply = null;

    function isCancelled() {
      return Boolean(
        forceStopping ||
          controller?.signal.aborted ||
          (round &&
            !attachmentContext.isRoundRunning(round.id, controller)),
      );
    }

    function cancelExchange() {
      streamClosed = true;
      if (!reply || typeof reply.cancel !== 'function') {
        return Promise.resolve();
      }
      if (!cancelPromise) {
        cancelPromise = (async () => {
          if (pumpPromise) await pumpPromise;
          await cancelReply(reply);
        })();
      }
      return cancelPromise;
    }

    // 模型可按用户意图在同一有效轮次回传多份本机可读文件。
    // 收件聊天固定为本轮入站来源，模型不能指定目标。
    const sendFile = async (relativePath, isActive) => {
      const run = () =>
        deliverFile(
          chatId,
          relativePath,
          () => !isCancelled() && isActive(),
        );
      const result = round
        ? attachmentContext.runDelivery(round.id, relativePath, run)
        : run();
      const outcome = await result;
      if (outcome === 'sent') {
        deliveredFile = true;
      }
      return outcome;
    };

    try {
      const candidate = feishu.createReply(chatId);
      if (
        candidate &&
        typeof candidate.update === 'function' &&
        typeof candidate.finish === 'function'
      ) {
        reply = candidate;
      } else {
        emit(logger, 'warn', 'reply_create_invalid');
      }
    } catch {
      emit(logger, 'warn', 'reply_create_failed');
    }

    onAbort = () => {
      void cancelExchange();
    };
    controller?.signal.addEventListener('abort', onAbort, { once: true });

    if (reply && typeof reply.start === 'function') {
      try {
        await reply.start();
      } catch {
        emit(logger, 'warn', 'reply_start_failed');
      }
      if (isCancelled()) {
        await cancelExchange();
        return 'cancelled';
      }
    }

    function startPump() {
      if (
        pumpPromise ||
        !reply ||
        streamClosed ||
        isCancelled() ||
        updateFailed ||
        accumulated.length <= sentLength
      ) {
        return pumpPromise ?? Promise.resolve();
      }

      pumpPromise = (async () => {
        try {
          while (
            !streamClosed &&
            !isCancelled() &&
            !updateFailed &&
            accumulated.length > sentLength
          ) {
            const snapshot = accumulated;
            try {
              await reply.update(snapshot);
              sentLength = snapshot.length;
            } catch {
              updateFailed = true;
              emit(logger, 'warn', 'reply_update_failed', {
                stage: 'stream',
              });
            }
          }
        } finally {
          pumpPromise = null;
        }
      })();

      return pumpPromise;
    }

    const appendDelta = (delta, metadata) => {
      const messageId =
        metadata &&
        typeof metadata === 'object' &&
        typeof metadata.messageId === 'string'
          ? metadata.messageId
          : null;
      if (!currentSegment || currentSegment.messageId !== messageId) {
        if (accumulated.length > 0) {
          accumulated += '\n\n';
        }
        currentSegment = { messageId, text: '' };
        outputSegments.push(currentSegment);
      }
      currentSegment.text += delta;
      accumulated += delta;
    };

    const lastUsefulSegment = () => {
      for (let index = outputSegments.length - 1; index >= 0; index -= 1) {
        const text = outputSegments[index].text;
        if (text.trim().length > 0) {
          return text;
        }
      }
      return '';
    };

    const onDelta = (delta, metadata) => {
      if (
        streamClosed ||
        isCancelled() ||
        typeof delta !== 'string' ||
        delta.length === 0
      ) {
        return;
      }
      appendDelta(delta, metadata);
      if (reply && !updateFailed) {
        void startPump();
      }
    };

    async function closeStream() {
      streamClosed = true;
      if (pumpPromise) await pumpPromise;
    }

    let result;
    try {
      result = controller
        ? await copilot.ask(prompt, onDelta, sendFile, {
            signal: controller.signal,
          })
        : await copilot.ask(prompt, onDelta, sendFile);
      result = normalizeCopilotResult(result);
      const observed = await observeCopilotSession(result);
      result.sessionId = observed.sessionId;
      result.sessionCreated = observed.sessionCreated;
    } catch (error) {
      await closeStream();
      if (isCancelled()) {
        await cancelExchange();
        return 'cancelled';
      }
      const errorCode = copilotErrorCode(error);
      emit(logger, 'warn', 'copilot_ask_failed', {
        code: safeCopilotErrorCode(error),
      });
      const modelUnavailable =
        errorCode === 'COPILOT_MODEL_UNAVAILABLE';
      const reportedPartial = copilotPartialOutput(error);
      const usableText =
        reportedPartial === null ? lastUsefulSegment() : reportedPartial;
      const hasUsableText = usableText.trim().length > 0;
      const lifecycleStopped = [
        'COPILOT_TIMEOUT',
        'COPILOT_EMPTY_RESPONSE',
        'COPILOT_ABORTED',
        'COPILOT_STOPPED',
      ].includes(errorCode);
      const notice = usageNotice(error?.usage ?? error?.usageResult);
      const partialReply = combineFinalText(usableText, notice);

      if (!modelUnavailable && hasUsableText && lifecycleStopped) {
        await finishReply(reply, chatId, partialReply, 'final');
        if (round && !isCancelled()) {
          attachmentContext.completeRound(round.id);
        }
        return 'done';
      }

      markTaskFailure(
        modelUnavailable
          ? 'copilot_model_unavailable'
          : errorCode === 'COPILOT_TIMEOUT'
            ? 'copilot_timeout'
            : errorCode === 'COPILOT_EMPTY_RESPONSE'
              ? 'copilot_empty'
              : 'copilot_failed',
      );
      const failureMessage = modelUnavailable
        ? MESSAGES.copilotModelUnavailable
        : errorCode === 'COPILOT_TIMEOUT'
          ? MESSAGES.copilotTimeout
          : errorCode === 'COPILOT_EMPTY_RESPONSE'
            ? MESSAGES.copilotEmpty
            : MESSAGES.copilotFailed;
      const failureText = combineFinalText(
        hasUsableText
          ? `${usableText}\n\n${
              modelUnavailable
                ? MESSAGES.copilotModelUnavailable
                : MESSAGES.copilotPartialFailed
            }`
          : failureMessage,
        notice,
      );
      await finishReply(reply, chatId, failureText, 'error');
      if (round && !isCancelled()) {
        attachmentContext.completeRound(round.id);
      }
      return 'done';
    }

    await closeStream();
    if (isCancelled()) {
      await cancelExchange();
      return 'cancelled';
    }

    const resultText = result.text.trim().length > 0
      ? result.text
      : lastUsefulSegment();
    const assistantText = resultText.trim().length > 0 ? resultText : null;
    const finalText = combineFinalText(resultText, result.usage);
    if (!finalText) {
      if (deliveredFile) {
        await cancelReply(reply);
        recordCompletedTurn(task, text, null, result);
        if (round && !isCancelled()) {
          attachmentContext.completeRound(round.id);
        }
        return 'done';
      }
      emit(logger, 'warn', 'copilot_empty_response');
      markTaskFailure('copilot_empty');
      await finishReply(reply, chatId, MESSAGES.copilotEmpty, 'error');
      if (round && !isCancelled()) {
        attachmentContext.completeRound(round.id);
      }
      return 'done';
    }

    await finishReply(reply, chatId, finalText, 'final');
    if (round && allowFileContinuation && !isCancelled()) {
      attachmentContext.setAwaitingFile(
        round.chatId,
        isWaitingForFileReply(finalText)
          ? {
              text: round.text,
              caption: round.caption,
              messageType: round.messageType,
            }
          : null,
      );
    }
    recordCompletedTurn(task, text, assistantText, result);
    if (round && !isCancelled()) {
      attachmentContext.completeRound(round.id);
    }
    return 'done';
    } finally {
      controller?.signal.removeEventListener('abort', onAbort);
      if (round) {
        attachmentContext.releaseRoundController(round.id, controller);
      }
    }
  }
  function normalizeResetResult(value) {
    if (typeof value === 'string' && value.length > 0) {
      return { sessionId: value, sessionCreated: true };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { sessionId: null, sessionCreated: false };
    }
    const sessionId = [value.sessionId, value.session?.sessionId, value.session?.id]
      .find((item) => typeof item === 'string' && item.length > 0) ?? null;
    return {
      sessionId,
      sessionCreated: Boolean(sessionId),
    };
  }

  async function recordNewSession(task, resetResult) {
    if (
      !resetResult.sessionId ||
      !task ||
      typeof task.ownerOpenId !== 'string' ||
      typeof task.chatId !== 'string' ||
      !sessionIntegration ||
      typeof sessionIntegration.recordNewSession !== 'function'
    ) {
      return;
    }
    processCreatedSessionIds.add(resetResult.sessionId);
    try {
      await sessionIntegration.recordNewSession({
        sessionId: resetResult.sessionId,
        openId: task.ownerOpenId,
        chatId: task.chatId,
      });
    } catch {
      emit(logger, 'warn', 'session_record_failed');
    }
  }

  async function resetCopilotSession() {
    try {
      let resetResult = normalizeResetResult(await copilot.reset());
      const info = await getCopilotSessionInfo();
      if (!resetResult.sessionId && info.sessionId) {
        resetResult = { sessionId: info.sessionId, sessionCreated: info.createdInProcess };
      }
      if (resetResult.sessionId && resetResult.sessionCreated) {
        processCreatedSessionIds.add(resetResult.sessionId);
      }
      return { ok: true, resetResult };
    } catch (error) {
      emit(logger, 'warn', 'copilot_reset_failed', {
        code: safeCopilotErrorCode(error),
      });
      markTaskFailure('reset_failed');
      return { ok: false, resetResult: null };
    }
  }

  async function handleReset(target, task = null) {
    attachmentContext.clearAll();
    const { ok, resetResult } = await resetCopilotSession();
    if (ok) {
      await recordNewSession(task, resetResult);
    }
    const stage = target.kind === 'owner' ? 'menu_command' : 'command';
    const delivered = await sendTargetText(
      target,
      ok ? MESSAGES.resetDone : MESSAGES.resetFailed,
      stage,
    );
    if (!delivered) {
      markTaskFailure(
        ok ? 'reset_reply_failed' : 'reset_failure_reply_failed',
      );
    }
  }

  function brokerError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function hasActiveBridgeWork() {
    return Boolean(activeTask || workerRunning || queue.length > 0 || authorizations.size > 0);
  }

  async function getSessionActionContext({ ownerOpenId, chatId } = {}) {
    const owner = currentOwnerOpenId();
    const chats = owner ? activeChatsByOwner.get(owner) : null;
    if (
      !owner ||
      owner !== ownerOpenId ||
      !chats ||
      !chats.has(chatId)
    ) {
      throw brokerError('SESSION_CONTEXT_UNAVAILABLE', 'Session context is unavailable.');
    }
    return {
      currentSessionId: await getCurrentSessionId(),
      busy: hasActiveBridgeWork(),
    };
  }

  async function handleSessionResume(task) {
    try {
      if (forceStopping) {
        throw brokerError('COPILOT_STOPPED', 'Copilot adapter has been stopped.');
      }
      const resume = typeof copilot.resumeSession === 'function'
        ? copilot.resumeSession
        : copilot.resume;
      if (typeof resume !== 'function') {
        throw brokerError('COPILOT_RESUME_UNAVAILABLE', 'Session resume is unavailable.');
      }
      const result = await resume.call(copilot, task.sessionId);
      const info = normalizeSessionInfo(result);
      const actual = info.sessionId;
      if (actual !== task.sessionId) {
        throw brokerError('COPILOT_RESUME_MISMATCH', 'Session resume did not match.');
      }
      if (info.createdInProcess) {
        processCreatedSessionIds.add(actual);
      }
      attachmentContext.clearAll();
      task.resolve({
        sessionId: actual,
        createdInProcess: info.createdInProcess || processCreatedSessionIds.has(actual),
      });
    } catch (error) {
      task.reject(error);
    }
  }

  function resumeSession(sessionId, { ownerOpenId, chatId } = {}) {
    if (forceStopping) {
      return Promise.reject(brokerError('COPILOT_STOPPED', 'Bridge is stopping.'));
    }
    if (hasActiveBridgeWork()) {
      return Promise.reject(brokerError('SESSION_TURN_BUSY', 'A turn is still active.'));
    }
    const owner = currentOwnerOpenId();
    const chats = owner ? activeChatsByOwner.get(owner) : null;
    if (!owner || owner !== ownerOpenId || !chats || !chats.has(chatId)) {
      return Promise.reject(brokerError('SESSION_CONTEXT_UNAVAILABLE', 'Session context is unavailable.'));
    }
    return new Promise((resolve, reject) => {
      queue.push({
        kind: 'session_resume',
        sessionId,
        ownerOpenId,
        chatId,
        persisted: Promise.resolve(true),
        resolve,
        reject,
      });
      emit(logger, 'info', 'event_queued', { queueLength: queue.length });
      void runtimeStatus.setPending(pendingCount());
      kickWorker();
    });
  }
  async function handleSessions(task) {
    const ownerOpenId = task.ownerOpenId ?? currentOwnerOpenId();
    if (!sessionIntegration || !ownerOpenId) {
      markTaskFailure('sessions_unavailable');
      await sendPlainText(task.chatId, MESSAGES.sessionsUnavailable, 'command');
      return;
    }
    try {
      await sessionIntegration.openSessions({
        ownerOpenId,
        chatId: task.chatId,
        currentSessionId: await getCurrentSessionId(),
      });
    } catch (error) {
      const code = error && typeof error.code === 'string' &&
        /^SESSION_[A-Z0-9_]{1,80}$/.test(error.code)
        ? error.code
        : 'SESSION_UNAVAILABLE';
      emit(logger, 'warn', 'sessions_open_failed', { code });
      markTaskFailure('sessions_unavailable');
      await sendPlainText(task.chatId, MESSAGES.sessionsUnavailable, 'command');
    }
  }
  async function handleMenuHelp() {
    if (forceStopping) return;
    const delivered = await sendTargetText(
      ownerTarget(),
      MENU_HELP_TEXT,
      'menu_command',
    );
    if (!delivered) markTaskFailure('menu_reply_failed');
  }

  async function deliverFile(chatId, requestedPath, isActive = () => true) {
    let pathAllowed = false;
    try {
      pathAllowed = isOutgoingPath(requestedPath);
    } catch {
      pathAllowed = false;
    }
    if (!pathAllowed) return 'invalid_path';
    if (forceStopping || !isActive()) return 'cancelled';
    let outgoing;
    try {
      outgoing = await files.readOutgoing(workspace, requestedPath);
      if (
        !outgoing ||
        typeof outgoing !== 'object' ||
        typeof outgoing.fileName !== 'string' ||
        outgoing.fileName.length === 0 ||
        !Buffer.isBuffer(outgoing.data)
      ) {
        throw fixedError('invalid_outgoing_file');
      }
    } catch {
      emit(logger, 'warn', 'outgoing_read_failed');
      markTaskFailure('send_read_failed');
      return 'unavailable';
    }

    if (forceStopping || !isActive()) return 'cancelled';
    try {
      await feishu.sendFile(chatId, outgoing.fileName, outgoing.data);
      return 'sent';
    } catch {
      emit(logger, 'warn', 'outgoing_send_failed');
      markTaskFailure('send_transport_failed');
      return 'delivery_unknown';
    }
  }

  function parsedTextContent(task) {
    if (task?.kind !== 'text') return null;
    try {
      const parsed = parseJsonObject(task.content);
      return typeof parsed.text === 'string' ? parsed.text : null;
    } catch {
      return null;
    }
  }

  function canonicalTextCommand(text) {
    const command = text.trim();
    if (command === '/new' || command === '新建会话') return '/new';
    if (command === '/sessions' || command === '切换会话') return '/sessions';
    return null;
  }

  function isOrdinaryTextTask(task) {
    const text = parsedTextContent(task);
    return text !== null && canonicalTextCommand(text) === null;
  }

  function isPromptlessAttachment(task) {
    if (task?.kind !== 'attachment') return false;
    try {
      const parsed = parseJsonObject(task.content);
      let text;
      let resources;
      if (task.messageType === 'post') {
        ({ text, resources } = parseFeishuPost(parsed));
      } else {
        if (parsed.is_folder) return false;
        text = '';
        const image = task.messageType === 'image';
        resources = [{
          key: image ? parsed.image_key : parsed.file_key,
        }];
      }
      return (
        text.trim().length === 0 &&
        resources.length > 0 &&
        resources.length <= MAX_ATTACHMENTS &&
        resources.every(({ key }) => isSafeResourceKey(key))
      );
    } catch {
      return false;
    }
  }

  function hasQueuedAttachmentForRound(chatId, roundId) {
    return queue.some(
      (queued) =>
        queued.kind === 'attachment' &&
        queued.chatId === chatId &&
        queued.joinRoundId === roundId,
    );
  }

  async function retryInterruptedRound(chatId) {
    const available = attachmentContext.claimRetry(chatId);
    if (!available) return;
    const round = attachmentContext.startRetry(available.id);
    if (!round) {
      attachmentContext.releaseRetry(available.id);
      return;
    }
    try {
      await respondWithCopilot(
        { chatId: round.chatId, messageType: round.messageType },
        round.text,
        round.attachments,
        round.caption,
        round,
      );
    } catch {
      attachmentContext.dropRound(round.id);
      throw fixedError('round_retry_failed');
    }
  }

  async function handleText(task) {
    let parsed;
    try {
      parsed = parseJsonObject(task.content);
      if (typeof parsed.text !== 'string') throw fixedError('invalid_content');
    } catch {
      markTaskFailure('invalid_message');
      await sendPlainText(task.chatId, MESSAGES.invalidContent, 'message');
      return;
    }

    const command = canonicalTextCommand(parsed.text);
    if (command === '/new') {
      await handleReset(messageTarget(task.chatId), task);
      return;
    }
    if (command === '/sessions') {
      await handleSessions(task);
      return;
    }

    const round = attachmentContext.beginRound(task.chatId, {
      text: parsed.text,
      caption: parsed.text,
      messageType: 'text',
    });
    await respondWithCopilot(
      task,
      parsed.text,
      round.attachments,
      parsed.text,
      round,
    );
  }

  async function handleAttachments(task) {
    let text = '';
    let caption = '';
    let resources;
    try {
      const parsed = parseJsonObject(task.content);
      if (task.messageType === 'post') {
        ({ text, caption, resources } = parseFeishuPost(parsed));
      } else {
        if (parsed.is_folder) throw fixedError('unsupported_folder');
        const image = task.messageType === 'image';
        resources = [{
          type: task.messageType,
          key: image ? parsed.image_key : parsed.file_key,
          name: image ? undefined : parsed.file_name,
        }];
      }
      if ((!text && !resources.length) || resources.some(({ key }) => !isSafeResourceKey(key))) {
        throw fixedError('invalid_content');
      }
    } catch {
      markTaskFailure('invalid_message');
      await sendPlainText(task.chatId, task.messageType === 'post'
        ? MESSAGES.unsupportedPost : MESSAGES.invalidContent, 'message');
      return;
    }
    if (resources.length > MAX_ATTACHMENTS) {
      markTaskFailure('too_many_attachments');
      await sendPlainText(task.chatId, MESSAGES.tooManyAttachments, 'message');
      return;
    }

    const attachments = [];
    for (const resource of resources) {
      if (forceStopping) return;
      const attachment = await receiveResource(task, resource);
      if (!attachment) {
        if (task.joinRoundId) {
          attachmentContext.dropRound(task.joinRoundId);
        }
        return;
      }
      attachments.push(attachment);
    }
    if (forceStopping) return;

    if (!text.trim()) {
      if (task.joinRoundId) {
        attachmentContext.attachToRound(task.joinRoundId, attachments);
        if (!hasQueuedAttachmentForRound(task.chatId, task.joinRoundId)) {
          await retryInterruptedRound(task.chatId);
        }
      } else {
        attachmentContext.addPending(task.chatId, attachments);
        const waitingContinuation =
          task.awaitsContinuation &&
          attachmentContext.hasAwaitingFile(task.chatId);
        const queuedContinuation = waitingContinuation
          ? queue.some(
              (queued) =>
                queued.kind === 'attachment' &&
                queued.chatId === task.chatId &&
                queued.awaitsContinuation,
            )
          : false;
        if (waitingContinuation && !queuedContinuation) {
          const continuation =
            attachmentContext.claimAwaitingFile(task.chatId);
          if (continuation) {
            const round = attachmentContext.beginRound(task.chatId, {
              text: continuation.text,
              caption: continuation.caption,
              messageType: continuation.messageType,
            });
            await respondWithCopilot(
              task,
              round.text,
              round.attachments,
              round.caption,
              round,
              false,
            );
            return;
          }
        }
        if (!waitingContinuation && !task.joinsPendingText) {
          await sendPlainText(task.chatId, ATTACHMENT_RECEIVED_TEXT, 'message');
        }
      }
      return;
    }

    const round = attachmentContext.beginRound(task.chatId, {
      text,
      caption,
      messageType: task.messageType,
      attachments,
    });
    await respondWithCopilot(
      task,
      text,
      round.attachments,
      caption,
      round,
    );
  }

  async function receiveResource(task, { type, key, name }) {
    const fileName = typeof name === 'string' && name.trim() ? name : type;
    let stream;
    let localPath;
    try {
      stream = await feishu.download(task.messageId, key, type);
      if (
        !stream ||
        (typeof stream.pipe !== 'function' &&
          typeof stream[Symbol.asyncIterator] !== 'function')
      ) {
        throw fixedError('invalid_download_stream');
      }
      localPath = await files.saveIncoming(workspace, fileName, stream);
      if (typeof localPath !== 'string' || !path.isAbsolute(localPath)) {
        throw fixedError('invalid_incoming_path');
      }
    } catch {
      emit(logger, 'warn', 'attachment_processing_failed');
      markTaskFailure('attachment_failed');
      if (stream && typeof stream.destroy === 'function' && !stream.destroyed) {
        try {
          stream.destroy();
        } catch {
          // Stream cleanup is best effort and must not expose the original error.
        }
      }
      await sendPlainText(task.chatId, MESSAGES.attachmentFailed, 'message');
      return;
    }

    let relativePath;
    try {
      relativePath = await inboxRelativePath(workspace, localPath);
    } catch {
      emit(logger, 'warn', 'incoming_relative_path_rejected');
    }

    return {
      type,
      name: path.basename(localPath),
      relative_path: relativePath,
      local_path: localPath,
    };
  }

  function parseGroupInput(event) {
    const parsed = parseJsonObject(event.content);
    let text = '';
    let hasAttachments = false;
    if (event.messageType === 'text') {
      if (typeof parsed.text !== 'string') throw fixedError('invalid_content');
      text = parsed.text;
      for (const mention of event.mentions) {
        if (!mention || typeof mention.key !== 'string' || !mention.key) continue;
        const name = typeof mention.name === 'string' ? mention.name : '';
        const replacement = mention.id?.open_id === event.selfOpenId ? '' : (name ? `@${name}` : '');
        text = text.split(mention.key).join(replacement);
      }
    } else if (event.messageType === 'post') {
      const post = parsed.post ?? parsed;
      if (!post || typeof post !== 'object' || Array.isArray(post)) throw fixedError('invalid_post');
      const body = [post, post.zh_cn, post.en_us, post.ja_jp]
        .find((entry) => Array.isArray(entry?.content) || Array.isArray(entry?.content_v2)) ?? post;
      const lines = [];
      if (typeof body.title === 'string' && body.title) {
        lines.push(body.title);
      }
      hasAttachments = [parsed.files, post.files, body.files].some((files) => Array.isArray(files) && files.length > 0);
      if (body.content != null && !Array.isArray(body.content)) throw fixedError('invalid_post_content');
      const rows = body.content?.length ? body.content : body.content_v2 ?? [];
      if (!Array.isArray(rows)) throw fixedError('invalid_post_content');
      for (const row of rows) {
        if (!Array.isArray(row)) throw fixedError('invalid_post_row');
        let line = '';
        for (const element of row) {
          if (['text', 'md', 'code_block'].includes(element?.tag) && typeof element.text === 'string') {
            line += element.text;
          } else if (element?.tag === 'a') {
            if (typeof element.text === 'string') line += element.text;
            if (typeof element.href === 'string') line += ` ${element.href}`;
          } else if (element?.tag === 'at') {
            const target = event.mentions.find((mention) => mention?.id?.open_id === element.user_id);
            if (target && target.id?.open_id !== event.selfOpenId && typeof target.name === 'string') {
              line += `@${target.name}`;
            }
          } else if (['img', 'image', 'file', 'media'].includes(element?.tag)) {
            hasAttachments = true;
          }
        }
        lines.push(line);
      }
      text = lines.join('\n');
    } else if (event.messageType === 'image' || event.messageType === 'file') {
      hasAttachments = true;
    } else {
      throw fixedError('unsupported_message');
    }
    return {
      text: text.trim(),
      hasAttachments,
      originalOwnerMessage: event.senderType === 'user' && ['text', 'post'].includes(event.messageType)
        ? { source: 'feishu-owner-raw-v1', messageType: event.messageType, rawContent: event.content }
        : undefined,
    };
  }

  function isGroupManagementCommand(text) {
    const clean = text.trim();
    return clean.startsWith('/') || ['新建会话', '切换会话', '帮助'].includes(clean);
  }

  async function sendGroupReply(task, text) {
    if (task.senderType !== 'bot') return sendPlainText(task.chatId, text, 'group');
    if (typeof feishu.replyBotMention !== 'function') return false;
    const owner = currentOwnerOpenId();
    if (!owner || owner !== task.ownerOpenId || !await singleBoundOwner(task.chatId, owner)) return false;
    if (forceStopping || currentOwnerOpenId() !== owner) return false;
    const name = task.senderName || '机器人';
    try {
      await feishu.replyBotMention(task.id, task.senderOpenId, name, `${BOT_REPLY_PREFIX}\n${text}`);
      return true;
    } catch {
      emit(logger, 'warn', 'group_reply_failed');
      return false;
    }
  }

  async function handleGroupMessage(task) {
    const owner = currentOwnerOpenId();
    if (!owner || owner !== task.ownerOpenId) return;
    let delegationBots = task.bots;
    if (task.senderType === 'bot') {
      if (!await singleBoundOwner(task.chatId, owner)) return;
    } else if (!task.mentionsSelf) {
      try {
        const info = await feishu.getGroupInfo(task.chatId);
        if (groupCount(info?.userCount) !== 1 || ![1, 2].includes(groupCount(info?.botCount))) return;
      } catch {
        return;
      }
    } else if (delegationBots.length && !await singleBoundOwner(task.chatId, owner)) {
      delegationBots = [];
    }
    if (forceStopping || currentOwnerOpenId() !== owner) return;
    let input;
    try {
      input = parseGroupInput(task);
    } catch {
      if (task.senderType === 'user') await sendGroupReply(task, '群聊消息无法识别，请发送文字；附件请改用私聊。');
      return;
    }
    const attachmentNotice = input.hasAttachments ? '群聊暂不处理附件，请改用私聊发送。' : '';
    if (isGroupManagementCommand(input.text)) {
      if (task.senderType === 'user') {
        const text = '群聊暂不支持会话或本地管理命令。';
        await sendGroupReply(task, attachmentNotice ? `${text}\n\n${attachmentNotice}` : text);
      }
      return;
    }
    if (!input.text && input.hasAttachments) {
      await sendGroupReply(task, attachmentNotice);
      return;
    }
    if (!input.text) {
      if (task.senderType === 'user') await sendGroupReply(task, '有什么可以帮你？');
      else await sendGroupReply(task, '请说明需要处理的任务。');
      return;
    }
    if (!createGroupCopilot) {
      const text = '群聊任务暂时不可用，请稍后重试。';
      await sendGroupReply(task, attachmentNotice ? `${text}\n\n${attachmentNotice}` : text);
      return;
    }

    if (forceStopping) return;
    const controller = new AbortController();
    activeGroupController = controller;
    let groupCopilot;
    try {
      groupCopilot = await createGroupCopilot({
        chatId: task.chatId,
        senderType: task.senderType,
        bots: delegationBots,
        // 只传已验证的本人原始消息，由群会话按消息正文校验文档权限。
        originalOwnerMessage: input.originalOwnerMessage,
        signal: controller.signal,
        canDelegate: async () => {
          if (forceStopping || controller.signal.aborted || currentOwnerOpenId() !== owner) return false;
          const verified = await singleBoundOwner(task.chatId, owner);
          return verified && !forceStopping && !controller.signal.aborted && currentOwnerOpenId() === owner;
        },
      });
      if (!groupCopilot || typeof groupCopilot.ask !== 'function' || typeof groupCopilot.stop !== 'function') {
        throw fixedError('invalid_group_copilot');
      }
      if (forceStopping || controller.signal.aborted) return;
      const prompt = JSON.stringify({
        message_type: task.messageType,
        text: input.text,
        attachments: [],
        channel: 'group',
        sender_type: task.senderType,
        ...(task.senderType === 'user' && task.mentionsSelf && task.mentions.some((mention) =>
          mention?.mentioned_type === 'bot' && mention.id?.open_id !== task.selfOpenId)
          ? {
              coordination: {
                self_name: task.mentions.find((mention) => mention?.id?.open_id === task.selfOpenId)?.name ?? '',
                instruction: '本消息共同点名了多个机器人。根据用户原文区分本机与其他机器人的职责；明确交给其他机器人的部分不要重复执行。若全部工作已交给对方，简短确认即可。',
              },
            }
          : {}),
      });
      const result = normalizeCopilotResult(await groupCopilot.ask(prompt, { signal: controller.signal }));
      if (!forceStopping && !controller.signal.aborted && currentOwnerOpenId() === owner) {
        const text = combineFinalText(result.text, result.usage) || MESSAGES.copilotEmpty;
        await sendGroupReply(task, attachmentNotice ? `${text}\n\n${attachmentNotice}` : text);
      }
    } catch {
      if (!forceStopping && !controller.signal.aborted && currentOwnerOpenId() === owner) {
        emit(logger, 'warn', 'group_copilot_failed');
        const text = '群聊任务处理失败，请稍后重试。';
        await sendGroupReply(task, attachmentNotice ? `${text}\n\n${attachmentNotice}` : text);
      }
    } finally {
      controller.abort();
      if (groupCopilot && typeof groupCopilot.stop === 'function') {
        try { await groupCopilot.stop(); } catch { emit(logger, 'warn', 'group_copilot_stop_failed'); }
      }
      if (activeGroupController === controller) {
        activeGroupController = null;
      }
    }
  }

  async function processTask(task) {
    if (forceStopping) {
      return;
    }

    const persisted = await task.persisted;
    if (forceStopping) return;
    if (!persisted) {
      markTaskFailure('state_persist_failed');
      if (task.kind === 'group_message') {
        await sendGroupReply(task, MESSAGES.statePersistFailed);
        return;
      }
      const isMenuTask =
        task.kind === 'menu_reset' || task.kind === 'menu_help';
      await sendTargetText(
        isMenuTask ? ownerTarget() : messageTarget(task.chatId),
        MESSAGES.statePersistFailed,
        'state',
      );
      return;
    }
    if (
      task.deferForAttachment &&
      queue.some(
        (queued) =>
          queued.kind === 'attachment' && queued.chatId === task.chatId,
      )
    ) {
      task.deferForAttachment = false;
      queue.push(task);
      return;
    }
    switch (task.kind) {
      case 'group_reject':
        if (currentOwnerOpenId() === task.ownerOpenId) {
          await sendPlainText(task.chatId, MESSAGES.tooLarge, 'group');
        }
        break;
      case 'group_message':
        await handleGroupMessage(task);
        break;
      case 'text':
        await handleText(task);
        break;
      case 'attachment':
        await handleAttachments(task);
        break;
      case 'menu_reset':
        await handleReset(ownerTarget());
        break;
      case 'menu_help':
        await handleMenuHelp();
        break;
      case 'session_resume':
        await handleSessionResume(task);
        break;
      case 'reject':
        markTaskFailure(
          task.reason === 'too_large'
            ? 'message_too_large'
            : 'unsupported_message',
        );
        await sendPlainText(
          task.chatId,
          task.reason === 'too_large'
            ? MESSAGES.tooLarge
            : MESSAGES.unsupported,
          'message',
        );
        break;
      default:
        emit(logger, 'error', 'task_dispatch_failed');
        markTaskFailure('task_dispatch_failed');
        break;
    }
  }

  function kickWorker() {
    if (workerRunning || forceStopping || queue.length === 0) {
      return;
    }

    workerRunning = true;
    workerPromise = (async () => {
      while (!forceStopping && queue.length > 0) {
        const task = queue.shift();
        if (
          task.deferForAttachment &&
          queue.some(
            (queued) =>
              queued.kind === 'attachment' && queued.chatId === task.chatId,
          )
        ) {
          task.deferForAttachment = false;
          queue.push(task);
          continue;
        }
        activeTask = true;
        activeQueueTask = task;
        currentTaskFailure = null;
        try {
          await processTask(task);
        } catch {
          emit(logger, 'error', 'task_processing_failed');
          markTaskFailure('task_processing_failed');
        } finally {
          activeTask = false;
          activeQueueTask = null;
          const failureCategory = currentTaskFailure;
          currentTaskFailure = null;
          void runtimeStatus.recordTaskResult(
            failureCategory,
            pendingCount(),
          );
        }
      }
    })().finally(() => {
      workerRunning = false;
      if (!forceStopping && queue.length > 0) {
        kickWorker();
      }
    });
  }

  async function waitForDrain() {
    while (!forceStopping && (workerRunning || queue.length > 0)) {
      kickWorker();
      await workerPromise;
    }
  }

  function stopOnce(adapter, failureEvent) {
    let operation;
    return () => {
      operation ??= Promise.resolve()
        .then(() => adapter.stop())
        .catch(() => warn(failureEvent));
      return operation;
    };
  }

  // 两种入口共享同一条串行队列。队满时不能提前标记去重，否则重投也会被丢弃。
  function rememberOwnerChat(ownerOpenId, chatId) {
    if (typeof ownerOpenId !== 'string' || typeof chatId !== 'string') return;
    let chats = activeChatsByOwner.get(ownerOpenId);
    if (!chats) {
      chats = new Set();
      activeChatsByOwner.set(ownerOpenId, chats);
    }
    chats.add(chatId);
  }

  function enqueueClassifiedEvent(result, ignoredEvent, acceptedBeforeStop = false) {
    if ((!accepting && !acceptedBeforeStop) || forceStopping) return;
    if (!result || result.reason) {
      emit(logger, 'info', ignoredEvent, result?.reason ? result : { reason: 'invalid' });
      return;
    }
    if (queue.length >= maxQueueSize) {
      emit(logger, 'warn', ignoredEvent, { reason: 'queue_full' });
      return;
    }

    let checked;
    try {
      checked = dedupe.checkAndMark(result.id);
    } catch {
      emit(logger, 'error', 'event_processing_failed');
      return;
    }
    if (checked.duplicate) {
      emit(logger, 'info', ignoredEvent, { reason: 'duplicate' });
      return;
    }

    const task = {
      ...result.task,
      ownerOpenId: result.ownerOpenId ?? currentOwnerOpenId(),
      persisted: checked.persisted,
    };
    if (task.kind === 'attachment' && isPromptlessAttachment(task)) {
      const roundId = attachmentContext.interruptRound(task.chatId);
      if (roundId) {
        task.joinRoundId = roundId;
        task.joinsPendingText = true;
      } else {
        let queuedText = null;
        for (const queued of queue) {
          if (
            queued.kind === 'text' &&
            queued.chatId === task.chatId &&
            isOrdinaryTextTask(queued)
          ) {
            queuedText = queued;
          }
        }
        if (queuedText) {
          queuedText.deferForAttachment = true;
          task.joinsPendingText = true;
        }
        if (
          activeQueueTask &&
          activeQueueTask.kind === 'text' &&
          activeQueueTask.chatId === task.chatId &&
          isOrdinaryTextTask(activeQueueTask)
        ) {
          activeQueueTask.deferForAttachment = true;
          task.joinsPendingText = true;
        }
        if (
          !task.joinsPendingText &&
          attachmentContext.hasAwaitingFile(task.chatId)
        ) {
          task.awaitsContinuation = true;
        }
      }
    }
    queue.push(task);
    emit(logger, 'info', 'event_queued', { queueLength: queue.length });
    void runtimeStatus.setPending(pendingCount());
    kickWorker();
  }

  function trackAuthorization(operation) {
    const pending = Promise.resolve()
      .then(operation)
      .catch(() => {
        emit(logger, 'warn', 'event_authorization_failed');
      })
      .finally(() => {
        authorizations.delete(pending);
      });
    authorizations.add(pending);
    void pending;
  }

  async function waitForAuthorizations() {
    while (authorizations.size > 0) {
      await Promise.allSettled([...authorizations]);
    }
  }

  function groupCount(value) {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    if (typeof value === 'string' && /^\d{1,9}$/.test(value)) return Number(value);
    return null;
  }

  async function singleBoundOwner(chatId, owner, info) {
    if (typeof feishu.getGroupInfo !== 'function' || typeof feishu.getGroupUserOpenIds !== 'function') return false;
    try {
      const group = info ?? await feishu.getGroupInfo(chatId);
      if (groupCount(group?.userCount) !== 1) return false;
      const users = await feishu.getGroupUserOpenIds(chatId);
      return Array.isArray(users) && users.length === 1 && users[0] === owner && currentOwnerOpenId() === owner;
    } catch {
      return false;
    }
  }

  async function routeGroupEvent(raw, repliesOnly = false) {
    const owner = currentOwnerOpenId();
    if (!owner || forceStopping) return;
    let selfOpenId = null;
    try {
      if (typeof feishu.getBotOpenId === 'function') selfOpenId = await feishu.getBotOpenId();
    } catch {
      // 无法识别 @ 时不猜测；无 @ 规则仍可独立判断。
    }
    if (forceStopping) return;
    const event = inspectGroupMessage(raw, selfOpenId, maxContentChars);
    if (event.reason || event.senderOpenId === selfOpenId) return;
    event.selfOpenId = selfOpenId;
    if (event.tooLarge) {
      if (!repliesOnly && event.senderType === 'user' && event.senderOpenId === owner && event.mentionsSelf) {
        enqueueClassifiedEvent({
          id: event.id, ownerOpenId: owner,
          task: { kind: 'group_reject', chatId: event.chatId },
        }, 'event_ignored', true);
      }
      return;
    }

    if (event.senderType === 'bot') {
      if (consumedBotReplies.has(event.id)) return;
      let text;
      try { ({ text } = parseGroupInput(event)); } catch { return; }
      if (groupCollaboration) {
        let consumed;
        try {
          consumed = groupCollaboration.acceptReply({
            chatId: event.chatId,
            senderOpenId: event.senderOpenId,
            messageId: event.id,
            parentId: event.parentId,
            mentionsSelf: event.mentionsSelf,
            text,
          });
        } catch {
          emit(logger, 'warn', 'group_reply_match_failed');
          return;
        }
        if (consumed === true) {
          consumedBotReplies.add(event.id);
          if (consumedBotReplies.size > 10_000) consumedBotReplies.delete(consumedBotReplies.values().next().value);
          try { dedupe.checkAndMark(event.id); } catch { emit(logger, 'warn', 'group_reply_dedupe_failed'); }
          return;
        }
      }
      // 无法关联的引用消息也不能当作新任务，避免重启后的迟到回执触发循环。
      if (repliesOnly || !event.mentionsSelf || event.parentId || text.startsWith(BOT_REPLY_PREFIX) ||
          isGroupManagementCommand(text)) return;
      if (!await singleBoundOwner(event.chatId, owner)) return;
    } else {
      if (repliesOnly || event.senderOpenId !== owner) return;
      if (!event.mentionsSelf) {
        if (event.hasMentions || typeof feishu.getGroupInfo !== 'function') return;
        let group;
        try { group = await feishu.getGroupInfo(event.chatId); } catch { return; }
        if (groupCount(group?.userCount) !== 1 || ![1, 2].includes(groupCount(group?.botCount))) return;
      }
    }

    if (forceStopping || currentOwnerOpenId() !== owner) return;
    let bots = [];
    if (event.senderType === 'user' && event.mentionsSelf) {
      const seen = new Set();
      bots = event.mentions.flatMap((mention) => {
        const openId = mention?.id?.open_id;
        const name = typeof mention?.name === 'string' ? mention.name.trim() : '';
        if (mention?.key === '@_all' || mention?.mentioned_type !== 'bot' ||
            typeof openId !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(openId) ||
            !name || name.length > 256 || /[\u0000-\u001f\u007f]/u.test(name) ||
            openId === owner || openId === selfOpenId || seen.has(openId)) return [];
        seen.add(openId);
        return [{ openId, name, description: '' }];
      });
      if (bots.length && !await singleBoundOwner(event.chatId, owner)) bots = [];
    }
    if (forceStopping || currentOwnerOpenId() !== owner) return;
    enqueueClassifiedEvent({
      id: event.id,
      ownerOpenId: owner,
      task: { ...event, kind: 'group_message', messageId: event.id, bots },
    }, 'event_ignored', true);
  }

  function onMenuEvent(event) {
    if (!accepting || !event || typeof event !== 'object') return;
    const ownerOpenId = currentOwnerOpenId();
    if (!ownerOpenId) {
      emit(logger, 'info', 'menu_event_ignored', { reason: 'binding_required' });
      return;
    }
    try {
      enqueueClassifiedEvent(
        classifyMenu(event, ownerOpenId),
        'menu_event_ignored',
      );
    } catch {
      emit(logger, 'error', 'menu_event_processing_failed');
    }
  }

  function onEvent(event) {
    if (!event || typeof event !== 'object' || forceStopping) return;
    if (event.message?.chat_type === 'group') {
      if (!accepting && event.sender?.sender_type !== 'bot') return;
      trackAuthorization(() => routeGroupEvent(event, !accepting));
      return;
    }
    if (!accepting) return;
    trackAuthorization(async () => {
      const result = await ownerBinding.authorizeMessage(event, {
        maxContentChars,
      });
      if (forceStopping) return;
      if (!result.reason && result.task) {
        rememberOwnerChat(result.ownerOpenId, result.task.chatId);
      }
      enqueueClassifiedEvent(result, 'event_ignored', true);
    });
  }

  async function flush() {
    do {
      await waitForAuthorizations();
      await waitForDrain();
    } while (authorizations.size > 0 || workerRunning || queue.length > 0);
    await dedupe.flush();
    await runtimeStatus.flush();
  }
  async function setConnected(connected) {
    if (typeof connected !== 'boolean') {
      throw fixedError('invalid_connection_state');
    }
    await runtimeStatus.setConnected(connected);
  }

  async function stop({ drain = true } = {}) {
    accepting = false;
    try {
      sessionIntegration?.stop?.();
    } catch {
      emit(logger, 'warn', 'session_integration_stop_failed');
    }
    if (!drain) {
      forceStopping = true;
      attachmentContext.abortAll();
      activeGroupController?.abort();
      for (const task of queue.splice(0)) {
        if (task.kind === 'session_resume') {
          task.reject(brokerError('COPILOT_STOPPED', 'Bridge is stopping.'));
        }
      }
      void runtimeStatus.setPending(pendingCount());
    }

    if (!stopPromise) {
      stopPromise = (async () => {
        if (forceStopping) {
          await waitForAuthorizations();
          await Promise.all([stopFeishuOnce(), stopCopilotOnce()]);
          await workerPromise;
        } else {
          do {
            await waitForAuthorizations();
            // 群派工工具可能正在等待入站回执，先保留连接直到群任务结束。
            if (!activeGroupController && activeQueueTask?.kind !== 'group_message' &&
                !queue.some((task) => task.kind === 'group_message')) {
              await stopFeishuOnce();
            }
            await waitForDrain();
            await stopFeishuOnce();
            if (sessionIntegration && typeof sessionIntegration.flush === 'function') {
              await sessionIntegration.flush();
            }
          } while (
            authorizations.size > 0 ||
            workerRunning ||
            queue.length > 0
          );
          await stopCopilotOnce();
          if (forceStopping) await workerPromise;
        }

        await dedupe.flush();
        await runtimeStatus.markStopped();
        await runtimeStatus.flush();
        emit(logger, 'info', 'bridge_stopped');
      })();
    } else if (forceStopping) {
      await Promise.all([stopFeishuOnce(), stopCopilotOnce()]);
    }

    return stopPromise;
  }

  emit(logger, 'info', 'bridge_created');
  return {
    onEvent,
    onMenuEvent,
    flush,
    setConnected,
    stop,
    getSessionActionContext,
    resumeSession,
  };
}
