import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { readOutgoing, saveIncoming } from '../src/files.js';

const OWNER_OPEN_ID = 'ou_integration_owner';
const OWNER_CHAT_ID = 'oc_integration_owner_chat';

function fixedError(code) {
  return new Error(code);
}

function createStrictMock(name, implementation) {
  const target = Object.freeze({ ...implementation });
  return new Proxy(target, {
    get(object, property, receiver) {
      if (
        typeof property !== 'symbol' &&
        !Object.prototype.hasOwnProperty.call(object, property)
      ) {
        throw fixedError(`unexpected ${name}.${String(property)} access`);
      }
      return Reflect.get(object, property, receiver);
    },
    set() {
      throw fixedError(`${name} is read-only`);
    },
  });
}

function privateMessageEvent({
  messageId,
  content,
  messageType,
  openId = OWNER_OPEN_ID,
  chatId = OWNER_CHAT_ID,
  chatType = 'p2p',
  senderType = 'user',
}) {
  return {
    sender: {
      sender_type: senderType,
      sender_id: { open_id: openId },
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content,
    },
  };
}

async function createHarness(t, { modelHandler } = {}) {
  const root = await mkdtemp(
    path.join(tmpdir(), 'lark-bridge-integration-'),
  );
  const workspace = path.join(root, 'workspace');
  const statePath = path.join(root, 'state', 'dedupe.json');
  await mkdir(workspace, { recursive: true });
  const canonicalWorkspace = await realpath(workspace);

  const calls = {
    downloads: [],
    fileReads: [],
    fileSaves: [],
    fileSends: [],
    modelPrompts: [],
    replies: [],
    textSends: [],
  };
  const downloads = new Map();
  const now = 1_735_689_600_000;

  function registerDownload(messageId, resourceKey, resourceType, chunks) {
    downloads.set(
      `${messageId}\u0000${resourceType}\u0000${resourceKey}`,
      chunks.map((chunk) => Buffer.from(chunk)),
    );
  }

  const feishu = createStrictMock('feishu', {
    createReply(chatId) {
      assert.equal(typeof chatId, 'string');
      const reply = { chatId, updates: [], finishes: [] };
      calls.replies.push(reply);
      return {
        async update(text) {
          reply.updates.push(text);
        },
        async finish(text) {
          reply.finishes.push(text);
        },
      };
    },
    async sendText(chatId, text) {
      assert.equal(typeof chatId, 'string');
      assert.equal(typeof text, 'string');
      calls.textSends.push({ chatId, text });
    },
    async sendFile(chatId, fileName, data) {
      assert.equal(typeof chatId, 'string');
      assert.equal(typeof fileName, 'string');
      assert.ok(Buffer.isBuffer(data));
      calls.fileSends.push({
        chatId,
        fileName,
        data: Buffer.from(data),
      });
    },
    async download(messageId, resourceKey, resourceType) {
      calls.downloads.push({ messageId, resourceKey, resourceType });
      const key = `${messageId}\u0000${resourceType}\u0000${resourceKey}`;
      const chunks = downloads.get(key);
      if (!chunks) {
        throw fixedError(`unexpected download: ${key}`);
      }
      return Readable.from(chunks);
    },
    async stop() {},
  });

  const copilot = createStrictMock('copilot', {
    async ask(prompt, onDelta) {
      assert.equal(typeof prompt, 'string');
      assert.equal(typeof onDelta, 'function');
      calls.modelPrompts.push(prompt);
      if (modelHandler) {
        return modelHandler(prompt, onDelta, calls);
      }
      return '已处理';
    },
    async reset() {},
    async stop() {},
  });

  const files = createStrictMock('files', {
    async saveIncoming(targetWorkspace, fileName, stream) {
      calls.fileSaves.push({ targetWorkspace, fileName });
      return saveIncoming(targetWorkspace, fileName, stream);
    },
    async readOutgoing(targetWorkspace, relativePath) {
      calls.fileReads.push({ targetWorkspace, relativePath });
      return readOutgoing(targetWorkspace, relativePath);
    },
  });

  const bridge = await createBridge({
    config: {
      workspace,
      allowedOpenIds: [OWNER_OPEN_ID],
    },
    feishu,
    copilot,
    files,
    statePath,
    clock: () => now,
  });

  t.after(async () => {
    await bridge.stop({ drain: false });
    await rm(root, { recursive: true, force: true });
  });

  return {
    bridge,
    calls,
    canonicalWorkspace,
    registerDownload,
    workspace,
  };
}

function extractPromptPath(prompt, prefix) {
  assert.ok(prompt.startsWith(prefix), `unexpected prompt: ${prompt}`);
  const localPath = prompt.slice(prefix.length);
  assert.ok(path.isAbsolute(localPath), `path must be absolute: ${localPath}`);
  return localPath;
}

function extractReceiptPath(send) {
  const prefix = '回传此文件请发送：\n/send ';
  assert.equal(send.chatId, OWNER_CHAT_ID);
  assert.ok(send.text.startsWith(prefix), `unexpected receipt: ${send.text}`);
  const relativePath = send.text.slice(prefix.length);
  assert.equal(path.posix.isAbsolute(relativePath), false);
  assert.equal(path.win32.isAbsolute(relativePath), false);
  assert.equal(relativePath.includes('\\'), false);
  return relativePath;
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

test('私聊图片与中文 Excel 下载后发送确定性 /send 回执、把绝对路径交给模型，并由同人原字节回传', async (t) => {
  const harness = await createHarness(t, {
    modelHandler(_prompt, onDelta) {
      onDelta('已读取附件路径');
      return '附件处理完成';
    },
  });
  const imageBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x7f,
  ]);
  const excelBytes = Buffer.concat([
    Buffer.from('PK\u0003\u0004', 'latin1'),
    Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]),
    Buffer.from('中文 Excel 二进制载荷', 'utf8'),
  ]);
  const excelName = '2026 中文季度报表.xlsx';

  harness.registerDownload(
    'om_integration_image',
    'img_integration_key',
    'image',
    [imageBytes.subarray(0, 5), imageBytes.subarray(5)],
  );
  harness.registerDownload(
    'om_integration_excel',
    'file_integration_key',
    'file',
    [excelBytes.subarray(0, 7), excelBytes.subarray(7)],
  );

  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_integration_image',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_integration_key' }),
    }),
  );
  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_integration_excel',
      messageType: 'file',
      content: JSON.stringify({
        file_key: 'file_integration_key',
        file_name: excelName,
      }),
    }),
  );
  await harness.bridge.flush();

  assert.deepEqual(
    harness.calls.downloads.map(({ resourceType }) => resourceType),
    ['image', 'file'],
  );
  assert.equal(harness.calls.fileSaves.length, 2);
  assert.equal(
    harness.calls.textSends.length,
    2,
    'each successful download must send a deterministic /send receipt',
  );
  assert.equal(
    harness.calls.modelPrompts.length,
    2,
    'saved absolute inbox paths must be forwarded to Copilot',
  );

  const imagePath = extractPromptPath(
    harness.calls.modelPrompts[0],
    '图片已保存到本地路径：',
  );
  const excelPath = extractPromptPath(
    harness.calls.modelPrompts[1],
    '文件已保存到本地路径：',
  );
  const resolvedImagePath = await realpath(imagePath);
  const resolvedExcelPath = await realpath(excelPath);
  assert.ok(isWithin(harness.canonicalWorkspace, resolvedImagePath));
  assert.ok(isWithin(harness.canonicalWorkspace, resolvedExcelPath));

  const imageRelativeNative = path.relative(
    harness.canonicalWorkspace,
    resolvedImagePath,
  );
  const excelRelativeNative = path.relative(
    harness.canonicalWorkspace,
    resolvedExcelPath,
  );
  const imageSegments = imageRelativeNative.split(path.sep);
  const excelSegments = excelRelativeNative.split(path.sep);
  assert.equal(imageSegments[0], 'inbox');
  assert.equal(excelSegments[0], 'inbox');
  assert.match(imageSegments[1], /^msg-/u);
  assert.match(excelSegments[1], /^msg-/u);
  assert.notEqual(imageSegments[1], excelSegments[1]);
  assert.equal(excelSegments.at(-1), excelName);

  const imageRelative = imageSegments.join('/');
  const excelRelative = excelSegments.join('/');
  const imageReceipt = extractReceiptPath(harness.calls.textSends[0]);
  const excelReceipt = extractReceiptPath(harness.calls.textSends[1]);
  assert.equal(imageReceipt, imageRelative);
  assert.equal(excelReceipt, excelRelative);
  assert.match(imageReceipt, /^inbox\/msg-[^/]+\/image-om_integration_image$/u);
  assert.match(
    excelReceipt,
    /^inbox\/msg-[^/]+\/2026 中文季度报表\.xlsx$/u,
  );
  for (const receipt of harness.calls.textSends) {
    assert.equal(receipt.text.includes(harness.canonicalWorkspace), false);
    const receiptPath = extractReceiptPath(receipt);
    assert.equal(path.posix.isAbsolute(receiptPath), false);
    assert.equal(path.win32.isAbsolute(receiptPath), false);
  }

  assert.deepEqual(await readFile(imagePath), imageBytes);
  assert.deepEqual(await readFile(excelPath), excelBytes);
  assert.equal(harness.calls.replies.length, 2);
  assert.equal(harness.calls.fileSends.length, 0);

  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_integration_send',
      messageType: 'text',
      content: JSON.stringify({ text: `/send ${excelReceipt}` }),
    }),
  );
  await harness.bridge.flush();

  assert.equal(harness.calls.fileReads.length, 1);
  assert.equal(
    harness.calls.fileReads[0].relativePath,
    excelReceipt,
  );
  assert.equal(harness.calls.fileSends.length, 1);
  assert.equal(harness.calls.fileSends[0].chatId, OWNER_CHAT_ID);
  assert.equal(harness.calls.fileSends[0].fileName, excelName);
  assert.deepEqual(harness.calls.fileSends[0].data, excelBytes);
  assert.equal(harness.calls.modelPrompts.length, 2);
  assert.equal(harness.calls.replies.length, 2);
  assert.equal(harness.calls.textSends.length, 2);
});

test('非白名单私聊不能下载资源、访问文件、调用模型或回传文件', async (t) => {
  const harness = await createHarness(t);
  await writeFile(
    path.join(harness.workspace, '不可回传.txt'),
    'private',
    'utf8',
  );
  harness.registerDownload(
    'om_unauthorized_image',
    'img_unauthorized_key',
    'image',
    [Buffer.from('blocked')],
  );

  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_unauthorized_send',
      messageType: 'text',
      content: JSON.stringify({ text: '/send 不可回传.txt' }),
      openId: 'ou_not_allowed',
      chatId: 'oc_not_allowed',
    }),
  );
  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_unauthorized_image',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_unauthorized_key' }),
      openId: 'ou_not_allowed',
      chatId: 'oc_not_allowed',
    }),
  );
  await harness.bridge.flush();

  assert.equal(harness.calls.downloads.length, 0);
  assert.equal(harness.calls.fileReads.length, 0);
  assert.equal(harness.calls.fileSaves.length, 0);
  assert.equal(harness.calls.fileSends.length, 0);
  assert.equal(harness.calls.modelPrompts.length, 0);
  assert.equal(harness.calls.replies.length, 0);
  assert.equal(harness.calls.textSends.length, 0);
});

test('模型流式与最终输出中的 /send 只作为回复文本，不能触发文件回传', async (t) => {
  const modelResponse = '/send 模型不可触发.txt';
  const harness = await createHarness(t, {
    modelHandler(_prompt, onDelta) {
      onDelta(modelResponse);
      return modelResponse;
    },
  });
  await writeFile(
    path.join(harness.workspace, '模型不可触发.txt'),
    'must-not-be-sent',
    'utf8',
  );

  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_model_send_attempt',
      messageType: 'text',
      content: JSON.stringify({ text: '请在回答中输出 /send 指令' }),
    }),
  );
  await harness.bridge.flush();

  assert.equal(harness.calls.modelPrompts.length, 1);
  assert.equal(harness.calls.replies.length, 1);
  assert.deepEqual(harness.calls.replies[0].finishes, [modelResponse]);
  assert.equal(harness.calls.fileReads.length, 0);
  assert.equal(harness.calls.fileSends.length, 0);
  assert.equal(harness.calls.textSends.length, 0);
});
