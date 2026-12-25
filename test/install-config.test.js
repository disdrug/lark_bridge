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
    model: "claude-sonnet-5.5",
    workspaceEnabled: true,
    workingDirectory: "/Users/alice/LarkBridgeWorkspace",
    workspace: "/Users/alice/LarkBridgeWorkspace",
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
    [{ ...validConfig(), allowedOpenIds: "ou_owner" }, "CONFIG_ALLOWED_IDS"],
    [{ ...validConfig(), allowedOpenIds: ["ou_owner", "ou_second"] }, "CONFIG_ALLOWED_IDS"],
    [{ ...validConfig(), allowedOpenIds: ["not_an_open_id"] }, "CONFIG_ALLOWED_ID_INVALID"],
    [{ ...validConfig(), allowedOpenIds: ["ou_REPLACE_ME"] }, "CONFIG_ALLOWED_ID_INVALID"],
    [{ ...validConfig(), copilotPath: "bin/copilot" }, "CONFIG_PATH_RELATIVE"],
    [{ ...validConfig(), copilotPath: "/Users/<user>/copilot" }, "CONFIG_PATH_INVALID"],
    [{ ...validConfig(), model: "" }, "CONFIG_FIELD_INVALID"],
    [{ ...validConfig(), model: "bad model" }, "CONFIG_FIELD_INVALID"],
    [{ ...validConfig(), model: "<REPLACE_ME>" }, "CONFIG_PLACEHOLDER"],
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

test("validateConfig rejects relative workspaces and filesystem roots", () => {
  for (const workspace of ["", "workspace", "./workspace", "~/workspace"]) {
    assert.throws(
      () => validateConfig(validConfig({ workspace }), OPTIONS),
      throwsCode("CONFIG_PATH_RELATIVE"),
      workspace,
    );
  }
  assert.throws(
    () => validateConfig(validConfig({ workspace: undefined }), OPTIONS),
    throwsCode("CONFIG_PATH_RELATIVE"),
  );
  assert.throws(
    () => validateConfig(validConfig({ workspace: "/" }), OPTIONS),
    throwsCode("CONFIG_PATH_UNSAFE"),
  );
});

test("validateConfig accepts any other absolute workspace directory", () => {
  const accepted = [
    "/Users",
    "/Users/alice",
    "/Users/alice/Library",
    "/Users/alice/Library/Application Support/LarkBridgeMac",
    "/Users/alice/Library/Application Support/LarkBridgeMac/inside",
    "/Users/alice/Library/Logs/LarkBridgeMac",
    "/Users/alice/projects/lark_bridge_mac",
    "/tmp/work",
    "/private/tmp/work",
    "/Users/Shared/work",
    "/Users/alice/project/.git/work",
    "/Users/alice/LarkBridge\\Workspace",
    "/Users/alice/<REPLACE_ME>",
  ];
  for (const workspace of accepted) {
    const normalized = path.posix.normalize(workspace);
    const result = validateConfig(validConfig({ workspace }), {
      ...OPTIONS,
      protectedPaths: ["/Users/alice/projects/lark_bridge_mac"],
    });
    assert.equal(result.workingDirectory, normalized, workspace);
    assert.equal(
      result.workspace,
      normalized,
      workspace,
    );
  }
});

test("validateConfig normalizes the workspace and allows the home directory itself", () => {
  assert.equal(
    validateConfig(validConfig()).workspace,
    "/Users/alice/LarkBridgeWorkspace",
  );
  const result = validateConfig(validConfig({ workspace: HOME }), OPTIONS);
  assert.equal(result.workingDirectory, HOME);
  assert.equal(result.workspace, "/Users/alice");
});

test("workspaceEnabled defaults to true and preserves the legacy configuration shape", () => {
  const result = validateConfig(validConfig(), OPTIONS);
  assert.equal(result.workspaceEnabled, true);
  assert.equal(result.workingDirectory, "/Users/alice/LarkBridgeWorkspace");
  assert.equal(result.workspace, "/Users/alice/LarkBridgeWorkspace");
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
    model: "claude-sonnet-5.5",
    workspaceEnabled: false,
    workingDirectory:
      "/Users/alice/Library/Application Support/LarkBridgeMac/workspace",
    workspace:
      "/Users/alice/Library/Application Support/LarkBridgeMac/workspace",
  });
});

test("model defaults to claude-sonnet-5.5 and preserves an explicit custom value", () => {
  assert.equal(validateConfig(validConfig(), OPTIONS).model, "claude-sonnet-5.5");
  assert.equal(
    validateConfig(validConfig({ model: "custom-model" }), OPTIONS).model,
    "custom-model",
  );
});

test("omitted or empty allowedOpenIds enables first-chat binding while explicit owner stays compatible", () => {
  const omitted = validConfig();
  delete omitted.allowedOpenIds;
  assert.deepEqual(validateConfig(omitted, OPTIONS).allowedOpenIds, []);

  const explicitEmpty = validConfig({ allowedOpenIds: [] });
  assert.deepEqual(validateConfig(explicitEmpty, OPTIONS).allowedOpenIds, []);
  assert.notEqual(
    validateConfig(explicitEmpty, OPTIONS).allowedOpenIds,
    explicitEmpty.allowedOpenIds,
  );

  const legacy = validateConfig(validConfig(), OPTIONS);
  assert.deepEqual(legacy.allowedOpenIds, ["ou_owner"]);
});

test(
  "loadConfig reads a validated temp file and redacts malformed JSON",
  { skip: process.platform === "win32" },
  async (t) => {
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
    assert.equal(loaded.workspace, path.normalize(workspace));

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
  },
);

test("config.example.json contains placeholders only and is rejected until replaced", async () => {
  const example = JSON.parse(
    await fsp.readFile(new URL("../config.example.json", import.meta.url), "utf8"),
  );
  assert.match(example.appId, /^<.*>$/u);
  assert.match(example.appSecret, /^<.*>$/u);
  assert.equal(Object.hasOwn(example, "allowedOpenIds"), false);
  assert.equal(example.model, "claude-sonnet-5.5");
  assert.throws(
    () => validateConfig(example, OPTIONS),
    throwsCode("CONFIG_PLACEHOLDER"),
  );
  const replaced = {
    ...example,
    appId: "cli_unit_valid",
    appSecret: "unit_secret_valid",
    workspace: "/Users/alice/LarkBridgeWorkspace",
    copilotPath: "/opt/homebrew/bin/copilot",
  };
  assert.equal(validateConfig(replaced, OPTIONS).model, "claude-sonnet-5.5");
  assert.deepEqual(validateConfig(replaced, OPTIONS).allowedOpenIds, []);
});

test(
  "loadConfig rejects linked files and checks private permissions by default",
  { skip: process.platform === "win32" },
  async (t) => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-config-links-"));
    t.after(() => fsp.rm(base, { recursive: true, force: true }));
    const target = path.join(base, "config.json");
    await fsp.writeFile(target, JSON.stringify(validConfig()), { mode: 0o600 });
    const loaded = await loadConfig(target, OPTIONS);
    assert.equal(loaded.workingDirectory, validConfig().workspace);
    assert.equal(
      loaded.workspace,
      validConfig().workspace,
    );
    await fsp.chmod(target, 0o644);
    await assert.rejects(loadConfig(target, OPTIONS), throwsCode("CONFIG_PERMISSIONS"));
    await fsp.chmod(target, 0o600);
    const alias = path.join(base, "link");
    await fsp.symlink(target, alias);
    await assert.rejects(loadConfig(alias, OPTIONS), throwsCode("CONFIG_FILE_TYPE"));
    await fsp.link(target, path.join(base, "another"));
    await assert.rejects(loadConfig(target, OPTIONS), throwsCode("CONFIG_FILE_TYPE"));
  },
);
