"""Discord access management for a project's Discord bot.

    python -I .bot/runtime/pair.py              show DM policy, allowlist, pending codes and channels
    python -I .bot/runtime/pair.py <code>       approve a pairing code and switch dmPolicy to allowlist
    python -I .bot/runtime/pair.py channel <channel_id> [--mention] <user_id>...
                                                allow the bot to read and answer that channel for these users;
                                                with --mention only @mentions or replies to the bot are delivered
    python -I .bot/runtime/pair.py dm <user_id> allow DMs from this user (the first entry also receives upkeep
                                                alerts) and switch dmPolicy to allowlist

State lives in ~/.agy-bots/<project>/state/access.json. The bridge reloads it on every message.
"""
import json
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))   # -I omits script dir from sys.path
from ops import STATE   # noqa: E402

ACCESS = STATE / "access.json"


def load():
    if not ACCESS.exists():
        return {"dmPolicy": "pairing", "allowFrom": [], "groups": {}, "pending": {}}
    return json.loads(ACCESS.read_text(encoding="utf-8"))


def save(a):
    STATE.mkdir(parents=True, exist_ok=True)
    tmp = ACCESS.with_suffix(".json.tmp")
    tmp.write_bytes((json.dumps(a, indent=2) + "\n").encode("utf-8"))
    tmp.replace(ACCESS)


def show(a):
    print("dmPolicy:", a.get("dmPolicy"))
    print("allowFrom (DM, first receives upkeep notices):", a.get("allowFrom", []))
    now = time.time() * 1000
    for code, p in a.get("pending", {}).items():
        left = int((p["expiresAt"] - now) / 60000)
        print(f"pending {code}: sender {p['senderId']}, expires in {left} min")
    for ch, g in a.get("groups", {}).items():
        print(f"channel {ch}: requireMention={g.get('requireMention', True)}, allowFrom={g.get('allowFrom', [])}")


def main():
    a = load()
    if len(sys.argv) == 1:
        show(a)
        return
    if sys.argv[1] == "channel":
        mention = "--mention" in sys.argv[3:]
        users = [u for u in sys.argv[3:] if u != "--mention"]
        if len(sys.argv) < 4 or not users:
            sys.exit("usage: pair.py channel <channel_id> [--mention] <user_id>...")
        a.setdefault("groups", {})[sys.argv[2]] = {"requireMention": mention, "allowFrom": users}
        save(a)
        print(f"channel {sys.argv[2]} open for {', '.join(users)}{' (only when @mentioned)' if mention else ''}")
        show(a)
        return
    if sys.argv[1] == "dm":
        if len(sys.argv) != 3:
            sys.exit("usage: pair.py dm <user_id>")
        if sys.argv[2] not in a["allowFrom"]:
            a["allowFrom"].append(sys.argv[2])
        a["dmPolicy"] = "allowlist"
        save(a)
        print(f"DMs allowed from {sys.argv[2]}; dmPolicy is now allowlist")
        show(a)
        return
    code = sys.argv[1].strip().lower()
    p = a.get("pending", {}).get(code)
    if not p or p["expiresAt"] < time.time() * 1000:
        sys.exit(f"no pending pairing with code {code} (or it expired)")
    if p["senderId"] not in a["allowFrom"]:
        a["allowFrom"].append(p["senderId"])
    del a["pending"][code]
    a["dmPolicy"] = "allowlist"
    save(a)
    (STATE / "approved").mkdir(exist_ok=True)
    (STATE / "approved" / p["senderId"]).write_text(p["chatId"], encoding="utf-8")
    print(f"approved sender {p['senderId']}; dmPolicy is now allowlist")
    show(a)


if __name__ == "__main__":
    main()
