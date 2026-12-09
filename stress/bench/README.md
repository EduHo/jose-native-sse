# On-device benchmark

Runs the library inside the example app, built in **Release**, against a local
SSE server, and measures what an app pays for it: throughput, latency, JS
thread impact, connection setup, CPU and memory of the app process. Each
transport runs the same scenarios, so the numbers compare like for like. The
default is `--transports native,xhr`: React Native's `fetch` has no streaming
body, so the `fetch` transport cannot run there.

The device talks to `127.0.0.1:3100`. Loopback has no network latency or
bandwidth limit, so these are the library's own costs, not what a real network
adds. Simulator and emulator CPU figures come from the host Mac's cores: read
them relative to each other (transport vs transport, idle vs streaming), not
as phone battery numbers.

## Running

Build the example app once per platform with the bench flag; the screen loads
its scenario list from the runner, so changing scenarios needs no rebuild.

```sh
# iOS simulator (booted)
cd example-expo/ios
echo 'export EXPO_PUBLIC_BENCH=1' >> .xcode.env.local
xcodebuild -workspace exampleexpo.xcworkspace -scheme exampleexpo \
  -configuration Release -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' build
xcrun simctl install booted <DerivedData>/Build/Products/Release-iphonesimulator/exampleexpo.app
node ../../stress/bench/run.mjs --platform ios

# Android emulator. Release blocks plain HTTP: add a release manifest with
# android:usesCleartextTraffic="true" (example-expo/android is generated).
cd example-expo/android
EXPO_PUBLIC_BENCH=1 ./gradlew :app:assembleRelease
adb install -r app/build/outputs/apk/release/app-release.apk
node ../../stress/bench/run.mjs --platform android
```

`--only burst-small,connect` runs a subset. Reports land in
`stress/bench/results/` (ignored by git) with every CPU/memory sample.

## Scenarios

| Scenario | What it measures |
|---|---|
| (every scenario) | Starts in a fresh app process after 3 s idle: that idle phase is the CPU and memory baseline |
| `connect:<t>` | 30 sequential connections: time to `open` and first event |
| `burst-small:<t>` | 20 000 × 256 B events as fast as the socket allows |
| `burst-large:<t>` | 200 × 64 KB events |
| `rate-100hz:<t>` | 1 000 events at 100/s: latency from server write to handler, JS lag |
| `tokens-60hz:native(+batch)` | LLM-style token stream, with and without batching |
| `streams-10x20hz:native` | 10 concurrent streams at 20/s each |
| `churn:native` | Open/close cycles for 8 s: memory and JS heap growth |

JS event-loop lag is how late a 10 ms interval fires while events arrive:
the delay the app's own JS work would see.

## JS path only

`stress/bench/js/` measures the library's JavaScript per event, without a
device: the real `NativeSSE`, parser and dispatch, fed pre-built chunks through
a stubbed native module. `--jitless` approximates Hermes, which interprets
without a JIT.

```sh
bash stress/bench/js/build.sh
node --jitless stress/bench/js/pipeline.mjs
BENCH_OPTS='{"staleTimeoutMs":30000}' node --jitless stress/bench/js/pipeline.mjs
```
