import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createCopilotAdapter } from "../src/copilot-core.js";
import { resolveWorkspacePath } from "../src/files.js";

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

test("Copilot keeps the working directory separate from the lark_file tool and attachment root", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lark-workspace-layout-"));
  const workingDirectory = path.join(root, "working");
  const fileRoot = path.join(workingDirectory, "lark_file");
  const attachment = path.join(fileRoot, "inbox", "msg-1", "report.txt");
  const runtime = path.join(root, "runtime");
  await mkdir(path.dirname(attachment), { recursive: true });
  await mkdir(runtime);
  await writeFile(path.join(workingDirectory, "outside.txt"), "outside");
  await writeFile(path.join(fileRoot, "inside.txt"), "inside");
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
      workingDirectory,
      workspace: fileRoot,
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
      relative_path: "inbox/msg-1/report.txt",
      local_path: attachment,
    }],
  });
  assert.equal(await adapter.ask(prompt, () => {}), "ok");

  const canonicalWorkingDirectory = await realpath(workingDirectory);
  assert.equal(state.connectionOptions.workingDirectory, canonicalWorkingDirectory);
  assert.equal(state.sessionConfig.workingDirectory, canonicalWorkingDirectory);
  const listTool = state.sessionConfig.tools.definitions.find(
    (definition) => definition.name === "workspace_list",
  );
  const listed = await listTool.handler({});
  assert.deepEqual(
    listed.entries.map((entry) => entry.path).sort(),
    ["inbox", "inside.txt"],
  );
  assert.equal(listed.entries.some((entry) => entry.path === "outside.txt"), false);
  assert.deepEqual(state.sendOptions.attachments, [{
    type: "file",
    path: await realpath(attachment),
    displayName: "report.txt",
  }]);
});
