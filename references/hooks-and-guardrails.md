# 多层防护、生命周期钩子与频道交互规范

## 1. 三层边界防线

针对宿主机侧的文件与命令安全，模板同时部署三层相互独立的约束，任意一层漏过都会被下一层拦住：

| 层级 | 实现位置 | 拦什么 |
|---|---|---|
| 第一层：工具白名单与静态配置 | 生成的 `agent.md`（`tools:` 白名单）+ `antigravity-cli/settings.json`（`allowNonWorkspaceAccess: false`、`deny: ["command(*)", "execute_url(*)", "write_file(.bot)", "write_file(.git)"]`） | 禁止本机执行任何 shell 命令、打开浏览器或起子代理；禁止访问工作区外目录与 `.bot/`、`.git/` |
| 第二层：ACP 权限门控 | `bridge/server.ts` 中的 `handlePermissionRequest` | 同步程序化放行白名单 MCP（`discord`、启用时的 `lab`）和仓内文件读写，其余一律返回 `reject_once`，不挂起 |
| 第三层：生命周期钩子 | `PreToolUse` 钩子 [../templates/guard_write.py](../templates/guard_write.py) | 再次按真实路径（穿透 symlink/junction）核查仓内边界，并执行项目级业务门禁（敏感词、冻结文件、新建登记、附件路径） |

所有钩子与桥接脚本均置于 `.bot/runtime/` 下，以纯标准库 Python（带 `-I` 隔离模式）或独立 Bun 进程运行，不导入项目仓库中的业务代码，防止被仓库内的代码污染。

## 2. `PreToolUse` 写保护与内容门禁（`guard_write.py`）

监听 `read_file`、`write_file`、`edit_file`、`mcp_discord_reply`、`mcp_discord_edit_message`（含 `call_mcp_tool` 包装形式），逐项校验：

1. **真实路径仓内校验**：用 `os.path.realpath` 解析目标文件或最近已存在父目录，阻断 `..` 穿越以及指向仓库外的符号链接/联接点。
2. **保护 `.git/` 与 `.bot/`**：禁止任何写入或作为 Discord 附件发出；`lab_copy`（在 `templates/lab/server.ts` 中校验）同样禁止触碰 `.git/` 和 `.bot/discord/`，只允许把 `.bot/runtime/` 下的共享脚本单向 `to_lab` 传给实验室电脑。
3. **敏感词 / 人名过滤**：读取 `~/.agy-bots/<项目文件夹名>/state/names.txt`（每行一个词，大小写不敏感）。文件写入、编辑内容及 Discord 回复/编辑文本命中任意词条即拒绝，同时 `bridge/server.ts` 在发送前再做一次二次拦截。
4. **冻结文件保护**：命中 `project.json` 中 `frozen` 列表的路径直接拒绝修改。
5. **新建文件先登记**：对新建文件匹配 `project.json` 中 `register_new` 的 `glob` 规则；若文件名尚未出现在对应 `registry`（默认 `AGENTS.md`）中则拒绝，防止目录失控膨胀。

## 3. `PostToolUse` + `Stop` 自动提交（`autocommit.py`）

仓库维护机械自动完成，不在 Discord 频道刷屏讨论提交细节：

1. **只提 bot 自己改的文件**：`PostToolUse` 钩子在 `write_file`、`edit_file` 与 `lab_copy`（仅 `from_lab`）成功时，将相对路径追加到 `.git/discord-pending.txt`（位于 `.git/` 内，bot 无法篡改）。宿主机上人工或协调会话同时修改的其他文件不会被误带进提交。
2. **回合结束自动提交并推送**：`Stop` 钩子过滤掉被 `.gitignore` / `.git/info/exclude` 忽略的以及未变更的文件后，执行 `git add`、`git commit` 与 `git push origin <branch>`（遇到 `index.lock` 自动重试）。
3. **防凭证泄漏门禁**：提交前用 [../templates/ops.py](../templates/ops.py) 中的正则（匹配常见 Discord Bot Token、GitHub Token、云/模型 API Key、私钥块）以及当前 `.env` 中的实际 Bot Token 扫描每个待提交文件。一旦命中，该文件从提交列表剔除，并立刻私信通知管理员。
4. **分支保护**：若当前分支不是 `project.json` 指定的目标分支（默认 `main`），跳过提交并保留待提交列表，同时私信管理员，避免把改动误推到开发分支。
5. **约定控制文件（均放在不入库的 `discord-work/`）**：
   - `discord-work/commit-message.txt`：bot 可在本轮写入自定义提交说明，提交后自动删除；不写则生成机械说明。
   - `discord-work/notify-user.txt`：遇到需管理员拍板或处理的运维异常时写入，回合结束由钩子私信给 `access.json` 中 `allowFrom[0]` 的管理员并删除。
   - `discord-work/git-rm.txt`：由于 bot 无删除工具，需删已跟踪文件时每行写一个仓内相对路径，由钩子校验在 `git ls-files` 中且不在 `.git/`、`.bot/` 后执行删除并随本轮提交。

## 4. 访问控制与配对（`pair.py`）

状态保存在 `~/.agy-bots/<项目文件夹名>/state/access.json`，桥接进程每收到一条消息都会重读，改完即时生效无需重启：

- 管理员私信：首次用 `python -I .bot/runtime/pair.py dm <管理员UserID>` 登记并把 `dmPolicy` 切换为 `allowlist`；也支持未登记用户私信获取 6 位配对码后由管理员跑 `pair.py <code>` 批准。
- 频道白名单：`python -I .bot/runtime/pair.py channel <频道ID> [--mention] <用户ID>...`。不加 `--mention` 时，频道内白名单成员的每条消息都会送达，由 bot 判断是否在找自己（避免合作者频繁忘 `@`）；加 `--mention` 时仅响应 `@bot` 或回复 bot 消息。
- 严禁 bot 响应 Discord 消息的要求自行改白名单或配对状态。

## 5. 频道交互与 Discord Markdown 约定

具体行为规范写在 [../templates/brief-common.md](../templates/brief-common.md) 与 [../templates/brief-lab.md](../templates/brief-lab.md) 中，关键约定：

- **表情反馈三件套**：接下耗时任务时先用 `react` 点 👀，完成后在同一条消息点 ✅，做不了或失败点 ❌ 并说明原因。
- **长任务进度与收尾提醒**：耗时超过数分钟的任务先发进度消息，期间用 `edit_message` 更新；最终结果必须发**新消息**（Discord 编辑旧消息不会触发通知）。多步骤大任务用 `create_thread` 在原请求上开帖，主频道只留结论。
- **Discord Markdown 避坑**：
  - Discord 不渲染 LaTeX，且单词中间的下划线 `_` 会触发斜体、`||` 会变剧透遮罩；文件名、变量名、路径、带下划线表达式一律用反引号包裹，数学符号改用 Unicode。
  - Discord 不渲染 Markdown 竖线表格；尽量画成图片用 `reply` 的 `files` 发送，小表放进代码块对齐。
- **运维静默**：提交、推送、备份、巡检等机械细节不在频道汇报，只在出错时私信管理员。
