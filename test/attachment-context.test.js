import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ATTACHMENT_RECEIVED_TEXT,
  createAttachmentContext,
  isWaitingForFileReply,
} from '../src/attachment-context.js';

test('fixed attachment acknowledgement wording is stable', () => {
  assert.equal(ATTACHMENT_RECEIVED_TEXT, '已收到文件');
});

test('waiting-for-file detection is conservative', () => {
  for (const reply of [
    '请发文件',
    '请发一下文档',
    '麻烦把周报.xlsx 发给我',
    '需要你提供原始文件',
  ]) {
    assert.equal(isWaitingForFileReply(reply), true, reply);
  }
  for (const reply of [
    '已完成，结果在这里',
    '请勿发送文件',
    '已经收到文件，无需再发送',
    '可以发送消息继续提问',
  ]) {
    assert.equal(isWaitingForFileReply(reply), false, reply);
  }
});

test('attachment context accumulates per chat, clears on reset, and deduplicates delivery', async () => {
  const context = createAttachmentContext();
  const first = { name: 'first.txt' };
  const second = { name: 'second.txt' };
  context.addPending('oc_one', [first]);
  context.addPending('oc_one', [second]);
  context.addPending('oc_two', [{ name: 'other.txt' }]);

  const round = context.beginRound('oc_one', {
    text: '处理文件',
    caption: '处理文件',
    messageType: 'text',
  });
  assert.deepEqual(round.attachments, [first, second]);
  assert.equal(context.pendingCount('oc_one'), 0);
  assert.equal(context.completeRound(round.id), true);

  let sends = 0;
  const delivery = context.beginRound('oc_one', {
    text: '发给我',
    caption: '发给我',
    messageType: 'text',
  });
  const firstResult = await context.runDelivery(delivery.id, 'report.txt', () => {
    sends += 1;
    return 'sent';
  });
  const secondResult = await context.runDelivery(delivery.id, 'report.txt', () => {
    sends += 1;
    return 'sent';
  });
  assert.equal(firstResult, 'sent');
  assert.equal(secondResult, 'sent');
  assert.equal(sends, 1);

  context.clearAll();
  assert.equal(context.pendingCount('oc_two'), 0);
});
