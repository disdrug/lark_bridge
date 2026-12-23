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
import { classifyMessage } from '../src/bridge-events.js';
import { readOutgoing, saveIncoming } from '../src/files.js';

const OWNER_OPEN_ID = 'ou_integration_owner';
const OWNER_CHAT_ID = 'oc_integration_owner_chat';
const MAX_CONTENT_CHARS = 256 * 1024;

function createOwnerBinding(ownerOpenId) {
  return {
    getOwnerOpenId() {
      return ownerOpenId;
    },
    async authorizeMessage(event, options = {}) {
      const result = classifyMessage(
        event,
        ownerOpenId,
        options.maxContentChars ?? MAX_CONTENT_CHARS,
      );
      return result.reason ? result : { ...result, ownerOpenId };
    },
  };
}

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
    async ask(prompt, onDelta, sendFile) {
      assert.equal(typeof prompt, 'string');
      assert.equal(typeof onDelta, 'function');
      calls.modelPrompts.push(prompt);
      if (modelHandler) {
        return modelHandler(prompt, onDelta, calls, sendFile);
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
  const ownerBinding = createStrictMock('ownerBinding', createOwnerBinding(OWNER_OPEN_ID));

  const bridge = await createBridge({
    config: {
      allowedOpenIds: [],
      workspace,
    },
    feishu,
    copilot,
    files,
    ownerBinding,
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

function extractPromptAttachment(prompt, type) {
  const message = JSON.parse(prompt);
  const attachment = message.attachments.find((entry) => entry.type === type);
  assert.ok(attachment, `missing ${type} attachment`);
  assert.ok(
    path.isAbsolute(attachment.local_path),
    `path must be absolute: ${attachment.local_path}`,
  );
  const relativePath = attachment.relative_path;
  assert.equal(path.posix.isAbsolute(relativePath), false);
  assert.equal(relativePath.includes('\\'), false);
  return attachment;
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

test('私聊图片与中文 Excel 保存后把原话和文件引用交给模型，并由同人原字节回传', async (t) => {
  let outgoingPath = null;
  const deliveryOutcomes = [];
  const harness = await createHarness(t, {
    async modelHandler(prompt, onDelta, _calls, sendFile) {
      const message = JSON.parse(prompt);
      if (outgoingPath && message.text === '把刚收到的中文季度报表发给我') {
        deliveryOutcomes.push(await sendFile(outgoingPath, () => true));
      }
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
  assert.deepEqual(harness.calls.textSends, [
    { chatId: OWNER_CHAT_ID, text: '已收到文件' },
    { chatId: OWNER_CHAT_ID, text: '已收到文件' },
  ]);
  assert.equal(harness.calls.modelPrompts.length, 0);

  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_integration_followup',
      messageType: 'text',
      content: JSON.stringify({ text: '一起处理这两个附件' }),
    }),
  );
  await harness.bridge.flush();
  assert.equal(harness.calls.modelPrompts.length, 1);
  const followupPrompt = JSON.parse(harness.calls.modelPrompts[0]);
  assert.equal(followupPrompt.message_type, 'text');
  assert.equal(followupPrompt.text, '一起处理这两个附件');
  assert.equal(followupPrompt.attachments.length, 2);

  const imageAttachment = extractPromptAttachment(
    harness.calls.modelPrompts[0],
    'image',
  );
  const excelAttachment = extractPromptAttachment(
    harness.calls.modelPrompts[0],
    'file',
  );
  const imagePath = imageAttachment.local_path;
  const excelPath = excelAttachment.local_path;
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
  assert.equal(imageSegments[0], 'lark_file');
  assert.equal(excelSegments[0], 'lark_file');
  assert.match(imageSegments[1], /^msg-/u);
  assert.match(excelSegments[1], /^msg-/u);
  assert.notEqual(imageSegments[1], excelSegments[1]);
  assert.equal(excelSegments.at(-1), excelName);

  const imageRelative = imageSegments.join('/');
  const excelRelative = excelSegments.join('/');
  assert.equal(imageAttachment.relative_path, imageRelative);
  assert.equal(excelAttachment.relative_path, excelRelative);
  assert.equal(imageAttachment.relative_path, `lark_file/${imageSegments[1]}/image`);
  assert.equal(
    excelAttachment.relative_path,
    `lark_file/${excelSegments[1]}/${excelName}`,
  );

  assert.deepEqual(await readFile(imagePath), imageBytes);
  assert.deepEqual(await readFile(excelPath), excelBytes);
  assert.equal(harness.calls.replies.length, 1);
  assert.equal(harness.calls.fileSends.length, 0);

  outgoingPath = excelAttachment.local_path;
  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_integration_send',
      messageType: 'text',
      content: JSON.stringify({
        text: '把刚收到的中文季度报表发给我',
      }),
    }),
  );
  await harness.bridge.flush();

  assert.deepEqual(deliveryOutcomes, ['sent']);
  assert.equal(harness.calls.fileReads.length, 1);
  assert.equal(
    harness.calls.fileReads[0].relativePath,
    excelAttachment.local_path,
  );
  assert.equal(harness.calls.fileSends.length, 1);
  assert.equal(harness.calls.fileSends[0].chatId, OWNER_CHAT_ID);
  assert.equal(harness.calls.fileSends[0].fileName, excelName);
  assert.deepEqual(harness.calls.fileSends[0].data, excelBytes);
  assert.equal(harness.calls.modelPrompts.length, 2);
  assert.equal(harness.calls.replies.length, 2);
  assert.deepEqual(harness.calls.textSends, [
    { chatId: OWNER_CHAT_ID, text: '已收到文件' },
    { chatId: OWNER_CHAT_ID, text: '已收到文件' },
  ]);
});

test('飞书 post 把正文、PPT 和行内图片合并到同一轮，资源与消息均去重', async (t) => {
  const h = await createHarness(t);
  const text = '你看看这个 ppt 在讲什么？';
  const file = { file_key: 'file_sample', file_name: '流程图.pptx', is_folder: false };
  const image = { tag: 'img', image_key: 'img_sample' };
  const bytes = Buffer.from('synthetic file');
  h.registerDownload('om_post', file.file_key, 'file', [bytes]);
  h.registerDownload('om_post', image.image_key, 'image', [Buffer.from('image')]);
  const event = privateMessageEvent({
    messageId: 'om_post', messageType: 'post',
    content: JSON.stringify({
      title: '',
      content: [[{ tag: 'text', text }], [image, image]],
      content_v2: [[{ tag: 'text', text }]],
      files: [file, file],
    }),
  });
  h.bridge.onEvent(event);
  h.bridge.onEvent(event);
  await h.bridge.flush();
  const { downloads, modelPrompts, textSends, fileSends } = h.calls;
  assert.deepEqual(downloads, [
    { messageId: 'om_post', resourceKey: file.file_key, resourceType: 'file' },
    { messageId: 'om_post', resourceKey: image.image_key, resourceType: 'image' },
  ]);
  assert.equal(modelPrompts.length, 1);
  const message = JSON.parse(modelPrompts[0]);
  assert.equal(message.text, text);
  assert.equal(message.message_type, 'post');
  assert.equal(message.attachments.length, 2);
  assert.equal(message.attachments[0].name, file.file_name);
  assert.deepEqual(await readFile(message.attachments[0].local_path), bytes);
  assert.deepEqual(
    message.attachments.map((attachment) => attachment.relative_path),
    message.attachments.map((attachment) =>
      path.relative(h.canonicalWorkspace, attachment.local_path)
        .split(path.sep)
        .join('/'),
    ),
  );
  for (const value of [OWNER_CHAT_ID, OWNER_OPEN_ID, 'om_post', file.file_key, image.image_key]) {
    assert.equal(modelPrompts[0].includes(value), false);
  }
  assert.equal(textSends.length, 0);
  assert.equal(fileSends.length, 0);
});

test('每轮都提供回传能力，使用原私聊和同一套路径校验', async (t) => {
  const name = '演示 文稿.pptx';
  const bytes = Buffer.from('synthetic attachment');
  const grants = [];
  const outcomes = [];
  const h = await createHarness(t, {
    async modelHandler(prompt, _onDelta, _calls, sendFile) {
      const message = JSON.parse(prompt);
      grants.push(Boolean(sendFile));
      if (sendFile && message.text === '能不能把刚才的演示发给我？') {
        outcomes.push(await sendFile(name, () => true));
      }
      return message.text;
    },
  });
  await writeFile(path.join(h.workspace, name), bytes);
  const texts = [
    '有 PPT 吗？', '不要发给我', '“发过来”是什么意思？',
    '再看看，如果有ppt，发过来', '看看这个文件里写了什么', '能不能把刚才的演示发给我？',
  ];
  for (const [i, text] of texts.entries()) {
    h.bridge.onEvent(privateMessageEvent({
      messageId: `om_req_${i}`, messageType: 'text', content: JSON.stringify({ text }),
    }));
  }
  await h.bridge.flush();
  assert.deepEqual(grants, [true, true, true, true, true, true]);
  assert.deepEqual(outcomes, ['sent']);
  assert.deepEqual(h.calls.modelPrompts.map((p) => JSON.parse(p).text), texts);
  const expected = { chatId: OWNER_CHAT_ID, fileName: name, data: bytes };
  assert.deepEqual(h.calls.fileSends, [expected]);
});

test('自然语言回传允许本机绝对路径，同时拒绝相对穿越、目录和在取消后发送', async (t) => {
  const outcomes = [];
  const h = await createHarness(t, {
    async modelHandler(_prompt, _onDelta, _calls, sendFile) {
      const targets = [
        '../outside.txt',
        path.join(path.dirname(h.workspace), 'outside.txt'),
        'config.json',
        '.env',
        'folder',
        'missing.txt',
      ];
      for (const target of targets) {
        outcomes.push(await sendFile(target, () => true));
      }
      outcomes.push(await sendFile('ok.txt', () => false));
      return '未发送';
    },
  });
  await writeFile(
    path.join(path.dirname(h.workspace), 'outside.txt'),
    'outside-readable',
  );
  await writeFile(path.join(h.workspace, 'config.json'), '{}');
  await writeFile(path.join(h.workspace, '.env'), 'LOCAL_ONLY=test');
  await mkdir(path.join(h.workspace, 'folder'));
  await writeFile(path.join(h.workspace, 'ok.txt'), 'test');
  h.bridge.onEvent(privateMessageEvent({
    messageId: 'om_safe_delivery', messageType: 'text',
    content: JSON.stringify({ text: '把那个文件发给我' }),
  }));
  await h.bridge.flush();
  assert.deepEqual(outcomes, [
    'invalid_path',
    'sent',
    'sent',
    'sent',
    'unavailable',
    'unavailable',
    'cancelled',
  ]);
  assert.equal(h.calls.fileSends.length, 3);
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
      content: JSON.stringify({ text: '把不可回传文件发给我' }),
      openId: 'ou_not_allowed',
      chatId: 'oc_not_allowed',
    }),
  );
  harness.bridge.onEvent(
    privateMessageEvent({
      messageId: 'om_unauthorized_post',
      messageType: 'post',
      openId: 'ou_not_allowed',
      content: JSON.stringify({
        content: [[{ tag: 'text', text: '把文件发过来' }]],
        files: [{ file_key: 'file_blocked', file_name: 'test.pptx' }],
      }),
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
