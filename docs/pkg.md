# LarkBridge macOS 内测 PKG 构建与分发

- 产品版本：由项目根 `package.json` 的 `version` 决定，当前为 `0.1.2`
- 目标架构：macOS `arm64` 与 `x64`
- 分发范围：无 Developer ID 的组织内测预发布
- 构建工具：Apple 原生 `pkgbuild`、`productbuild`、`pkgutil`、`lipo`、`plutil`、`ditto`、`shasum`
- 生成器入口：`bash scripts/build-pkg.sh arm64` 或 `bash scripts/build-pkg.sh x64`
- 获取方式：从 [v0.1.2 预发布页](https://github.com/disdrug/lark_bridge/releases/tag/v0.1.2) 获取当前列出的 PKG；若尚未列出资产，使用源码安装。修复 `src/config.js` 打包漏项前生成的 ZIP/PKG 均不合格，不得分发或作为升级输入。

## 1. 构建接口与产物

命令必须在 macOS 上、项目根目录执行，且对应离线 ZIP 已经生成。

```bash
bash scripts/build-pkg.sh arm64
bash scripts/build-pkg.sh x64
```

输入文件固定为：

```text
artifacts/offline/lark-bridge-mac-<version>-macos-<arch>.zip
artifacts/offline/lark-bridge-mac-<version>-macos-<arch>.zip.sha256
```

输出文件固定为：

```text
artifacts/pkg/LarkBridge-<version>-macos-arm64.pkg
artifacts/pkg/LarkBridge-<version>-macos-arm64.pkg.sha256
artifacts/pkg/LarkBridge-<version>-macos-x64.pkg
artifacts/pkg/LarkBridge-<version>-macos-x64.pkg.sha256
```

当前 `0.1.2` 的实际文件名是：

```text
artifacts/pkg/LarkBridge-0.1.2-macos-arm64.pkg
artifacts/pkg/LarkBridge-0.1.2-macos-x64.pkg
```

`.pkg.sha256` 只有一行，格式为 `<64 位小写 SHA-256><两个空格><PKG 文件名>`。生成器先在 `artifacts/pkg/` 下建立私有临时目录，完成构建和哈希计算后再移动到最终文件名。构建失败时不会删除已有正式产物，退出时也不会留下 `.pkg-build.*` 临时目录。

## 2. 输入与架构审核

生成器不会直接信任请求参数或 ZIP 文件名，构建前依次执行以下检查。

1. 从 `package.json` 读取并验证语义版本，拼接输入和输出文件名。
2. 精确解析离线 ZIP 的 `.sha256`，要求 64 位十六进制、两个空格和预期文件名，再运行 `shasum -a 256 -c`。
3. 使用 `ditto -x -k` 解包，要求唯一顶层目录为 `LarkBridge`。
4. 拒绝符号链接、设备、套接字等非普通文件，并拒绝 `._*`、`.AppleDouble`、`.DS_Store`、`__MACOSX` 等 AppleDouble 或 Finder 元数据。
5. 校验 `SHA256SUMS` 的每一行，使用固定位置解析 64 位小写哈希、两个空格和完整相对路径。路径允许空格，拒绝绝对路径、反斜杠和 `..` 路径段。该校验不依赖 `NF == 2`，也不使用 BSD awk 兼容性不稳定的区间量词。
6. 运行 `shasum -a 256 -c SHA256SUMS`，核对完整载荷。
7. 核对 `offline-manifest.json`、载荷内 `package.json` 和仓库 `package.json` 的版本一致，manifest 架构与命令参数一致。
8. 使用 `lipo -archs` 核对 `runtime/bin/node` 的真实 Mach-O 架构，`arm64` 只接受 `arm64`，`x64` 只接受 `x86_64`。ZIP 与 PKG 不包含 `runtime/bin/copilot`。
9. 确认官方 ZIP 中的 `scripts/lib/select-node.sh` 存在且导出 `resolve_larkbridge_node`，并确认 `scripts/install-mac.sh` 继续引用该文件。
10. 确认载荷包含运行时 `src/config.js` 和核心 `src/` 入口；缺少任一必需文件立即失败。此前缺 `src/config.js` 的候选不得继续构建、分发或作为输入。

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
| 目标架构 | `arm64` 或 `x86_64`，与输入 ZIP 一致 |
| 包标识 | `com.larkbridge.mac.pkg` |
| 版本 | 来自 `package.json` |

同一 `com.larkbridge.mac.pkg` 标识和递增版本使 Installer 将后续包识别为升级。当前 0.1.2 PKG 为未签名内测包，生成器不调用 `productsign`、`codesign` 或 `notarytool`。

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

## 5. 未签名内测分发与 Gatekeeper

当前发布物没有 Developer ID Installer 签名，也没有 Apple 公证或 staple。`pkgutil --check-signature` 应显示 `Status: no signature`。同名 `.pkg.sha256` 只能证明下载内容与发布附件一致，不能证明发布者拥有 Apple 开发者身份。

建议由 GitHub Release 附带并在校验后打开系统 Installer 的辅助脚本分发。辅助脚本、PKG 与 sidecar 由同一 workflow 发布。用户应确认下载来源为企业指定的 GitHub Release 地址。不要通过删除 `com.apple.quarantine`、关闭 Gatekeeper 或运行 `spctl --master-disable` 绕过系统保护。若 macOS 拒绝未签名安装包，应按系统提示在“隐私与安全性”中由用户明确确认，或由 IT 通过受管渠道部署。

## 6. GitHub Actions 接口

`.github/workflows/release-macos-pkg.yml` 按架构矩阵执行以下顺序：

1. 在真实 macOS runner 生成匹配架构的离线 ZIP。
2. 在相同架构 runner 执行 `bash scripts/build-pkg.sh "$ARCH"`。
3. 检查 `artifacts/pkg/LarkBridge-${VERSION}-macos-${ARCH}.pkg`。
4. 检查未签名状态、展开后的包结构、唯一 `Applications/LarkBridge.app`、载荷根目录 `Contents/Resources/LarkBridge`、PKG 内没有任何系统安装脚本、Mach-O 架构和内部 `SHA256SUMS`。
5. 上传 PKG、`.pkg.sha256`、元数据和辅助下载脚本，发布为 GitHub prerelease，不标记 latest。

生成器已经写入 `.pkg.sha256`，workflow 可能还会在后续步骤重新生成并校验同名 sidecar。两者格式保持一致。若后续 workflow 调整，必须保持 `scripts/build-pkg.sh <arm64|x64>` 的单参数接口、`artifacts/pkg/` 输出目录、`LarkBridge-<version>-macos-<arch>.pkg` 文件名、`Contents/Resources/LarkBridge` 载荷根目录和无 root 安装脚本的约束。

## 7. 验证清单

非 macOS 上的自动测试使用假 `ditto`、`plutil`、`lipo`、`pkgbuild`、`pkgutil`、`productbuild` 命令验证生成器逻辑。以下项目仍必须在真实 macOS 构建机和安装机执行。

### 7.1 构建机

```bash
node --test test/build-pkg.test.js
bash -n scripts/build-pkg.sh
bash scripts/build-pkg.sh arm64
# 在 Intel runner 或支持 x64 交叉构建的 macOS 构建机：
bash scripts/build-pkg.sh x64
```

任务完成标准如下：

- 两个架构的 PKG 和 `.pkg.sha256` 名称、版本、哈希正确。
- `pkgutil --check-signature` 明确显示 `Status: no signature`。
- `pkgutil --expand-full` 后没有 Scripts 目录或任何系统安装脚本。
- 系统载荷只出现在 `/Applications/LarkBridge.app`，没有 `Users/`、LaunchAgent 或配置文件。
- 载荷根为 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge`，且包含运行时 `src/config.js`。
- `runtime/bin/node` 的 `lipo -archs` 匹配 `arm64` 或 `x86_64`，载荷中不存在 `runtime/bin/copilot`。
- 在载荷根运行 `shasum -a 256 -c SHA256SUMS` 全部通过。

### 7.2 目标 Mac

至少各在一台 arm64 和 x64 Mac 上验证以下状态。

1. 校验 `.pkg.sha256` 后打开 PKG，按系统 Installer 流程确认安装。
2. 核对 `/Applications/LarkBridge.app` 属于 `root:wheel`，bundle 中没有 `config.json`、密钥、Copilot 登录文件或用户工作区。
3. 核对安装收据 `pkgutil --pkg-info com.larkbridge.mac.pkg` 的标识和版本。
4. 已有配置用户安装 PKG 后，确认系统安装阶段没有修改现有 `config.json`、用户状态或 LaunchAgent，也没有执行系统安装脚本。
5. 在同一个普通用户会话执行 `/Applications/LarkBridge.app/Contents/Resources/LarkBridge/scripts/install-mac.sh --upgrade`，确认配置不重复输入，升级后只运行一个新版服务，记忆、状态、工作区和附件仍在原路径。
6. 已有配置用户直接打开 `/Applications/LarkBridge.app`，确认终端窗口打开后自动关闭，没有重新询问 Copilot 登录或飞书凭据，配置保留且 LaunchAgent 被更新并重启。
7. 新用户安装 PKG 后直接打开 `/Applications/LarkBridge.app`，确认以普通用户身份初始化，完成 Copilot 登录检查和隐藏凭据输入。
8. 未配置用户仅安装 PKG 时，确认系统安装阶段不创建 `config.json`、用户 LaunchAgent 或其他用户状态。
9. 按第 4.5 节验证用户态卸载保留工作区，再验证系统 app 与收据移除。
10. 在浏览器下载场景确认未签名包的 Gatekeeper 行为，并确认分发流程没有移除隔离属性或关闭 Gatekeeper。

### 7.3 GitHub 托管 Intel 实测、个人 Mac 首次测试与当前决策

- GitHub 托管 Intel macOS 15 第 2 次构建的旧候选已完成 PKG 构建和系统安装，随包 Node 可用，但包内 `runtime/bin/copilot --version` 报 `dyld: ... unsupported thread-local, larger than 4GB`，退出码 `134`。该失败属于 GitHub 托管 Intel 构建。
- 个人 Mac 是 arm64，系统 Copilot 可用。首次测试为 `351/367`，其中 14 项来自临时目录路径别名，2 项来自真实 Copilot 干扰；两类问题已在 `92e738d` 修复。后续 Mac 实测 `377/377` 通过，源码更新到 `602a508`，与发行源 `2a8afdd` 的运行时源码一致；运行文件、服务状态和中文指令解析已核验，但尚未在飞书客户端真实点击菜单。
- 内置 Copilot 失败与个人 Mac 测试分开记录。当前 ZIP 与 PKG 完全移除 Copilot CLI，只携带 Node、SDK 和生产依赖。已有可用系统 CLI 直接复用；缺少时由用户在已有 npm 的环境执行 `npm install -g @github/copilot`，登录另按提示完成。
- GitHub Actions #6 已在 `2a8afdd` 上重新构建并发布双架构 PKG，Release 为未签名、未公证的 prerelease，不是 Latest。源码核验不替代目标机真实安装升级或飞书菜单点击验收；不承诺所有 Intel 版本兼容。
