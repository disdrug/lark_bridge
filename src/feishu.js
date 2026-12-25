import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { MAX_INCOMING_FILE_BYTES, MAX_OUTGOING_FILE_BYTES } from './files.js';
import {
  createSessionActionController,
  renderSessionCard,
} from './session-cards.js';

const FEISHU_DOMAIN_URL = 'https://open.feishu.cn';
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_THROTTLE_MS = 200;
const DEFAULT_STREAM_BATCH_CHARS = 400;
const DEFAULT_LOADING_FRAME_INTERVAL_MS = 300;
const DEFAULT_LOADING_FRAME_TIMEOUT_MS = 500;
const DEFAULT_LOADING_ANIMATION_TIMEOUT_MS = 10 * 60 * 1000;
const TEXT_CHUNK_CHARS = 3_500;
const MAX_STREAM_CONTENT_BYTES = 24 * 1024;
const MAX_STREAM_CARDS = 8;
const STREAM_ELEMENT_ID = 'streaming_md';
const LOADING_ELEMENT_ID = 'streaming_loading';
const GENERATING_TEXT = '正在生成';
const LOADING_FRAMES = Object.freeze(['◐', '◓', '◑', '◒']);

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
  feishu_download_too_large: 'File exceeds the Feishu download limit',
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

function declaredContentLength(headers) {
  if (headers === null || headers === undefined) return null;
  let raw;
  try {
    raw =
      typeof headers.get === 'function'
        ? headers.get('content-length')
        : headers['content-length'] ?? headers['Content-Length'];
  } catch {
    return null;
  }
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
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

function hasVisibleText(value) {
  for (const character of value) {
    if (
      !/[\s\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cs}\p{Co}\p{Cn}]/u.test(
        character,
      )
    ) {
      return true;
    }
  }
  return false;
}

function loadingText(frameIndex = 0) {
  return `${LOADING_FRAMES[frameIndex % LOADING_FRAMES.length]} ${GENERATING_TEXT}`;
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

function streamingLoadingCardJson() {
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
          element_id: LOADING_ELEMENT_ID,
          content: loadingText(0),
        },
      ],
    },
  };
}

function settledEmptyCardJson() {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      streaming_mode: false,
    },
    body: {
      elements: [],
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

function isOpenId(value) {
  return typeof value === 'string' && /^ou_[A-Za-z0-9_-]+$/u.test(value);
}

function parseGroupCount(value) {
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) {
    throw new FeishuAdapterError('feishu_transport_error');
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count)) {
    throw new FeishuAdapterError('feishu_transport_error');
  }
  return count;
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
  const loadingFrameIntervalMs = nonNegativeInteger(
    dependencies.loadingFrameIntervalMs,
    DEFAULT_LOADING_FRAME_INTERVAL_MS,
  );
  const loadingFrameTimeoutMs = positiveInteger(
    dependencies.loadingFrameTimeoutMs,
    Math.min(requestTimeoutMs, DEFAULT_LOADING_FRAME_TIMEOUT_MS),
  );
  const loadingAnimationTimeoutMs = positiveInteger(
    dependencies.loadingAnimationTimeoutMs,
    DEFAULT_LOADING_ANIMATION_TIMEOUT_MS,
  );
  const now = typeof dependencies.now === 'function' ? dependencies.now : () => Date.now();
  const makeUuid =
    typeof dependencies.randomUUID === 'function' ? dependencies.randomUUID : randomUUID;
  const providedHttpInstance = dependencies.httpInstance || undefined;
  // 只记录固定事件名和原因码，不记录事件内容或身份标识。
  const diagnostic = (event, fields) => {
    try {
      dependencies.logger?.info?.(event, fields);
    } catch {
      // 诊断日志失败不能影响事件处理。
    }
  };

  const sessionActions = createSessionActionController({
    logger: { warn: (event) => diagnostic(event) },
  });

  let sdk = dependencies.sdk ? sdkNamespace(dependencies.sdk) : null;
  let client = dependencies.client || null;
  let connection = null;
  let botOpenId = null;
  let botOpenIdRequest = null;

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

  async function getGroupInfo(chatId) {
    requireId(chatId);
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () => activeClient.im.v1.chat.get({ path: { chat_id: chatId } }),
      requestTimeoutMs,
    );
    const data = extractData(response);
    return {
      userCount: parseGroupCount(data?.user_count),
      botCount: parseGroupCount(data?.bot_count),
    };
  }

  async function getGroupUserOpenIds(chatId) {
    requireId(chatId);
    const activeClient = await ensureClient();
    const openIds = new Set();
    const pageTokens = new Set();
    let pageToken;

    while (true) {
      const params = { member_id_type: 'open_id', page_size: 100 };
      if (pageToken !== undefined) params.page_token = pageToken;
      const response = await withTimeout(
        () => activeClient.im.v1.chatMembers.get({
          path: { chat_id: chatId },
          params,
        }),
        requestTimeoutMs,
      );
      const data = extractData(response);
      if (!Array.isArray(data?.items) || typeof data.has_more !== 'boolean') {
        throw new FeishuAdapterError('feishu_transport_error');
      }
      for (const member of data.items) {
        if (member?.member_id_type !== 'open_id' || !isOpenId(member.member_id)) {
          throw new FeishuAdapterError('feishu_transport_error');
        }
        openIds.add(member.member_id);
      }
      if (!data.has_more) return [...openIds];
      if (
        typeof data.page_token !== 'string' ||
        data.page_token.trim() === '' ||
        pageTokens.has(data.page_token)
      ) {
        throw new FeishuAdapterError('feishu_transport_error');
      }
      pageToken = data.page_token;
      pageTokens.add(pageToken);
    }
  }

  async function getBotOpenId() {
    if (botOpenId !== null) return botOpenId;
    if (botOpenIdRequest === null) {
      botOpenIdRequest = (async () => {
        const activeClient = await ensureClient();
        const response = await withTimeout(
          () => activeClient.request({ url: '/open-apis/bot/v3/info', method: 'GET' }),
          requestTimeoutMs,
        );
        assertApiResponse(response);
        const openId = response?.bot?.open_id;
        if (!isOpenId(openId)) {
          throw new FeishuAdapterError('feishu_transport_error');
        }
        botOpenId = openId;
        return openId;
      })();
    }
    const pending = botOpenIdRequest;
    try {
      return await pending;
    } finally {
      if (botOpenIdRequest === pending) botOpenIdRequest = null;
    }
  }

  // Use the same SDK client and application token as the rest of Bridge.
  // Only these read-only document endpoints are exposed to the document tool.
  async function getWikiNode(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u.test(token)) {
      throw new FeishuAdapterError('feishu_input_error');
    }
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () => activeClient.wiki.v2.space.getNode({ params: { token } }),
      requestTimeoutMs,
    );
    return extractData(response);
  }

  async function getDocumentRawContent(documentId) {
    if (typeof documentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u.test(documentId)) {
      throw new FeishuAdapterError('feishu_input_error');
    }
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () => activeClient.docx.v1.document.rawContent({ path: { document_id: documentId } }),
      requestTimeoutMs,
    );
    return extractData(response);
  }

  async function postBotMention(targetId, openId, name, text, isReply) {
    requireId(targetId);
    if (!isOpenId(openId)) throw new FeishuAdapterError('feishu_input_error');
    const cleanName = sanitizeText(name);
    const cleanText = sanitizeText(text);
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () => {
        const data = {
          msg_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              content: [[
                { tag: 'at', user_id: openId, user_name: cleanName },
                { tag: 'text', text: cleanText },
              ]],
            },
          }),
          uuid: makeUuid(),
        };
        if (isReply) {
          return activeClient.im.v1.message.reply({
            path: { message_id: targetId },
            data,
          });
        }
        return activeClient.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: targetId, ...data },
        });
      },
      requestTimeoutMs,
    );
    const data = extractData(response);
    if (typeof data?.message_id !== 'string' || data.message_id.trim() === '') {
      throw new FeishuAdapterError('feishu_transport_error');
    }
    return data.message_id;
  }

  async function sendBotMention(chatId, openId, name, text) {
    return postBotMention(chatId, openId, name, text, false);
  }

  async function replyBotMention(messageId, openId, name, text) {
    return postBotMention(messageId, openId, name, text, true);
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
    const declaredLength = declaredContentLength(response?.headers);
    if (declaredLength !== null && declaredLength > BigInt(MAX_INCOMING_FILE_BYTES)) {
      try {
        response?.getReadableStream?.()?.destroy?.();
      } catch {
        // Best-effort cleanup when rejecting an oversized resource.
      }
      throw new FeishuAdapterError('feishu_download_too_large');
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
    if (data.length > MAX_OUTGOING_FILE_BYTES) {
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

  async function sendSessionCard(chatId, view) {
    requireId(chatId);
    const card = renderSessionCard(view);
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () =>
        activeClient.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'interactive',
            content: JSON.stringify(card),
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

  async function updateSessionCard(messageId, view) {
    requireId(messageId);
    const card = renderSessionCard(view);
    const activeClient = await ensureClient();
    const response = await withTimeout(
      () =>
        activeClient.im.v1.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        }),
      requestTimeoutMs,
    );
    assertApiResponse(response);
    return messageId;
  }

  function onSessionAction(listener) {
    return sessionActions.onSessionAction(listener);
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
    let startPromise = null;
    let finishPromise = null;
    let cancelPromise = null;
    let updateSeen = false;
    let loadingAnimationControl = null;
    let loadingAnimationTask = null;
    let loadingExpiryTimer = null;
    let loadingExpiryPromise = null;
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

    function enqueueCardOperation(card, operation) {
      const result = card.operation.then(operation, operation);
      card.operation = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }

    async function createCard(cardJson, content = '', loading = false) {
      const activeClient = await ensureClient();
      const createResponse = await withTimeout(
        () =>
          activeClient.cardkit.v1.card.create({
            data: {
              type: 'card_json',
              data: JSON.stringify(cardJson),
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

      return {
        cardId,
        messageId: sendData.message_id,
        sequence: 0,
        sentText: content,
        closed: false,
        recalled: false,
        state: loading ? 'loading' : 'content',
        operation: Promise.resolve(),
      };
    }

    async function createStreamingCard() {
      return createCard(streamingCardJson(), '');
    }

    async function createLoadingCard() {
      return createCard(streamingLoadingCardJson(), '', true);
    }

    async function replaceStreamingCard(card, content) {
      await stopLoadingAnimation();
      return enqueueCardOperation(card, async () => {
        const activeClient = await ensureClient();
        const sequence = card.sequence + 1;
        const response = await withTimeout(
          () =>
            activeClient.cardkit.v1.card.update({
              path: { card_id: card.cardId },
              data: {
                card: {
                  type: 'card_json',
                  data: JSON.stringify(streamingCardJson(content)),
                },
                uuid: `r_${card.cardId}_${sequence}`,
                sequence,
              },
            }),
          requestTimeoutMs,
        );
        assertApiResponse(response);
        card.sequence = sequence;
        card.sentText = content;
        card.state = 'content';
      });
    }

    async function updateLoadingFrame(card, frameIndex, timeoutMs) {
      return enqueueCardOperation(card, async () => {
        if (card.state !== 'loading' || card.recalled || card.closed) {
          return false;
        }
        const activeClient = await ensureClient();
        const sequence = card.sequence + 1;
        // Reserve this sequence before awaiting so a timed-out request cannot
        // arrive later with the same sequence as the first text replacement.
        card.sequence = sequence;
        const content = loadingText(frameIndex);
        const response = await withTimeout(
          () =>
            activeClient.cardkit.v1.cardElement.content({
              path: { card_id: card.cardId, element_id: LOADING_ELEMENT_ID },
              data: {
                uuid: `l_${card.cardId}_${sequence}`,
                content,
                sequence,
              },
            }),
          timeoutMs,
        );
        assertApiResponse(response);
        card.sentText = content;
        return true;
      });
    }

    async function updateStreamingCard(card, content) {
      return enqueueCardOperation(card, async () => {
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
      });
    }

    async function closeStreamingCard(card) {
      if (card.closed) return;
      return enqueueCardOperation(card, async () => {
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
      });
    }

    async function recallStreamingCard(card) {
      if (card.recalled) return true;
      return enqueueCardOperation(card, async () => {
        if (card.recalled) return true;
        const activeClient = await ensureClient();
        if (typeof activeClient.im?.v1?.message?.delete !== 'function') {
          return false;
        }
        const response = await withTimeout(
          () =>
            activeClient.im.v1.message.delete({
              path: { message_id: card.messageId },
            }),
          requestTimeoutMs,
        );
        assertApiResponse(response);
        card.recalled = true;
        return true;
      });
    }

    async function settleLoadingCard(card) {
      return enqueueCardOperation(card, async () => {
        const activeClient = await ensureClient();
        const sequence = card.sequence + 1;
        const response = await withTimeout(
          () =>
            activeClient.cardkit.v1.card.update({
              path: { card_id: card.cardId },
              data: {
                card: {
                  type: 'card_json',
                  data: JSON.stringify(settledEmptyCardJson()),
                },
                uuid: `e_${card.cardId}_${sequence}`,
                sequence,
              },
            },
          ),
          requestTimeoutMs,
        );
        assertApiResponse(response);
        card.sequence = sequence;
        card.sentText = '';
        card.state = 'settled';
        card.closed = true;
      });
    }

    async function cleanupStreamingCards({ recallAll = false } = {}) {
      for (const card of cards) {
        if (card.recalled) continue;
        if (recallAll) {
          try {
            if (await recallStreamingCard(card)) continue;
          } catch {
            // Fall through to the normal cleanup path.
          }
        }
        if (card.state === 'loading') {
          try {
            if (await recallStreamingCard(card)) continue;
          } catch {
            // Fall through to a non-loading card when recall is unavailable.
          }
          try {
            await settleLoadingCard(card);
            continue;
          } catch {
            // Best-effort final attempt to disable streaming mode below.
          }
        }
        if (!card.closed) {
          try {
            await closeStreamingCard(card);
          } catch {
            // Cleanup must not mask the original failure or cancellation.
          }
        }
      }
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
        if (cards[index].state === 'loading') {
          await replaceStreamingCard(cards[index], chunks[index]);
        } else if (cards[index].sentText !== chunks[index]) {
          await updateStreamingCard(cards[index], chunks[index]);
        }
      }
    }

    async function closeAllCards() {
      for (const card of cards) {
        if (card.recalled) continue;
        await closeStreamingCard(card);
      }
    }

    function haltLoadingAnimation() {
      const control = loadingAnimationControl;
      if (!control) return;
      control.stopped = true;
      if (control.timer !== null) {
        clearTimeout(control.timer);
        control.timer = null;
      }
      if (control.wake) {
        const wake = control.wake;
        control.wake = null;
        wake();
      }
    }

    async function stopLoadingAnimation() {
      haltLoadingAnimation();
      if (loadingExpiryTimer !== null) {
        clearTimeout(loadingExpiryTimer);
        loadingExpiryTimer = null;
      }
      const task = loadingAnimationTask;
      if (task) await task;
      const expiry = loadingExpiryPromise;
      if (expiry) await expiry;
    }

    function startLoadingWatchdog(card) {
      if (
        loadingExpiryTimer !== null ||
        loadingExpiryPromise ||
        finishing ||
        degraded ||
        card.state !== 'loading'
      ) {
        return;
      }
      loadingExpiryTimer = setTimeout(() => {
        loadingExpiryTimer = null;
        if (
          finishing ||
          degraded ||
          card.state !== 'loading' ||
          card.recalled
        ) {
          return;
        }
        haltLoadingAnimation();
        degraded = true;
        const run = (async () => {
          const task = loadingAnimationTask;
          if (task) await task;
          await cleanupStreamingCards();
        })();
        let tracked;
        tracked = run.finally(() => {
          if (loadingExpiryPromise === tracked) {
            loadingExpiryPromise = null;
          }
        });
        loadingExpiryPromise = tracked;
      }, loadingAnimationTimeoutMs);
    }

    function startLoadingAnimation(card) {
      if (
        loadingFrameIntervalMs === 0 ||
        finishing ||
        degraded ||
        card.state !== 'loading' ||
        loadingAnimationControl
      ) {
        return;
      }
      const control = {
        stopped: false,
        timer: null,
        wake: null,
      };
      loadingAnimationControl = control;
      let frameIndex = 0;

      const waitFor = (delay) =>
        new Promise((resolve) => {
          control.wake = resolve;
          control.timer = setTimeout(() => {
            control.timer = null;
            control.wake = null;
            resolve();
          }, Math.max(1, delay));
        });

      let task;
      task = (async () => {
        while (
          !control.stopped &&
          !finishing &&
          !degraded &&
          card.state === 'loading'
        ) {
          await waitFor(loadingFrameIntervalMs);
          if (
            control.stopped ||
            finishing ||
            degraded ||
            card.state !== 'loading'
          ) {
            break;
          }
          frameIndex = (frameIndex + 1) % LOADING_FRAMES.length;
          try {
            const updated = await updateLoadingFrame(
              card,
              frameIndex,
              loadingFrameTimeoutMs,
            );
            if (!updated) break;
          } catch {
            control.stopped = true;
            break;
          }
        }
      })()
        .catch(() => {})
        .finally(() => {
          if (control.timer !== null) {
            clearTimeout(control.timer);
            control.timer = null;
          }
          if (control.wake) {
            const wake = control.wake;
            control.wake = null;
            wake();
          }
          if (loadingAnimationControl === control) {
            loadingAnimationControl = null;
          }
          if (loadingAnimationTask === task) {
            loadingAnimationTask = null;
          }
        });
      loadingAnimationTask = task;
    }

    async function start() {
      if (finishing) {
        throw new FeishuAdapterError('feishu_stream_closed');
      }
      if (startPromise) return startPromise;
      startPromise = (async () => {
        if (degraded) return;
        try {
          const card = await createLoadingCard();
          cards.push(card);
          startLoadingAnimation(card);
          startLoadingWatchdog(card);
        } catch {
          degraded = true;
        }
      })();
      return startPromise;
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
      if (startPromise) await startPromise;
      if (finishing) {
        throw new FeishuAdapterError('feishu_stream_closed');
      }
      if (degraded) return;

      if (clean.length < targetText.length && targetText.startsWith(clean)) {
        return;
      }
      const hasDisplayedContent = cards.some((card) => card.state === 'content');
      if (!hasDisplayedContent && !hasVisibleText(clean)) {
        targetText = clean;
        return;
      }
      if (!hasDisplayedContent) {
        void stopLoadingAnimation();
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
      if (cancelPromise) return cancelPromise;
      if (finishPromise) return finishPromise;
      finishing = true;
      const clean = sanitizeText(finalValue);
      finishPromise = (async () => {
        await stopLoadingAnimation();
        if (startPromise) await startPromise;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (flushPromise) await flushPromise;
        resolveWaiters(true);

        const finalText = hasVisibleText(clean)
          ? clean
          : hasVisibleText(targetText)
            ? targetText
            : '';
        const hasStream =
          cards.length > 0 || (updateSeen && targetVersion > 0);
        let deliveredOnCard = false;
        if (!degraded && hasStream && finalText !== '') {
          targetText = finalText;
          targetVersion += 1;
          try {
            await applyStreamingText(finalText);
            appliedText = finalText;
            appliedVersion = targetVersion;
            lastFlushAt = now();
            await closeAllCards();
            deliveredOnCard = cards.some(
              (card) =>
                card.state === 'content' &&
                !card.recalled &&
                card.sentText.length > 0,
            );
          } catch {
            degraded = true;
          }
        }

        if (!deliveredOnCard) {
          await cleanupStreamingCards();
          if (hasVisibleText(clean)) await sendPlainText(chatId, clean);
        }
      })();

      try {
        await finishPromise;
      } finally {
        resolveWaiters(true);
      }
    }

    async function cancel({ recall = false } = {}) {
      if (!cancelPromise) {
        if (finishPromise) return finishPromise;
        finishing = true;
        cancelPromise = (async () => {
          await stopLoadingAnimation();
          if (startPromise) await startPromise;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (flushPromise) await flushPromise;
          resolveWaiters(true);
          await cleanupStreamingCards({ recallAll: recall === true });
        })();
      }
      await cancelPromise;
      if (recall === true) {
        await cleanupStreamingCards({ recallAll: true });
      }
    }

    return { start, update, finish, cancel };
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
      'card.action.trigger': (data) => {
        if (connection !== current) return;
        return sessionActions.handleActionEvent(data);
      },
      'application.bot.menu_v6': (data) => {
        if (connection !== current || typeof onMenu !== 'function') return;
        diagnostic('menu_event_received');
        const event = flattenMenuEvent(data);
        if (
          !event ||
          typeof event.event_key !== 'string' ||
          !isObject(event.operator)
        ) {
          let reason = 'operator_missing';
          if (!event) reason = 'payload_invalid';
          else if (typeof event.event_key !== 'string') reason = 'event_key_missing';
          diagnostic('menu_event_malformed', { reason });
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
    getGroupInfo,
    getGroupUserOpenIds,
    getBotOpenId,
    getWikiNode,
    getDocumentRawContent,
    sendBotMention,
    replyBotMention,
    sendSessionCard,
    updateSessionCard,
    onSessionAction,
    createReply,
  };
}
