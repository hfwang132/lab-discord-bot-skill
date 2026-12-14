---
name: lab-discord-bot
description: 为科研或工程团队搭建项目专属 Discord AI 助手（可选安全操控共用实验室电脑）：Tailscale 单向 tag:lab 接入与 Win32-OpenSSH 隔离、Discord 最小权限频道与白名单配对、宿主机隔离的 ACP/MCP AI 守护进程、多层写保护与自动提交钩子，以及 Windows 无黑窗常驻托管。只要涉及给实验室或项目搭 Discord bot、远程操控实验室电脑、隔离 AI 助手的权限与全局配置、或把现有仓库接进 Discord 频道并自动提交，都先读这份。
---

# 实验室项目 Discord AI 助手搭建指南

把一个项目仓库接进私有 Discord 频道，让合作者通过聊天读写仓库、分析数据，并在需要时远程操作共用实验室电脑；同时保证助手改不了自己的控制代码、看不到宿主机其他目录与个人配置，实验室电脑也连不回个人设备。

## 三段式架构与后端替换边界

整套系统分三层，只有中间的“AI 引擎层”与具体 CLI 产品有关，其余两层与所选 agent 无关：

```text
Discord 私有频道（一项目一应用、最小权限、用户白名单）
        ↕ Discord Gateway（宿主机本地守护进程）
宿主机隔离层（桥接进程 + MCP 工具 + 隔离配置 + 生命周期钩子 + 无黑窗托管）
        ↕ 单向 Tailscale（tag:lab）+ Win32-OpenSSH（可选）
共用实验室电脑（无回连个人设备路径、不放个人私钥、支持桌面会话投送）
```

- **开箱即用参考模板**：`templates/` 以 Antigravity CLI（`agy acp`）为引擎，采用 JSON-RPC stdio（ACP）+ 本地 stdio MCP 代理驱动，通过 `--gemini-dir` 与 `--include-default-customizations=false` 完全隔绝宿主机用户的全局规则、个人 skills 与全局 MCP，并静默复用本机登录凭据。
- **换用其他 AI 后端时只需替换哪一层**：

| 目标后端 | 可原样复用的部分 | 需要替换的部分 |
|---|---|---|
| 其他支持 ACP 的 CLI / 适配器 | Tailscale/SSH 实验室层、Discord 后台与 `access.json`、`mcp-stdio.ts`、`lab/` MCP 服务、钩子逻辑与无黑窗托管 | `bridge/server.ts` 中生成隔离配置与启动子进程的部分（`writeAgyConfig`、`AcpBridge.start`），以及钩子输入输出字段名 |
| Claude Code（`--channels` / `--restricted`） | Tailscale/SSH 实验室层、Discord 后台配置、`lab/` MCP 服务、钩子逻辑（`guard_write.py` / `autocommit.py` 的校验规则） | 用其原生频道与受限会话替代 `bridge/server.ts` 中的 ACP 桥接循环，并按其钩子 JSON 协议适配输入输出字段 |

## 仓库与宿主机目录布局

不要把 bot 配置放进 `.agents/` 或 `.claude/` 等容易被日常开发会话自动扫描的目录；把配置与运行代码统一收进 `.bot/`，并把 `.bot/` 设为 bot 不可写：

```text
<项目仓库>/
├── .bot/
│   ├── discord/
│   │   └── project.json          # 项目专属配置（规则列表、实验室主机、冻结文件、巡检脚本）
│   └── runtime/                  # 拷贝 templates/（多项目共用时可做成一个独立 git 子模块）
│       ├── brief-common.md       # 所有项目共用的行为须知
│       ├── brief-lab.md          # 启用实验室电脑工具时的须知
│       ├── ctl.ps1 / set-token.ps1 / run-hidden.vbs
│       ├── ops.py / pair.py / guard_write.py / autocommit.py / hourly.py
│       ├── bridge/               # Discord <-> ACP 桥接守护进程与 stdio MCP 代理
│       └── lab/                  # 实验室电脑 stdio MCP 服务与桌面投送脚本
├── docs/discord-brief.md         # 项目专属说明（允许 bot 自行维护）
└── discord-work/                 # 临时工作区（加进 .git/info/exclude，不入库）
    └── inbox/                    # 下载的 Discord 附件落在这里，避免仓外读取

~/.agy-bots/<项目文件夹名>/        # 宿主机本机隔离目录（不在仓库里）
├── config/                       # 桥接启动时生成的 agent.md、hooks.json、mcp_config.json
├── antigravity-cli/              # 生成的受限 settings.json
└── state/                        # .env（token）、access.json、names.txt、control.json、日志
```

所有脚本都从自身向上查找 `.bot/discord/project.json` 定位项目根目录，不写死任何本机绝对路径；计划任务名与状态目录按项目文件夹名自动区分，同一宿主机可并行托管多个项目 bot。

## 搭建步骤

按顺序完成下面 6 步；不需要操控实验室电脑的项目跳过第 1 步，并在 `project.json` 中设 `"lab": {"enabled": false}`。

### 第 1 步：单向接入实验室电脑（可选）

详细命令、Tailscale `grants` 模板、防火墙锁定与桌面会话投送见 [references/tailscale-lab-pc.md](references/tailscale-lab-pc.md)。核心红线：

1. 在 Tailscale ACL 的 `grants` 中配置：`autogroup:owner` → `tag:lab`、`tag:lab` ↔ `tag:lab`（按需加 `autogroup:shared` → `tag:lab`），**严禁**出现 `tag:lab` → 个人设备。
2. 实验室电脑打上 `tag:lab`，用 Win32-OpenSSH MSI 安装 `sshd`，把所有 TCP 22 入站规则的 `RemoteAddress` 锁到 `100.64.0.0/10`，写入个人公钥，绝不在实验室电脑存放可回连个人设备的私钥。
3. 在宿主机 `~/.ssh/config` 配好别名，并用 `tailscale debug netmap` 与端口探测双向验证“个人能连实验室、实验室连不回个人”。

### 第 2 步：配置 Discord 应用与频道

详细后台勾选与权限拆解见 [references/discord-acp-bridge.md](references/discord-acp-bridge.md)：

1. 一项目建一个 Discord 应用与一个私有服务器频道（建议与项目仓库同名）。
2. 在应用后台打开 **Message Content Intent**，关闭 **Public Bot**，将 **Install Link** 设为 **None**。
3. 使用最小权限整数 `309237746752` 生成 OAuth2 链接邀进私有服务器，记录频道 ID 与授权用户的 Discord User ID。

### 第 3 步：放置模板与项目配置

1. 将本 skill 下的 `templates/`（除 `project.example.json`）复制到项目仓库的 `.bot/runtime/`（多个项目共用时建议独立建仓库作为 git 子模块挂在 `.bot/runtime`）。
2. 复制 [templates/project.example.json](templates/project.example.json) 为 `.bot/discord/project.json`，按项目填写：
   - `rules`：启动时拼进系统提示的说明文件列表（如 `.bot/runtime/brief-common.md`、可选 `.bot/runtime/brief-lab.md`、`AGENTS.md`、`docs/discord-brief.md`）。
   - `lab`：实验室电脑 SSH 别名、工作目录、Python 路径与开关。
   - `web_search` / `web_fetch`、`model` / `effort`、`frozen`、`register_new`、`hourly`。
3. 新建 `docs/discord-brief.md` 写明本项目目标、数据目录、仪器状态检查方式与约定。
4. 把 `discord-work/` 写入 `.git/info/exclude`（避免污染 `.gitignore`，同时保证附件与临时文件不进 git）。

### 第 4 步：准备凭证、白名单与防护词表

多层防线、钩子协议与交互规范见 [references/hooks-and-guardrails.md](references/hooks-and-guardrails.md)：

1. 准备依赖：宿主机安装 Bun、Python 3 及已完成登录的 `agy`（确认 `agy --version`、`bun --version`、`python --version` 可用）。
2. 在项目根目录写入 Discord Bot Token（不回显、不进命令历史）：

   ```powershell
   .\.bot\runtime\set-token.ps1
   ```

3. 配置管理员私信与项目频道白名单（第一个 `dm` 用户同时接收异常告警）：

   ```powershell
   python -I .bot/runtime/pair.py dm <管理员UserID>
   python -I .bot/runtime/pair.py channel <频道ID> <管理员UserID> <合作者UserID>
   ```

   需要仅在 `@bot` 时触发则在 `<频道ID>` 后加 `--mention`。
4. 如需屏蔽人名或敏感词，在 `~/.agy-bots/<项目文件夹名>/state/names.txt` 中每行写一个词（大小写不敏感），钩子与桥接进程会双重拦截。

### 第 5 步：无黑窗常驻托管与巡检

Windows 计划任务机制、运维命令及 macOS/Linux 替代思路见 [references/windows-hosting-and-ops.md](references/windows-hosting-and-ops.md)：

1. 在项目根目录执行首次启动（自动装依赖、注册登录后延迟 1 分钟自启任务与每小时 `pythonw` 巡检任务，并经 `wscript.exe //B //NoLogo run-hidden.vbs` 无黑窗拉起）：

   ```powershell
   .\.bot\runtime\ctl.ps1 fresh
   ```

2. 按需给刚启动的新会话发一条内部指令补读上下文（不发往 Discord）：

   ```powershell
   .\.bot\runtime\ctl.ps1 prompt "先通读系统提示中的说明，再用 fetch_messages 读取频道最近消息，完成后仅在此确认，不要回复 Discord。"
   ```

### 第 6 步：端到端验收清单

上线前逐项核对，全部通过才交付合作者使用：

1. **健康与无窗**：运行 `.\.bot\runtime\ctl.ps1 status`，确认 `ok: true`、`discord.ready: true`、`acp.alive: true`；启动和每小时巡检均不弹出控制台黑窗。
2. **上下文隔离**：通过 `ctl.ps1 prompt` 询问 bot 可用工具列表，确认仅包含白名单内置工具、`discord`（及启用时的 `lab`）MCP 工具，不含宿主机的全局规则、个人 skills 或其他全局 MCP。
3. **写边界与敏感词拦截**：
   - 尝试让 bot 读取仓库外路径或修改 `.bot/`、`.git/`、`frozen` 文件 → 被权限门控或 `guard_write.py` 拒绝。
   - 尝试写入包含 `names.txt` 词条的内容或发送含该词条的 Discord 回复 → 被拒绝。
4. **自动提交与防泄漏**：让 bot 修改一个普通仓库文件，回合结束后检查 `git log -1` 与远端分支已自动推送；在临时测试中写入疑似密钥字符串，确认被跳过且管理员收到私信告警。
5. **频道与附件闭环**：在白名单频道发一条带图片/文件附件的消息，确认 bot 能用 `download_attachment` 落盘到 `discord-work/inbox/` 并 `read_file` 读取，回复格式符合 Discord Markdown 约定。
6. **实验室电脑边界（如启用）**：确认 `lab_shell` 返回正常输出；确认 `lab_copy` 拒绝复制仓库外本机文件；确认实验室电脑无法反向连接宿主机端口。
7. **重启恢复**：运行 `.\.bot\runtime\ctl.ps1 restart`，确认日志显示 `resumed ACP session` 恢复原会话 ID。

## 必须明示的剩余风险

- **非操作系统级沙箱**：`agy acp`、桥接进程与钩子以宿主机当前用户权限运行，边界依靠“工具白名单 + ACP 权限门控 + `PreToolUse` 钩子 + `.bot/` 禁写”多层约束。
- **项目仓库内容对频道可见**：白名单合作者可经 bot 看到仓库内容与附件，勿在项目仓库放私人凭证。
- **实验室电脑高自由度**：启用 `lab` 工具后，bot 在实验室电脑上无需逐次批准即可执行 PowerShell，防误操作靠须知与状态检查约束；且若实验室电脑可联网，bot 可经由它访问外网。
- **不可信输入**：Discord 消息可能含提示注入；宿主机侧由程序化防线锁死在仓库内，实验室侧须在项目 brief 中明确高危设备红线。
- **Token 保管**：Bot Token 存于 `~/.agy-bots/<项目文件夹名>/state/.env`，一旦泄露立即在 Discord 开发者后台 Reset Token 并重跑 `set-token.ps1`。
