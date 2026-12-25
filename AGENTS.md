# LarkBridge for Mac 仓库约定

本文件只记录当前项目的构建、校验与交付规则；历史双架构、GitHub Actions 和 GitHub Release 说明不再作为操作入口。

## 构建与目录

- 只在 Apple Silicon 原生 macOS 的 arm64 Terminal 执行；本机目录为 `Mac.51vr.local` 的 `/Users/disdrug/code/lark/lark_bridge`。若 Terminal 运行在 Rosetta 下，先重开原生 arm64 Terminal。
- 用户已在这台 Mac 本机时，直接运行，无需再次询问或转交其他会话：

```bash
npm run build:mac-local
# 等价入口
bash scripts/build-mac-local.sh
```

- 脚本不接受构建参数；仅支持 `--help`。它内部依次调用 `node scripts/build-offline.js --arch arm64` 和 `bash scripts/build-pkg.sh arm64`；不要自行补 `x64` 或 `--arch all`。
- 只有需要接手已存在的“更新 lark_bridge”会话时，才须由协调者取得用户授权后直派。子 Agent 不自行创建、调用或转派其他会话；普通本机构建不依赖该会话。
- 首次输出到 `artifacts/macos-arm64/0.1.3/`；重复构建依次创建 `0.1.3-2/`、`0.1.3-3/`，不覆盖旧目录。每个目录只含 `LarkBridge-0.1.3-macos-arm64.pkg` 与 `LarkBridge-0.1.3-macos-arm64.pkg.sha256`。
- 不要把 `.cache/`、`artifacts/`、`node_modules/`、安装包、sidecar 或本地配置提交到 Git。

## 边界与备份

- 只交付 Apple Silicon 原生 `arm64` PKG 与同名 `.pkg.sha256`；不构建、测试、验收或发布 Intel 包。
- Git 只用于代码同步。不使用 GitHub Actions 或托管 runner；`scripts/download-pkg.sh` 仅保留为历史或未来真实发布时的可选下载通道，并拒绝 Intel。当前 `0.1.3` 只在 Mac 本地服务健康，尚无 tag/Release 或可下载资产，不得承诺下载可用。
- 默认构建不发布、不安装、不打开应用、不重启服务，也不读写用户配置；脚本的最小 smoke 使用隔离临时目录。
- 只有用户明确要求安装或升级时才先备份。把 `~/Library/Application Support/LarkBridgeMac/`、`~/Library/LaunchAgents/com.larkbridge.mac.plist`、现有 `/Applications/LarkBridge.app` 或上一版已验收 PKG，以及指定工作区保存到仓库外私有目录（`0700`）；不读取或打印配置内容，不用 `--purge`、`reset` 或删除用户数据代替备份。

## 验收与交付

- 入口会自动校验 sidecar 格式及 SHA-256、唯一 `Applications/LarkBridge.app`、必需运行时文件、版本、`arm64` 架构、随包 Node（`26.15.1`）及隔离环境下的入口模块导入。不要重复增加会触碰服务的 smoke。
- 需要独立复核时，对本次入口最终打印的目录执行：

```bash
cd artifacts/macos-arm64/0.1.3
shasum -a 256 -c LarkBridge-0.1.3-macos-arm64.pkg.sha256
pkgutil --check-signature LarkBridge-0.1.3-macos-arm64.pkg
```

- 当前内部包应为 `Status: no signature`，未签名、未公证；不得写成已签名或已公开发布。
- 交付只报实际目录、PKG 路径、SHA-256 和校验结论；不输出密钥、凭据、完整用户/群 ID、配置或日志原文。未经用户明确要求安装时，注明未安装、未重启服务。
