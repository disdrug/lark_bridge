import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildCopilotRuntimeEnv,
  checkCopilotAuthWithDeps,
  createCopilotAdapter,
  createFileSessionStore,
  resolveCopilotStateDirectory,
} from '../src/copilot-core.js';
import { resolveWorkspacePath } from '../src/files.js';

async function createTestDirs(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lark-copilot-core-test-'));
  const workspace = path.join(root, 'workspace');
  const runtime = path.join(root, 'runtime');
  await mkdir(workspace);
  await mkdir(runtime);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, workspace, runtime };
}

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function createMemoryStore(initial = null) {
  let record = initial ? { ...initial } : null;
  return {
    async load() {
      return record ? { ...record } : null;
    },
    async save(next) {
      record = { ...next };
    },
    async clear() {
      record = null;
    },
    peek() {
      return record ? { ...record } : null;
    },
  };
}

class FakeToolSet {
  constructor() {
    this.items = [];
  }

  addBuiltIn(name) {
    this.items.push(`builtin:${name}`);
    return this;
  }

  addMcp(name) {
    this.items.push(`mcp:${name}`);
    return this;
  }

  addCustom(name) {
    this.items.push(`custom:${name}`);
    return this;
  }
}

function supportedModel() {
  return {
    id: 'claude-sonnet-5.5',
    name: 'Claude Sonnet 5.5',
    capabilities: {
      supports: {
        toolCalls: true,
        reasoningEffort: true,
      },
    },
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    billing: {
      tokenPrices: {
        maxPromptTokens: 200_000,
        longContext: {
          maxPromptTokens: 936_000,
        },
      },
    },
  };
}

function supportedCurrentModel() {
  return {
    modelId: 'claude-sonnet-5.5',
    reasoningEffort: 'high',
    contextTier: 'default',
  };
}

function createHarness(overrides = {}) {
  const state = {
    createSessionCalls: 0,
    resumeCalls: [],
    sessionConfigs: [],
    sessions: [],
    stopCalls: 0,
    forceStopCalls: 0,
    startCalls: 0,
    listModelsCalls: 0,
    currentModelCalls: 0,
    clientOptions: null,
    connectionOptions: null,
    modelCatalog: overrides.modelCatalog ?? [supportedModel()],
    currentModel: overrides.currentModel ?? supportedCurrentModel(),
    listModelsImpl: null,
    currentModelImpl: null,
    onTurn: null,
    stopImpl: null,
    startImpl: null,
    resumeImpl: null,
    createSessionImpl: null,
  };

  state.onTurn = (session) => {
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'Hel' },
    });
    session.emit('assistant.reasoning_delta', {
      data: { deltaContent: 'hidden reasoning' },
    });
    session.emit('tool.execution_start', {
      data: { toolName: 'workspace_list' },
    });
    session.emit('assistant.message_delta', {
      agentId: 'subagent-1',
      data: { deltaContent: 'subagent text' },
    });
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'lo' },
    });
    return { data: { content: 'Hello final' } };
  };

  class FakeSession {
    constructor(sessionId) {
      this.sessionId = sessionId;
      this.handlers = new Map();
      this.subscribedTypes = [];
      this.sendCalls = [];
      this.abortCalls = 0;
      this.disconnectCalls = 0;
      this.rpc = {
        model: {
          getCurrent: async () => {
            state.currentModelCalls += 1;
            if (state.currentModelImpl) {
              return state.currentModelImpl(this);
            }
            return state.currentModel;
          },
        },
      };
    }

    on(type, handler) {
      this.subscribedTypes.push(type);
      const handlers = this.handlers.get(type) ?? [];
      handlers.push(handler);
      this.handlers.set(type, handlers);
      return () => {
        const current = this.handlers.get(type) ?? [];
        this.handlers.set(
          type,
          current.filter((entry) => entry !== handler),
        );
      };
    }

    emit(type, event) {
      const handlers = [...(this.handlers.get(type) ?? [])];
      for (const handler of handlers) {
        handler(event);
      }
      return handlers.length;
    }

    async sendAndWait(options, timeout) {
      this.sendCalls.push({ options, timeout });
      return state.onTurn(this, options, this.sendCalls.length);
    }

    async abort() {
      this.abortCalls += 1;
    }

    async disconnect() {
      this.disconnectCalls += 1;
    }
  }

  class FakeClient {
    async start() {
      state.startCalls += 1;
      if (state.startImpl) {
        return state.startImpl();
      }
      return undefined;
    }

    async createSession(config) {
      state.createSessionCalls += 1;
      state.sessionConfigs.push(config);
      if (state.createSessionImpl) {
        return state.createSessionImpl(config);
      }
      const session = new FakeSession(`session-${state.createSessionCalls}`);
      state.sessions.push(session);
      return session;
    }

    async resumeSession(sessionId, config) {
      state.resumeCalls.push(sessionId);
      state.sessionConfigs.push(config);
      if (state.resumeImpl) {
        return state.resumeImpl(sessionId, config);
      }
      const session = new FakeSession(sessionId);
      state.sessions.push(session);
      return session;
    }

    async listModels() {
      state.listModelsCalls += 1;
      if (state.listModelsImpl) {
        return state.listModelsImpl();
      }
      return state.modelCatalog;
    }

    async stop() {
      state.stopCalls += 1;
      if (state.stopImpl) {
        return state.stopImpl();
      }
      return [];
    }

    async forceStop() {
      state.forceStopCalls += 1;
    }
  }

  const sessionStore = overrides.sessionStore ?? createMemoryStore();
  const deps = {
    verifyExecutable: async () => {},
    createClient: (options) => {
      state.clientOptions = options;
      return new FakeClient();
    },
    makeRuntimeConnection: (options) => {
      const connection = { kind: 'fake', ...options };
      state.connectionOptions = connection;
      return connection;
    },
    defineTool: (name, config) => ({ name, ...config }),
    ToolSet: FakeToolSet,
    resolveWorkspacePath,
    resolveWorkspaceRoot: async (workspace) => realpath(workspace),
    stateDirectory: overrides.stateDirectory,
    sourceEnv: overrides.sourceEnv,
    timeoutMs: overrides.timeoutMs ?? 500,
    startTimeoutMs: overrides.startTimeoutMs ?? 200,
    sessionTimeoutMs: overrides.sessionTimeoutMs ?? 200,
    stopTimeoutMs: overrides.stopTimeoutMs ?? 200,
    sessionStore,
    toolLimits: overrides.toolLimits,
  };

  return { deps, state, sessionStore };
}

function baseConfig(workspace, copilotPath, overrides = {}) {
  return {
    appId: 'cli_synthetic_app_id',
    appSecret: 'synthetic-app-secret-sentinel-7c3f',
    allowedOpenIds: ['ou_synthetic_owner'],
    workspace,
    copilotPath,
    ...overrides,
  };
}

test('buildCopilotRuntimeEnv keeps only safe OS/network variables and strips secrets', () => {
  const env = buildCopilotRuntimeEnv({
    HOME: '/home/synthetic',
    PATH: '/usr/bin',
    HTTPS_PROXY: 'https://proxy.internal.example',
    LANG: 'en_US.UTF-8',
    LARK_APP_SECRET: 'feishu-secret-sentinel',
    FEISHU_ACCESS_TOKEN: 'feishu-token-sentinel',
    GITHUB_TOKEN: 'github-token-sentinel',
    GH_TOKEN: 'gh-token-sentinel',
    COPILOT_GITHUB_TOKEN: 'copilot-token-sentinel',
    RANDOM_SECRET: 'random-secret-sentinel',
  });

  assert.equal(env.HOME, '/home/synthetic');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HTTPS_PROXY, 'https://proxy.internal.example');
  assert.equal(env.COPILOT_TELEMETRY_DISABLED, 'true');
  assert.equal(env.COPILOT_DISABLE_KEYTAR, undefined);
  const serialized = JSON.stringify(env);
  for (const sentinel of [
    'feishu-secret-sentinel',
    'feishu-token-sentinel',
    'github-token-sentinel',
    'gh-token-sentinel',
    'copilot-token-sentinel',
    'random-secret-sentinel',
  ]) {
    assert.equal(serialized.includes(sentinel), false);
  }
});

test('resolveCopilotStateDirectory accepts workspaces that contain its state home', async (t) => {
  const { root, workspace } = await createTestDirs(t);
  const resolved = resolveCopilotStateDirectory(workspace, {
    platform: 'linux',
    homeDir: path.join(root, 'home'),
  });
  assert.equal(path.isAbsolute(resolved), true);
  assert.equal(resolved.startsWith(workspace), false);

  const contained = resolveCopilotStateDirectory(workspace, {
    platform: 'linux',
    homeDir: workspace,
  });
  assert.equal(
    contained,
    path.join(workspace, '.larkbridge-mac', 'state', 'copilot-session'),
  );
});

function createAuthDeps(overrides = {}) {
  const state = {
    clientOptions: null,
    connectionOptions: null,
    startCalls: 0,
    statusCalls: 0,
    authCalls: 0,
    stopCalls: 0,
    forceStopCalls: 0,
    removed: [],
    tempCalls: 0,
  };
  const tempDirectory = path.join(os.tmpdir(), 'larkbridge-copilot-auth-fake');
  const deps = {
    verifyExecutable: overrides.verifyExecutable ?? (async () => {}),
    makeTempDirectory: async () => {
      state.tempCalls += 1;
      return tempDirectory;
    },
    removeDirectory: async (directory) => {
      state.removed.push(directory);
    },
    makeRuntimeConnection: (options) => {
      const connection = { kind: 'fake', ...options };
      state.connectionOptions = connection;
      return connection;
    },
    createClient: (options) => {
      state.clientOptions = options;
      return {
        async start() {
          state.startCalls += 1;
          if (overrides.startError) {
            throw overrides.startError;
          }
        },
        async getStatus() {
          state.statusCalls += 1;
          return {
            version: overrides.version ?? '1.0.129',
            protocolVersion: overrides.protocolVersion ?? 4,
          };
        },
        async getAuthStatus() {
          state.authCalls += 1;
          return {
            isAuthenticated: overrides.authenticated ?? true,
            authType: overrides.authType ?? 'user',
            login: 'private-login-name',
            host: 'private-host.example',
            statusMessage: 'raw-secret-status-message',
          };
        },
        async stop() {
          state.stopCalls += 1;
          if (overrides.stopHangs) {
            return new Promise(() => {});
          }
          if (overrides.stopError) {
            throw overrides.stopError;
          }
        },
        async forceStop() {
          state.forceStopCalls += 1;
        },
      };
    },
    sourceEnv: {
      HOME: '/home/synthetic',
      LARK_APP_SECRET: 'secret-sentinel',
      GITHUB_TOKEN: 'token-sentinel',
    },
    timeoutMs: overrides.timeoutMs ?? 50,
    stopTimeoutMs: overrides.stopTimeoutMs ?? 10,
    expectedProtocolVersion: 4,
  };
  return { deps, state, tempDirectory };
}

test('checkCopilotAuthWithDeps probes login and protocol without returning identity fields', async () => {
  const { deps, state } = createAuthDeps({ authType: 'token' });
  const copilotPath = path.join(os.tmpdir(), 'synthetic-copilot');
  const result = await checkCopilotAuthWithDeps(copilotPath, deps);

  assert.deepEqual(result, {
    authenticated: true,
    protocolVersion: 4,
    version: '1.0.129',
    authType: 'token',
  });
  assert.equal(state.startCalls, 1);
  assert.equal(state.statusCalls, 1);
  assert.equal(state.authCalls, 1);
  assert.equal(state.stopCalls, 1);
  assert.equal(state.removed.length, 1);
  assert.equal(state.clientOptions.mode, 'coding-agent');
  assert.deepEqual(state.clientOptions.github, { useLoggedInUser: true });
  assert.equal(state.clientOptions.runtime, state.connectionOptions);
  assert.equal(state.clientOptions.baseDirectory, undefined);
  assert.equal(state.clientOptions.workingDirectory, undefined);
  assert.equal(state.clientOptions.gitHubToken, undefined);
  assert.equal(state.connectionOptions.workingDirectory, state.removed[0]);
  assert.equal(state.connectionOptions.baseDirectory, undefined);
  assert.equal(state.connectionOptions.env.COPILOT_DISABLE_KEYTAR, undefined);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('private-login-name'), false);
  assert.equal(serialized.includes('private-host.example'), false);
});

test('checkCopilotAuthWithDeps returns sanitized login and protocol errors', async () => {
  const copilotPath = path.join(os.tmpdir(), 'synthetic-copilot');

  {
    const { deps, state } = createAuthDeps({ authenticated: false });
    await assert.rejects(
      checkCopilotAuthWithDeps(copilotPath, deps),
      (error) => {
        assert.equal(error.code, 'COPILOT_AUTH_REQUIRED');
        assert.equal(error.message, 'GitHub Copilot CLI is not signed in.');
        assert.equal(JSON.stringify(error).includes('raw-secret'), false);
        return true;
      },
    );
    assert.equal(state.stopCalls, 1);
    assert.equal(state.removed.length, 1);
  }

  {
    const { deps, state } = createAuthDeps({ protocolVersion: 3 });
    await assert.rejects(
      checkCopilotAuthWithDeps(copilotPath, deps),
      (error) => error.code === 'COPILOT_PROTOCOL_ERROR',
    );
    assert.equal(state.authCalls, 0);
    assert.equal(state.stopCalls, 1);
  }

  {
    const raw = new Error('raw start failure token-sentinel /private/path');
    const { deps, state } = createAuthDeps({ startError: raw });
    await assert.rejects(
      checkCopilotAuthWithDeps(copilotPath, deps),
      (error) => {
        assert.equal(error.code, 'COPILOT_PROTOCOL_ERROR');
        assert.equal(error.message.includes('token-sentinel'), false);
        assert.equal(error.message.includes('/private/path'), false);
        return true;
      },
    );
    assert.equal(state.stopCalls, 1);
  }

  {
    const { deps } = createAuthDeps();
    await assert.rejects(
      checkCopilotAuthWithDeps('relative-copilot', deps),
      (error) => error.code === 'COPILOT_CLI_PATH_INVALID',
    );
  }
});

test('checkCopilotAuthWithDeps force-stops a client whose graceful stop hangs', async () => {
  const { deps, state } = createAuthDeps({
    stopHangs: true,
    stopTimeoutMs: 5,
  });
  await checkCopilotAuthWithDeps(
    path.join(os.tmpdir(), 'synthetic-copilot'),
    deps,
  );
  assert.equal(state.stopCalls, 1);
  assert.equal(state.forceStopCalls, 1);
  assert.equal(state.removed.length, 1);
});

test('createCopilotAdapter allows the file root to be the whole working directory', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const copilotPath = path.join(root, 'bin', 'copilot');
  const harness = createHarness({ stateDirectory: runtime });
  const config = { ...baseConfig(workspace, copilotPath), workingDirectory: workspace };
  const adapter = await createCopilotAdapter(config, harness.deps);

  await adapter.ask('Synthetic prompt', () => {});
  assert.equal(
    harness.state.sessionConfigs[0].workingDirectory,
    await realpath(workspace),
  );
  await adapter.stop();
});

test('createCopilotAdapter uses CLI login reuse, stripped environment, isolated state, and strict session config', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const copilotPath = path.join(root, 'bin', 'copilot');
  const harness = createHarness({
    stateDirectory: runtime,
    sourceEnv: {
      HOME: path.join(root, 'home'),
      PATH: '/usr/bin',
      HTTPS_PROXY: 'https://proxy.internal.example',
      LARK_APP_SECRET: 'synthetic-app-secret-sentinel-7c3f',
      FEISHU_ACCESS_TOKEN: 'feishu-token-sentinel',
      GITHUB_TOKEN: 'github-token-sentinel',
      COPILOT_GITHUB_TOKEN: 'copilot-token-sentinel',
    },
  });
  const config = baseConfig(workspace, copilotPath);
  const adapter = await createCopilotAdapter(config, harness.deps);

  assert.deepEqual(Object.keys(adapter).sort(), ['ask', 'reset', 'stop']);
  assert.equal(harness.deps.stateDirectory, runtime);
  assert.equal(harness.state.connectionOptions.path, copilotPath);
  assert.deepEqual(harness.state.connectionOptions.args, []);
  assert.equal(
    harness.state.connectionOptions.workingDirectory,
    await realpath(workspace),
  );
  assert.equal(harness.state.connectionOptions.baseDirectory, undefined);
  const runtimeEnv = harness.state.connectionOptions.env;
  assert.equal(runtimeEnv.COPILOT_DISABLE_KEYTAR, undefined);
  assert.equal(runtimeEnv.GITHUB_TOKEN, undefined);
  assert.equal(runtimeEnv.COPILOT_GITHUB_TOKEN, undefined);
  assert.equal(runtimeEnv.LARK_APP_SECRET, undefined);
  assert.equal(runtimeEnv.FEISHU_ACCESS_TOKEN, undefined);
  assert.equal(runtimeEnv.HTTPS_PROXY, 'https://proxy.internal.example');

  const output = [];
  const result = await adapter.ask('Synthetic prompt', (delta) => output.push(delta));
  assert.equal(result, 'Hello final');
  assert.deepEqual(output, ['Hel', 'lo']);

  const clientOptions = harness.state.clientOptions;
  assert.equal(clientOptions.mode, 'coding-agent');
  assert.deepEqual(clientOptions.github, { useLoggedInUser: true });
  assert.equal(clientOptions.runtime, harness.state.connectionOptions);
  assert.equal(clientOptions.useLoggedInUser, undefined);
  assert.equal(clientOptions.gitHubToken, undefined);
  assert.equal(clientOptions.baseDirectory, undefined);
  assert.equal(clientOptions.workingDirectory, undefined);

  const sessionConfig = harness.state.sessionConfigs[0];
  assert.equal(harness.state.listModelsCalls, 1);
  assert.equal(harness.state.currentModelCalls, 1);
  assert.equal(sessionConfig.model, 'claude-sonnet-5.5');
  assert.equal(sessionConfig.systemMessage.mode, 'append');
  assert.match(sessionConfig.systemMessage.content, /send_file_to_chat/);
  assert.match(sessionConfig.systemMessage.content, /attachments/);
  assert.equal(sessionConfig.workingDirectory, await realpath(workspace));
  assert.equal(sessionConfig.inference.allowMultipleToolCalls, undefined);
  assert.equal(sessionConfig.inference.reasoningEffort, 'high');
  assert.equal(sessionConfig.inference.contextTier, 'default');
  assert.equal(sessionConfig.events.streaming, true);
  assert.equal(sessionConfig.events.includeSubAgentStreamingEvents, false);
  assert.equal(sessionConfig.permissions.mode, 'manual');
  assert.equal(sessionConfig.enableConfigDiscovery, true);
  for (const key of [
    'agents', 'skills', 'mcp', 'instructions', 'filesystem', 'hooks',
    'plugins', 'git', 'state', 'github', 'experiments',
  ]) {
    assert.equal(sessionConfig[key], undefined, `${key} should use CLI defaults`);
  }
  assert.equal(sessionConfig.tools.availableTools, undefined);
  assert.equal(sessionConfig.tools.excludedTools, undefined);
  assert.deepEqual(
    sessionConfig.tools.definitions.map((tool) => tool.name),
    ['workspace_list', 'workspace_read_text', 'workspace_write_text', 'send_file_to_chat'],
  );
  assert.ok(
    sessionConfig.tools.definitions.every(
      (tool) => tool.skipPermission === undefined,
    ),
  );
  assert.deepEqual(sessionConfig.permissions.onRequest({
    kind: 'custom-tool',
    toolName: 'workspace_read_text',
  }), { kind: 'approve-once' });

  const serializedConfig = JSON.stringify(sessionConfig);
  assert.equal(serializedConfig.includes('synthetic-app-secret-sentinel'), false);
  assert.equal(serializedConfig.includes('ou_synthetic_owner'), false);
  assert.equal(serializedConfig.includes(config.appId), false);

  const session = harness.state.sessions[0];
  assert.equal(
    session.emit('assistant.reasoning_delta', {
      data: { deltaContent: 'must not appear' },
    }),
    0,
  );
  assert.equal(
    session.emit('tool.execution_start', {
      data: { toolName: 'workspace_list' },
    }),
    0,
  );

  await adapter.stop();
  assert.equal(harness.state.stopCalls, 1);
  assert.equal(harness.state.forceStopCalls, 0);
});

test('permission guard approves every tool except managed approvals and unauthorized delivery', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );
  await adapter.ask('hello');
  const guard = harness.state.sessionConfigs[0].permissions.onRequest;

  for (const request of [
    { kind: 'shell', fullCommandText: 'python3 render.py' },
    { kind: 'read', path: 'file.txt' },
    { kind: 'write', fileName: 'file.txt' },
    { kind: 'url', url: 'https://example.com' },
    { kind: 'mcp', serverName: 'external', toolName: 'search' },
    { kind: 'custom-tool', toolName: 'extension_tool' },
    { kind: 'memory', fact: 'x' },
  ]) {
    assert.deepEqual(guard(request), { kind: 'approve-once' });
  }

  for (const request of [
    { kind: 'custom-tool', toolName: 'send_file_to_chat' },
    null,
  ]) {
    const decision = guard(request);
    assert.equal(decision.kind, 'reject');
    assert.equal(decision.feedback, 'This operation is not allowed by LarkBridge.');
  }

  assert.deepEqual(
    guard({ kind: 'shell', fullCommandText: 'ls', managedApprovalRequired: true }),
    { kind: 'user-not-available' },
  );
  await adapter.stop();
});

test('delivery tool is scoped to the active owner request and consumed before the first send', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const { state, deps } = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(baseConfig(workspace, path.join(root, 'copilot')), deps);
  t.after(() => adapter.stop());
  const attempts = [];
  let handler;
  let context;
  let checkActive;
  const args = { relativePath: '演示.pptx' };
  await writeFile(path.join(workspace, '演示.pptx'), 'synthetic');
  state.onTurn = async (session) => {
    const config = state.sessionConfigs[0];
    handler = config.tools.definitions.find((tool) => tool.name === 'send_file_to_chat').handler;
    context = { sessionId: session.sessionId };
    const check = () => config.permissions.onRequest({ kind: 'custom-tool', toolName: 'send_file_to_chat' }).kind;
    attempts.push(check());
    attempts.push((await handler(args, { sessionId: 'other' })).status);
    attempts.push((await handler(args, { ...context, agentId: 'sub' })).status);
    attempts.push((await handler({ ...args, chatId: 'other' }, context)).status);
    const first = handler(args, context);
    attempts.push((await handler(args, context)).status);
    attempts.push((await first).status);
    attempts.push(check());
    return { data: { content: 'done' } };
  };
  const sends = [];
  await adapter.ask('发给我', undefined, async (file, active) => {
    checkActive = active;
    sends.push([file, active()]);
    return 'sent';
  });
  assert.deepEqual(sends, [['演示.pptx', true]]);
  assert.equal(checkActive(), false);
  assert.deepEqual(attempts, [
    'approve-once', 'not_requested', 'not_requested', 'invalid_path', 'not_requested', 'sent', 'reject',
  ]);
  assert.deepEqual(await handler(args, context), { status: 'not_requested' });
});

test('delivery tool keeps the turn authorization when the path does not exist', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const { state, deps } = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(baseConfig(workspace, path.join(root, 'copilot')), deps);
  t.after(() => adapter.stop());
  await mkdir(path.join(workspace, 'lark_file'));
  await writeFile(path.join(workspace, 'lark_file', '报告.md'), 'synthetic');
  const statuses = [];
  state.onTurn = async (session) => {
    const handler = state.sessionConfigs[0].tools.definitions
      .find((tool) => tool.name === 'send_file_to_chat').handler;
    const context = { sessionId: session.sessionId };
    statuses.push((await handler({ relativePath: '报告.md' }, context)).status);
    statuses.push((await handler({ relativePath: 'lark_file/报告.md' }, context)).status);
    return { data: { content: 'done' } };
  };
  const sends = [];
  await adapter.ask('发给我', undefined, async (file) => {
    sends.push(file);
    return 'sent';
  });
  assert.deepEqual(statuses, ['not_found', 'sent']);
  assert.deepEqual(sends, ['lark_file/报告.md']);
});

test('adapter continues one session and serializes concurrent asks without delta cross-talk', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  let resolveFirst;
  const seenFirst = [];
  const seenSecond = [];
  harness.state.onTurn = (session, options, turnIndex) => {
    if (turnIndex === 1) {
      return new Promise((resolve) => {
        resolveFirst = () => {
          session.emit('assistant.message_delta', {
            data: { deltaContent: 'one' },
          });
          resolve({ data: { content: 'ONE' } });
        };
      });
    }
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'two' },
    });
    return { data: { content: 'TWO' } };
  };

  const first = adapter.ask('first prompt', (delta) => seenFirst.push(delta));
  await waitFor(() => harness.state.sessions[0]?.sendCalls.length === 1, 'first send');
  const second = adapter.ask('second prompt', (delta) => seenSecond.push(delta));
  await new Promise((resolve) => setTimeout(resolve, 15));

  assert.equal(harness.state.sessions[0].sendCalls.length, 1);
  assert.deepEqual(seenFirst, []);
  resolveFirst();
  assert.equal(await first, 'ONE');
  assert.deepEqual(seenFirst, ['one']);

  assert.equal(await second, 'TWO');
  assert.deepEqual(seenSecond, ['two']);
  assert.deepEqual(seenFirst, ['one']);
  assert.equal(harness.state.createSessionCalls, 1);
  assert.equal(harness.state.resumeCalls.length, 0);
  assert.equal(harness.state.listModelsCalls, 1);
  assert.equal(harness.state.currentModelCalls, 1);
  assert.deepEqual(
    harness.state.sessions[0].subscribedTypes,
    ['assistant.message_delta', 'assistant.message_delta'],
  );
  assert.equal(harness.state.sessions[0].sendCalls[0].timeout, 1500);
  await adapter.stop();
});

test('onDelta callback failures do not abort or corrupt the final response', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  const result = await adapter.ask('hello', () => {
    throw new Error('callback failure sentinel');
  });
  assert.equal(result, 'Hello final');
  await adapter.stop();
});

test('reset and /new rotate to fresh sessions without sending /new to the model', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  await adapter.ask('first');
  assert.equal(harness.state.sessions[0].sendCalls.length, 1);

  await adapter.reset();
  assert.equal(harness.state.sessions[0].disconnectCalls, 1);
  assert.equal(harness.sessionStore.peek(), null);

  const newReply = await adapter.ask('/new');
  assert.equal(newReply, '已新开对话，上下文已清空');
  assert.equal(harness.state.sessions[0].sendCalls.length, 1);
  assert.equal(harness.state.createSessionCalls, 1);

  await adapter.ask('next session');
  assert.equal(harness.state.createSessionCalls, 2);
  assert.equal(harness.state.sessions[1].sessionId, 'session-2');
  assert.equal(harness.state.sessions[1].sendCalls.length, 1);
  assert.equal(harness.state.listModelsCalls, 1);
  assert.equal(harness.state.currentModelCalls, 2);
  for (const sessionConfig of harness.state.sessionConfigs) {
    assert.equal(sessionConfig.model, 'claude-sonnet-5.5');
    assert.match(sessionConfig.systemMessage.content, /send_file_to_chat/);
    assert.equal(sessionConfig.inference.reasoningEffort, 'high');
    assert.equal(sessionConfig.inference.contextTier, 'default');
  }
  await adapter.stop();
});

test('ask timeout aborts and disconnects, ignores late events, and resumes without creating a new session', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({
    stateDirectory: runtime,
    timeoutMs: 25,
  });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  harness.state.onTurn = () => new Promise(() => {});
  const seen = [];
  const timedOut = adapter.ask('hang', (delta) => seen.push(delta));
  await waitFor(() => harness.state.sessions[0]?.sendCalls.length === 1, 'hang send');
  await assert.rejects(timedOut, (error) => error.code === 'COPILOT_TIMEOUT');

  const firstSession = harness.state.sessions[0];
  assert.equal(firstSession.abortCalls, 1);
  assert.equal(firstSession.disconnectCalls, 1);
  assert.equal(harness.sessionStore.peek().sessionId, 'session-1');

  firstSession.emit('assistant.message_delta', {
    data: { deltaContent: 'late delta' },
  });
  assert.deepEqual(seen, []);

  harness.state.onTurn = (session) => {
    session.emit('assistant.message_delta', {
      data: { deltaContent: 'resumed' },
    });
    return { data: { content: 'resumed final' } };
  };
  const resumedSeen = [];
  const result = await adapter.ask('continue', (delta) => resumedSeen.push(delta));
  assert.equal(result, 'resumed final');
  assert.deepEqual(resumedSeen, ['resumed']);
  assert.deepEqual(harness.state.resumeCalls, ['session-1']);
  assert.equal(harness.state.createSessionCalls, 1);
  assert.equal(harness.state.listModelsCalls, 1);
  assert.equal(harness.state.currentModelCalls, 2);
  for (const sessionConfig of harness.state.sessionConfigs) {
    assert.equal(sessionConfig.model, 'claude-sonnet-5.5');
    assert.match(sessionConfig.systemMessage.content, /send_file_to_chat/);
    assert.equal(sessionConfig.inference.reasoningEffort, 'high');
    assert.equal(sessionConfig.inference.contextTier, 'default');
  }
  await adapter.stop();
});

test('unsupported model catalog entries fail ask before session creation without fallback', async (t) => {
  const variants = [
    {
      label: 'missing exact model',
      configure(state) {
        state.modelCatalog = [
          {
            ...supportedModel(),
            id: 'auto',
          },
        ];
      },
    },
    {
      label: 'missing high reasoning effort',
      configure(state) {
        state.modelCatalog = [
          {
            ...supportedModel(),
            supportedReasoningEfforts: ['low', 'medium'],
          },
        ];
      },
    },
    {
      label: 'wrong default prompt budget',
      configure(state) {
        const model = supportedModel();
        model.billing.tokenPrices.maxPromptTokens = 100_000;
        state.modelCatalog = [model];
      },
    },
    {
      label: 'catalog failure',
      configure(state) {
        state.listModelsImpl = async () => {
          throw new Error('raw catalog failure secret');
        };
      },
    },
  ];

  for (const variant of variants) {
    const { workspace, runtime } = await createTestDirs(t);
    const harness = createHarness({ stateDirectory: runtime });
    variant.configure(harness.state);
    const adapter = await createCopilotAdapter(
      baseConfig(workspace, path.join(runtime, 'copilot')),
      harness.deps,
    );

    await assert.rejects(adapter.ask(variant.label), (error) => {
      assert.equal(error.name, 'CopilotBridgeError');
      assert.equal(error.code, 'COPILOT_MODEL_UNAVAILABLE');
      assert.equal(
        error.message,
        'Required Copilot model configuration is unavailable.',
      );
      assert.equal(error.message.includes('raw catalog failure secret'), false);
      return true;
    });
    assert.equal(harness.state.listModelsCalls, 1);
    assert.equal(harness.state.createSessionCalls, 0);
    assert.equal(harness.state.resumeCalls.length, 0);
    assert.equal(harness.state.currentModelCalls, 0);
    assert.equal(harness.state.sessions.length, 0);
    await adapter.stop();
  }
});

test('unsupported model prevents resuming a persisted session without replacing it', async (t) => {
  const { workspace, runtime } = await createTestDirs(t);
  const canonicalWorkspace = await realpath(workspace);
  const record = {
    version: 1,
    sessionId: 'session-persisted',
    workspace: canonicalWorkspace,
  };
  const store = createMemoryStore(record);
  const harness = createHarness({
    stateDirectory: runtime,
    sessionStore: store,
    modelCatalog: [supportedModel()],
  });
  harness.state.modelCatalog = [
    {
      ...supportedModel(),
      capabilities: {
        supports: {
          toolCalls: true,
          reasoningEffort: false,
        },
      },
    },
  ];
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(runtime, 'copilot')),
    harness.deps,
  );

  await assert.rejects(
    adapter.ask('resume please'),
    (error) => error.code === 'COPILOT_MODEL_UNAVAILABLE',
  );
  assert.equal(harness.state.listModelsCalls, 1);
  assert.equal(harness.state.resumeCalls.length, 0);
  assert.equal(harness.state.createSessionCalls, 0);
  assert.deepEqual(store.peek(), record);
  await adapter.stop();
});

test('runtime model mismatch fails ask and never silently proceeds or saves a session', async (t) => {
  const { workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({
    stateDirectory: runtime,
    currentModel: {
      modelId: 'auto',
      reasoningEffort: 'medium',
      contextTier: 'long_context',
    },
  });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(runtime, 'copilot')),
    harness.deps,
  );

  await assert.rejects(
    adapter.ask('must not run on a fallback model'),
    (error) => {
      assert.equal(error.code, 'COPILOT_MODEL_UNAVAILABLE');
      assert.equal(error.message.includes('auto'), false);
      assert.equal(error.message.includes('medium'), false);
      return true;
    },
  );
  assert.equal(harness.state.listModelsCalls, 1);
  assert.equal(harness.state.createSessionCalls, 1);
  assert.equal(harness.state.currentModelCalls, 1);
  assert.equal(harness.state.sessions[0].sendCalls.length, 0);
  assert.equal(harness.state.sessions[0].disconnectCalls, 1);
  assert.equal(harness.sessionStore.peek(), null);
  await adapter.stop();
});

test('resume failure is explicit and never silently creates a new session', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const canonicalWorkspace = await realpath(workspace);
  const store = createMemoryStore({
    version: 1,
    sessionId: 'session-persisted',
    workspace: canonicalWorkspace,
  });
  const harness = createHarness({
    stateDirectory: runtime,
    sessionStore: store,
  });
  harness.state.resumeImpl = async () => {
    throw new Error('raw resume failure secret');
  };
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  await assert.rejects(adapter.ask('resume please'), (error) => {
    assert.equal(error.code, 'COPILOT_SESSION_RESUME_FAILED');
    assert.equal(error.message.includes('raw resume failure'), false);
    return true;
  });
  assert.equal(harness.state.createSessionCalls, 0);
  assert.deepEqual(harness.state.resumeCalls, ['session-persisted']);
  assert.equal(store.peek().sessionId, 'session-persisted');
  await adapter.stop();
});

test('a mismatched resumed session is disconnected before sending any prompt', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const store = createMemoryStore({
    version: 1,
    sessionId: 'expected',
    workspace: await realpath(workspace),
  });
  const { deps, state } = createHarness({ stateDirectory: runtime, sessionStore: store });
  let disconnected = 0;
  state.resumeImpl = async () => ({
    sessionId: 'different',
    async disconnect() { disconnected += 1; },
  });
  const adapter = await createCopilotAdapter(baseConfig(workspace, path.join(root, 'copilot')), deps);
  t.after(() => adapter.stop());

  await assert.rejects(adapter.ask('resume'), { code: 'COPILOT_SESSION_RESUME_FAILED' });
  assert.equal(disconnected, 1);
  assert.equal(state.currentModelCalls, 0);
  assert.equal(state.createSessionCalls, 0);
  assert.equal(store.peek().sessionId, 'expected');
});

test('a session returned after setup timeout is disconnected and never persisted', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const { state, deps, sessionStore } = createHarness({ stateDirectory: runtime, sessionTimeoutMs: 20 });
  const late = Promise.withResolvers();
  let disconnected = 0;
  state.createSessionImpl = () => late.promise;
  const adapter = await createCopilotAdapter(baseConfig(workspace, path.join(root, 'copilot')), deps);
  t.after(() => adapter.stop());

  await assert.rejects(adapter.ask('wait'), { code: 'COPILOT_SESSION_TIMEOUT' });
  late.resolve({ sessionId: 'late', async disconnect() { disconnected += 1; } });
  await waitFor(() => disconnected === 1);
  assert.equal(sessionStore.peek(), null);
});

test('stop cancels active and queued asks, disconnects, and is idempotent', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({
    stateDirectory: runtime,
    stopTimeoutMs: 100,
  });
  harness.state.onTurn = () => new Promise(() => {});
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  const active = adapter.ask('active');
  await waitFor(() => harness.state.sessions[0]?.sendCalls.length === 1, 'active send');
  const queued = adapter.ask('queued');

  await adapter.stop();
  await assert.rejects(active, (error) => error.code === 'COPILOT_STOPPED');
  await assert.rejects(queued, (error) => error.code === 'COPILOT_STOPPED');
  assert.equal(harness.state.sessions[0].abortCalls, 1);
  assert.equal(harness.state.sessions[0].disconnectCalls, 1);
  assert.equal(harness.state.stopCalls, 1);

  await adapter.stop();
  assert.equal(harness.state.stopCalls, 1);
  await assert.rejects(
    adapter.ask('after stop'),
    (error) => error.code === 'COPILOT_STOPPED',
  );
});

test('stop during session creation disconnects the late session and rejects the ask', async (t) => {
  const { root, workspace, runtime } = await createTestDirs(t);
  const harness = createHarness({ stateDirectory: runtime });
  let resolveSession;
  let disconnectCalls = 0;
  const lateSession = {
    sessionId: 'late-session',
    async disconnect() {
      disconnectCalls += 1;
    },
  };
  harness.state.createSessionImpl = () =>
    new Promise((resolve) => {
      resolveSession = () => resolve(lateSession);
    });
  const adapter = await createCopilotAdapter(
    baseConfig(workspace, path.join(root, 'bin', 'copilot')),
    harness.deps,
  );

  const pendingAsk = adapter.ask('waiting');
  await waitFor(() => harness.state.createSessionCalls === 1, 'session creation');
  const stopping = adapter.stop();
  resolveSession();

  await stopping;
  await assert.rejects(pendingAsk, (error) => error.code === 'COPILOT_STOPPED');
  assert.equal(disconnectCalls, 1);
  assert.equal(harness.sessionStore.peek(), null);
  assert.equal(harness.state.stopCalls, 1);
});

test('file session store persists only session metadata outside the workspace and clears safely', async (t) => {
  const { workspace, runtime } = await createTestDirs(t);
  const appHash = '0123456789abcdef0123456789abcdef';
  const store = createFileSessionStore(runtime, appHash);
  const canonicalWorkspace = await realpath(workspace);

  assert.equal(await store.load(), null);
  await store.save({
    version: 1,
    sessionId: 'session-file-1',
    workspace: canonicalWorkspace,
  });
  assert.deepEqual(await store.load(), {
    version: 1,
    sessionId: 'session-file-1',
    workspace: canonicalWorkspace,
  });

  const storedFile = path.join(
    runtime,
    'bridge-state',
    `session-${appHash}.json`,
  );
  const text = await readFile(storedFile, 'utf8');
  assert.equal(text.includes('secret'), false);
  assert.equal(storedFile.startsWith(workspace), false);

  await store.clear();
  assert.equal(await store.load(), null);
  await store.clear();

  await mkdir(path.join(runtime, 'bridge-state'), { recursive: true });
  await writeFile(storedFile, '{not-json', 'utf8');
  await assert.rejects(
    store.load(),
    (error) => error.code === 'COPILOT_SESSION_STATE_INVALID',
  );
});

test('session metadata cannot exceed its own read limit or overwrite a good record', async (t) => {
  const { runtime, workspace } = await createTestDirs(t);
  const store = createFileSessionStore(runtime, '0123456789abcdef');
  const record = { version: 1, workspace, sessionId: 'previous' };
  await store.save(record);
  await assert.rejects(
    store.save({ ...record, workspace: '/' + '长'.repeat(1500) }),
    { code: 'COPILOT_SESSION_STATE_INVALID' },
  );
  assert.deepEqual(await store.load(), record);
});

test('session operations refuse a redirected state directory without touching its target', async (t) => {
  const { workspace, runtime } = await createTestDirs(t);
  const hash = '1234567890abcdef';
  const store = createFileSessionStore(runtime, hash);
  const record = { version: 1, workspace, sessionId: 'original' };
  const target = path.join(workspace, 'session-' + hash + '.json');
  await writeFile(target, JSON.stringify(record));
  await symlink(workspace, path.join(runtime, 'bridge-state'));
  await assert.rejects(store.load(), { code: 'COPILOT_SESSION_STATE_READ_FAILED' });
  await assert.rejects(store.save({ ...record, sessionId: 'new' }), {
    code: 'COPILOT_SESSION_STATE_WRITE_FAILED',
  });
  await assert.rejects(store.clear(), { code: 'COPILOT_SESSION_STATE_CLEAR_FAILED' });
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), record);
});
