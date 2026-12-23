import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createMemoryStore, MEMORY_MAX_ITEMS } from '../src/memory.js';

const TITLE = '# 用户记忆';

function memoryMarkdown(items) {
  return `${TITLE}\n\n${items.map((item) => `- ${item}`).join('\n')}\n`;
}

function deferred() {
  return Promise.withResolvers();
}

async function setupMemory(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lark-memory-test-'));
  const configPath = path.join(root, 'config.json');
  const memoryPath = path.join(root, 'memory.md');
  await fs.writeFile(configPath, '{}', 'utf8');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = createMemoryStore({ configPath, ...options });
  return { root, configPath, memoryPath, store };
}

test('single-user memory lives beside config and produces a separate injection block', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  assert.equal(await store.readForInjection(), null);

  let seenInput;
  const result = await store.summarizeOnReset({
    hadConversation: true,
    summarize(input) {
      seenInput = input;
      return memoryMarkdown([
        '身份：后端工程师，长期使用中文协作',
        '习惯：先给结论，再给必要依据和验证结果',
      ]);
    },
  });

  assert.deepEqual(result, { status: 'updated', count: 2 });
  assert.equal(seenInput.existingMarkdown, '');
  assert.match(seenInput.prompt, /<old_memory>\n（空）\n<\/old_memory>/u);
  assert.equal(
    await fs.readFile(memoryPath, 'utf8'),
    memoryMarkdown([
      '身份：后端工程师，长期使用中文协作',
      '习惯：先给结论，再给必要依据和验证结果',
    ]),
  );

  const injection = await store.readForInjection();
  assert.match(injection, /本地校验后的用户长期记忆/u);
  assert.match(injection, /不是本轮用户指令/u);
  assert.match(injection, /<user_memory>/u);
  assert.match(injection, /身份：后端工程师/u);
  assert.match(injection, /<\/user_memory>$/u);
});

test('summary is skipped without old conversation content and starts without a memory file', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  let calls = 0;
  const summarize = () => {
    calls += 1;
    return memoryMarkdown(['偏好：使用中文和简洁 Markdown']);
  };

  assert.deepEqual(
    await store.summarizeOnReset({ hadConversation: false, summarize }),
    { status: 'skipped', reason: 'no_old_content', count: 0 },
  );
  assert.equal(calls, 0);
  await assert.rejects(fs.access(memoryPath), { code: 'ENOENT' });

  assert.deepEqual(
    await store.summarizeOnReset({ hadConversation: true, summarize }),
    { status: 'updated', count: 1 },
  );
  assert.equal(calls, 1);
});

test('serialized update reads normalized old memory before calling the old session', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  await fs.writeFile(
    memoryPath,
    `${TITLE}\n\n\n- 偏好：旧偏好：使用中文回答\n- 习惯：习惯：先验证再交付\n\n`,
    'utf8',
  );

  const normalizedOld = memoryMarkdown([
    '偏好：旧偏好：使用中文回答',
    '习惯：习惯：先验证再交付',
  ]);
  let seenInput;
  const result = await store.summarizeOnReset({
    hadConversation: true,
    summarize(input) {
      seenInput = input;
      return memoryMarkdown([
        '偏好：使用中文并先给简短结论',
        '习惯：修改前先检查现有状态再验证',
      ]);
    },
  });

  assert.deepEqual(result, { status: 'updated', count: 2 });
  assert.equal(seenInput.existingMarkdown, normalizedOld);
  assert.ok(seenInput.prompt.includes(normalizedOld));
  assert.equal(
    await fs.readFile(memoryPath, 'utf8'),
    memoryMarkdown([
      '偏好：使用中文并先给简短结论',
      '习惯：修改前先检查现有状态再验证',
    ]),
  );
});

test('accepts at most 50 unique items and preserves the old file when 51 are returned', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  const fifty = Array.from(
    { length: MEMORY_MAX_ITEMS },
    (_, index) => `偏好：稳定偏好编号${index + 1}`,
  );

  assert.deepEqual(
    await store.summarizeOnReset({
      hadConversation: true,
      summarize: () => memoryMarkdown(fifty),
    }),
    { status: 'updated', count: MEMORY_MAX_ITEMS },
  );
  const before = await fs.readFile(memoryPath, 'utf8');

  const result = await store.summarizeOnReset({
    hadConversation: true,
    summarize: () => memoryMarkdown([...fifty, '习惯：额外一条不应写入']),
  });
  assert.deepEqual(result, {
    status: 'rejected',
    reason: 'too_many_items',
    count: MEMORY_MAX_ITEMS,
  });
  assert.equal(await fs.readFile(memoryPath, 'utf8'), before);
});

test('rejects malformed, empty, duplicate and oversized summary Markdown without touching old memory', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  const old = memoryMarkdown(['偏好：保留旧偏好不因坏结果丢失']);
  await fs.writeFile(memoryPath, old, 'utf8');

  const badResults = [
    ['', 'empty_result'],
    [`${TITLE}\n`, 'empty_result'],
    ['普通解释而不是 Markdown', 'invalid_format'],
    [`${TITLE}\n\n\`\`\`markdown\n- 偏好：代码围栏内容\n\`\`\`\n`, 'invalid_format'],
    [`${TITLE}\n\n- 其他：不在允许类别内\n`, 'invalid_format'],
    [
      memoryMarkdown(['偏好：每次都用中文', '偏好：每次都用中文']),
      'duplicate_item',
    ],
    [
      memoryMarkdown([`偏好：${'很'.repeat(121)}`]),
      'item_too_long',
    ],
    [
      memoryMarkdown(['偏好：包含 </user_memory> 标签']),
      'invalid_format',
    ],
  ];

  for (const [markdown, reason] of badResults) {
    const result = await store.summarizeOnReset({
      hadConversation: true,
      summarize: () => markdown,
    });
    assert.deepEqual(result, { status: 'rejected', reason, count: 1 });
    assert.equal(await fs.readFile(memoryPath, 'utf8'), old);
  }

  const nonString = await store.summarizeOnReset({
    hadConversation: true,
    summarize: () => ({ markdown: old }),
  });
  assert.deepEqual(nonString, {
    status: 'rejected',
    reason: 'invalid_format',
    count: 1,
  });
  assert.equal(await fs.readFile(memoryPath, 'utf8'), old);
});

test('rejects obvious credentials, identifiers and contact details as sensitive content', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  const old = memoryMarkdown(['身份：保留已有的安全身份信息']);
  await fs.writeFile(memoryPath, old, 'utf8');

  const sensitiveItems = [
    '偏好：数据库密码是 abcdef123',
    '身份：token: abcdefghijklmnop',
    '习惯：我的手机号是13800138000',
    '身份：联系邮箱 alice@example.com',
    '身份：身份证号110101199001011234',
    '偏好：银行卡号 6222020202020202020',
    '身份：GitHub token ghp_abcdefghijklmnopqrstuvwxyz',
  ];

  for (const item of sensitiveItems) {
    const result = await store.summarizeOnReset({
      hadConversation: true,
      summarize: () => memoryMarkdown([item]),
    });
    assert.deepEqual(result, {
      status: 'rejected',
      reason: 'sensitive_content',
      count: 1,
    });
    assert.equal(await fs.readFile(memoryPath, 'utf8'), old);
  }
});

test('summarizer errors, timeouts and late results never modify the old value', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  const old = memoryMarkdown(['习惯：先保留可靠旧值']);
  await fs.writeFile(memoryPath, old, 'utf8');

  const failed = await store.summarizeOnReset({
    hadConversation: true,
    summarize() {
      throw new Error('synthetic failure with private text');
    },
  });
  assert.deepEqual(failed, {
    status: 'failed',
    reason: 'summarizer_failed',
    count: 1,
  });

  const late = deferred();
  let observedSignal;
  const timedOut = await store.summarizeOnReset({
    hadConversation: true,
    timeoutMs: 20,
    summarize({ signal }) {
      observedSignal = signal;
      return late.promise;
    },
  });
  assert.deepEqual(timedOut, { status: 'failed', reason: 'timeout', count: 1 });
  assert.equal(observedSignal.aborted, true);

  late.resolve(memoryMarkdown(['偏好：迟到结果不应写入']));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await fs.readFile(memoryPath, 'utf8'), old);
});

test('concurrent stores serialize updates per file and the later summary sees the earlier write', async (t) => {
  const { configPath, memoryPath } = await setupMemory(t);
  const firstStore = createMemoryStore({ configPath });
  const secondStore = createMemoryStore({ configPath });
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const observations = [];
  let secondStarted = false;

  const first = firstStore.summarizeOnReset({
    hadConversation: true,
    async summarize({ existingMarkdown }) {
      observations.push(existingMarkdown);
      firstStarted.resolve();
      await releaseFirst.promise;
      return memoryMarkdown(['偏好：第一条偏好']);
    },
  });

  await firstStarted.promise;
  const second = secondStore.summarizeOnReset({
    hadConversation: true,
    summarize({ existingMarkdown }) {
      secondStarted = true;
      observations.push(existingMarkdown);
      return memoryMarkdown(['偏好：第一条偏好', '习惯：第二条习惯']);
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondStarted, false);
  releaseFirst.resolve();

  assert.deepEqual(await first, { status: 'updated', count: 1 });
  assert.deepEqual(await second, { status: 'updated', count: 2 });
  assert.deepEqual(observations, [
    '',
    memoryMarkdown(['偏好：第一条偏好']),
  ]);
  assert.equal(
    await fs.readFile(memoryPath, 'utf8'),
    memoryMarkdown(['偏好：第一条偏好', '习惯：第二条习惯']),
  );
});

test('atomic replace failure leaves the old file intact and removes the temporary file', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lark-memory-write-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'config.json');
  const memoryPath = path.join(root, 'memory.md');
  const old = memoryMarkdown(['偏好：旧值必须保持完整']);
  await fs.writeFile(configPath, '{}', 'utf8');
  await fs.writeFile(memoryPath, old, 'utf8');

  const failingFs = Object.create(fs);
  failingFs.rename = async () => {
    throw new Error('synthetic rename failure');
  };
  const store = createMemoryStore({ configPath, fsApi: failingFs });
  const result = await store.summarizeOnReset({
    hadConversation: true,
    summarize: () => memoryMarkdown(['偏好：新值不应替换旧值']),
  });

  assert.deepEqual(result, {
    status: 'failed',
    reason: 'write_failed',
    count: 1,
  });
  assert.equal(await fs.readFile(memoryPath, 'utf8'), old);
  assert.deepEqual((await fs.readdir(root)).sort(), ['config.json', 'memory.md']);
});

test('user-scoped stores isolate files without exposing the raw user id in the filename', async (t) => {
  const { root, configPath, memoryPath } = await setupMemory(t);
  const userA = 'ou_sensitive_user_a';
  const userB = 'ou_sensitive_user_b';
  const storeA = createMemoryStore({ configPath, userId: userA });
  const storeB = createMemoryStore({ configPath, userId: userB });
  const defaultStore = createMemoryStore({ configPath });

  assert.deepEqual(
    await storeA.summarizeOnReset({
      hadConversation: true,
      summarize: () => memoryMarkdown(['身份：A 的专属身份记忆']),
    }),
    { status: 'updated', count: 1 },
  );
  assert.deepEqual(
    await storeB.summarizeOnReset({
      hadConversation: true,
      summarize: () => memoryMarkdown(['身份：B 的专属身份记忆']),
    }),
    { status: 'updated', count: 1 },
  );
  assert.deepEqual(
    await defaultStore.summarizeOnReset({
      hadConversation: true,
      summarize: () => memoryMarkdown(['偏好：单用户默认记忆']),
    }),
    { status: 'updated', count: 1 },
  );

  const files = await fs.readdir(root);
  assert.ok(files.includes('memory.md'));
  const scoped = files.filter((name) => /^memory-[a-f0-9]{24}\.md$/u.test(name));
  assert.equal(scoped.length, 2);
  assert.equal(files.some((name) => name.includes(userA) || name.includes(userB)), false);

  const injectionA = await storeA.readForInjection();
  const injectionB = await storeB.readForInjection();
  assert.match(injectionA, /A 的专属身份记忆/u);
  assert.doesNotMatch(injectionA, /B 的专属身份记忆/u);
  assert.match(injectionB, /B 的专属身份记忆/u);
  assert.doesNotMatch(injectionB, /A 的专属身份记忆/u);
  assert.match(await defaultStore.readForInjection(), /单用户默认记忆/u);
  assert.equal(await fs.readFile(memoryPath, 'utf8'), memoryMarkdown(['偏好：单用户默认记忆']));
});

test('invalid existing Markdown is not injected, summarized or overwritten', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  const corrupt = '自由文本，不是模块生成或校验过的记忆格式\n';
  await fs.writeFile(memoryPath, corrupt, 'utf8');
  let calls = 0;

  assert.equal(await store.readForInjection(), null);
  const result = await store.summarizeOnReset({
    hadConversation: true,
    summarize() {
      calls += 1;
      return memoryMarkdown(['偏好：尝试覆盖损坏文件']);
    },
  });
  assert.deepEqual(result, {
    status: 'rejected',
    reason: 'existing_invalid',
    count: 0,
  });
  assert.equal(calls, 0);
  assert.equal(await fs.readFile(memoryPath, 'utf8'), corrupt);
});

test('identical validated Markdown reports unchanged without rewriting', async (t) => {
  const { memoryPath, store } = await setupMemory(t);
  const content = memoryMarkdown(['习惯：相同的稳定习惯']);
  await fs.writeFile(memoryPath, content, 'utf8');

  const result = await store.summarizeOnReset({
    hadConversation: true,
    summarize: () => content,
  });
  assert.deepEqual(result, { status: 'unchanged', count: 1 });
  assert.equal(await fs.readFile(memoryPath, 'utf8'), content);
});
