import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildOfflineArtifacts,
  inspectZip,
  machOHeaderBytes,
  readZipEntry,
} from "../scripts/build-offline.js";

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

async function createFixture({ version = "0.1.2" } = {}) {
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
  await writeFile(sourceRoot, ".env", "SECRET=not-shipped\n");
  await writeFile(sourceRoot, ".git/HEAD", "ref: refs/heads/main\n");
  await writeFile(sourceRoot, "test/hidden.test.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, "scripts/smoke-copilot.js", "throw new Error('not shipped');\n");
  await writeFile(sourceRoot, "scripts/build-offline.js", "throw new Error('not shipped');\n");

  for (const arch of ["arm64", "x64"]) {
    await writeFile(inputsRoot, `node-${arch}`, machOHeaderBytes(arch, 2));
    await writeFile(inputsRoot, `copilot-${arch}`, machOHeaderBytes(arch, 2));
    await writeFile(inputsRoot, `node-${arch}.LICENSE`, `Node license ${arch}\n`);
    await writeFile(inputsRoot, `copilot-${arch}.LICENSE.md`, `Copilot license ${arch}\n`);
  }

  async function prepareInputs({ arch, spec }) {
    return {
      nodeBinaryPath: path.join(inputsRoot, `node-${arch}`),
      nodeLicensePath: path.join(inputsRoot, `node-${arch}.LICENSE`),
      copilotBinaryPath: path.join(inputsRoot, `copilot-${arch}`),
      copilotLicensePath: path.join(inputsRoot, `copilot-${arch}.LICENSE.md`),
      nodeVersion: spec.node.version,
      copilotVersion: spec.copilot.version,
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
      { name: "@microsoft/copilot-sdk", version: "2.0.16", license: "MIT" },
      { LICENSE: "MIT Copilot SDK license\n", "dist/index.js": "export {};\n" },
    );
    await createPackage(
      root,
      `@microsoft/copilot-sdk-darwin-${arch}`,
      { name: `@microsoft/copilot-sdk-darwin-${arch}`, version: "2.0.16", license: "MIT" },
      {
        [`prebuilds/darwin-${arch}/runtime.node`]: machOHeaderBytes(arch, 8),
        [`prebuilds/darwin-${arch}/copilot-runtime`]: machOHeaderBytes(arch, 2),
        [`ripgrep/bin/darwin-${otherArch}/rg`]: machOHeaderBytes(otherArch, 2),
        "prebuilds/OneAuthInterop.LICENSE.txt": "Microsoft component notice\n",
      },
    );
    await createPackage(
      path.join(root, "@microsoft/copilot-sdk/node_modules"),
      `@koromix/koffi-darwin-${arch}`,
      { name: `@koromix/koffi-darwin-${arch}`, version: "3.3.8", license: "MIT" },
      { "darwin/dummy.node": machOHeaderBytes(arch, 8), LICENSE: "MIT Koffi license\n" },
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

test("package, lockfile, README, and downloader share the 0.1.2 release version", async () => {
  const packageJson = JSON.parse(await fsp.readFile(path.join(REPO_ROOT_FROM_TEST, "package.json"), "utf8"));
  const lock = JSON.parse(await fsp.readFile(path.join(REPO_ROOT_FROM_TEST, "package-lock.json"), "utf8"));
  const version = packageJson.version;
  assert.equal(version, "0.1.2");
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
  const fixture = await createFixture({ version: "0.1.2" });
  try {
    const result = await buildOfflineArtifacts({
      sourceRoot: fixture.sourceRoot,
      outputDir: fixture.outputDir,
      cacheDir: fixture.cacheDir,
      archs: ["arm64", "x64"],
      prepareInputs: fixture.prepareInputs,
      stageDependencies: fixture.stageDependencies,
    });

    assert.equal(result.version, "0.1.2");
    assert.equal(result.artifacts.length, 2);
    assert.deepEqual(result.artifacts.map((artifact) => artifact.arch), ["arm64", "x64"]);

    for (const artifact of result.artifacts) {
      const expectedName = `lark-bridge-mac-0.1.2-macos-${artifact.arch}.zip`;
      assert.equal(path.basename(artifact.zipPath), expectedName);
      assert.deepEqual(await inspectZip(artifact.zipPath), await inspectZip(artifact.zipPath));

      const entries = await inspectZip(artifact.zipPath);
      const byName = new Map(entries.map((entry) => [entry.name, entry]));
      assert.equal(byName.get("LarkBridge/安装.command")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/runtime/bin/node")?.mode, 0o755);
      assert.equal(byName.get("LarkBridge/runtime/bin/copilot")?.mode, 0o755);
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
        "LarkBridge/src/index.js",
        "LarkBridge/src/bridge.js",
        "LarkBridge/scripts/install.js",
        "LarkBridge/scripts/lib/common.js",
        "LarkBridge/scripts/status-mac.sh",
        "LarkBridge/scripts/uninstall-mac.sh",
        "LarkBridge/licenses/node/LICENSE",
        "LarkBridge/licenses/copilot/LICENSE.md",
        "LarkBridge/licenses/npm/larksuiteoapi__node-sdk@1.78.0/LICENSE",
        "LarkBridge/licenses/npm/microsoft__copilot-sdk-darwin-${arch}@2.0.16/prebuilds/OneAuthInterop.LICENSE.txt".replace("${arch}", artifact.arch),
        "LarkBridge/THIRD_PARTY_NOTICES.md",
        "LarkBridge/offline-manifest.json",
        "LarkBridge/SHA256SUMS",
      ]) {
        assert.ok(byName.has(required), `missing ${required}`);
      }

      for (const forbidden of [
        "LarkBridge/config.json",
        "LarkBridge/src/config.json",
        "LarkBridge/src/delivery.js",
        "LarkBridge/src/copilot-tools.js",
        "LarkBridge/.env",
        "LarkBridge/.git/HEAD",
        "LarkBridge/test/hidden.test.js",
        "LarkBridge/scripts/smoke-copilot.js",
        "LarkBridge/scripts/build-offline.js",
        "LarkBridge/node_modules/.bin/lark-bridge",
        "LarkBridge/node_modules/.package-lock.json",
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
      assert.equal(manifest.version, "0.1.2");
      assert.equal(manifest.arch, artifact.arch);
      assert.equal(manifest.platform, "darwin");
      assert.equal(manifest.rootDirectory, "LarkBridge");
      assert.equal(manifest.node.version, "26.15.1");
      assert.equal(manifest.node.path, "runtime/bin/node");
      assert.equal(manifest.node.mode, "0755");
      assert.equal(manifest.copilot.version, "1.0.129");
      assert.equal(manifest.copilot.path, "runtime/bin/copilot");
      assert.equal(manifest.copilot.mode, "0755");
      const otherArch = artifact.arch === "arm64" ? "x64" : "arm64";
      assert.ok(
        manifest.dependencies.prunedForeignArchitecturePaths.includes(
          `node_modules/@microsoft/copilot-sdk-darwin-${artifact.arch}/ripgrep/bin/darwin-${otherArch}`,
        ),
      );
      assert.equal(
        entries.some((entry) =>
          entry.name.includes(`copilot-sdk-darwin-${artifact.arch}/ripgrep/bin/darwin-${otherArch}/`),
        ),
        false,
      );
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
            await fsp.writeFile(
              path.join(
                args.stageRoot,
                "node_modules",
                "@microsoft",
                "copilot-sdk-darwin-arm64",
                "prebuilds",
                "darwin-arm64",
                "runtime.node",
              ),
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
