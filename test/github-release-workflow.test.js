import test from "node:test";
import assert from "node:assert/strict";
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
  assert.match(buildJob, /load\("src\/index\.js"\)/u);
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

test("only the optional bundled Copilot CLI probe can warn and continue", () => {
  assert.equal(workflow.includes("continue-on-error"), false);
  assert.equal(buildJob.includes("|| true"), false);
  assert.equal(
    buildJob.split('"$INSTALLED_COPILOT" --version').length - 1,
    1,
  );
  assert.ok(
    buildJob.indexOf('"$INSTALLED_NODE" --version') <
      buildJob.indexOf('COPILOT_PROBE_LOG="$SANDBOX/copilot-version.log"'),
  );

  const probeStart = buildJob.indexOf(
    'COPILOT_PROBE_LOG="$SANDBOX/copilot-version.log"',
  );
  const probeEnd = buildJob.indexOf(
    '          if [[ ! -x "$APP_PATH/Contents/MacOS/LarkBridge" ]]',
    probeStart,
  );
  assert.ok(probeStart >= 0 && probeEnd > probeStart);
  const probe = buildJob.slice(probeStart, probeEnd);
  assert.match(
    probe,
    /if env -i \\\n[\s\S]*?"\$INSTALLED_COPILOT" --version >"\$COPILOT_PROBE_LOG" 2>&1; then/u,
  );
  assert.match(probe, /else\n            COPILOT_PROBE_STATUS=\$\?/u);
  assert.match(
    probe,
    /::warning title=Bundled Copilot CLI optional probe failed::/u,
  );
  assert.match(probe, />> "\$GITHUB_STEP_SUMMARY"/u);
  assert.match(probe, /npm install -g @github\/copilot/u);
  assert.match(probe, /copilot --version/u);
  assert.match(probe, /copilot login/u);
  assert.match(probe, /do not use sudo/iu);
  assert.equal(probe.includes("continue-on-error"), false);
  assert.equal(probe.includes("set +e"), false);

  for (const hardFailure of [
    'sudo -n /usr/sbin/installer -pkg "$PKG_PATH" -target /',
    '/usr/bin/plutil -lint "$APP_PATH/Contents/Info.plist"',
    'Installed app architecture mismatch.',
    'shasum -a 256 -c SHA256SUMS',
    '"$INSTALLED_NODE" --version',
    'appRequire.resolve("@larksuiteoapi/node-sdk")',
  ]) {
    assert.equal(buildJob.includes(hardFailure), true, hardFailure);
  }

  const payloadSmokeStart = buildJob.indexOf(
    'PAYLOAD_SMOKE="$SANDBOX/payload-smoke.mjs"',
  );
  const payloadSmokeEnd = buildJob.indexOf(
    '      - name: Stage flat release bundle and Actions artifact',
    payloadSmokeStart,
  );
  assert.ok(payloadSmokeStart > probeEnd && payloadSmokeEnd > payloadSmokeStart);
  const payloadSmoke = buildJob.slice(payloadSmokeStart, payloadSmokeEnd);
  assert.match(
    payloadSmoke,
    /assert\.ok\(appRequire\.resolve\("@microsoft\/copilot-sdk"\)\)/u,
  );
  assert.equal(payloadSmoke.includes("child_process"), false);
  assert.equal(payloadSmoke.includes("entry.main("), false);
  assert.equal(payloadSmoke.includes("src/copilot.js"), false);
  assert.equal(payloadSmoke.includes("--version"), false);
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
  ]) {
    assert.equal(publishJob.includes(phrase), true, phrase);
  }
  assert.equal(publishJob.includes("展开与可执行 \`postinstall\` 检查"), false);
});