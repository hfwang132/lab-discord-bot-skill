"""PreToolUse hook enforcing repository boundaries and content guardrails.

Checks read_file, write_file, edit_file, and Discord reply/edit_message:
- read_file must resolve inside the project repository (following symlinks/junctions);
- write_file and edit_file must resolve inside the repository and outside .git/ and .bot/;
- Discord reply attachments (`files`) must be existing files inside the repository (outside .git/ and .bot/);
- blocks sensitive words / names listed in <state>/names.txt (one per line) in file writes and Discord text;
- blocks edits to files listed under "frozen" in .bot/discord/project.json;
- blocks creating new files matching a "register_new" glob unless listed in its "registry" file first.

ACP/Antigravity hook protocol: camelCase JSON on stdin (`toolCall: {name, args}`), JSON on stdout
(`{"decision": "deny", "reason": "..."}` or `{"decision": "allow"}`).
"""
import fnmatch
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))   # -I omits script dir from sys.path
from ops import ROOT, STATE, project   # noqa: E402


def deny(reason):
    print(json.dumps({"decision": "deny", "reason": reason}, ensure_ascii=False))
    sys.exit(0)


def allow():
    print(json.dumps({"decision": "allow"}))
    sys.exit(0)


def blocked_terms():
    try:
        return [n.strip() for n in (STATE / "names.txt").read_text(encoding="utf-8").splitlines() if n.strip()]
    except OSError:
        return []


def resolve_repo_rel(raw_path, must_exist=False):
    """Return repository-relative POSIX path if raw_path resolves inside ROOT, else None."""
    if not raw_path or not isinstance(raw_path, str):
        return None
    p = Path(raw_path) if Path(raw_path).is_absolute() else ROOT / raw_path
    try:
        root_real = os.path.realpath(str(ROOT))
        if must_exist or p.exists():
            target_real = os.path.realpath(str(p))
        else:
            cur = p
            tail = []
            while not cur.exists() and cur != cur.parent:
                tail.append(cur.name)
                cur = cur.parent
            target_real = os.path.join(os.path.realpath(str(cur)), *reversed(tail))
        rel = os.path.relpath(os.path.normcase(target_real), os.path.normcase(root_real))
        if rel.startswith("..") or os.path.isabs(rel):
            return None
        return Path(os.path.relpath(target_real, root_real)).as_posix()
    except (OSError, ValueError):
        return None


def check_terms(text):
    if not text:
        return
    low = text.casefold()
    hit = [n for n in blocked_terms() if n.casefold() in low]
    if hit:
        deny(f"内容包含受限词条（{', '.join(hit)}）。仓库文件和 Discord 回复不写人名或受限词，请改用中性称呼。")


def check_reply_files(files):
    if not files:
        return
    if not isinstance(files, list):
        deny("reply 的 files 必须是路径列表。")
    for f in files:
        rel = resolve_repo_rel(str(f), must_exist=True)
        if not rel or rel == ".":
            deny(f"reply 附件 {f} 不在项目仓库内，只能附仓库里的文件。")
        top = rel.split("/")[0].lower()
        if top in (".git", ".bot"):
            deny(f"reply 不能附 {top}/ 下的文件（{rel}）。")
        if not (ROOT / rel).is_file():
            deny(f"reply 附件不存在或不是文件：{rel}")


def main():
    try:
        inp = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        deny("guard_write: 无法解析钩子输入 JSON。")

    tc = inp.get("toolCall") or {}
    name = tc.get("name", "")
    args = tc.get("args") or {}

    if name == "call_mcp_tool":
        srv = args.get("ServerName", "")
        tool = args.get("ToolName", "")
        inner = args.get("Arguments") or {}
        if srv == "discord" and tool in ("reply", "edit_message"):
            name = f"mcp_discord_{tool}"
            args = inner
        else:
            allow()

    if name == "read_file":
        path = args.get("Path", "")
        rel = resolve_repo_rel(path, must_exist=False)
        if rel is None:
            deny(f"只能读取本项目仓库内的文件，拒绝读取仓库外路径：{path}")
        allow()

    if name in ("mcp_discord_reply", "mcp_discord_edit_message"):
        check_terms(str(args.get("text", "")))
        if name == "mcp_discord_reply":
            check_reply_files(args.get("files") or [])
        allow()

    if name in ("write_file", "edit_file"):
        path = args.get("Path", "")
        rel = resolve_repo_rel(path, must_exist=False)
        if not rel or rel == ".":
            deny(f"只能修改本项目仓库内的文件，拒绝写入仓库外路径：{path}")
        top = rel.split("/")[0].lower()
        if top in (".git", ".bot"):
            deny(f"{rel} 在受保护目录 {top}/ 下，不允许修改。")

        cfg = project()
        if rel in cfg.get("frozen", []):
            deny(f"{rel} 已冻结，不允许修改（见项目配置）。")

        if name == "write_file" and not (ROOT / rel).exists():
            for rule in cfg.get("register_new", []):
                if fnmatch.fnmatch(rel, rule["glob"]):
                    registry = ROOT / rule.get("registry", "AGENTS.md")
                    listed = registry.is_file() and Path(rel).name in registry.read_text(encoding="utf-8")
                    if not listed:
                        deny(f"{rel}：{rule.get('reason', '新建这类文件前要先在 ' + registry.name + ' 里登记。')}")

        if name == "write_file":
            check_terms(str(args.get("Content", "")))
        else:
            texts = [str(args.get("Replacement", ""))]
            for ed in args.get("Edits") or []:
                if isinstance(ed, dict):
                    texts.append(str(ed.get("Replacement", "")))
            check_terms("\n".join(texts))
        allow()

    allow()


if __name__ == "__main__":
    main()
