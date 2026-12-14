#!/usr/bin/env bash
# Copy one file between this machine and the lab PC with scp (SFTP mode).
# For to_lab, the remote parent directory is created first via run_ps.
#   LAB_HOST=lab-pc bash lab-copy.sh to_lab   <local file>  <remote path>
#   LAB_HOST=lab-pc bash lab-copy.sh from_lab <remote path> <local path>
source "$(dirname "$0")/_lab.sh"
usage() { echo "usage: lab-copy.sh [--dry] to_lab <local file> <remote path> | from_lab <remote path> <local path>" >&2; exit 2; }
[ $# -eq 3 ] && [ -n "$2" ] && [ -n "$3" ] || usage
[ -n "$LAB_HOST" ] || [ "$DRY" = 1 ] || { echo "lab-copy.sh: LAB_HOST is required" >&2; exit 2; }

case "$1" in
  to_lab)
    src="$2"
    dst="$LAB_HOST:$3"
    parent="${3%/*}"
    run_ps "New-Item -ItemType Directory -Force '${parent//\'/\'\'}' | Out-Null" || exit $? ;;
  from_lab)
    src="$LAB_HOST:$2"
    dst="$3" ;;
  *)
    usage ;;
esac

if [ "$DRY" = 1 ]; then printf 'scp -- %q %q\n' "$src" "$dst"; exit 0; fi
timeout "${LAB_TIMEOUT:-600}" scp -o BatchMode=yes -o ConnectTimeout=15 -- "$src" "$dst" && echo "copied: $src -> $dst"
