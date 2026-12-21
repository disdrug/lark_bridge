import { createHash, randomBytes } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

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
  unsupported: '仅支持普通文本、图片和文件消息。',
  invalidContent: '消息内容无法识别，本次未调用 Copilot。',
  tooLarge: '消息内容过大，本次未处理。',
  statePersistFailed: '本地状态保存失败，本次消息未处理。',
  copilotFailed: '处理失败，请稍后重试。',
  copilotPartialFailed: '生成未能完成，请稍后重试。',
  copilotEmpty: 'Copilot 未返回可显示的内容。',
  copilotModelUnavailable:
    '当前固定的 Copilot 默认模型不可用，请联系管理员检查模型配置后重试。',
});

const SUPPORTED_MESSAGE_TYPES = new Set(['text', 'image', 'file']);
const SAFE_IDENTIFIER = /^[A-Za-z0-9_-]{1,160}$/;
const SAFE_EVENT_ID = /^[A-Za-z0-9_.:-]{1,512}$/;
const SAFE_KEY = /^[A-Za-z0-9._-]{1,256}$/;
const PROTECTED_BASENAMES = new Set([
  'config.json',
  'config.local.json',
  'credentials.json',
  'secrets.json',
]);
const PROTECTED_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.cer',
  '.crt',
  '.der',
  '.jks',
  '.keystore',
]);

function emit(logger, level, event, fields = {}) {
  const method = logger?.[level];
  if (typeof method !== 'function') {
    return;
  }

  try {
    method.call(logger, event, fields);
  } catch {
    // Logging must never affect message handling.
  }
}

function fixedError(code) {
  return new Error(code);
}

async function writePrivateJsonAtomically(filePath, payload) {
  const directory = path.dirname(filePath);
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const serialized = JSON.stringify(payload);

  await mkdir(directory, { recursive: true, mode: 0o700 });
  let handle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(serialized, 'utf8');
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Preserve the original failure without exposing it to callers.
      }
    }
    try {
      await unlink(temporaryPath);
    } catch {
      // The temporary file may not exist or may already have been renamed.
    }
    throw error;
  }
}

function requireMethod(object, method, code) {
  if (!object || typeof object[method] !== 'function') {
    throw fixedError(code);
  }
}

function hashMessageId(messageId) {
  return createHash('sha256').update(messageId, 'utf8').digest('hex');
}

function isSafeIdentifier(value) {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value);
}

function isSafeEventId(value) {
  return typeof value === 'string' && SAFE_EVENT_ID.test(value);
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
  if (
    relativePath.includes('\\') ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(relativePath)
  ) {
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

function hasProtectedSendPath(relativePath) {
  const segments = relativePath.split('/');
  const lowerSegments = segments.map((segment) => segment.toLowerCase());

  if (
    lowerSegments.some(
      (segment) =>
        segment === '.git' ||
        segment === 'credentials' ||
        segment === 'secrets',
    )
  ) {
    return true;
  }

  const basename = lowerSegments.at(-1);
  if (
    PROTECTED_BASENAMES.has(basename) ||
    basename === '.env' ||
    basename.startsWith('.env.')
    || (basename.startsWith('config.') && basename.endsWith('.local.json'))
  ) {
    return true;
  }

  return PROTECTED_EXTENSIONS.has(path.posix.extname(basename));
}

function parseSendCommand(text) {
  const command = text.trim();
  if (!/^\/send(?:\s|$)/.test(command)) {
    return null;
  }

  if (!command.startsWith('/send ')) {
    return { valid: false };
  }

  const relativePath = command.slice('/send '.length);
  if (
    relativePath.length === 0 ||
    relativePath.length > 1024 ||
    relativePath.startsWith(' ') ||
    relativePath.startsWith('\t') ||
    relativePath.startsWith('~') ||
    relativePath.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(relativePath) ||
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath)
  ) {
    return { valid: false };
  }

  const segments = relativePath.split('/');
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === '..',
    ) ||
    hasProtectedSendPath(relativePath)
  ) {
    return { valid: false };
  }

  return { valid: true, relativePath };
}

function createDedupeStore({
  statePath,
  ttlMs,
  maxEntries,
  now,
  logger,
}) {
  const seen = new Map();
  let writeChain = Promise.resolve();

  function prune() {
    const currentTime = now();
    for (const [key, expiresAt] of seen) {
      if (expiresAt <= currentTime) {
        seen.delete(key);
      }
    }

    if (seen.size <= maxEntries) {
      return;
    }

    const ordered = [...seen.entries()].sort((a, b) => a[1] - b[1]);
    for (let index = 0; index < ordered.length - maxEntries; index += 1) {
      seen.delete(ordered[index][0]);
    }
  }

  async function load() {
    if (!statePath) {
      return;
    }

    let raw;
    try {
      raw = await readFile(statePath, 'utf8');
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        return;
      }
      throw fixedError('bridge_state_unreadable');
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw fixedError('bridge_state_invalid');
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.entries)
    ) {
      throw fixedError('bridge_state_invalid');
    }

    const currentTime = now();
    for (const entry of parsed.entries) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.id) ||
        !Number.isFinite(entry.expiresAt) ||
        entry.expiresAt <= currentTime
      ) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof entry.id === 'string' &&
          /^[a-f0-9]{64}$/.test(entry.id) &&
          Number.isFinite(entry.expiresAt) &&
          entry.expiresAt <= currentTime
        ) {
          continue;
        }
        throw fixedError('bridge_state_invalid');
      }
      seen.set(entry.id, entry.expiresAt);
    }
    prune();
  }

  async function writeSnapshot() {
    if (!statePath) {
      return;
    }

    prune();
    try {
      await writePrivateJsonAtomically(statePath, {
        version: 1,
        entries: [...seen.entries()].map(([id, expiresAt]) => ({
          id,
          expiresAt,
        })),
      });
    } catch {
      throw fixedError('bridge_state_write_failed');
    }
  }

  function schedulePersist() {
    if (!statePath) {
      return Promise.resolve(true);
    }

    const operation = writeChain.then(
      () => writeSnapshot(),
      () => writeSnapshot(),
    );
    const result = operation.then(
      () => true,
      () => {
        emit(logger, 'warn', 'dedupe_persist_failed');
        return false;
      },
    );
    writeChain = result.then(() => undefined);
    return result;
  }

  function checkAndMark(messageId) {
    const key = hashMessageId(messageId);
    const currentTime = now();
    const existingExpiry = seen.get(key);
    if (existingExpiry !== undefined && existingExpiry > currentTime) {
      return { duplicate: true, persisted: Promise.resolve(true) };
    }

    seen.set(key, currentTime + ttlMs);
    prune();
    return { duplicate: false, persisted: schedulePersist() };
  }

  return {
    load,
    checkAndMark,
    flush: () => writeChain,
  };
}

function createRuntimeStatusStore({ statusPath, now, logger }) {
  if (!statusPath) {
    return {
      initialize: async () => {},
      setConnected: async () => {},
      recordTaskResult: async () => {},
      setPending: async () => {},
      markStopped: async () => {},
      flush: async () => {},
    };
  }

  const state = {
    connected: false,
    pendingCount: 0,
    failedCount: 0,
  };
  let dirty = false;
  let pumpPromise = null;

  function timestamp() {
    return new Date(now()).toISOString();
  }

  function schedule() {
    dirty = true;
    if (pumpPromise) {
      return pumpPromise;
    }

    pumpPromise = Promise.resolve()
      .then(async () => {
        while (dirty) {
          dirty = false;
          const snapshot = { ...state };
          try {
            await writePrivateJsonAtomically(statusPath, snapshot);
          } catch {
            emit(logger, 'warn', 'runtime_status_write_failed');
          }
        }
      })
      .finally(() => {
        pumpPromise = null;
        if (dirty) {
          void schedule();
        }
      });
    return pumpPromise;
  }

  function update(patch) {
    Object.assign(state, patch);
    return schedule();
  }

  async function initialize() {
    await update({
      connected: false,
      pendingCount: 0,
      failedCount: 0,
    });
  }

  function setConnected(connected) {
    if (state.connected === connected) {
      return pumpPromise ?? Promise.resolve();
    }
    if (connected) {
      state.connected = true;
      state.lastConnectedAt = timestamp();
    } else {
      state.connected = false;
      state.lastDisconnectedAt = timestamp();
    }
    return schedule();
  }

  function recordTaskResult(failureCategory, pendingCount) {
    const patch = { pendingCount };
    if (failureCategory) {
      state.failedCount += 1;
      state.lastErrorCategory = failureCategory;
      patch.failedCount = state.failedCount;
      patch.lastErrorCategory = failureCategory;
    }
    return update(patch);
  }

  function setPending(pendingCount) {
    return update({ pendingCount });
  }

  function markStopped() {
    const patch = { pendingCount: 0 };
    if (state.connected) {
      state.connected = false;
      state.lastDisconnectedAt = timestamp();
      patch.connected = false;
      patch.lastDisconnectedAt = state.lastDisconnectedAt;
    }
    return update(patch);
  }

  async function flush() {
    while (pumpPromise) {
      await pumpPromise;
    }
  }

  return {
    initialize,
    setConnected,
    recordTaskResult,
    setPending,
    markStopped,
    flush,
  };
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
    config: _config,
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
    !Number.isInteger(maxDedupeEntries) ||
    maxDedupeEntries <= 0 ||
    !Number.isInteger(maxQueueSize) ||
    maxQueueSize <= 0 ||
    !Number.isInteger(maxContentChars) ||
    maxContentChars <= 0
  ) {
    throw fixedError('invalid_bridge_limits');
  }
  if (
    statusPath !== null &&
    (typeof statusPath !== 'string' || !path.isAbsolute(statusPath))
  ) {
    throw fixedError('invalid_status_path');
  }

  const dedupe = createDedupeStore({
    statePath,
    ttlMs: dedupeTtlMs,
    maxEntries: maxDedupeEntries,
    now: clock,
    logger,
  });
  await dedupe.load();
  const runtimeStatus = createRuntimeStatusStore({
    statusPath,
    now: clock,
    logger,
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
  let feishuStopPromise = null;
  let copilotStopPromise = null;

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

  async function respondWithCopilot(chatId, prompt) {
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
    let latest = '';
    let sent = '';
    let pumpPromise = null;
    let streamClosed = false;
    let updateFailed = false;

    function startPump() {
      if (
        pumpPromise ||
        !reply ||
        streamClosed ||
        updateFailed ||
        latest.length <= sent.length
      ) {
        return pumpPromise ?? Promise.resolve();
      }

      pumpPromise = (async () => {
        try {
          while (
            !streamClosed &&
            !updateFailed &&
            latest.length > sent.length
          ) {
            const snapshot = latest;
            try {
              await reply.update(snapshot);
              sent = snapshot;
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
      latest = accumulated;
      if (reply && !updateFailed) {
        void startPump();
      }
    };

    let finalText;
    try {
      const result = await copilot.ask(prompt, onDelta);
      if (typeof result === 'string' && result.length > 0) {
        finalText = result;
      } else if (accumulated.length > 0) {
        finalText = accumulated;
      }
    } catch (error) {
      streamClosed = true;
      if (pumpPromise) {
        await pumpPromise;
      }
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

    streamClosed = true;
    if (pumpPromise) {
      await pumpPromise;
    }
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

  async function handleSend(chatId, relativePath) {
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
      await sendPlainText(chatId, MESSAGES.sendReadFailed, 'command');
      return;
    }

    try {
      await feishu.sendFile(chatId, outgoing.fileName, outgoing.data);
    } catch {
      emit(logger, 'warn', 'outgoing_send_failed');
      markTaskFailure('send_transport_failed');
      await sendPlainText(chatId, MESSAGES.sendFailed, 'command');
    }
  }

  async function handleText(task) {
    let parsed;
    try {
      parsed = parseJsonObject(task.content);
    } catch {
      markTaskFailure('invalid_message');
      await sendPlainText(task.chatId, MESSAGES.invalidContent, 'message');
      return;
    }

    if (typeof parsed.text !== 'string') {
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
      await handleSend(task.chatId, sendCommand.relativePath);
      return;
    }

    await respondWithCopilot(task.chatId, parsed.text);
  }

  async function handleAttachment(task) {
    let parsed;
    try {
      parsed = parseJsonObject(task.content);
    } catch {
      markTaskFailure('invalid_message');
      await sendPlainText(task.chatId, MESSAGES.invalidContent, 'message');
      return;
    }

    let resourceKey;
    let resourceType;
    let fileName;
    if (task.messageType === 'image') {
      resourceKey = parsed.image_key;
      resourceType = 'image';
      fileName = `image-${task.messageId}`;
    } else {
      resourceKey = parsed.file_key;
      resourceType = 'file';
      fileName =
        typeof parsed.file_name === 'string' && parsed.file_name.trim().length > 0
          ? parsed.file_name
          : `file-${task.messageId}`;
    }

    if (!isSafeResourceKey(resourceKey)) {
      markTaskFailure('invalid_message');
      await sendPlainText(task.chatId, MESSAGES.invalidContent, 'message');
      return;
    }

    let stream;
    let localPath;
    try {
      stream = await feishu.download(
        task.messageId,
        resourceKey,
        resourceType,
      );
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

    try {
      const relativePath = await inboxRelativePath(workspace, localPath);
      await sendPlainText(
        task.chatId,
        `回传此文件请发送：\n/send ${relativePath}`,
        'receipt',
      );
    } catch {
      emit(logger, 'warn', 'incoming_receipt_rejected');
    }

    const kindLabel = resourceType === 'image' ? '图片' : '文件';
    await respondWithCopilot(
      task.chatId,
      `${kindLabel}已保存到本地路径：${localPath}`,
    );
  }

  async function processTask(task) {
    if (forceStopping) {
      return;
    }

    const persisted = await task.persisted;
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
    if (forceStopping) {
      return;
    }

    switch (task.kind) {
      case 'text':
        await handleText(task);
        break;
      case 'attachment':
        await handleAttachment(task);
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

  function stopFeishuOnce() {
    if (!feishuStopPromise) {
      feishuStopPromise = Promise.resolve()
        .then(() => feishu.stop())
        .catch(() => {
          emit(logger, 'warn', 'feishu_stop_failed');
        });
    }
    return feishuStopPromise;
  }

  function stopCopilotOnce() {
    if (!copilotStopPromise) {
      copilotStopPromise = Promise.resolve()
        .then(() => copilot.stop())
        .catch(() => {
          emit(logger, 'warn', 'copilot_stop_failed');
        });
    }
    return copilotStopPromise;
  }

  function menuOperatorOpenId(rawEvent) {
    const operator = rawEvent.operator;
    if (!operator || typeof operator !== 'object') {
      return null;
    }
    const operatorId = operator.operator_id;
    if (
      !operatorId ||
      typeof operatorId !== 'object' ||
      Array.isArray(operatorId) ||
      typeof operatorId.open_id !== 'string'
    ) {
      return null;
    }
    if (
      Object.prototype.hasOwnProperty.call(operator, 'open_id') &&
      operator.open_id !== operatorId.open_id
    ) {
      return null;
    }
    return operatorId.open_id;
  }

  function onMenuEvent(rawEvent) {
    try {
      if (!accepting || !rawEvent || typeof rawEvent !== 'object') {
        return;
      }
      if (rawEvent.event_key !== 'new_session') {
        emit(logger, 'info', 'menu_event_ignored', {
          reason: 'unsupported_key',
        });
        return;
      }

      const eventId = rawEvent.event_id;
      if (!isSafeEventId(eventId)) {
        emit(logger, 'info', 'menu_event_ignored', { reason: 'invalid' });
        return;
      }

      const operatorOpenId = menuOperatorOpenId(rawEvent);
      if (
        typeof operatorOpenId !== 'string' ||
        operatorOpenId !== allowedOpenId
      ) {
        emit(logger, 'info', 'menu_event_ignored', {
          reason: 'unauthorized',
        });
        return;
      }

      if (queue.length >= maxQueueSize) {
        emit(logger, 'warn', 'menu_event_ignored', {
          reason: 'queue_full',
        });
        return;
      }

      const dedupeResult = dedupe.checkAndMark(`menu:${eventId}`);
      if (dedupeResult.duplicate) {
        emit(logger, 'info', 'menu_event_ignored', {
          reason: 'duplicate',
        });
        return;
      }

      queue.push({
        kind: 'menu_reset',
        persisted: dedupeResult.persisted,
      });
      emit(logger, 'info', 'event_queued', { queueLength: queue.length });
      void runtimeStatus.setPending(pendingCount());
      kickWorker();
    } catch {
      emit(logger, 'error', 'event_processing_failed');
    }
  }

  function onEvent(rawEvent) {
    try {
      if (!accepting || !rawEvent || typeof rawEvent !== 'object') {
        return;
      }

      const sender = rawEvent.sender;
      const message = rawEvent.message;
      if (!sender || typeof sender !== 'object') {
        emit(logger, 'info', 'event_ignored', { reason: 'invalid' });
        return;
      }
      if (sender.sender_type !== 'user') {
        emit(logger, 'info', 'event_ignored', { reason: 'unauthorized' });
        return;
      }

      const senderOpenId = sender.sender_id?.open_id;
      if (typeof senderOpenId !== 'string' || senderOpenId !== allowedOpenId) {
        emit(logger, 'info', 'event_ignored', { reason: 'unauthorized' });
        return;
      }

      if (
        !message ||
        typeof message !== 'object' ||
        message.chat_type !== 'p2p'
      ) {
        emit(logger, 'info', 'event_ignored', { reason: 'unauthorized' });
        return;
      }

      const messageId = message.message_id;
      const chatId = message.chat_id;
      if (!isSafeIdentifier(messageId) || !isSafeIdentifier(chatId)) {
        emit(logger, 'info', 'event_ignored', { reason: 'invalid' });
        return;
      }

      if (queue.length >= maxQueueSize) {
        emit(logger, 'warn', 'event_ignored', { reason: 'queue_full' });
        return;
      }

      const messageType = message.message_type;
      const content = message.content;
      let task;
      if (!SUPPORTED_MESSAGE_TYPES.has(messageType)) {
        task = {
          kind: 'reject',
          chatId,
          reason: 'unsupported',
        };
      } else if (typeof content !== 'string') {
        task = {
          kind: 'reject',
          chatId,
          reason: 'invalid',
        };
      } else if (content.length > maxContentChars) {
        task = {
          kind: 'reject',
          chatId,
          reason: 'too_large',
        };
      } else if (messageType === 'text') {
        task = {
          kind: 'text',
          chatId,
          messageId,
          messageType,
          content,
        };
      } else {
        task = {
          kind: 'attachment',
          chatId,
          messageId,
          messageType,
          content,
        };
      }

      const dedupeResult = dedupe.checkAndMark(messageId);
      if (dedupeResult.duplicate) {
        emit(logger, 'info', 'event_ignored', { reason: 'duplicate' });
        return;
      }

      task.persisted = dedupeResult.persisted;
      queue.push(task);
      emit(logger, 'info', 'event_queued', { queueLength: queue.length });
      void runtimeStatus.setPending(pendingCount());
      kickWorker();
    } catch {
      emit(logger, 'error', 'event_processing_failed');
    }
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
          if (forceStopping) {
            await stopCopilotOnce();
            await workerPromise;
          } else {
            await stopCopilotOnce();
          }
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
