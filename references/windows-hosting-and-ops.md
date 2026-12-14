# 宿主机常驻托管、无黑窗启动与日常运维

## 1. Windows 宿主机为什么用 Interactive 登录计划任务

在 Windows 上常驻驱动 CLI agent 的桥接进程，常见方案对比：

| 方案 | 能否访问当前用户凭据管理器（DPAPI） | 脱离 SSH 会话与终端窗口 | 桌面是否闪黑窗 |
|---|---|---|---|
| Windows Service（Session 0） | 不能（读不到用户态登录凭据） | 能 | 无 |
| 普通终端 / 终端复用器窗口 | 能 | 占一个窗口，易被误关 | 长期占窗 |
| **Interactive 登录计划任务 + `wscript` VBS 启动器** | **能（运行在登录桌面会话）** | **能（独立托管、开机登录后自启）** | **无（窗口样式 0）** |

因此模板 [../templates/ctl.ps1](../templates/ctl.ps1) 为每个项目自动注册两条 `LogonType Interactive`、`RunLevel Limited` 的计划任务（按项目文件夹名区分，多项目互不冲突）：

1. **`discord-bot-<项目名>`**：触发器为 `AtLogOn`（延迟 1 分钟等待网络与 Tailscale 就绪），执行：
   ```text
   wscript.exe //B //NoLogo "<runtime>\run-hidden.vbs" "<项目根>" "<state>" "<bun.exe>" "<runtime>\bridge\server.ts"
   ```
   [../templates/run-hidden.vbs](../templates/run-hidden.vbs) 调用 `WScript.Shell.Run(cmd, 0, False)`，彻底杜绝控制台窗口闪现（单纯用 PowerShell `-WindowStyle Hidden` 仍可能在隐藏前闪出黑框）。若启动失败，错误码与命令行会写入 `<state>\launcher.log`。
2. **`discord-hourly-<项目名>`**：每小时运行一次：
   ```text
   pythonw.exe -I "<runtime>\hourly.py"
   ```
   使用 `pythonw.exe` 配合子进程 `CREATE_NO_WINDOW` 标志，全程零弹窗。

## 2. 每小时健康巡检（`hourly.py`）

[../templates/hourly.py](../templates/hourly.py) 只依赖 Python 标准库：

1. 读取 `<state>/control.json` 中的随机端口与 Bearer Token，请求 `http://127.0.0.1:<port>/ctl/health`。
2. 核对三项状态：桥接进程可达、Discord Gateway 已连接、`agy acp` 进程与会话存活且无额度/认证类错误。
3. 通过 `<state>/bot-health.json` 记录上下线状态边沿：仅在**掉线时私信管理员一次**、**恢复在线时再私信一次**，不会每小时刷屏。
4. 若 `project.json` 配置了 `"hourly"`，顺带运行项目自定义巡检脚本（传入 `LAB_BOT_DIR` 环境变量方便 `import ops`），脚本非零退出时去重私信告警。

## 3. 日常运维命令（`ctl.ps1`）

全部在项目根目录执行：

| 命令 | 作用 |
|---|---|
| `.\.bot\runtime\ctl.ps1 start` | 自动补装 `bridge/`（及启用时的 `lab/`）依赖、注册/更新计划任务、拉起守护进程并恢复上次 ACP 会话，轮询 `/ctl/health` 直到就绪 |
| `.\.bot\runtime\ctl.ps1 restart` | 平滑停止后重启，保留原会话上下文 |
| `.\.bot\runtime\ctl.ps1 fresh` | 删除 `session-id.txt` 并重启，开启全新对话（修改 `project.json` 的工具开关、模型或需要清上下文时使用） |
| `.\.bot\runtime\ctl.ps1 stop` | 调 `/ctl/stop` 平滑退出并清理残留进程与 `control.json` |
| `.\.bot\runtime\ctl.ps1 status` | 打印 `/ctl/health` 的完整 JSON（进程 PID、运行时间、Discord 登录态、模型、回合数、队列深度、最近错误） |
| `.\.bot\runtime\ctl.ps1 logs [-Tail 60] [-Follow]` | 查看或实时跟踪 `<state>/bot.log` |
| `.\.bot\runtime\ctl.ps1 prompt "指令内容" [-NoWait]` | 通过 `/ctl/prompt` 向运行中的 bot 发送内部指令（不经过 Discord，适合新对话开场补上下文或内部巡检） |
| `.\.bot\runtime\ctl.ps1 install-tasks` | 仅刷新 Windows 计划任务注册，不重启当前进程 |

配套脚本：

- 写入或更换 Discord Token（安全输入，不进命令历史）：`.\.bot\runtime\set-token.ps1`
- 查看或修改白名单与配对：`python -I .bot/runtime/pair.py`

## 4. macOS / Linux 宿主机替代思路（未附脚本）

核心桥接进程（`bridge/server.ts`、`mcp-stdio.ts`）、实验室 MCP（`lab/server.ts` 与 `.sh` 脚本）以及 Python 钩子和巡检脚本均不强绑定 Windows；在 macOS 或 Linux 宿主机上部署时，仅需替换托管层（对应 `ctl.ps1` 与 `run-hidden.vbs`）：

- **macOS**：用用户级 `launchd` LaunchAgent（`~/Library/LaunchAgents/local.lab-discord-bot.<项目名>.plist`，设 `RunAtLoad` 与 `KeepAlive`），运行在登录用户的图形会话中以读取 Keychain 登录凭据；每小时巡检另配一个带 `StartInterval: 3600` 的 LaunchAgent。
- **Linux**：用 `systemd --user` 服务单元（`~/.config/systemd/user/lab-discord-bot-<项目名>.service`）配合 `loginctl enable-linger <用户>` 维持退出登录后常驻，并配对应的 `.timer` 单元替代每小时任务；确认所选 CLI 的登录凭据在无桌面环境下可读（或改用受限 API Key）。
- 权限收紧：将 `~/.agy-bots/<项目文件夹名>/state/.env` 与 `control.json` 设为 `chmod 600`。
