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

const SECRET = "OFFLINE_SENTINEL_SECRET_7f31";
const AUTH_ERROR = "AUTH_ERROR_SENTINEL_2c8d";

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
  };
  await writeSourceVersion(fixture, "0.1.0", "v1", false);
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
    verifyCli: async () => true,
    preflightCopilotAuth: async () => true,
    runNpm: fixture.runNpm,
    launchctl,
    posixForbiddenWorkspaceRoots: [],
    uid: process.geteuid(),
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
  ]);
}

test("install copies only runtime files, checks auth in staging, updates, reports safe status and stays standalone", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();

  const first = await install(fixture.installOptions(launchctl));
  assert.deepEqual(first, {
    version: "0.1.0",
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
    "src",
  ]);
  const srcEntries = (await fsp.readdir(path.join(fixture.layout.appDir, "src"))).sort();
  assert.deepEqual(srcEntries, ["config.js", "copilot.js", "index.js"]);
  const manifest = await readInstallManifest(fixture.layout.appDir);
  assert.equal(manifest.version, "0.1.0");
  assert.equal(await verifyInstallManifest(fixture.layout.appDir, manifest), true);

  const configBytes = await fsp.readFile(fixture.layout.configPath);
  const savedConfig = JSON.parse(configBytes.toString("utf8"));
  assert.equal(savedConfig.appSecret, SECRET);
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

  await writeSourceVersion(fixture, "0.2.0", "v2", false);
  const updated = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "preserve" },
    }),
  );
  assert.deepEqual(updated, {
    version: "0.2.0",
    configUpdated: false,
    serverRestarted: true,
  });
  assert.deepEqual(await fsp.readFile(fixture.layout.configPath), configBytes);
  assert.match(
    await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js"), "utf8"),
    /v2/u,
  );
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
  assert.equal(status.version, "0.2.0");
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

test("failed launch start rolls back app, config and plist; failed auth never touches the live install", async (t) => {
  const fixture = await makeFixture(t);
  const launchctl = fakeLaunchctl();
  await install(fixture.installOptions(launchctl));

  const oldConfig = await fsp.readFile(fixture.layout.configPath);
  const oldPlist = await fsp.readFile(fixture.layout.plistPath);
  const oldIndex = await fsp.readFile(
    path.join(fixture.layout.appDir, "src", "index.js"),
  );

  await writeSourceVersion(fixture, "0.2.0", "v2", false);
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
  assert.equal((await readInstallManifest(fixture.layout.appDir)).version, "0.1.0");
  const leftovers = (await fsp.readdir(fixture.layout.appSupportDir)).filter(
    (name) => name.startsWith(".backup-") || name.startsWith(".install-"),
  );
  assert.deepEqual(leftovers, []);

  const callsBeforeAuthFailure = launchctl.state.calls.length;
  await writeSourceVersion(fixture, "0.3.0", "v3", true);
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
  await fsp.mkdir(fixture.layout.runtimeDir, { recursive: true });
  await fsp.writeFile(path.join(fixture.layout.runtimeDir, "lock"), "1");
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
  assert.equal((await fsp.stat(fixture.layout.logsDir)).isDirectory(), true);
  assert.equal(await fsp.readFile(userFile, "utf8"), "keep this");

  const purged = await uninstall({
    layout: fixture.layout,
    launchctl,
    purge: true,
  });
  assert.deepEqual(purged, { uninstalled: true, purged: true });
  await assert.rejects(fsp.lstat(fixture.layout.configPath));
  await assert.rejects(fsp.lstat(fixture.layout.stateDir));
  await assert.rejects(fsp.lstat(fixture.layout.runtimeDir));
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

  await writeSourceVersion(fixture, "0.1.0", "v1", true);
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

  await writeSourceVersion(fixture, "0.1.0", "v1", false);
  const installed = await install(
    fixture.installOptions(launchctl, {
      configMode: { type: "file", path: sourceConfigPath },
    }),
  );
  assert.equal(installed.version, "0.1.0");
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
