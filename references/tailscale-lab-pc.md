# Tailscale 单向接入实验室电脑与桌面投送

共用实验室电脑多人可物理接触，接入网络的核心原则是**单向可达**：个人设备/宿主机可以 SSH 连进实验室电脑，实验室电脑连不回任何个人设备，且实验室电脑上绝不存放能登录个人设备的私钥。

所有修改安全配置的操作（Tailscale 标签、ACL、Windows 防火墙、SSH 服务）都应由管理员本人执行，agent 只提供命令并在事后做只读核验。

## 1. Tailscale `grants` 单向 ACL 模板

在 Tailscale 管理后台的 Access Controls 中采用 `grants` 语法，把所有实验室电脑统一打上 `tag:lab`。打了标签的节点归属标签而非个人账号，天然与个人设备隔离：

```json
{
  "tagOwners": {
    "tag:lab": ["autogroup:owner"]
  },
  "grants": [
    {
      "src": ["autogroup:owner"],
      "dst": ["autogroup:self"],
      "ip": ["*"]
    },
    {
      "src": ["autogroup:owner"],
      "dst": ["tag:lab"],
      "ip": ["*"]
    },
    {
      "src": ["tag:lab"],
      "dst": ["tag:lab"],
      "ip": ["*"]
    },
    {
      "src": ["autogroup:shared"],
      "dst": ["tag:lab"],
      "ip": ["*"]
    }
  ]
}
```

规则含义：

| 方向 | 权限 | 说明 |
|---|---|---|
| `autogroup:owner`（管理员个人设备）→ `tag:lab` | 允许全部端口 | 宿主机可 SSH / SCP 管理实验室电脑 |
| `tag:lab` ↔ `tag:lab` | 允许全部端口 | 多台实验室仪器机之间可互相传数据 |
| `tag:lab` → 个人设备 | **拒绝** | 个人设备的过滤表不含 `tag:lab` 的源地址 |
| `autogroup:shared` → 被分享的 `tag:lab` | 允许全部端口（可选） | 仅放行通过后台 Share 明确分享给外部合作者的那一台机器，无需再改 ACL |

**切勿**忘记给实验室电脑打 `tag:lab`：未打标签而用管理员账号登录的机器会被视为个人设备，拥有连回所有个人设备的权限。

## 2. 实验室电脑（Windows）配置步骤

以下在实验室电脑的**管理员 PowerShell** 中执行：

### 2.1 安装 Tailscale 并打标签

安装 Tailscale 并登录后，用命令行或管理后台打上 `tag:lab`：

```powershell
& "C:\Program Files\Tailscale\tailscale.exe" up --advertise-tags=tag:lab --reset
```

或在管理后台 **Machines → 目标机器 → ⋯ → Edit ACL tags → `tag:lab` → Save**。

### 2.2 安装 Win32-OpenSSH 并锁定防火墙

Windows 自带的 `Add-WindowsCapability` 依赖 Windows Update，常耗时极长或失败。建议直接安装微软在 GitHub 发布的 `Win32-OpenSSH` MSI（选发布满两周的稳定版本），下载前先关闭 PowerShell 5.1 进度条以免拖慢速度：

```powershell
$ProgressPreference = 'SilentlyContinue'
$msi = "$env:TEMP\OpenSSH-Win64.msi"
# 下载地址从 https://github.com/PowerShell/Win32-OpenSSH/releases 获取 OpenSSH-Win64-v*.msi
Invoke-WebRequest "<MSI_DOWNLOAD_URL>" -OutFile $msi
Start-Process msiexec.exe -ArgumentList "/i `"$msi`" ADDLOCAL=Server /qn" -Wait
Start-Service sshd
Set-Service sshd -StartupType Automatic
```

将所有放行 TCP 22 的入站防火墙规则统一限制为仅允许 Tailscale CGNAT 网段 `100.64.0.0/10`（覆盖 MSI 与系统组件创建的不同规则名）：

```powershell
Get-NetFirewallPortFilter |
  Where-Object { $_.Protocol -eq 'TCP' -and $_.LocalPort -contains '22' } |
  Get-NetFirewallRule |
  Where-Object { $_.Direction -eq 'Inbound' } |
  Set-NetFirewallRule -RemoteAddress 100.64.0.0/10
```

### 2.3 配置公钥与电源

若登录账户属于本地 Administrators 组，Win32-OpenSSH 只认 `C:\ProgramData\ssh\administrators_authorized_keys`，且必须收紧 ACL：

```powershell
Add-Content C:\ProgramData\ssh\administrators_authorized_keys "<宿主机的 id_ed25519.pub 整行>"
icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"
```

若是非管理员账户，则将公钥写入 `C:\Users\<LAB_USER>\.ssh\authorized_keys`。

在电源设置中将“熄屏”“休眠/睡眠”设为**从不**；如需远程操控 GUI 或截窗口，保持桌面会话处于已登录、未锁屏状态。不要在实验室电脑上放置任何可登录个人设备的私钥。

## 3. 宿主机 SSH 别名与双向隔离验证

在宿主机 `~/.ssh/config` 中添加实验室电脑别名（仅加在需要连接它的宿主机上）：

```sshconfig
Host lab-pc
    HostName <100.x.y.z>
    User <LAB_USER>
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
    ServerAliveInterval 30
```

逐项运行以下四条验证（无需登录管理后台即可核对实际下发的过滤规则）：

```bash
# 1. 核对目标节点已打 tag:lab
tailscale status --json

# 2. 核对 SSH 免密登录正常
ssh lab-pc whoami

# 3. 导出两端实际生效的 PacketFilter（Windows 输出可能带 UTF-8 BOM，解析时用 utf-8-sig）
tailscale debug netmap > netmap_host.json
ssh lab-pc "& 'C:\Program Files\Tailscale\tailscale.exe' debug netmap" > netmap_lab.json
```

核对标准：

1. `tailscale status --json` 中该机的 `Tags` 包含 `"tag:lab"`。
2. 宿主机 `netmap_host.json` 的 `PacketFilter[].Srcs` 里**没有**实验室电脑的 `100.x` 地址（`Peers` 列表仅代表可见，不代表可主动连接）。
3. 实验室电脑 `netmap_lab.json` 的 `PacketFilter` 中仅放行个人设备与 `tag:lab` 节点。
4. 主动验证反向拦截：在实验室电脑上用 PowerShell 测试连接宿主机端口（如 SMB 445 或 SSH 22）应连接超时/失败，连接另一台 `tag:lab` 机器的 22 端口应成功：

```powershell
$c = New-Object System.Net.Sockets.TcpClient
$ok = $c.BeginConnect('<宿主机_100_IP>', 445, $null, $null).AsyncWaitHandle.WaitOne(3000)
"connect_to_host=$ok"; $c.Close()
```

### 分享给外部合作者时的排障要点

若采用 Tailscale Share 把某台 `tag:lab` 机器临时分享给外部用户却连不上服务，按顺序排查四项：

1. 在目标机跑 `tailscale debug netmap`，确认对方节点在线且 `PacketFilter` 出现对方的 `100.x/32`。
2. 确认目标服务监听在 `0.0.0.0`、`::` 或该机的 `100.x` 地址（仅绑 `127.0.0.1` 外部不可达）。
3. 确认目标端口的 Windows 防火墙入站规则允许 `100.64.0.0/10` 且覆盖 Tailscale 网卡所在网络配置文件。
4. 从宿主机用 `TcpClient` 测 `<目标_100_IP>:<端口>`，确认服务本身可达；同时复核宿主机 `netmap` 不含该外部用户的 `100.x`。

## 4. 远程执行为什么用 `scp + powershell -File`

Win32-OpenSSH 的默认远程 shell 可能是 `cmd.exe` 也可能是 `powershell.exe`（取决于安装方式与注册表配置）；另外，把长脚本当作 `powershell -EncodedCommand` 参数塞进 SSH 命令行时，在特定长度或转义下容易触发 `exec request failed` 或嵌套进程异常。

参考模板 [../templates/lab/_lab.sh](../templates/lab/_lab.sh) 采用统一做法：

1. 在宿主机生成带 UTF-8 BOM 的临时 `.ps1` 文件（保证 Windows PowerShell 5.1 正确解析中文与 Unicode），第一行即写 `Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue`（PowerShell 会先完整读入内存再执行，无论正常退出、显式 `exit` 还是异常中止都会自清理）。
2. 通过 `scp -o BatchMode=yes` 传到实验室电脑。
3. 通过 `ssh ... "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <路径>"` 执行。SSH 命令行本身不带分号、变量展开或管道，因而不受远端默认 shell 是 `cmd` 还是 `PowerShell` 影响，也无命令长度上限。

## 5. 从 SSH Session 0 投送桌面 Session 1 与单窗口截图

Windows 上 SSH 登录处于 **Session 0**，没有交互桌面，无法弹出 GUI 窗口、驱动依赖界面的 COM `SaveAs` 或截屏。解决方法是注册一个 `LogonType Interactive` 的一次性计划任务，把程序投送到已登录的桌面会话（Session 1）：

- 投送脚本：[../templates/lab/run_in_session.ps1](../templates/lab/run_in_session.ps1)

  ```powershell
  powershell -ExecutionPolicy Bypass -File run_in_session.ps1 `
    -Exe "C:\Path\To\pythonw.exe" `
    -Script "C:\Users\<LAB_USER>\Desktop\bot_work\shot_window.py" `
    -ArgLine "--title <窗口标题关键词> --out C:\Users\<LAB_USER>\Desktop\bot_work\shots"
  ```

  长时间采集程序可传 `-WaitSeconds 0` 立即返回，后续用 `Get-ScheduledTask` 查询状态。
- 单窗口截图脚本：[../templates/lab/shot_window.py](../templates/lab/shot_window.py)（需要实验室 Python 安装 Pillow）。必须指定 `--exe` 或 `--title`，只截取匹配到的最大非最小化窗口并输出 `window.png` 与 `info.json`，绝不截全屏，避免拍到其他同事的窗口。
