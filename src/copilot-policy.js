import { constants as fsConstants, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { createLarkDocumentTool } from './lark-document.js';

import { DEFAULT_COPILOT_MODEL } from './config.js';

const PERMISSION_REJECTION = 'This operation is not allowed by LarkBridge.';
const DELIVERY_TOOL = 'send_file_to_chat';
const PROMPT_PATH = new URL('../prompt.md', import.meta.url);
const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_MEMORY_CHARS = 32 * 1024;
const EMPTY_MEMORY = '（本轮未注入用户记忆）';
const PROMPT_PLACEHOLDERS = Object.freeze([
  'WORKSPACE_PATH',
  'USER_MEMORY',
]);
const PROMPT_PLACEHOLDER_SET = new Set(PROMPT_PLACEHOLDERS);
const PLACEHOLDER_PATTERN = /\{\{([^{}]*)\}\}/gu;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u;

function readPromptTemplate(fileUrl) {
  let bytes;
  try {
    bytes = readFileSync(fileUrl);
  } catch {
    throw new Error('Unable to read prompt.md');
  }
  if (bytes.length === 0 || bytes.length > MAX_PROMPT_BYTES) {
    throw new Error('prompt.md size is invalid');
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('prompt.md must be valid UTF-8');
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  text = text.replace(/\r\n?/gu, '\n').trimEnd();
  validatePromptTemplate(text);
  return text;
}

function validatePromptTemplate(template) {
  if (typeof template !== 'string' || template.trim().length === 0) {
    throw new TypeError('Prompt template must be a non-empty string.');
  }
  const found = new Set();
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const name = match[1];
    if (!PROMPT_PLACEHOLDER_SET.has(name)) {
      throw new Error('Prompt template contains an unknown placeholder.');
    }
    found.add(name);
  }
  for (const name of PROMPT_PLACEHOLDERS) {
    if (!found.has(name)) {
      throw new Error('Prompt template is missing a required placeholder.');
    }
  }
}

function normalizeWorkspacePath(workspacePath) {
  if (
    typeof workspacePath !== 'string' ||
    workspacePath.length === 0 ||
    workspacePath.trim() !== workspacePath ||
    CONTROL_CHARACTER_PATTERN.test(workspacePath) ||
    !path.isAbsolute(workspacePath)
  ) {
    throw new TypeError('workspacePath must be a clean absolute path.');
  }
  return workspacePath;
}

function normalizeUserMemory(userMemory) {
  if (userMemory === undefined || userMemory === null) {
    return EMPTY_MEMORY;
  }
  if (typeof userMemory !== 'string') {
    throw new TypeError('userMemory must be a string.');
  }
  const normalized = userMemory.trim();
  if (normalized.length === 0) {
    return EMPTY_MEMORY;
  }
  if (normalized.length > MAX_MEMORY_CHARS) {
    throw new RangeError('userMemory is too large.');
  }
  return normalized;
}

export function renderBridgePromptTemplate(template, values = {}) {
  validatePromptTemplate(template);
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    throw new TypeError('Prompt values must be an object.');
  }
  const renderedValues = {
    WORKSPACE_PATH: normalizeWorkspacePath(values.workspacePath),
    USER_MEMORY: normalizeUserMemory(values.userMemory),
  };
  return template.replace(PLACEHOLDER_PATTERN, (_match, name) => renderedValues[name]);
}

export function renderBridgeInstructions({ workspacePath, userMemory } = {}) {
  return renderBridgePromptTemplate(BRIDGE_PROMPT_TEMPLATE, {
    workspacePath,
    userMemory,
  });
}

const BRIDGE_PROMPT_TEMPLATE = readPromptTemplate(PROMPT_PATH);

// Runtime model catalog responses are advisory. Current-model responses are
// checked structurally and, when a valid ID is present, against the configured
// selection returned by the runtime.
export function isRequiredCopilotModel(model) {
  return Boolean(model && typeof model === 'object' && !Array.isArray(model));
}

export function isRequiredCurrentModel(model) {
  return Boolean(model && typeof model === 'object' && !Array.isArray(model));
}

function isUsableModelId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    value.trim() === value &&
    !/\s/u.test(value) &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)
  );
}

function splitModelSelectionId(value) {
  const separator = value.indexOf('/');
  if (separator <= 0 || separator === value.length - 1) {
    return { providerId: null, modelId: value };
  }
  return {
    providerId: value.slice(0, separator),
    modelId: value.slice(separator + 1),
  };
}

export function classifyCopilotModelSelection(configuredModel, currentModel) {
  if (!isUsableModelId(configuredModel)) return 'unknown';
  const currentModelId = currentModel?.modelId;
  if (!isUsableModelId(currentModelId)) return 'unknown';

  const requested = splitModelSelectionId(configuredModel);
  const actual = splitModelSelectionId(currentModelId);
  const actualProviderId = isUsableModelId(currentModel.providerId)
    ? currentModel.providerId
    : null;

  // `auto` is a virtual SDK selection. An explicitly configured Auto session may
  // report either `auto` or the concrete model chosen for the request.
  if (requested.providerId === null && requested.modelId === 'auto') return 'match';
  if (actual.providerId === null && actual.modelId === 'auto') return 'mismatch';

  if (requested.providerId !== null) {
    if (actualProviderId !== null && actualProviderId !== requested.providerId) {
      return 'mismatch';
    }
    if (actual.providerId !== null && actual.providerId !== requested.providerId) {
      return 'mismatch';
    }
    return actual.modelId === requested.modelId ? 'match' : 'mismatch';
  }

  // A bare configured ID may be reported as `id` or `provider/id`.
  return actual.modelId === requested.modelId ? 'match' : 'mismatch';
}

// 创建和恢复会话始终使用同一组限制。工具定义可以复用，授权必须在调用时
// 读取当前轮次，不能把某次 ask 的发送回调永久绑定到整个会话。
export function createSessionConfigFactory(canonicalWorkspace, deps, currentTurn) {
  const prompt = renderBridgeInstructions({
    workspacePath: canonicalWorkspace,
    userMemory: typeof deps.userMemory === 'string' ? deps.userMemory : undefined,
  });
  const model =
    typeof deps.model === 'string' && deps.model.length > 0
      ? deps.model
      : DEFAULT_COPILOT_MODEL;
  const tools = [deps.defineTool(DELIVERY_TOOL, {
    description: 'Send one selected file readable by the local Copilot CLI to the current Feishu private chat. Accepts a workspace-relative or absolute path and has no recipient parameter.',
    parameters: {
      type: 'object',
      properties: {
        relativePath: {
          type: 'string',
          description: 'Path of the selected local file, relative to the workspace or absolute',
        },
      },
      required: ['relativePath'],
      additionalProperties: false,
    },
    defer: 'never',
    async handler(args, invocation) {
      const turn = currentTurn();
      if (
        !turn?.sendFile ||
        invocation?.sessionId !== turn.sessionId ||
        invocation.signal?.aborted
      ) {
        return { status: 'not_requested' };
      }
      if (
        !args || typeof args !== 'object' || Array.isArray(args) ||
        !Object.hasOwn(args, 'relativePath') || Object.keys(args).length !== 1 ||
        typeof args.relativePath !== 'string' ||
        args.relativePath.length === 0 ||
        args.relativePath.includes('\0')
      ) {
        return { status: 'invalid_path' };
      }

      const candidate = path.isAbsolute(args.relativePath)
        ? args.relativePath
        : path.resolve(canonicalWorkspace, args.relativePath);
      let info;
      try {
        info = await fs.stat(candidate);
      } catch (error) {
        return {
          status: error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
            ? 'not_found'
            : 'unavailable',
        };
      }
      if (!info.isFile()) {
        return { status: 'invalid_path' };
      }
      try {
        await fs.access(candidate, fsConstants.R_OK);
      } catch {
        return { status: 'unavailable' };
      }

      // 检查期间授权可能已被并发调用消耗，或本轮已结束。
      if (!turn.sendFile || currentTurn() !== turn || invocation.signal?.aborted) {
        return { status: 'not_requested' };
      }

      // 回传授权在整轮有效期内保持有效，允许同一轮回传多份文件。
      // 收件人由桥接绑定的 sendFile 回调固定为当前私聊。
      const send = turn.sendFile;
      const isActive = () => currentTurn() === turn && !invocation.signal?.aborted;
      try {
        return { status: await send(args.relativePath, isActive) };
      } catch {
        return { status: 'delivery_unknown' };
      }
    },
  })];

  tools.push(createLarkDocumentTool({
    ...deps.larkDocument,
    defineTool: deps.defineTool,
    currentTurn,
  }));

  if (Array.isArray(deps.extraTools)) {
    tools.push(...deps.extraTools);
  }

  // 本地定制：不限制工具集合，并尊重 Copilot 运行时给出的审批策略字段。
  // 无人工交互时，只在运行时允许自动批准的情况下返回 approve-once。
  const onPermissionRequest = (request, invocation) => {
    if (!request || typeof request !== 'object') {
      return { kind: 'reject', feedback: PERMISSION_REJECTION };
    }
    const promptRequest = request.promptRequest;
    if (
      request.managedApprovalRequired === true ||
      promptRequest?.managedApprovalRequired === true
    ) {
      return { kind: 'user-not-available' };
    }
    if (
      request.kind === 'custom-tool' &&
      request.toolName === DELIVERY_TOOL &&
      !currentTurn()?.sendFile
    ) {
      return { kind: 'reject', feedback: PERMISSION_REJECTION };
    }

    if (!invocation || typeof invocation !== 'object') {
      const sandboxBypass = request.requestSandboxBypass === true ||
        promptRequest?.requestSandboxBypass === true;
      return sandboxBypass
        ? { kind: 'user-not-available' }
        : { kind: 'approve-once' };
    }

    const hasRuntimePolicy =
      typeof invocation.requiresHumanApproval === 'boolean' ||
      typeof invocation.hostAutoApprovalAllowed === 'boolean' ||
      typeof invocation.canAcceptAssistedApproval === 'boolean';
    if (!hasRuntimePolicy) {
      const sandboxBypass = request.requestSandboxBypass === true ||
        promptRequest?.requestSandboxBypass === true;
      return invocation.managedSettingsEnabled === true || sandboxBypass
        ? { kind: 'user-not-available' }
        : { kind: 'approve-once' };
    }
    if (invocation.requiresHumanApproval === true) {
      return { kind: 'user-not-available' };
    }
    if (
      invocation.requiresHumanApproval === false ||
      invocation.hostAutoApprovalAllowed === true ||
      invocation.canAcceptAssistedApproval === true
    ) {
      return { kind: 'approve-once' };
    }
    return { kind: 'user-not-available' };
  };

  // 其余未列出的选项沿用 CLI 默认值，使推理参数、指令、skills、MCP、
  // 子代理、hooks、插件与记忆的加载方式与本机直接运行 Copilot 一致。
  return () => ({
    model,
    systemMessage: { mode: 'append', content: prompt },
    workingDirectory: canonicalWorkspace,
    tools: {
      definitions: tools,
    },
    permissions: {
      mode: 'manual',
      onRequest: onPermissionRequest,
    },
    events: {
      streaming: true,
      includeSubAgentStreamingEvents: false,
    },
    enableConfigDiscovery: true,
  });
}
