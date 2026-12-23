#!/bin/bash
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null || { echo "Node.js isn't installed. Get it from https://nodejs.org, then run this again."; exit 1; }
[ -d node_modules ] || npm ci --no-fund --no-audit || exit 1
exec node server/index.js --open
