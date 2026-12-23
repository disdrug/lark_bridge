import assert from "node:assert/strict";
import test from "node:test";

import {
  InstallerError,
  MIN_NODE_VERSION,
  assertNodeVersion,
  buildLaunchPath,
  createChildEnv,
  createLaunchctl,
  createLayout,
  createServiceEnv,
} from "../scripts/lib/common.js";
import { renderLaunchAgentPlist } from "../scripts/lib/plist.js";
import { NPM_CI_ARGS, selectUsableCopilot } from "../scripts/lib/installer.js";
import {
  parseCliArgs,
  parseWorkspaceChoice,
  prepareInteractiveConfig,
  promptWorkspaceEnabled,
} from "../scripts/install.js";

test("createLayout fixes the user-level macOS paths", () => {
  const layout = createLayout("/Users/alice");
  assert.equal(layout.appSupportDir, "/Users/alice/Library/Application Support/LarkBridgeMac");
  assert.equal(layout.appDir, "/Users/alice/Library/Application Support/LarkBridgeMac/app");
  assert.equal(layout.configPath, "/Users/alice/Library/Application Support/LarkBridgeMac/config.json");
  assert.equal(layout.stateDir, "/Users/alice/Library/Application Support/LarkBridgeMac/state");
  assert.equal(layout.runtimeDir, "/Users/alice/Library/Application Support/LarkBridgeMac/runtime");
  assert.equal(layout.logsDir, "/Users/alice/Library/Logs/LarkBridgeMac");
  assert.equal(layout.plistPath, "/Users/alice/Library/LaunchAgents/com.larkbridge.mac.plist");
  assert.equal(layout.defaultWorkspace, "/Users/alice/LarkBridgeWorkspace");
  assert.equal(
    layout.managedWorkingDirectory,
    "/Users/alice/Library/Application Support/LarkBridgeMac/workspace",
  );
});

test("parseCliArgs accepts the agent terminal launcher mode", () => {
  assert.deepEqual(parseCliArgs(["--terminal"]), { command: "terminal" });
  assert.throws(
    () => parseCliArgs(["--terminal", "extra"]),
    (error) => error.code === "ARGUMENT_INVALID",
  );
});

test("workspace choice defaults to yes and accepts only explicit Y or N answers", () => {
  for (const answer of ["", " ", "y", "Y", "yes", " YES "]) {
    assert.equal(parseWorkspaceChoice(answer), true);
  }
  for (const answer of ["n", "N", "no", " NO "]) {
    assert.equal(parseWorkspaceChoice(answer), false);
  }
  for (const answer of ["maybe", "0", "false", "true", null]) {
    assert.equal(parseWorkspaceChoice(answer), null);
  }
});

test("workspace prompt defaults to yes, reprompts invalid input, and propagates no", async () => {
  const prompts = [];
  const answers = ["maybe", "n"];
  assert.equal(
    await promptWorkspaceEnabled(async (prompt) => {
      prompts.push(prompt);
      return answers.shift();
    }),
    false,
  );
  assert.deepEqual(prompts, [
    "使用指定的 Copilot 工作区？[Y/n] ",
    "请输入 Y 或 n: ",
  ]);
  assert.equal(await promptWorkspaceEnabled(async () => ""), true);
});

test("interactive install checks Copilot login before asking for Feishu secrets", async () => {
  const layout = createLayout("/Users/alice");
  const prompts = [];
  const checked = [];
  let secretPrompts = 0;
  await assert.rejects(
    prepareInteractiveConfig({
      layout,
      ask: async (prompt) => {
        prompts.push(prompt);
        return "";
      },
      askSecret: async () => {
        secretPrompts += 1;
        return "synthetic-secret";
      },
      resolveAutoCopilot: () => "/opt/homebrew/bin/copilot",
      verifyCli: async () => true,
      preflightCopilotAuth: async (copilotPath) => {
        checked.push(copilotPath);
        throw new InstallerError(
          "COPILOT_AUTH_REQUIRED",
          "GitHub Copilot CLI is not signed in; run `copilot login`",
        );
      },
    }),
    (error) => {
      assert.equal(error.code, "COPILOT_AUTH_REQUIRED");
      assert.match(error.message, /copilot login/u);
      return true;
    },
  );
  assert.deepEqual(checked, ["/opt/homebrew/bin/copilot"]);
  assert.deepEqual(prompts, ["Copilot CLI absolute path (blank to auto-detect): "]);
  assert.equal(secretPrompts, 0);
});

test("interactive install collects config only after preflight succeeds", async () => {
  const layout = createLayout("/Users/alice");
  const events = [];
  const prompts = [];
  const responses = new Map([
    ["Copilot CLI absolute path (blank to auto-detect): ", ""],
    ["Feishu/Lark app ID: ", "cli_unit_valid"],
    ["使用指定的 Copilot 工作区？[Y/n] ", "y"],
    ["Dedicated workspace [/Users/alice/LarkBridgeWorkspace]: ", "~/work"],
  ]);
  const raw = await prepareInteractiveConfig({
    layout,
    ask: async (prompt) => {
      prompts.push(prompt);
      events.push(`ask:${prompt}`);
      return responses.get(prompt) ?? "";
    },
    askSecret: async (prompt) => {
      events.push(`secret:${prompt}`);
      return "unit_secret_valid";
    },
    resolveAutoCopilot: () => "/opt/homebrew/bin/copilot",
    verifyCli: async () => true,
    preflightCopilotAuth: async (copilotPath) => {
      events.push(`preflight:${copilotPath}`);
      return { authenticated: true, protocolVersion: 4, version: "1.0.129" };
    },
  });
  assert.equal(events[0], "ask:Copilot CLI absolute path (blank to auto-detect): ");
  assert.equal(events[1], "preflight:/opt/homebrew/bin/copilot");
  assert.ok(events.indexOf("secret:Feishu/Lark app secret (hidden): ") > 1);
  assert.deepEqual(prompts, [
    "Copilot CLI absolute path (blank to auto-detect): ",
    "Feishu/Lark app ID: ",
    "使用指定的 Copilot 工作区？[Y/n] ",
    "Dedicated workspace [/Users/alice/LarkBridgeWorkspace]: ",
  ]);
  assert.deepEqual(raw, {
    appId: "cli_unit_valid",
    appSecret: "unit_secret_valid",
    workspaceEnabled: true,
    workspace: "/Users/alice/work",
    copilotPath: "/opt/homebrew/bin/copilot",
  });
});

test("offline interactive install prefers a usable system Copilot over bundled", async () => {
  const layout = createLayout("/Users/alice");
  const prompts = [];
  const checked = [];
  const responses = new Map([
    ["Feishu/Lark app ID: ", "cli_unit_valid"],
    ["使用指定的 Copilot 工作区？[Y/n] ", "n"],
  ]);
  const raw = await prepareInteractiveConfig({
    layout,
    resolveAutoCopilots: async () => ["/opt/homebrew/bin/copilot"],
    bundledCopilotPath: "/Volumes/LarkBridge/runtime/bin/copilot",
    configuredCopilotPath:
      "/Users/alice/Library/Application Support/LarkBridgeMac/app/runtime/bin/copilot",
    verifyCli: async () => true,
    ask: async (prompt) => {
      prompts.push(prompt);
      return responses.get(prompt) ?? "";
    },
    askSecret: async () => "unit_secret_valid",
    preflightCopilotAuth: async (copilotPath) => {
      checked.push(copilotPath);
      return { authenticated: true, version: "1.0.129" };
    },
  });

  assert.deepEqual(checked, ["/opt/homebrew/bin/copilot"]);
  assert.deepEqual(prompts, [
    "Feishu/Lark app ID: ",
    "使用指定的 Copilot 工作区？[Y/n] ",
  ]);
  assert.equal(raw.copilotPath, "/opt/homebrew/bin/copilot");
});

test("offline interactive install falls back to bundled when the system CLI cannot start", async () => {
  const layout = createLayout("/Users/alice");
  const checked = [];
  const bundled = "/Volumes/LarkBridge/runtime/bin/copilot";
  const raw = await prepareInteractiveConfig({
    layout,
    resolveAutoCopilots: async () => ["/opt/homebrew/bin/copilot"],
    bundledCopilotPath: bundled,
    configuredCopilotPath:
      "/Users/alice/Library/Application Support/LarkBridgeMac/app/runtime/bin/copilot",
    verifyCli: async (candidate) => {
      if (candidate !== bundled) {
        throw new InstallerError("EXECUTABLE_RUN_FAILED", "broken system CLI");
      }
      return true;
    },
    ask: async (prompt) =>
      prompt === "Feishu/Lark app ID: " ? "cli_unit_valid" : "n",
    askSecret: async () => "unit_secret_valid",
    preflightCopilotAuth: async (copilotPath) => {
      checked.push(copilotPath);
      return { authenticated: true, version: "1.0.129" };
    },
  });

  assert.deepEqual(checked, [bundled]);
  assert.equal(
    raw.copilotPath,
    "/Users/alice/Library/Application Support/LarkBridgeMac/app/runtime/bin/copilot",
  );
});

test("offline interactive install reports install and login guidance when no CLI is usable", async () => {
  const layout = createLayout("/Users/alice");
  const prompts = [];
  await assert.rejects(
    prepareInteractiveConfig({
      layout,
      resolveAutoCopilots: async () => [],
      bundledCopilotPath: "/Volumes/LarkBridge/runtime/bin/copilot",
      verifyCli: async () => {
        throw new InstallerError("EXECUTABLE_RUN_FAILED", "broken bundled CLI");
      },
      ask: async (prompt) => {
        prompts.push(prompt);
        return "";
      },
    }),
    (error) => {
      assert.equal(error.code, "COPILOT_NOT_FOUND");
      assert.match(error.message, /npm install -g @github\/copilot/u);
      assert.match(error.message, /README\.md/u);
      assert.match(error.message, /copilot login/u);
      return true;
    },
  );
  assert.deepEqual(prompts, []);
});

test("Copilot selection skips a broken system candidate before trying a usable one", async () => {
  const layout = createLayout("/Users/alice");
  const checked = [];
  const selected = await selectUsableCopilot(
    [
      {
        sourcePath: "/opt/homebrew/bin/copilot",
        runtimePath: "/opt/homebrew/bin/copilot",
        configuredPath: "/opt/homebrew/bin/copilot",
        explicit: false,
        fromBundle: false,
      },
      {
        sourcePath: "/Users/alice/.local/bin/copilot",
        runtimePath: "/Users/alice/.local/bin/copilot",
        configuredPath: "/Users/alice/.local/bin/copilot",
        explicit: false,
        fromBundle: false,
      },
      {
        sourcePath: "/Volumes/LarkBridge/runtime/bin/copilot",
        runtimePath:
          "/Users/alice/Library/Application Support/LarkBridgeMac/app/runtime/bin/copilot",
        configuredPath:
          "/Users/alice/Library/Application Support/LarkBridgeMac/app/runtime/bin/copilot",
        explicit: false,
        fromBundle: true,
      },
    ],
    {
      env: { PATH: "/opt/homebrew/bin:/Users/alice/.local/bin", HOME: "/Users/alice" },
      layout,
      pathImpl: layout.pathImpl,
      nodePath: "/usr/bin/node",
      verifyCli: async (candidate) => {
        checked.push(candidate);
        if (candidate === "/opt/homebrew/bin/copilot") {
          throw new InstallerError("EXECUTABLE_RUN_FAILED", "broken candidate");
        }
        return true;
      },
      preflightCopilotAuth: async (candidate) => {
        assert.equal(candidate, "/Users/alice/.local/bin/copilot");
        return { authenticated: true, version: "1.0.129" };
      },
    },
  );

  assert.deepEqual(checked, [
    "/opt/homebrew/bin/copilot",
    "/Users/alice/.local/bin/copilot",
  ]);
  assert.equal(selected.sourcePath, "/Users/alice/.local/bin/copilot");
  assert.equal(selected.configuredPath, "/Users/alice/.local/bin/copilot");
});
test("renderLaunchAgentPlist emits a private KeepAlive plist without secrets", () => {
  const secret = "OFFLINE_SENTINEL_SECRET_123";
  const plist = renderLaunchAgentPlist({
    label: "com.larkbridge.mac",
    nodePath: "/opt/homebrew/bin/node",
    entryPath: "/Users/a&b/Library/Application Support/LarkBridgeMac/app/src/index.js",
    configPath: "/Users/a&b/Library/Application Support/LarkBridgeMac/config.json",
    appDir: "/Users/a&b/Library/Application Support/LarkBridgeMac/app",
    homeDir: "/Users/a&b",
    pathEnv: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    stdoutLogPath: "/Users/a&b/Library/Logs/LarkBridgeMac/stdout.log",
    stderrLogPath: "/Users/a&b/Library/Logs/LarkBridgeMac/stderr.log",
  });
  assert.match(plist, /<string>com\.larkbridge\.mac<\/string>/u);
  assert.match(plist, /<string>--config<\/string>/u);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/u);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/u);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/u);
  assert.match(plist, /<key>Umask<\/key>\s*<integer>63<\/integer>/u);
  assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/u);
  assert.match(plist, /a&amp;b/u);
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>.*\/stdout\.log<\/string>/u);
  assert.match(plist, /<key>EnvironmentVariables<\/key>[\s\S]*<key>PATH<\/key>/u);
  assert.equal(plist.includes(secret), false);
  assert.equal(plist.includes("sudo"), false);
});

test("buildLaunchPath makes node and Copilot available and deduplicates entries", () => {
  const pathEnv = buildLaunchPath({
    env: { PATH: "/usr/bin:/custom/bin:/custom/bin" },
    nodePath: "/opt/homebrew/bin/node",
    copilotPath: "/Users/alice/.local/bin/copilot",
    pathImpl: createLayout("/Users/alice").pathImpl,
    homeDir: "/Users/alice",
  });
  const entries = pathEnv.split(":");
  assert.equal(entries[0], "/opt/homebrew/bin");
  assert.equal(entries[1], "/Users/alice/.local/bin");
  assert.ok(entries.includes("/usr/bin"));
  assert.ok(entries.includes("/custom/bin"));
  assert.equal(entries.filter((entry) => entry === "/custom/bin").length, 1);
});

test("child and npm environments use an allowlist and drop unrelated secrets", () => {
  const layout = createLayout("/Users/alice");
  const env = createChildEnv({
    env: {
      PATH: "/custom/bin",
      HOME: "/Users/alice",
      HTTPS_PROXY: "http://proxy.internal:8080",
      NODE_EXTRA_CA_CERTS: "/etc/company-ca.pem",
      APP_SECRET: "must-not-be-inherited",
      GITHUB_TOKEN: "must-not-be-inherited",
    },
    layout,
    nodePath: "/opt/homebrew/bin/node",
    copilotPath: "/Users/alice/.local/bin/copilot",
  });
  assert.equal(env.HOME, "/Users/alice");
  assert.equal(env.HTTPS_PROXY, "http://proxy.internal:8080");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/company-ca.pem");
  assert.equal("APP_SECRET" in env, false);
  assert.equal("GITHUB_TOKEN" in env, false);
  assert.match(env.PATH, /\/opt\/homebrew\/bin/u);
  assert.match(env.PATH, /\/Users\/alice\/\.local\/bin/u);
});

test("LaunchAgent service environment contains only the plist-visible allowlist", () => {
  const layout = createLayout("/Users/alice");
  const env = createServiceEnv({
    env: {
      PATH: "/custom/bin",
      USER: "alice",
      HTTPS_PROXY: "http://proxy.internal:8080",
      NODE_EXTRA_CA_CERTS: "/etc/company-ca.pem",
      APP_SECRET: "must-not-be-in-plist",
    },
    layout,
    nodePath: "/opt/homebrew/bin/node",
    copilotPath: "/Users/alice/.local/bin/copilot",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "HOME",
    "LANG",
    "LOGNAME",
    "PATH",
    "USER",
  ]);
  assert.equal("HTTPS_PROXY" in env, false);
  assert.equal("NODE_EXTRA_CA_CERTS" in env, false);
  assert.equal("APP_SECRET" in env, false);
});

test("Node.js lower bound is 22.12.0", () => {
  assert.equal(MIN_NODE_VERSION, "22.12.0");
  assert.doesNotThrow(() => assertNodeVersion("22.12.0"));
  assert.doesNotThrow(() => assertNodeVersion("24.19.0"));
  assert.throws(
    () => assertNodeVersion("22.11.9"),
    (error) => error.code === "NODE_VERSION",
  );
});

test("CLI parser accepts only documented modes and never treats secrets as flags", () => {
  assert.deepEqual(parseCliArgs([]), { command: "install" });
  assert.deepEqual(parseCliArgs(["reset"]), { command: "install", reset: true });
  assert.throws(() => parseCliArgs(["reset", "--config", "/tmp/config.json"]));
  assert.deepEqual(parseCliArgs(["--status"]), { command: "status" });
  assert.deepEqual(parseCliArgs(["--uninstall"]), {
    command: "uninstall",
    purge: false,
  });
  assert.deepEqual(parseCliArgs(["--purge", "--uninstall"]), {
    command: "uninstall",
    purge: true,
  });
  assert.deepEqual(parseCliArgs(["--config", "/tmp/config.json"]), {
    command: "install",
    configPath: "/tmp/config.json",
  });
  assert.throws(
    () => parseCliArgs(["--config", "relative.json"]),
    (error) => error.code === "CONFIG_ARGUMENT_INVALID",
  );
  const sentinel = "ARG_SENTINEL_SECRET_456";
  assert.throws(
    () => parseCliArgs(["--app-secret", sentinel]),
    (error) => {
      assert.equal(error.code, "ARGUMENT_INVALID");
      assert.equal(error.message.includes(sentinel), false);
      return true;
    },
  );
});

test("npm ci arguments disable scripts, dev dependencies, audit and funding traffic", () => {
  assert.deepEqual(NPM_CI_ARGS, [
    "ci",
    "--omit=dev",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
});

test("launchctl adapter uses the user gui domain without sudo", async () => {
  const calls = [];
  const launchctl = createLaunchctl({
    uid: 501,
    spawn(command, args) {
      calls.push({ command, args });
      return {
        status: 0,
        stdout: "state = running\npid = 4242\n",
        stderr: "",
      };
    },
  });
  assert.equal((await launchctl.inspect()).loaded, true);
  await launchctl.bootout();
  await launchctl.start("/Users/alice/Library/LaunchAgents/com.larkbridge.mac.plist");
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ["print", "gui/501/com.larkbridge.mac"],
      ["bootout", "gui/501/com.larkbridge.mac"],
      ["bootstrap", "gui/501", "/Users/alice/Library/LaunchAgents/com.larkbridge.mac.plist"],
      ["kickstart", "-k", "gui/501/com.larkbridge.mac"],
      ["print", "gui/501/com.larkbridge.mac"],
    ],
  );
  assert.equal(calls.every((call) => call.command === "/bin/launchctl"), true);
  assert.equal(calls.flatMap((call) => call.args).includes("sudo"), false);
});
