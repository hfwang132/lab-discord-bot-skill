"""Capture the largest visible matching window on Windows to PNG, plus info.json (titles, rects).

Intended to run inside the logged-in desktop session (for example via run_in_session.ps1):
    python shot_window.py --title "Control Panel" [--out C:\\path\\to\\shots]
    python shot_window.py --exe pythonw.exe [--title "Monitor"] [--out C:\\path\\to\\shots]

At least one of --exe or --title is required. Only the matched window is captured (never the whole
screen), so other users' windows remain private. A minimized window is reported in info.json without
being captured. Requires Pillow (PIL.ImageGrab).
"""
import argparse
import ctypes
import json
import os
import sys
import time
from ctypes import wintypes
from pathlib import Path

from PIL import ImageGrab


def parse_args():
    p = argparse.ArgumentParser(description="Capture one matching visible window on Windows.")
    p.add_argument("--exe", default="", help="Executable filename to match (case-insensitive, e.g. pythonw.exe)")
    p.add_argument("--title", default="", help="Substring to match in window title (case-insensitive)")
    p.add_argument(
        "--out",
        default=os.path.join(os.environ.get("TEMP", "."), "bot_shot"),
        help="Output directory for window.png and info.json",
    )
    args = p.parse_args()
    if not args.exe.strip() and not args.title.strip():
        p.error("at least one of --exe or --title is required")
    return args


def main():
    args = parse_args()
    exe_filter = args.exe.strip().lower()
    title_filter = args.title.strip().casefold()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)   # physical pixels so rect matches grab()
    except Exception:
        ctypes.windll.user32.SetProcessDPIAware()

    u, k = ctypes.windll.user32, ctypes.windll.kernel32
    k.OpenProcess.restype = wintypes.HANDLE

    def exe_of(h):
        pid = wintypes.DWORD()
        u.GetWindowThreadProcessId(h, ctypes.byref(pid))
        hp = k.OpenProcess(0x1000, False, pid.value)   # PROCESS_QUERY_LIMITED_INFORMATION
        if not hp:
            return ""
        n = wintypes.DWORD(260)
        buf = ctypes.create_unicode_buffer(260)
        ok = k.QueryFullProcessImageNameW(hp, 0, buf, ctypes.byref(n))
        k.CloseHandle(hp)
        return Path(buf.value).name.lower() if ok else ""

    wins = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        if not u.IsWindowVisible(h):
            return True
        proc_exe = exe_of(h)
        if exe_filter and proc_exe != exe_filter:
            return True
        t = ctypes.create_unicode_buffer(512)
        u.GetWindowTextW(h, t, 512)
        title = t.value
        if title_filter and title_filter not in title.casefold():
            return True
        r = wintypes.RECT()
        u.GetWindowRect(h, ctypes.byref(r))
        wins.append(
            dict(
                exe=proc_exe,
                title=title,
                rect=[r.left, r.top, r.right, r.bottom],
                iconic=bool(u.IsIconic(h)),
                area=max(0, r.right - r.left) * max(0, r.bottom - r.top),
            )
        )
        return True

    u.EnumWindows(cb, 0)
    wins.sort(key=lambda w: -w["area"])
    info = {
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
        "filter": {"exe": exe_filter or None, "title": args.title.strip() or None},
        "windows": wins,
    }
    if wins and not wins[0]["iconic"] and wins[0]["area"] > 0:
        img = ImageGrab.grab(bbox=tuple(wins[0]["rect"]), all_screens=True)
        img.save(out / "window.png")
        info["saved"] = str(out / "window.png")
        info["size"] = list(img.size)
    (out / "info.json").write_text(json.dumps(info, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
