import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createLayout, InstallerError } from "../scripts/lib/common.js";
import {
  install,
  readInstallManifest,
  recoverInterruptedInstall,
  uninstall,
  verifyInstallManifest,
} from "../scripts/lib/installer.js";
import { collectStatus } from "../scripts/lib/status.js";
import { detectOfflinePackage } from "../scripts/lib/offline.js";
import { LARK_CLI_MARKER, LARK_CLI_MARKER_CONTENT } from "../scripts/lib/lark-cli.js";

const SECRET = "OFFLINE_SENTINEL_SECRET_7f31";
const AUTH_ERROR = "AUTH_ERROR_SENTINEL_2c8d";
const ROOT_PACKAGE = JSON.parse(
  await fsp.readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const RUNTIME_COMPAT_MODULES = [
  "attachment-context.js",
  "bridge-events.js",
  "bridge-menu.js",
  "bridge-state.js",
  "bridge.js",
  "copilot-core.js",
  "copilot-policy.js",
  "feishu-post.js",
  "feishu.js",
  "files.js",
  "lark-document.js",
  "group-collaboration.js",
  "group-session.js",
  "group-session-security.js",
  "memory.js",
  "owner-binding.js",
  "private-files.js",
  "session-browser.js",
  "session-cards.js",
  "session-integration.js",
  "usage.js",
];
const EXTRA_RUNTIME_MODULES = ["extra-runtime.js"];
const EXCLUDED_RUNTIME_MODULES = ["delivery.js", "copilot-tools.js"];

function bumpPatch(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function fakeLaunchctl() {
  const state = {
    loaded: false,
    failStart: false,
    calls: [],
  };
  return {
    state,
    async inspect() {
      state.calls.push(["inspect"]);
      return {
        loaded: state.loaded,
        stdout: state.loaded ? "state = running\npid = 4242\n" : "",
      };
    },
    async isLoaded() {
      state.calls.push(["isLoaded"]);
      return state.loaded;
    },
    async bootout() {
      state.calls.push(["bootout"]);
      state.loaded = false;
    },
    async start(plistPath) {
      state.calls.push(["start", plistPath]);
      if (state.failStart) {
        state.failStart = false;
        throw new InstallerError("LAUNCHCTL_TEST", "synthetic start failure");
      }
      state.loaded = true;
      return "state = running\npid = 4242\n";
    },
  };
}

async function verifyFixtureCopilot(fixture, executable, onAccepted = () => {}) {
  const [actual, fakeCopilot] = await Promise.all([
    fsp.realpath(executable).catch(() => null),
    fsp.realpath(fixture.fakeCopilot).catch(() => null),
  ]);
  if (!actual || actual !== fakeCopilot) {
    throw new InstallerError(
      "EXECUTABLE_RUN_FAILED",
      "host Copilot is disabled in lifecycle tests",
    );
  }
  onAccepted(executable);
  return true;
}

async function makeFixture(t) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-bridge-install-"));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const repo = path.join(base, "projects", "lark", "lark_bridge");
  const workspace = path.join(base, "workspace");
  await Promise.all([
    fsp.mkdir(home, { recursive: true }),
    fsp.mkdir(path.join(repo, "src"), { recursive: true }),
    fsp.mkdir(path.join(repo, "test"), { recursive: true }),
    fsp.mkdir(path.join(repo, "docs"), { recursive: true }),
    fsp.mkdir(path.join(repo, ".git"), { recursive: true }),
    fsp.mkdir(path.join(repo, "node_modules"), { recursive: true }),
    fsp.mkdir(workspace, { recursive: true }),
  ]);

  const fakeNpm = path.join(base, "npm");
  const fakeCopilot = path.join(base, "copilot");
  await fsp.writeFile(fakeNpm, "fixture npm launcher\n");
  await fsp.writeFile(fakeCopilot, "fixture copilot launcher\n");
  await fsp.chmod(fakeNpm, 0o700);
  await fsp.chmod(fakeCopilot, 0o700);

  const layout = createLayout(home);
  const rawConfig = {
    appId: "cli_unit_valid",
    appSecret: SECRET,
    allowedOpenIds: ["ou_owner"],
    workspace,
    copilotPath: fakeCopilot,
  };
  const fixture = {
    base,
    home,
    repo,
    workspace,
    layout,
    fakeNpm,
    fakeCopilot,
    rawConfig,
    npmCalls: 0,
    currentVersion: ROOT_PACKAGE.version,
    nextVersion: bumpPatch(ROOT_PACKAGE.version),
    offlineArch: null,
  };
  await writeSourceVersion(fixture, fixture.currentVersion, "v1", false);
  await fsp.writeFile(path.join(repo, "docs", "private-notes.txt"), "not runtime");
  await fsp.writeFile(path.join(repo, "test", "not-runtime.test.js"), "not runtime");
  await fsp.writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  await fsp.writeFile(path.join(repo, "config.json"), "{\"not\":\"runtime\"}\n");
  await fsp.writeFile(path.join(repo, "node_modules", "stale.js"), "not runtime");

  fixture.runNpm = async ({ npmPath, stageDir, env }) => {
    fixture.npmCalls += 1;
    assert.equal(path.resolve(npmPath), path.resolve(fakeNpm));
    assert.equal((await fsp.stat(env.TMPDIR)).isDirectory(), true);
    const before = await fsp.readdir(stageDir);
    assert.equal(before.includes("node_modules"), false);
    assert.equal(before.includes("docs"), false);
    assert.equal(before.includes(".git"), false);
    const dependencyDir = path.join(stageDir, "node_modules", "fixture-prod");
    await fsp.mkdir(dependencyDir, { recursive: true });
    await fsp.writeFile(path.join(dependencyDir, "index.js"), "export default 1;\n");
  };
  fixture.installOptions = (launchctl, overrides = {}) => ({
    repoRoot: repo,
    layout,
    configMode: { type: "object", raw: rawConfig },
    env: {
      PATH: path.dirname(process.execPath),
      HOME: home,
      NODE_EXTRA_CA_CERTS: "/install-only-ca.pem",
    },
    nodePath: process.execPath,
    npmPath: fakeNpm,
    copilotPath: fakeCopilot,
    verifyCli: (executable) => verifyFixtureCopilot(fixture, executable),
    preflightCopilotAuth: async () => true,
    runNpm: fixture.runNpm,
    launchctl,
    posixForbiddenWorkspaceRoots: [],
    uid: process.geteuid(),
    offlineHostArchitecture: fixture.offlineArch ?? undefined,
    now: () => "2026-12-22T00:00:00.000Z",
    ...overrides,
  });
  return fixture;
}

async function writeSourceVersion(fixture, version, marker, authFails) {
  await Promise.all([
    fsp.writeFile(
      path.join(fixture.repo, "package.json"),
      `${JSON.stringify(
        {
          name: "lark-bridge-mac-fixture",
          version,
          private: true,
          type: "module",
          dependencies: {},
        },
        null,
        2,
      )}\n`,
    ),
    fsp.writeFile(
      path.join(fixture.repo, "package-lock.json"),
      `${JSON.stringify({ name: "lark-bridge-mac-fixture", lockfileVersion: 3 }, null, 2)}\n`,
    ),
    fsp.writeFile(
      path.join(fixture.repo, "src", "index.js"),
      `export const marker = ${JSON.stringify(marker)};\n`,
    ),
    fsp.writeFile(
      path.join(fixture.repo, "src", "config.js"),
      "export const runtimeConfigModule = true;\n",
    ),
    fsp.writeFile(
      path.join(fixture.repo, "src", "copilot.js"),
      [
        "export async function checkCopilotAuth(copilotPath) {",
        "  if (!copilotPath) throw new Error('missing executable');",
        "  if (process.env.NODE_EXTRA_CA_CERTS === '/install-only-ca.pem') {",
        `    throw new Error(${JSON.stringify(AUTH_ERROR)});`,
        "  }",
        authFails
          ? `  throw new Error(${JSON.stringify(AUTH_ERROR)});`
          : "  return undefined;",
        "}",
        "",
      ].join("\n"),
    ),
    ...RUNTIME_COMPAT_MODULES.map((name) =>
      fsp.writeFile(
        path.join(fixture.repo, "src", name),
        `export const moduleName = ${JSON.stringify(name)};\n`,
      ),
    ),
    ...EXTRA_RUNTIME_MODULES.map((name) =>
      fsp.writeFile(
        path.join(fixture.repo, "src", name),
        `export const marker = ${JSON.stringify(`extra-${marker}`)};\n`,
      ),
    ),
    ...EXCLUDED_RUNTIME_MODULES.map((name) =>
      fsp.writeFile(
        path.join(fixture.repo, "src", name),
        "export const retired = true;\n",
      ),
    ),
    fsp.writeFile(
      path.join(fixture.repo, "prompt.md"),
      `# Synthetic bridge prompt (${marker})\n`,
    ),
  ]);
}

async function enableOfflineBundle(
  fixture,
  {
    arch = "arm64",
    version = fixture.currentVersion,
    omit = [],
  } = {},
) {
  const repo = fixture.repo;
  await fsp.rm(path.join(repo, "node_modules"), {
    recursive: true,
    force: true,
  });
  await Promise.all([
    fsp.mkdir(path.join(repo, "runtime", "bin"), { recursive: true }),
    fsp.mkdir(path.join(repo, "node_modules", "@microsoft", "copilot-sdk"), {
      recursive: true,
    }),
    fsp.mkdir(path.join(repo, "node_modules", "@larksuiteoapi", "node-sdk"), {
      recursive: true,
    }),
    fsp.mkdir(path.join(repo, "scripts", "lib"), { recursive: true }),
  ]);
  await Promise.all([
    fsp.writeFile(path.join(repo, "runtime", "bin", "node"), "fixture node\n"),
    fsp.writeFile(
      path.join(repo, "node_modules", "@microsoft", "copilot-sdk", "index.js"),
      "export default true;\n",
    ),
    fsp.writeFile(
      path.join(repo, "node_modules", "@larksuiteoapi", "node-sdk", "index.js"),
      "export default true;\n",
    ),
    fsp.writeFile(
      path.join(repo, "scripts", "install-mac.sh"),
      "#!/bin/sh\nexit 0\n",
    ),
    fsp.writeFile(path.join(repo, "scripts", "install.js"), "export {};\n"),
    ...[
      "close-terminal-tab.applescript",
      "common.js",
      "copilot-preflight.js",
      "installer.js",
      "lark-cli.js",
      "offline.js",
      "plist.js",
      "select-node.sh",
      "status.js",
      "terminal-launcher.js",
    ].map((name) =>
      fsp.writeFile(path.join(repo, "scripts", "lib", name), "fixture\n"),
    ),
    fsp.writeFile(path.join(repo, "scripts", "status-mac.sh"), "#!/bin/sh\n"),
    fsp.writeFile(
      path.join(repo, "scripts", "uninstall-mac.sh"),
      "#!/bin/sh\n",
    ),
    fsp.writeFile(
      path.join(repo, "offline-manifest.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          version,
          arch,
          platform: "darwin",
          rootDirectory: "LarkBridge",
          node: {
            version: "26.15.1",
            path: "runtime/bin/node",
            mode: "0755",
          },
        },
        null,
        2,
      )}\n`,
    ),
  ]);
  await fsp.chmod(path.join(repo, "runtime", "bin", "node"), 0o755);
  for (const relativePath of omit) {
    await fsp.rm(path.join(repo, ...relativePath.split("/")), {
      recursive: true,
      force: true,
    });
  }
  fixture.offlineArch = arch;
}

async function writePrivateStateFiles(stateDirectory, entries) {
  await fsp.mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await fsp.chmod(stateDirectory, 0o700);
  for (const [filePath, contents] of entries) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await fsp.chmod(path.dirname(filePath), 0o700);
    await fsp.writeFile(filePath, contents, { mode: 0o600 });
    await fsp.chmod(filePath, 0o600);
  }
}

test("install copies only runtime files, checks auth in staging, updates, reports safe status and stays standalone", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();

  const first = await install(fixture.installOptions(launchctl));
  assert.deepEqual(first, {
    version: fixture.currentVersion,
    configUpdated: true,
    serverRestarted: true,
  });
  assert.equal(fixture.npmCalls, 1);
  assert.equal(launchctl.state.loaded, true);

  const appEntries = (await fsp.readdir(fixture.layout.appDir)).sort();
  assert.deepEqual(appEntries, [
    "install-manifest.json",
    "node_modules",
    "package-lock.json",
    "package.json",
    "prompt.md",
    "src",
  ]);
  const srcEntries = (await fsp.readdir(path.join(fixture.layout.appDir, "src"))).sort();
  assert.deepEqual(
    srcEntries,
    [
      "config.js",
      "copilot.js",
      "index.js",
      ...RUNTIME_COMPAT_MODULES,
      ...EXTRA_RUNTIME_MODULES,
    ].sort(),
  );
  for (const excluded of EXCLUDED_RUNTIME_MODULES) {
    assert.equal(srcEntries.includes(excluded), false);
  }
  assert.equal(
    await fsp.readFile(path.join(fixture.layout.appDir, "prompt.md"), "utf8"),
    "# Synthetic bridge prompt (v1)\n",
  );
  const manifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(manifest.version, fixture.currentVersion);
  assert.equal(manifest.installMode, "online");
  assert.equal(await verifyInstallManifest(fixture.layout.appDir, manifest), true);

  const configBytes = await fsp.readFile(fixture.layout.configPath);
  const savedConfig = JSON.parse(configBytes.toString("utf8"));
  assert.equal(savedConfig.appSecret, SECRET);
  assert.deepEqual(savedConfig.allowedOpenIds, ["ou_owner"]);
  assert.equal(savedConfig.workspaceEnabled, true);
  assert.equal(savedConfig.workspace, await fsp.realpath(fixture.workspace));
  const filesRoot = path.join(fixture.workspace, "lark_file");
  const filesRootStats = await fsp.stat(filesRoot);
  assert.equal(filesRootStats.isDirectory(), true);
  assert.equal(filesRootStats.mode & 0o777, 0o700);
  assert.deepEqual(await fsp.readdir(filesRoot), []);
  const plist = await fsp.readFile(fixture.layout.plistPath, "utf8");
  assert.match(plist, /<string>com\.larkbridge\.mac<\/string>/u);
  assert.equal(plist.includes(SECRET), false);
  assert.equal(plist.includes("cli_unit_valid"), false);
  assert.equal(plist.includes("ou_owner"), false);
  assert.equal(plist.includes(fixture.workspace), false);

  const preservedState = new Map([
    [path.join(fixture.layout.stateDir, "bindings", "cli_unit_valid.json"), "{\"bound\":true}\n"],
    [path.join(fixture.layout.stateDir, "memory", "cli_unit_valid.md"), "# memory\n"],
    [path.join(fixture.layout.stateDir, "sessions", "cli_unit_valid.json"), "{\"session\":true}\n"],
  ]);
  await writePrivateStateFiles(fixture.layout.stateDir, preservedState);

  await writeSourceVersion(fixture, fixture.nextVersion, "v2", false);
  const updated = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "preserve" },
    }),
  );
  assert.deepEqual(updated, {
    version: fixture.nextVersion,
    configUpdated: false,
    serverRestarted: true,
  });
  assert.deepEqual(await fsp.readFile(fixture.layout.configPath), configBytes);
  assert.match(
    await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js"), "utf8"),
    /v2/u,
  );
  assert.equal(
    await fsp.readFile(path.join(fixture.layout.appDir, "prompt.md"), "utf8"),
    "# Synthetic bridge prompt (v2)\n",
  );
  assert.match(
    await fsp.readFile(
      path.join(fixture.layout.appDir, "src", "extra-runtime.js"),
      "utf8",
    ),
    /extra-v2/u,
  );
  for (const [filePath, contents] of preservedState) {
    assert.equal(await fsp.readFile(filePath, "utf8"), contents);
  }
  assert.equal(launchctl.state.calls.filter((call) => call[0] === "bootout").length, 1);
  assert.equal(launchctl.state.calls.filter((call) => call[0] === "start").length, 2);

  await fsp.rm(fixture.repo, { recursive: true, force: true });
  const installedManifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(
    await verifyInstallManifest(fixture.layout.appDir, installedManifest),
    true,
  );
  const copilotModule = await import(
    `${pathToFileURL(path.join(fixture.layout.appDir, "src", "copilot.js")).href}?standalone=1`
  );
  await copilotModule.checkCopilotAuth(fixture.fakeCopilot);

  const statusOptions = {
    layout: fixture.layout,
    repoRoot: fixture.repo,
    env: { PATH: path.dirname(process.execPath), HOME: fixture.home },
    launchctl,
    posixForbiddenWorkspaceRoots: [],
    uid: process.geteuid(),
    countInstances: () => 1,
    readCopilotVersion: async () => "1.2.3",
  };
  const missingRuntime = await collectStatus(statusOptions);
  assert.equal(missingRuntime.status, "degraded");
  assert.equal(missingRuntime.exitCode, 2);
  assert.equal(missingRuntime.runtimeState, "missing");
  assert.equal(missingRuntime.runtime.connected, null);

  await fsp.mkdir(fixture.layout.stateDir, { recursive: true, mode: 0o700 });
  const statusFile = path.join(fixture.layout.stateDir, "status.json");
  await fsp.writeFile(
    statusFile,
    JSON.stringify({
      connected: true,
      updatedAt: "2026-12-22T00:00:00.000Z",
      reconnectCount: 2,
      pendingCount: 0,
      failedCount: 0,
      deliveryUncertainCount: 0,
      lastErrorCategory: "none",
      ignoredSecretField: SECRET,
    }),
    { mode: 0o600 },
  );
  const status = await collectStatus(statusOptions);
  assert.equal(status.status, "healthy");
  assert.equal(status.exitCode, 0);
  assert.equal(status.version, fixture.nextVersion);
  assert.equal(status.installMode, "online");
  assert.equal(status.runtimeState, "valid");
  assert.equal(status.runtime.updatedAt, "2026-12-22T00:00:00.000Z");
  assert.equal(status.runtime.connected, true);
  assert.equal(status.copilotLoginOk, true);
  const statusText = JSON.stringify(status);
  for (const forbidden of [
    SECRET,
    "cli_unit_valid",
    "ou_owner",
    fixture.workspace,
    fixture.fakeCopilot,
    fixture.repo,
  ]) {
    assert.equal(statusText.includes(forbidden), false);
  }

  await fsp.writeFile(
    statusFile,
    JSON.stringify({
      connected: false,
      updatedAt: "2026-12-22T00:00:05.000Z",
      reconnectCount: 3,
      pendingCount: 1,
    }),
  );
  const latest = await collectStatus(statusOptions);
  assert.equal(latest.status, "degraded");
  assert.equal(latest.exitCode, 2);
  assert.equal(latest.runtimeState, "valid");
  assert.equal(latest.runtime.connected, false);
  assert.equal(latest.runtime.updatedAt, "2026-12-22T00:00:05.000Z");
  assert.equal(latest.runtime.reconnectCount, 3);
  assert.equal(latest.runtime.pendingCount, 1);

  await fsp.writeFile(statusFile, '{"connected":true', "utf8");
  const invalidRuntime = await collectStatus(statusOptions);
  assert.equal(invalidRuntime.status, "degraded");
  assert.equal(invalidRuntime.runtimeState, "invalid");
  assert.equal(invalidRuntime.runtime.connected, null);

  await fsp.writeFile(
    statusFile,
    JSON.stringify({
      connected: true,
      reconnectCount: 3,
      pendingCount: 0,
      failedCount: 0,
    }),
  );
  const withoutExplicitTimestamp = await collectStatus(statusOptions);
  assert.equal(withoutExplicitTimestamp.runtimeState, "valid");
  assert.equal(withoutExplicitTimestamp.runtime.connected, true);
  assert.match(
    withoutExplicitTimestamp.runtime.updatedAt,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,
  );
  const degraded = await collectStatus({
    ...statusOptions,
    countInstances: () => 2,
  });
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.exitCode, 2);
  assert.equal(degraded.multipleInstances, true);
  assert.equal(degraded.runtimeState, "valid");
  assert.equal(degraded.runtime.connected, true);
});

test("fresh installs accept omitted or empty allowedOpenIds without selecting an owner", async (t) => {
  const cases = [
    { label: "omitted", allowedOpenIds: undefined, viaFile: true },
    { label: "empty", allowedOpenIds: [], viaFile: false },
  ];

  for (const testCase of cases) {
    const fixture = await makeFixture(t);
    const launchctl = fakeLaunchctl();
    const raw = {
      appId: fixture.rawConfig.appId,
      appSecret: fixture.rawConfig.appSecret,
      workspace: fixture.rawConfig.workspace,
      copilotPath: fixture.rawConfig.copilotPath,
    };
    if (testCase.allowedOpenIds !== undefined) {
      raw.allowedOpenIds = testCase.allowedOpenIds;
    }

    let configMode = { type: "object", raw };
    if (testCase.viaFile) {
      const sourceConfigPath = path.join(
        fixture.base,
        `fresh-config-${testCase.label}.json`,
      );
      await fsp.writeFile(
        sourceConfigPath,
        `${JSON.stringify(raw, null, 2)}\n`,
        { mode: 0o600 },
      );
      configMode = { type: "file", path: sourceConfigPath };
    }

    const result = await install(
      fixture.installOptions(launchctl, { configMode }),
    );
    assert.equal(result.configUpdated, true);
    assert.equal(result.serverRestarted, true);

    const saved = JSON.parse(
      await fsp.readFile(fixture.layout.configPath, "utf8"),
    );
    assert.equal(saved.appId, fixture.rawConfig.appId);
    assert.equal(saved.appSecret, SECRET);
    assert.equal(
      Object.prototype.hasOwnProperty.call(saved, "allowedOpenIds"),
      false,
    );
    assert.equal(launchctl.state.loaded, true);
  }
});

test("offline install copies bundled Node and dependencies and records an external Copilot", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const checkedCopilotPaths = [];
  await enableOfflineBundle(fixture);
  const raw = {
    appId: fixture.rawConfig.appId,
    appSecret: fixture.rawConfig.appSecret,
    workspace: fixture.rawConfig.workspace,
  };
  const installEnv = {
    PATH: `${fixture.base}${path.delimiter}${path.dirname(process.execPath)}`,
    HOME: fixture.home,
  };

  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "object", raw },
      copilotPath: undefined,
      env: installEnv,
      verifyCli: (executable) =>
        verifyFixtureCopilot(fixture, executable, (accepted) => {
          checkedCopilotPaths.push(accepted);
        }),
    }),
  );

  assert.deepEqual(result, {
    version: fixture.currentVersion,
    configUpdated: true,
    serverRestarted: true,
  });
  assert.equal(fixture.npmCalls, 0);
  assert.equal(checkedCopilotPaths.length, 1);
  assert.equal(
    await fsp.realpath(checkedCopilotPaths[0]),
    await fsp.realpath(fixture.fakeCopilot),
  );

  const manifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(manifest.version, fixture.currentVersion);
  assert.equal(manifest.installMode, "offline");
  assert.equal(
    manifest.nodePath,
    path.join(fixture.layout.appDir, "runtime", "bin", "node"),
  );
  assert.equal(
    await fsp.realpath(manifest.copilotPath),
    await fsp.realpath(fixture.fakeCopilot),
  );
  assert.equal(await verifyInstallManifest(fixture.layout.appDir, manifest), true);
  for (const relativePath of [
    "prompt.md",
    "runtime/bin/node",
    "node_modules/@microsoft/copilot-sdk/index.js",
    "node_modules/@larksuiteoapi/node-sdk/index.js",
    "src/memory.js",
    "src/owner-binding.js",
    "src/session-integration.js",
  ]) {
    assert.equal(
      (await fsp.stat(path.join(fixture.layout.appDir, relativePath))).isFile(),
      true,
    );
  }
  await assert.rejects(
    fsp.lstat(path.join(fixture.layout.appDir, "runtime", "bin", "copilot")),
  );

  const config = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(config.copilotPath, manifest.copilotPath);
  assert.equal(
    Object.prototype.hasOwnProperty.call(config, "allowedOpenIds"),
    false,
  );
  const plist = await fsp.readFile(fixture.layout.plistPath, "utf8");
  assert.match(plist, new RegExp(manifest.nodePath.replaceAll("\\", "\\\\"), "u"));
  assert.equal(plist.includes(fixture.repo), false);

  await fsp.rm(fixture.repo, { recursive: true, force: true });
  assert.equal(await verifyInstallManifest(fixture.layout.appDir, manifest), true);
  const status = await collectStatus({
    layout: fixture.layout,
    repoRoot: fixture.repo,
    env: installEnv,
    launchctl,
    posixForbiddenWorkspaceRoots: [],
    uid: process.geteuid(),
    countInstances: () => 1,
    checkInstalledCopilot: async () => true,
    readCopilotVersion: async () => "1.0.129",
  });
  assert.equal(status.version, fixture.currentVersion);
  assert.equal(status.installMode, "offline");
  assert.equal(status.configValid, true);
  assert.equal(status.nodeOk, true);
  assert.equal(status.copilotOk, true);
});

test("status ignores legacy managed Copilot paths and resolves an external CLI", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await enableOfflineBundle(fixture);
  await install(fixture.installOptions(launchctl));

  const managedCopilotPath = path.join(
    fixture.layout.appDir,
    "runtime",
    "bin",
    "copilot",
  );
  const config = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  config.copilotPath = managedCopilotPath;
  await fsp.writeFile(
    fixture.layout.configPath,
    `${JSON.stringify(config, null, 2)}\n`,
  );
  const manifest = await readInstallManifest(fixture.layout.appDir);
  manifest.copilotPath = managedCopilotPath;
  await fsp.writeFile(
    path.join(fixture.layout.appDir, "install-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  let probedCopilotPath = null;
  const status = await collectStatus({
    layout: fixture.layout,
    env: {
      PATH: `${fixture.base}${path.delimiter}${path.dirname(process.execPath)}`,
      HOME: fixture.home,
    },
    launchctl,
    posixForbiddenWorkspaceRoots: [],
    uid: process.geteuid(),
    countInstances: () => 1,
    checkInstalledCopilot: async (_layout, copilotPath) => {
      probedCopilotPath = copilotPath;
      return true;
    },
    readCopilotVersion: async () => "1.0.129",
  });

  assert.equal(status.copilotOk, true);
  assert.equal(status.copilotLoginOk, true);
  assert.equal(
    await fsp.realpath(probedCopilotPath),
    await fsp.realpath(fixture.fakeCopilot),
  );
});

test("offline install rejects wrong architecture and incomplete bundles before changing the install", async (t) => {
  const cases = [
    {
      label: "wrong architecture",
      setup: async (fixture) =>
        enableOfflineBundle(fixture, { arch: "x64" }),
      overrides: { offlineHostArchitecture: "arm64" },
      code: "OFFLINE_ARCH_MISMATCH",
    },
    {
      label: "missing manifest",
      setup: async (fixture) =>
        enableOfflineBundle(fixture, { omit: ["offline-manifest.json"] }),
      code: "OFFLINE_MANIFEST_MISSING",
    },
    {
      label: "missing required runtime module",
      setup: async (fixture) =>
        enableOfflineBundle(fixture, { omit: ["src/memory.js"] }),
      code: "OFFLINE_BUNDLE_INCOMPLETE",
    },
    {
      label: "missing production dependency",
      setup: async (fixture) =>
        enableOfflineBundle(fixture, {
          omit: ["node_modules/@larksuiteoapi/node-sdk"],
        }),
      code: "OFFLINE_BUNDLE_INCOMPLETE",
    },
  ];

  for (const testCase of cases) {
    const fixture = await makeFixture(t);
    const launchctl = fakeLaunchctl();
    await testCase.setup(fixture);
    await assert.rejects(
      install(
        fixture.installOptions(launchctl, {
          configMode: {
            type: "object",
            raw: {
              appId: fixture.rawConfig.appId,
              appSecret: fixture.rawConfig.appSecret,
              workspace: fixture.rawConfig.workspace,
            },
          },
          ...testCase.overrides,
        }),
      ),
      (error) => {
        assert.equal(error.code, testCase.code, testCase.label);
        return true;
      },
    );
    assert.equal(fixture.npmCalls, 0);
    assert.equal(launchctl.state.calls.length, 0);
    await assert.rejects(fsp.lstat(fixture.layout.appDir));
    await assert.rejects(fsp.lstat(fixture.layout.configPath));
  }
});

test("offline CLI rejects a bundled Node process slice that differs from the manifest", async (t) => {
  const fixture = await makeFixture(t);
  await enableOfflineBundle(fixture, { arch: "arm64" });
  await assert.rejects(
    detectOfflinePackage(fixture.repo, {
      hostArchitecture: "arm64",
      processExecutable: path.join(fixture.repo, "runtime", "bin", "node"),
      processArchitecture: "x64",
      requireBundledNode: true,
    }),
    (error) => error.code === "OFFLINE_ARCH_MISMATCH",
  );
});

test("offline upgrade preserves config, owner binding, memory and sessions", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await install(fixture.installOptions(launchctl));
  const beforeConfig = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  const preservedState = new Map([
    [
      path.join(
        fixture.layout.stateDir,
        "owner-bindings",
        "app-hash",
        "binding.json",
      ),
      "{\"bound\":true}\n",
    ],
    [
      path.join(fixture.layout.stateDir, "memory", "memory-app-hash.md"),
      "# 用户记忆\n",
    ],
    [
      path.join(fixture.layout.stateDir, "bridge-state", "session-app-hash.json"),
      "{\"session\":true}\n",
    ],
  ]);
  await writePrivateStateFiles(fixture.layout.stateDir, preservedState);

  await writeSourceVersion(fixture, fixture.nextVersion, "v2", false);
  await enableOfflineBundle(fixture, { version: fixture.nextVersion });
  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "preserve" },
    }),
  );

  assert.equal(result.version, fixture.nextVersion);
  assert.equal(result.configUpdated, false);
  assert.equal(fixture.npmCalls, 1);
  const afterConfig = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(afterConfig.appId, beforeConfig.appId);
  assert.equal(afterConfig.appSecret, beforeConfig.appSecret);
  assert.deepEqual(afterConfig.allowedOpenIds, beforeConfig.allowedOpenIds);
  assert.equal(afterConfig.workspace, beforeConfig.workspace);
  assert.equal(afterConfig.workspaceEnabled, beforeConfig.workspaceEnabled);
  assert.equal(afterConfig.copilotPath, fixture.fakeCopilot);
  for (const [filePath, contents] of preservedState) {
    assert.equal(await fsp.readFile(filePath, "utf8"), contents);
  }

  const manifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(manifest.version, fixture.nextVersion);
  assert.equal(manifest.installMode, "offline");
  assert.equal(
    await fsp.realpath(manifest.copilotPath),
    await fsp.realpath(fixture.fakeCopilot),
  );
  assert.equal(await verifyInstallManifest(fixture.layout.appDir, manifest), true);
  const plist = await fsp.readFile(fixture.layout.plistPath, "utf8");
  assert.match(plist, /app\/runtime\/bin\/node/u);
  assert.equal(plist.includes(fixture.repo), false);

  const offlineConfigBytes = await fsp.readFile(fixture.layout.configPath);
  const thirdVersion = bumpPatch(fixture.nextVersion);
  await writeSourceVersion(fixture, thirdVersion, "v3", false);
  await enableOfflineBundle(fixture, { version: thirdVersion });
  const secondOfflineUpgrade = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "preserve" },
    }),
  );
  assert.equal(secondOfflineUpgrade.version, thirdVersion);
  assert.equal(secondOfflineUpgrade.configUpdated, false);
  assert.deepEqual(
    await fsp.readFile(fixture.layout.configPath),
    offlineConfigBytes,
  );
  for (const [filePath, contents] of preservedState) {
    assert.equal(await fsp.readFile(filePath, "utf8"), contents);
  }
});

test("offline upgrade replaces a managed bundled path with a usable system Copilot", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await install(fixture.installOptions(launchctl));

  await writeSourceVersion(fixture, fixture.nextVersion, "v2", false);
  await enableOfflineBundle(fixture, { version: fixture.nextVersion });
  const persisted = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  persisted.copilotPath = path.join(
    fixture.layout.appDir,
    "runtime",
    "bin",
    "copilot",
  );
  await fsp.writeFile(fixture.layout.configPath, `${JSON.stringify(persisted, null, 2)}\n`, {
    mode: 0o600,
  });

  const systemBin = path.join(fixture.base, "system-bin");
  const systemCopilot = path.join(systemBin, "copilot");
  await fsp.mkdir(systemBin, { recursive: true });
  await fsp.writeFile(systemCopilot, "synthetic system copilot\n", { mode: 0o700 });
  const checked = [];
  launchctl.state.calls.length = 0;
  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "preserve" },
      copilotPath: undefined,
      env: {
        PATH: `${systemBin}${path.delimiter}${path.dirname(process.execPath)}`,
        HOME: fixture.home,
      },
      verifyCli: async (executable) => {
        checked.push(executable);
        return true;
      },
    }),
  );

  assert.equal(result.configUpdated, true);
  assert.equal(fixture.npmCalls, 1);
  assert.equal(checked.length, 1);
  assert.equal(await fsp.realpath(checked[0]), await fsp.realpath(systemCopilot));
  const installed = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(
    await fsp.realpath(installed.copilotPath),
    await fsp.realpath(systemCopilot),
  );
  const manifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(
    await fsp.realpath(manifest.copilotPath),
    await fsp.realpath(systemCopilot),
  );
  const plist = await fsp.readFile(fixture.layout.plistPath, "utf8");
  assert.match(plist, new RegExp(systemBin.replaceAll("\\", "\\\\"), "u"));
});

test("offline install respects an explicit external Copilot over a usable system CLI", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await enableOfflineBundle(fixture);

  const systemBin = path.join(fixture.base, "system-bin");
  await fsp.mkdir(systemBin, { recursive: true });
  await fsp.writeFile(path.join(systemBin, "copilot"), "system copilot\n", {
    mode: 0o700,
  });
  const explicitCopilot = path.join(fixture.base, "explicit-copilot");
  await fsp.writeFile(explicitCopilot, "explicit copilot\n", { mode: 0o700 });
  const checked = [];
  await install(
    fixture.installOptions(launchctl, {
      configMode: {
        type: "object",
        raw: {
          appId: fixture.rawConfig.appId,
          appSecret: fixture.rawConfig.appSecret,
          workspace: fixture.rawConfig.workspace,
          copilotPath: explicitCopilot,
        },
      },
      copilotPath: undefined,
      env: {
        PATH: `${systemBin}${path.delimiter}${path.dirname(process.execPath)}`,
        HOME: fixture.home,
      },
      verifyCli: async (executable) => {
        checked.push(executable);
        return true;
      },
    }),
  );

  assert.equal(checked.length, 1);
  assert.equal(await fsp.realpath(checked[0]), await fsp.realpath(explicitCopilot));
  const installed = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(installed.copilotPath, explicitCopilot);
});

test("offline upgrade with no usable CLI fails before stopping the live service", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await install(fixture.installOptions(launchctl));

  const oldPlist = await fsp.readFile(fixture.layout.plistPath);
  const oldIndex = await fsp.readFile(
    path.join(fixture.layout.appDir, "src", "index.js"),
  );
  await writeSourceVersion(fixture, fixture.nextVersion, "v2", false);
  await enableOfflineBundle(fixture, { version: fixture.nextVersion });
  const persisted = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  persisted.copilotPath = path.join(
    fixture.layout.appDir,
    "runtime",
    "bin",
    "copilot",
  );
  await fsp.writeFile(fixture.layout.configPath, `${JSON.stringify(persisted, null, 2)}\n`, {
    mode: 0o600,
  });
  const oldConfig = await fsp.readFile(fixture.layout.configPath);
  launchctl.state.calls.length = 0;

  await assert.rejects(
    install(
      fixture.installOptions(launchctl, {
        configMode: { type: "preserve" },
        copilotPath: undefined,
        env: {
          PATH: path.dirname(process.execPath),
          HOME: fixture.home,
        },
        verifyCli: async () => {
          throw new InstallerError("EXECUTABLE_RUN_FAILED", "unusable Copilot");
        },
      }),
    ),
    (error) => {
      assert.equal(error.code, "COPILOT_NOT_FOUND");
      assert.match(error.message, /npm install -g @github\/copilot/u);
      assert.equal(error.message.includes("README.md"), false);
      assert.equal(error.message.includes("copilot login"), false);
      assert.equal(error.message.includes("sudo"), false);
      return true;
    },
  );

  assert.deepEqual(launchctl.state.calls, []);
  assert.equal(fixture.npmCalls, 1);
  assert.deepEqual(await fsp.readFile(fixture.layout.configPath), oldConfig);
  assert.deepEqual(await fsp.readFile(fixture.layout.plistPath), oldPlist);
  assert.deepEqual(
    await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js")),
    oldIndex,
  );
});
test("online upgrade replaces a legacy managed Copilot path and keeps online install working", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await enableOfflineBundle(fixture);
  await install(fixture.installOptions(launchctl));

  const persisted = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  persisted.copilotPath = path.join(
    fixture.layout.appDir,
    "runtime",
    "bin",
    "copilot",
  );
  await fsp.writeFile(
    fixture.layout.configPath,
    `${JSON.stringify(persisted, null, 2)}\n`,
    { mode: 0o600 },
  );

  await writeSourceVersion(fixture, fixture.nextVersion, "v2", false);
  await fsp.rm(path.join(fixture.repo, "offline-manifest.json"));
  await fsp.rm(path.join(fixture.repo, "runtime"), {
    recursive: true,
    force: true,
  });
  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "preserve" },
      copilotPath: undefined,
      env: {
        PATH: `${fixture.base}${path.delimiter}${path.dirname(process.execPath)}`,
        HOME: fixture.home,
      },
    }),
  );

  assert.equal(result.version, fixture.nextVersion);
  assert.equal(result.configUpdated, true);
  assert.equal(fixture.npmCalls, 1);
  const installed = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(
    await fsp.realpath(installed.copilotPath),
    await fsp.realpath(fixture.fakeCopilot),
  );
  const manifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(manifest.installMode, "online");
  await assert.rejects(fsp.lstat(path.join(fixture.layout.appDir, "runtime")));
});

test("failed launch start rolls back app, config and plist; failed auth never touches the live install", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await install(fixture.installOptions(launchctl));

  const oldConfig = await fsp.readFile(fixture.layout.configPath);
  const oldPlist = await fsp.readFile(fixture.layout.plistPath);
  const oldIndex = await fsp.readFile(
    path.join(fixture.layout.appDir, "src", "index.js"),
  );

  await writeSourceVersion(fixture, fixture.nextVersion, "v2", false);
  launchctl.state.failStart = true;
  await assert.rejects(
    install(
      fixture.installOptions(launchctl, {
        configMode: { type: "preserve" },
      }),
    ),
    (error) => {
      assert.equal(error.name, "InstallerError");
      assert.equal(error.code, "LAUNCHCTL_TEST");
      return true;
    },
  );
  assert.equal(launchctl.state.loaded, true);
  assert.deepEqual(await fsp.readFile(fixture.layout.configPath), oldConfig);
  assert.deepEqual(await fsp.readFile(fixture.layout.plistPath), oldPlist);
  assert.deepEqual(
    await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js")),
    oldIndex,
  );
  assert.equal(
    (await readInstallManifest(fixture.layout.appDir)).version,
    fixture.currentVersion,
  );
  const leftovers = (await fsp.readdir(fixture.layout.appSupportDir)).filter(
    (name) => name.startsWith(".backup-") || name.startsWith(".install-"),
  );
  assert.deepEqual(leftovers, []);

  const callsBeforeAuthFailure = launchctl.state.calls.length;
  await writeSourceVersion(fixture, bumpPatch(fixture.nextVersion), "v3", true);
  await assert.rejects(
    install(
      fixture.installOptions(launchctl, {
        configMode: { type: "preserve" },
      }),
    ),
    (error) => {
      assert.equal(error.code, "COPILOT_AUTH_FAILED");
      assert.equal(error.message.includes(AUTH_ERROR), false);
      return true;
    },
  );
  assert.equal(launchctl.state.calls.length, callsBeforeAuthFailure);
  assert.deepEqual(await fsp.readFile(fixture.layout.configPath), oldConfig);
  assert.deepEqual(await fsp.readFile(fixture.layout.plistPath), oldPlist);
  assert.deepEqual(
    await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js")),
    oldIndex,
  );
});

test("uninstall keeps user data by default; purge removes bridge-owned files but never the workspace", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await install(fixture.installOptions(launchctl));
  await fsp.mkdir(path.join(fixture.layout.stateDir, "nested"), { recursive: true });
  await fsp.writeFile(path.join(fixture.layout.stateDir, "nested", "queue.json"), "{}");
  const preservedState = new Map([
    [path.join(fixture.layout.stateDir, "bindings", "cli_unit_valid.json"), "{\"bound\":true}\n"],
    [path.join(fixture.layout.stateDir, "memory", "cli_unit_valid.md"), "# memory\n"],
    [path.join(fixture.layout.stateDir, "sessions", "cli_unit_valid.json"), "{\"session\":true}\n"],
  ]);
  await writePrivateStateFiles(fixture.layout.stateDir, preservedState);
  await fsp.mkdir(fixture.layout.runtimeDir, { recursive: true });
  await fsp.writeFile(path.join(fixture.layout.runtimeDir, "lock"), "1");
  const managedCli = path.join(fixture.layout.appSupportDir, "lark-cli");
  await fsp.mkdir(managedCli, { mode: 0o700 });
  await fsp.writeFile(path.join(managedCli, LARK_CLI_MARKER), LARK_CLI_MARKER_CONTENT);
  const userFile = path.join(fixture.workspace, "user-data.txt");
  await fsp.writeFile(userFile, "keep this");

  const normal = await uninstall({ layout: fixture.layout, launchctl });
  assert.deepEqual(normal, { uninstalled: true, purged: false });
  assert.equal(launchctl.state.loaded, false);
  await assert.rejects(fsp.lstat(fixture.layout.appDir));
  await assert.rejects(fsp.lstat(fixture.layout.plistPath));
  assert.equal((await fsp.stat(fixture.layout.configPath)).isFile(), true);
  assert.equal((await fsp.stat(fixture.layout.stateDir)).isDirectory(), true);
  assert.equal((await fsp.stat(fixture.layout.runtimeDir)).isDirectory(), true);
  assert.equal((await fsp.stat(managedCli)).isDirectory(), true);
  assert.equal((await fsp.stat(fixture.layout.logsDir)).isDirectory(), true);
  assert.equal(await fsp.readFile(userFile, "utf8"), "keep this");
  for (const [filePath, contents] of preservedState) {
    assert.equal(await fsp.readFile(filePath, "utf8"), contents);
  }

  const purged = await uninstall({
    layout: fixture.layout,
    launchctl,
    purge: true,
  });
  assert.deepEqual(purged, { uninstalled: true, purged: true });
  await assert.rejects(fsp.lstat(fixture.layout.configPath));
  await assert.rejects(fsp.lstat(fixture.layout.stateDir));
  await assert.rejects(fsp.lstat(fixture.layout.runtimeDir));
  await assert.rejects(fsp.lstat(managedCli));
  await assert.rejects(fsp.lstat(fixture.layout.logsDir));
  assert.equal(await fsp.readFile(userFile, "utf8"), "keep this");
  await assert.rejects(fsp.lstat(fixture.layout.appSupportDir));
});

test("status reports not_installed with a distinct exit code", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const status = await collectStatus({
    layout: fixture.layout,
    launchctl,
    uid: process.geteuid(),
  });
  assert.equal(status.status, "not_installed");
  assert.equal(status.exitCode, 3);
  assert.equal(status.installed, false);
  await assert.rejects(fsp.lstat(fixture.layout.appSupportDir));
});

test("installer persists an auto-resolved absolute Copilot path when config omits the optional field", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const rawWithoutCopilot = {
    appId: fixture.rawConfig.appId,
    appSecret: fixture.rawConfig.appSecret,
    allowedOpenIds: fixture.rawConfig.allowedOpenIds,
    workspace: fixture.rawConfig.workspace,
  };
  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "object", raw: rawWithoutCopilot },
    }),
  );
  assert.equal(result.configUpdated, true);
  const installed = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(
    await fsp.realpath(installed.copilotPath),
    await fsp.realpath(fixture.fakeCopilot),
  );
  assert.equal(installed.appSecret, SECRET);
  assert.deepEqual(installed.allowedOpenIds, ["ou_owner"]);
});

test("interrupted transaction recovery restores backups and committed markers only clean old artifacts", async (t) => {
  const fixture = await makeFixture(t);
  const { layout } = fixture;
  await fsp.mkdir(layout.appSupportDir, { recursive: true });
  await fsp.mkdir(layout.launchAgentsDir, { recursive: true });

  await fsp.mkdir(layout.appDir);
  await fsp.writeFile(path.join(layout.appDir, "version.txt"), "new");
  await fsp.writeFile(layout.configPath, "new-config");
  await fsp.writeFile(layout.plistPath, "new-plist");
  await fsp.mkdir(path.join(layout.appSupportDir, ".backup-app-crash-1"));
  await fsp.writeFile(
    path.join(layout.appSupportDir, ".backup-app-crash-1", "version.txt"),
    "old",
  );
  await fsp.writeFile(
    path.join(layout.appSupportDir, ".backup-config-crash-1"),
    "old-config",
  );
  await fsp.writeFile(
    path.join(layout.launchAgentsDir, ".com.larkbridge.mac.backup-crash-1.plist"),
    "old-plist",
  );
  await fsp.mkdir(path.join(layout.appSupportDir, ".install-stale"));
  await fsp.writeFile(
    path.join(layout.appSupportDir, ".install-stale", "partial.js"),
    "partial",
  );

  const launchctl = fakeLaunchctl();
  launchctl.state.loaded = true;
  const rollback = await recoverInterruptedInstall(layout, {
    launchctl,
    uid: process.geteuid(),
  });
  assert.deepEqual(rollback, { recovered: true, cleanedCommitted: false });
  assert.equal(
    await fsp.readFile(path.join(layout.appDir, "version.txt"), "utf8"),
    "old",
  );
  assert.equal(await fsp.readFile(layout.configPath, "utf8"), "old-config");
  assert.equal(await fsp.readFile(layout.plistPath, "utf8"), "old-plist");
  assert.equal(launchctl.state.loaded, true);
  await assert.rejects(
    fsp.lstat(path.join(layout.appSupportDir, ".install-stale")),
  );

  await fsp.mkdir(path.join(layout.appSupportDir, ".backup-app-committed-2"));
  await fsp.writeFile(
    path.join(layout.appSupportDir, ".backup-app-committed-2", "old.txt"),
    "old",
  );
  await fsp.writeFile(
    path.join(layout.appSupportDir, ".install-complete-committed-2"),
    "complete\n",
  );
  const callsBeforeCleanup = launchctl.state.calls.length;
  const cleanup = await recoverInterruptedInstall(layout, {
    launchctl,
    uid: process.geteuid(),
  });
  assert.deepEqual(cleanup, { recovered: false, cleanedCommitted: true });
  assert.equal(
    await fsp.readFile(path.join(layout.appDir, "version.txt"), "utf8"),
    "old",
  );
  assert.equal(launchctl.state.calls.length, callsBeforeCleanup);
  await assert.rejects(
    fsp.lstat(path.join(layout.appSupportDir, ".backup-app-committed-2")),
  );
  await assert.rejects(
    fsp.lstat(
      path.join(layout.appSupportDir, ".install-complete-committed-2"),
    ),
  );
});

test("install creates the default empty workspace under the temporary home", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const defaultWorkspace = fixture.layout.defaultWorkspace;
  await fsp.rm(defaultWorkspace, { recursive: true, force: true });
  await assert.rejects(fsp.lstat(defaultWorkspace));

  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: {
        type: "object",
        raw: { ...fixture.rawConfig, workspace: defaultWorkspace },
      },
    }),
  );
  assert.equal(result.configUpdated, true);
  const workspaceStats = await fsp.stat(defaultWorkspace);
  assert.equal(workspaceStats.isDirectory(), true);
  assert.deepEqual(await fsp.readdir(defaultWorkspace), ["lark_file"]);
  assert.equal(workspaceStats.mode & 0o777, 0o700);
  const filesRoot = path.join(defaultWorkspace, "lark_file");
  const filesRootStats = await fsp.stat(filesRoot);
  assert.equal(filesRootStats.isDirectory(), true);
  assert.equal(filesRootStats.mode & 0o777, 0o700);
  assert.deepEqual(await fsp.readdir(filesRoot), []);
  const installedConfig = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(
    await fsp.realpath(installedConfig.workspace),
    await fsp.realpath(defaultWorkspace),
  );
  assert.equal(launchctl.state.loaded, true);
});

test("install allows a workspace that contains the repository and status accepts it", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const workspace = path.dirname(fixture.repo);
  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: {
        type: "object",
        raw: { ...fixture.rawConfig, workspace },
      },
    }),
  );
  assert.equal(result.configUpdated, true);
  const installedConfig = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(installedConfig.workspace, await fsp.realpath(workspace));
  const filesRoot = path.join(workspace, "lark_file");
  const filesRootStats = await fsp.stat(filesRoot);
  assert.equal(filesRootStats.isDirectory(), true);
  assert.equal(filesRootStats.mode & 0o777, 0o700);
  assert.equal(launchctl.state.loaded, true);

  const status = await collectStatus({
    layout: fixture.layout,
    repoRoot: fixture.repo,
    env: { PATH: path.dirname(process.execPath), HOME: fixture.home },
    launchctl,
    posixForbiddenWorkspaceRoots: [],
    uid: process.geteuid(),
    countInstances: () => 1,
    readCopilotVersion: async () => "1.2.3",
  });
  assert.equal(status.configValid, true);
  assert.equal(status.configError, null);
  assert.equal(status.workspaceValid, true);
});

test("preconfigured install creates a missing dedicated workspace only after staged auth succeeds", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const newWorkspace = path.join(fixture.base, "preconfigured-new-workspace");
  await fsp.rm(newWorkspace, { recursive: true, force: true });
  const sourceConfigPath = path.join(fixture.base, "preconfigured-config.json");
  const sourceText = `${JSON.stringify(
    { ...fixture.rawConfig, workspace: newWorkspace },
    null,
    2,
  )}\n`;
  await fsp.writeFile(sourceConfigPath, sourceText, { mode: 0o600 });

  await writeSourceVersion(fixture, fixture.currentVersion, "v1", true);
  await assert.rejects(
    install(
      fixture.installOptions(launchctl, {
        configMode: { type: "file", path: sourceConfigPath },
      }),
    ),
    (error) => error.code === "COPILOT_AUTH_FAILED",
  );
  await assert.rejects(fsp.lstat(newWorkspace));
  await assert.rejects(fsp.lstat(fixture.layout.appDir));
  await assert.rejects(fsp.lstat(fixture.layout.configPath));
  assert.equal(launchctl.state.loaded, false);

  await writeSourceVersion(fixture, fixture.currentVersion, "v1", false);
  const installed = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "file", path: sourceConfigPath },
    }),
  );
  assert.equal(installed.version, fixture.currentVersion);
  const workspaceStats = await fsp.stat(newWorkspace);
  assert.equal(workspaceStats.isDirectory(), true);
  assert.deepEqual(await fsp.readdir(newWorkspace), ["lark_file"]);
  assert.equal(workspaceStats.mode & 0o777, 0o700);
  const filesRootStats = await fsp.stat(path.join(newWorkspace, "lark_file"));
  assert.equal(filesRootStats.isDirectory(), true);
  assert.equal(filesRootStats.mode & 0o777, 0o700);
  assert.equal(await fsp.readFile(sourceConfigPath, "utf8"), sourceText);
  assert.equal(launchctl.state.loaded, true);
});

test("workspaceEnabled false reuses a safe managed directory and keeps existing files through install and purge", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const managed = fixture.layout.managedWorkingDirectory;
  await fsp.mkdir(fixture.layout.appSupportDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(managed, { mode: 0o700 });
  await fsp.mkdir(path.join(managed, "inbox"), { mode: 0o700 });
  const existingFile = path.join(managed, "inbox", "already-received.txt");
  await fsp.writeFile(existingFile, "keep existing data", { mode: 0o600 });
  const oldWorkspaceFile = path.join(fixture.workspace, "original.txt");
  await fsp.writeFile(oldWorkspaceFile, "keep original workspace");

  const result = await install(
    fixture.installOptions(launchctl, {
      configMode: {
        type: "object",
        raw: {
          appId: fixture.rawConfig.appId,
          appSecret: fixture.rawConfig.appSecret,
          allowedOpenIds: fixture.rawConfig.allowedOpenIds,
          workspaceEnabled: false,
          copilotPath: fixture.fakeCopilot,
        },
      },
    }),
  );
  assert.equal(result.configUpdated, true);
  const installedConfig = JSON.parse(
    await fsp.readFile(fixture.layout.configPath, "utf8"),
  );
  assert.equal(installedConfig.workspaceEnabled, false);
  assert.equal("workspace" in installedConfig, false);

  const filesRoot = path.join(managed, "lark_file");
  const managedStats = await fsp.stat(managed);
  const filesRootStats = await fsp.stat(filesRoot);
  assert.equal(managedStats.mode & 0o777, 0o700);
  assert.equal(filesRootStats.mode & 0o777, 0o700);
  assert.deepEqual(await fsp.readdir(managed), ["inbox", "lark_file"]);
  assert.equal(await fsp.readFile(existingFile, "utf8"), "keep existing data");
  assert.equal(await fsp.readFile(oldWorkspaceFile, "utf8"), "keep original workspace");
  await assert.rejects(fsp.lstat(path.join(fixture.workspace, "lark_file")));

  await uninstall({ layout: fixture.layout, launchctl, purge: true });
  assert.equal(await fsp.readFile(existingFile, "utf8"), "keep existing data");
  assert.equal((await fsp.stat(filesRoot)).isDirectory(), true);
  assert.equal(await fsp.readFile(oldWorkspaceFile, "utf8"), "keep original workspace");
});

test("installer rejects a symlinked lark_file root without writing through it", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const outside = path.join(fixture.base, "outside");
  const filesRoot = path.join(fixture.workspace, "lark_file");
  await fsp.mkdir(outside, { mode: 0o700 });
  await fsp.symlink(outside, filesRoot, "dir");

  await assert.rejects(
    install(fixture.installOptions(launchctl)),
    (error) => error.code === "CONFIG_WORKSPACE_NOT_DIRECTORY",
  );
  assert.deepEqual(await fsp.readdir(outside), []);
  assert.equal(launchctl.state.loaded, false);
});

test("copilot login preflight failure stops before npm ci and creates no install artifacts", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const checked = [];
  await assert.rejects(
    install(
      fixture.installOptions(launchctl, {
        preflightCopilotAuth: async (copilotPath) => {
          checked.push(copilotPath);
          throw new InstallerError(
            "COPILOT_AUTH_REQUIRED",
            "GitHub Copilot CLI is not signed in; run `copilot login`",
          );
        },
      }),
    ),
    (error) => {
      assert.equal(error.code, "COPILOT_AUTH_REQUIRED");
      assert.match(error.message, /copilot login/u);
      return true;
    },
  );
  assert.equal(checked.length, 1);
  assert.equal(
    await fsp.realpath(checked[0]),
    await fsp.realpath(fixture.fakeCopilot),
  );
  assert.equal(fixture.npmCalls, 0);
  await assert.rejects(fsp.lstat(fixture.layout.appDir));
  await assert.rejects(fsp.lstat(fixture.layout.configPath));
  await assert.rejects(fsp.lstat(fixture.layout.plistPath));
  assert.equal(launchctl.state.calls.length, 0);
});

test("installer rewrite preserves a configured model and bound owner", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  const raw = { ...fixture.rawConfig, model: "custom-model" };
  await install(fixture.installOptions(launchctl, { configMode: { type: "object", raw } }));
  const replacement = path.join(fixture.base, "replacement-copilot");
  await fsp.writeFile(replacement, "fixture replacement\n", { mode: 0o700 });
  await fsp.chmod(replacement, 0o700);
  fixture.fakeCopilot = replacement;
  await install(fixture.installOptions(launchctl, {
    configMode: { type: "preserve" }, copilotPath: replacement,
  }));
  const saved = JSON.parse(await fsp.readFile(fixture.layout.configPath, "utf8"));
  assert.equal(saved.model, "custom-model");
  assert.deepEqual(saved.allowedOpenIds, ["ou_owner"]);
  assert.equal(saved.copilotPath, replacement);
});
