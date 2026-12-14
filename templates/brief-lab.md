# 实验室电脑操作须知（适用于启用 `lab` 工具的项目 bot）

本项目启用了实验室电脑（Windows，PowerShell 5.1）远程工具，以下两个工具无需逐次批准：

- `lab_shell`：在实验室电脑上执行 PowerShell 5.1，默认进入 `project.json` 中配置的 `lab.work_dir`（不存在会自动创建），并预设 `$py` 为配置的 Python 路径。注意 PowerShell 5.1 不支持 `&&`（使用 `;` 或检查 `$LASTEXITCODE`）。命令先作为 UTF-8 脚本文件传过去执行，无命令行长度限制，单次上限 30 分钟。
- `lab_copy`：在项目仓库与实验室电脑之间复制单个文件。本机端限定在项目仓库内且不能触碰 `.git/`（`.bot/` 下仅允许从运行脚本目录单向 `to_lab` 传给实验室电脑）；远端路径可写绝对路径，或相对 `lab.work_dir` 的路径。

## 在实验室电脑上计算与操作设备

- 临时脚本写在仓库的 `discord-work/`，用 `lab_copy`（`to_lab`）传到实验室工作目录，用 `lab_shell` 执行，再把结果图或汇总文件用 `lab_copy`（`from_lab`）拿回 `discord-work/`。
- 只使用实验室电脑上已有的 Python 环境，不要随意 `pip install` / `conda install` 改动采集环境。
- 数据分析脚本不要导入或初始化仪器控制库，不要触碰无关进程或系统计划任务。
- 动手操作任何仪器或采集程序前，先按项目说明检查当前是否有测量或他人在使用设备；有任务正在运行时，绝不启动冲突任务、不重启也不终止，除非明确收到授权指令。谁启动的任务谁负责盯到结束。

## 查看实验室电脑上的指定窗口

SSH 会话位于 Windows Session 0，看不到桌面。若需检查某个控制软件的界面状态，通过桌面投送脚本在已登录的桌面会话（Session 1）中**只截取目标窗口**，绝不截全屏，以免拍到他人窗口：

1. 将 `.bot/runtime/lab/run_in_session.ps1` 与 `.bot/runtime/lab/shot_window.py` 用 `lab_copy`（`to_lab`）复制到实验室工作目录（若尚未存在）。
2. 用 `lab_shell` 投送截图（按窗口标题关键词 `--title` 或进程名 `--exe` 二选一或同时指定）：

```powershell
$out = Join-Path $work 'shots'
Remove-Item -Recurse -Force $out -ErrorAction SilentlyContinue
powershell -ExecutionPolicy Bypass -File "$work\run_in_session.ps1" `
  -Exe $py `
  -Script "$work\shot_window.py" `
  -ArgLine "--title <窗口标题关键词> --out `"$out`""
Get-Content "$out\info.json" -Encoding UTF8
```

3. 用 `lab_copy`（`from_lab`）把 `shots/window.png` 取回 `discord-work/`，先用 `read_file` 亲眼核对画面，再按需通过 `reply` 的 `files` 发到频道。若 `info.json` 显示窗口最小化或未匹配到，如实反馈给成员。

## 合法检索文献（如实验室网络可达）

如需在实验室电脑上查文献元数据或下载开放获取 PDF，只使用合法公开接口（如 arXiv API、Crossref API、开放获取源），结果取回 `discord-work/papers/` 后用 `read_file` 阅读；遇付费墙页面如实告知成员，请对方提供 PDF。
