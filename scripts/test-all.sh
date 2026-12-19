#!/usr/bin/env bash
# Runs every test suite in the repo; stops at the first failure. Later parts are appended below.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== server =="
(cd server && npm test)

echo "== tools =="
(cd tools && node --test test/*.test.mjs)

echo "== web: type-in cases =="
node --test docs/test/

echo "== web: Playwright end-to-end (local Worker + fake vocab API) =="
"$HOME/projects/ai-tool-venv/bin/python" docs/tests/test_site.py

echo "== android: unit tests + debug APK =="
(cd android && JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home -v 21)}" ./gradlew testDebugUnitTest assembleDebug)
