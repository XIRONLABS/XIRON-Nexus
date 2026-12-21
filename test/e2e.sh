#!/bin/sh
# Builds nothing: run `node build.mjs` in the app first. Usage: sh test/e2e.sh ../app/dist/index.html
set -e
cd "$(dirname "$0")/.."
[ -f /tmp/xiron-e2e.pid ] && kill "$(cat /tmp/xiron-e2e.pid)" 2>/dev/null; sleep 1
APP="${1:-../dist/index.html}"; [ -f "$APP" ] || APP=../app/dist/index.html
node test/e2e-server.mjs "$APP" > /tmp/e2e-server.log 2>&1 &
PID=$!; echo $PID > /tmp/xiron-e2e.pid
for i in $(seq 1 30); do grep -q ready /tmp/e2e-server.log 2>/dev/null && break; sleep 1; done
python3 test/e2e_app.py; RC=$?
kill $PID 2>/dev/null || true
exit $RC
