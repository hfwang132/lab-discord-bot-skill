"""PostToolUse & Stop hooks that commit only the bot's own changes at the end of a turn.

Configured in ~/.agy-bots/<project>/config/hooks.json:
  python -I <runtime>/autocommit.py record   PostToolUse on write_file, edit_file, mcp_lab_lab_copy
  python -I <runtime>/autocommit.py commit   Stop (end of turn): commit noted files and push

- Only files touched by the bot are committed (tracked in .git/discord-pending.txt, which the bot cannot edit).
- Gitignored files, .git/ and .bot/ are never committed.
- Custom commit message: read from discord-work/commit-message.txt (removed after use), else mechanical.
- Files containing credential-like tokens are skipped and reported to the admin DM.
- discord-work/notify-user.txt is forwarded to the admin DM and removed.
- discord-work/git-rm.txt removes listed tracked files inside the repo and commits the deletion.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))   # -I omits script dir from sys.path
from ops import ROOT, dm, git, log, project, secret_in   # noqa: E402

PENDING = ROOT / ".git" / "discord-pending.txt"
MESSAGE = ROOT / "discord-work" / "commit-message.txt"
NOTE = ROOT / "discord-work" / "notify-user.txt"
REMOVE = ROOT / "discord-work" / "git-rm.txt"
TRAILER = "Committed automatically at the end of a Discord session turn."


def repo_rel(p):
    """Repository-relative POSIX path of p, or None if outside ROOT or in .git/ or .bot/."""
    if not p or not isinstance(p, str):
        return None
    path = Path(p) if Path(p).is_absolute() else ROOT / p
    rel = os.path.relpath(os.path.normcase(os.path.abspath(path)), os.path.normcase(str(ROOT)))
    if rel.startswith("..") or os.path.isabs(rel):
        return None
    rel = Path(os.path.relpath(os.path.abspath(path), str(ROOT))).as_posix()
    return None if rel.split("/")[0].lower() in (".git", ".bot", ".") else rel


def record(inp):
    if inp.get("error"):
        return
    tc = inp.get("toolCall") or {}
    name = tc.get("name", "")
    args = tc.get("args") or {}
    if name == "call_mcp_tool":
        if args.get("ServerName") == "lab" and args.get("ToolName") == "lab_copy":
            name = "mcp_lab_lab_copy"
            args = args.get("Arguments") or {}
        else:
            return
    if name == "mcp_lab_lab_copy":
        p = args.get("local_path") if args.get("direction") == "from_lab" else None
    elif name in ("write_file", "edit_file"):
        p = args.get("Path")
    else:
        return
    rel = repo_rel(p) if p else None
    if rel:
        with PENDING.open("a", encoding="utf-8") as f:
            f.write(rel + "\n")


def take(path):
    try:
        text = path.read_text(encoding="utf-8").strip()
        path.unlink()
        return text
    except OSError:
        return ""


def remove_listed():
    removed = []
    for line in take(REMOVE).splitlines():
        rel = repo_rel(line.strip()) if line.strip() else None
        if not rel or git("ls-files", "--", rel).stdout.strip() != rel:
            log(f"git-rm skipped (not a tracked repo file): {line.strip()!r}")
            continue
        (ROOT / rel).unlink(missing_ok=True)
        removed.append(rel)
    if removed:
        with PENDING.open("a", encoding="utf-8") as f:
            f.write("".join(r + "\n" for r in removed))


def commit():
    note = take(NOTE)
    if note:
        dm(f"[Discord 会话] {note}")
    remove_listed()
    if not PENDING.exists():
        return
    names = list(dict.fromkeys(line.strip() for line in PENDING.read_text(encoding="utf-8").splitlines() if line.strip()))
    files = [
        n for n in names
        if git("check-ignore", "-q", "--", n, check=False).returncode != 0
        and git("status", "--porcelain", "--", n).stdout.strip()
    ]
    if not files:
        PENDING.unlink()
        take(MESSAGE)
        return
    leaked = [
        n for n in files
        if (ROOT / n).is_file() and secret_in((ROOT / n).read_text(encoding="utf-8", errors="replace"))
    ]
    if leaked:
        dm("[自动提交] 这些文件含疑似令牌或密钥，已跳过提交，请检查：" + "、".join(leaked))
        files = [n for n in files if n not in leaked]
    target_branch = str(project().get("branch") or "main").strip()
    branch = git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
    if branch != target_branch:
        dm(f"[自动提交] 仓库当前在分支 {branch}（目标分支 {target_branch}），未提交：" + "、".join(files))
        return   # keep pending list until back on target_branch
    message = take(MESSAGE) or (
        "Discord session: " + ", ".join(files[:8]) + (f" and {len(files) - 8} more" if len(files) > 8 else "")
    )
    head = ""
    if files:
        git("add", "-A", "--", *files)
        git("commit", "-q", "-m", f"{message}\n\n{TRAILER}", "--", *files)
        head = git("rev-parse", "--short", "HEAD").stdout.strip()
        log(f"committed {head}: {', '.join(files)}")
    PENDING.unlink()
    if files:
        r = git("push", "-q", "origin", target_branch, check=False, timeout=90)
        if r.returncode:
            dm(f"[自动提交] 提交 {head} 推送失败（已留在本机，下次推送会带上）：{(r.stderr or r.stdout).strip()[-400:]}")


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        inp = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        inp = {}
    try:
        if mode == "record":
            record(inp)
        elif mode == "commit":
            commit()
    except Exception as e:   # noqa: BLE001 - never block the session; alert admin instead
        log(f"{mode} failed: {type(e).__name__}: {e}")
        dm(f"[自动提交] {mode} 出错：{type(e).__name__}: {str(e)[:400]}")
    print("{}")


if __name__ == "__main__":
    main()
