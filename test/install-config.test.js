import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadConfig,
  validateConfig,
} from "../src/config.js";

const HOME = "/Users/alice";
const OPTIONS = { homeDir: HOME, pathImpl: path.posix };

function validConfig(overrides = {}) {
  return {
    appId: "cli_unit_valid",
    appSecret: "unit_secret_valid",
    allowedOpenIds: ["ou_owner"],
    workspace: "/Users/alice/LarkBridgeWorkspace",
    ...overrides,
  };
}

function throwsCode(code) {
  return (error) => {
    assert.equal(error?.name, "ConfigError");
    assert.equal(error?.code, code);
    return true;
  };
}

test("validateConfig accepts the flat config and returns a detached flat object", () => {
  const input = validConfig({
    copilotPath: "/opt/homebrew/bin/copilot",
  });
  const result = validateConfig(input, OPTIONS);
  assert.deepEqual(result, {
    appId: "cli_unit_valid",
    appSecret: "unit_secret_valid",
    allowedOpenIds: ["ou_owner"],
    workspaceEnabled: true,
    workingDirectory: "/Users/alice/LarkBridgeWorkspace",
    workspace: "/Users/alice/LarkBridgeWorkspace/lark_file",
    copilotPath: "/opt/homebrew/bin/copilot",
  });
  assert.notEqual(result, input);
  assert.notEqual(result.allowedOpenIds, input.allowedOpenIds);
});

test("validateConfig rejects missing, malformed, placeholder and unknown fields without echoing values", () => {
  const cases = [
    [{ ...validConfig(), appId: "" }, "CONFIG_FIELD_INVALID"],
    [{ ...validConfig(), appId: "<REPLACE_ME>" }, "CONFIG_PLACEHOLDER"],
    [{ ...validConfig(), appSecret: "REPLACE_WITH_SECRET" }, "CONFIG_PLACEHOLDER"],
    [{ ...validConfig(), appSecret: "secret with whitespace" }, "CONFIG_FIELD_INVALID"],
    [{ ...validConfig(), workspaceEnabled: "no" }, "CONFIG_WORKSPACE_ENABLED_INVALID"],
    [
      { ...validConfig({ workspaceEnabled: false }) },
      "CONFIG_WORKSPACE_UNEXPECTED",
    ],
    [{ ...validConfig(), extra: "not-allowed" }, "CONFIG_UNKNOWN_FIELD"],
    [{ ...validConfig(), allowedOpenIds: [] }, "CONFIG_ALLOWED_IDS"],
    [{ ...validConfig(), allowedOpenIds: ["ou_owner", "ou_second"] }, "CONFIG_ALLOWED_IDS"],
    [{ ...validConfig(), allowedOpenIds: ["not_an_open_id"] }, "CONFIG_ALLOWED_ID_INVALID"],
    [{ ...validConfig(), allowedOpenIds: ["ou_REPLACE_ME"] }, "CONFIG_ALLOWED_ID_INVALID"],
    [{ ...validConfig(), copilotPath: "bin/copilot" }, "CONFIG_PATH_RELATIVE"],
    [{ ...validConfig(), copilotPath: "/Users/<user>/copilot" }, "CONFIG_PATH_INVALID"],
  ];
  for (const [raw, code] of cases) {
    assert.throws(() => validateConfig(raw, OPTIONS), throwsCode(code));
  }
  assert.throws(
    () => validateConfig({ ...validConfig(), appId: "bad id sentinel" }, OPTIONS),
    (error) => {
      assert.equal(error.code, "CONFIG_FIELD_INVALID");
      assert.equal(error.message.includes("sentinel"), false);
      return true;
    },
  );
});

test("validateConfig rejects unsafe or overlapping workspaces", () => {
  const cases = [
    ["workspace", "CONFIG_PATH_RELATIVE"],
    ["/", "CONFIG_PATH_UNSAFE"],
    ["/Users", "CONFIG_PATH_UNSAFE"],
    ["/Users/alice", "CONFIG_WORKSPACE_HOME"],
    ["/Users/alice/Library", "CONFIG_WORKSPACE_PROTECTED"],
    ["/Users/alice/Library/Application Support/LarkBridgeMac", "CONFIG_WORKSPACE_PROTECTED"],
    ["/Users/alice/Library/Application Support/LarkBridgeMac/inside", "CONFIG_WORKSPACE_PROTECTED"],
    ["/Users/alice/Library/Logs/LarkBridgeMac", "CONFIG_WORKSPACE_PROTECTED"],
    ["/tmp/work", "CONFIG_WORKSPACE_SYSTEM"],
    ["/private/tmp/work", "CONFIG_WORKSPACE_SYSTEM"],
    ["/Users/Shared/work", "CONFIG_WORKSPACE_SYSTEM"],
    ["/Users/alice/project/.git/work", "CONFIG_WORKSPACE_GIT"],
    ["/Users/alice/LarkBridge\\Workspace", "CONFIG_PATH_INVALID"],
  ];
  for (const [workspace, code] of cases) {
    assert.throws(
      () => validateConfig(validConfig({ workspace }), OPTIONS),
      throwsCode(code),
      workspace,
    );
  }

  assert.throws(
    () =>
      validateConfig(
        validConfig({ workspace: "/Users/alice/projects" }),
        {
          ...OPTIONS,
          protectedPaths: ["/Users/alice/projects/lark_bridge_mac"],
        },
      ),
    throwsCode("CONFIG_WORKSPACE_PROTECTED"),
  );
  assert.equal(
    validateConfig(
      validConfig({ workspace: "/Users/alice/projects/LarkBridgeWorkspace" }),
      { ...OPTIONS, protectedPaths: ["/Users/alice/projects/lark_bridge_mac"] },
    ).workspace,
    "/Users/alice/projects/LarkBridgeWorkspace/lark_file",
  );
});

test("validateConfig parses the macOS fixture with a host-default home and rejects an explicit home", () => {
  assert.equal(
    validateConfig(validConfig()).workspace,
    "/Users/alice/LarkBridgeWorkspace/lark_file",
  );
  assert.throws(
    () => validateConfig(validConfig({ workspace: HOME }), OPTIONS),
    throwsCode("CONFIG_WORKSPACE_HOME"),
  );
});

test("the test-only POSIX root injection does not change the production /tmp rejection", () => {
  const raw = validConfig({ workspace: "/tmp/lark-bridge-test-workspace" });
  assert.throws(
    () => validateConfig(raw, OPTIONS),
    throwsCode("CONFIG_WORKSPACE_SYSTEM"),
  );
  assert.equal(
    validateConfig(raw, {
      ...OPTIONS,
      posixForbiddenWorkspaceRoots: [],
    }).workingDirectory,
    "/tmp/lark-bridge-test-workspace",
  );
});

test("workspaceEnabled defaults to true and preserves the legacy configuration shape", () => {
  const result = validateConfig(validConfig(), OPTIONS);
  assert.equal(result.workspaceEnabled, true);
  assert.equal(result.workingDirectory, "/Users/alice/LarkBridgeWorkspace");
  assert.equal(result.workspace, "/Users/alice/LarkBridgeWorkspace/lark_file");
});

test("workspaceEnabled false derives a private managed directory without a workspace", () => {
  const result = validateConfig(
    {
      appId: "cli_managed_workspace",
      appSecret: "unit_secret_valid",
      allowedOpenIds: ["ou_owner"],
      workspaceEnabled: false,
    },
    OPTIONS,
  );
  assert.deepEqual(result, {
    appId: "cli_managed_workspace",
    appSecret: "unit_secret_valid",
    allowedOpenIds: ["ou_owner"],
    workspaceEnabled: false,
    workingDirectory:
      "/Users/alice/Library/Application Support/LarkBridgeMac/workspace",
    workspace:
      "/Users/alice/Library/Application Support/LarkBridgeMac/workspace/lark_file",
  });
});

test("loadConfig reads a validated temp file and redacts malformed JSON", async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-bridge-config-"));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, "workspace");
  await fsp.mkdir(workspace);
  const configPath = path.join(base, "config.json");
  const raw = {
    ...validConfig(),
    workspace,
  };
  await fsp.writeFile(configPath, JSON.stringify(raw), "utf8");
  const loaded = await loadConfig(configPath, {
    pathImpl: path,
    homeDir: base,
    appSupportDir: path.join(base, "app-support"),
    logsDir: path.join(base, "logs"),
    enforcePermissions: false,
    posixForbiddenWorkspaceRoots: [],
  });
  assert.equal(loaded.appSecret, "unit_secret_valid");
  assert.equal(loaded.workingDirectory, path.normalize(workspace));
  assert.equal(loaded.workspace, path.join(path.normalize(workspace), "lark_file"));

  const sentinel = "JSON_SENTINEL_MUST_NOT_APPEAR_987654";
  await fsp.writeFile(configPath, `{"appSecret":"${sentinel}"`, "utf8");
  await assert.rejects(
    loadConfig(configPath, {
      pathImpl: path,
      homeDir: base,
      appSupportDir: path.join(base, "app-support"),
      logsDir: path.join(base, "logs"),
      enforcePermissions: false,
      posixForbiddenWorkspaceRoots: [],
    }),
    (error) => {
      assert.equal(error.code, "CONFIG_JSON");
      assert.equal(error.message.includes(sentinel), false);
      return true;
    },
  );
  await fsp.mkdir(path.join(base, "not-a-file"));
  await assert.rejects(
    loadConfig(path.join(base, "not-a-file"), {
      pathImpl: path,
      homeDir: base,
      appSupportDir: path.join(base, "app-support"),
      logsDir: path.join(base, "logs"),
      enforcePermissions: false,
      posixForbiddenWorkspaceRoots: [],
    }),
    throwsCode("CONFIG_FILE_TYPE"),
  );
});

test("config.example.json contains placeholders only and is rejected until replaced", async () => {
  const example = JSON.parse(
    await fsp.readFile(new URL("../config.example.json", import.meta.url), "utf8"),
  );
  assert.match(example.appId, /^<.*>$/u);
  assert.match(example.appSecret, /^<.*>$/u);
  assert.match(example.allowedOpenIds[0], /^<.*>$/u);
  assert.throws(
    () => validateConfig(example, OPTIONS),
    throwsCode("CONFIG_PLACEHOLDER"),
  );
});

test("loadConfig rejects linked files and checks private permissions by default", async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-config-links-"));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const target = path.join(base, "config.json");
  await fsp.writeFile(target, JSON.stringify(validConfig()), { mode: 0o600 });
  const loaded = await loadConfig(target, OPTIONS);
  assert.equal(loaded.workingDirectory, validConfig().workspace);
  assert.equal(
    loaded.workspace,
    path.posix.join(validConfig().workspace, "lark_file"),
  );
  await fsp.chmod(target, 0o644);
  await assert.rejects(loadConfig(target, OPTIONS), throwsCode("CONFIG_PERMISSIONS"));
  await fsp.chmod(target, 0o600);
  const alias = path.join(base, "link");
  await fsp.symlink(target, alias);
  await assert.rejects(loadConfig(alias, OPTIONS), throwsCode("CONFIG_FILE_TYPE"));
  await fsp.link(target, path.join(base, "another"));
  await assert.rejects(loadConfig(target, OPTIONS), throwsCode("CONFIG_FILE_TYPE"));
});
