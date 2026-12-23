import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "build-pkg.sh");

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function toBashPath(value) {
  if (process.platform !== "win32") return value;
  return value
    .replace(/^([A-Za-z]):\\/, (_match, drive) => `/mnt/${drive.toLowerCase()}/`)
    .replaceAll("\\", "/");
}

async function writeFile(root, relative, contents, mode = 0o644) {
  const target = path.join(root, ...relative.split("/"));
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, contents);
  await fsp.chmod(target, mode);
  return target;
}

async function listTreeEntries(root, relative = "") {
  const entries = await fsp.readdir(root, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
  const output = [];
  for (const entry of entries) {
    const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      output.push(`${entryRelative}/`);
      output.push(
        ...(await listTreeEntries(path.join(root, entry.name), entryRelative)),
      );
    } else {
      output.push(entryRelative);
    }
  }
  return output;
}

function fakeTool(name, body) {
  return `#!/bin/bash\nset -euo pipefail\nSELF_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)\n${body}\n`;
}

async function installFakeTools(fakeBin) {
  await fsp.mkdir(fakeBin, { recursive: true });

  const tools = {
    uname: fakeTool("uname", `if [ -f "$SELF_DIR/uname-value" ]; then cat "$SELF_DIR/uname-value"; else printf 'Darwin\\n'; fi`),
    unzip: fakeTool("unzip", `
if [ -f "$SELF_DIR/fail-unzip" ]; then exit 89; fi
if [ "$1" != "-Z1" ] || [ "$#" -ne 2 ]; then
  echo "unexpected unzip arguments" >&2
  exit 88
fi
cat "$SELF_DIR/zip-members.txt"
`),
    ditto: fakeTool("ditto", `
if [ "$1" != "-x" ] || [ "$2" != "-k" ]; then
  echo "unexpected ditto arguments" >&2
  exit 90
fi
DEST=\${!#}
mkdir -p "$SELF_DIR/capture" "$DEST"
: > "$SELF_DIR/capture/ditto-called"
cp -R "$SELF_DIR/extract/." "$DEST/"
if [ -f "$SELF_DIR/inject-metadata-after-extract" ]; then
  printf 'finder metadata\n' > "$DEST/LarkBridge/.DS_Store"
fi
`),
    plutil: fakeTool("plutil", `
if [ "$1" != "-extract" ] || [ "$3" != "raw" ] || [ "$4" != "-o" ] || [ "$5" != "-" ]; then
  echo "unexpected plutil arguments" >&2
  exit 91
fi
KEY=$2
FILE=$6
VALUE=$(sed -n "s/^[[:space:]]*\\\"$KEY\\\"[[:space:]]*:[[:space:]]*\\\"\\([^\\\"]*\\)\\\".*/\\1/p" "$FILE" | sed -n '1p')
if [ -z "$VALUE" ]; then exit 1; fi
printf '%s\n' "$VALUE"
`),
    lipo: fakeTool("lipo", `
FILE=\${!#}
BASE=$(basename "$FILE")
if [ "$BASE" = "node" ] && [ -f "$SELF_DIR/node-arch" ]; then
  cat "$SELF_DIR/node-arch"
else
  echo "unexpected architecture probe for $FILE" >&2
  exit 92
fi
`),
    pkgutil: fakeTool("pkgutil", `
if [ "$1" = "--payload-files" ]; then
  cat "$SELF_DIR/payload-paths.txt"
  exit 0
fi
echo "unexpected pkgutil arguments" >&2
exit 93
`),
  };

  tools.pkgbuild = fakeTool("pkgbuild", `
CAPTURE="$SELF_DIR/capture"
mkdir -p "$CAPTURE"
printf '%s\\n' "$@" > "$CAPTURE/pkgbuild-args.txt"
ROOT=
COMPONENT_PLIST=
IDENTIFIER=
VERSION=
INSTALL_LOCATION=
OWNERSHIP=
OUTPUT=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) ROOT=$2; shift 2 ;;
    --component-plist) COMPONENT_PLIST=$2; shift 2 ;;
    --identifier) IDENTIFIER=$2; shift 2 ;;
    --version) VERSION=$2; shift 2 ;;
    --install-location) INSTALL_LOCATION=$2; shift 2 ;;
    --ownership) OWNERSHIP=$2; shift 2 ;;
    --scripts) echo "pkgbuild must not receive --scripts" >&2; exit 94 ;;
    --*) echo "unexpected pkgbuild option: $1" >&2; exit 95 ;;
    *) OUTPUT=$1; shift ;;
  esac
done
printf '%s' "$ROOT" > "$CAPTURE/root.txt"
printf '%s' "$COMPONENT_PLIST" > "$CAPTURE/component-plist-path.txt"
printf '%s' "$IDENTIFIER" > "$CAPTURE/identifier.txt"
printf '%s' "$VERSION" > "$CAPTURE/version.txt"
printf '%s' "$INSTALL_LOCATION" > "$CAPTURE/install-location.txt"
printf '%s' "$OWNERSHIP" > "$CAPTURE/ownership.txt"
cp "$COMPONENT_PLIST" "$CAPTURE/component.plist"
APP="$ROOT/Applications/LarkBridge.app"
cp "$APP/Contents/Info.plist" "$CAPTURE/Info.plist"
cp "$APP/Contents/MacOS/LarkBridge" "$CAPTURE/LarkBridge"
cp "$APP/Contents/Resources/LarkBridge/offline-manifest.json" "$CAPTURE/offline-manifest.json"
cp "$APP/Contents/Resources/LarkBridge/scripts/lib/select-node.sh" "$CAPTURE/select-node.sh"
find "$ROOT" -type f \\( -name preinstall -o -name postinstall \\) -print > "$CAPTURE/payload-pkg-scripts.txt"
if [ -f "$SELF_DIR/fail-pkgbuild" ]; then exit 96; fi
printf 'synthetic component package for tests\\n' > "$OUTPUT"
`);

  tools.productbuild = fakeTool("productbuild", `
if [ -f "$SELF_DIR/fail-productbuild" ]; then exit 97; fi
CAPTURE="$SELF_DIR/capture"
mkdir -p "$CAPTURE"
printf '%s\\n' "$@" > "$CAPTURE/productbuild-args.txt"
DIST=
PACKAGE_PATH=
OUTPUT=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --distribution) DIST=$2; shift 2 ;;
    --package-path) PACKAGE_PATH=$2; shift 2 ;;
    --sign|--resources)
      echo "unexpected productbuild option: $1" >&2
      exit 98
      ;;
    --*) echo "unexpected productbuild option: $1" >&2; exit 99 ;;
    *) OUTPUT=$1; shift ;;
  esac
done
printf '%s' "$DIST" > "$CAPTURE/distribution-path.txt"
printf '%s' "$PACKAGE_PATH" > "$CAPTURE/package-path.txt"
cp "$DIST" "$CAPTURE/Distribution.xml"
printf '/// synthetic unsigned product archive for tests %s\\n' "$(wc -c < "$DIST")" > "$OUTPUT"
`);

  for (const [name, body] of Object.entries(tools)) {
    await writeFile(fakeBin, name, body, 0o755);
  }
}
const DEFAULT_PAYLOAD_PATHS = [
  ".",
  "./Applications",
  "./Applications/LarkBridge.app",
  "./Applications/LarkBridge.app/Contents",
  "./Applications/LarkBridge.app/Contents/Info.plist",
  "./Applications/LarkBridge.app/Contents/MacOS",
  "./Applications/LarkBridge.app/Contents/MacOS/LarkBridge",
  "./Applications/LarkBridge.app/Contents/Resources/LarkBridge/offline-manifest.json",
  "./Applications/LarkBridge.app/Contents/Resources/LarkBridge/runtime/bin/node",
  "./Applications/LarkBridge.app/Contents/Resources/LarkBridge/node_modules/@microsoft/copilot-sdk/package.json",
  "./Applications/LarkBridge.app/Contents/Resources/LarkBridge/node_modules/@microsoft/copilot-sdk/node_modules/koffi/package.json",
  "./Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/lib/select-node.sh",
  "./Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install.js",
];

async function createFixture(options = {}) {
  const version = options.version ?? "0.1.2";
  const arch = options.arch ?? "arm64";
  const manifestVersion = options.manifestVersion ?? version;
  const manifestArch = options.manifestArch ?? arch;
  const nodeArch = options.nodeArch ?? (arch === "arm64" ? "arm64" : "x86_64");
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "lark-pkg-test-"));
  const repo = path.join(workspace, "repo");
  const offlineDir = path.join(repo, "artifacts", "offline");
  const fakeBin = path.join(workspace, "fake-bin");
  const extractRoot = path.join(fakeBin, "extract", "LarkBridge");
  const scriptTarget = await writeFile(
    repo,
    "scripts/build-pkg.sh",
    await fsp.readFile(BUILD_SCRIPT),
    0o755,
  );
  await writeFile(
    repo,
    "package.json",
    `${JSON.stringify({ name: "lark-bridge-mac", version, private: true }, null, 2)}\n`,
  );

  const zipName = `lark-bridge-mac-${version}-macos-${arch}.zip`;
  const zipBytes = Buffer.from(`synthetic offline zip ${version} ${arch}\n`);
  await writeFile(offlineDir, zipName, zipBytes);
  await writeFile(offlineDir, `${zipName}.sha256`, `${sha256(zipBytes)}  ${zipName}\n`);

  await installFakeTools(fakeBin);
  await fsp.mkdir(extractRoot, { recursive: true });
  await writeFile(
    extractRoot,
    "package.json",
    `${JSON.stringify({ name: "lark-bridge-mac", version, private: true, type: "module" }, null, 2)}\n`,
  );
  await writeFile(
    extractRoot,
    "package-lock.json",
    `${JSON.stringify({ name: "lark-bridge-mac", version, lockfileVersion: 3 }, null, 2)}\n`,
  );
  await writeFile(extractRoot, "prompt.md", "prompt {{WORKSPACE_PATH}}\n");
  const manifest = { schemaVersion: 1, version: manifestVersion, arch: manifestArch };
  if (options.manifestCopilot) manifest.copilot = "synthetic bundled copilot";
  await writeFile(
    extractRoot,
    "offline-manifest.json",
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(extractRoot, "runtime/bin/node", "synthetic bundled node\n", 0o755);
  await writeFile(extractRoot, "runtime/bin/Copilot Helper", "synthetic spaced path\n", 0o755);
  await writeFile(
    extractRoot,
    "node_modules/@microsoft/copilot-sdk/package.json",
    `${JSON.stringify({ name: "@microsoft/copilot-sdk", version: "2.0.16" }, null, 2)}\n`,
  );
  await writeFile(
    extractRoot,
    "node_modules/@microsoft/copilot-sdk/node_modules/koffi/package.json",
    `${JSON.stringify({ name: "koffi", version: "3.3.8" }, null, 2)}\n`,
  );
  await writeFile(
    extractRoot,
    `node_modules/@microsoft/copilot-sdk/node_modules/@koromix/koffi-darwin-${arch}/package.json`,
    `${JSON.stringify({ name: `@koromix/koffi-darwin-${arch}`, version: "3.3.8" }, null, 2)}\n`,
  );
  await writeFile(
    extractRoot,
    `node_modules/@microsoft/copilot-sdk/node_modules/@koromix/koffi-darwin-${arch}/darwin_${arch}/koffi.node`,
    "synthetic koffi native module\n",
  );
  if (options.runtimeCopilot) {
    await writeFile(extractRoot, "runtime/bin/copilot", "synthetic bundled copilot\n", 0o755);
  }
  if (options.copilotLicense) {
    await writeFile(extractRoot, "licenses/copilot/LICENSE.md", "synthetic bundled license\n");
  }
  for (const relative of options.bundledCopilotPackages ?? []) {
    await writeFile(extractRoot, relative, "{}\n");
  }
  await writeFile(
    extractRoot,
    "scripts/install-mac.sh",
    "#!/bin/sh\n. \"$SCRIPT_DIR/lib/select-node.sh\"\n",
    0o755,
  );
  await writeFile(extractRoot, "scripts/install.js", "export {};\n");
  await writeFile(
    extractRoot,
    "scripts/lib/select-node.sh",
    options.selectNodeText ?? "resolve_larkbridge_node() { printf '%s\\n' \"$1/runtime/bin/node\"; }\n",
  );
  await writeFile(extractRoot, "scripts/status-mac.sh", "#!/bin/sh\nexit 0\n", 0o755);
  await writeFile(extractRoot, "scripts/uninstall-mac.sh", "#!/bin/sh\nexit 0\n", 0o755);
  await writeFile(extractRoot, "安装.command", "#!/bin/sh\nexit 0\n", 0o755);

  if (options.appleDouble) {
    await writeFile(extractRoot, "runtime/bin/._node", "appledouble\n");
  }
  if (options.dsStore) {
    await writeFile(extractRoot, ".DS_Store", "finder metadata\n");
  }
  if (options.macOsMetadataDir) {
    await writeFile(extractRoot, "__MACOSX/placeholder", "metadata\n");
  }
  if (options.beforeChecksums) {
    await options.beforeChecksums(extractRoot);
  }

  const payloadFiles = [
    "package.json",
    "package-lock.json",
    "prompt.md",
    "offline-manifest.json",
    "runtime/bin/node",
    "runtime/bin/Copilot Helper",
    "node_modules/@microsoft/copilot-sdk/package.json",
    "node_modules/@microsoft/copilot-sdk/node_modules/koffi/package.json",
    `node_modules/@microsoft/copilot-sdk/node_modules/@koromix/koffi-darwin-${arch}/package.json`,
    `node_modules/@microsoft/copilot-sdk/node_modules/@koromix/koffi-darwin-${arch}/darwin_${arch}/koffi.node`,
    "scripts/install-mac.sh",
    "scripts/install.js",
    "scripts/lib/select-node.sh",
    "scripts/status-mac.sh",
    "scripts/uninstall-mac.sh",
    "安装.command",
    ...(options.appleDouble ? ["runtime/bin/._node"] : []),
    ...(options.dsStore ? [".DS_Store"] : []),
    ...(options.macOsMetadataDir ? ["__MACOSX/placeholder"] : []),
    ...(options.extraChecksumFiles ?? []),
  ];
  const checksumLines = [];
  for (const relative of [...new Set(payloadFiles)].sort()) {
    const bytes = await fsp.readFile(path.join(extractRoot, ...relative.split("/")));
    checksumLines.push(`${sha256(bytes)}  ${relative}`);
  }
  await writeFile(extractRoot, "SHA256SUMS", `${checksumLines.join("\n")}\n`);

  if (options.afterChecksums) {
    await options.afterChecksums(extractRoot);
  }

  const zipMembers = [
    "LarkBridge/",
    ...(await listTreeEntries(extractRoot)).map((entry) => `LarkBridge/${entry}`),
    ...(options.zipMembersExtra ?? []),
  ];
  await writeFile(fakeBin, "zip-members.txt", `${zipMembers.join("\n")}\n`);
  if (options.failUnzip) await writeFile(fakeBin, "fail-unzip", "1\n");
  if (options.injectMetadataAfterExtract) {
    await writeFile(fakeBin, "inject-metadata-after-extract", "1\n");
  }

  await writeFile(fakeBin, "node-arch", nodeArch);
  await writeFile(
    fakeBin,
    "payload-paths.txt",
    `${(options.payloadPaths ?? DEFAULT_PAYLOAD_PATHS).join("\n")}\n`,
  );
  if (options.uname) await writeFile(fakeBin, "uname-value", options.uname);
  if (options.failProductbuild) await writeFile(fakeBin, "fail-productbuild", "1\n");
  if (options.failPkgbuild) await writeFile(fakeBin, "fail-pkgbuild", "1\n");

  return {
    workspace,
    repo,
    offlineDir,
    fakeBin,
    extractRoot,
    scriptTarget,
    version,
    arch,
    zipName,
    outputName: `LarkBridge-${version}-macos-${arch}.pkg`,
  };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runBuilder(fixture, arch = fixture.arch) {
  if (process.platform === "win32") {
    const command = [
      `cd ${shellQuote(toBashPath(fixture.repo))}`,
      `export PATH=${shellQuote(`${toBashPath(fixture.fakeBin)}:/usr/bin:/bin`)}`,
      `bash scripts/build-pkg.sh ${shellQuote(arch)}`,
    ].join(" && ");
    return spawnSync("bash", ["-c", command], { encoding: "utf8" });
  }
  return spawnSync(
    "/bin/bash",
    [path.join(fixture.repo, "scripts", "build-pkg.sh"), arch],
    {
      cwd: fixture.repo,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture.fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
    },
  );
}

async function readCapture(fixture, relative) {
  return fsp.readFile(path.join(fixture.fakeBin, "capture", ...relative.split("/")), "utf8");
}

test("build-pkg.sh is LF-only, macOS Bash 3.2 compatible, and has no privilege or Gatekeeper bypass", async () => {
  const source = await fsp.readFile(BUILD_SCRIPT, "utf8");
  assert.equal(source.includes("\r"), false);
  assert.match(source, /^#!\/bin\/bash\n/);
  assert.doesNotMatch(source, /\b(mapfile|readarray)\b|declare\s+-A|\$\{[^}]+,,\}/);
  assert.doesNotMatch(source, /\bsudo\b|\bxattr\b|\bspctl\b|\blaunchctl\b/);
  assert.doesNotMatch(source, /--scripts|postinstall|scripts\/pkg/);
  assert.doesNotMatch(source, /pkgbuild[^\n]*scripts\/install|productbuild[^\n]*--sign/);
  const syntax = spawnSync(
    process.platform === "win32" ? "bash" : "/bin/bash",
    ["-n", toBashPath(BUILD_SCRIPT)],
    { encoding: "utf8" },
  );
  assert.equal(syntax.status, 0, syntax.stderr);
});

test("arm64 build verifies inputs, installs only the app bundle, disables relocation, and emits checksummed unsigned PKG", async () => {
  const fixture = await createFixture({ arch: "arm64" });
  try {
    const result = runBuilder(fixture);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const outputPkg = path.join(fixture.repo, "artifacts", "pkg", fixture.outputName);
    const outputSha = `${outputPkg}.sha256`;
    const pkgBytes = await fsp.readFile(outputPkg);
    assert.equal(await fsp.readFile(outputSha, "utf8"), `${sha256(pkgBytes)}  ${fixture.outputName}\n`);
    assert.equal(await readCapture(fixture, "identifier.txt"), "com.larkbridge.mac.pkg");
    assert.equal(await readCapture(fixture, "version.txt"), "0.1.2");
    assert.equal(await readCapture(fixture, "install-location.txt"), "/");
    assert.equal(await readCapture(fixture, "ownership.txt"), "recommended");
    assert.doesNotMatch(await readCapture(fixture, "pkgbuild-args.txt"), /^--scripts$/m);
    assert.doesNotMatch(await readCapture(fixture, "productbuild-args.txt"), /^--sign$/m);
    assert.equal(await readCapture(fixture, "payload-pkg-scripts.txt"), "");

    const componentPlist = await readCapture(fixture, "component.plist");
    assert.match(componentPlist, /<key>BundleIsRelocatable<\/key>\s*<false\/>/);
    assert.match(componentPlist, /<key>BundleHasStrictIdentifier<\/key>\s*<true\/>/);
    assert.match(componentPlist, /<key>BundleIsVersionChecked<\/key>\s*<true\/>/);
    assert.match(componentPlist, /<key>BundleOverwriteAction<\/key>\s*<string>upgrade<\/string>/);
    assert.match(componentPlist, /<string>Applications\/LarkBridge.app<\/string>/);

    const distribution = await readCapture(fixture, "Distribution.xml");
    assert.match(distribution, /hostArchitectures="arm64"/);
    assert.match(distribution, /version="0\.1\.2"/);
    assert.match(distribution, /require-scripts="false"/);
    assert.match(distribution, /enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/);

    const info = await readCapture(fixture, "Info.plist");
    assert.match(info, /<string>com\.larkbridge\.mac<\/string>/);
    assert.match(info, /<string>LarkBridge<\/string>/);
    assert.match(info, /<string>0\.1\.2<\/string>/);
    assert.match(info, /<key>LSMinimumSystemVersion<\/key>\s*<string>13\.5<\/string>/);
    assert.match(info, /<key>NSHighResolutionCapable<\/key>\s*<true\/>/);
    assert.match(info, /<key>NSAppleEventsUsageDescription<\/key>\s*<string>[^<]+<\/string>/);

    const launcher = await readCapture(fixture, "LarkBridge");
    assert.match(launcher, /\/usr\/bin\/id -u/);
    assert.match(launcher, /select-node\.sh/);
    assert.match(launcher, /resolve_larkbridge_node/);
    assert.match(launcher, /Resources\/LarkBridge"/);
    assert.match(launcher, /scripts\/install\.js" --terminal/);
    assert.doesNotMatch(launcher, /\bsudo\b|\blaunchctl\b|config\.json/);
    assert.match(await readCapture(fixture, "select-node.sh"), /resolve_larkbridge_node/);
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});

test("x64 build reads the version from package.json and emits the exact architecture names", async () => {
  const fixture = await createFixture({ arch: "x64", version: "2.4.6" });
  try {
    const result = runBuilder(fixture);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(await readCapture(fixture, "version.txt"), "2.4.6");
    assert.match(await readCapture(fixture, "Distribution.xml"), /hostArchitectures="x86_64"/);
    assert.equal(
      await fsp.readFile(
        path.join(fixture.repo, "artifacts", "pkg", "LarkBridge-2.4.6-macos-x64.pkg"),
      ).then((bytes) => bytes.length > 0),
      true,
    );
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});
test("invalid architecture, unsupported platform, checksum tamper, architecture mismatch, and missing select-node resolver are rejected", async () => {
  const wrongArg = await createFixture();
  try {
    const result = runBuilder(wrongArg, "ppc64");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /architecture must be arm64 or x64/);
  } finally {
    await fsp.rm(wrongArg.workspace, { recursive: true, force: true });
  }

  const wrongPlatform = await createFixture({ uname: "Linux\n" });
  try {
    const result = runBuilder(wrongPlatform);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must run on macOS/);
  } finally {
    await fsp.rm(wrongPlatform.workspace, { recursive: true, force: true });
  }

  const badZipChecksum = await createFixture();
  try {
    const zipPath = path.join(badZipChecksum.offlineDir, badZipChecksum.zipName);
    await fsp.appendFile(zipPath, "tampered");
    const result = runBuilder(badZipChecksum);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /offline ZIP checksum verification failed/);
  } finally {
    await fsp.rm(badZipChecksum.workspace, { recursive: true, force: true });
  }

  const badPayloadChecksum = await createFixture({
    afterChecksums: async (root) => {
      await fsp.appendFile(path.join(root, "runtime", "bin", "node"), "tampered");
    },
  });
  try {
    const result = runBuilder(badPayloadChecksum);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /extracted payload checksum verification failed/);
  } finally {
    await fsp.rm(badPayloadChecksum.workspace, { recursive: true, force: true });
  }

  const wrongManifestArch = await createFixture({ arch: "arm64", manifestArch: "x64" });
  try {
    const result = runBuilder(wrongManifestArch);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /architecture does not match requested architecture/);
  } finally {
    await fsp.rm(wrongManifestArch.workspace, { recursive: true, force: true });
  }

  const wrongMachO = await createFixture({ arch: "arm64", nodeArch: "x86_64" });
  try {
    const result = runBuilder(wrongMachO);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /bundled Node\.js does not match arm64/);
  } finally {
    await fsp.rm(wrongMachO.workspace, { recursive: true, force: true });
  }

  const missingResolver = await createFixture({ selectNodeText: "noop() { :; }\n" });
  try {
    const result = runBuilder(missingResolver);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /select-node\.sh is missing its node resolver/);
  } finally {
    await fsp.rm(missingResolver.workspace, { recursive: true, force: true });
  }

  const badShaFormat = await createFixture({
    afterChecksums: async (root) => {
      const checksumPath = path.join(root, "SHA256SUMS");
      const original = await fsp.readFile(checksumPath, "utf8");
      await fsp.writeFile(checksumPath, original.replace("  ", " "));
    },
  });
  try {
    const result = runBuilder(badShaFormat);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SHA256SUMS contains an unexpected or unsafe entry/);
  } finally {
    await fsp.rm(badShaFormat.workspace, { recursive: true, force: true });
  }

});

test("bundled Copilot CLI binaries, licenses, packages, and manifest keys are rejected", async () => {
  for (const [name, options, expected] of [
    ["runtime binary", { runtimeCopilot: true }, /must not contain bundled Copilot CLI/],
    ["license", { copilotLicense: true }, /must not contain bundled Copilot CLI licenses/],
    [
      "@microsoft runtime package",
      { bundledCopilotPackages: ["node_modules/@microsoft/copilot-sdk-darwin-arm64/package.json"] },
      /bundled Copilot CLI dependency/,
    ],
    [
      "@github Copilot package",
      { bundledCopilotPackages: ["node_modules/@github/copilot/package.json"] },
      /bundled Copilot CLI dependency/,
    ],
    ["manifest key", { manifestCopilot: true }, /manifest must not declare a bundled Copilot CLI/],
  ]) {
    const fixture = await createFixture(options);
    try {
      const result = runBuilder(fixture);
      assert.notEqual(result.status, 0, `${name} unexpectedly passed`);
      assert.match(result.stderr, expected, `${name}: ${result.stderr}`);
      await assert.rejects(
        fsp.access(path.join(fixture.fakeBin, "capture", "Distribution.xml")),
      );
    } finally {
      await fsp.rm(fixture.workspace, { recursive: true, force: true });
    }
  }
});

test("AppleDouble, .DS_Store, __MACOSX, unsafe archive paths, and out-of-scope payloads are rejected", async () => {
  for (const [option, expected] of [
    ["appleDouble", /AppleDouble or Finder metadata/],
    ["dsStore", /AppleDouble or Finder metadata/],
    ["macOsMetadataDir", /AppleDouble or Finder metadata/],
  ]) {
    const fixture = await createFixture({ [option]: true });
    try {
      const result = runBuilder(fixture);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
      await assert.rejects(
        fsp.access(path.join(fixture.fakeBin, "capture", "ditto-called")),
      );
      await assert.rejects(
        fsp.access(path.join(fixture.fakeBin, "capture", "Distribution.xml")),
      );
    } finally {
      await fsp.rm(fixture.workspace, { recursive: true, force: true });
    }
  }

  const postExtractMetadata = await createFixture({
    injectMetadataAfterExtract: true,
  });
  try {
    const result = runBuilder(postExtractMetadata);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /AppleDouble or Finder metadata/);
    await fsp.access(
      path.join(postExtractMetadata.fakeBin, "capture", "ditto-called"),
    );
    await assert.rejects(
      fsp.access(path.join(postExtractMetadata.fakeBin, "capture", "Distribution.xml")),
    );
  } finally {
    await fsp.rm(postExtractMetadata.workspace, { recursive: true, force: true });
  }

  const unsafeArchiveMember = await createFixture({
    zipMembersExtra: ["LarkBridge/../outside"],
  });
  try {
    const result = runBuilder(unsafeArchiveMember);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /offline ZIP contains an unsafe member path/);
    await assert.rejects(
      fsp.access(path.join(unsafeArchiveMember.fakeBin, "capture", "ditto-called")),
    );
    await assert.rejects(
      fsp.access(path.join(unsafeArchiveMember.fakeBin, "capture", "Distribution.xml")),
    );
  } finally {
    await fsp.rm(unsafeArchiveMember.workspace, { recursive: true, force: true });
  }

  const unreadableZip = await createFixture({ failUnzip: true });
  try {
    const result = runBuilder(unreadableZip);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unable to list offline ZIP/);
    await assert.rejects(
      fsp.access(path.join(unreadableZip.fakeBin, "capture", "ditto-called")),
    );
  } finally {
    await fsp.rm(unreadableZip.workspace, { recursive: true, force: true });
  }

  const outsideApplications = await createFixture({
    payloadPaths: [
      ...DEFAULT_PAYLOAD_PATHS,
      "./Library/LaunchAgents/com.larkbridge.mac.plist",
    ],
  });
  try {
    const result = runBuilder(outsideApplications);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /writes outside \/Applications\/LarkBridge\.app/);
    await assert.rejects(
      fsp.access(path.join(outsideApplications.fakeBin, "capture", "Distribution.xml")),
    );
  } finally {
    await fsp.rm(outsideApplications.workspace, { recursive: true, force: true });
  }
});

test("a failed productbuild run preserves existing published artifacts and removes temporary output", async () => {
  const fixture = await createFixture({ failProductbuild: true });
  try {
    const outputDir = path.join(fixture.repo, "artifacts", "pkg");
    await fsp.mkdir(outputDir, { recursive: true });
    const outputPkg = path.join(outputDir, fixture.outputName);
    const outputSha = `${outputPkg}.sha256`;
    await fsp.writeFile(outputPkg, "previous package\n");
    await fsp.writeFile(outputSha, "previous checksum\n");

    const result = runBuilder(fixture);
    assert.notEqual(result.status, 0);
    assert.equal(await fsp.readFile(outputPkg, "utf8"), "previous package\n");
    assert.equal(await fsp.readFile(outputSha, "utf8"), "previous checksum\n");
    const remaining = (await fsp.readdir(outputDir)).filter((name) => name.startsWith(".pkg-build."));
    assert.deepEqual(remaining, []);
  } finally {
    await fsp.rm(fixture.workspace, { recursive: true, force: true });
  }
});
