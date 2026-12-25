import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildOfflineArtifacts,
  inspectZip,
  machOHeaderBytes,
  offlineNpmCiArgs,
  pruneBundledCopilotRuntimePackages,
  readZipEntry,
} from "../scripts/build-offline.js";
import { REQUIRED_RUNTIME_FILES } from "../scripts/lib/offline.js";

const REPO_ROOT_FROM_TEST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function writeFile(root, relative, content) {
  const destination = path.join(root, ...relative.split("/"));
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await fsp.writeFile(destination, content);
}

async function createPackage(root, relative, packageJson, files = {}) {
  await writeFile(root, `${relative}/package.json`, `${JSON.stringify(packageJson, null, 2)}\n`);
  for (const [name, content] of Object.entries(files)) {
    await writeFile(root, `${relative}/${name}`, content);
  }
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function extractZip(zipPath, destination) {
  const entries = await inspectZip(zipPath);
  for (const entry of entries) {
    const relative = entry.name.replace(/\/$/u, "");
    if (!relative) continue;
    const target = path.join(destination, ...relative.split("/"));
    if (entry.name.endsWith("/")) {
      await fsp.mkdir(target, { recursive: true });
      continue;
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, await readZipEntry(zipPath, entries, entry.name));
  }
  return path.join(destination, "LarkBridge");
}

async function createFixture({ version = "0.1.3" } = {}) {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "lark offline 中文 "));
  const sourceRoot = path.join(workspace, "source");
  const inputsRoot = path.join(workspace, "inputs");
  const outputDir = path.join(workspace, "输出 目录");
  const cacheDir = path.join(workspace, "缓存 目录");

  await writeFile(
    sourceRoot,
    "package.json",
    `${JSON.stringify({
      name: "lark-bridge-mac",
      version,
      private: true,
      type: "module",
      engines: { node: ">=22.12.0" },
      scripts: { start: "node src/index.js", test: "node --test" },
      dependencies: {
        "@larksuiteoapi/node-sdk": "1.78.0",
        "@microsoft/copilot-sdk": "2.0.16",
      },
    }, null, 2)}\n`,
  );
  await writeFile(
    sourceRoot,
    "package-lock.json",
    `${JSON.stringify({
      name: "lark-bridge-mac",
      version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: "lark-bridge-mac",
          version,
          dependencies: {
            "@larksuiteoapi/node-sdk": "1.78.0",
            "@microsoft/copilot-sdk": "2.0.16",
          },
          engines: { node: ">=22.12.0" },
        },
      },
    }, null, 2)}\n`,
  );
  await writeFile(sourceRoot, "prompt.md", "prompt {{WORKSPACE_PATH}}\n");
  await writeFile(sourceRoot, "src/index.js", "export {};\n");
  await writeFile(sourceRoot, "src/bridge.js", "export const bridge = true;\n");
  for (const relative of REQUIRED_RUNTIME_FILES) {
    if (
      relative.startsWith("src/") &&
      relative !== "src/index.js" &&
      relative !== "src/bridge.js"
    ) {
      await writeFile(sourceRoot, relative, "export {};\n");
    }
  }
  await writeFile(sourceRoot, "src/delivery.js", "throw new Error('retired');\n");
  await writeFile(sourceRoot, "src/copilot-tools.js", "throw new Error('retired');\n");
  await writeFile(sourceRoot, "scripts/install-mac.sh", "#!/bin/sh\nexit 0\n");
  await writeFile(sourceRoot, "scripts/install.js", "#!/usr/bin/env node\n");
  await writeFile(sourceRoot, "scripts/status-mac.sh", "#!/bin/sh\nexit 0\n");
  await writeFile(sourceRoot, "scripts/uninstall-mac.sh", "#!/bin/sh\nexit 0\n");
  await writeFile(sourceRoot, "scripts/lib/common.js", "export {};\n");
  await writeFile(sourceRoot, "scripts/lib/close-terminal-tab.applescript", "return\n");
  await writeFile(sourceRoot, "config.json", '{"secret":"must-not-ship"}\n');
  await writeFile(sourceRoot, "src/config.json", '{"secret":"must-not-ship"}\n');
  await writeFile(sourceRoot, "src/config.local.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, "src/secrets.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, "scripts/lib/config.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, ".env", "SECRET=not-shipped\n");
  await writeFile(sourceRoot, ".git/HEAD", "ref: refs/heads/main\n");
  await writeFile(sourceRoot, "test/hidden.test.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, "scripts/smoke-copilot.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, "scripts/build-offline.js", "throw new Error('not shipped');\n");

  for (const arch of ["arm64", "x64"]) {
    await writeFile(inputsRoot, `node-${arch}`, machOHeaderBytes(arch, 2));
    await writeFile(inputsRoot, `node-${arch}.LICENSE`, `Node license ${arch}\n`);
  }

  async function prepareInputs({ arch, spec }) {
    return {
      nodeBinaryPath: path.join(inputsRoot, `node-${arch}`),
      nodeLicensePath: path.join(inputsRoot, `node-${arch}.LICENSE`),
      nodeVersion: spec.node.version,
    };
  }

  async function stageDependencies({ stageRoot, arch }) {
    const root = path.join(stageRoot, "node_modules");
    const otherArch = arch === "arm64" ? "x64" : "arm64";
    await createPackage(
      root,
      "@larksuiteoapi/node-sdk",
      { name: "@larksuiteoapi/node-sdk", version: "1.78.0", license: "MIT" },
      { LICENSE: "MIT SDK license\n", "lib/client.js": "export {};\n" },
    );
    await createPackage(
      root,
      "@microsoft/copilot-sdk",
      {
        name: "@microsoft/copilot-sdk",
        version: "2.0.16",
        license: "MIT",
        type: "module",
        main: "dist/index.js",
        dependencies: {
          koffi: "3.3.8",
          "lossless-json": "4.3.3",
          "vscode-jsonrpc": "10.0.0",
          zod: "4.6.7",
        },
        optionalDependencies: {
          "@microsoft/copilot-sdk-darwin-arm64": "2.0.16",
          "@microsoft/copilot-sdk-darwin-x64": "2.0.16",
        },
      },
      { LICENSE: "MIT Copilot SDK license\n", "dist/index.js": "export function defineTool(name, options) { return { name, ...options }; }\n" },
    );
    await createPackage(
      path.join(root, "@microsoft/copilot-sdk/node_modules"),
      "koffi",
      { name: "koffi", version: "3.3.8", license: "MIT" },
      { LICENSE: "MIT Koffi license\n", "index.js": "export {};\n" },
    );
    await createPackage(
      path.join(root, "@microsoft/copilot-sdk/node_modules/@koromix"),
      `koffi-darwin-${arch}`,
      { name: `@koromix/koffi-darwin-${arch}`, version: "3.3.8", license: "MIT" },
      { [`darwin_${arch}/koffi.node`]: machOHeaderBytes(arch, 8) },
    );
    await writeFile(root, ".bin/lark-bridge", "should be removed\n");
    await writeFile(root, ".package-lock.json", "{}\n");
  }

  return {
    workspace,
    sourceRoot,
    outputDir,
    cacheDir,
    prepareInputs,
    stageDependencies,
  };
}

async function createRepositoryFixture() {
  const fixture = await createFixture({ version: "0.1.3" });
  await fsp.rm(fixture.sourceRoot, { recursive: true, force: true });
  await fsp.mkdir(fixture.sourceRoot, { recursive: true });
  for (const relative of ["package.json", "package-lock.json", "prompt.md"]) {
    await fsp.copyFile(
      path.join(REPO_ROOT_FROM_TEST, relative),
      path.join(fixture.sourceRoot, relative),
    );
  }
  for (const directory of ["src", "scripts"]) {
    await fsp.cp(
      path.join(REPO_ROOT_FROM_TEST, directory),
      path.join(fixture.sourceRoot, directory),
      { recursive: true },
    );
  }
  await writeFile(fixture.sourceRoot, "config.json", '{"secret":"must-not-ship"}\n');
  await writeFile(fixture.sourceRoot, "src/config.json", '{"secret":"must-not-ship"}\n');
  await writeFile(fixture.sourceRoot, ".env", "SECRET=not-shipped\n");
  return fixture;
}

test("package, lockfile, README, and downloader share the 0.1.3 release version", async () => {
  const packageJson = JSON.parse(await fsp.readFile(path.join(REPO_ROOT_FROM_TEST, "package.json"), "utf8"));
  const lock = JSON.parse(await fsp.readFile(path.join(REPO_ROOT_FROM_TEST, "package-lock.json"), "utf8"));
  const version = packageJson.version;
  assert.equal(version, "0.1.3");
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);

  const downloaderBytes = await fsp.readFile(
    path.join(REPO_ROOT_FROM_TEST, "scripts", "download-pkg.sh"),
  );
  const downloader = downloaderBytes.toString("utf8");
  assert.ok(downloader.includes(`RELEASE_TAG="v${version}"`));
  assert.ok(downloader.includes(`RELEASE_VERSION="${version}"`));

  const readme = await fsp.readFile(path.join(REPO_ROOT_FROM_TEST, "README.md"), "utf8");
  assert.ok(readme.startsWith(`# LarkBridge for Mac ${version}`));
  assert.ok(
    readme.includes(
      `https://github.com/disdrug/lark_bridge/releases/download/v${version}/download-pkg.sh`,
    ),
  );
  for (const asset of [
    `LarkBridge-${version}-macos-arm64.pkg`,
    `LarkBridge-${version}-macos-x64.pkg`,
    `lark-bridge-mac-${version}-macos-arm64.zip`,
    `lark-bridge-mac-${version}-macos-x64.zip`,
  ]) {
    assert.ok(readme.includes(asset), `README is missing ${asset}`);
  }
  assert.ok(readme.includes(`'${sha256(downloaderBytes)}'`), "README downloader pin is stale");
});

test("offline builder creates deterministic arm64 and x64 archives with strict whitelist and manifest", async () => {
  const fixture = await createFixture({ version: "0.1.3" });
  try {
    const result = await buildOfflineArtifacts({
      sourceRoot: fixture.sourceRoot,
      outputDir: fixture.outputDir,
      cacheDir: fixture.cacheDir,
      archs: ["arm64", "x64"],
      prepareInputs: fixture.prepareInputs,
      stageDependencies: fixture.stageDependencies,
    });

    assert.equal(result.version, "0.1.3");
    assert.equal(result.artifacts.length, 2);
    assert.deepEqual(result.artifacts.map((artifact) => artifact.arch), ["arm64", "x64"]);

    for (const artifact of result.artifacts) {
      const expectedName = `lark-bridge-mac-0.1.3-macos-${artifact.arch}.zip`;
      assert.equal(path.basename(artifact.zipPath), expectedName);
      assert.deepEqual(await inspectZip(artifact.zipPath), await inspectZip(artifact.zipPath));

      const entries = await inspectZip(artifact.zipPath);
      const byName = new Map(entries.map((entry) => [entry.name, entry]));
      assert.equal(byName.get("LarkBridge/安装.command")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/runtime/bin/node")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/scripts/install-mac.sh")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/scripts/status-mac.sh")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/scripts/uninstall-mac.sh")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/package.json")?.mode, 0o644);
      assert.equal(byName.get("LarkBridge/prompt.md")?.mode, 0o644);
      assert.equal(byName.get("LarkBridge/scripts/lib/close-terminal-tab.applescript")?.mode, 0o644);

      for (const required of [
        "LarkBridge/package.json",
        "LarkBridge/package-lock.json",
        "LarkBridge/prompt.md",
        "LarkBridge/scripts/install.js",
        "LarkBridge/scripts/lib/common.js",
        "LarkBridge/scripts/status-mac.sh",
        "LarkBridge/scripts/uninstall-mac.sh",
        "LarkBridge/licenses/node/LICENSE",
        "LarkBridge/licenses/npm/larksuiteoapi__node-sdk@1.78.0/LICENSE",
        "LarkBridge/licenses/npm/microsoft__copilot-sdk@2.0.16/LICENSE",
        "LarkBridge/licenses/npm/koffi@3.3.8/LICENSE",
        "LarkBridge/node_modules/@microsoft/copilot-sdk/package.json",
        `LarkBridge/node_modules/@microsoft/copilot-sdk/node_modules/@koromix/koffi-darwin-${artifact.arch}/package.json`,
        `LarkBridge/node_modules/@microsoft/copilot-sdk/node_modules/@koromix/koffi-darwin-${artifact.arch}/darwin_${artifact.arch}/koffi.node`,
        "LarkBridge/THIRD_PARTY_NOTICES.md",
        "LarkBridge/offline-manifest.json",
        "LarkBridge/SHA256SUMS",
      ]) {
        assert.ok(byName.has(required), `missing ${required}`);
      }
      for (const relative of REQUIRED_RUNTIME_FILES) {
        assert.ok(byName.has(`LarkBridge/${relative}`), `missing ${relative}`);
      }

      for (const forbidden of [
        "LarkBridge/config.json",
        "LarkBridge/src/config.json",
        "LarkBridge/src/config.local.js",
        "LarkBridge/src/secrets.js",
        "LarkBridge/scripts/lib/config.js",
        "LarkBridge/src/delivery.js",
        "LarkBridge/src/copilot-tools.js",
        "LarkBridge/.env",
        "LarkBridge/.git/HEAD",
        "LarkBridge/test/hidden.test.js",
        "LarkBridge/scripts/smoke-copilot.js",
        "LarkBridge/scripts/build-offline.js",
        "LarkBridge/node_modules/.bin/lark-bridge",
        "LarkBridge/node_modules/.package-lock.json",
        "LarkBridge/runtime/bin/copilot",
        "LarkBridge/licenses/copilot/LICENSE.md",
        "LarkBridge/node_modules/@microsoft/copilot-sdk-darwin-${artifact.arch}/package.json".replace("${arch}", artifact.arch),
        "LarkBridge/node_modules/@github/copilot/package.json",
      ]) {
        assert.equal(byName.has(forbidden), false, `unexpected ${forbidden}`);
      }

      const command = (await readZipEntry(artifact.zipPath, entries, "LarkBridge/安装.command")).toString("utf8");
      assert.match(command, /SCRIPT_DIR=\$\(CDPATH= cd "\$\(dirname "\$0"\)" && pwd -P\)/);
      assert.match(command, /exec "\$SCRIPT_DIR\/scripts\/install-mac\.sh" "\$@"/);

      const manifest = JSON.parse(
        (await readZipEntry(artifact.zipPath, entries, "LarkBridge/offline-manifest.json")).toString("utf8"),
      );
      assert.equal(manifest.schemaVersion, 1);
      assert.equal(manifest.version, "0.1.3");
      assert.equal(manifest.arch, artifact.arch);
      assert.equal(manifest.platform, "darwin");
      assert.equal(manifest.rootDirectory, "LarkBridge");
      assert.equal(manifest.node.version, "26.15.1");
      assert.equal(manifest.node.path, "runtime/bin/node");
      assert.equal(manifest.node.mode, "0755");
      assert.equal(Object.hasOwn(manifest, "copilot"), false);
      assert.equal(Object.hasOwn(manifest.dependencies, "platformPackage"), false);
      assert.equal(Object.hasOwn(manifest.dependencies, "prunedForeignArchitecturePaths"), false);
      assert.equal(
        entries.some((entry) =>
          /runtime\/bin\/copilot(?:$|\.exe$)|licenses\/copilot\/|node_modules\/(?:@microsoft\/copilot-sdk-|@github\/copilot(?:@|-|\/)|copilot(?:@|-|\/))/.test(
            entry.name.replace(/^LarkBridge\//, ""),
          ),
        ),
        false,
      );
      const notices = (
        await readZipEntry(artifact.zipPath, entries, "LarkBridge/THIRD_PARTY_NOTICES.md")
      ).toString("utf8");
      assert.match(notices, /Node\.js 26\.15\.1/);
      assert.match(notices, /@microsoft\/copilot-sdk/);
      assert.match(notices, /koffi/);
      assert.equal(notices.includes("GitHub Copilot CLI"), false);
      assert.equal(manifest.artifact.name, expectedName);
      assert.ok(manifest.files.length > 0);
      assert.ok(manifest.files.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256)));
      assert.ok(manifest.files.some((entry) => entry.path === "runtime/bin/node" && entry.modeOctal === "0755"));

      const sums = (await readZipEntry(artifact.zipPath, entries, "LarkBridge/SHA256SUMS")).toString("utf8");
      assert.equal(sums.includes("  SHA256SUMS\n"), false);
      for (const line of sums.trim().split("\n")) {
        const checksum = line.slice(0, 64);
        const relative = line.slice(66);
        const data = await readZipEntry(artifact.zipPath, entries, `LarkBridge/${relative}`);
        assert.equal(sha256(data), checksum, `checksum mismatch for ${relative}`);
      }

      const sidecar = await fsp.readFile(artifact.sidecarPath, "utf8");
      assert.equal(sidecar, `${artifact.sha256}  ${expectedName}\n`);
    }

    const rerun = await buildOfflineArtifacts({
      sourceRoot: fixture.sourceRoot,
      outputDir: path.join(fixture.workspace, "输出 目录 2"),
      cacheDir: fixture.cacheDir,
      archs: ["arm64", "x64"],
      prepareInputs: fixture.prepareInputs,
      stageDependencies: fixture.stageDependencies,
    });
    assert.deepEqual(
      rerun.artifacts.map((artifact) => artifact.sha256),
      result.artifacts.map((artifact) => artifact.sha256),
    );
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("offline ZIP runs its packaged installer and loads the Chinese-menu runtime", async () => {
  const fixture = await createRepositoryFixture();
  try {
    const result = await buildOfflineArtifacts({
      sourceRoot: fixture.sourceRoot,
      outputDir: fixture.outputDir,
      cacheDir: fixture.cacheDir,
      archs: ["arm64"],
      prepareInputs: fixture.prepareInputs,
      stageDependencies: fixture.stageDependencies,
    });
    const extractedRoot = await extractZip(
      result.artifacts[0].zipPath,
      path.join(fixture.workspace, "extracted"),
    );

    const help = spawnSync(
      process.execPath,
      [path.join(extractedRoot, "scripts", "install.js"), "--help"],
      { cwd: extractedRoot, encoding: "utf8" },
    );
    assert.equal(help.status, 0, `${help.stdout}\n${help.stderr}`);
    assert.match(help.stdout, /Usage:/);

    const smoke = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import assert from "node:assert/strict";
          import { readFile } from "node:fs/promises";
          import path from "node:path";
          import { pathToFileURL } from "node:url";

          const root = process.argv[1];
          const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
          assert.equal(pkg.version, "0.1.3");
          const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
          const configModule = await load("src/config.js");
          const bridgeModule = await load("src/bridge.js");
          const menuModule = await load("src/bridge-menu.js");
          assert.equal(typeof configModule.validateConfig, "function");
          assert.equal(typeof bridgeModule.createBridge, "function");
          assert.equal(menuModule.MENU_EVENT_KEYS.newSession, "new_session");
          assert.deepEqual(menuModule.taskForMenuKey("new_session"), { kind: "menu_reset" });
          assert.match(menuModule.MENU_HELP_TEXT, /新建会话/);
          const bridgeSource = await readFile(path.join(root, "src", "bridge.js"), "utf8");
          assert.match(bridgeSource, /新建会话/);
          assert.match(bridgeSource, /切换会话/);
          process.stdout.write("PACKAGED_RUNTIME_OK\\n");
        `,
        extractedRoot,
      ],
      { cwd: extractedRoot, encoding: "utf8" },
    );
    assert.equal(smoke.status, 0, `${smoke.stdout}\n${smoke.stderr}`);
    assert.match(smoke.stdout, /PACKAGED_RUNTIME_OK/);
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("offline builder rejects a runtime binary with the wrong Mach-O architecture", async () => {
  const fixture = await createFixture();
  try {
    await assert.rejects(
      () =>
        buildOfflineArtifacts({
          sourceRoot: fixture.sourceRoot,
          outputDir: fixture.outputDir,
          cacheDir: fixture.cacheDir,
          archs: ["arm64"],
          prepareInputs: async (args) => {
            const value = await fixture.prepareInputs(args);
            return { ...value, nodeBinaryPath: path.join(fixture.workspace, "inputs", "node-x64") };
          },
          stageDependencies: fixture.stageDependencies,
        }),
      /does not contain arm64/,
    );
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("offline npm staging keeps non-Copilot optional runtime packages", () => {
  assert.deepEqual(offlineNpmCiArgs("x64", "/tmp/npm-cache"), [
    "ci",
    "--omit=dev",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--os=darwin",
    "--cpu=x64",
    "--cache",
    "/tmp/npm-cache",
  ]);
});

test("staging prunes only bundled Copilot SDK runtime packages", async () => {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-prune-copilot-"));
  try {
    const nodeModulesRoot = path.join(workspace, "node_modules");
    await createPackage(
      nodeModulesRoot,
      "@microsoft/copilot-sdk",
      { name: "@microsoft/copilot-sdk", version: "2.0.16" },
    );
    await createPackage(
      nodeModulesRoot,
      "@microsoft/copilot-sdk-darwin-arm64",
      { name: "@microsoft/copilot-sdk-darwin-arm64", version: "2.0.16" },
    );
    await createPackage(
      path.join(nodeModulesRoot, "@microsoft/copilot-sdk/node_modules/@microsoft"),
      "copilot-sdk-darwin-x64",
      { name: "@microsoft/copilot-sdk-darwin-x64", version: "2.0.16" },
    );
    await createPackage(
      path.join(nodeModulesRoot, "@microsoft/copilot-sdk/node_modules"),
      "koffi",
      { name: "koffi", version: "3.3.8" },
    );
    await createPackage(
      path.join(nodeModulesRoot, "@microsoft/copilot-sdk/node_modules/@koromix"),
      "koffi-darwin-arm64",
      { name: "@koromix/koffi-darwin-arm64", version: "3.3.8" },
      { "darwin_arm64/koffi.node": machOHeaderBytes("arm64", 8) },
    );
    await createPackage(
      path.join(nodeModulesRoot, "@github"),
      "copilot",
      { name: "@github/copilot", version: "1.0.0" },
    );

    const removed = await pruneBundledCopilotRuntimePackages(nodeModulesRoot);
    assert.deepEqual(removed, [
      "node_modules/@microsoft/copilot-sdk-darwin-arm64",
      "node_modules/@microsoft/copilot-sdk/node_modules/@microsoft/copilot-sdk-darwin-x64",
    ]);
    await assert.rejects(
      fsp.access(path.join(nodeModulesRoot, "@microsoft", "copilot-sdk-darwin-arm64")),
    );
    await assert.rejects(
      fsp.access(
        path.join(
          nodeModulesRoot,
          "@microsoft",
          "copilot-sdk",
          "node_modules",
          "@microsoft",
          "copilot-sdk-darwin-x64",
        ),
      ),
    );
    await fsp.access(
      path.join(
        nodeModulesRoot,
        "@microsoft",
        "copilot-sdk",
        "node_modules",
        "@koromix",
        "koffi-darwin-arm64",
        "darwin_arm64",
        "koffi.node",
      ),
    );
    await fsp.access(path.join(nodeModulesRoot, "@github", "copilot", "package.json"));
  } finally {
    await fsp.rm(workspace, { recursive: true, force: true });
  }
});

test("pinned Copilot SDK exposes CLI runtimes only as optional dependencies", async () => {
  const lock = JSON.parse(await fsp.readFile("package-lock.json", "utf8"));
  const sdk = lock.packages["node_modules/@microsoft/copilot-sdk"];
  assert.ok(sdk);
  assert.deepEqual(Object.keys(sdk.dependencies).sort(), [
    "koffi",
    "lossless-json",
    "vscode-jsonrpc",
    "zod",
  ]);
  assert.equal(sdk.dependencies["@github/copilot"], undefined);
  assert.equal(sdk.optionalDependencies["@microsoft/copilot-sdk-darwin-arm64"], "2.0.16");
  assert.equal(sdk.optionalDependencies["@microsoft/copilot-sdk-darwin-x64"], "2.0.16");
  const koffi = lock.packages["node_modules/@microsoft/copilot-sdk/node_modules/koffi"];
  assert.ok(koffi.optionalDependencies["@koromix/koffi-darwin-arm64"]);
  assert.ok(koffi.optionalDependencies["@koromix/koffi-darwin-x64"]);
  assert.equal(
    Object.keys(lock.packages).some((name) => name.includes("@github/copilot")),
    false,
  );
});

test("offline builder rejects a dependency native module with the wrong architecture", async () => {
  const fixture = await createFixture();
  try {
    await assert.rejects(
      () =>
        buildOfflineArtifacts({
          sourceRoot: fixture.sourceRoot,
          outputDir: fixture.outputDir,
          cacheDir: fixture.cacheDir,
          archs: ["arm64"],
          prepareInputs: fixture.prepareInputs,
          stageDependencies: async (args) => {
            await fixture.stageDependencies(args);
            await writeFile(
              path.join(args.stageRoot, "node_modules", "native-fixture"),
              "native.node",
              machOHeaderBytes("x64", 8),
            );
          },
        }),
      /does not support arm64/,
    );
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("offline builder rejects bundled Copilot CLI packages and binaries", async () => {
  for (const forbiddenPath of [
    "node_modules/@microsoft/copilot-sdk-darwin-arm64/package.json",
    "node_modules/@microsoft/copilot-sdk/node_modules/@github/copilot/package.json",
  ]) {
    const fixture = await createFixture();
    try {
      await assert.rejects(
        () =>
          buildOfflineArtifacts({
            sourceRoot: fixture.sourceRoot,
            outputDir: fixture.outputDir,
            cacheDir: fixture.cacheDir,
            archs: ["arm64"],
            prepareInputs: fixture.prepareInputs,
            stageDependencies: async (args) => {
              await fixture.stageDependencies(args);
              await writeFile(args.stageRoot, forbiddenPath, "{}\n");
            },
          }),
        /dependency tree contains bundled Copilot CLI payload/,
      );
    } finally {
      await fsp.rm(fixture.workspace, { recursive: true, force: true });
    }
  }

  const binaryFixture = await createFixture();
  try {
    await assert.rejects(
      () =>
        buildOfflineArtifacts({
          sourceRoot: binaryFixture.sourceRoot,
          outputDir: binaryFixture.outputDir,
          cacheDir: binaryFixture.cacheDir,
          archs: ["arm64"],
          prepareInputs: binaryFixture.prepareInputs,
          stageDependencies: async (args) => {
            await binaryFixture.stageDependencies(args);
            await writeFile(args.stageRoot, "runtime/bin/copilot", machOHeaderBytes("arm64", 2), 0o755);
          },
        }),
      /generated archive contains bundled Copilot CLI payload/,
    );
  } finally {
    await fsp.rm(binaryFixture.workspace, { recursive: true, force: true });
  }
});
