import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { WORKSPACE_FILES_DIRECTORY, validateConfig } from "../src/config.js";
import { createCopilotAdapter } from "../src/copilot-core.js";
import {
  readOutgoing,
  resolveOutgoingPath,
  resolveWorkspacePath,
  saveIncoming,
} from "../src/files.js";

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
    id: "claude-sonnet-5.5",
    capabilities: {
      supports: {
        toolCalls: true,
        reasoningEffort: true,
      },
    },
    supportedReasoningEfforts: ["high"],
    billing: {
      tokenPrices: {
        maxPromptTokens: 200_000,
      },
    },
  };
}

test("configured workspace root is the complete working directory and not lark_file", () => {
  assert.equal(WORKSPACE_FILES_DIRECTORY, ".");
  const config = validateConfig(
    {
      appId: "cli_workspace_layout",
      appSecret: "synthetic_secret",
      allowedOpenIds: ["ou_owner"],
      workspace: "/Users/alice/LarkBridgeWorkspace",
    },
    {
      homeDir: "/Users/alice",
      pathImpl: path.posix,
    },
  );
  assert.equal(config.workingDirectory, "/Users/alice/LarkBridgeWorkspace");
  assert.equal(config.workspace, config.workingDirectory);
  assert.equal(config.workspace.endsWith("/lark_file"), false);
});

test("workspace root is shared while lark_file remains inbound-only and no workspace_* tools are injected", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lark-workspace-layout-"));
  const workspace = path.join(root, "workspace");
  const runtime = path.join(root, "runtime");
  const attachment = path.join(
    workspace,
    "lark_file",
    "msg-1",
    "report.txt",
  );
  await mkdir(path.dirname(attachment), { recursive: true });
  await mkdir(runtime);
  await writeFile(path.join(workspace, "existing.txt"), "existing");
  await writeFile(attachment, "attachment");
  t.after(() => rm(root, { recursive: true, force: true }));

  const state = {
    connectionOptions: null,
    sessionConfig: null,
    sendOptions: null,
  };
  const session = {
    sessionId: "workspace-layout-session",
    on() {
      return () => {};
    },
    async sendAndWait(options) {
      state.sendOptions = options;
      return { data: { content: "ok" } };
    },
    async disconnect() {},
    async abort() {},
    rpc: {
      model: {
        async getCurrent() {
          return {
            modelId: "claude-sonnet-5.5",
            reasoningEffort: "high",
            contextTier: "default",
          };
        },
      },
    },
  };
  const client = {
    async start() {},
    async stop() {},
    async forceStop() {},
    async listModels() {
      return [supportedModel()];
    },
    async createSession(config) {
      state.sessionConfig = config;
      return session;
    },
  };

  const adapter = await createCopilotAdapter(
    {
      appId: "cli_workspace_layout",
      appSecret: "synthetic-secret",
      allowedOpenIds: ["ou_owner"],
      workspaceEnabled: true,
      workingDirectory: workspace,
      workspace,
      copilotPath: path.join(root, "copilot"),
    },
    {
      verifyExecutable: async () => {},
      createClient: () => client,
      makeRuntimeConnection: (options) => {
        state.connectionOptions = options;
        return options;
      },
      defineTool: (name, config) => ({ name, ...config }),
      ToolSet: FakeToolSet,
      resolveWorkspacePath,
      resolveWorkspaceRoot: realpath,
      stateDirectory: runtime,
      sourceEnv: {},
    },
  );
  t.after(() => adapter.stop());

  const prompt = JSON.stringify({
    message_type: "file",
    text: "",
    attachments: [{
      type: "file",
      name: "report.txt",
      relative_path: "lark_file/msg-1/report.txt",
      local_path: attachment,
    }],
  });
  const result = await adapter.ask(prompt, () => {});
  assert.equal(result?.text, "ok");
  assert.ok(result?.usage && typeof result.usage === "object");
  assert.equal(Array.isArray(result.usage), false);

  const canonicalWorkspace = await realpath(workspace);
  assert.equal(state.connectionOptions.workingDirectory, canonicalWorkspace);
  assert.equal(state.sessionConfig.workingDirectory, canonicalWorkspace);

  const toolNames = state.sessionConfig.tools.definitions.map(
    (definition) => definition.name,
  );
  assert.equal(
    toolNames.some((name) => name.startsWith("workspace_")),
    false,
  );
  assert.equal(toolNames.includes("send_file_to_chat"), true);

  assert.deepEqual(state.sendOptions.attachments, [{
    type: "file",
    path: await realpath(attachment),
    displayName: "report.txt",
  }]);
});

test("existing workspace and external files return directly without moving or copying into lark_file", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lark-workspace-paths-"));
  const workspace = path.join(root, "workspace");
  const external = path.join(root, "external.txt");
  const existing = path.join(workspace, "existing.txt");
  await mkdir(workspace);
  await writeFile(existing, "existing bytes");
  await writeFile(external, "external bytes");
  t.after(() => rm(root, { recursive: true, force: true }));

  const incoming = await saveIncoming(
    workspace,
    "incoming.txt",
    Readable.from(["incoming bytes"]),
  );
  const canonicalWorkspace = await realpath(workspace);
  const canonicalIncomingRoot = path.join(canonicalWorkspace, "lark_file");
  const incomingRelative = path.relative(canonicalWorkspace, incoming)
    .split(path.sep);
  assert.equal(incomingRelative[0], "lark_file");
  assert.match(incomingRelative[1], /^msg-/u);
  assert.equal(incomingRelative[2], "incoming.txt");
  assert.deepEqual(await readdir(canonicalIncomingRoot), [incomingRelative[1]]);

  assert.equal(
    await resolveOutgoingPath(workspace, "existing.txt"),
    await realpath(existing),
  );
  assert.equal(
    await resolveOutgoingPath(workspace, external),
    await realpath(external),
  );
  assert.equal(
    (await readOutgoing(workspace, "existing.txt")).data.toString("utf8"),
    "existing bytes",
  );
  assert.equal(
    (await readOutgoing(workspace, external)).data.toString("utf8"),
    "external bytes",
  );
  assert.deepEqual((await readdir(canonicalWorkspace)).sort(), ["existing.txt", "lark_file"]);
});
