import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TextDecoder } from 'node:util';

import {
  createSessionConfigFactory,
  renderBridgeInstructions,
  renderBridgePromptTemplate,
} from '../src/copilot-policy.js';

function defineFakeTool(name, options) {
  return { name, ...options };
}

async function makeWorkspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'larkbridge-prompt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  return { root, workspace };
}

test('root prompt.md is standalone UTF-8 with the documented template interface', () => {
  const bytes = readFileSync(new URL('../prompt.md', import.meta.url));
  const template = new TextDecoder('utf-8', { fatal: true }).decode(bytes);

  assert.match(template, /\{\{WORKSPACE_PATH\}\}/u);
  assert.match(template, /\{\{USER_MEMORY\}\}/u);
  assert.doesNotMatch(template, /\/send\b/iu);
  assert.doesNotMatch(template, /飞书菜单只提供[“"]新建对话/iu);
  assert.match(template, /\/new/u);
  assert.match(template, /\/sessions/u);
  assert.match(template, /本次桥接启动后的会话列表/u);
  assert.match(template, /翻页、查看记录并继续/u);
  assert.match(template, /飞书切换菜单/u);
  assert.match(template, /lark_file 只用于接收入站附件/u);
  assert.match(template, /完整工作区/u);
  assert.match(template, /工作区外文件和绝对路径/u);
  assert.match(template, /session-store\.db/u);
  assert.match(template, /SDK 返回的用量数据/u);
  assert.match(template, /不要自行估算、生成、复述、补写或伪造/u);
  assert.match(template, /会话总结只供桥接内部保存/u);
  assert.match(template, /同一轮可以回传多份选定文件/u);
  assert.doesNotMatch(template, /appSecret|app_secret|tenant_access_token/iu);
});

test('prompt rendering injects runtime path and current memory without recursive expansion', () => {
  const workspace = path.resolve('synthetic-workspace');
  const first = renderBridgeInstructions({
    workspacePath: workspace,
    userMemory: '- 偏好简洁答复\n- 习惯使用中文',
  });
  const second = renderBridgeInstructions({
    workspacePath: workspace,
    userMemory: '- 本轮偏好表格\n{{WORKSPACE_PATH}}',
  });

  assert.equal(first.includes(workspace), true);
  assert.equal(first.includes('- 偏好简洁答复'), true);
  assert.equal(second.includes('- 本轮偏好表格'), true);
  assert.equal(second.includes('{{WORKSPACE_PATH}}'), true);
  assert.equal(first.includes('{{USER_MEMORY}}'), false);
  assert.equal(
    renderBridgeInstructions({ workspacePath: workspace }).includes('（本轮未注入用户记忆）'),
    true,
  );
});

test('prompt template validation rejects missing, unknown, and invalid values', () => {
  const workspace = path.resolve('synthetic-workspace');
  assert.throws(
    () => renderBridgePromptTemplate('{{WORKSPACE_PATH}}', { workspacePath: workspace }),
    /missing a required placeholder/u,
  );
  assert.throws(
    () => renderBridgePromptTemplate(
      '{{WORKSPACE_PATH}} {{USER_MEMORY}} {{EXTRA}}',
      { workspacePath: workspace },
    ),
    /unknown placeholder/u,
  );
  assert.throws(
    () => renderBridgePromptTemplate(
      '{{WORKSPACE_PATH}} {{USER_MEMORY}}',
      { workspacePath: 'relative/path' },
    ),
    /clean absolute path/u,
  );
  assert.throws(
    () => renderBridgePromptTemplate(
      '{{WORKSPACE_PATH}} {{USER_MEMORY}}',
      { workspacePath: workspace, userMemory: 42 },
    ),
    /userMemory must be a string/u,
  );
});

test('policy uses the local model defaults and exposes delivery and document tools', () => {
  const workspace = path.resolve('synthetic-workspace');
  const factory = createSessionConfigFactory(workspace, {
    defineTool: defineFakeTool,
    userMemory: '- 用户偏好中文',
  }, () => null);
  const config = factory();
  const prompt = config.systemMessage.content;

  assert.equal(config.model, 'claude-sonnet-5.5');
  assert.equal(config.inference, undefined);
  assert.equal(config.enableConfigDiscovery, true);
  assert.equal(config.permissions.mode, 'manual');
  assert.deepEqual(
    config.tools.definitions.map((tool) => tool.name),
    ['send_file_to_chat', 'read_lark_document'],
  );
  assert.equal(config.tools.availableTools, undefined);
  assert.equal(config.tools.excludedTools, undefined);
  assert.equal(prompt.includes(workspace), true);
  assert.equal(prompt.includes('- 用户偏好中文'), true);
  assert.match(prompt, /不替你替换 Copilot 的模型或内置工具/u);
});

test('delivery accepts readable absolute, outside-workspace, and symlinked files', async (t) => {
  const { root, workspace } = await makeWorkspace(t);
  const outsideFile = path.join(root, 'existing.txt');
  const symlinkFile = path.join(workspace, 'linked.txt');
  await writeFile(outsideFile, 'synthetic');
  let symlinkAvailable = true;
  try {
    await symlink(outsideFile, symlinkFile);
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
    symlinkAvailable = false;
  }

  const sends = [];
  const turn = {
    sessionId: 'session-1',
    async sendFile(filePath) {
      sends.push(filePath);
      return 'sent';
    },
  };
  const factory = createSessionConfigFactory(workspace, {
    defineTool: defineFakeTool,
  }, () => turn);
  const tool = factory().tools.definitions[0];

  const absoluteResult = await tool.handler(
    { relativePath: outsideFile },
    { sessionId: 'session-1' },
  );
  assert.deepEqual(absoluteResult, { status: 'sent' });
  assert.equal(sends[0], outsideFile);

  if (symlinkAvailable) {
    turn.sendFile = async (filePath) => {
      sends.push(filePath);
      return 'sent';
    };
    const symlinkResult = await tool.handler(
      { relativePath: 'linked.txt' },
      { sessionId: 'session-1' },
    );
    assert.deepEqual(symlinkResult, { status: 'sent' });
    assert.equal(sends[1], 'linked.txt');
  }
});

test('delivery keeps fixed status objects and stays valid for multiple files in one turn', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeFile(path.join(workspace, 'report.md'), 'synthetic');
  await writeFile(path.join(workspace, 'second.md'), 'synthetic');
  await mkdir(path.join(workspace, 'folder'));

  let sends = 0;
  const turn = {
    sessionId: 'session-2',
    async sendFile() {
      sends += 1;
      return 'sent';
    },
  };
  const factory = createSessionConfigFactory(workspace, {
    defineTool: defineFakeTool,
  }, () => turn);
  const tool = factory().tools.definitions[0];
  const context = { sessionId: 'session-2' };

  assert.deepEqual(
    await tool.handler({ relativePath: 'missing.md' }, context),
    { status: 'not_found' },
  );
  assert.deepEqual(
    await tool.handler({ relativePath: 'folder' }, context),
    { status: 'invalid_path' },
  );
  assert.equal(sends, 0);

  assert.deepEqual(
    await tool.handler({ relativePath: 'report.md' }, context),
    { status: 'sent' },
  );
  assert.deepEqual(
    await tool.handler({ relativePath: 'second.md' }, context),
    { status: 'sent' },
  );
  assert.equal(sends, 2);
  assert.deepEqual(
    await tool.handler({ relativePath: 'report.md' }, { sessionId: 'other' }),
    { status: 'not_requested' },
  );

  turn.sendFile = null;
  assert.deepEqual(
    await tool.handler({ relativePath: 'report.md' }, context),
    { status: 'not_requested' },
  );
});

test('permission callback respects runtime approval policy for unattended sessions', () => {
  const workspace = path.resolve('synthetic-workspace');
  const turn = {
    sessionId: 'session-3',
    async sendFile() { return 'sent'; },
  };
  const config = createSessionConfigFactory(workspace, {
    defineTool: defineFakeTool,
  }, () => turn)();
  const guard = config.permissions.onRequest;

  assert.deepEqual(
    guard({ kind: 'shell' }, {
      sessionId: 'session-3',
      requiresHumanApproval: false,
      hostAutoApprovalAllowed: true,
      canAcceptAssistedApproval: false,
    }),
    { kind: 'approve-once' },
  );
  assert.deepEqual(
    guard({ kind: 'shell' }, {
      sessionId: 'session-3',
      requiresHumanApproval: true,
      hostAutoApprovalAllowed: false,
      canAcceptAssistedApproval: false,
    }),
    { kind: 'user-not-available' },
  );
  assert.deepEqual(
    guard({ kind: 'shell', managedApprovalRequired: true }, {
      sessionId: 'session-3',
      requiresHumanApproval: false,
      hostAutoApprovalAllowed: true,
    }),
    { kind: 'user-not-available' },
  );
});
