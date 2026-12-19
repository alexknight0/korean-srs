#!/usr/bin/env bash
# Runs every test suite in the repo; stops at the first failure. Later parts are appended below.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== server =="
(cd server && npm test)

echo "== tools =="
(cd tools && node --test test/*.test.mjs)
