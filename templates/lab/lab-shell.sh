#!/usr/bin/env bash
# Run a PowerShell 5.1 script on the lab PC starting in $LAB_WORK_DIR, with $py set to $LAB_PYTHON.
#   LAB_HOST=lab-pc LAB_WORK_DIR=C:/Users/<LAB_USER>/Desktop/bot_work bash lab-shell.sh '<PowerShell command>'
source "$(dirname "$0")/_lab.sh"
[ $# -eq 1 ] && [ -n "$1" ] || { echo "usage: lab-shell.sh [--dry] '<PowerShell command>'" >&2; exit 2; }
[ -n "${LAB_WORK_DIR:-}" ] || { echo "lab-shell.sh: LAB_WORK_DIR is required" >&2; exit 2; }

work_win="${LAB_WORK_DIR//\//\\}"
work_ps="${work_win//\'/\'\'}"
py_ps="${LAB_PYTHON:-python}"
py_ps="${py_ps//\'/\'\'}"

prelude=$(cat <<PS
\$ErrorActionPreference = 'Continue'
\$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
\$work = '$work_ps'
New-Item -ItemType Directory -Force \$work | Out-Null
Set-Location \$work
\$py = '$py_ps'
PS
)

run_ps "$prelude
$1"
