"""Shared helpers for a project's Discord bot: hooks (guard_write.py, autocommit.py),
hourly health check (hourly.py), access management (pair.py), and optional project hourly scripts.

These scripts run with the host user's full rights, so they live inside .bot/ (which the bot session
cannot edit). They use only the Python standard library and never import code from the project itself.

The project root is the nearest directory above this file (or above CWD) containing
.bot/discord/project.json. OPS_TEST_ROOT and BOT_STATE_DIR override paths for isolated tests.
"""
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path


def find_root():
    """Locate the project root via OPS_TEST_ROOT or upward search for .bot/discord/project.json."""
    if os.environ.get("OPS_TEST_ROOT"):
        return Path(os.environ["OPS_TEST_ROOT"]).resolve()
    for start in (Path(__file__).resolve(), Path.cwd().resolve()):
        for d in (start, *start.parents):
            if (d / ".bot" / "discord" / "project.json").is_file():
                return d
    raise SystemExit("no .bot/discord/project.json above " + str(Path(__file__).resolve()))


ROOT = find_root()
BOT = Path(__file__).resolve().parent
BOT_HOME = Path.home() / ".agy-bots" / ROOT.name
STATE = Path(os.environ.get("BOT_STATE_DIR") or (BOT_HOME / "state"))


def project():
    """Read .bot/discord/project.json as a dict."""
    try:
        return json.loads((ROOT / ".bot" / "discord" / "project.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)   # avoid console flash under pythonw
# Credential-like patterns; files matching any of these are skipped during auto-commit.
SECRET = re.compile(
    r"[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}"   # Discord bot token
    r"|gh[pousr]_[A-Za-z0-9]{36}|github_pat_\w{40,}|sk-ant-[\w-]{20,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----"
)


def log(text):
    try:
        STATE.mkdir(parents=True, exist_ok=True)
        with (STATE / "ops.log").open("a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {text}\n")
    except OSError:
        pass


def run(args, timeout=120, cwd=None):
    return subprocess.run(
        args,
        cwd=cwd or ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=NO_WINDOW,
    )


def git(*args, check=True, timeout=120):
    """Run git in ROOT, retrying briefly if another process holds index.lock."""
    for attempt in range(6):
        r = run(["git", *args], timeout=timeout)
        if r.returncode and "index.lock" in r.stderr and attempt < 5:
            time.sleep(3)
            continue
        break
    if check and r.returncode:
        raise RuntimeError(f"git {' '.join(args[:3])}: {(r.stderr or r.stdout).strip()[-600:]}")
    return r


def bot_token():
    raw = (STATE / ".env").read_text(encoding="utf-8-sig")
    m = re.search(r"^DISCORD_BOT_TOKEN=(.+)$", raw, re.M)
    return m.group(1).strip()


def secret_in(text):
    if SECRET.search(text):
        return True
    try:
        return bot_token() in text
    except (OSError, AttributeError):
        return False


def dm(text):
    """Send text to the admin DM (first entry in access.json allowFrom). Never raises."""
    try:
        token = bot_token()
        uid = json.loads((STATE / "access.json").read_text(encoding="utf-8"))["allowFrom"][0]

        def post(path, body):
            req = urllib.request.Request(
                "https://discord.com/api/v10" + path,
                json.dumps(body).encode(),
                method="POST",
                headers={
                    "Authorization": "Bot " + token,
                    "Content-Type": "application/json",
                    "User-Agent": "DiscordBot (https://discord.com, 1.0)",
                },
            )
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.load(r)

        channel = post("/users/@me/channels", {"recipient_id": uid})["id"]
        post(f"/channels/{channel}/messages", {"content": text[:1900], "allowed_mentions": {"parse": []}})
        log(f"dm sent: {text[:120]!r}")
        return True
    except Exception as e:   # noqa: BLE001 - failed notice must not break the job
        log(f"dm failed ({type(e).__name__}: {str(e)[:200]}): {text[:300]!r}")
        return False


def notify_once(key, text):
    """Send dm(text) once per unique key so recurring jobs do not spam."""
    f = STATE / "ops-notified.json"
    try:
        seen = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        seen = []
    if key in seen:
        log(f"already notified: {key}")
        return
    if dm(text):
        f.write_text(json.dumps((seen + [key])[-200:], ensure_ascii=False), encoding="utf-8")
