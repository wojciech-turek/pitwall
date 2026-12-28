#!/usr/bin/env bash
# Builds the Pitwall Remote server and website and puts them on your server. From the repo root:
#   remote/deploy/deploy.sh root@your-server [path to ssh key]
# The first run on a fresh server: copy setup.sh there and run it first (see setup.sh).
set -euo pipefail
HOST="${1:?usage: deploy.sh <user@server> [ssh key]}"
KEY="${2:-}"
SSH=(ssh -o BatchMode=yes ${KEY:+-o IdentitiesOnly=yes -i "$KEY"})
cd "$(dirname "$0")/../.."
pnpm -s build:remote
rsync -az --delete -e "${SSH[*]}" remote/dist/ "$HOST:/opt/pitwall-remote/"
"${SSH[@]}" "$HOST" 'systemctl restart pitwall-remote && sleep 1.5 && systemctl is-active pitwall-remote && journalctl -u pitwall-remote -n 6 --no-pager -o cat'
