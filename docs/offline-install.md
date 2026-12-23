# LarkBridge 离线安装与分发方案

- 基线：`lark_bridge_mac@ee2dc61`，分发版本 `0.1.2`
- 调研/实施日期：2026-12-23
- 范围：macOS arm64 与 x64；本阶段实现 ZIP 打包工具和离线测试，DMG/PKG 仅做方案调研，不生成安装包。
- 已确认决策：保留现有外部 Copilot CLI 子进程架构；ZIP 内同时携带 Node、独立 Copilot CLI 和已安装的项目生产依赖；源码仓库只提交生成器、测试、脚本入口和文档，不提交大包。
- “离线”的边界：目标 Mac 安装时不需要 npm、不需要联网下载 Node/依赖/Copilot CLI。Copilot 首次登录、飞书长连接和模型调用仍必须联网；未找到无需联网即可完成身份认证的方案。

## 1. 已交付方案

`scripts/build-offline.js` 在开发机生成两个架构的 ZIP：

- `artifacts/offline/lark-bridge-mac-0.1.2-macos-arm64.zip`
- `artifacts/offline/lark-bridge-mac-0.1.2-macos-x64.zip`
- 每个 ZIP 同级生成 `<zip-name>.sha256`。

打包器固定以下官方运行时来源：

| 组件 | 固定版本 | 来源与校验 |
| --- | --- | --- |
| Node.js | `26.15.1` | Node 官方 `v26.15.1` 的 Darwin arm64/x64 `.tar.gz`，构建时核对归档 SHA-256、Mach-O 架构和二进制 SHA-256。 |
| GitHub Copilot CLI | `1.0.129` | `github/copilot-cli` 的 `v1.0.129` Darwin arm64/x64 `.tar.gz`，构建时核对归档 SHA-256、Mach-O 架构和二进制 SHA-256；许可证取自该 tag 并核对固定哈希。 |
| npm 生产依赖 | `package-lock.json` | 使用 `npm ci --omit=dev --ignore-scripts --os=darwin --cpu=<arch>` 预装；构建后验证 SDK/Koffi 目标平台包及所有 native 文件的 Mach-O 架构。 |

输入缓存位于 `.cache/offline-build/`，输出位于 `artifacts/offline/`，二者均被 `.gitignore` 排除，禁止提交。

运行入口：

```bash
# 生成两个架构
npm run build:offline -- --arch all

# 只生成一个架构
npm run build:offline -- --arch arm64
npm run build:offline -- --arch x64

# 离线 fixture 测试，不访问网络，不依赖当前平台执行 npm ci
npm run test:offline-build
```

fixture 已覆盖：两个架构产物、确定性重复构建、ZIP 条目和 CRC/权限、根目录白名单、`安装.command` 内容、`status-mac.sh`/`uninstall-mac.sh`、许可证/notices、manifest、`SHA256SUMS`、禁止本机配置进入包、错误 Mach-O 架构拒绝。

已使用官方缓存做过一次结构实建：arm64/x64 ZIP 均成功生成并通过外部解包、全量 `SHA256SUMS`、manifest 解析、权限和 Mach-O 架构复核；最终逻辑冻结后仍需用同一缓存重打发布候选包。

## 2. ZIP 目录与安装器契约

ZIP 内只有一个固定根目录 `LarkBridge/`。解压后相对路径如下：

```text
LarkBridge/
  安装.command                         # 0755，双击入口
  offline-manifest.json                # 机器可读安装清单
  SHA256SUMS                           # 解压根下所有载荷的相对路径校验
  THIRD_PARTY_NOTICES.md
  package.json
  package-lock.json
  prompt.md
  runtime/
    bin/
      node                             # 0755，目标架构 Mach-O
      copilot                          # 0755，目标架构 Mach-O
  node_modules/                        # 预装生产依赖，目标机不需要 npm
  src/                                 # 运行时 JS 白名单
  scripts/
    install-mac.sh                     # 0755
    install.js
    status-mac.sh                      # 0755
    uninstall-mac.sh                   # 0755
    lib/                               # 安装器/状态/卸载及 AppleScript 依赖
  licenses/
    node/LICENSE
    copilot/LICENSE.md
    npm/<package>@<version>/...        # npm 包内许可证与 notices
```

### 2.1 打包白名单

应用文件只从以下白名单读取：

- 固定文件：`package.json`、`package-lock.json`、`prompt.md`、`scripts/install-mac.sh`、`scripts/install.js`、`scripts/status-mac.sh`、`scripts/uninstall-mac.sh`；
- `src/**/*.js`，但排除已废弃的 `src/delivery.js` 与 `src/copilot-tools.js`；
- `scripts/lib/**` 中扩展名为 `.js`、`.json`、`.applescript`、`.sh`、`.plist` 的普通文件；
- 生成项：`安装.command`、`runtime/bin/node`、`runtime/bin/copilot`、目标架构 `node_modules`、`licenses/`、`THIRD_PARTY_NOTICES.md`、`offline-manifest.json`、`SHA256SUMS`。

明确不进入包：`.git`、`test/`、`docs/`、`config.json`、`.env*`、密钥/日志/状态/工作区、`node_modules/.bin`、`node_modules/.package-lock.json`、npm cache、`scripts/smoke-copilot.js`、`scripts/build-offline.js` 和未列入上述白名单的其他文件。

### 2.2 `安装.command`

ZIP 根目录提供 `0755` 的 `安装.command`，由生成器创建，不依赖安装器同事维护。内容为：

```sh
#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
exec "$SCRIPT_DIR/scripts/install-mac.sh" "$@"
```

它不依赖当前工作目录，所有路径均加引号，可处理空格和中文目录。Finder 双击时进入用户级安装流程。

### 2.3 `offline-manifest.json`

实际生成的核心字段如下，安装器至少读取 `schemaVersion`、`version`、`arch`、`node.version`、`node.path`、`copilot.version`、`copilot.path`：

```json
{
  "schemaVersion": 1,
  "version": "0.1.2",
  "arch": "arm64",
  "platform": "darwin",
  "rootDirectory": "LarkBridge",
  "artifact": {
    "name": "lark-bridge-mac-0.1.2-macos-arm64.zip",
    "format": "zip"
  },
  "node": {
    "version": "26.15.1",
    "path": "runtime/bin/node",
    "sourceUrl": "https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz",
    "archiveSha256": "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515",
    "sha256": "<node-binary-sha256>",
    "size": 0,
    "mode": "0755",
    "architectures": ["arm64"]
  },
  "copilot": {
    "version": "1.0.129",
    "path": "runtime/bin/copilot",
    "sourceUrl": "https://github.com/github/copilot-cli/releases/download/v1.0.129/copilot-darwin-arm64.tar.gz",
    "archiveSha256": "27bfe735803d9b3aabfe1d56a56467e25b651314219c57f7c4657742d6cf1397",
    "sha256": "<copilot-binary-sha256>",
    "size": 0,
    "mode": "0755",
    "architectures": ["arm64"],
    "licensePath": "licenses/copilot/LICENSE.md",
    "licenseSha256": "c694e2d9b3f3bb40704ca9bdc823dc90269999ab4c013dfd8a52c407046074b4"
  },
  "dependencies": {
    "path": "node_modules",
    "lockfileSha256": "<package-lock-sha256>",
    "packageCount": 0,
    "platformPackage": "@microsoft/copilot-sdk-darwin-arm64",
    "prunedForeignArchitecturePaths": []
  },
  "source": {
    "commit": "<git-head-or-null>",
    "dirty": false,
    "fingerprint": "<whitelisted-source-fingerprint>"
  },
  "files": [
    {
      "path": "runtime/bin/node",
      "size": 0,
      "sha256": "<file-sha256>",
      "mode": 493,
      "modeOctal": "0755"
    }
  ]
}
```

说明：

- `version`、ZIP 文件名和 manifest 均动态读取 `package.json` 的 `0.1.2`；构建前还会确认 `package.json`、`package-lock.json` 顶层和根包版本一致。
- `node.version` 和 `copilot.version` 为不带前缀 `v` 的版本字符串；`path` 始终是相对 `LarkBridge/` 的 POSIX 路径。
- `files` 列出除 `offline-manifest.json` 和 `SHA256SUMS` 自身外的全部载荷文件；`mode` 是该条目权限的十进制数，`modeOctal` 用于人工核对。
- `SHA256SUMS` 采用 macOS `shasum` 兼容格式 `<64位哈希><两个空格><相对路径>`，并包含 `offline-manifest.json`，不包含 `SHA256SUMS` 自身。

## 3. 校验、解包与安装命令

在开发机/内网分发前校验 ZIP 同级哈希：

```bash
cd artifacts/offline
shasum -a 256 -c lark-bridge-mac-0.1.2-macos-arm64.zip.sha256
```

在目标 Mac 上推荐用 `ditto` 解包，以保留符号/权限和扩展属性：

```bash
ditto -x -k lark-bridge-mac-0.1.2-macos-arm64.zip .
cd LarkBridge
shasum -a 256 -c SHA256SUMS
./安装.command
# 或在 Finder 中双击“安装.command”
```

只查看 ZIP 结构而不解包：

```bash
unzip -l lark-bridge-mac-0.1.2-macos-arm64.zip
```

注意：从浏览器、聊天软件或邮件下载的未签名 ZIP 可能触发 Gatekeeper 隔离；这是签名/公证问题，不是 `SHA256SUMS` 能消除的权限限制。

## 4. 当前仓库事实与基线

基线 `ee2dc61` 没有原始 `pack/dist` 工作流。既有安装流程依赖目标机全局 Node、npm、Copilot CLI，并在安装阶段执行在线 `npm ci`；本次没有编辑既有 installer/launch 文件，离线安装器接入由另一项工作完成。

本报告涉及的关键事实：

- 仓库 Git 历史很小（`.git` 约 1.1 MB、跟踪文件约 0.86 MB），适合只存源码与生成器，不应提交大包。
- `package-lock.json` 为 lockfileVersion 3，共 84 个依赖条目、28 个平台限定条目；直接依赖固定为 `@larksuiteoapi/node-sdk@1.78.0` 和 `@microsoft/copilot-sdk@2.0.16`。
- `@microsoft/copilot-sdk@2.0.16` 的 npm 平台包 `darwin-arm64`/`darwin-x64` 解包约 259/286 MB；独立 Copilot CLI `v1.0.129` 压缩包约 165/173 MB。保留现有 CLI 进程架构意味着两者都会在包内出现，这是用户明确选择后的已知体积成本。
- 当前 `local-agent-mode` 自动批准绝大多数本机工具权限且没有操作系统级沙箱；包装格式不改变这一属性。

## 5. 为什么保留外部 Copilot CLI，而不切 SDK 内置运行时

已核对当前调用链和本机已安装的 `@microsoft/copilot-sdk@2.0.16`：

1. **独立 CLI 不是只用来登录。** `src/copilot-core.js` 在认证预检和每次会话创建/恢复时，都通过 `RuntimeConnection.forSpawnedStdio({ path: copilotPath, ... })` 显式启动外部 CLI，并使用 `client.getStatus()`/`client.getAuthStatus()` 和 `CopilotClient` 与其通信。仅保留一次登录后删除 CLI 不可行。
2. **SDK 自带运行时的替代方案存在。** SDK `2.0.16` 的 README 说明平台包携带 `copilot-runtime`/`runtime.node`，无显式 `path` 或 `COPILOT_CLI_PATH` 时 SDK 可启动内置运行时；其 `copilotCliVersion` 为 `1.0.129`。SDK 也有 `github.useLoggedInUser`、`getAuthStatus()`，以及类型定义中标记为实验性的 `account.authenticate` 交互认证 RPC。
3. **不选它的原因。** 切换到内置运行时需要修改连接、安装预检和首次登录流程，并实测 `1.0.129` 协议/模型/工具/续聊；交互认证是实验性 API。许可上，SDK 外壳和 npm 平台包元数据标为 MIT，但 README 表明运行时来自 `github/copilot-cli` 发布物，独立 CLI 另受 GitHub Copilot CLI License 约束，包内还可能包含 OneAuth 等第三方声明。当前仓库明确选择保守路线：继续由 LarkBridge 启动原 CLI，并把 LICENSE/声明随包保留，不走实验性内置登录。

因此生成器保持原 `runtime/bin/copilot` 外部进程契约，不修改产品运行架构，也不把“SDK 内置登录”当作已实现能力。

## 6. 内部 Git、ZIP、PKG、DMG 权衡

| 方案 | 开发/构建成本 | 使用体验 | 完整性与签名 | 运维能力 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 内网 Git | 低 | 需要 clone，目标机仍需准备运行时 | Git commit/tag 不是 Apple 代码签名 | 适合源码审计、构建触发 | **只存源码、生成器和小文档；不存 Node/Copilot/node_modules/ZIP** |
| ZIP（当前实施） | 低 | 解压、校验、双击 `安装.command` | 容器本身不能被 Apple 签名；签内容后可检查，不能直接 staple | 依赖安装脚本完成复制、权限、LaunchAgent | **内部试用最小方案；大包均由生成器按需产生并忽略** |
| PKG（后续） | 中 | Installer 标准流程 | Developer ID Installer 签名、公证、可直接 staple | 可设置固定安装位置、运行安装脚本、保留 receipts，适合 MDM | **IT 统一分发时的长期候选** |
| DMG（后续） | 中高 | 挂载后拖拽/运行 | 可整体签名、公证、staple | 只是磁盘映像，不自动复制到用户目录或注册 LaunchAgent | 当前无 `.app` 外壳，收益低于 PKG；只保留调研 |

Apple 官方明确说明：ZIP 容器本身不能签名，未被代码签名覆盖的文件可能被篡改；可在 ZIP 内容上签名。PKG 适合多组件、指定位置和自定义安装逻辑；DMG 适合单个 app/bundle。Apple 同时推荐用 `ditto -c -k --keepParent` 创建 ZIP。

## 7. 双架构策略

- 分别产出 `arm64` 和 `x64`，不做单包双架构。Node 官方归档、Copilot CLI 发布物、SDK/Koffi 原生包都按平台/架构拆分。
- 生成器不运行目标架构二进制，而是读取 Mach-O header 验证架构：`runtime/bin/node`、`runtime/bin/copilot`、`node_modules` 中 `.node`/`.dylib` 和目标 SDK 平台包内全部 Mach-O 都必须包含目标架构；出现另一平台 SDK/Koffi 包会拒绝打包。
- 实测官方 `@microsoft/copilot-sdk-darwin-x64@2.0.16` 包同时放了 arm64 的 `ripgrep/bin/darwin-arm64/rg` 和 `tgrep/bin/darwin-arm64/tgrep`。生成器只删除位于非目标 `/bin/darwin-*` 下的辅助目录，并把删除路径写入 manifest 的 `prunedForeignArchitecturePaths`；目标架构的 `ripgrep/bin/darwin-x64/rg`、`tgrep/bin/darwin-x64/tgrep` 保留并验证为 x64 Mach-O，arm64 同理。删除后剩余任一 Mach-O 架构不符仍会拒绝打包。
- 研发机可以是 Windows、WSL 或 macOS；依赖用 npm 官方 `--os=darwin --cpu=arm64|x64` 交叉暂存。最终仍须在真实 arm64 与 x64 Mac 上安装/运行验证。
- Apple Silicon 优先使用原生 arm64。Apple 已说明 Rosetta 对通用 Intel 应用的兼容支持只保留到 macOS 27，macOS 28 起仅保留有限用途，不能把 x64 ZIP + Rosetta 作为长期方案。

## 8. 许可、来源和 notices

- Node.js 归档必须带原始 LICENSE；生成器放入 `licenses/node/LICENSE`。
- Copilot CLI 固定为 `v1.0.129`，构建时下载该 tag 的 `LICENSE.md` 并核对固定 SHA-256，放入 `licenses/copilot/LICENSE.md`。GitHub Copilot CLI License 要求在满足“未修改、作为提供额外功能的整体应用一部分、保留许可/归属声明、自身独立许可”等条件时再分发；正式对外分发前仍需组织法务/合规确认。
- npm 依赖递归扫描包内 `LICENSE`、`LICENCE`、`COPYING`、`NOTICE`、`ThirdParty*` 以及类似 `OneAuthInterop.LICENSE.txt` 的文件，复制到 `licenses/npm/<name>@<version>/`；`THIRD_PARTY_NOTICES.md` 列出包名、版本、声明许可证和已收集文件。实测 58 个 npm 包里 54 个带独立许可证文件；`@koromix/koffi-darwin-*`、`@microsoft/copilot-sdk`、`agent-base`、`https-proxy-agent` 的上游 npm 包未附独立 LICENSE 文件，生成器不伪造文本，在 notices 中明确记录其 package.json 声明为 MIT。正式分发前应对这 4 项做一次合规确认。
- 不手工修改、裁剪或重新签名第三方二进制；后续如做 PKG/公证书，先复核 license 是否允许相关处理。
- 当前仓库尚未提供项目自身 LICENSE；对外分发前由项目所有者补充并决定 LarkBridge 自身许可。

## 9. 安全与隔离边界

- ZIP/PKG/DMG、SHA-256、代码签名和公证均不会把 Copilot 变成沙箱。
- 当前定制版自动批准绝大多数 shell、文件、网络、MCP 权限请求；Copilot 与 LarkBridge 以当前 macOS 用户身份运行，甚至可以读取同用户配置文件。安装器只控制安装位置与文件权限，不能阻止运行时越出工作区。
- 因而首批试点应限定在受信任的专用 Mac / 受限账户 / 获批网络与数据范围内。需要强隔离时，应在系统账户、MDM、网络策略或虚拟机层面另行设计。

## 10. 仍需决定或后续安排

1. **法律/合规确认**：内部再分发 Copilot CLI 是否满足 GitHub Copilot CLI License 和第三方 notices；补 LarkBridge 自身 LICENSE。
2. **真实双架构验收**：至少在各一台 arm64/x64 Mac 上执行 `ditto` 解包、`shasum -c`、双击 `安装.command`、断网安装、联网登录、状态与卸载验证。
3. **签名和公证**：若 ZIP 从浏览器/聊天/邮件下载并面向更多员工，转入 Developer ID 签名、Hardened Runtime、notarytool 与 PKG/DMG 路线；先确认第三方二进制签名许可边界。
4. **版本/缓存更新策略**：Node、Copilot CLI、npm 锁文件升级时，先更新固定 URL/SHA-256 与 fixture，再在双架构真机通过协议 4 和完整功能 smoke。

## 11. 官方资料

- GitHub Copilot CLI 安装：<https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli>
- GitHub Copilot CLI 认证：<https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli>
- GitHub Copilot CLI License：<https://github.com/github/copilot-cli/blob/main/LICENSE.md>
- GitHub Copilot CLI `v1.0.129`：<https://github.com/github/copilot-cli/releases/tag/v1.0.129>
- `@microsoft/copilot-sdk@2.0.16`：<https://www.npmjs.com/package/@microsoft/copilot-sdk/v/2.0.16>
- Node.js 发布周期：<https://nodejs.org/en/about/previous-releases>
- Node.js `v26.15.1` 文件目录：<https://nodejs.org/dist/v26.15.1/>
- npm ci：<https://docs.npmjs.com/cli/v11/commands/npm-ci>
- npm 配置（`offline`/`os`/`cpu`）：<https://docs.npmjs.com/cli/v11/using-npm/config>
- Apple 打包分发容器：<https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution>
- Apple 公证：<https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution>
- Apple 公证自定义流程：<https://developer.apple.com/documentation/security/customizing-the-notarization-workflow>
- Apple Gatekeeper：<https://support.apple.com/guide/security/gatekeeper-and-runtime-protection-sec5599b66df/web>
- Apple Rosetta：<https://developer.apple.com/documentation/apple-silicon/about-the-rosetta-translation-environment>
