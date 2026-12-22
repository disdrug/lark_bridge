# 飞书 Bridge 速查 · 0.1.0

## 飞书后台

1. [开发者后台](https://open.feishu.cn/app) → 企业自建应用 → 开启「机器人」。从飞书工作台或搜索进入单聊，不用建工作台小组件。
2. [本次试点：快速复制 Open ID](https://open.feishu.cn/api-explorer/cli_aba311ba85f89d3c?apiName=create&project=im&resource=message&version=v1) → `receive_id_type` 选 `open_id` → 选手机登录的本人，复制 `ou_…`。**换应用必须在[调试台](https://open.feishu.cn/api-explorer)切换 App ID 后重新查。**
3. 权限管理 → 批量导入以下 5 项应用身份权限，依次用于接收私聊、回复、下载、上传、流式卡片。群聊权限不能替代第一项。

```json
{"scopes":{"tenant":[
  "im:message.p2p_msg:readonly",
  "im:message:send_as_bot",
  "im:message:readonly",
  "im:resource",
  "cardkit:card:write"
],"user":[]}}
```

4. **先启动 Bridge**，再到「事件与回调 → 事件配置」保存长连接，订阅 `im.message.receive_v1` 和 `application.bot.menu_v6`。回调配置留空。
5. 机器人 → 自定义菜单 → 悬浮菜单 → **新建会话** → 推送事件 → 事件 ID 填 `new_session`。可用范围选本人，创建版本并发布。飞书 7.22+，发布后等约 5 分钟。

## 启停命令

Mac 在仓库目录运行 `./scripts/install-mac.sh`，先检查 Copilot CLI 登录状态（未登录先在终端执行 `copilot login`），通过后再按提示填 App ID、本人 Open ID、App Secret 和工作区。智能体代开终端可用 `./scripts/install-mac.sh --terminal`，成功后窗口自动关闭，失败保留提示。安装后随用户登录后台启动，关终端不影响；睡眠或注销时不可用。

```bash
./scripts/status-mac.sh                                      # 查状态
launchctl kickstart "gui/$(id -u)/com.larkbridge.mac"        # 手动启动已注册服务
launchctl kickstart -k "gui/$(id -u)/com.larkbridge.mac"     # 改配置后重启
launchctl bootout "gui/$(id -u)/com.larkbridge.mac"          # 停止并卸载本次登录的服务
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.larkbridge.mac.plist"  # 停止后重新加载并启动
```

Windows 本次仅前台调试：仓库目录执行 `node .\.local-win-retry.mjs`，仅临时脚本仍在且未运行时可用。输入 `q` 回车或连接满 40 分钟退出并清理脚本。**同一应用切到 Mac 前先停 Windows。**

## 快速排错

- 新版可把文字和附件一起发。取文件可说“把刚才那个 PPT 发给我”，也可直接发 `/send 报告.pptx`。
- 私聊先发 `/new`，收到「会话已重置。」再发「你好」。`unauthorized`：先核对同一应用下本人的 Open ID。Mac 配置在 `~/Library/Application Support/LarkBridgeMac/config.json`，改完重启。
- `/new` 能用但按钮报 `unsupported_key`：检查已发布菜单的事件 ID 是否精确为 `new_session`，不要选「发送文字消息」。
