import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createBridge } from '../src/bridge.js';
import { classifyMessage } from '../src/bridge-events.js';

const OWNER = 'ou_attachment_owner';
const OTHER = 'ou_attachment_other';
const CHAT = 'oc_attachment_chat';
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error('condition was not reached');
}

function privateEvent({
  messageId,
  messageType = 'text',
  content,
  openId = OWNER,
}) {
  return {
    sender: {
      sender_type: 'user',
      sender_id: { open_id: openId },
    },
    message: {
      message_id: messageId,
      chat_id: CHAT,
      chat_type: 'p2p',
      message_type: messageType,
      content: JSON.stringify(content),
    },
  };
}

async function createHarness(t, handlers = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'lark-attachments-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const calls = {
    texts: [],
    downloads: [],
    prompts: [],
    replies: [],
    fileReads: [],
    fileSends: [],
    resets: 0,
  };
  let replyNumber = 0;
  let saveNumber = 0;

  const feishu = {
    createReply(chatId) {
      const record = {
        id: ++replyNumber,
        chatId,
        operations: [],
      };
      calls.replies.push(record);
      return {
        async start() {
          record.operations.push(['start']);
        },
        async update(text) {
          record.operations.push(['update', text]);
        },
        async finish(text) {
          record.operations.push(['finish', text]);
        },
        async cancel(options) {
          record.operations.push(['cancel', options]);
        },
      };
    },
    async sendText(chatId, text) {
      calls.texts.push({ chatId, text });
    },
    async sendTextToOpenId(openId, text) {
      calls.texts.push({ openId, text });
    },
    async sendFile(chatId, fileName, data) {
      calls.fileSends.push({ chatId, fileName, data: Buffer.from(data) });
    },
    async download(messageId, key, type) {
      calls.downloads.push({ messageId, key, type });
      if (handlers.download) {
        return handlers.download({ messageId, key, type });
      }
      return Readable.from([Buffer.from(`bytes:${messageId}`)]);
    },
    async stop() {},
  };

  const files = {
    async saveIncoming(root, fileName, stream) {
      const chunks = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      const directory = path.join(root, 'lark_file', `msg-${++saveNumber}`);
      await mkdir(directory, { recursive: true });
      const savedPath = path.join(directory, path.basename(fileName));
      await writeFile(savedPath, Buffer.concat(chunks));
      return savedPath;
    },
    async readOutgoing(root, relativePath) {
      calls.fileReads.push(relativePath);
      const absolutePath = path.resolve(root, relativePath);
      return {
        fileName: path.basename(absolutePath),
        data: await readFile(absolutePath),
      };
    },
  };

  const copilot = {
    async ask(payload, onDelta, sendFile, options) {
      const message = JSON.parse(payload);
      calls.prompts.push(message);
      if (!handlers.ask) return `reply:${message.text}`;
      return handlers.ask({
        message,
        onDelta,
        sendFile,
        signal: options?.signal,
        calls,
      });
    },
    async reset() {
      calls.resets += 1;
    },
    async stop() {},
  };

  const config = {
    appId: 'cli_attachment_test',
    appSecret: 'synthetic-not-a-secret',
    allowedOpenIds: [],
    workspace,
    copilotPath: '/opt/copilot-test',
  };
  const bridge = await createBridge({
    config,
    feishu,
    copilot,
    files,
    ownerBinding: createOwnerBinding(OWNER),
  });
  t.after(() => bridge.stop({ drain: false }));
  return { bridge, calls, workspace };
}

test('standalone files always acknowledge, accumulate without a time window, and join the next turn', async (t) => {
  const h = await createHarness(t);
  h.bridge.onEvent(privateEvent({
    messageId: 'om_markdown',
    messageType: 'file',
    content: { file_key: 'file_markdown', file_name: 'README.MD' },
  }));
  h.bridge.onEvent(privateEvent({
    messageId: 'om_text',
    messageType: 'file',
    content: { file_key: 'file_text', file_name: 'notes.TxT' },
  }));
  h.bridge.onEvent(privateEvent({
    messageId: 'om_image',
    messageType: 'image',
    content: { image_key: 'img_attachment' },
  }));
  await h.bridge.flush();

  assert.equal(h.calls.prompts.length, 0);
  assert.deepEqual(h.calls.texts, [
    { chatId: CHAT, text: '已收到文件' },
    { chatId: CHAT, text: '已收到文件' },
    { chatId: CHAT, text: '已收到文件' },
  ]);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_next_turn',
    content: { text: '把这三个文件放一起看' },
  }));
  await h.bridge.flush();

  assert.equal(
    h.calls.prompts.length,
    1,
    JSON.stringify({ prompts: h.calls.prompts, texts: h.calls.texts }),
  );
  assert.equal(h.calls.prompts[0].text, '把这三个文件放一起看');
  assert.deepEqual(
    h.calls.prompts[0].attachments.map(({ type, name }) => [type, name]),
    [
      ['file', 'README.MD'],
      ['file', 'notes.TxT'],
      ['image', 'image'],
    ],
  );
  assert.ok(
    h.calls.prompts[0].attachments.every(
      ({ relative_path: relativePath }) =>
        /^lark_file\/msg-\d+\/[^/]+$/u.test(relativePath),
    ),
  );
});

test('an attachment arriving while text is generating aborts and recalls it, then resubmits once', async (t) => {
  const started = deferred();
  let attempts = 0;
  const h = await createHarness(t, {
    async ask({ message, onDelta, signal }) {
      attempts += 1;
      if (attempts === 1) {
        onDelta('旧片段');
        started.resolve();
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            onDelta('迟到片段');
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      assert.equal(message.text, '请总结这个文档');
      assert.equal(message.attachments.length, 1);
      return '合并处理完成';
    },
  });

  h.bridge.onEvent(privateEvent({
    messageId: 'om_generating',
    content: { text: '请总结这个文档' },
  }));
  await started.promise;
  h.bridge.onEvent(privateEvent({
    messageId: 'om_late_file',
    messageType: 'file',
    content: { file_key: 'file_late', file_name: 'report.pdf' },
  }));
  await h.bridge.flush();

  assert.equal(h.calls.prompts.length, 2);
  assert.equal(h.calls.prompts[0].attachments.length, 0);
  assert.equal(h.calls.prompts[1].attachments.length, 1);
  assert.equal(h.calls.prompts[1].attachments[0].name, 'report.pdf');
  assert.deepEqual(h.calls.texts, []);

  const oldReply = h.calls.replies[0];
  assert.deepEqual(oldReply.operations, [
    ['start'],
    ['update', '旧片段'],
    ['cancel', { recall: true }],
  ]);
  assert.equal(
    oldReply.operations.some(([operation]) => operation === 'finish'),
    false,
  );
  assert.equal(
    oldReply.operations.filter(([operation]) => operation === 'update').length,
    1,
  );
  assert.deepEqual(h.calls.replies[1].operations.at(-1), [
    'finish',
    '合并处理完成',
  ]);
});

test('resubmission reuses a completed delivery instead of sending the same file twice', async (t) => {
  const started = deferred();
  const originalText = '完成后把 report.txt 发给我';
  let attempts = 0;
  const h = await createHarness(t, {
    async ask({ message, sendFile, signal }) {
      attempts += 1;
      if (attempts === 1) {
        assert.equal(await sendFile('report.txt', () => true), 'sent');
        started.resolve();
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }
      assert.equal(message.text, originalText);
      assert.equal(message.attachments.length, 1);
      assert.equal(await sendFile('report.txt', () => true), 'sent');
      return '继续完成';
    },
  });
  await writeFile(path.join(h.workspace, 'report.txt'), 'report bytes');

  h.bridge.onEvent(privateEvent({
    messageId: 'om_start_send',
    content: { text: originalText },
  }));
  await started.promise;
  h.bridge.onEvent(privateEvent({
    messageId: 'om_join_after_send',
    messageType: 'file',
    content: { file_key: 'file_followup', file_name: 'input.docx' },
  }));
  await h.bridge.flush();

  assert.equal(h.calls.prompts.length, 2);
  assert.equal(h.calls.fileReads.length, 1);
  assert.equal(h.calls.fileSends.length, 1);
  assert.equal(h.calls.fileSends[0].fileName, 'report.txt');
});

test('a completed ordinary reply is not rerun when a file arrives afterwards', async (t) => {
  const h = await createHarness(t);
  h.bridge.onEvent(privateEvent({
    messageId: 'om_completed_text',
    content: { text: '普通问题' },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 1);
  assert.deepEqual(h.calls.replies[0].operations.at(-1), [
    'finish',
    'reply:普通问题',
  ]);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_late_standalone',
    messageType: 'file',
    content: { file_key: 'file_late_standalone', file_name: 'late.txt' },
  }));
  await h.bridge.flush();

  assert.equal(
    h.calls.prompts.length,
    1,
    JSON.stringify({ prompts: h.calls.prompts, texts: h.calls.texts }),
  );
  assert.deepEqual(h.calls.texts, [
    { chatId: CHAT, text: '已收到文件' },
  ]);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_after_late_file',
    content: { text: '结合刚才的文件回答' },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 2);
  assert.equal(h.calls.prompts[1].attachments.length, 1);
});

test('an explicit wait-for-file reply triggers one automatic continuation', async (t) => {
  const h = await createHarness(t, {
    async ask({ message }) {
      if (message.attachments.length === 0) return '请发文件';
      return '已完成总结';
    },
  });
  h.bridge.onEvent(privateEvent({
    messageId: 'om_waiting_task',
    content: { text: '帮我总结接下来发的文档' },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 1);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_waited_file',
    messageType: 'file',
    content: { file_key: 'file_waited', file_name: '周报.docx' },
  }));
  h.bridge.onEvent(privateEvent({
    messageId: 'om_waited_extra_file',
    messageType: 'file',
    content: { file_key: 'file_waited_extra', file_name: '补充材料.pdf' },
  }));
  await h.bridge.flush();

  assert.equal(h.calls.prompts.length, 2);
  assert.equal(h.calls.prompts[1].text, '帮我总结接下来发的文档');
  assert.deepEqual(
    h.calls.prompts[1].attachments.map(({ name }) => name),
    ['周报.docx', '补充材料.pdf'],
  );
  assert.deepEqual(h.calls.texts, []);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_extra_file',
    messageType: 'file',
    content: { file_key: 'file_extra', file_name: 'extra.txt' },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 2);
  assert.deepEqual(h.calls.texts, [
    { chatId: CHAT, text: '已收到文件' },
  ]);
});

test('explicit post text runs immediately while queued text defers for a fast-following file', async (t) => {
  const h = await createHarness(t);
  h.bridge.onEvent(privateEvent({
    messageId: 'om_post_with_text',
    messageType: 'post',
    content: {
      content: [
        [{ tag: 'text', text: '看看这个表格' }],
        [{ tag: 'file', file_key: 'post_file', file_name: '数据.xlsx' }],
      ],
    },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.prompts[0].message_type, 'post');
  assert.equal(h.calls.prompts[0].text, '看看这个表格');
  assert.equal(h.calls.prompts[0].attachments.length, 1);
  assert.deepEqual(h.calls.texts, []);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_fast_text',
    content: { text: '再补充一个问题' },
  }));
  h.bridge.onEvent(privateEvent({
    messageId: 'om_fast_file',
    messageType: 'file',
    content: { file_key: 'fast_file', file_name: '补充.md' },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 2);
  assert.equal(h.calls.prompts[1].text, '再补充一个问题');
  assert.deepEqual(
    h.calls.prompts[1].attachments.map(({ name }) => name),
    ['补充.md'],
  );
  assert.deepEqual(h.calls.texts, []);
});

test('/send is ordinary text; unauthorized files are ignored and /new clears later pending files', async (t) => {
  const h = await createHarness(t);
  await writeFile(path.join(h.workspace, 'report.txt'), 'report');
  h.bridge.onEvent(privateEvent({
    messageId: 'om_pending_file',
    messageType: 'file',
    content: { file_key: 'pending_file', file_name: 'pending.txt' },
  }));
  await h.bridge.flush();

  h.bridge.onEvent(privateEvent({
    messageId: 'om_unauthorized',
    messageType: 'file',
    content: { file_key: 'unauthorized_file', file_name: 'blocked.txt' },
    openId: OTHER,
  }));
  h.bridge.onEvent(privateEvent({
    messageId: 'om_send_command',
    content: { text: '/send report.txt' },
  }));
  await h.bridge.flush();
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.prompts[0].text, '/send report.txt');
  assert.equal(h.calls.prompts[0].attachments.length, 1);
  assert.equal(h.calls.downloads.length, 1);
  assert.equal(h.calls.fileSends.length, 0);

  h.bridge.onEvent(privateEvent({
    messageId: 'om_pending_before_new',
    messageType: 'file',
    content: { file_key: 'pending_before_new', file_name: 'clear-me.txt' },
  }));
  await h.bridge.flush();

  h.bridge.onEvent(privateEvent({
    messageId: 'om_new',
    content: { text: '/new' },
  }));
  await h.bridge.flush();
  h.bridge.onEvent(privateEvent({
    messageId: 'om_after_new',
    content: { text: '新会话的问题' },
  }));
  await h.bridge.flush();

  assert.equal(h.calls.resets, 1);
  assert.equal(h.calls.prompts.length, 2);
  assert.equal(h.calls.prompts[1].text, '新会话的问题');
  assert.deepEqual(h.calls.prompts[1].attachments, []);
});
