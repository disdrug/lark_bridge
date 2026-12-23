import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  REQUIRED_RUNTIME_FILES,
  RETIRED_RUNTIME_FILES,
  detectHostArchitecture,
  parseOfflineManifest,
} from "../scripts/lib/offline.js";

const BASE_MANIFEST = {
  schemaVersion: 1,
  version: "0.1.2",
  arch: "arm64",
  platform: "darwin",
  rootDirectory: "LarkBridge",
  node: {
    version: "26.15.1",
    path: "runtime/bin/node",
    mode: "0755",
  },
};

test("offline manifest validates the pack contract and package version", () => {
  const parsed = parseOfflineManifest(JSON.stringify(BASE_MANIFEST), {
    expectedVersion: "0.1.2",
  });
  assert.deepEqual(parsed, {
    schemaVersion: 1,
    version: "0.1.2",
    arch: "arm64",
    platform: "darwin",
    rootDirectory: "LarkBridge",
    node: {
      version: "26.15.1",
      relativePath: "runtime/bin/node",
    },
  });

  assert.deepEqual(
    parseOfflineManifest(
      JSON.stringify({
        ...BASE_MANIFEST,
        copilot: {
          version: "1.0.129",
          path: "runtime/bin/copilot",
          mode: "0755",
        },
      }),
    ),
    parsed,
  );

  assert.throws(
    () =>
      parseOfflineManifest(
        JSON.stringify({ ...BASE_MANIFEST, version: "0.1.0" }),
        { expectedVersion: "0.1.2" },
      ),
    (error) => error.code === "OFFLINE_VERSION_MISMATCH",
  );
  assert.throws(
    () =>
      parseOfflineManifest(
        JSON.stringify({ ...BASE_MANIFEST, platform: "linux" }),
      ),
    (error) => error.code === "OFFLINE_MANIFEST_INVALID",
  );
  assert.throws(
    () =>
      parseOfflineManifest(
        JSON.stringify({
          ...BASE_MANIFEST,
          node: { ...BASE_MANIFEST.node, mode: "0777" },
        }),
      ),
    (error) => error.code === "OFFLINE_MANIFEST_INVALID",
  );
});

test("host architecture detection distinguishes Apple Silicon, Rosetta and Intel", () => {
  assert.equal(
    detectHostArchitecture({
      platform: "darwin",
      spawn(command) {
        return {
          status: 0,
          stdout: command.endsWith("sysctl") ? "1\n" : "x86_64\n",
        };
      },
    }),
    "arm64",
  );
  assert.equal(
    detectHostArchitecture({
      platform: "darwin",
      spawn(command) {
        if (command.endsWith("sysctl")) {
          return { status: 1, stdout: "" };
        }
        return { status: 0, stdout: "x86_64\n" };
      },
    }),
    "x64",
  );
  assert.equal(
    detectHostArchitecture({
      platform: "darwin",
      spawn(command) {
        if (command.endsWith("sysctl")) {
          return { status: 1, stdout: "" };
        }
        return { status: 0, stdout: "arm64\n" };
      },
    }),
    "arm64",
  );
});

test("deployed runtime files include the new modules and every local import dependency", async () => {
  const required = new Set(REQUIRED_RUNTIME_FILES);
  for (const relative of [
    "prompt.md",
    "src/memory.js",
    "src/usage.js",
    "src/session-browser.js",
    "src/session-cards.js",
    "src/session-integration.js",
    "src/owner-binding.js",
  ]) {
    assert.equal(required.has(relative), true, relative);
    await fsp.access(fileURLToPath(new URL(`../${relative}`, import.meta.url)));
  }
  for (const retired of RETIRED_RUNTIME_FILES) {
    assert.equal(required.has(retired), false, retired);
  }

  const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
  const visited = new Set();
  async function visit(relativePath) {
    const normalized = `src/${relativePath.replaceAll("\\", "/")}`;
    if (visited.has(normalized)) {
      return;
    }
    visited.add(normalized);
    assert.equal(required.has(normalized), true, normalized);
    const text = await fsp.readFile(path.join(sourceRoot, relativePath), "utf8");
    for (const match of text.matchAll(
      /(?:from\s+|import\s*\(\s*|import\s+)["'](\.\/[^"']+)["']/gu,
    )) {
      const imported = path.posix.normalize(
        path.posix.join(path.posix.dirname(relativePath), match[1]),
      );
      await visit(imported);
    }
  }
  await visit("index.js");
});

test(
  "macOS node selector checks Mach-O headers without Xcode command line tools",
  { skip: process.platform === "win32" && !existsSync("/bin/sh") },
  async (t) => {
  const helperPath = fileURLToPath(
    new URL("../scripts/lib/select-node.sh", import.meta.url),
  );
  const helperText = await fsp.readFile(helperPath, "utf8");
  assert.equal(helperText.includes("lipo"), false);

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-node-select-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const binaryDirectory = path.join(root, "runtime", "bin");
  const nodePath = path.join(binaryDirectory, "node");
  await fsp.mkdir(binaryDirectory, { recursive: true });
  await fsp.writeFile(path.join(root, "offline-manifest.json"), "{}\n");

  const hostArchitecture =
    detectHostArchitecture() ??
    (process.arch === "arm64" ? "arm64" : "x64");
  const machoThin = (arch) =>
    Buffer.from(
      arch === "arm64"
        ? [0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]
        : [0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01],
    );
  const resolveNode = () =>
    spawnSync(
      "/bin/sh",
      [
        "-c",
        '. "$1"; resolve_larkbridge_node "$2"',
        "sh",
        helperPath,
        root,
      ],
      { encoding: "utf8" },
    );

  await fsp.writeFile(nodePath, machoThin(hostArchitecture), { mode: 0o755 });
  await fsp.chmod(nodePath, 0o755);
  const selected = resolveNode();
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout.trim(), nodePath);

  const otherArchitecture = hostArchitecture === "arm64" ? "x64" : "arm64";
  const fatArch = (arch) => {
    const entry = Buffer.alloc(20);
    entry.writeUInt32BE(arch === "arm64" ? 0x0100000c : 0x01000007, 0);
    return entry;
  };
  const fatBinary = Buffer.concat([
    Buffer.from("cafebabe00000002", "hex"),
    fatArch(otherArchitecture),
    fatArch(hostArchitecture),
  ]);
  await fsp.writeFile(nodePath, fatBinary, { mode: 0o755 });
  const selectedFromFat = resolveNode();
  assert.equal(selectedFromFat.status, 0, selectedFromFat.stderr);
  assert.equal(selectedFromFat.stdout.trim(), nodePath);

  await fsp.writeFile(
    nodePath,
    machoThin(hostArchitecture === "arm64" ? "x64" : "arm64"),
    { mode: 0o755 },
  );
  const mismatched = resolveNode();
  assert.equal(mismatched.status, 1);
  assert.match(mismatched.stderr, /architecture does not match this Mac/u);

  await fsp.writeFile(nodePath, "not a Mach-O executable\n", { mode: 0o755 });
  const invalid = resolveNode();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /not a valid Mach-O executable/u);
});
