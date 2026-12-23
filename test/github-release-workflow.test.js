import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_PATH = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "release-macos-pkg.yml",
);
const workflow = readFileSync(WORKFLOW_PATH, "utf8");
const buildStart = workflow.indexOf("  build_verify:");
const publishStart = workflow.indexOf("  publish_prerelease:");
const buildJob = workflow.slice(buildStart, publishStart);
const publishJob = workflow.slice(publishStart);

test("macOS PKG workflow is manual only and defaults to preview artifacts", () => {
  assert.ok(buildStart >= 0 && publishStart > buildStart);
  const trigger = workflow.slice(
    workflow.indexOf("on:"),
    workflow.indexOf("permissions: {}"),
  );
  assert.match(trigger, /workflow_dispatch:/u);
  for (const event of ["push:", "pull_request:", "release:", "schedule:"]) {
    assert.equal(trigger.includes(event), false, event);
  }
  assert.match(trigger, /release_sha:[\s\S]*?required: true[\s\S]*?type: string/u);
  assert.match(trigger, /publish:[\s\S]*?default: false[\s\S]*?type: boolean/u);
  assert.match(workflow, /refs\/heads\/main/u);
  assert.match(workflow, /\^\[0-9a-f\]\{40\}\$/u);
  assert.match(workflow, /git merge-base --is-ancestor "\$RELEASE_SHA" origin\/main/u);
  assert.match(buildJob, /runner: macos-15\b/u);
  assert.match(buildJob, /runner: macos-15-intel\b/u);
});

test("build and verification jobs are read-only while only explicit publish can write", () => {
  assert.match(workflow, /^permissions: \{\}$/mu);
  assert.match(buildJob, /permissions:\n      contents: read/u);
  assert.equal(buildJob.includes("contents: write"), false);
  assert.match(
    publishJob,
    /if: \$\{\{ inputs\.publish == true \}\}\n    runs-on: ubuntu-latest[\s\S]*?permissions:\n      contents: write/u,
  );
  assert.match(publishJob, /GH_TOKEN: \$\{\{ github\.token \}\}/u);
  assert.equal(buildJob.includes("GH_TOKEN"), false);
});

test("native runners build and verify a pure application PKG", () => {
  assert.match(buildJob, /scripts\/build-offline\.js --arch "\$ARCH"/u);
  assert.match(buildJob, /bash scripts\/build-pkg\.sh "\$ARCH"/u);
  assert.ok(
    buildJob.indexOf("scripts/build-offline.js") <
      buildJob.indexOf("bash scripts/build-pkg.sh"),
  );
  assert.match(buildJob, /test\/download-pkg\.test\.sh/u);
  assert.match(buildJob, /\/bin\/bash test\/download-pkg\.test\.sh/u);
  assert.match(buildJob, /"\$NODE_BIN" --test/u);
  assert.equal(buildJob.includes("legacy-upgrade.test.js"), false);

  assert.match(buildJob, /LC_ALL=C \/usr\/sbin\/pkgutil --check-signature/u);
  assert.match(buildJob, /\/usr\/sbin\/pkgutil --expand-full/u);
  assert.match(buildJob, /Pure app PKG must not contain preinstall or postinstall scripts/u);
  assert.equal(buildJob.includes("Expanded PKG must contain postinstall"), false);
  assert.equal(buildJob.includes("scripts/pkg/postinstall"), false);
  assert.equal(buildJob.includes("pkg-postinstall.test.sh"), false);

  assert.match(
    buildJob,
    /PAYLOAD_ROOT="\$APP_IN_PKG\/Contents\/Resources\/LarkBridge"/u,
  );
  assert.match(
    buildJob,
    /INSTALLED_APP_ROOT="\$APP_PATH\/Contents\/Resources\/LarkBridge"/u,
  );
  assert.equal(buildJob.includes("Resources/app"), false);

  assert.match(buildJob, /sudo -n \/usr\/sbin\/installer -pkg/u);
  assert.match(buildJob, /\/Applications\/LarkBridge\.app/u);
  assert.match(buildJob, /USER_APP_SUPPORT="\$HOME\/Library\/Application Support\/LarkBridgeMac"/u);
  assert.match(buildJob, /USER_LAUNCH_AGENT="\$HOME\/Library\/LaunchAgents\/com\.larkbridge\.mac\.plist"/u);
  assert.match(buildJob, /Clean system install unexpectedly created the user config directory or LaunchAgent/u);

  assert.match(buildJob, /scripts\/install-mac\.sh" --help/u);
  assert.match(buildJob, /OFFLINE_EXTRACT_DIR="\$SANDBOX\/offline-extracted"/u);
  assert.match(buildJob, /OFFLINE_PAYLOAD_ROOT="\$OFFLINE_EXTRACT_DIR\/LarkBridge"/u);
  assert.match(buildJob, /"\$OFFLINE_PAYLOAD_ROOT\/scripts\/install-mac\.sh" --help/u);
  assert.match(buildJob, /"\$INSTALLED_NODE" "\$INSTALLED_APP_ROOT\/scripts\/install\.js" --help/u);
  assert.match(buildJob, /load\("src\/index\.js"\)/u);
  assert.match(buildJob, /load\("src\/config\.js"\)/u);
  assert.match(buildJob, /load\("src\/bridge\.js"\)/u);
  assert.match(buildJob, /load\("src\/bridge-menu\.js"\)/u);
  assert.match(buildJob, /resolveWorkspacePath/u);
  assert.match(buildJob, /createOwnerBinding/u);
  assert.match(buildJob, /assert\.rejects\(access\(path\.join\(directories\.appSupportDir, "config\.json"\)\)\)/u);
  assert.equal(buildJob.includes("--terminal"), false);
  assert.equal(buildJob.includes("startFeishuBridge("), false);

  assert.match(buildJob, /--version/u);
  assert.match(buildJob, /shasum -a 256 -c/u);
  assert.match(buildJob, /env -i/u);
  assert.match(buildJob, /COPILOT_HOME="\$HOME_DIR\/\.copilot"/u);
  assert.match(buildJob, /LarkBridge-\$\{VERSION\}-macos-\$\{ARCH\}\.pkg/u);

  for (const forbiddenSource of [
    "config.json",
    ".env",
    "credentials.json",
    "secrets.json",
    ".cache",
    "src/delivery.js",
    "src/copilot-tools.js",
  ]) {
    assert.equal(buildJob.includes(forbiddenSource), true, forbiddenSource);
  }
  for (const bypass of [
    "-allowUntrusted",
    "spctl --master-disable",
    "com.apple.quarantine",
    "open -a",
  ]) {
    assert.equal(workflow.includes(bypass), false, bypass);
  }
});

test("matrix and concurrency settings keep sibling architecture validation independent", () => {
  assert.match(
    workflow,
    /concurrency:\n  group: release-macos-pkg\n  cancel-in-progress: false/u,
  );
  assert.match(buildJob, /strategy:\n      fail-fast: false\n      matrix:/u);
});

test("bundled Copilot CLI and SDK platform packages are hard-rejected while the SDK remains", () => {
  assert.equal(workflow.includes("continue-on-error"), false);
  assert.equal(buildJob.includes("|| true"), false);
  assert.equal(workflow.includes("@github/copilot-sdk"), false);

  const patternMatch = buildJob.match(/FORBIDDEN_COPILOT_ENTRY='([^']+)'/u);
  assert.ok(patternMatch);
  const forbiddenCopilotEntry = new RegExp(patternMatch[1], "u");
  for (const rejectedEntry of [
    "LarkBridge/runtime/bin/copilot",
    "LarkBridge/runtime/bin/copilot.exe",
    "LarkBridge/prebuilds/darwin-arm64/copilot-runtime",
    "LarkBridge/node_modules/@github/copilot/package.json",
    "LarkBridge/node_modules/@github/copilot-cli/package.json",
    "LarkBridge/node_modules/@github/copilot-darwin-arm64/copilot",
    "LarkBridge/node_modules/@microsoft/copilot-sdk-darwin-arm64/package.json",
    "LarkBridge/node_modules/@microsoft/copilot-sdk/node_modules/@microsoft/copilot-sdk-darwin-x64/package.json",
    "LarkBridge/node_modules/copilot/package.json",
    "LarkBridge/node_modules/copilot-darwin-arm64/copilot",
    "LarkBridge/licenses/copilot/LICENSE.md",
    "LarkBridge/licenses/npm/microsoft__copilot-sdk-darwin-arm64/LICENSE",
    "LarkBridge/licenses/npm/github__copilot@1.0.129/LICENSE.md",
  ]) {
    assert.equal(forbiddenCopilotEntry.test(rejectedEntry), true, rejectedEntry);
  }
  for (const allowedEntry of [
    "LarkBridge/runtime/bin/node",
    "LarkBridge/node_modules/@microsoft/copilot-sdk/package.json",
    "LarkBridge/node_modules/@larksuiteoapi/node-sdk/package.json",
  ]) {
    assert.equal(forbiddenCopilotEntry.test(allowedEntry), false, allowedEntry);
  }

  for (const requiredHardCheck of [
    'ZIP_ENTRY_LIST="$SANDBOX/offline-zip-entries.txt"',
    'LC_ALL=C /usr/bin/unzip -Z1 "$ZIP_PATH" > "$ZIP_ENTRY_LIST"',
    'LC_ALL=C grep -E "$FORBIDDEN_COPILOT_ENTRY" "$ZIP_ENTRY_LIST" >/dev/null',
    "LC_ALL=C grep -E '(^|/)node_modules/@microsoft/copilot-sdk/package\\.json$'",
    "LC_ALL=C grep -Fxc 'LarkBridge/offline-manifest.json'",
    "LC_ALL=C /usr/bin/unzip -p \"$ZIP_PATH\" 'LarkBridge/offline-manifest.json' > \"$MANIFEST_PATH\"",
    "Failed to extract LarkBridge/offline-manifest.json from offline ZIP",
    "Extracted LarkBridge/offline-manifest.json is empty.",
    "Offline ZIP contains a forbidden bundled Copilot CLI",
    "Offline ZIP is missing the required @microsoft/copilot-sdk package.",
    "offline-manifest.json still describes a bundled Copilot CLI or Copilot SDK platform package",
    "PKG payload contains a forbidden bundled Copilot CLI",
    "-path '*/runtime/bin/copilot*'",
    "-name 'copilot-runtime'",
    "-path '*/node_modules/@github/copilot*'",
    "-path '*/node_modules/@microsoft/copilot-sdk-*'",
    "-path '*/node_modules/copilot-*'",
    "-path '*/licenses/copilot*'",
    "-path '*/licenses/npm/microsoft__copilot-sdk-*'",
    "-path '*/licenses/npm/github__copilot*'",
    "node_modules/@microsoft/copilot-sdk/package.json",
  ]) {
    assert.equal(buildJob.includes(requiredHardCheck), true, requiredHardCheck);
  }
  assert.equal(
    buildJob.match(
      /Object\.prototype\.hasOwnProperty\.call\(manifest, "copilot"\)/gu,
    )?.length,
    2,
  );
  assert.equal(
    buildJob.match(
      /Object\.prototype\.hasOwnProperty\.call\(dependencies, "platformPackage"\)/gu,
    )?.length,
    2,
  );

  for (const removedBundledAssumption of [
    "INSTALLED_COPILOT",
    "COPILOT_IN_PKG",
    "COPILOT_ARCHS",
    "COPILOT_PROBE_LOG",
    "COPILOT_PROBE_STATUS",
    "Bundled Copilot CLI optional probe failed",
    "Copilot CLI must be executable",
    "node and Copilot CLI must be executable",
    "copilot=$COPILOT_ARCHS",
    "PKG binary architecture mismatch.",
    "Installed app architecture mismatch.",
  ]) {
    assert.equal(buildJob.includes(removedBundledAssumption), false, removedBundledAssumption);
  }

  for (const hardFailure of [
    'sudo -n /usr/sbin/installer -pkg "$PKG_PATH" -target /',
    '/usr/bin/plutil -lint "$APP_PATH/Contents/Info.plist"',
    "PKG node architecture mismatch.",
    "Installed app node architecture mismatch.",
    "shasum -a 256 -c SHA256SUMS",
    '"$INSTALLED_NODE" --version',
    'appRequire.resolve("@larksuiteoapi/node-sdk")',
  ]) {
    assert.equal(buildJob.includes(hardFailure), true, hardFailure);
  }
  assert.equal(
    buildJob.split('"$INSTALLED_NODE" --version').length - 1,
    1,
  );

  const payloadSmokeStart = buildJob.indexOf(
    'PAYLOAD_SMOKE="$SANDBOX/payload-smoke.mjs"',
  );
  const payloadSmokeEnd = buildJob.indexOf(
    '      - name: Stage flat release bundle and Actions artifact',
    payloadSmokeStart,
  );
  assert.ok(payloadSmokeStart >= 0 && payloadSmokeEnd > payloadSmokeStart);
  const payloadSmoke = buildJob.slice(payloadSmokeStart, payloadSmokeEnd);
  assert.match(
    payloadSmoke,
    /assert\.ok\(appRequire\.resolve\("@microsoft\/copilot-sdk"\)\)/u,
  );
  assert.match(
    payloadSmoke,
    /copilotPath: path\.join\(smokeHome, "external-bin", "copilot"\)/u,
  );
  assert.match(
    payloadSmoke,
    /assert\.ok\(!syntheticConfig\.copilotPath\.startsWith\(appRoot\)\)/u,
  );
  assert.match(
    payloadSmoke,
    /assert\.deepEqual\(menuModule\.taskForMenuKey\("new_session"\), \{ kind: "menu_reset" \}\)/u,
  );
  assert.match(payloadSmoke, /assert\.match\(menuModule\.MENU_HELP_TEXT, \/新建会话\/\)/u);
  assert.match(payloadSmoke, /assert\.match\(bridgeSource, \/切换会话\/\)/u);
  assert.equal(payloadSmoke.includes("child_process"), false);
  assert.equal(payloadSmoke.includes("entry.main("), false);
  assert.equal(payloadSmoke.includes("src/copilot.js"), false);
  assert.equal(payloadSmoke.includes("--version"), false);

  assert.match(publishJob, /npm install -g @github\/copilot/u);
  assert.match(publishJob, /本安装包不内置 Copilot CLI/u);
  assert.equal(publishJob.includes("Copilot CLI \\`--version\\` 烟测"), false);
});

test("PKG forbidden checks are payload-relative and keep src/config.js", () => {
  const forbiddenMatch = buildJob.match(/for forbidden in \\\n([\s\S]*?); do/u);
  assert.ok(forbiddenMatch);
  const forbiddenPaths = forbiddenMatch[1]
    .split("\n")
    .map((line) => line.trim().replace(/\\$/u, "").trim())
    .filter(Boolean);
  assert.deepEqual(forbiddenPaths, [
    ".git",
    ".github",
    ".cache",
    ".env",
    "artifacts",
    "test",
    "config.json",
    "config.local.json",
    "credentials.json",
    "secrets.json",
    "src/config.json",
    "src/delivery.js",
    "src/copilot-tools.js",
    "scripts/build-offline.js",
    "scripts/build-pkg.sh",
    "scripts/download-pkg.sh",
  ]);
  assert.equal(forbiddenPaths.includes("src/config.js"), false);
  assert.match(buildJob, /if \[\[ -e "\$PAYLOAD_ROOT\/\$forbidden" \]\]/u);
  assert.match(
    buildJob,
    /\[\[ -e "\$INSTALLED_APP_ROOT\/config\.json" \|\| -e "\$INSTALLED_APP_ROOT\/src\/config\.json" \]\]/u,
  );
});

test("offline ZIP byte scans handle long non-UTF-8 lists and exact manifest entry", () => {
  const patternMatch = buildJob.match(/FORBIDDEN_COPILOT_ENTRY='([^']+)'/u);
  assert.ok(patternMatch);
  assert.equal(buildJob.includes("MANIFEST_ENTRIES"), false);
  assert.match(buildJob, /Offline ZIP entry listing is empty\./u);
  const checkStart = buildJob.indexOf("          FORBIDDEN_GREP_STATUS=0");
  const checkEnd = buildJob.indexOf("          MANIFEST_PATH=", checkStart);
  assert.ok(checkStart >= 0 && checkEnd > checkStart);
  const checkCode = buildJob
    .slice(checkStart, checkEnd)
    .split("\n")
    .map((line) => line.replace(/^ {10}/u, ""))
    .join("\n");
  assert.equal(checkCode.includes("grep -Eq"), false);
  assert.equal(checkCode.includes("awk "), false);
  assert.match(
    checkCode,
    /LC_ALL=C grep -E "\$FORBIDDEN_COPILOT_ENTRY" "\$ZIP_ENTRY_LIST" >\/dev\/null/u,
  );
  assert.match(
    checkCode,
    /LC_ALL=C grep -E '\(\^\|\/\)node_modules\/@microsoft\/copilot-sdk\/package\\\.json\$' "\$ZIP_ENTRY_LIST"/u,
  );
  assert.match(
    checkCode,
    /LC_ALL=C grep -Fxc 'LarkBridge\/offline-manifest\.json' "\$ZIP_ENTRY_LIST"/u,
  );
  assert.match(checkCode, /LC_ALL=C tr -d '\[:space:\]'/u);
  assert.match(checkCode, /Failed to scan offline ZIP entries \(grep exit code/u);
  assert.match(checkCode, /must contain exactly one trusted manifest entry/u);

  const fillerCount = 60000;
  const fillerCommand =
    "  awk 'BEGIN { for (i = 0; i < " +
    fillerCount +
    '; i++) printf "LarkBridge/node_modules/filler-%05d/index.js\\n", i }\'';
  const manifestCommand =
    "printf '%s\\n' 'LarkBridge/offline-manifest.json'";
  const sdkCommand =
    "printf '%s\\n' 'LarkBridge/node_modules/@microsoft/copilot-sdk/package.json'";
  const chineseCommand = "printf '%s\\n' 'LarkBridge/中文文件名.command'";
  const invalidBytesCommand = "printf 'LarkBridge/invalid-\\377\\376.command\\n'";
  const forbiddenCommand = "printf '%s\\n' 'LarkBridge/runtime/bin/copilot'";

  const runCase = (entryCommands, { skipList = false } = {}) => {
    const script = [
      "set -euo pipefail",
      'TMP_DIR="$(mktemp -d)"',
      "trap 'rm -rf \"$TMP_DIR\"' EXIT",
      'SANDBOX="$TMP_DIR"',
      'ZIP_ENTRY_LIST="$TMP_DIR/entries.txt"',
      "FORBIDDEN_COPILOT_ENTRY='" + patternMatch[1] + "'",
    ];
    if (!skipList) {
      script.push(
        "{",
        ...entryCommands,
        fillerCommand,
        '} > "$ZIP_ENTRY_LIST"',
      );
    }
    script.push(checkCode, "printf 'CHECK_COMPLETED\\n'");
    return spawnSync("bash", ["-s"], {
      input: script.join("\n"),
      encoding: "utf8",
    });
  };

  const allowed = runCase([
    manifestCommand,
    "printf '%s\\n' 'LarkBridge/runtime/bin/node'",
    sdkCommand,
    chineseCommand,
    invalidBytesCommand,
  ]);
  assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
  assert.match(allowed.stdout, /CHECK_COMPLETED/u);

  const forbidden = runCase([
    manifestCommand,
    sdkCommand,
    chineseCommand,
    invalidBytesCommand,
    forbiddenCommand,
  ]);
  assert.equal(forbidden.status, 1, forbidden.stderr || forbidden.stdout);
  assert.match(
    forbidden.stdout + "\n" + forbidden.stderr,
    /Offline ZIP contains a forbidden bundled Copilot CLI/u,
  );

  const missingSdk = runCase([
    manifestCommand,
    "printf '%s\\n' 'LarkBridge/runtime/bin/node'",
    invalidBytesCommand,
  ]);
  assert.equal(missingSdk.status, 1, missingSdk.stderr || missingSdk.stdout);
  assert.match(
    missingSdk.stdout + "\n" + missingSdk.stderr,
    /Offline ZIP is missing the required @microsoft\/copilot-sdk package/u,
  );

  const missingManifest = runCase([sdkCommand, invalidBytesCommand]);
  assert.equal(
    missingManifest.status,
    1,
    missingManifest.stderr || missingManifest.stdout,
  );
  assert.match(
    missingManifest.stdout + "\n" + missingManifest.stderr,
    /must contain exactly one trusted manifest entry/u,
  );

  const scanFailure = runCase([], { skipList: true });
  assert.equal(scanFailure.status, 1, scanFailure.stderr || scanFailure.stdout);
  assert.match(
    scanFailure.stdout + "\n" + scanFailure.stderr,
    /Failed to scan offline ZIP entries \(grep exit code 2\)/u,
  );
});

test("Actions artifacts are staged flat and downloaded by exact artifact name", () => {
  assert.equal(buildJob.includes("release-support"), false);
  assert.match(buildJob, /BUNDLE="artifacts\/release-bundle-\$\{ARCH\}"/u);
  assert.match(buildJob, /cp "artifacts\/pkg\/\$PKG_NAME" "\$BUNDLE\/\$PKG_NAME"/u);
  assert.match(buildJob, /cp "artifacts\/pkg\/\$PKG_NAME\.sha256" "\$BUNDLE\/\$PKG_NAME\.sha256"/u);
  assert.match(buildJob, /cp scripts\/download-pkg\.sh "\$BUNDLE\/download-pkg\.sh"/u);
  assert.match(buildJob, /cat > "\$BUNDLE\/release-metadata-\$\{ARCH\}\.json"/u);

  const uploadIndex = buildJob.lastIndexOf("uses: actions/upload-artifact@v4");
  assert.ok(uploadIndex >= 0);
  const uploadStep = buildJob.slice(uploadIndex);
  assert.match(
    uploadStep,
    /path: artifacts\/release-bundle-\$\{\{ matrix\.arch \}\}\/\n/u,
  );
  assert.equal(uploadStep.includes("path: |"), false);

  assert.match(
    publishJob,
    /name: release-pkg-arm64\n          path: release-input\/release-pkg-arm64/u,
  );
  assert.match(
    publishJob,
    /name: release-pkg-x64\n          path: release-input\/release-pkg-x64/u,
  );
  assert.match(publishJob, /ARM_DIR="release-input\/release-pkg-arm64"/u);
  assert.match(publishJob, /X64_DIR="release-input\/release-pkg-x64"/u);
});

test("release flow uploads only verified assets and cannot half-publish or overwrite", () => {
  for (const asset of [
    "LarkBridge-${VERSION}-macos-arm64.pkg",
    "LarkBridge-${VERSION}-macos-x64.pkg",
    "$ARM_PKG.sha256",
    "$X64_PKG.sha256",
    "download-pkg.sh",
  ]) {
    assert.equal(publishJob.includes(asset), true, asset);
  }

  assert.match(publishJob, /A GitHub Release for \$TAG already exists/u);
  assert.match(publishJob, /draft: true/u);
  assert.match(publishJob, /prerelease: false/u);
  assert.match(publishJob, /gh release upload "\$TAG"/u);
  assert.match(publishJob, /REMOTE_ASSETS/u);
  assert.match(publishJob, /make_latest: "false"/u);
  assert.match(publishJob, /gh api -X PATCH/u);
  assert.match(publishJob, /PUBLISHED=true/u);
  assert.match(publishJob, /cleanup_draft/u);
  assert.match(publishJob, /gh api -X DELETE/u);

  assert.equal(publishJob.includes("--clobber"), false);
  assert.equal(publishJob.includes("--force"), false);
  assert.equal(publishJob.includes("gh release create"), false);
  assert.match(
    publishJob,
    /RELEASE_TITLE="LarkBridge for Mac \$\{VERSION\}（内测预发布，未签名）"/u,
  );
});

test("Chinese notes describe the one-open install flow and Agent command equivalent", () => {
  for (const phrase of [
    "首个内测预发布",
    "未签名、未公证",
    "Gatekeeper",
    "不绕过系统安全策略",
    "不保证全自动完成安装",
    "纯应用安装包",
    "不含系统安装脚本",
    "不会在系统安装阶段升级用户域",
    "/Applications/LarkBridge.app",
    "打开一次",
    "已有有效配置会自动沿用并保留原用户数据与",
    "新用户按应用提示初始化",
    "不要以 root 用户启动应用",
    "/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade",
    "scripts/status-mac.sh",
    "普通用户无需在打开应用之外再执行该命令",
    "本安装包不内置 Copilot CLI",
    "普通用户身份",
    "npm install -g @github/copilot",
    "copilot --version",
    "copilot login",
    "@microsoft/copilot-sdk",
  ]) {
    assert.equal(publishJob.includes(phrase), true, phrase);
  }
  assert.equal(publishJob.includes("展开与可执行 \`postinstall\` 检查"), false);
});
