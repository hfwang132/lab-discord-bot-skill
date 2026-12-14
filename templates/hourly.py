"""Hourly health check task (registered as discord-hourly-<project>, run via pythonw):

1. Queries the bridge's local /ctl/health endpoint (from <state>/control.json) to confirm the bridge,
   Discord Gateway, and ACP session are healthy. Sends a DM once when down and once on recovery.
2. Runs the project's own hourly script if .bot/discord/project.json sets "hourly"
   (passes LAB_BOT_DIR so the script can import ops).

    pythonw -I .bot/runtime/hourly.py [--dry]
"""
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))   # -I omits script dir from sys.path
from ops import BOT, NO_WINDOW, ROOT, STATE, dm, log, notify_once, project   # noqa: E402


def check_bot():
    why = None
    info = None
    ctl_file = STATE / "control.json"
    if not ctl_file.is_file():
        why = "桥接进程未在运行（找不到 control.json）"
    else:
        try:
            ctl = json.loads(ctl_file.read_text(encoding="utf-8"))
            req = urllib.request.Request(
                f"http://127.0.0.1:{ctl['port']}/ctl/health",
                headers={"Authorization": f"Bearer {ctl['token']}"},
            )
            with urllib.request.urlopen(req, timeout=10) as r:
                info = json.load(r)
        except Exception as e:   # noqa: BLE001
            why = f"连不上桥接进程（{type(e).__name__}: {str(e)[:120]}）"

    if why is None and info is not None:
        if info.get("discord", {}).get("enabled") and not info.get("discord", {}).get("ready"):
            why = "Discord Gateway 未连接，收不到频道消息"
        elif not info.get("acp", {}).get("alive"):
            err = info.get("acp", {}).get("lastError") or ""
            why = f"ACP 会话未在运行{('：' + err[:120]) if err else ''}"
        elif info.get("acp", {}).get("lastError"):
            err = str(info["acp"]["lastError"])
            if any(k in err.lower() for k in ("quota", "limit", "auth", "unauthorized", "429")):
                why = f"CLI 报错（可能是额度或登录问题）：{err[:160]}"

    health_file = STATE / "bot-health.json"
    try:
        was_down = json.loads(health_file.read_text(encoding="utf-8")).get("down", False)
    except (OSError, ValueError):
        was_down = False

    ctl_rel = os.path.relpath(BOT / "ctl.ps1", ROOT)
    if why and not was_down:
        dm(
            f"[运行检查] {ROOT.name} 的 Discord bot 不在线：{why}。重启：在项目根目录运行 "
            f"`.\\{ctl_rel} restart`；查看日志：`.\\{ctl_rel} logs`。"
        )
    elif not why and was_down:
        dm(f"[运行检查] {ROOT.name} 的 Discord bot 已恢复在线。")

    status_note = why or f"up (session={(info or {}).get('acp', {}).get('sessionId', '?')[:8]})"
    log(f"bot check: {status_note}")
    STATE.mkdir(parents=True, exist_ok=True)
    health_file.write_text(json.dumps({"down": bool(why), "why": why}, ensure_ascii=False), encoding="utf-8")


def project_hourly():
    script = project().get("hourly")
    if not script:
        return
    r = subprocess.run(
        [sys.executable, "-I", str(ROOT / script), *sys.argv[1:]],
        cwd=ROOT,
        timeout=1500,
        env=dict(os.environ, LAB_BOT_DIR=str(BOT)),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOW,
    )
    if r.returncode:
        notify_once(
            f"hourly {script} {r.returncode} {(r.stderr or '')[-80:]}",
            f"[每小时任务] {ROOT.name} 的 {script} 出错（退出码 {r.returncode}）：{(r.stderr or r.stdout).strip()[-400:]}",
        )


if __name__ == "__main__":
    try:
        check_bot()
    except Exception as e:   # noqa: BLE001 - still run project hourly script
        log(f"bot check failed: {type(e).__name__}: {e}")
    project_hourly()
