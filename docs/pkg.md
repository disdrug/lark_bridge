# LarkBridge macOS arm64 本机 PKG 构建与验收

- 产品版本：由根目录 `package.json` 决定，当前为 `0.1.3`
- 目标架构：仅 Apple Silicon M 系列原生 `arm64`
- 分发范围：Mac 本机未签名内部包；当前没有 `v0.1.3` Release 或下载资产
- 构建工具：Apple 原生 `pkgbuild`、`productbuild`、`pkgutil`、`lipo`、`plutil`、`ditto`、`shasum`
- 本机统一入口：`npm run build:mac-local`（等价 `bash scripts/build-mac-local.sh`），不接受构建参数
- 默认输出：`artifacts/macos-arm64/<version>/`；重复构建使用 `<version>-2/`、`<version>-3/` 等新目录
- 执行位置：`Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge`，以 Apple Silicon 原生 macOS 执行

现行约束以 [仓库执行约定](../AGENTS.md) 为准：Git 仅同步代码，不使用 GitHub Actions 或托管 runner，不构建、测试或发布 Intel `x64` 包。默认构建不发布、不安装、不打开应用，也不影响现有服务。

## 1. 构建接口与产物

在 Apple Silicon 原生 arm64 Terminal 的仓库根目录直接执行，不需要额外确认或转交其他会话：

```bash
npm run build:mac-local
# 等价入口
bash scripts/build-mac-local.sh
```

脚本不接受构建参数，只支持 `--help`。它先确认是 Apple Silicon 原生 `arm64`，然后在临时工作目录中依次运行：

```bash
node scripts/build-offline.js --arch arm64 --output <temp-offline> --cache .cache/offline-build
bash <temp-pkg-repo>/scripts/build-pkg.sh arm64
```

因此不需要手工运行 `npm run build:offline` 或 `bash scripts/build-pkg.sh`，也不会在仓库的 `artifacts/offline/`、`artifacts/pkg/` 留下中间物。`.cache/offline-build/` 仅保存已校验的下载和 npm 缓存。

首次输出到：

```text
artifacts/macos-arm64/0.1.3/LarkBridge-0.1.3-macos-arm64.pkg
artifacts/macos-arm64/0.1.3/LarkBridge-0.1.3-macos-arm64.pkg.sha256
```

已有同版本目录时，脚本创建 `artifacts/macos-arm64/0.1.3-2/`、`0.1.3-3/` 等新目录，只在新目录通过全部检查后写入上述两个文件，不覆盖旧构建。`.pkg.sha256` 只有一行，格式为 `<64 位小写 SHA-256><两个空格><PKG 文件名>`；构建失败或后置校验失败时不会发布未完成的 PKG。

## 2. 输入与架构审核

生成器不会直接信任请求参数或 ZIP 文件名，构建前依次执行以下检查。

1. 从 `package.json` 读取并验证语义版本，拼接输入和输出文件名；`package-lock.json` 的版本必须与 `package.json` 一致。
2. 精确解析离线 ZIP 的 `.sha256`，要求 64 位十六进制、两个空格和预期文件名，再运行 `shasum -a 256 -c`。
3. 使用 `ditto -x -k` 解包，要求唯一顶层目录为 `LarkBridge`。
4. 拒绝符号链接、设备、套接字等非普通文件，并拒绝 `._*`、`.AppleDouble`、`.DS_Store`、`__MACOSX` 等 AppleDouble 或 Finder 元数据。
5. 校验 `SHA256SUMS` 的每一行，使用固定位置解析 64 位小写哈希、两个空格和完整相对路径；拒绝绝对路径、反斜杠和 `..` 路径段。
6. 运行 `shasum -a 256 -c SHA256SUMS`，核对完整载荷。
7. 核对 `offline-manifest.json`、载荷内 `package.json` 和仓库 `package.json` 的版本一致，manifest 架构必须为 `arm64`。
8. 使用 `lipo -archs` 核对 `runtime/bin/node` 只支持 `arm64`；ZIP 与 PKG 均不得包含 `runtime/bin/copilot`。
9. 确认官方 ZIP 中的 `scripts/lib/select-node.sh` 存在且导出 `resolve_larkbridge_node`，并确认 `scripts/install-mac.sh` 继续引用该文件。
10. 确认载荷包含运行时 `src/config.js` 和核心 `src/` 入口；缺少任一必需文件立即失败。此前缺 `src/config.js` 的候选不得继续构建、分发或安装。

不要向 `build-pkg.sh` 传入 `x64`，也不要直接用旧的 Intel ZIP 作为输入。

## 3. .app 载荷布局与配置入口

PKG 的实际系统载荷根目录为：

```text
/Applications/LarkBridge.app/Contents/Resources/LarkBridge
```

完整结构如下：

```text
/Applications/LarkBridge.app/
  Contents/
    Info.plist
    MacOS/
      LarkBridge
    Resources/
      LarkBridge/
        package.json
        package-lock.json
        prompt.md
        offline-manifest.json
        SHA256SUMS
        THIRD_PARTY_NOTICES.md
        runtime/bin/node
        src/
        scripts/
          install-mac.sh
          install.js
          status-mac.sh
          uninstall-mac.sh
          lib/select-node.sh
        node_modules/
        licenses/
```

`Info.plist` 固定以下关键字段：

| 字段 | 值 |
| --- | --- |
| `CFBundleIdentifier` | `com.larkbridge.mac` |
| `CFBundleDisplayName` | `LarkBridge` |
| `CFBundleExecutable` | `LarkBridge` |
| `CFBundleShortVersionString` | 来自 `package.json` |
| `CFBundleVersion` | 来自 `package.json` |
| `LSMinimumSystemVersion` | `13.5` |
| `NSAppleEventsUsageDescription` | `用于打开终端完成 LarkBridge 配置或升级。` |
| `NSHighResolutionCapable` | `true` |

`Contents/MacOS/LarkBridge` 是普通用户会话入口，行为固定如下：

1. 用 `/usr/bin/id -u` 拒绝 UID 0。
2. 从自身只读 bundle 路径计算 `APP_ROOT`，固定指向 `Contents/Resources/LarkBridge`。
3. 加载官方 ZIP 自带的 `scripts/lib/select-node.sh` 并调用 `resolve_larkbridge_node`。
4. 使用解析出的随包 Node 运行 `scripts/install.js --terminal`，沿用现有 Copilot 登录预检、飞书凭据隐藏输入和已有配置保留逻辑。

该入口不读取用户配置来决定是否启动 root，不包含 `sudo`，不写系统目录。`.app` 和系统载荷由 `pkgbuild --ownership recommended` 安装为只读的系统文件，用户配置、Copilot 登录、工作区、状态、日志和用户 LaunchAgent 仍由普通用户安装流程写入当前用户目录。

现有 0.1.1 ZIP 安装兼容的用户数据路径保持不变：

```text
~/Library/Application Support/LarkBridgeMac/config.json
~/Library/Application Support/LarkBridgeMac/state/
~/Library/Application Support/LarkBridgeMac/runtime/
~/Library/Application Support/LarkBridgeMac/workspace/
~/Library/Logs/LarkBridgeMac/
~/Library/LaunchAgents/com.larkbridge.mac.plist
```
## 4. 原生命令与升级卸载

### 4.1 组件包

生成器先调用 Apple 原生 `pkgbuild`：

```text
pkgbuild
  --root <staging-payload>
  --component-plist <staging-component.plist>
  --identifier com.larkbridge.mac.pkg
  --version <package.json version>
  --install-location /
  --ownership recommended
```

`component.plist` 固定包含：

| 键 | 值 | 作用 |
| --- | --- | --- |
| `RootRelativeBundlePath` | `Applications/LarkBridge.app` | 固定安装位置 |
| `BundleIsRelocatable` | `false` | 禁止按 Finder 中移动后的位置改写包 |
| `BundleHasStrictIdentifier` | `true` | 仅替换相同 bundle identifier |
| `BundleIsVersionChecked` | `true` | 不允许用旧版本覆盖已安装的新版本 |
| `BundleOverwriteAction` | `upgrade` | 原子替换旧 bundle 并移除已废弃文件 |

### 4.2 无 root 安装脚本

生成器不启用 `pkgbuild` 安装脚本，最终 PKG 不含任何系统安装脚本。系统安装阶段只复制 `/Applications/LarkBridge.app`，不读取、创建或修改任何用户配置、Copilot 登录、工作区、状态目录或 LaunchAgent。

原 ZIP 中的运行脚本只作为 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/` 下的普通资源随 app 安装。它们不会在系统安装阶段执行，只能由当前普通用户在应用入口或显式命令中运行。

### 4.3 产品包

生成器再调用 Apple 原生 `productbuild`：

```text
productbuild
  --distribution <staging-Distribution.xml>
  --package-path <staging-component-directory>
  <temporary-output.pkg>
```

`Distribution.xml` 固定要求：

| 项目 | 值 |
| --- | --- |
| 安装域 | 仅本机系统卷 |
| 用户目录安装 | 禁用 |
| 任意卷安装 | 禁用 |
| 自定义选择界面 | 禁用 |
| Installer JavaScript | 禁用 |
| 目标架构 | 仅 `arm64`，与输入 arm64 ZIP 一致 |
| 包标识 | `com.larkbridge.mac.pkg` |
| 版本 | 来自 `package.json` |

同一 `com.larkbridge.mac.pkg` 标识和递增版本使 Installer 将后续包识别为升级。当前内部 arm64 PKG 为未签名包，生成器不调用 `productsign`、`codesign` 或 `notarytool`，也不发布。

### 4.4 用户态升级与首次配置

PKG 只负责把新版 app 安装到 `/Applications/LarkBridge.app`。系统安装器不会切换用户配置或 Copilot CLI。ZIP 与 PKG 只包含 Node、SDK 和生产依赖，不包含 Copilot CLI。已有可用系统 `copilot` 直接复用；显式外部 `copilotPath` 严格生效，失效时提示修正或清除，不会静默改用其他路径。选中路径会写入用户配置和 LaunchAgent，可执行性、协议与登录检查在停止旧服务前完成；检查失败不得停止现有服务。

安装确认后，已有配置用户由本机 Agent 或用户在普通用户会话中显式执行一次：

```bash
bash "/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh" --upgrade
```

该升级入口使用随包 Node 运行时，并复用已安装的系统 Copilot CLI，或严格使用显式指定的外部路径。它保留现有 `config.json`、用户记忆、状态、工作区、绑定身份和附件，在确认新运行前提可用后停止旧服务、替换用户运行副本并启动新版 LaunchAgent。预检或安装失败时不得停止现有服务。它不会由系统安装器自动调用，也不会由 root 读取用户配置。

对于没有配置的新用户，在 Finder 或启动台打开 `/Applications/LarkBridge.app`。app 入口以普通用户运行 `scripts/install.js --terminal`，打开终端并沿用现有 Copilot 登录检查、飞书凭据隐藏输入和工作区选择流程。

对于已有配置的用户，直接打开 `/Applications/LarkBridge.app` 也无需修改代码或重新输入。现有入口仍运行 `scripts/install.js --terminal`，随后由现有流程执行包内 `scripts/install-mac.sh`。安装器检测到规范 `config.json` 后选择 `preserve` 模式，不会要求重新输入 Copilot 登录或飞书凭据，并会更新用户运行副本、保留配置并重启 LaunchAgent。该路径会打开终端窗口后自动关闭，属于现有交互行为。需要不经过终端窗口的显式升级时，使用上面的 `--upgrade` 命令。

若本机没有可用 Copilot CLI 且已有 npm，由员工本人按 [README 的 Copilot CLI 前提与安装](../README.md#copilot-cli-前提与安装) 运行唯一安装命令 `npm install -g @github/copilot`，再单独检查 `copilot --version` 并完成登录，最后重新打开应用或重新运行上面的升级入口。不要以 `sudo` 安装。ZIP 与 PKG 不再提供 Copilot CLI 副本，也不得把其他架构或旧候选的内置结果记为当前验证通过。

### 4.5 两层卸载

用户态卸载和系统载荷卸载必须分开执行。

先使用 app bundle 内自带的普通用户脚本停止并移除用户服务和用户运行副本：

```bash
bash "/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/uninstall-mac.sh"
```

该命令保留 `config.json`、用户记忆、状态、日志、工作区和已有附件。若确认不再保留 bridge 自有配置与状态，可追加 `--purge`。`--purge` 也不会删除用户工作区。

```bash
bash "/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/uninstall-mac.sh" --purge
```

完成用户态卸载后，再移除系统 app 和安装收据。

```bash
# 可在 Finder 中把 /Applications/LarkBridge.app 移到废纸篓，或由管理员执行：
sudo /bin/rm -rf "/Applications/LarkBridge.app"
sudo /usr/sbin/pkgutil --forget com.larkbridge.mac.pkg
```

只移除系统 app 不会删除用户配置或用户 LaunchAgent。只运行用户态卸载脚本也不会移除 `/Applications/LarkBridge.app` 或安装收据。

## 5. 未签名内部交付与 Gatekeeper

当前本机生成的 PKG 没有 Developer ID Installer 签名，也没有 Apple 公证或 staple。`pkgutil --check-signature` 应显示 `Status: no signature`。同名 `.pkg.sha256` 只能证明本地文件内容与 sidecar 一致，不能证明发布者拥有 Apple 开发者身份。

`0.1.3` 尚无真实 Release 或下载资产。`scripts/download-pkg.sh` 仅保留为历史或未来真实发布时的可选下载通道，沿用原版本约定并拒绝 Intel；当前 README 不提供未发布包的下载 URL、过期脚本摘要或旧式一键命令。不要通过删除 `com.apple.quarantine`、关闭 Gatekeeper 或运行 `spctl --master-disable` 绕过系统保护。

## 6. 本机构建边界

- 只在 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge` 本机、Apple Silicon 原生 macOS 执行构建与校验。
- 旧 GitHub Actions workflow 已移除；不要恢复或触发 Actions，不使用托管 runner，也不等待远端发布任务。
- Git 只用于代码同步。不要提交缓存、`artifacts/`、安装包、sidecar 或本地配置，也不要默认提交、推送、打 tag 或创建 Release。
- 默认构建不发布、不安装、不打开 `/Applications/LarkBridge.app`、不调用 `install-mac.sh`、不操作 LaunchAgent，也不重启现有服务。
- 用户已在该 Mac 本机时直接运行 `npm run build:mac-local`；仅接手已有“更新 lark_bridge”会话时需要协调者取得用户授权后直派，普通构建无须等待或经由其他会话。

## 7. 校验清单

### 7.1 构建与只读 smoke

在仓库根目录执行：

```bash
npm run build:mac-local
```

入口会在临时工作目录自动完成并校验：sidecar 单行格式与 SHA-256、`pkgutil --expand-full` 后唯一 `Applications/LarkBridge.app`、必需运行时文件与执行权限、manifest/包内版本、`runtime/bin/node` 仅含 `arm64` 且版本为 `26.15.1`、载荷根 `Contents/Resources/LarkBridge` 含 `src/config.js` 与核心入口。随后它用隔离的临时 `HOME`、`TMPDIR`、XDG 目录和 `COPILOT_HOME`，以随包 Node 导入 `src/index.js` 并确认导出 `main`；该 smoke 不读写当前用户配置，也不启动服务。

入口成功后会打印实际输出目录。需要独立复核签名状态和 sidecar 时，使用该目录（首次为 `artifacts/macos-arm64/0.1.3/`）：

```bash
cd artifacts/macos-arm64/0.1.3
shasum -a 256 -c LarkBridge-0.1.3-macos-arm64.pkg.sha256
pkgutil --check-signature LarkBridge-0.1.3-macos-arm64.pkg
```

任务完成标准：

- 本次输出目录只含当前版本的 `arm64` PKG 和 `.pkg.sha256`，`shasum -a 256 -c` 通过。
- `pkgutil --check-signature` 明确显示 `Status: no signature`；不得描述为已签名、已公证或可公开下载。
- 入口全部校验通过，且没有运行 `install-mac.sh`、打开 `/Applications/LarkBridge.app`、修改 LaunchAgent 或影响现有服务。
- 不运行会连带构建或测试 Intel 的命令；历史双架构结果不作为当前 `0.1.3` arm64 交付证明。

### 7.2 安装或升级验收（仅用户明确授权后）

默认构建不进入以下步骤。只有用户明确要求安装或升级时，才先在仓库外 `0700` 私有目录备份配置目录、LaunchAgent、现有 app 或上一版已验收 PKG，以及用户要求保留的工作区。

1. 校验 `.pkg.sha256` 后打开 PKG，按系统 Installer 流程确认安装。
2. 核对 `/Applications/LarkBridge.app` 属于 `root:wheel`，bundle 中没有 `config.json`、密钥、Copilot 登录文件或用户工作区。
3. 核对安装收据 `pkgutil --pkg-info com.larkbridge.mac.pkg` 的标识和版本。
4. 已有配置用户安装 PKG 后，确认系统安装阶段没有修改现有 `config.json`、用户状态或 LaunchAgent，也没有执行系统安装脚本。
5. 在同一个普通用户会话执行 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade`，确认配置不重复输入，升级后只运行一个新版服务，记忆、状态、工作区和附件仍在原路径。
6. 已有配置用户直接打开 `/Applications/LarkBridge.app`，确认不会重新询问 Copilot 登录或飞书凭据，配置保留且 LaunchAgent 被更新并重启；该路径与显式升级二选一。
7. 新用户安装 PKG 后按规定初始化。未配置用户仅安装 PKG 时，确认系统安装阶段不创建 `config.json`、LaunchAgent 或其他用户状态。
8. 安装后读取应用版本并运行 `scripts/status-mac.sh`；只汇报脱敏健康状态和退出码，不输出配置、完整用户/群 ID 或日志原文。
9. 按第 4.5 节验证时不得使用 `--purge` 或删除用户数据；PKG 安装验证不得绕过 Gatekeeper 或企业设备策略。

### 7.3 当前实测边界

- 本机已实测 Node 26 和 Apple Silicon 原生 macOS 构建、运行前提；仓库随包 Node 固定为 `26.15.1`。
- 已有 `0.1.3` 只在 Mac 本地服务验证健康，尚未发布 Release，也没有可下载 assets。该结果不替代真实 PKG 安装升级验收。
- 历史 `v0.1.2` 双架构和 GitHub Actions 记录仅作历史背景；当前不再构建、测试或发布 Intel，也不使用托管 runner。
