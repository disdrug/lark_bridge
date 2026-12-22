import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { MAX_FILE_BYTES as MAX_UPLOAD_BYTES } from './files.js';

const FEISHU_DOMAIN_URL = 'https://open.feishu.cn';
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_THROTTLE_MS = 200;
const DEFAULT_STREAM_BATCH_CHARS = 400;
const TEXT_CHUNK_CHARS = 3_500;
const MAX_STREAM_CONTENT_BYTES = 24 * 1024;
const MAX_STREAM_CARDS = 8;
const STREAM_ELEMENT_ID = 'streaming_md';

const SILENT_LOGGER = Object.freeze({
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
});

const ERROR_MESSAGES = Object.freeze({
  feishu_api_error: 'Feishu API returned an error',
  feishu_config_error: 'Feishu configuration is invalid',
  feishu_input_error: 'Feishu adapter input is invalid',
  feishu_permission: 'Feishu denied the request',
  feishu_rate_limited: 'Feishu rate limit exceeded',
  feishu_sdk_unavailable: 'Feishu SDK is unavailable',
  feishu_stream_closed: 'Streaming reply is already finished',
  feishu_stream_too_long: 'Streaming reply exceeds the safe card count',
  feishu_timeout: 'Feishu request timed out',
  feishu_transport_error: 'Feishu transport failed',
  feishu_upload_too_large: 'File exceeds the Feishu upload limit',
  feishu_upload_empty: 'File is empty',
  feishu_upload_failed: 'Feishu file upload failed',
});

export class FeishuAdapterError extends Error {
  constructor(code, details = {}) {
    super(ERROR_MESSAGES[code] || 'Feishu adapter failed');
    this.name = 'FeishuAdapterError';
    this.code = code;
    if (Number.isInteger(details.apiCode)) this.apiCode = details.apiCode;
    if (Number.isInteger(details.httpStatus)) this.httpStatus = details.httpStatus;
    if (details.partial === true) this.partial = true;
    if (Number.isInteger(details.sentChunks)) this.sentChunks = details.sentChunks;
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function validateConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new FeishuAdapterError('feishu_config_error');
  }
  if (typeof config.appId !== 'string' || config.appId.trim() === '') {
    throw new FeishuAdapterError('feishu_config_error');
  }
  if (typeof config.appSecret !== 'string' || config.appSecret.trim() === '') {
    throw new FeishuAdapterError('feishu_config_error');
  }
  return {
    appId: config.appId,
    appSecret: config.appSecret,
  };
}

function apiCodeFrom(value) {
  if (value === null || typeof value !== 'object') return undefined;
  if (Number.isInteger(value.code) && value.code !== 0) return value.code;
  if (Number.isInteger(value.response?.data?.code) && value.response.data.code !== 0) {
    return value.response.data.code;
  }
  return undefined;
}

function httpStatusFrom(value) {
  const status = value?.response?.status ?? value?.status;
  return Number.isInteger(status) ? status : undefined;
}

function normalizeError(value) {
  if (value instanceof FeishuAdapterError) return value;

  const apiCode = apiCodeFrom(value);
  if (apiCode !== undefined) {
    return new FeishuAdapterError('feishu_api_error', { apiCode });
  }

  const httpStatus = httpStatusFrom(value);
  if (httpStatus === 401 || httpStatus === 403) {
    return new FeishuAdapterError('feishu_permission', { httpStatus });
  }
  if (httpStatus === 429) {
    return new FeishuAdapterError('feishu_rate_limited', { httpStatus });
  }
  if (
    value?.code === 'ECONNABORTED' ||
    value?.code === 'ETIMEDOUT' ||
    value?.name === 'TimeoutError'
  ) {
    return new FeishuAdapterError('feishu_timeout');
  }
  if (httpStatus !== undefined) {
    return new FeishuAdapterError('feishu_transport_error', { httpStatus });
  }
  return new FeishuAdapterError('feishu_transport_error');
}

function assertApiResponse(response) {
  if (response === null || response === undefined) {
    throw new FeishuAdapterError('feishu_transport_error');
  }
  const apiCode = apiCodeFrom(response);
  if (apiCode !== undefined) {
    throw new FeishuAdapterError('feishu_api_error', { apiCode });
  }
  if (response.code !== undefined && Number(response.code) !== 0) {
    throw new FeishuAdapterError('feishu_api_error', {
      apiCode: Number.isInteger(Number(response.code)) ? Number(response.code) : undefined,
    });
  }
  if (response.success === false) {
    throw new FeishuAdapterError('feishu_api_error');
  }
  return response;
}

function extractData(response) {
  assertApiResponse(response);
  if (response.data !== undefined) return response.data;
  return response;
}

function sanitizeText(value) {
  if (typeof value !== 'string') {
    throw new FeishuAdapterError('feishu_input_error');
  }
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeBoundary(text, index) {
  if (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  ) {
    return index - 1;
  }
  return index;
}

function splitPlainText(text, limit = TEXT_CHUNK_CHARS) {
  if (text.length === 0) return [];
  const chunks = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + limit, text.length);
    if (end < text.length) {
      end = safeBoundary(text, end);
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= offset + Math.floor(limit * 0.6)) {
        end = newline + 1;
      }
    }
    if (end <= offset) {
      end = Math.min(offset + 1, text.length);
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function streamingCardJson(content = '') {
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
      streaming_mode: true,
      streaming_config: {
        print_frequency_ms: { default: 70, android: 70, ios: 70, pc: 70 },
        print_step: { default: 1, android: 1, ios: 1, pc: 1 },
        print_strategy: 'fast',
      },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content,
          element_id: STREAM_ELEMENT_ID,
        },
      ],
    },
  };
}

function cardContentFits(content) {
  const card = streamingCardJson(content);
  return Buffer.byteLength(JSON.stringify(card), 'utf8') <= MAX_STREAM_CONTENT_BYTES;
}

function takeStreamingChunk(text) {
  let low = 1;
  let high = Math.min(text.length, MAX_STREAM_CONTENT_BYTES);
  let best = 1;
  while (low <= high) {
    let mid = Math.floor((low + high) / 2);
    mid = safeBoundary(text, mid);
    if (mid < 1) {
      low = 2;
      continue;
    }
    if (cardContentFits(text.slice(0, mid))) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function splitForStreaming(text) {
  if (text.length === 0) return [];
  const chunks = [];
  let offset = 0;
  while (offset < text.length) {
    const remaining = text.slice(offset);
    let length = takeStreamingChunk(remaining);
    if (length < remaining.length) {
      length = safeBoundary(remaining, length);
      const newline = remaining.lastIndexOf('\n', length - 1);
      if (newline >= Math.floor(length * 0.75)) {
        length = newline + 1;
      }
    }
    if (length <= 0) length = 1;
    chunks.push(remaining.slice(0, length));
    offset += length;
    if (chunks.length > MAX_STREAM_CARDS) {
      throw new FeishuAdapterError('feishu_stream_too_long');
    }
  }
  return chunks;
}

function fileTypeForName(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.doc') || lower.endsWith('.docx')) return 'doc';
  if (lower.endsWith('.xls') || lower.endsWith('.xlsx')) return 'xls';
  if (lower.endsWith('.ppt') || lower.endsWith('.pptx')) return 'ppt';
  return 'stream';
}

function safeFileName(fileName) {
  if (typeof fileName !== 'string') {
    throw new FeishuAdapterError('feishu_input_error');
  }
  const base = fileName.replace(/\\/g, '/').split('/').pop() || '';
  const cleaned = base
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    throw new FeishuAdapterError('feishu_input_error');
  }
  return cleaned;
}

function requireId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new FeishuAdapterError('feishu_input_error');
  }
  return value;
}

function sdkNamespace(module) {
  if (module?.Client || module?.WSClient) return module;
  return module?.default || module;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function flattenMenuEvent(data) {
  if (!isObject(data)) return null;
  if (typeof data.event_key === 'string' || isObject(data.operator)) {
    return data;
  }
  if (!isObject(data.event)) return null;

  const { header, event, ...rest } = data;
  return {
    ...rest,
    ...(isObject(header) ? header : {}),
    ...event,
  };
}

function invokeFireAndForget(callback, payload) {
  try {
    const result = callback(payload);
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch {
    // The upper layer owns event handling and error accounting.
  }
}

export function createFeishu(config, dependencies = {}) {
  const normalizedConfig = validateConfig(config);
  const requestTimeoutMs = positiveInteger(dependencies.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  const transferTimeoutMs = positiveInteger(
    dependencies.transferTimeoutMs,
    DEFAULT_TRANSFER_TIMEOUT_MS,
  );
  const streamThrottleMs = nonNegativeInteger(
    dependencies.streamThrottleMs,
    DEFAULT_STREAM_THROTTLE_MS,
  );
  const streamBatchChars = positiveInteger(
    dependencies.streamBatchChars,
    DEFAULT_STREAM_BATCH_CHARS,
  );
  const now = typeof dependencies.now === 'function' ? dependencies.now : () => Date.now();
  const makeUuid =
    typeof dependencies.randomUUID === 'function' ? dependencies.randomUUID : randomUUID;
  const providedHttpInstance = dependencies.httpInstance || undefined;

  let sdk = dependencies.sdk ? sdkNamespace(dependencies.sdk) : null;
  let client = dependencies.client || null;
  let connection = null;

  async function ensureSdk() {
    if (sdk) return sdk;
    try {
      sdk = sdkNamespace(await import('@larksuiteoapi/node-sdk'));
      if (!sdk?.Client || !sdk?.WSClient) {
        throw new Error('missing exports');
      }
      return sdk;
    } catch {
      throw new FeishuAdapterError('feishu_sdk_unavailable');
    }
  }

  function domainValue() {
    return sdk?.Domain?.Feishu ?? FEISHU_DOMAIN_URL;
  }

  function loggerLevelValue() {
    return sdk?.LoggerLevel?.fatal ?? 0;
  }

  async function ensureClient() {
    if (client) return client;
    const activeSdk = await ensureSdk();
    try {
      client = new activeSdk.Client({
        appId: normalizedConfig.appId,
        appSecret: normalizedConfig.appSecret,
        domain: domainValue(),
        httpInstance: providedHttpInstance,
        logger: SILENT_LOGGER,
        loggerLevel: loggerLevelValue(),
      });
      return client;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async function withTimeout(factory, timeoutMs, onLateValue) {
    let timer;
    let timedOut = false;
    const operation = Promise.resolve().then(factory);
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new FeishuAdapterError('feishu_timeout'));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([operation, timeout]);
      return result;
    } catch (error) {
      throw normalizeError(error);
    } finally {
      clearTimeout(timer);
      if (timedOut) {
        operation.then(onLateValue).catch(() => {});
      }
    }
  }

  async function createTextMessage(receiveIdType, receiveId, text) {
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () =>
        activeClient.im.v1.message.create({
          params: { receive_id_type: receiveIdType },
          data: {
            receive_id: receiveId,
            msg_type: 'text',
            content: JSON.stringify({ text }),
            uuid: makeUuid(),
          },
        }),
      requestTimeoutMs,
    );
    const data = extractData(response);
    if (typeof data?.message_id !== 'string' || data.message_id === '') {
      throw new FeishuAdapterError('feishu_transport_error');
    }
    return data.message_id;
  }

  async function sendPlainText(receiveId, text, receiveIdType = 'chat_id') {
    const chunks = splitPlainText(text);
    for (let index = 0; index < chunks.length; index += 1) {
      try {
        await createTextMessage(receiveIdType, receiveId, chunks[index]);
      } catch (error) {
        const normalized = normalizeError(error);
        if (index > 0) {
          normalized.partial = true;
          normalized.sentChunks = index;
        }
        throw normalized;
      }
    }
  }

  async function download(messageId, key, type) {
    requireId(messageId);
    requireId(key);
    if (type !== 'image' && type !== 'file') {
      throw new FeishuAdapterError('feishu_input_error');
    }
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () =>
        activeClient.im.v1.messageResource.get({
          params: { type },
          path: { message_id: messageId, file_key: key },
        }),
      transferTimeoutMs,
      (lateResponse) => {
        try {
          lateResponse?.getReadableStream?.().destroy?.();
        } catch {
          // Best-effort cleanup after a timed-out request resolves late.
        }
      },
    );

    if (response?.code !== undefined && Number(response.code) !== 0) {
      throw new FeishuAdapterError('feishu_api_error', { apiCode: Number(response.code) });
    }
    let readable;
    try {
      readable = response?.getReadableStream?.();
    } catch (error) {
      throw normalizeError(error);
    }
    if (!readable || typeof readable.pipe !== 'function') {
      throw new FeishuAdapterError('feishu_transport_error');
    }
    return readable;
  }

  async function sendFile(chatId, fileName, data) {
    requireId(chatId);
    const safeName = safeFileName(fileName);
    if (!Buffer.isBuffer(data)) {
      throw new FeishuAdapterError('feishu_input_error');
    }
    if (data.length === 0) {
      throw new FeishuAdapterError('feishu_upload_empty');
    }
    if (data.length > MAX_UPLOAD_BYTES) {
      throw new FeishuAdapterError('feishu_upload_too_large');
    }

    const activeClient = await ensureClient();
    let uploaded;
    try {
      uploaded = await withTimeout(
        () =>
          activeClient.im.v1.file.create({
            data: {
              file_type: fileTypeForName(safeName),
              file_name: safeName,
              file: data,
            },
          }),
        transferTimeoutMs,
      );
    } catch (error) {
      throw normalizeError(error);
    }

    let uploadedData;
    try {
      uploadedData = extractData(uploaded);
    } catch (error) {
      throw normalizeError(error);
    }
    const fileKey = uploadedData?.file_key;
    if (typeof fileKey !== 'string' || fileKey === '') {
      throw new FeishuAdapterError('feishu_upload_failed');
    }

    const response = await withTimeout(
      () =>
        activeClient.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'file',
            content: JSON.stringify({ file_key: fileKey }),
            uuid: makeUuid(),
          },
        }),
      requestTimeoutMs,
    );
    const dataResponse = extractData(response);
    if (typeof dataResponse?.message_id !== 'string' || dataResponse.message_id === '') {
      throw new FeishuAdapterError('feishu_transport_error');
    }
  }

  async function sendText(chatId, text) {
    requireId(chatId);
    const clean = sanitizeText(text);
    if (clean.length === 0) return;
    await sendPlainText(chatId, clean, 'chat_id');
  }

  async function sendTextToOpenId(openId, text) {
    requireId(openId);
    const clean = sanitizeText(text);
    if (clean.length === 0) return;
    await sendPlainText(openId, clean, 'open_id');
  }

  function createReply(chatId) {
    requireId(chatId);

    let targetText = '';
    let targetVersion = 0;
    let appliedText = '';
    let appliedVersion = 0;
    let lastFlushAt = Number.NEGATIVE_INFINITY;
    let timer = null;
    let flushPromise = null;
    let degraded = false;
    let finishing = false;
    let finishPromise = null;
    let updateSeen = false;
    const cards = [];
    const waiters = [];

    function resolveWaiters(all = false) {
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        const waiter = waiters[index];
        if (all || waiter.version <= appliedVersion) {
          waiters.splice(index, 1);
          waiter.resolve();
        }
      }
    }

    async function createStreamingCard() {
      const activeClient = await ensureClient();
      const createResponse = await withTimeout(
        () =>
          activeClient.cardkit.v1.card.create({
            data: {
              type: 'card_json',
              data: JSON.stringify(streamingCardJson()),
            },
          }),
        requestTimeoutMs,
      );
      const createData = extractData(createResponse);
      const cardId = createData?.card_id;
      if (typeof cardId !== 'string' || cardId === '') {
        throw new FeishuAdapterError('feishu_transport_error');
      }

      const sendResponse = await withTimeout(
        () =>
          activeClient.im.v1.message.create({
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: chatId,
              msg_type: 'interactive',
              content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
              uuid: makeUuid(),
            },
          }),
        requestTimeoutMs,
      );
      const sendData = extractData(sendResponse);
      if (typeof sendData?.message_id !== 'string' || sendData.message_id === '') {
        throw new FeishuAdapterError('feishu_transport_error');
      }

      return { cardId, sequence: 0, sentText: '', closed: false };
    }

    async function updateStreamingCard(card, content) {
      const activeClient = await ensureClient();
      const sequence = card.sequence + 1;
      const response = await withTimeout(
        () =>
          activeClient.cardkit.v1.cardElement.content({
            path: { card_id: card.cardId, element_id: STREAM_ELEMENT_ID },
            data: {
              uuid: `c_${card.cardId}_${sequence}`,
              content,
              sequence,
            },
          }),
        requestTimeoutMs,
      );
      assertApiResponse(response);
      card.sequence = sequence;
      card.sentText = content;
    }

    async function closeStreamingCard(card) {
      if (card.closed) return;
      const activeClient = await ensureClient();
      const sequence = card.sequence + 1;
      const response = await withTimeout(
        () =>
          activeClient.cardkit.v1.card.settings({
            path: { card_id: card.cardId },
            data: {
              settings: JSON.stringify({ config: { streaming_mode: false } }),
              uuid: `s_${card.cardId}_${sequence}`,
              sequence,
            },
          }),
        requestTimeoutMs,
      );
      assertApiResponse(response);
      card.sequence = sequence;
      card.closed = true;
    }

    async function applyStreamingText(text) {
      const chunks = splitForStreaming(text);
      if (chunks.length < cards.length) {
        throw new FeishuAdapterError('feishu_transport_error');
      }
      for (let index = 0; index < chunks.length; index += 1) {
        if (!cards[index]) {
          cards[index] = await createStreamingCard();
        }
        if (cards[index].sentText !== chunks[index]) {
          await updateStreamingCard(cards[index], chunks[index]);
        }
      }
    }

    async function closeAllCards() {
      for (const card of cards) {
        await closeStreamingCard(card);
      }
    }

    function startFlush() {
      if (flushPromise || degraded || appliedVersion >= targetVersion) return;
      const snapshotText = targetText;
      const snapshotVersion = targetVersion;
      flushPromise = (async () => {
        try {
          await applyStreamingText(snapshotText);
          appliedText = snapshotText;
          appliedVersion = snapshotVersion;
          lastFlushAt = now();
          resolveWaiters();
        } catch {
          degraded = true;
          resolveWaiters(true);
        } finally {
          flushPromise = null;
          if (!degraded && !finishing && targetVersion > appliedVersion) {
            scheduleFlush(false);
          }
        }
      })();
    }

    function scheduleFlush(force) {
      if (degraded) {
        resolveWaiters(true);
        return;
      }
      if (timer !== null) {
        if (!force) return;
        clearTimeout(timer);
        timer = null;
      }
      if (flushPromise) return;
      if (appliedVersion >= targetVersion) return;

      const elapsed = now() - lastFlushAt;
      const pendingChars = targetText.length - appliedText.length;
      const canFlushNow =
        force ||
        !Number.isFinite(lastFlushAt) ||
        elapsed >= streamThrottleMs ||
        pendingChars >= streamBatchChars;
      if (canFlushNow) {
        startFlush();
        return;
      }

      timer = setTimeout(() => {
        timer = null;
        startFlush();
      }, Math.max(1, streamThrottleMs - elapsed));
    }

    async function update(fullText) {
      if (finishing) {
        throw new FeishuAdapterError('feishu_stream_closed');
      }
      const clean = sanitizeText(fullText);
      updateSeen = true;
      if (degraded) return;

      if (clean.length < targetText.length && targetText.startsWith(clean)) {
        return;
      }
      if (clean === targetText && targetVersion > 0) {
        if (appliedVersion >= targetVersion) return;
        await new Promise((resolve) => waiters.push({ version: targetVersion, resolve }));
        return;
      }

      targetText = clean;
      targetVersion += 1;
      const waiter = new Promise((resolve) =>
        waiters.push({ version: targetVersion, resolve }),
      );
      scheduleFlush(false);
      await waiter;
    }

    async function finish(finalValue) {
      if (finishPromise) return finishPromise;
      finishing = true;
      const clean = sanitizeText(finalValue);
      finishPromise = (async () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (flushPromise) await flushPromise;
        resolveWaiters(true);

        const hasStream = updateSeen && (targetVersion > 0 || cards.length > 0);
        if (!degraded && hasStream) {
          targetText = clean;
          targetVersion += 1;
          try {
            await applyStreamingText(clean);
            appliedText = clean;
            appliedVersion = targetVersion;
            lastFlushAt = now();
            await closeAllCards();
          } catch {
            degraded = true;
          }
        }

        if (degraded || cards.length === 0) {
          if (clean.length > 0) await sendPlainText(chatId, clean);
        }
      })();

      try {
        await finishPromise;
      } finally {
        resolveWaiters(true);
      }
    }

    return { update, finish };
  }

  async function start(onEvent, onMenu) {
    if (typeof onEvent !== 'function') {
      throw new FeishuAdapterError('feishu_input_error');
    }
    if (onMenu !== undefined && typeof onMenu !== 'function') {
      throw new FeishuAdapterError('feishu_input_error');
    }
    if (connection) throw new FeishuAdapterError('feishu_config_error');

    // 在第一个 await 前占用连接。旧连接的超时和迟到事件不能影响新实例。
    const current = { socket: null, cancelled: Promise.withResolvers() };
    connection = current;
    try {
      await withTimeout(
        () => Promise.race([connect(current, onEvent, onMenu), current.cancelled.promise]),
        requestTimeoutMs,
      );
      if (connection !== current) throw new FeishuAdapterError('feishu_transport_error');
    } catch (error) {
      if (connection === current) {
        connection = null;
        try {
          current.socket?.close({ force: true });
        } catch {
          // 保留首次握手的失败原因。
        }
      }
      throw normalizeError(error);
    }
  }

  async function connect(current, onEvent, onMenu) {
    const activeSdk = await ensureSdk();
    await ensureClient();
    if (connection !== current) return;

    const dispatcher = new activeSdk.EventDispatcher({
      logger: SILENT_LOGGER,
      loggerLevel: loggerLevelValue(),
    });
    const registered = dispatcher.register({
      'im.message.receive_v1': (data) => {
        if (connection !== current) return;
        const event =
          data && typeof data === 'object' && data.sender && data.message
            ? data
            : data?.event;
        if (!event?.sender || !event?.message) return;
        invokeFireAndForget(onEvent, event);
      },
      'application.bot.menu_v6': (data) => {
        if (connection !== current || typeof onMenu !== 'function') return;
        const event = flattenMenuEvent(data);
        if (
          !event ||
          typeof event.event_key !== 'string' ||
          !isObject(event.operator)
        ) {
          return;
        }
        invokeFireAndForget(onMenu, event);
      },
    });

    // 部分 SDK 会在 start 返回前报告错误，先注册拒绝处理器。
    const ready = Promise.withResolvers();
    ready.promise.catch(() => {});
    const socket = new activeSdk.WSClient({
      appId: normalizedConfig.appId,
      appSecret: normalizedConfig.appSecret,
      domain: domainValue(),
      httpInstance: providedHttpInstance,
      logger: SILENT_LOGGER,
      loggerLevel: loggerLevelValue(),
      autoReconnect: true,
      handshakeTimeoutMs: requestTimeoutMs,
      onReady: () => ready.resolve(),
      onError: () => ready.reject(new FeishuAdapterError('feishu_transport_error')),
    });
    current.socket = socket;
    await socket.start({ eventDispatcher: registered || dispatcher });
    if (connection !== current || typeof socket.getConnectionStatus !== 'function') return;
    if (socket.getConnectionStatus()?.state !== 'connected') await ready.promise;
  }

  async function stop() {
    if (!connection) return;
    const current = connection;
    connection = null;
    current.cancelled.resolve();
    try {
      current.socket?.close({ force: true });
    } catch (error) {
      throw normalizeError(error);
    }
  }

  return {
    start,
    stop,
    download,
    sendFile,
    sendText,
    sendTextToOpenId,
    createReply,
  };
}
