import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "build-mac-local.sh");
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");
const PACKAGE_LOCK_PATH = path.join(REPO_ROOT, "package-lock.json");

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function toBashPath(value) {
  if (process.platform !== "win32") return value;
  return value
    .replace(/^([A-Za-z]):\\/, (_match, drive) => `/mnt/${drive.toLowerCase()}/`)
    .replaceAll("\\", "/");
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function writeFile(root, relative, contents, mode = 0o644) {
  const target = path.join(root, ...relative.split("/"));
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, contents);
  await fsp.chmod(target, mode);
  return target;
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

function fakeTool(body) {
  return `#!/bin/bash
set -euo pipefail
SELF_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
${body}
`;
}

function fakeBuildPkg(version, captureBash) {
  return `#!/bin/bash
set -euo pipefail
SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd -P)
cd "$REPO_ROOT"
printf '%s\\n' "$*" > ${shellQuote(captureBash)}/pkg-args.txt
printf '%s\\n' "$PWD" > ${shellQuote(captureBash)}/pkg-cwd.txt
[ "$#" -eq 1 ] && [ "$1" = "arm64" ]
ZIP_NAME="lark-bridge-mac-${version}-macos-arm64.zip"
[ -f "artifacts/offline/$ZIP_NAME" ]
[ -f "artifacts/offline/$ZIP_NAME.sha256" ]
mkdir -p artifacts/pkg
PKG_NAME="LarkBridge-${version}-macos-arm64.pkg"
printf 'synthetic arm64 PKG %s\\n' "$$" > "artifacts/pkg/$PKG_NAME"
(
  cd artifacts/pkg
  shasum -a 256 "$PKG_NAME" > "$PKG_NAME.sha256"
)
`;
}

async function createFixture(options = {}) {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "larkbridge-mac-local-test-"));
  const repo = path.join(workspace, "repo");
  const fakeBin = path.join(workspace, "fake-bin");
  const capture = path.join(fakeBin, "capture");
  const runTmp = path.join(workspace, "run-tmp");
  const userHome = path.join(workspace, "user-home");
  await Promise.all([
    fsp.mkdir(repo, { recursive: true }),
    fsp.mkdir(capture, { recursive: true }),
    fsp.mkdir(runTmp, { recursive: true }),
    fsp.mkdir(userHome, { recursive: true }),
  ]);

  const version = options.version ?? "0.1.3";
  const captureBash = toBashPath(capture);
  const source = await fsp.readFile(BUILD_SCRIPT, "utf8");
  await writeFile(repo, "scripts/build-mac-local.sh", source, 0o755);
  await writeFile(
    repo,
    "package.json",
    `${JSON.stringify(
      {
        name: "larkbridge-mac-local-test",
        version,
        private: true,
        type: "module",
        scripts: { "build:mac-local": "bash scripts/build-mac-local.sh" },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(repo, "scripts/build-offline.js", "// handled by the fake node tool\n");
  await writeFile(repo, "scripts/build-pkg.sh", fakeBuildPkg(version, captureBash), 0o755);
  await writeFile(repo, ".cache/offline-build/sentinel.txt", "keep-cache\n");
  await writeFile(repo, "artifacts/offline/keep.txt", "keep-offline\n");
  await writeFile(repo, "artifacts/pkg/keep.txt", "keep-pkg\n");

  await writeFile(fakeBin, "machine", "arm64\n");
  await writeFile(fakeBin, "proc-translated", "0\n");
  await writeFile(fakeBin, "node-archs", "arm64\n");
  await writeFile(fakeBin, "manifest-version", `${version}\n`);
  await writeFile(fakeBin, "manifest-arch", "arm64\n");
  await writeFile(fakeBin, "payload-version", `${version}\n`);
  await writeFile(fakeBin, "bundle-version", `${version}\n`);

  const tools = {
    uname: fakeTool(`
if [ "$#" -eq 1 ] && [ "$1" = "-m" ]; then
  cat "$SELF_DIR/machine"
else
  printf 'Darwin\\n'
fi
`),
    sysctl: fakeTool(`
[ "$#" -eq 2 ] && [ "$1" = "-in" ]
case "$2" in
  sysctl.proc_translated) cat "$SELF_DIR/proc-translated" ;;
  *) exit 1 ;;
esac
`),
    node: fakeTool(`
printf '%s\\n' "$@" > ${shellQuote(captureBash)}/offline-args.txt
[ "$#" -ge 7 ]
[ "$2" = "--arch" ] && [ "$3" = "arm64" ]
[ "$4" = "--output" ]
OUTPUT=$5
[ "$6" = "--cache" ]
mkdir -p "$OUTPUT"
ZIP_NAME="lark-bridge-mac-${version}-macos-arm64.zip"
printf 'synthetic offline arm64 payload %s\\n' "$$" > "$OUTPUT/$ZIP_NAME"
(
  cd "$OUTPUT"
  shasum -a 256 "$ZIP_NAME" > "$ZIP_NAME.sha256"
)
`),
    lipo: fakeTool(`
[ "$#" -eq 2 ] && [ "$1" = "-archs" ]
[ "$(basename "$2")" = "node" ]
cat "$SELF_DIR/node-archs"
`),
    plutil: fakeTool(`
[ "$#" -eq 6 ] && [ "$1" = "-extract" ] && [ "$3" = "raw" ] && [ "$4" = "-o" ] && [ "$5" = "-" ]
KEY=$2
FILE=$6
BASE=$(basename "$FILE")
case "$KEY:$BASE" in
  version:offline-manifest.json) cat "$SELF_DIR/manifest-version" ;;
  arch:offline-manifest.json) cat "$SELF_DIR/manifest-arch" ;;
  version:package.json) cat "$SELF_DIR/payload-version" ;;
  CFBundleShortVersionString:Info.plist) cat "$SELF_DIR/bundle-version" ;;
  *) exit 77 ;;
esac
`),
    pkgutil: fakeTool(`
[ "$#" -eq 3 ] && [ "$1" = "--expand-full" ]
[ -f "$2" ]
TARGET=$3
[ ! -e "$TARGET" ]
APP="$TARGET/Payload/Applications/LarkBridge.app"
ROOT="$APP/Contents/Resources/LarkBridge"
mkdir -p "$APP/Contents/MacOS" "$ROOT/src" "$ROOT/scripts/lib" "$ROOT/runtime/bin" \
  "$ROOT/node_modules/@microsoft/copilot-sdk" "$ROOT/node_modules/@larksuiteoapi/node-sdk"
printf 'plist\\n' > "$APP/Contents/Info.plist"
printf '#!/bin/sh\\nexit 0\\n' > "$APP/Contents/MacOS/LarkBridge"
printf '{}\\n' > "$ROOT/offline-manifest.json"
printf '{}\\n' > "$ROOT/package.json"
printf '{}\\n' > "$ROOT/package-lock.json"
: > "$ROOT/SHA256SUMS"
printf 'export function main() {}\\n' > "$ROOT/src/index.js"
: > "$ROOT/scripts/install.js"
printf '#!/bin/sh\\n' > "$ROOT/scripts/install-mac.sh"
printf '#!/bin/sh\\n' > "$ROOT/scripts/lib/select-node.sh"
printf '{}\\n' > "$ROOT/node_modules/@microsoft/copilot-sdk/package.json"
printf '{}\\n' > "$ROOT/node_modules/@larksuiteoapi/node-sdk/package.json"
cat > "$ROOT/runtime/bin/node" <<'RUNTIME_NODE'
#!/bin/bash
set -euo pipefail
[ "$#" -ge 5 ]
[ "$1" = "--input-type=module" ]
[ "$2" = "-e" ]
case "$4" in
  */offline-manifest.json) ;;
  *) exit 76 ;;
esac
case "$5" in
  */src/index.js) ;;
  *) exit 76 ;;
esac
printf '%s\\n' "$HOME" > ${shellQuote(captureBash)}/runtime-home.txt
printf '%s\\n' "\${TMPDIR:-}" > ${shellQuote(captureBash)}/runtime-tmp.txt
printf '%s\\n' "$PWD" > ${shellQuote(captureBash)}/runtime-cwd.txt
printf '%s\\n' "$4" > ${shellQuote(captureBash)}/runtime-manifest.txt
printf '%s\\n' "$5" > ${shellQuote(captureBash)}/runtime-entry.txt
printf '%s\\n' "\${XDG_CONFIG_HOME:-}" > ${shellQuote(captureBash)}/runtime-config.txt
printf '%s\\n' "\${COPILOT_HOME:-}" > ${shellQuote(captureBash)}/runtime-copilot.txt
exit 0
RUNTIME_NODE
chmod 0755 "$APP/Contents/MacOS/LarkBridge" "$ROOT/runtime/bin/node" "$ROOT/scripts/install-mac.sh"
`),
  };

  for (const [name, body] of Object.entries(tools)) {
    await writeFile(fakeBin, name, body, 0o755);
  }

  return {
    workspace,
    repo,
    fakeBin,
    capture,
    runTmp,
    userHome,
    version,
    pkgName: `LarkBridge-${version}-macos-arm64.pkg`,
    shaName: `LarkBridge-${version}-macos-arm64.pkg.sha256`,
  };
}

function runBuilder(fixture, args = []) {
  const argsSuffix = args.length > 0 ? ` ${args.map(shellQuote).join(" ")}` : "";
  if (process.platform === "win32") {
    const command = [
      `cd ${shellQuote(toBashPath(fixture.repo))}`,
      `export PATH=${shellQuote(`${toBashPath(fixture.fakeBin)}:/usr/bin:/bin`)}`,
      `export TMPDIR=${shellQuote(toBashPath(fixture.runTmp))}`,
      `export HOME=${shellQuote(toBashPath(fixture.userHome))}`,
      `bash scripts/build-mac-local.sh${argsSuffix}`,
    ].join(" && ");
    return spawnSync("bash", ["-c", command], { encoding: "utf8" });
  }
  return spawnSync(
    "/bin/bash",
    [path.join(fixture.repo, "scripts", "build-mac-local.sh"), ...args],
    {
      cwd: fixture.repo,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture.fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        TMPDIR: fixture.runTmp,
        HOME: fixture.userHome,
      },
    },
  );
}

async function readCapture(fixture, name) {
  return fsp.readFile(path.join(fixture.capture, name), "utf8");
}

test("build-mac-local entry is LF-only, macOS Bash 3.2 compatible, arm64-only, and wired into npm", async () => {
  const source = await fsp.readFile(BUILD_SCRIPT, "utf8");
  assert.equal(source.includes("\r"), false);
  assert.match(source, /^#!\/bin\/bash\n/);
  assert.doesNotMatch(source, /\b(mapfile|readarray)\b|declare\s+-A|\$\{[^}]+,,\}/);
  assert.doesNotMatch(source, /\b(sudo|xattr|spctl|launchctl|curl|gh)\b|npm\s+publish|git\s+push|\binstaller\b/);
  assert.match(source, /node "\$OFFLINE_BUILDER" --arch arm64 --output "\$OFFLINE_DIR" --cache "\$REPO_ROOT\/\.cache\/offline-build"/);
  assert.match(source, /bash "\$PKG_REPO\/scripts\/build-pkg\.sh" arm64/);
  assert.doesNotMatch(source, /--arch\s+(?:all|x64)\b|build-pkg\.sh["']?\s+x64\b/);
  assert.match(source, /sysctl -in sysctl\.proc_translated/);
  assert.match(source, /Rosetta/);
  assert.match(source, /env -i[\s\S]*HOME="\$RUNTIME_HOME"[\s\S]*TMPDIR="\$RUNTIME_TMP"/);
  assert.match(source, /process\.platform !== "darwin" \|\|\s+process\.arch !== "arm64"/);
  assert.match(source, /await import\(pathToFileURL\(entryPath\)\.href\)/);
  assert.match(source, /manifest\.node\?\.version !== process\.versions\.node/);
  assert.match(source, /typeof entry\.main !== "function"/);

  const syntax = spawnSync(
    process.platform === "win32" ? "bash" : "/bin/bash",
    ["-n", toBashPath(BUILD_SCRIPT)],
    { encoding: "utf8" },
  );
  assert.equal(syntax.status, 0, syntax.stderr);

  const packageJson = JSON.parse(await fsp.readFile(PACKAGE_JSON_PATH, "utf8"));
  const packageLock = JSON.parse(await fsp.readFile(PACKAGE_LOCK_PATH, "utf8"));
  assert.equal(packageJson.version, "0.1.3");
  assert.equal(packageLock.version, "0.1.3");
  assert.equal(packageLock.packages[""].version, "0.1.3");
  assert.equal(packageJson.scripts["build:mac-local"], "bash scripts/build-mac-local.sh");
  assert.equal(packageJson.scripts["test:build-mac-local"], "node --test test/build-mac-local.test.js");
});

test("native arm64 build emits a dedicated directory with only the PKG and checksum", async () => {
  const fixture = await createFixture();
  try {
    const result = runBuilder(fixture);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const outputDir = path.join(fixture.repo, "artifacts", "macos-arm64", "0.1.3");
    assert.deepEqual((await fsp.readdir(outputDir)).sort(), [fixture.pkgName, fixture.shaName].sort());
    const packageBytes = await fsp.readFile(path.join(outputDir, fixture.pkgName));
    assert.equal(
      await fsp.readFile(path.join(outputDir, fixture.shaName), "utf8"),
      `${sha256(packageBytes)}  ${fixture.pkgName}\n`,
    );
    assert.match(result.stdout, /Directory:/);
    assert.match(result.stdout, /SHA-256:/);
    assert.ok(result.stdout.includes(toBashPath(outputDir)));

    const offlineArgs = (await readCapture(fixture, "offline-args.txt")).trim().split("\n");
    assert.equal(offlineArgs[1], "--arch");
    assert.equal(offlineArgs[2], "arm64");
    assert.equal(offlineArgs[3], "--output");
    assert.ok(offlineArgs[4].includes("/larkbridge-mac-local."));
    assert.equal(offlineArgs[5], "--cache");
    assert.ok(offlineArgs[6].endsWith("/repo/.cache/offline-build"));

    assert.equal((await readCapture(fixture, "pkg-args.txt")).trim(), "arm64");
    const pkgCwd = (await readCapture(fixture, "pkg-cwd.txt")).trim();
    assert.ok(pkgCwd.includes("/larkbridge-mac-local."));
    assert.notEqual(pkgCwd, toBashPath(fixture.repo));

    const runTmpBash = toBashPath(fixture.runTmp);
    const runtimeHome = (await readCapture(fixture, "runtime-home.txt")).trim();
    const runtimeTmp = (await readCapture(fixture, "runtime-tmp.txt")).trim();
    const runtimeCwd = (await readCapture(fixture, "runtime-cwd.txt")).trim();
    assert.ok(runtimeHome.startsWith(`${runTmpBash}/larkbridge-mac-local.`));
    assert.ok(runtimeHome.endsWith("/runtime-home"));
    assert.notEqual(runtimeHome, toBashPath(fixture.userHome));
    assert.ok(runtimeTmp.startsWith(`${runTmpBash}/larkbridge-mac-local.`));
    assert.ok(runtimeTmp.endsWith("/runtime-tmp"));
    assert.ok(runtimeCwd.endsWith("/runtime-cwd"));
    assert.ok((await readCapture(fixture, "runtime-manifest.txt")).trim().endsWith("/offline-manifest.json"));
    assert.ok((await readCapture(fixture, "runtime-entry.txt")).trim().endsWith("/src/index.js"));
    assert.ok((await readCapture(fixture, "runtime-config.txt")).trim().endsWith("/runtime-config"));
    assert.ok((await readCapture(fixture, "runtime-copilot.txt")).trim().endsWith("/runtime-copilot"));

    assert.equal(await fsp.readFile(path.join(fixture.repo, ".cache/offline-build/sentinel.txt"), "utf8"), "keep-cache\n");
    assert.equal(await fsp.readFile(path.join(fixture.repo, "artifacts/offline/keep.txt"), "utf8"), "keep-offline\n");
    assert.equal(await fsp.readFile(path.join(fixture.repo, "artifacts/pkg/keep.txt"), "utf8"), "keep-pkg\n");
    assert.deepEqual(await fsp.readdir(path.join(fixture.repo, "artifacts/pkg")), ["keep.txt"]);
    assert.deepEqual(await fsp.readdir(path.join(fixture.repo, "artifacts/offline")), ["keep.txt"]);
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("repeat builds preserve existing same-version and non-owned files", async () => {
  const fixture = await createFixture();
  try {
    const existingDir = path.join(fixture.repo, "artifacts", "macos-arm64", "0.1.3");
    await writeFile(existingDir, fixture.pkgName, "user-owned package\n");
    await writeFile(existingDir, fixture.shaName, "user-owned checksum\n");

    const first = runBuilder(fixture);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.equal(await fsp.readFile(path.join(existingDir, fixture.pkgName), "utf8"), "user-owned package\n");
    assert.equal(await fsp.readFile(path.join(existingDir, fixture.shaName), "utf8"), "user-owned checksum\n");
    assert.deepEqual(
      (await fsp.readdir(path.join(fixture.repo, "artifacts", "macos-arm64", "0.1.3-2"))).sort(),
      [fixture.pkgName, fixture.shaName].sort(),
    );

    const second = runBuilder(fixture);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.deepEqual(
      (await fsp.readdir(path.join(fixture.repo, "artifacts", "macos-arm64", "0.1.3-3"))).sort(),
      [fixture.pkgName, fixture.shaName].sort(),
    );
    assert.equal(await fsp.readFile(path.join(existingDir, fixture.pkgName), "utf8"), "user-owned package\n");
    assert.equal(await fsp.readFile(path.join(existingDir, fixture.shaName), "utf8"), "user-owned checksum\n");
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("entry rejects architecture arguments, Rosetta, and Intel Macs", async () => {
  const fixture = await createFixture();
  try {
    const help = runBuilder(fixture, ["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /artifacts\/macos-arm64/);
    assert.match(help.stdout, /Rosetta/);

    const badArgument = runBuilder(fixture, ["x64"]);
    assert.equal(badArgument.status, 2);
    assert.match(badArgument.stderr, /Usage:/);

    await writeFile(fixture.fakeBin, "machine", "x86_64\n");
    await writeFile(fixture.fakeBin, "proc-translated", "1\n");
    await writeFile(fixture.fakeBin, "hw-arm64", "1\n");
    const rosetta = runBuilder(fixture);
    assert.notEqual(rosetta.status, 0);
    assert.match(rosetta.stderr, /Rosetta/);
    assert.match(rosetta.stderr, /native Apple Silicon arm64 terminal/);

    await writeFile(fixture.fakeBin, "proc-translated", "0\n");
    const intel = runBuilder(fixture);
    assert.notEqual(intel.status, 0);
    assert.match(intel.stderr, /Intel x86_64/);

    assert.equal(await pathExists(path.join(fixture.capture, "offline-args.txt")), false);
    assert.equal(await pathExists(path.join(fixture.repo, "artifacts", "macos-arm64")), false);
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("post-build verification rejects wrong Node architecture or version before publishing", async () => {
  const fixture = await createFixture();
  try {
    await writeFile(fixture.fakeBin, "node-archs", "x86_64\n");
    const wrongArch = runBuilder(fixture);
    assert.notEqual(wrongArch.status, 0);
    assert.match(wrongArch.stderr, /bundled Node\.js must be arm64 only/);
    assert.equal(await pathExists(path.join(fixture.repo, "artifacts", "macos-arm64")), false);

    await writeFile(fixture.fakeBin, "node-archs", "arm64\n");
    await writeFile(fixture.fakeBin, "manifest-version", "9.9.9\n");
    const wrongVersion = runBuilder(fixture);
    assert.notEqual(wrongVersion.status, 0);
    assert.match(wrongVersion.stderr, /offline manifest version mismatch/);
    assert.equal(await pathExists(path.join(fixture.repo, "artifacts", "macos-arm64")), false);
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});