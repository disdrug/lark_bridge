import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { createDedupeStore, createRuntimeStatusStore } from './bridge-state.js';
import { classifyMenu, classifyMessage } from './bridge-events.js';
import { isSendPath } from './files.js';
import { parseSendCommand, requestsDelivery } from './delivery.js';
import { parseFeishuPost } from './feishu-post.js';

const DEFAULT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_DEDUPE_ENTRIES = 10_000;
const DEFAULT_MAX_QUEUE_SIZE = 1_000;
const DEFAULT_MAX_CONTENT_CHARS = 256 * 1024;

const MESSAGES = Object.freeze({
  resetDone: '会话已重置。',
  resetFailed: '会话重置失败，请稍后重试。',
  sendUsage: '用法：/send <工作区相对路径>',
  sendReadFailed: '无法回传该文件，请确认它是工作区内的普通相对路径文件。',
  sendFailed: '文件已读取，但发送失败，请稍后重试。',
  attachmentFailed: '附件下载或保存失败，本次未调用 Copilot。',
  unsupported: '请发送文字、图片或普通文件，也可以把说明和附件一起发送。',
  unsupportedPost: '这条图文消息无法完整接收。请单独发送图片或普通文件，不要发送文件夹。',
  tooManyAttachments: '每条消息最多接收 5 个附件，请分开发送。',
  invalidContent: '消息内容无法识别，本次未调用 Copilot。',
  tooLarge: '消息内容过大，本次未处理。',
  statePersistFailed: '本地状态保存失败，本次消息未处理。',
  copilotFailed: '处理失败，请稍后重试。',
  copilotPartialFailed: '生成未能完成，请稍后重试。',
  copilotEmpty: 'Copilot 未返回可显示的内容。',
  copilotModelUnavailable:
    '当前固定的 Copilot 默认模型不可用，请联系管理员检查模型配置后重试。',
});

const MAX_ATTACHMENTS = 5;
const SAFE_KEY = /^[A-Za-z0-9._-]{1,256}$/;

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
    segments[0] !== 'inbox' ||
    !segments[1].startsWith('msg-') ||
    segments.some(
      (segment) => segment.length === 0 || segment === '.' || segment === '..',
    )
  ) {
    throw fixedError('receipt_path_not_in_inbox');
  }

  const relativePath = segments.join('/');
  if (!isSendPath(relativePath)) {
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

  const { config, feishu, copilot, files, clock, logger } = options;
  if (
    !config ||
    typeof config !== 'object' ||
    typeof config.workspace !== 'string' ||
    !path.isAbsolute(config.workspace) ||
    !Array.isArray(config.allowedOpenIds) ||
    config.allowedOpenIds.length !== 1 ||
    typeof config.allowedOpenIds[0] !== 'string' ||
    config.allowedOpenIds[0].length === 0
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
    allowedOpenId: config.allowedOpenIds[0],
  };
}

export async function createBridge(options) {
  const { workspace, allowedOpenId } = validateOptions(options);
  const {
    feishu,
    copilot,
    files,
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
  let accepting = true;
  let forceStopping = false;
  let workerRunning = false;
  let activeTask = false;
  let currentTaskFailure = null;
  let workerPromise = Promise.resolve();
  let stopPromise = null;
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

  function ownerTarget() {
    return { kind: 'owner', openId: allowedOpenId };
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

  async function respondWithCopilot(task, text, attachments = [], caption = text) {
    const { chatId, messageType } = task;
    const prompt = JSON.stringify({ message_type: messageType, text, attachments });
    const sendFile = requestsDelivery(caption)
      ? (relativePath, isActive) => deliverFile(chatId, relativePath, isActive)
      : undefined;
    let reply = null;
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

    let accumulated = '';
    // 一次只允许一条卡片更新在途。积压的增量合并成下一份完整快照，
    // 结束前等待在途更新，避免晚到的局部内容覆盖最终答复。
    let sentLength = 0;
    let pumpPromise = null;
    let streamClosed = false;
    let updateFailed = false;

    function startPump() {
      if (
        pumpPromise ||
        !reply ||
        streamClosed ||
        updateFailed ||
        accumulated.length <= sentLength
      ) {
        return pumpPromise ?? Promise.resolve();
      }

      pumpPromise = (async () => {
        try {
          while (
            !streamClosed &&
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

    const onDelta = (delta) => {
      if (streamClosed || typeof delta !== 'string' || delta.length === 0) {
        return;
      }
      accumulated += delta;
      if (reply && !updateFailed) {
        void startPump();
      }
    };

    async function closeStream() {
      streamClosed = true;
      if (pumpPromise) await pumpPromise;
    }

    let finalText;
    try {
      const result = await copilot.ask(prompt, onDelta, sendFile);
      if (typeof result === 'string' && result.length > 0) {
        finalText = result;
      } else if (accumulated.length > 0) {
        finalText = accumulated;
      }
    } catch (error) {
      await closeStream();
      emit(logger, 'warn', 'copilot_ask_failed');
      if (forceStopping) {
        return;
      }
      const modelUnavailable =
        copilotErrorCode(error) === 'COPILOT_MODEL_UNAVAILABLE';
      markTaskFailure(
        modelUnavailable ? 'copilot_model_unavailable' : 'copilot_failed',
      );
      const failureMessage = modelUnavailable
        ? MESSAGES.copilotModelUnavailable
        : MESSAGES.copilotFailed;
      const failureText = accumulated
        ? `${accumulated}\n\n${
            modelUnavailable
              ? MESSAGES.copilotModelUnavailable
              : MESSAGES.copilotPartialFailed
          }`
        : failureMessage;
      await finishReply(reply, chatId, failureText, 'error');
      return;
    }

    await closeStream();
    if (forceStopping) {
      return;
    }

    if (!finalText) {
      emit(logger, 'warn', 'copilot_empty_response');
      markTaskFailure('copilot_empty');
      await finishReply(reply, chatId, MESSAGES.copilotEmpty, 'error');
      return;
    }

    await finishReply(reply, chatId, finalText, 'final');
  }

  async function resetCopilotSession() {
    try {
      await copilot.reset();
      return true;
    } catch {
      emit(logger, 'warn', 'copilot_reset_failed');
      markTaskFailure('reset_failed');
      return false;
    }
  }

  async function handleReset(target) {
    const reset = await resetCopilotSession();
    const stage = target.kind === 'owner' ? 'menu_command' : 'command';
    const delivered = await sendTargetText(
      target,
      reset ? MESSAGES.resetDone : MESSAGES.resetFailed,
      stage,
    );
    if (!delivered) {
      markTaskFailure(
        reset ? 'reset_reply_failed' : 'reset_failure_reply_failed',
      );
    }
  }

  async function deliverFile(chatId, relativePath, isActive = () => true) {
    if (!isSendPath(relativePath)) return 'invalid_path';
    if (forceStopping || !isActive()) return 'cancelled';
    let outgoing;
    try {
      outgoing = await files.readOutgoing(workspace, relativePath);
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

    const trimmed = parsed.text.trim();
    if (trimmed === '/new') {
      await handleReset(messageTarget(task.chatId));
      return;
    }

    const sendCommand = parseSendCommand(parsed.text);
    if (sendCommand) {
      if (!sendCommand.valid) {
        markTaskFailure('send_path_rejected');
        await sendPlainText(task.chatId, MESSAGES.sendUsage, 'command');
        return;
      }
      const status = await deliverFile(task.chatId, sendCommand.relativePath);
      if (status !== 'sent' && status !== 'cancelled') {
        await sendPlainText(task.chatId, status === 'delivery_unknown'
          ? MESSAGES.sendFailed : MESSAGES.sendReadFailed, 'command');
      }
      return;
    }

    await respondWithCopilot(task, parsed.text);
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
      if (!attachment) return;
      attachments.push(attachment);
    }
    if (!forceStopping) {
      await respondWithCopilot(task, text, attachments, caption);
    }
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
      await sendPlainText(
        task.chatId,
        `回传此文件请发送：\n/send ${relativePath}`,
        'receipt',
      );
    } catch {
      emit(logger, 'warn', 'incoming_receipt_rejected');
    }

    return {
      type,
      name: path.basename(localPath),
      relative_path: relativePath,
      local_path: localPath,
    };
  }

  async function processTask(task) {
    if (forceStopping) {
      return;
    }

    const persisted = await task.persisted;
    if (forceStopping) return;
    if (!persisted) {
      markTaskFailure('state_persist_failed');
      await sendTargetText(
        task.kind === 'menu_reset'
          ? ownerTarget()
          : messageTarget(task.chatId),
        MESSAGES.statePersistFailed,
        'state',
      );
      return;
    }
    switch (task.kind) {
      case 'text':
        await handleText(task);
        break;
      case 'attachment':
        await handleAttachments(task);
        break;
      case 'menu_reset':
        await handleReset(ownerTarget());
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
        activeTask = true;
        currentTaskFailure = null;
        try {
          await processTask(task);
        } catch {
          emit(logger, 'error', 'task_processing_failed');
          markTaskFailure('task_processing_failed');
        } finally {
          activeTask = false;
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
  function acceptEvent(rawEvent, classify, ignoredEvent) {
    if (!accepting || !rawEvent || typeof rawEvent !== 'object') return;
    try {
      const result = classify(rawEvent, allowedOpenId, maxContentChars);
      if (result.reason) {
        emit(logger, 'info', ignoredEvent, result);
        return;
      }
      if (queue.length >= maxQueueSize) {
        emit(logger, 'warn', ignoredEvent, { reason: 'queue_full' });
        return;
      }

      const { duplicate, persisted } = dedupe.checkAndMark(result.id);
      if (duplicate) {
        emit(logger, 'info', ignoredEvent, { reason: 'duplicate' });
        return;
      }
      queue.push({ ...result.task, persisted });
      emit(logger, 'info', 'event_queued', { queueLength: queue.length });
      void runtimeStatus.setPending(pendingCount());
      kickWorker();
    } catch {
      emit(logger, 'error', 'event_processing_failed');
    }
  }

  function onMenuEvent(event) {
    acceptEvent(event, classifyMenu, 'menu_event_ignored');
  }

  function onEvent(event) {
    acceptEvent(event, classifyMessage, 'event_ignored');
  }

  async function flush() {
    await waitForDrain();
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
    if (!drain) {
      forceStopping = true;
      queue.length = 0;
      void runtimeStatus.setPending(pendingCount());
    }

    if (!stopPromise) {
      stopPromise = (async () => {
        if (forceStopping) {
          await Promise.all([stopFeishuOnce(), stopCopilotOnce()]);
          await workerPromise;
        } else {
          await stopFeishuOnce();
          await waitForDrain();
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
  };
}
