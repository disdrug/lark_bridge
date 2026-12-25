# LarkBridge 离线安装与打包背景

- 当前版本：`0.1.3`；`51d75d7` 是已推送的 `0.1.3` 功能基线
- 现行交付：仅 Apple Silicon M 系列原生 `arm64` 的 `LarkBridge-0.1.3-macos-arm64.pkg` 与同名 `.pkg.sha256`；当前没有 Release 或下载资产
- 执行位置与入口：以 [仓库执行约定](../AGENTS.md) 为准；在 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge` 直接运行 `npm run build:mac-local`（等价 `bash scripts/build-mac-local.sh`），不接受构建参数
- 已确认决策：ZIP 与 PKG 携带 Node、SDK 和项目生产依赖，不携带 Copilot CLI；仓库不提交大包、缓存或本地配置。构建默认不发布、不安装、不影响现有服务
- 现行边界：不再构建、测试或发布 Intel `x64`；不使用 GitHub Actions 或托管 runner。`scripts/download-pkg.sh` 仅保留为历史或未来真实发布时的可选下载通道，沿用原版本约定并拒绝 Intel
- “离线”的边界：安装包载荷安装时不依赖 npm 或网络下载 Node/依赖。目标 Mac 必须已有可用的系统 Copilot CLI，缺少时由用户在已有 npm 的环境执行唯一安装命令 `npm install -g @github/copilot`；首次登录、飞书长连接和模型调用仍需联网

本文件保留打包结构、白名单和历史设计背景；当前操作顺序、校验门禁与备份要求以 [AGENTS.md](../AGENTS.md)、[README](../README.md) 和 [PKG 构建与验收](pkg.md) 为准。

## 1. 打包实现与当前状态

本机统一入口为：

```bash
npm run build:mac-local
# 等价入口
bash scripts/build-mac-local.sh
```

脚本只接受 `--help`，不接受构建参数；它要求 Apple Silicon 原生 arm64 Terminal，并在临时工作目录中自动执行 `node scripts/build-offline.js --arch arm64` 与 `bash scripts/build-pkg.sh arm64`。默认流程不会在 `artifacts/offline/` 或 `artifacts/pkg/` 保留中间物，只使用 `.cache/offline-build/` 作为下载与 npm 缓存。

首次交付目录与内容为：

```text
artifacts/macos-arm64/0.1.3/
  LarkBridge-0.1.3-macos-arm64.pkg
  LarkBridge-0.1.3-macos-arm64.pkg.sha256
```

重复构建会创建 `artifacts/macos-arm64/0.1.3-2/`、`0.1.3-3/` 等独立目录，不覆盖旧输出。入口会先完成单应用载荷、必需文件、版本、`arm64` 架构、sidecar 和隔离模块导入校验，再原子写入最终目录。

打包器固定以下官方运行时来源：

| 组件 | 固定版本 | 来源与校验 |
| --- | --- | --- |
| Node.js | `26.15.1` | Node 官方 `v26.15.1` 的 Darwin arm64 归档，构建时核对归档 SHA-256、Mach-O 架构和二进制 SHA-256。 |
| npm 生产依赖 | `package-lock.json` | 使用 `npm ci --omit=dev --ignore-scripts --os=darwin --cpu=arm64` 预装；构建后验证目标平台包及所有 native 文件的 Mach-O 架构。 |

缓存和输出均被 `.gitignore` 排除，禁止提交。本机已实测 Node 26 与原生 macOS 前提；`0.1.3` 目前仅有 Mac 本地服务健康结果，尚无 Release。历史上的 `v0.1.2` GitHub Actions 双架构发布仅是背景记录；旧 workflow 已移除，当前不再运行托管 runner，也不再测试或发布 Intel。此前缺少 `src/config.js` 的旧候选仍不得使用。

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
  node_modules/                        # 预装生产依赖；缺失 Copilot CLI 时仍需系统 npm
  src/                                 # 运行时 JS 白名单
  scripts/
    install-mac.sh                     # 0755
    install.js
    status-mac.sh                      # 0755
    uninstall-mac.sh                   # 0755
    lib/                               # 安装器/状态/卸载及 AppleScript 依赖
  licenses/
    node/LICENSE
    npm/<package>@<version>/...        # npm 包内许可证与 notices
```

### 2.1 打包白名单

应用文件只从以下白名单读取：

- 固定文件：`package.json`、`package-lock.json`、`prompt.md`、`scripts/install-mac.sh`、`scripts/install.js`、`scripts/status-mac.sh`、`scripts/uninstall-mac.sh`；
- `src/**/*.js`，排除已废弃的 `src/delivery.js` 与 `src/copilot-tools.js`；其中 `src/config.js` 是运行时必需文件，必须包含，敏感配置过滤只能针对真实配置或密钥文件，不能误排除源码；
- `scripts/lib/**` 中扩展名为 `.js`、`.json`、`.applescript`、`.sh`、`.plist` 的普通文件；
- 生成项：`安装.command`、`runtime/bin/node`、目标架构 `node_modules`、`licenses/`、`THIRD_PARTY_NOTICES.md`、`offline-manifest.json`、`SHA256SUMS`。ZIP 与 PKG 均不包含 Copilot CLI。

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

实际生成的核心字段如下，安装器至少读取 `schemaVersion`、`version`、`arch`、`node.version`、`node.path`：

```json
{
  "schemaVersion": 1,
  "version": "0.1.3",
  "arch": "arm64",
  "platform": "darwin",
  "rootDirectory": "LarkBridge",
  "artifact": {
    "name": "lark-bridge-mac-0.1.3-macos-arm64.zip",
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
  "dependencies": {
    "path": "node_modules",
    "lockfileSha256": "<package-lock-sha256>",
    "packageCount": 0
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

- `version`、ZIP 文件名和 manifest 均动态读取 `package.json` 的 `0.1.3`；构建前还会确认 `package.json`、`package-lock.json` 顶层和根包版本一致。
- `node.version` 为不带前缀 `v` 的版本字符串；`path` 始终是相对 `LarkBridge/` 的 POSIX 路径。manifest 不包含 Copilot CLI 字段。
- `files` 列出除 `offline-manifest.json` 和 `SHA256SUMS` 自身外的全部载荷文件；`mode` 是该条目权限的十进制数，`modeOctal` 用于人工核对。
- `SHA256SUMS` 采用 macOS `shasum` 兼容格式 `<64位哈希><两个空格><相对路径>`，并包含 `offline-manifest.json`，不包含 `SHA256SUMS` 自身。

## 3. 本地校验与安装边界

交付的 PKG 和 sidecar 位于入口打印的 `artifacts/macos-arm64/0.1.3/`（重复构建为 `0.1.3-N/`）。独立复核时在该目录执行：

```bash
shasum -a 256 -c LarkBridge-0.1.3-macos-arm64.pkg.sha256
```

sidecar 必须只有一行，格式为 `<64 位小写 SHA-256><两个空格><PKG 文件名>`。统一入口还会自动展开 PKG 并在隔离临时目录完成入口模块 smoke；不需要也不应手工解包到服务目录。当前没有已发布下载资产，不提供历史下载命令或未发布 URL。

主动安装或升级不属于默认构建，只有用户明确授权并先在仓库外 `0700` 私有目录完成备份后才进入安装步骤。不要把缓存、旧目录、旧版本或旧 `x64` 产物混入交付。

## 4. 当前仓库事实与基线

基线 `ee2dc61` 没有原始 `pack/dist` 工作流；现有离线生成器、PKG 生成器和安装器已经完成多轮修复。当前仓库只保存源码、生成器、测试与文档，不保存 Node、SDK、`node_modules` 或安装包。

关键事实：

- `package.json` 版本为 `0.1.3`，固定 Node `26.15.1`，直接依赖为 `@larksuiteoapi/node-sdk@1.78.0` 和 `@microsoft/copilot-sdk@2.0.16`。
- 当前 ZIP 与 PKG 不放入 Copilot CLI，目标机使用已有可用系统 CLI。`src/config.js` 是必需运行时文件，旧候选缺少该文件时不得使用。
- 本机已实测 Node 26 和原生 macOS 前提；已有 `0.1.3` 只在 Mac 本地服务健康，没有 Release 或下载资产。
- 当前 `local-agent-mode` 自动批准绝大多数本机工具权限且没有操作系统级沙箱；包装格式不改变这一属性。
- Mac 本机构建目标为 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge`。Git 只同步代码，默认构建不发布、不安装、不重启服务。

## 5. 外部 Copilot CLI 与打包边界

LarkBridge 运行时继续通过外部 Copilot CLI 进程工作。ZIP 与 PKG 不再包含 `runtime/bin/copilot`，避免把 CLI 二进制随包分发并受特定 Intel 二进制兼容性影响。

- 用户已有且 `copilot --version` 可用的正式 CLI 直接复用。
- 显式外部 `copilotPath` 严格生效；未显式配置时探测本机系统 `copilot`。
- 选中的路径写入用户配置与 LaunchAgent，并在停止旧服务前完成可用性、协议和登录检查；失败不得停止现有服务。
- 缺少 CLI 且本机已有 npm 时，唯一安装命令为 `npm install -g @github/copilot`。登录在安装后单独提示和完成。当前仅支持 Apple Silicon arm64，不再构建、测试或发布 Intel 包。
- 安装包不能绕过系统 CLI、协议或登录检查，也不得恢复此前“包内 Copilot”假设。

## 6. 内部 Git、ZIP、PKG、DMG 权衡

| 方案 | 开发/构建成本 | 使用体验 | 完整性与签名 | 运维能力 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 内网 Git | 低 | 需要 clone，目标机仍需准备运行时 | Git commit/tag 不是 Apple 代码签名 | 适合源码审计、构建触发 | **只存源码、生成器和小文档；不存 Node/SDK依赖/node_modules/ZIP** |
| ZIP（当前实施） | 低 | 解压、校验、双击 `安装.command` | 容器本身不能被 Apple 签名；签内容后可检查，不能直接 staple | 依赖安装脚本完成复制、权限、LaunchAgent | **内部试用最小方案；大包均由生成器按需产生并忽略** |
| PKG（当前内部交付） | 中 | Installer 标准流程 | 当前内部包未签名、未公证；未来可用 Developer ID Installer 签名、公证、staple | 可设置固定安装位置、运行安装脚本、保留 receipts，适合 MDM | **本机 arm64 交付；更大范围分发需另行签名验收** |
| DMG（后续） | 中高 | 挂载后拖拽/运行 | 可整体签名、公证、staple | 只是磁盘映像，不自动复制到用户目录或注册 LaunchAgent | 当前无 `.app` 外壳，收益低于 PKG；只保留调研 |

Apple 官方明确说明：ZIP 容器本身不能签名，未被代码签名覆盖的文件可能被篡改；可在 ZIP 内容上签名。PKG 适合多组件、指定位置和自定义安装逻辑；DMG 适合单个 app/bundle。Apple 同时推荐用 `ditto -c -k --keepParent` 创建 ZIP。

## 7. 现行单架构策略

- 现行交付只生成 Apple Silicon 原生 `arm64`，不做单包双架构，也不构建、测试或发布 `x64`。历史双架构代码或记录不是当前操作入口。
- 生成器读取 Mach-O header 校验 `runtime/bin/node` 及 `node_modules` 中 native 文件的架构；目标 `arm64` 载荷不得含不匹配架构。ZIP 与 PKG 均不得出现 `runtime/bin/copilot`。
- 构建必须在 Apple Silicon 原生 macOS 本机执行，不依赖 Rosetta 或 Intel 构建机。
- 历史官方 SDK 包中跨架构辅助目录的处理逻辑仍可能存在于生成器；它只用于保证 `arm64` 包干净，不得据此恢复 `x64` 构建入口。删除后剩余任一不匹配架构仍会拒绝打包。
- 仅交付 `LarkBridge-0.1.3-macos-arm64.pkg` 和 `.pkg.sha256`；中间 ZIP 与旧目录内容不是交付物。

## 8. 许可、来源和 notices

- Node.js 归档必须带原始 LICENSE；生成器放入 `licenses/node/LICENSE`。
- Copilot CLI 不进入 ZIP、PKG 或许可证载荷，由用户按官方 npm 命令在本机安装，避免随包再分发 Copilot CLI。
- npm 依赖递归扫描包内 `LICENSE`、`LICENCE`、`COPYING`、`NOTICE`、`ThirdParty*` 以及类似 `OneAuthInterop.LICENSE.txt` 的文件，复制到 `licenses/npm/<name>@<version>/`；`THIRD_PARTY_NOTICES.md` 列出包名、版本、声明许可证和已收集文件。实测 58 个 npm 包里 54 个带独立许可证文件；`@koromix/koffi-darwin-*`、`@microsoft/copilot-sdk`、`agent-base`、`https-proxy-agent` 的上游 npm 包未附独立 LICENSE 文件，生成器不伪造文本，在 notices 中明确记录其 package.json 声明为 MIT。正式分发前应对这 4 项做一次合规确认。
- 不手工修改、裁剪或重新签名第三方二进制；后续如做 PKG/公证书，先复核 license 是否允许相关处理。
- 当前仓库尚未提供项目自身 LICENSE；对外分发前由项目所有者补充并决定 LarkBridge 自身许可。

## 9. 安全与隔离边界

- ZIP/PKG/DMG、SHA-256、代码签名和公证均不会把 Copilot 变成沙箱。
- 当前定制版自动批准绝大多数 shell、文件、网络、MCP 权限请求；Copilot 与 LarkBridge 以当前 macOS 用户身份运行，甚至可以读取同用户配置文件。安装器只控制安装位置与文件权限，不能阻止运行时越出工作区。
- 因而首批试点应限定在受信任的专用 Mac / 受限账户 / 获批网络与数据范围内。需要强隔离时，应在系统账户、MDM、网络策略或虚拟机层面另行设计。

## 10. 仍需决定或后续安排

1. **法律/合规确认**：补 LarkBridge 自身 LICENSE，并确认随包的 Node、SDK 与 npm 依赖 notices；对外分发前完成确认。
2. **统一构建入口**：`npm run build:mac-local` 与 `bash scripts/build-mac-local.sh` 已落地；用户在本机时直接执行，无需额外确认或转交其他会话。
3. **真实 arm64 包验收**：只在用户明确授权、完成备份后进行 PKG 安装升级与必要 smoke；不要把本机服务健康写成发布或安装验收。
4. **签名和公证**：当前内部 PKG 未签名、未公证；若未来面向更多员工分发，再评估 Developer ID、Hardened Runtime、notarytool 与发布渠道，并重新确认第三方二进制许可边界。
5. **版本/缓存更新策略**：Node 与 npm 锁文件升级时，先更新固定 URL/SHA-256 与测试，再在 Apple Silicon 真机验证；不恢复 Intel 构建、测试或发布。

## 11. 官方资料

- GitHub Copilot CLI 安装：<https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli>
- GitHub Copilot CLI 认证：<https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli>
- GitHub Copilot CLI npm 包：<https://www.npmjs.com/package/@github/copilot>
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
