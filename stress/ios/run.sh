#!/usr/bin/env bash
# Build the iOS transport (ios/SseConnection.swift) for macOS together with the
# harness, boot the stress server, and run the harness against it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${STRESS_PORT:-3000}"
OUT="$(mktemp -d)"
trap 'kill "${SERVER_PID:-}" 2>/dev/null || true; rm -rf "$OUT"' EXIT

# macOS 12 = the URLSession feature level of the iOS 15.1 deployment target.
# STRESS_TSAN=1 builds with the Thread Sanitizer, which reports data races
# between the delegate queue and the caller even when they do not crash.
SAN=()
[[ "${STRESS_TSAN:-}" == "1" ]] && SAN=(-sanitize=thread)
xcrun swiftc -O ${SAN[@]+"${SAN[@]}"} -target "$(uname -m)-apple-macos12" \
  -module-name jose_native_sse \
  "$ROOT/ios/SseConnection.swift" "$ROOT/stress/ios/main.swift" \
  -o "$OUT/harness"

node "$ROOT/stress/server.mjs" "$PORT" >/dev/null 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.1
done

TSAN_OPTIONS="suppressions=$ROOT/stress/ios/tsan.supp ${TSAN_OPTIONS:-}" STRESS_PORT="$PORT" "$OUT/harness"
