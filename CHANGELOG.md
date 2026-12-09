# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **The `open` event carries the response:** `statusCode` and `headers`
  (names lowercased on every transport, repeated headers joined with ", ").
  Useful for request ids, rate-limit headers or server version. Android now
  joins repeated headers instead of keeping only the last one.
- **HTTP 204 stops the stream**, as the SSE spec defines: it fails with
  `HTTP_ERROR` (status 204, not retryable) instead of opening, receiving an
  empty body and reconnecting in a loop.
- **The response `Content-Type` is validated.** Anything other than
  `text/event-stream` (parameters allowed; a missing header is accepted) fails
  the stream with the new `INVALID_CONTENT_TYPE` code, without reconnecting or
  parsing the body — typically a captive portal or proxy error page served with
  200. Opt out with `validateContentType: false`. **This can affect servers
  that send the wrong type today.** `SseErrorCode` gains the new member, so an
  exhaustive `switch` over it needs a new case.
- **`Retry-After` is honoured** on retryable HTTP errors (429, 503, …), on
  every transport. Seconds and HTTP-date forms are accepted. The delay takes
  precedence over `retry:` and the reconnect policy for that one attempt, is
  clamped to [`minReconnectDelayMs`, `maxReconnectDelayMs`], is jittered upward
  only, and also holds back the reconnect normally made when the network comes
  back. It is exposed as `SseError.retryAfterMs`. Opt out with
  `respectRetryAfter: false`. `parseRetryAfter` is exported. The native modules
  forward the raw header in a new optional `retryAfter` field of `sse_error`.

### Fixed

- **iOS: crash when a stream closed while the server was ending it.** The
  connection's callbacks were cleared from the module's queue while URLSession
  could be calling them on its delegate queue; the unsynchronised closure
  access over-released one (`EXC_BAD_ACCESS` in `didCompleteWithError`). Found
  by the new on-device churn benchmark. Callbacks are now read and written
  under the connection's lock.
- **Android: a 6th concurrent stream to the same host never opened.** OkHttp's
  default dispatcher runs 5 async calls per host and queues the rest until one
  finishes, which an SSE call never does. The shared client now allows 64 per
  host (256 total), matching iOS.
- **iOS: a same-origin redirect no longer drops `Authorization`.** URLSession
  strips it from every redirected request, so an endpoint behind a redirect as
  small as a trailing slash answered 401 on iOS while working on Android. It is
  now restored when the redirect stays on the same origin (cross-origin
  redirects still drop it, along with `Cookie` and `Proxy-Authorization`).
- **A 5xx response no longer ends the stream on the native transport.** iOS and
  Android flagged every non-2xx status as fatal, so a 502/503 during a deploy
  moved the stream to `failed` for good — while the fetch and XHR transports
  retried the same response. Every transport now follows one rule: 4xx is
  fatal except **408 and 429**, which are retried along with all 5xx. The rule
  is applied in JS too, so apps still running an older native build get it.
- **`PARSE_ERROR` no longer reconnects.** It was documented as report-only, but
  the stream was torn down and re-opened — and on the native transport the old
  connection was never disconnected, so it kept streaming in the background.
  The error is still reported; the stream now stays open and keeps delivering
  the events that follow.
- Scheduling any reconnect now releases the current connection first, and the
  native modules drop a connection's entry on every error, not just fatal ones.
- `useNativeSSE` resets `lastMessage`, `lastBatch`, `lastError` and `metrics`
  when the `url` changes, instead of showing the previous stream's values.
- Corrected JSDoc that contradicted the behaviour: `autoConnect` defaults to
  `true`, `transport: 'auto'` prefers streaming fetch over XHR, and
  `transport: 'fetch'` throws rather than falling back.
- `jest.setup.ts` is no longer compiled into `lib/typescript`.

### Changed

- **Less JS work per event.** With `staleTimeoutMs` set, every chunk used to
  clear and re-arm a timer (two native timer calls); it now only stamps the
  time and the timer re-arms itself on expiry, halving the per-event cost of a
  token stream (2.2 → 1.0 µs interpreted). The parser accumulates `data:` in a
  string instead of an array joined per event, and parsed events reach
  dispatch without an intermediate object: 7–25% less per event. The three
  transports share one parser factory.
- **Native events use typed TurboModule emitters.** The spec declares
  `onOpen`, `onChunk`, `onError` and `onClose` as codegen `EventEmitter`s; iOS
  emits through `NativeNativeSseSpecBase` (the module no longer subclasses
  `RCTEventEmitter` on the New Architecture) and Android through the generated
  `emitOn…` methods. Events go to the module's own subscribers instead of the
  global `RCTDeviceEventEmitter`, payload types come from the spec, and there
  is no listener count left to drop events. The legacy bridge (RN 0.76–0.81
  with the New Architecture off) keeps the `sse_*` events through
  `NativeEventEmitter`. No API change for apps; a rebuild regenerates codegen.
- **`persistLastEventId` writes are throttled.** Every event with an `id:` used
  to cost one `storageAdapter.setItem` call, hundreds a second on a token
  stream. Now the first new ID is written at once and later ones collapse into
  one write of the newest per `persistLastEventIdThrottleMs` (new option,
  default 1000; `0` restores a write per ID). Writes are serialised, so an
  older ID can no longer land after a newer one, and pending IDs are written
  at once on close, pause and a dropped connection. After a crash the stored ID
  can be up to one interval behind, so those events may be replayed.
- **iOS: one shared `URLSession` for every stream.** Each connection is now the
  delegate of its own task (`URLSessionTask.delegate`) instead of owning a
  session, so streams share one connection pool: 20 sequential streams that end
  normally now use 2 TCP connections instead of 21, and concurrent streams can
  share HTTP/2 connections and TLS sessions. The per-host connection cap is
  raised to 64 — at the iOS default of 4, a fifth long-lived stream to the same
  host would never open.
- **Tests: `npm run stress:ios`** builds the shipped Swift transport for macOS
  and drives it over real sockets (UTF-8 splits, concurrency, disconnect,
  connection reuse, redirects, errors, headers), mirroring the Android JVM suite.
- Tooling: TypeScript 6.0, Jest 30, ESLint 10 with a flat config
  (`eslint.config.mjs`, using `typescript-eslint` and `eslint-plugin-react-hooks`
  7), react-native-builder-bob 0.44, React Native 0.88.2 / React 19.3.1 for
  development. `eslint-plugin-react` was dropped: the library has no JSX and
  the plugin does not support ESLint 10. CI actions moved to v7.

## [0.3.1]

### Changed

- **Built and verified against Expo SDK 58 / React Native 0.88 / React 19.3.**
  The library's own minimums (`react-native >=0.76`, `react >=18.2`) are
  unchanged.
- **Android: compatible with AGP 9.** `kotlin-android` is now applied only when
  AGP's built-in Kotlin is off (AGP 8, or `android.builtInKotlin=false`, which
  the RN 0.88 and Expo 58 templates still set). Apps that turn built-in Kotlin
  on no longer fail with "Cannot add extension with name 'kotlin'". Default
  `compileSdk` is now 37 and Kotlin 2.2.0, matching RN 0.88.
- **Building the library needs Node 22.13+, 24.3+ or 26+**, following RN 0.88.
  This affects contributors only; apps are unaffected.

## [0.3.0]

A security and correctness release. Two of the fixes are data-integrity bugs that
silently corrupted or discarded stream content, so upgrading is strongly
recommended.

Every fix below is covered by a regression test. The ones marked **(reproduced)**
were demonstrated failing against real sockets before the fix — see
[`stress/`](./stress/README.md).

### Fixed — data integrity

- **UTF-8 sequences split across read boundaries are no longer corrupted**
  (reproduced). Both native layers decoded each read in isolation, so any
  multi-byte character straddling a boundary was destroyed. On Android it became
  replacement characters; on iOS `String(data:encoding:)` returned `nil` and the
  **entire chunk was discarded in silence**, taking valid text and line
  terminators with it. Decoding is now incremental on both platforms.

  A 460 KB stream of emoji lost 24 characters before the fix and none after.
  Under network-level fragmentation the old iOS path lost 41 of 50 events.

- **An over-long line no longer leaks its own fields** (reproduced). When a line
  exceeded `maxLineLength` the buffer was dropped but the parser did not
  resynchronise, so the tail of that line was re-read as a fresh set of SSE
  fields — letting a large enough payload choose the `event:` type delivered to
  the app. The parser now discards input up to the next terminator.

- **CRLF split across chunks no longer produces a phantom empty line.** A `\r`
  arriving at the end of one chunk and its `\n` in the next was treated as a
  bare-CR terminator. See *Changed* for the behavioural consequence.

### Fixed — resource exhaustion

- **A stream that never sends a blank line no longer grows memory without bound**
  (reproduced). `maxLineLength` bounded a single line but nothing bounded the
  accumulated event. 38 MB of input grew the heap by 48 MB before the fix and by
  7 MB after. Configurable via the new `maxEventSize`.

- **The XHR fallback no longer accumulates the whole response.**
  `XMLHttpRequest.responseText` keeps everything for the life of the connection.
  It now force-reconnects past `xhrMaxBufferBytes`, resuming from
  `Last-Event-ID`.

- **iOS: the URLSession is invalidated on natural stream end.** A session
  strongly retains its delegate, and only `disconnect()` invalidated one — so
  every reconnect leaked a session and a connection object.

- **Android: one shared `OkHttpClient` instead of one per connection.** Each
  client brought its own connection pool and dispatcher, so reconnects
  accumulated threads. 60 connect/disconnect cycles left 62 OkHttp threads
  before the fix and 3 after.

- **Line scanning is linear in line count.** The scan for `\r` restarted from
  scratch for every line, which is quadratic on the common LF-only stream.
  Parsing 32 000 lines took 146 ms before and 2.9 ms after — the old cost was
  enough to drop frames on the UI thread.

- **The React hook no longer re-renders once per event.** `metrics` refreshed on
  every message with a freshly allocated object, forcing a render even when
  nothing observable changed. It now refreshes on state changes and on
  `metricsIntervalMs`.

### Fixed — security

- **Credentials no longer follow a cross-origin redirect.** `Authorization`,
  `Cookie`, and `Proxy-Authorization` are stripped when a redirect changes
  scheme, host, or port. OkHttp already dropped `Authorization` on a host change
  but carried `Cookie` through, and treated a port change as the same origin;
  iOS had no redirect policy at all.

- **The Expo config plugin scopes cleartext HTTP to named domains.**
  `allowCleartext: true` set `NSAllowsArbitraryLoads`, disabling App Transport
  Security app-wide. The new `cleartextDomains` writes an `NSExceptionDomains`
  entry and an Android `network_security_config.xml` `domain-config` instead.
  `allowCleartext` still works and is now documented as the blunt option.

- **`id:` is capped** (`maxIdLength`, default 1024). The value is echoed back in
  the `Last-Event-ID` header, so an unbounded one lets a server provoke requests
  that proxies reject with 431.

- **Invalid-URL errors no longer reproduce the URL.** SSE endpoints routinely
  carry a token in the query string, and exception text reaches logs and crash
  reporters. Only the origin is reported.

### Fixed — lifecycle

- **A late callback can no longer resurrect a closed stream.** An error arriving
  after `close()` moved the state from `closed` to `failed` and fired
  `onFatalError` for a stream the caller had deliberately shut down.
- **`close()` is idempotent.** A second call no longer re-runs teardown or
  re-emits a `stateChange`.
- **iOS: `os_unfair_lock` replaced with `NSLock`.** Taking `&_lock` on a stored
  property of a class does not guarantee a stable address in Swift, so the lock
  was not reliably locking.
- **The state-transition table now matches the code.** Four legitimate
  transitions were missing from it, including `failed → closed` and the direct
  `open → connecting` that `reconnect()` performs.

### Fixed — Android linking

- **Android autolinking config corrected, and now actually shipped.**
  `react-native.config.js` set `platforms.android: null`, which excludes a
  package from autolinking entirely.

  The blast radius was narrower than it looks: the file was never listed in
  `files`, so it never reached npm. Installing from the registry gave the
  resolver no config, it fell back to its defaults, and Android autolinked fine
  — confirmed against the published 0.1.7 tarball. What broke was every *linked*
  install: `file:` dependencies, workspaces, monorepo checkouts, and this
  repository's own example app, where the module was absent and the app fell
  back to the JS transport. If you install this package from npm, Android was
  working; if you develop against a checkout of it, it was not.
- `NativeSseModule` now extends the Codegen-generated spec, which caught a
  signature mismatch: `removeListeners` took `Int` where Codegen declares
  `double`.
- Gradle configuration modernised for React Native 0.86: AGP 8.12, Kotlin 2.1.20,
  `com.facebook.react:react-android` in place of a wildcard `react-native:+`, and
  the New Architecture Gradle plugin applied unconditionally (a `newArchEnabled`
  check would silently skip Codegen, since RN 0.82 no longer sets that property).

### Changed

- **The reconnect debug log names where the delay came from.** It printed the
  configured policy even when the delay came from the server's `retry:` and the
  policy was never consulted, so `Reconnecting in 490ms … policy=exponential`
  appeared next to an exponential policy configured with `initialMs: 1000` —
  reading as if backoff were broken. It now says
  `via server retry (500ms + jitter)` or `via exponential policy`. Debug output
  only; behaviour is unchanged.

### Changed — breaking

- **`timeout` is a connection-establishment timeout, not a read timeout.** It
  previously also served as a read timeout, so `timeout: 5000` killed a healthy
  stream after five seconds of silence — normal on SSE. Use `staleTimeoutMs` for
  zombie detection, which is what it is for.

- **A server's `retry:` value is clamped and jittered.** It is no longer scheduled
  verbatim. `retry: 0` meant reconnecting with no backoff at all, and a value
  large enough to overflow to `Infinity` collapsed to ~1 ms in `setTimeout` — the
  same tight loop by the opposite route. Bounded by the new
  `minReconnectDelayMs` / `maxReconnectDelayMs`; opt out with
  `respectServerRetry: false`.

- **`SseStreamManager.closeAll()` only closes its own streams.** It used to issue
  a process-wide native `disconnectAll()`, tearing down streams created with
  `new NativeSSE()` directly or held by another manager. Use the new
  `disconnectAllStreams()` for the process-wide behaviour.

- **`transport: 'fetch'` throws when the runtime cannot stream a response body.**
  It used to fall back to `await response.text()`, which never resolves for a
  stream that does not end — the connection sat there delivering nothing and
  reporting no error.

- **`transport: 'auto'` prefers streaming fetch over XHR** when the native module
  is absent, because of the `responseText` accumulation described above.

- **The default `storageKey` is derived from the URL.** It was the fixed string
  `'sse:last-event-id'`, so two streams using `persistLastEventId` overwrote each
  other's resume position. Now `sse:last-event-id:<origin><pathname>`. Streams on
  the same endpoint still need an explicit key.

- **A trailing `\r` at the end of a chunk is deferred to the next chunk or
  `flush()`.** It is genuinely ambiguous — bare-CR terminator, or the first half
  of a CRLF still in flight — and resolving it eagerly broke CRLF split across
  chunks. Affects only servers using bare-CR terminators, which the spec permits
  but almost nothing uses; such an event now arrives one chunk later.

- **`maxLineLength` no longer crosses the bridge.** It was declared in the
  TurboModule spec and sent on every `connect()`, but no native code ever read
  it: the native layer is a pure transport and the limit is enforced in JS.

- **Deep imports into the package are no longer resolvable.** Adding an `exports`
  map encapsulates the package, so `import ... from 'jose-native-sse/lib/commonjs/SseParser'`
  now fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Import from the package root;
  everything intended for consumers is exported there.

- **`peerDependencies` require `react-native >= 0.76`** (New Architecture) and
  Node >= 20.19.4 to build.

- **iOS deployment target is 15.1**, matching React Native 0.86.

### Added

- `maxEventSize`, `maxIdLength` — parser limits (see *Fixed*).
- `respectServerRetry`, `minReconnectDelayMs`, `maxReconnectDelayMs` — control
  over server-supplied reconnect delays.
- `xhrMaxBufferBytes` — XHR fallback buffer ceiling.
- `metricsIntervalMs` (hook) — how often the `metrics` snapshot refreshes.
- `useNativeSSE` returns `sse`, the underlying stream, for `addEventListener` and
  for reading every event rather than only the most recent.
- `SseStreamManager.disconnectAllStreams()`.
- Expo config plugin option `cleartextDomains`.
- `react-native.config.js` is now published, so the podspec path and Android
  source directory are stated rather than inferred.
- `exports` map and `sideEffects: false` in `package.json`. The build now emits a
  real dual package — `lib/commonjs` and `lib/module` each carry a `type` marker,
  and type definitions are split per condition — so both `require()` and `import`
  resolve. Verified by installing the packed tarball into a clean project and
  loading it through both.
- `stress/` — an adversarial SSE server plus JS and Kotlin/JVM stress suites.
- Regression tests for every finding above.

### Removed

- `ios/SseConnection.{h,m}` — 416 lines of a superseded native-parsing
  implementation. It was never referenced, but was compiled into every build and
  shipped in the package, and declared an unprefixed Objective-C class
  (`SseConnection`) that risked a symbol collision with another pod.

### Documentation

- `lastMessage` is documented as a preview of the latest event, not a log: React
  coalesces state updates, so events landing in the same tick are not all
  rendered. Anything that must see every event reads from `sse` instead.
- New "Limits and hardening" section covering every bound and the redirect and
  decoding guarantees.
- Corrected claims that `maxLineLength` was enforced natively, that the legacy
  bridge needed manual registration, and that the XHR fallback used only
  "slightly" more memory.

## [0.2.0] — unreleased

Never published; its changes ship as part of 0.3.0.

- Updated toolchain for Expo SDK 57 / React Native 0.86.2.
- Public `reconnect()` method for a forced immediate reconnect.

## [0.1.7]

- ESLint and Prettier configuration.
- Documentation fixes.
