# Discord 后台配置与 ACP/MCP 桥接架构

## 1. Discord 开发者后台配置

一项目建一个独立应用和一个私有服务器频道，避免跨项目串上下文或越权访问：

1. 打开 Discord Developer Portal 创建新应用（建议与项目仓库同名）。
2. 进入 **Bot** 页：
   - 开启 **Message Content Intent**（否则 bot 收不到频道消息正文）。
   - 关闭 **Public Bot**（禁止外部服务器邀请）。
   - 点击 Reset Token 获取 Bot Token，随后用 [../templates/set-token.ps1](../templates/set-token.ps1) 写入宿主机状态目录，不要提交到仓库。
3. 进入 **Installation** 页：
   - 将 **Install Link** 设为 **None**。
4. 进入 **OAuth2 → URL Generator** 生成邀请链接：
   - Scopes 勾选 `bot`。
   - 最小权限整数为 **`309237746752`**，包含：View Channels、Send Messages、Send Messages in Threads、Create Public Threads、Embed Links、Attach Files、Read Message History、Add Reactions。不包含管理服务器、删消息、踢人等高危权限。
5. 用该链接把 bot 邀进私有服务器，建立项目专属频道。打开 Discord 客户端的“开发者模式”右键复制**频道 ID** 和授权成员的 **User ID**。

## 2. 目录隔离设计

为什么不用 `.agents/` 或 `.claude/`：

- 宿主机上日常开发会话会自动发现项目根目录的 `.agents/`、`.claude/` 以及用户的全局目录（如 `~/.gemini/`）。把 Discord bot 专属的规则、工具或钩子放进去会污染日常开发会话；反过来，若 bot 会话继承了用户的全局目录，会把个人私有规则、个人 skills 和全局 MCP（邮箱、日程、云文档等）暴露给频道合作者。
- 因此采用**双向隔离**：
  1. 项目内仅保留 `.bot/discord/project.json` 与 `.bot/runtime/`（bot 无权写入 `.bot/`）。
  2. 宿主机上每个项目独享 `~/.agy-bots/<项目文件夹名>/`，由桥接进程在启动时动态生成 `config/agent.md`、`config/mcp_config.json`、`config/hooks.json` 和 `antigravity-cli/settings.json`。
  3. 启动 `agy acp` 时显式传 `--agent discord-bot --gemini-dir .agy-bots/<项目文件夹名> --include-default-customizations=false`，彻底阻断宿主机全局配置与项目 `.agents/` 的自动加载，同时自动复用本机 Windows Credential Manager 中已登录的凭据。

## 3. `project.json` 配置字段说明

参考模板见 [../templates/project.example.json](../templates/project.example.json)：

| 字段 | 类型 | 说明 |
|---|---|---|
| `rules` | `string[]` | 启动时按顺序拼接进系统提示的相对路径文件列表；若运行期间任一文件改动，下一轮自动附加重读提醒 |
| `lab` | `object` | 实验室电脑配置：`enabled`（开关）、`ssh_host`（`~/.ssh/config` 别名）、`work_dir`（远端默认工作目录）、`temp_dir`（可选远端临时目录，省略则用远端用户主目录）、`python`（远端 Python 路径或命令名，默认 `python`） |
| `web_search` | `boolean` | 是否在内置工具白名单中开放 `search_web` |
| `web_fetch` | `boolean` | 是否在本地 MCP 中开放防 SSRF 的 `fetch_url` |
| `model` | `string` | 可选模型 ID；留空使用 CLI 当前默认模型（可用 CLI 自带的模型查询命令查看可用 ID） |
| `effort` | `string` | 可选推理强度（如 `high`）；留空使用默认值 |
| `branch` | `string` | 自动提交允许的目标分支，默认 `main` |
| `frozen` | `string[]` | 冻结文件列表（相对仓库根 POSIX 路径），`guard_write.py` 禁止修改 |
| `register_new` | `object[]` | 新建文件门禁：每项含 `glob`、`registry`（默认 `AGENTS.md`）、`reason`，新建匹配文件前文件名必须先出现在 `registry` 中 |
| `hourly` | `string` | 可选的项目自定义每小时巡检脚本路径（相对仓库根），由 `hourly.py` 附带 `LAB_BOT_DIR` 环境变量调用 |

## 4. 桥接守护进程与本地 MCP 代理

核心源码见 [../templates/bridge/server.ts](../templates/bridge/server.ts) 与 [../templates/bridge/mcp-stdio.ts](../templates/bridge/mcp-stdio.ts)：

### 4.1 单 Gateway + stdio MCP 代理

- `bridge/server.ts` 是每个项目的唯一常驻守护进程，同时承担四项职责：
  1. 维持唯一的 Discord Gateway 连接，按 `state/access.json` 做频道与发送者门控，并在入站消息中封装 `<channel chat_id=... message_id=... user=...>` 元数据。
  2. 在 `127.0.0.1` 随机端口启动本地 HTTP 服务，分配两个随机 Bearer Token：内部 `/mcp/list`、`/mcp/call` 给 `mcp-stdio.ts` 代理，以及 `/ctl/*` 给本地 `ctl.ps1` 与 `hourly.py`。
  3. 作为 ACP 客户端拉起 `agy acp`，将同频道连续排队的消息合并为一个回合串行处理，并持续发送 Discord typing 状态。
  4. 同步处理 ACP 的 `session/request_permission` 请求：白名单之外的操作直接回 `reject_once`，永不挂起等待人工点击。
- `mcp-stdio.ts` 是一个极薄的 stdio MCP 进程，由 `agy acp` 拉起，将 `tools/list` 与 `tools/call` 转发到桥接进程的 loopback HTTP 接口，使 `agy acp` 只讲标准 stdio MCP，同时复用了守护进程里唯一的 Discord 连接。

### 4.2 MCP 超时、预加载与就绪等待

- **工具预加载（`eager: true`）**：在 `mcp_config.json` 中为所有 `discord` 和 `lab` 工具设置 `eager: true`，避免模型每轮多走一次延迟加载。
- **长耗时超时（`timeoutSeconds: 2100`）**：实验室命令可能运行数十分钟，CLI 默认的短超时（如 180 秒）会提前掐断调用；为 `lab` MCP 单独设 `timeoutSeconds: 2100`（略大于 `lab_shell` 的 1800 秒上限）。
- **`tools/list` 就绪等待**：`agy acp` 的 stdio MCP 握手是异步的。`AcpBridge.start` 在 `session/new` 或 `session/resume` 之后显式等待 `/mcp/list` 计数递增，确认工具目录已就绪再将 `/ctl/health` 置为 `ok: true`，避免冷启动首条消息找不到 `reply` 工具。

### 4.3 仓内搜索、附件落盘与防 SSRF 网页抓取

- **补齐无 shell 时的搜索能力**：bot 在宿主机没有终端工具，桥接进程在 `discord` MCP 中提供 `glob_files` 与 `grep_files`，严格限制在项目根目录内，跳过 `.git/`、`.bot/`、`node_modules/`、`__pycache__/`、符号链接和二进制文件。
- **附件直接落仓**：`download_attachment` 把 Discord 附件直接存到 `<仓库>/discord-work/inbox/`（不进 git），并在 Windows 上维护 `state/inbox` 联接，使 `read_file` 始终只读仓库内路径。
- **防 SSRF 的 `fetch_url`**：开启 `web_fetch: true` 时提供公网网页文本抓取；先校验 `http/https` 协议，拒绝 `localhost`、`.localhost`、`.local`、`.ts.net`，解析全部 DNS 记录并拦截回环、RFC1918 私网、链路本地、Tailscale CGNAT（`100.64.0.0/10`）、组播及 IPv6 ULA/LLA 地址，且手工跟随最多 5 次重定向并逐跳复查目标 IP。

### 4.4 规则容量与热更新提醒

- 启动时把 `project.json` 中 `rules` 指向的文件拼接进 `config/agents/discord-bot/agent.md` 的系统提示正文，计算 SHA-256 摘要。
- 每轮发 `session/prompt` 前重新计算磁盘上 `rules` 文件的哈希；一旦发现规则被更新，自动在该轮输入前插入提醒，让模型用 `read_file` 重读最新文件，无需每次改文档都重启会话。

## 5. 换用其他 AI 后端时的替换点

- **换成其他 ACP 兼容引擎**：保留 `bridge/server.ts` 中的 Discord Gateway、门控、MCP 工具实现和 `/ctl/*` 接口，仅需调整 `writeAgyConfig`（改为目标引擎的隔离配置格式）和 `AcpBridge.start` 中的 `spawn` 命令行参数；如果目标引擎没有 `PreToolUse`/`Stop` 钩子，则把 `guard_write.py` 与 `autocommit.py` 的逻辑移入桥接进程的 `shouldAllowPermission` 与回合结束回调中。
- **换成 Claude Code（`--channels` / `--restricted`）**：Discord 后台配置、Tailscale 实验室层、`templates/lab/` MCP 服务器和 `guard_write.py` / `autocommit.py` 的核心校验函数均可直接复用；只需将钩子的 stdin/stdout 字段按目标 CLI 的钩子协议映射，并用其自带频道插件替代 `bridge/server.ts`。
