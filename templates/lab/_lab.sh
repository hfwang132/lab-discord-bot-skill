# Shared helper sourced by lab-shell.sh and lab-copy.sh.
# run_ps uploads a UTF-8 (with BOM) PowerShell script to the lab PC via scp and runs it with -File.
# Line 1 removes $PSCommandPath immediately (PowerShell reads the full file before executing), so the remote
# ssh command stays shell-agnostic (works whether remote sshd default shell is cmd.exe or powershell.exe)
# and never suffers from -EncodedCommand length limits.
# Required env: LAB_HOST (SSH alias). Optional env: LAB_TEMP_DIR (remote folder; defaults to remote %USERPROFILE%),
# LAB_TIMEOUT (seconds, default 150). Pass --dry as $1 to print the script without connecting.
set -u
LAB_HOST="${LAB_HOST:-}"
LAB_TEMP_DIR="${LAB_TEMP_DIR:-}"
DRY=0
if [ "${1:-}" = "--dry" ]; then DRY=1; shift; fi

run_ps() {  # $1 = PowerShell script body; returns the script's exit code
  if [ "$DRY" = 1 ]; then printf '%s\n' "$1"; return 0; fi
  [ -n "$LAB_HOST" ] || { echo "run_ps: LAB_HOST is required" >&2; return 2; }
  local local_tmp name remote_scp remote_win rc
  name="lab_$(date +%s)_$$_$RANDOM.ps1"
  local_tmp=$(mktemp)
  {
    printf '\xef\xbb\xbf'
    printf 'Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue\n'
    printf '%s\n' "$1"
  } > "$local_tmp"
  if [ -n "$LAB_TEMP_DIR" ]; then
    remote_scp="$LAB_HOST:${LAB_TEMP_DIR%/}/$name"
    remote_win="${LAB_TEMP_DIR%/}/$name"
    remote_win="${remote_win//\//\\}"
  else
    remote_scp="$LAB_HOST:$name"
    remote_win="$name"
  fi
  timeout 60 scp -q -o BatchMode=yes -o ConnectTimeout=15 "$local_tmp" "$remote_scp"; rc=$?
  rm -f "$local_tmp"
  [ $rc -eq 0 ] || { echo "run_ps: could not copy the script to the lab PC (scp exit $rc)" >&2; return $rc; }
  timeout "${LAB_TIMEOUT:-150}" ssh -o BatchMode=yes -o ConnectTimeout=15 "$LAB_HOST" \
    "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"$remote_win\""
}
