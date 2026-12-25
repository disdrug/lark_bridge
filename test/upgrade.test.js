import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createLayout, InstallerError } from "../scripts/lib/common.js";
import { REQUIRED_RUNTIME_FILES } from "../scripts/lib/offline.js";
import {
  install,
  readInstallManifest,
  verifyLaunchAgentRunning,
} from "../scripts/lib/installer.js";
import { parseCliArgs } from "../scripts/install.js";

const SECRET = "UPGRADE_SENTINEL_SECRET_9b7e";

function fakeLaunchctl() {
  const state = {
    loaded: false,
    pid: 0,
    startCount: 0,
    calls: [],
  };
  const running = () =>
    `state = running\npid = ${state.pid}\n`;
  return {
    state,
    async inspect() {
      state.calls.push(["inspect"]);
      return {
        loaded: state.loaded,
        stdout: state.loaded ? running() : "state = not running\n",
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
      if (state.loaded) {
        throw new InstallerError(
          "DUPLICATE_START",
          "LaunchAgent is already loaded",
        );
      }
      state.loaded = true;
      state.startCount += 1;
      state.pid = 1000 + state.startCount;
      return running();
    },
  };
}

async function makeFixture(t) {
  const base = await fsp.mkdtemp(
    path.join(os.tmpdir(), "lark-bridge-upgrade-"),
  );
  t.after(() => fsp.rm(base, { recursive: true, force: true }));

  const home = path.join(base, "home");
  const repo = path.join(base, "repo");
  const workspace = path.join(base, "workspace");
  await Promise.all([
    fsp.mkdir(home, { recursive: true, mode: 0o700 }),
    fsp.mkdir(workspace, { recursive: true }),
  ]);

  const fakeNpm = path.join(base, "npm");
  const fakeCopilot = path.join(base, "copilot");
  await Promise.all([
    fsp.writeFile(fakeNpm, "synthetic npm\n", { mode: 0o700 }),
    fsp.writeFile(fakeCopilot, "synthetic copilot\n", { mode: 0o700 }),
  ]);
  await Promise.all([
    fsp.chmod(fakeNpm, 0o700),
    fsp.chmod(fakeCopilot, 0o700),
  ]);

  const fixture = {
    base,
    home,
    repo,
    workspace,
    fakeNpm,
    fakeCopilot,
    layout: createLayout(home),
    npmCalls: 0,
    rawConfig: {
      appId: "cli_upgrade_app",
      appSecret: SECRET,
      allowedOpenIds: ["ou_upgrade_owner"],
      workspace,
      copilotPath: fakeCopilot,
    },
  };
  fixture.runNpm = async ({ stageDir }) => {
    fixture.npmCalls += 1;
    const dependency = path.join(stageDir, "node_modules", "fixture-prod");
    await fsp.mkdir(dependency, { recursive: true });
    await fsp.writeFile(path.join(dependency, "index.js"), "export default 1;\n");
  };
  fixture.installOptions = (launchctl, overrides = {}) => ({
    repoRoot: repo,
    layout: fixture.layout,
    configMode: { type: "object", raw: fixture.rawConfig },
    env: { PATH: path.dirname(process.execPath), HOME: home },
    nodePath: process.execPath,
    npmPath: fakeNpm,
    copilotPath: fakeCopilot,
    offline: false,
    verifyCli: async () => true,
    preflightCopilotAuth: async () => true,
    checkCopilotAuth: async () => true,
    runNpm: fixture.runNpm,
    launchctl,
    posixSecurity: true,
    uid: process.geteuid(),
    now: () => "2026-12-23T00:00:00.000Z",
    sleep: async () => {},
    ...overrides,
  });

  await fsp.mkdir(path.join(repo, "src"), { recursive: true });
  for (const relative of REQUIRED_RUNTIME_FILES) {
    if (!relative.startsWith("src/")) {
      continue;
    }
    const target = path.join(repo, ...relative.split("/"));
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, "export {};\n");
  }
  await writeVersion(fixture, "0.1.0", "v1");
  return fixture;
}

async function writeVersion(fixture, version, marker) {
  const packagePath = path.join(fixture.repo, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(await fsp.readFile(packagePath, "utf8"));
  } catch {
    pkg = {
      name: "lark-bridge-upgrade-fixture",
      private: true,
      type: "module",
      dependencies: {},
    };
  }
  pkg.version = version;
  await Promise.all([
    fsp.writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`),
    fsp.writeFile(
      path.join(fixture.repo, "package-lock.json"),
      `${JSON.stringify({ name: pkg.name, lockfileVersion: 3 }, null, 2)}\n`,
    ),
    fsp.writeFile(
      path.join(fixture.repo, "prompt.md"),
      `# Synthetic prompt (${marker})\n`,
    ),
    fsp.writeFile(
      path.join(fixture.repo, "src", "index.js"),
      `export const marker = ${JSON.stringify(marker)};\n`,
    ),
  ]);
}

test("--upgrade is explicit and service validation requires a stable pid for the full window", async () => {
  assert.deepEqual(parseCliArgs(["--upgrade"]), { command: "upgrade" });
  assert.throws(() => parseCliArgs(["--upgrade", "--config", "/tmp/c.json"]));
  assert.throws(() => parseCliArgs(["reset", "--upgrade"]));

  const delays = [];
  let inspect = 0;
  const pids = Array(13).fill(4242);
  await verifyLaunchAgentRunning(
    {
      async inspect() {
        return {
          loaded: true,
          stdout: `state = running\npid = ${pids[inspect++]}\n`,
        };
      },
    },
    { sleep: async (milliseconds) => { delays.push(milliseconds); } },
  );
  assert.equal(inspect, 13);
  assert.deepEqual(delays, Array(12).fill(250));
});

test("service validation waits for launchd to replace xpcproxy with a stable running pid", async () => {
  const delays = [];
  let inspect = 0;
  const outputs = [
    "state = xpcproxy\npid = 4241\n",
    "state = xpcproxy\npid = 4241\n",
    ...Array(13).fill("state = running\npid = 4242\n"),
  ];
  await verifyLaunchAgentRunning(
    {
      async inspect() {
        return { loaded: true, stdout: outputs[inspect++] };
      },
    },
    {
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    },
  );
  assert.equal(inspect, outputs.length);
  assert.deepEqual(delays, Array(14).fill(250));
});

test("service validation gives up after the bounded activation window", async () => {
  const delays = [];
  let inspect = 0;
  await assert.rejects(
    verifyLaunchAgentRunning(
      {
        async inspect() {
          inspect += 1;
          return { loaded: true, stdout: "state = xpcproxy\npid = 4241\n" };
        },
      },
      {
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
      },
    ),
    (error) =>
      error.code === "LAUNCHCTL_NOT_RUNNING" &&
      /not running after activation/u.test(error.message),
  );
  assert.equal(inspect, 21);
  assert.deepEqual(delays, Array(20).fill(250));
});

test("service validation rejects a process that exits after the first 250ms interval", async () => {
  let inspect = 0;
  const pids = [4242, 4242, 4242, 0, 0];
  await assert.rejects(
    verifyLaunchAgentRunning(
      {
        async inspect() {
          const pid = pids[inspect++];
          return {
            loaded: pid > 0,
            stdout: pid > 0
              ? `state = running\npid = ${pid}\n`
              : "state = not running\n",
          };
        },
      },
      { sleep: async () => {} },
    ),
    (error) =>
      error.code === "LAUNCHCTL_NOT_RUNNING" &&
      /exited during/u.test(error.message),
  );
  assert.equal(inspect, 4);
});

test(
  "upgrade preserves config and user data, then replaces and starts the service once",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await makeFixture(t);
    const launchctl = fakeLaunchctl();
    await install(fixture.installOptions(launchctl));

    const configBefore = await fsp.readFile(fixture.layout.configPath);
    const userFile = path.join(fixture.workspace, "user.txt");
    const stateFile = path.join(fixture.layout.stateDir, "binding.json");
    await fsp.writeFile(userFile, "keep workspace\n");
    await fsp.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    await fsp.writeFile(stateFile, "{\"bound\":true}\n", { mode: 0o600 });

    await writeVersion(fixture, "0.1.2", "v2");
    launchctl.state.calls.length = 0;
    const result = await install(
      fixture.installOptions(launchctl, {
        configMode: { type: "preserve" },
      }),
    );

    assert.deepEqual(result, {
      version: "0.1.2",
      configUpdated: false,
      serverRestarted: true,
    });
    assert.deepEqual(await fsp.readFile(fixture.layout.configPath), configBefore);
    assert.equal(await fsp.readFile(userFile, "utf8"), "keep workspace\n");
    assert.equal(await fsp.readFile(stateFile, "utf8"), "{\"bound\":true}\n");
    assert.equal(
      (await readInstallManifest(fixture.layout.appDir)).version,
      "0.1.2",
    );
    assert.equal(launchctl.state.loaded, true);

    const calls = launchctl.state.calls.map((call) => call[0]);
    const bootout = calls.indexOf("bootout");
    const start = calls.indexOf("start");
    assert.ok(bootout >= 0 && start > bootout);
    assert.equal(calls.filter((call) => call === "start").length, 1);
    assert.equal(calls.filter((call) => call === "inspect").length, 13);
    assert.deepEqual(
      (await fsp.readdir(fixture.layout.appSupportDir)).filter((name) =>
        name.startsWith(".backup-") || name.startsWith(".install-"),
      ),
      [],
    );
  },
);

test(
  "a service that changes pid during validation is rolled back with the old service restored",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await makeFixture(t);
    const launchctl = fakeLaunchctl();
    await install(fixture.installOptions(launchctl));

    const oldConfig = await fsp.readFile(fixture.layout.configPath);
    const oldPlist = await fsp.readFile(fixture.layout.plistPath);
    const oldIndex = await fsp.readFile(
      path.join(fixture.layout.appDir, "src", "index.js"),
    );
    await writeVersion(fixture, "0.1.2", "v2");
    launchctl.state.calls.length = 0;

    let changed = false;
    await assert.rejects(
      install(
        fixture.installOptions(launchctl, {
          configMode: { type: "preserve" },
          sleep: async () => {
            if (!changed) {
              changed = true;
              launchctl.state.pid += 1;
            }
          },
        }),
      ),
      (error) => error.code === "LAUNCHCTL_NOT_RUNNING",
    );

    assert.deepEqual(await fsp.readFile(fixture.layout.configPath), oldConfig);
    assert.deepEqual(await fsp.readFile(fixture.layout.plistPath), oldPlist);
    assert.deepEqual(
      await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js")),
      oldIndex,
    );
    assert.equal(
      (await readInstallManifest(fixture.layout.appDir)).version,
      "0.1.0",
    );
    assert.equal(launchctl.state.loaded, true);
    const calls = launchctl.state.calls.map((call) => call[0]);
    assert.equal(calls.filter((call) => call === "bootout").length, 2);
    assert.equal(calls.filter((call) => call === "start").length, 2);
  },
);

test(
  "a service that exits after the first 250ms interval is rolled back with the old service restored",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = await makeFixture(t);
    const launchctl = fakeLaunchctl();
    await install(fixture.installOptions(launchctl));

    const oldConfig = await fsp.readFile(fixture.layout.configPath);
    const oldPlist = await fsp.readFile(fixture.layout.plistPath);
    const oldIndex = await fsp.readFile(
      path.join(fixture.layout.appDir, "src", "index.js"),
    );
    await writeVersion(fixture, "0.1.2", "v2");
    launchctl.state.calls.length = 0;

    const inspect = launchctl.inspect.bind(launchctl);
    let newServiceInspections = 0;
    launchctl.inspect = async () => {
      const info = await inspect();
      if (launchctl.state.startCount === 2) {
        newServiceInspections += 1;
        if (newServiceInspections === 3) {
          launchctl.state.loaded = false;
          launchctl.state.pid = 0;
          return { loaded: false, stdout: "state = not running\n" };
        }
      }
      return info;
    };

    await assert.rejects(
      install(
        fixture.installOptions(launchctl, {
          configMode: { type: "preserve" },
          sleep: async () => {},
        }),
      ),
      (error) =>
        error.code === "LAUNCHCTL_NOT_RUNNING" &&
        /exited during/u.test(error.message),
    );

    assert.equal(newServiceInspections, 3);
    assert.deepEqual(await fsp.readFile(fixture.layout.configPath), oldConfig);
    assert.deepEqual(await fsp.readFile(fixture.layout.plistPath), oldPlist);
    assert.deepEqual(
      await fsp.readFile(path.join(fixture.layout.appDir, "src", "index.js")),
      oldIndex,
    );
    assert.equal(
      (await readInstallManifest(fixture.layout.appDir)).version,
      "0.1.0",
    );
    assert.equal(launchctl.state.loaded, true);
    assert.equal(launchctl.state.pid, 1003);
    const calls = launchctl.state.calls.map((call) => call[0]);
    assert.equal(calls.filter((call) => call === "bootout").length, 1);
    assert.equal(calls.filter((call) => call === "start").length, 2);
    assert.deepEqual(
      (await fsp.readdir(fixture.layout.appSupportDir)).filter((name) =>
        name.startsWith(".backup-") || name.startsWith(".install-"),
      ),
      [],
    );
  },
);
