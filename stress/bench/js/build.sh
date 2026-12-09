#!/usr/bin/env bash
# Bundle src/ with react-native replaced by rn-stub.js, for pipeline.mjs.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
npx --yes esbuild@0.25 "$HERE/../../../src/index.ts" --bundle --platform=node --format=cjs \
  --target=es2020 --outfile="$HERE/out/lib.cjs" --alias:react-native="$HERE/rn-stub.js" \
  --external:@react-native-async-storage/async-storage --external:@react-native-community/netinfo \
  --external:react --define:__DEV__=false --log-level=warning
