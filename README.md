# lab-discord-bot

Agent Skill（遵循 [Agent Skills 开放规范](https://agentskills.io)）：为科研或工程团队搭建项目专属的 **Discord AI 助手**，并可选通过 **Tailscale 单向 `tag:lab` + OpenSSH** 安全操控共用实验室电脑。

核心架构与具体 AI agent 解耦：

```text
Discord 私有频道（一项目一应用、最小权限、白名单）
        ↕ Discord Gateway（宿主机本地桥接守护进程）
宿主机隔离层（ACP/MCP 工具边界 + 生命周期钩子 + 自动提交 + 无黑窗托管）
        ↕ 单向 Tailscale (tag:lab) + Win32-OpenSSH（可选）
共用实验室电脑（不能回连个人设备、不放个人私钥、支持桌面会话投送与单窗口截图）
```

详细搭建流程、安全边界与验收清单见 [`SKILL.md`](SKILL.md)，专项参考在 [`references/`](references/)，开箱即用的脱敏参数化脚手架在 [`templates/`](templates/)。

## 安装与使用（跨工具通用）

### 方式一：一行命令自动安装（推荐，支持 Claude Code / Codex / Cursor / Copilot / Antigravity 等）

```bash
npx skills add hfwang132/lab-discord-bot-skill
```

装成全局（所有项目可用）可加 `-g`：

```bash
npx skills add hfwang132/lab-discord-bot-skill -g
```

### 方式二：手动克隆到对应工具的 skills 目录

任选你使用的 agent 对应的目录：

```bash
# 项目级通用（Antigravity / Codex / Cursor 等）
git clone https://github.com/hfwang132/lab-discord-bot-skill.git .agents/skills/lab-discord-bot

# 或 Claude Code 全局
git clone https://github.com/hfwang132/lab-discord-bot-skill.git ~/.claude/skills/lab-discord-bot

# 或 Codex 全局
git clone https://github.com/hfwang132/lab-discord-bot-skill.git ~/.codex/skills/lab-discord-bot

# 或 Antigravity 全局
git clone https://github.com/hfwang132/lab-discord-bot-skill.git ~/.gemini/config/skills/lab-discord-bot
```

### 方式三：不装 skill，直接让你的 AI agent 照着做

把本仓库克隆到本地，直接告诉任意 AI 编程助手：

> 读一下 `SKILL.md` 和里面的 `references/`、`templates/`，帮我给我的实验室项目搭一套 Tailscale + Discord AI bot。

## 许可证

[MIT](LICENSE)
