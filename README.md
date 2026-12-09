<div align="center">

# jose-native-sse

**Server-Sent Events for React Native — native, fast, production-ready.**

[![npm version](https://img.shields.io/npm/v/jose-native-sse.svg)](https://www.npmjs.com/package/jose-native-sse)
[![CI](https://github.com/EduHo/jose-native-sse/actions/workflows/ci.yml/badge.svg)](https://github.com/EduHo/jose-native-sse/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/jose-native-sse.svg)](./LICENSE)
[![New Architecture](https://img.shields.io/badge/New%20Architecture-TurboModules-blueviolet.svg)](#new-architecture)

iOS · Android · TypeScript · TurboModules · New Architecture

</div>

---

## Overview

The browser `EventSource` API does not exist in React Native. Common workarounds use WebSockets (different protocol), polyfills backed by `fetch` (no streaming on Android), or packages that are unmaintained for the New Architecture.

`jose-native-sse` implements the full [WHATWG SSE spec](https://html.spec.whatwg.org/multipage/server-sent-events.html) with a **thin-transport architecture**: the native layer (Swift on iOS, Kotlin on Android) only handles the HTTP connection and forwards raw UTF-8 chunks to JavaScript. All SSE protocol parsing lives in a single `SseParser.ts` shared by every transport — native, XHR, and Fetch — ensuring identical behaviour across platforms.

| | iOS | Android |
|---|---|---|
| **Transport** | `URLSessionDataTask` (Swift) | `OkHttp` streaming (Kotlin) |
| **Architecture** | TurboModules + Codegen | TurboModules + Codegen |

---

## Features

- Full SSE spec — `data`, `event`, `id`, `retry` fields; HTTP 204 stops the stream
- Auto-reconnect with **fixed** or **exponential backoff** policies
- `Last-Event-ID` preserved across reconnects (optionally persisted to storage, with throttled writes)
- `Retry-After` honoured on 429 / 503 and other retryable HTTP errors
- Response `Content-Type` validated — a captive portal's HTML page fails fast instead of being parsed
- `open` event carries the response `statusCode` and `headers`
- POST / custom headers / request body support
- 8-state machine — `idle → connecting → open → stale → reconnecting → paused → closed → failed`
- `stateChange` event — fires on every state transition with `{ from, to }`
- Stale / zombie connection detection with automatic reconnect
- Network-awareness — reconnect immediately when connectivity is restored
- Pause on app background, resume on foreground
- Batch mode for AI / high-frequency token streams
- Stream metrics — bytes, events, reconnects, stale counts, timestamps
- Multi-stream manager
- Structured typed errors with error codes
- Buffer overflow protection (configurable `maxLineLength`)
- Transport selection — native, XHR, Fetch (automatic fallback for Expo Go)
- Full TypeScript typings
- React Native New Architecture (TurboModules, typed codegen event emitters)
- Small and fast — ~9 KB gzipped JS, no runtime dependencies, ~1 µs of JS per event ([Performance](#performance))

---

## Table of Contents

1. [Installation](#installation)
2. [Setup](#setup)
   - [Expo](#expo)
   - [Bare React Native](#bare-react-native)
3. [Quick Start](#quick-start)
4. [API Reference](#api-reference)
   - [NativeSSE](#nativesse)
   - [useNativeSSE hook](#usenativesse-hook)
   - [Options](#options)
   - [State Machine](#state-machine)
   - [Events](#events)
   - [Errors](#errors)
   - [Metrics](#metrics)
   - [SseStreamManager](#ssestreammanager)
5. [Recipes](#recipes)
6. [TypeScript](#typescript)
7. [New Architecture](#new-architecture)
8. [Architecture — thin transport](#architecture--thin-transport)
9. [Limits and hardening](#limits-and-hardening)
10. [Performance](#performance)
11. [Contributing](#contributing)
12. [License](#license)

---

## Installation

```sh
npm install jose-native-sse
# or
yarn add jose-native-sse
```

### Requirements

| | Minimum |
|---|---|
| React Native | 0.76 (New Architecture) |
| Expo SDK | 52 |
| iOS deployment target | 15.1 |
| Android `compileSdk` / `minSdk` | 37 / 24 |
| Node (for building the library) | 22.13 / 24.3 / 26 |

The numbers above are the minimums the library itself declares. Your app's own
React Native / Expo version sets the effective values and they are usually
higher — an Expo SDK 58 app, for instance, prebuilds with an iOS deployment
target of 16.4.

Verified against **Expo SDK 58** / **React Native 0.88.0** on both platforms
(Gradle `assembleDebug` with Codegen on AGP 9, with and without AGP's built-in
Kotlin, and `pod install` + simulator build with Codegen on Xcode 27).

---

## Setup

### Expo

The library ships a built-in **Expo config plugin** that handles native configuration automatically during `expo prebuild`.

#### 1. Add the plugin to `app.json` / `app.config.js`

```json
{
  "expo": {
    "plugins": ["jose-native-sse"]
  }
}
```

The plugin always adds the `android.permission.INTERNET` permission to `AndroidManifest.xml`.

If your SSE server uses plain `http://` (not `https://`), name the hosts that
need it:

```json
{
  "expo": {
    "plugins": [
      ["jose-native-sse", { "cleartextDomains": ["sse.internal.example.com"] }]
    ]
  }
}
```

Per domain, so every other host keeps its HTTPS requirement:
- iOS: an `NSExceptionDomains` entry in `Info.plist`; App Transport Security
  stays enabled
- Android: a `network_security_config.xml` `domain-config`, referenced from the
  manifest

There is also `allowCleartext: true`, which permits cleartext to **every** host.
On iOS that means `NSAllowsArbitraryLoads`, which disables App Transport Security
app-wide and requires a written justification during App Store review; on Android
it sets `android:usesCleartextTraffic="true"` for the whole application. Prefer
`cleartextDomains` unless you genuinely need it.

#### 2. Run prebuild and build

```sh
npx expo prebuild
npx expo run:ios
npx expo run:android
# or
eas build --profile development
```

#### Expo Go

The native TurboModule is not available in Expo Go. The library detects this and
falls back automatically — same JS API, same reconnect logic, same event
callbacks, no code changes.

It prefers **streaming fetch** and drops to **XHR** only where the runtime cannot
stream a response body. That order matters: `XMLHttpRequest.responseText` holds
the entire response for the life of the connection, so on a long-lived SSE stream
it grows until the process runs out of memory. When XHR is the only option, the
stream force-reconnects past `xhrMaxBufferBytes` (4 MB by default) to release the
buffer, resuming from `Last-Event-ID`.

```ts
const sse = new NativeSSE(url, { debug: true });
// Console: "[NativeSSE] Native module not available — using FETCH fallback transport."

if (sse.usingFallback) {
  // Running in Expo Go or with native module absent
}
```

To force a specific transport for testing:

```ts
new NativeSSE(url, { transport: 'xhr' });    // always XHR
new NativeSSE(url, { transport: 'fetch' });  // always Fetch; throws without streaming support
new NativeSSE(url, { transport: 'native' }); // always native; throws in Expo Go
```

`transport: 'fetch'` throws in the constructor on a runtime without
`ReadableStream`. Reading a stream that never ends would otherwise require
`response.text()`, which never resolves — the connection would sit there
delivering nothing and reporting no error.

### Bare React Native

```sh
cd ios && pod install
```

No extra Android steps — OkHttp is already bundled with React Native.

If your SSE server uses `http://`, add an App Transport Security exception for
that host to `Info.plist` — scoped to the domain, so the rest of the app keeps
its HTTPS requirement:

```xml
<key>NSAppTransportSecurity</key>
<dict>
  <key>NSExceptionDomains</key>
  <dict>
    <key>sse.internal.example.com</key>
    <dict>
      <key>NSExceptionAllowsInsecureHTTPLoads</key>
      <true/>
    </dict>
  </dict>
</dict>
```

Avoid `NSAllowsArbitraryLoads`: it disables App Transport Security for every host
in the app and requires a written justification during App Store review. On
Android, prefer a `network_security_config.xml` `domain-config` over
`android:usesCleartextTraffic="true"` for the same reason. (With Expo, the config
plugin writes both for you — pass `cleartextDomains`.)

Ensure your `AndroidManifest.xml` declares the `INTERNET` permission:

```xml
<uses-permission android:name="android.permission.INTERNET" />
```

The package registers automatically via Codegen and autolinking — no
`MainApplication.kt` changes are needed.

---

## Quick Start

```ts
import { NativeSSE } from 'jose-native-sse';

const sse = new NativeSSE('https://api.example.com/events', {
  headers: { Authorization: 'Bearer your-token' },
});

sse.onopen    = ()  => console.log('Connected');
sse.onmessage = (e) => console.log('Message:', e.data);
sse.onerror   = (e) => console.error('Error:', e.code, e.message);

// Later…
sse.close();
```

---

## API Reference

### NativeSSE

```ts
const sse = new NativeSSE(url: string, options?: SseConnectOptions)
```

The constructor validates `url` synchronously. A `TypeError` is thrown immediately (before any network activity) if:
- The URL is not a valid absolute URL (e.g. a relative path like `'/stream'`)
- The protocol is not `http:` or `https:` (e.g. `ws://`, `ftp://`)

```ts
new NativeSSE('/stream');              // ✗ TypeError: Invalid URL
new NativeSSE('ws://example.com');    // ✗ TypeError: Invalid URL
new NativeSSE('https://example.com'); // ✓
```

Passing `transport: 'native'` when the native TurboModule is absent (e.g. Expo Go) throws an `Error` immediately. Use `transport: 'auto'` to fall back gracefully.

#### Properties

| Property | Type | Description |
|---|---|---|
| `url` | `string` | The URL passed to the constructor (read-only) |
| `state` | `SseState` | Fine-grained connection state (8 values) |
| `readyState` | `0 \| 1 \| 2` | Browser-compat state (`CONNECTING`, `OPEN`, `CLOSED`) |
| `usingFallback` | `boolean` | `true` when running on XHR/Fetch instead of the native module |
| `onopen` | `(e: SseOpenEvent) => void \| null` | Fired when the connection is established |
| `onmessage` | `(e: SseMessageEvent) => void \| null` | Fired for `event: message` events |
| `onerror` | `(e: SseErrorEvent) => void \| null` | Fired on errors |
| `onstatechange` | `(e: SseStateChangeEvent) => void \| null` | Fired on every state transition |
| `onbatch` | `(events: SseMessageEvent[]) => void \| null` | Fired with batched events (requires `batch.enabled`) |

#### Methods

| Method | Description |
|---|---|
| `connect()` | Start the connection. Required when `autoConnect: false`. No-op if already connecting or open. |
| `reconnect()` | Force an **immediate** reconnect from any non-terminal state, bypassing the reconnect policy (no backoff delay). Resets the attempt counter. Use after refreshing an auth token or for a manual "Retry" button. No-op if `closed` or `failed`. |
| `close()` | Permanently close the stream. Terminal — instance cannot be reused. |
| `pause()` | Disconnect without closing. Resumable with `resume()`. |
| `resume()` | Reconnect after a `pause()`. No-op if not paused. |
| `addEventListener(type, listener)` | Add a listener for any event type. |
| `removeEventListener(type, listener)` | Remove a previously added listener. |
| `getMetrics()` | Returns a `StreamMetrics` snapshot. |

#### Static constants

```ts
NativeSSE.CONNECTING // 0
NativeSSE.OPEN       // 1
NativeSSE.CLOSED     // 2
```

---

### useNativeSSE hook

```ts
import { useNativeSSE } from 'jose-native-sse';

const result = useNativeSSE(url: string, options?: UseNativeSSEOptions)
```

`UseNativeSSEOptions` extends `SseConnectOptions` with two extra fields:

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Set to `false` to skip connecting (useful for auth-gated streams). |
| `metricsIntervalMs` | `number` | `1000` | How often to refresh the `metrics` snapshot. Metrics also refresh on every state change and error. |

`UseNativeSSEResult` — reactive fields:

| Field | Type | Description |
|---|---|---|
| `state` | `SseState` | Current fine-grained connection state. |
| `readyState` | `0 \| 1 \| 2` | Browser-compatible ready state. |
| `lastMessage` | `SseMessageEvent \| null` | Most recent message — **a preview, not a log**. See below. |
| `lastBatch` | `SseMessageEvent[] \| null` | Most recently flushed batch. Only set when `batch.enabled: true`; `null` otherwise. |
| `lastError` | `SseErrorEvent \| null` | Most recent error. `null` if no error has occurred. |
| `metrics` | `StreamMetrics` | Snapshot, refreshed on state changes and on `metricsIntervalMs`. |
| `sse` | `NativeSSE \| null` | The underlying stream. `null` before the first connection is created. |

`UseNativeSSEResult` — imperative controls:

| Method | Description |
|---|---|
| `pause()` | Pause the stream without closing it. |
| `resume()` | Resume after `pause()`. No-op if not paused. |
| `reconnect()` | Force an immediate reconnect without backoff. No-op if `closed` or `failed`. |
| `close()` | Permanently close the stream. |

The connection is opened on mount, closed on unmount, and reconnected when `url` or `enabled` changes.

#### `lastMessage` shows the latest event, not every event

React coalesces state updates, so when several events land in the same tick only
the last one is ever rendered. That is fine for a status badge or a live counter,
and wrong for anything that must see every event — accumulating tokens from an
LLM, appending to a list.

For those, read from the stream itself:

```tsx
const { sse, state } = useNativeSSE(url);
const [text, setText] = useState('');

useEffect(() => {
  if (!sse) return;
  const onMessage = (e: SseMessageEvent) => setText((t) => t + e.data);
  sse.addEventListener('message', onMessage);
  return () => sse.removeEventListener('message', onMessage);
}, [sse]);
```

For high-frequency streams also pass `batch: { enabled: true }` and read
`lastBatch`, which delivers whole groups instead of one render per event.

---

### Options

```ts
interface SseConnectOptions {
  // ── HTTP ──────────────────────────────────────────────────────────────────
  method?:   'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; // default: 'GET'
  headers?:  Record<string, string>;
  body?:     string;   // only sent for non-GET requests
  timeout?:  number;
  // Connection-establishment timeout in ms; 0 = platform default.
  // NOT a read timeout: silence is normal on an SSE stream. Use
  // staleTimeoutMs to detect a connection that stopped delivering.

  // ── Reconnect ─────────────────────────────────────────────────────────────
  reconnectPolicy?: ReconnectPolicy;    // see below
  reconnectInterval?: number;
  // Deprecated V1 alias: equivalent to { type: 'fixed', intervalMs: n }.
  // reconnectPolicy wins if both are set.
  maxReconnectAttempts?: number;        // -1 = infinite (default)
  respectServerRetry?: boolean;
  // Honour the server's `retry:` field. Always clamped and jittered — see
  // "Server-controlled reconnect delay" below. Default: true.
  validateContentType?: boolean;
  // Fail (no reconnect) when Content-Type is not text/event-stream, as the
  // SSE spec requires. A missing header is accepted. Default: true.
  respectRetryAfter?: boolean;
  // Honour an HTTP `Retry-After` header on a 429/503 (any retryable HTTP
  // error). Clamped, jittered upward only. Default: true.
  minReconnectDelayMs?: number;  // floor for any delay; default: 500
  maxReconnectDelayMs?: number;  // ceiling for any delay; default: 300 000 (5 min)

  // ── Stale detection ───────────────────────────────────────────────────────
  staleTimeoutMs?: number;
  // Reconnect if no data is received within this many ms.
  // Resets on every chunk. 0 = disabled (default).

  // ── Network awareness ─────────────────────────────────────────────────────
  networkObserver?:  NetworkObserver; // manual observer (takes precedence)
  networkAwareness?: boolean;
  // When true, integrates with @react-native-community/netinfo.
  // Suspends reconnect timers while offline; reconnects immediately on restore.
  // Silently disabled if netinfo is not installed. Default: false.

  // ── Transport ─────────────────────────────────────────────────────────────
  transport?: 'auto' | 'native' | 'xhr' | 'fetch';
  // 'auto'   (default): native TurboModule when available; otherwise streaming
  //          fetch, falling back to XHR only where ReadableStream is missing.
  // 'native': always native (throws in the constructor if the module is absent).
  // 'xhr':    always XHR. See xhrMaxBufferBytes.
  // 'fetch':  Fetch API + ReadableStream. Throws in the constructor if the
  //           runtime cannot stream a response body.
  xhrMaxBufferBytes?: number;
  // XHR only. `responseText` keeps the whole response for the life of the
  // connection, so the stream force-reconnects past this many bytes to release
  // it. Last-Event-ID resumes, so no events are lost. Default: 4 194 304 (4 MB).

  // ── Parser limits (all enforced in JS) ────────────────────────────────────
  maxLineLength?: number;
  // Max length of one SSE line. A longer line is dropped along with everything
  // up to the next terminator. Default: 1 048 576 (1 MB).
  maxEventSize?: number;
  // Max accumulated `data:` payload for a single event. Bounds a server that
  // never sends a blank line. Default: 4 194 304 (4 MB).
  maxIdLength?: number;
  // Max length of `id:`, which is echoed back in the Last-Event-ID header on
  // every reconnect. Longer ids are ignored. Default: 1024.

  // ── Last-Event-ID persistence ─────────────────────────────────────────────
  persistLastEventId?: boolean;
  // Persist the last event ID so reconnects after an app restart resume
  // from where they left off. Default: false (in-memory only).
  storageKey?:     string;
  // Default is derived from the URL — `sse:last-event-id:<origin><pathname>` —
  // so two streams do not overwrite each other's resume position.
  storageAdapter?: StorageAdapter; // default: InMemoryStorageAdapter
  persistLastEventIdThrottleMs?: number;
  // Minimum time between storage writes. A burst of events costs one write of
  // the newest ID; pending IDs are written at once on close, pause or a dropped
  // connection. 0 writes every ID. Default: 1000.

  // ── Lifecycle ─────────────────────────────────────────────────────────────
  autoConnect?:        boolean;              // default: true
  pauseOnBackground?:  boolean;             // default: false
  backgroundBehavior?: 'pause' | 'disconnect';
  // 'pause' (default): auto-resume when app returns to foreground.
  // 'disconnect': pause only — resume() must be called manually.

  // ── Batching ──────────────────────────────────────────────────────────────
  batch?: {
    enabled:          boolean;
    flushIntervalMs?: number; // default: 16 ms
    maxBatchSize?:    number; // default: 50
  };

  // ── Observability callbacks ───────────────────────────────────────────────
  onReconnectAttempt?: (attempt: number, delayMs: number) => void;
  // Called each time a reconnect is scheduled.
  // attempt: 1-based index. delayMs: milliseconds until the next connect().
  onReconnectSuccess?: () => void;
  // Called when a reconnect attempt results in a successful open.
  onStale?: () => void;
  // Called when a stale/zombie connection is detected (before reconnecting).
  onFatalError?: (error: SseError) => void;
  // Called when the stream enters the terminal FAILED state
  // (max retries exceeded or a non-retryable HTTP error).

  debug?: boolean; // log reconnect / stale / network events to console
}
```

#### Reconnect policies

```ts
// Fixed — same delay every time
type FixedReconnectPolicy = {
  type: 'fixed';
  intervalMs: number; // default: 3 000 ms
};

// Exponential backoff — delay = min(initial × factor^attempt, max)
type ExponentialReconnectPolicy = {
  type:      'exponential';
  initialMs: number;  // starting delay
  maxMs:     number;  // cap
  factor?:   number;  // multiplier per attempt; default: 2
  jitter?:   boolean; // ±20 % randomisation; default: true
};
```

#### Reconnect helpers

Both are exported, mostly so a custom policy can be tested or previewed without
opening a connection:

```ts
import { computeDelay, resolvePolicy } from 'jose-native-sse';

const policy = resolvePolicy({ reconnectInterval: 3000 });
// → { type: 'fixed', intervalMs: 3000 }
//   Normalises the deprecated reconnectInterval into a policy object.
//   An explicit reconnectPolicy always wins.

computeDelay({ type: 'exponential', initialMs: 1000, maxMs: 30_000 }, 3);
// → ~4000ms, jittered. attempt is 1-based.
```

`computeDelay` reports what the **policy** would schedule. It is not what the
stream necessarily uses: a server-supplied `retry:` overrides the policy, and is
clamped and jittered separately. See below.

#### Server-controlled reconnect delay

A server can set the reconnect delay by sending a `retry:` field, and per the
SSE spec the client honours it. It is server-controlled input, so it is not
scheduled verbatim:

| | |
|---|---|
| Non-numeric, negative, or non-finite | Ignored; the configured policy applies |
| Below `minReconnectDelayMs` | Raised to the floor |
| Above `maxReconnectDelayMs` | Lowered to the ceiling |
| Accepted values | Jittered ±20 % before scheduling |

The floor exists because `retry: 0` otherwise means reconnecting with no backoff
at all. The finite check exists because a value long enough to overflow to
`Infinity` collapses to roughly 1 ms in `setTimeout` — the same tight loop by the
opposite route. Jitter is applied because every client receives the same number,
so scheduling it as-is synchronises the whole fleet onto one instant.

Set `respectServerRetry: false` to ignore the field entirely and always use your
own policy.

#### Responses that stop the stream

Two rules from the SSE spec, applied the same way on every transport:

- **`204 No Content` means "stop reconnecting".** The stream moves to `failed`
  with an `HTTP_ERROR` (status 204, `retryable: false`) and `onFatalError`
  fires. Use it server-side to retire clients cleanly.
- **A `Content-Type` other than `text/event-stream` fails the stream** with
  `INVALID_CONTENT_TYPE`, without reconnecting and without parsing the body.
  On mobile this is usually a captive portal, a login page or a proxy error
  served with status 200. Parameters (`; charset=utf-8`) are fine, and a
  response with no Content-Type at all is still accepted. For a server that
  sends the wrong type and cannot be fixed, pass `validateContentType: false`.

#### `Retry-After` on error responses

When a retryable HTTP error (typically **429** or **503**) carries a
`Retry-After` header, the next reconnect waits that long. Both forms are
accepted: seconds (`Retry-After: 120`) and an HTTP-date. Every transport —
native, fetch and XHR — reads it.

- It **takes precedence** over `retry:` and the reconnect policy, for that one
  attempt only. Later reconnects go back to the usual delay.
- It is clamped to [`minReconnectDelayMs`, `maxReconnectDelayMs`], like `retry:`.
- Jitter is **upward only** (0–20 %): reconnecting before the time the server
  named is what it asked clients not to do.
- The immediate reconnect normally made when the network comes back waits for
  the remainder of the period too. An explicit `reconnect()` does not wait.
- The delay is exposed as `error.retryAfterMs`, for a "retry in N s" message.
- A fatal response (e.g. 404) ignores the header: there is no next attempt.

```ts
sse.onerror = (e) => {
  if (e.retryAfterMs) showBanner(`Server busy — retrying in ${Math.ceil(e.retryAfterMs / 1000)}s`);
};
```

Set `respectRetryAfter: false` to ignore the header.

#### Network observer interface

```ts
interface NetworkObserver {
  subscribe(onStateChange: (isConnected: boolean) => void): () => void;
}
```

#### Storage adapter interface

```ts
interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}
```

---

### State Machine

```
         new()    ┌──────────┐  connect()  ┌─────────────┐
        ────────► │   IDLE   ├────────────►│ CONNECTING  │
                  └──────────┘             └──────┬──────┘
                                                  │ open
                                                  ▼
                                           ┌─────────────┐
                                           │    OPEN     │
                                           └──┬──────┬───┘
                                   no data    │      │ pause()
                                   timeout    ▼      ▼
                                         ┌───────┐ ┌────────┐
                                         │ STALE │ │ PAUSED │
                                         └───┬───┘ └────┬───┘
                                             │          │ resume()
                                     error / │          │
                                     close   ▼          │
                                      ┌─────────────┐   │
                                      │ RECONNECTING│◄──┘
                                      └──────┬──────┘
                                   timer     │
                                   fires     ▼
                                      ┌─────────────┐
                                      │ CONNECTING  │ (loop)
                                      └─────────────┘

  close() from any state → CLOSED  (terminal)
  max retries exceeded   → FAILED  (terminal)
  reconnect()            → CONNECTING directly, from any live state
```

Two rules the diagram does not show:

- **`CLOSED` and `FAILED` are final.** A callback still in flight when the stream
  reaches either state is dropped: it cannot re-emit `onerror`, schedule a
  reconnect, or move the state. `close()` is idempotent, and `close()` on a
  failed stream is allowed as resource release.
- **`reconnect()` skips `RECONNECTING`.** It is a user-initiated restart that
  bypasses the backoff entirely, so it transitions straight to `CONNECTING` from
  `open`, `connecting`, `stale`, `reconnecting`, or `paused`.

Invalid transitions throw under test (`NODE_ENV=test`) and warn in development,
so a lifecycle bug fails the suite rather than printing into a log nobody reads.

```ts
import { SSE_STATE } from 'jose-native-sse';

SSE_STATE.IDLE         // 'idle'         — created, connect() not yet called
SSE_STATE.CONNECTING   // 'connecting'   — HTTP request in flight
SSE_STATE.OPEN         // 'open'         — streaming, receiving events
SSE_STATE.STALE        // 'stale'        — no data within staleTimeoutMs; reconnecting
SSE_STATE.RECONNECTING // 'reconnecting' — waiting for reconnect timer
SSE_STATE.PAUSED       // 'paused'       — manually or by background; resumes on resume()
SSE_STATE.CLOSED       // 'closed'       — permanently closed by close()
SSE_STATE.FAILED       // 'failed'       — max retries exhausted; no further reconnects
```

---

### Events

#### `onopen` / `'open'`

```ts
sse.onopen = (e: SseOpenEvent) => {
  // e.type       → 'open'
  // e.origin     → the stream URL
  // e.statusCode → HTTP status of the response (2xx)
  // e.headers    → response headers, names lowercased
  console.log('request id', e.headers['x-request-id']);
};
```

Header names are lowercased on every transport, and a header sent more than
once is joined with `", "`, so the same lookup works on iOS, Android, fetch and
XHR. Fires again on every successful reconnect, with that response's headers.

#### `onmessage` / `'message'`

```ts
sse.onmessage = (e: SseMessageEvent) => {
  // e.type        → event type (default: 'message')
  // e.data        → event payload string
  // e.lastEventId → last received id: field
  // e.origin      → stream URL
};
```

`onmessage` fires only for events with `event: message` or no `event:` field. Use `addEventListener` for custom event types.

#### `onerror` / `'error'`

```ts
sse.onerror = (e: SseErrorEvent) => {
  // e.code       → SseErrorCode
  // e.message    → human-readable description
  // e.statusCode → HTTP status (HTTP_ERROR only)
  // e.timestamp  → Date.now() at the time of error
  // e.retryable  → true if the library will reconnect automatically
  // e.retryAfterMs → delay from the server's Retry-After header, when sent
};
```

#### `onstatechange` / `'stateChange'`

Fires on every state transition with both the previous and the new state. Use this to keep UI state always in sync with the connection lifecycle — including transitions to `'stale'` and `'paused'` that are not signalled by any other event.

```ts
sse.onstatechange = (e: SseStateChangeEvent) => {
  // e.from → previous SseState
  // e.to   → new SseState
  setSseState(e.to);
};

// addEventListener variant — supports multiple listeners
sse.addEventListener('stateChange', ({ from, to }) => {
  console.log(`${from} → ${to}`);
});
```

Example transitions:

| Trigger | from | to |
|---|---|---|
| `connect()` called | `idle` | `connecting` |
| Server responds | `connecting` | `open` |
| No data for `staleTimeoutMs` | `open` | `stale` |
| Reconnect scheduled | `stale` | `reconnecting` |
| Timer fires | `reconnecting` | `connecting` |
| Reconnect succeeds | `connecting` | `open` |
| `pause()` called | `open` | `paused` |
| `resume()` called | `paused` | `connecting` |
| `close()` called | any | `closed` |
| Max retries exceeded | `reconnecting` | `failed` |

#### `onbatch` — batch mode only

```ts
sse.onbatch = (events: SseMessageEvent[]) => {
  // Called with an array of events flushed in one batch tick.
};
```

#### Custom event types

```ts
// Server sends:  event: update\ndata: {...}\n\n
sse.addEventListener('update', (e: SseMessageEvent) => {
  console.log('Update:', e.data);
});
```

---

### Errors

```ts
type SseErrorCode =
  | 'NETWORK_ERROR'        // TCP / DNS failure — retryable
  | 'HTTP_ERROR'           // Non-2xx status, or 204 — fatal for 204 and 4xx (except 408/429), retryable for 5xx
  | 'TIMEOUT_ERROR'        // Request timed out or stale connection — retryable
  | 'PARSE_ERROR'          // Line/event/id limit exceeded — reported, stream stays open
  | 'INVALID_CONTENT_TYPE' // Response is not text/event-stream — fatal
  | 'INVALID_URL'          // URL could not be parsed — fatal
  | 'MAX_RETRIES_EXCEEDED' // Reconnect limit reached — fatal
  | 'ABORTED';             // Cancelled by pause() / close() — no reconnect
```

```ts
sse.onerror = (e) => {
  if (!e.retryable) {
    switch (e.code) {
      case 'HTTP_ERROR':
        if (e.statusCode === 401) return refreshTokenAndReconnect();
        if (e.statusCode === 403) return showAccessDenied();
        break;
      case 'MAX_RETRIES_EXCEEDED':
        return showOfflineBanner();
      case 'INVALID_URL':
        return showConfigError();
    }
  }
  // e.retryable === true → library is scheduling the next attempt automatically
};
```

`PARSE_ERROR` is reported, but never fatal — the parser recovers and keeps
reading. It fires when a limit is hit: a line over `maxLineLength`, an event over
`maxEventSize`, an `id:` over `maxIdLength`, or a non-finite `retry:` value. Treat
it as a signal about the server, not a reason to tear the stream down.

---

### Metrics

```ts
const m = sse.getMetrics();

m.bytesReceived      // number        — raw SSE bytes received (including field names)
m.eventsReceived     // number        — total events dispatched to handlers
m.reconnectCount     // number        — total reconnect attempts
m.staleCount         // number        — number of stale/zombie connections detected
m.lastEventId        // string        — last received id: field value
m.lastEventTimestamp // number | null — Date.now() of last received event
m.lastError          // SseError | null
m.connectedAt        // number | null — Date.now() of last successful open
```

`getMetrics()` returns a snapshot — mutating the returned object has no effect.

---

### SseStreamManager

Manages multiple named SSE streams.

```ts
import { SseStreamManager } from 'jose-native-sse';

const manager = new SseStreamManager();
```

| Method | Returns | Description |
|---|---|---|
| `create(id, url, options?)` | `NativeSSE` | Create (or replace) a named stream |
| `get(id)` | `NativeSSE \| undefined` | Look up a stream by ID |
| `has(id)` | `boolean` | Check if a stream exists |
| `remove(id)` | `boolean` | Close and remove a stream |
| `pauseAll()` | `void` | Pause every registered stream |
| `resumeAll()` | `void` | Resume every paused stream |
| `closeAll()` | `void` | Close this manager's streams and clear the registry |
| `disconnectAllStreams()` | `void` | Close **every** SSE stream in the process — see below |
| `getAllMetrics()` | `Map<string, StreamMetrics>` | Metrics per stream |
| `getAggregateMetrics()` | `AggregateMetrics` | Totals across all streams |
| `size` | `number` | Number of registered streams |
| `ids` | `string[]` | All registered stream IDs |

`closeAll()` touches only the streams this manager created. `disconnectAllStreams()`
additionally issues a process-wide native disconnect, which also tears down
streams created with `new NativeSSE()` directly or held by another manager —
useful on logout or app shutdown, wrong anywhere else.

Give each stream its own `storageKey` if more than one uses
`persistLastEventId`. The default key is derived from the URL, so distinct
endpoints are already isolated; two streams on the *same* endpoint are not.

---

## Recipes

### Basic stream

```ts
import { NativeSSE } from 'jose-native-sse';

const sse = new NativeSSE('https://api.example.com/stream');

sse.onopen    = ()  => setConnected(true);
sse.onmessage = (e) => addMessage(e.data);
sse.onerror   = (e) => console.error(e.code, e.message);

return () => sse.close();
```

---

### POST with auth headers

```ts
const sse = new NativeSSE('https://api.example.com/stream', {
  method:  'POST',
  headers: {
    Authorization:  'Bearer eyJ...',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ channel: 'updates' }),
});
```

---

### Exponential backoff

```ts
const sse = new NativeSSE('https://api.example.com/stream', {
  reconnectPolicy: {
    type:      'exponential',
    initialMs: 1_000,
    maxMs:     30_000,
    factor:    2,
    jitter:    true,
  },
  maxReconnectAttempts: 20,
});
```

Schedule (no jitter): 1 s → 2 s → 4 s → 8 s → 16 s → 30 s → 30 s → …

---

### React hook

The library ships a `useNativeSSE` hook that manages the full connection lifecycle automatically.

```tsx
import { useNativeSSE } from 'jose-native-sse';

function Feed() {
  const { state, lastMessage, lastError, pause, resume } = useNativeSSE(
    'https://api.example.com/events',
    {
      headers:          { Authorization: `Bearer ${token}` },
      reconnectPolicy:  { type: 'exponential', initialMs: 1_000, maxMs: 30_000 },
      staleTimeoutMs:   30_000,
      networkAwareness: true,
    },
  );

  return (
    <View>
      <Text>State: {state}</Text>
      <Text>Last event: {lastMessage?.data}</Text>
      {lastError && <Text>Error: {lastError.message}</Text>}
      <Button title="Pause"  onPress={pause} />
      <Button title="Resume" onPress={resume} />
    </View>
  );
}
```

The hook re-opens the connection when `url` changes and cleans up on unmount. Pass `enabled: false` to defer connecting:

```tsx
const { state } = useNativeSSE(url, { enabled: isLoggedIn });
```

---

### Token refresh / forced reconnect

Use `reconnect()` when credentials rotate and you need to pick up new headers without destroying the instance:

```tsx
import { useRef } from 'react';
import { useNativeSSE } from 'jose-native-sse';

function Feed({ getToken }: { getToken: () => Promise<string> }) {
  const tokenRef = useRef('');
  const { state, lastMessage, reconnect } = useNativeSSE(
    'https://api.example.com/events',
    {
      // Headers are re-read from the ref on every (re)connect.
      get headers() {
        return { Authorization: `Bearer ${tokenRef.current}` };
      },
      onerror: async (e) => {
        if (e.statusCode === 401) {
          tokenRef.current = await getToken(); // refresh token
          reconnect();                         // re-connects immediately with new token
        }
      },
    },
  );

  return <Text>{lastMessage?.data}</Text>;
}
```

Or with the low-level API:

```ts
let token = await getToken();

const sse = new NativeSSE('https://api.example.com/events', {
  get headers() {
    return { Authorization: `Bearer ${token}` };
  },
});

sse.onerror = async (e) => {
  if (e.statusCode === 401) {
    token = await refreshToken();
    sse.reconnect(); // immediately re-connects with the new token
  }
};
```

> **Note**: `reconnect()` is a no-op when `state` is `'closed'` or `'failed'`. It works from any other state, including `'open'`, `'reconnecting'`, and `'paused'`.

---

### OpenAI streaming

```tsx
import { useNativeSSE } from 'jose-native-sse';

function ChatStream({ messages }: { messages: OpenAIMessage[] }) {
  const [output, setOutput] = useState('');

  const { state } = useNativeSSE('https://api.openai.com/v1/chat/completions', {
    method:  'POST',
    headers: {
      Authorization:  'Bearer sk-...',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: 'gpt-4o', stream: true, messages }),
    // Batch tokens to reduce React re-renders to one per animation frame
    batch: { enabled: true, flushIntervalMs: 16, maxBatchSize: 50 },
    onbatch: (events) => {
      const chunk = events
        .map(e => {
          try { return JSON.parse(e.data)?.choices?.[0]?.delta?.content ?? ''; }
          catch { return ''; }
        })
        .join('');
      setOutput(prev => prev + chunk);
    },
  } as any);

  return <Text>{output}</Text>;
}
```

Or with the low-level API and `onbatch`:

```ts
const sse = new NativeSSE('https://api.openai.com/v1/chat/completions', {
  method:  'POST',
  headers: { Authorization: 'Bearer sk-...', 'Content-Type': 'application/json' },
  body:    JSON.stringify({ model: 'gpt-4o', stream: true, messages }),
  batch:   { enabled: true, flushIntervalMs: 16 },
});

sse.onbatch = (events) => {
  for (const e of events) {
    if (e.data === '[DONE]') { sse.close(); return; }
    try {
      const delta = JSON.parse(e.data).choices?.[0]?.delta?.content;
      if (delta) appendToken(delta);
    } catch { /* ignore non-JSON */ }
  }
};
```

---

### Anthropic streaming

```ts
const sse = new NativeSSE('https://api.anthropic.com/v1/messages', {
  method:  'POST',
  headers: {
    'x-api-key':         'sk-ant-...',
    'anthropic-version': '2023-06-01',
    'Content-Type':      'application/json',
  },
  body: JSON.stringify({
    model:      'claude-opus-4-7',
    max_tokens: 1024,
    stream:     true,
    messages:   [{ role: 'user', content: 'Hello' }],
  }),
});

sse.addEventListener('content_block_delta', (e) => {
  try {
    const delta = JSON.parse(e.data)?.delta?.text;
    if (delta) appendToken(delta);
  } catch { /* ignore */ }
});

sse.addEventListener('message_stop', () => sse.close());
```

---

### AI token streaming with the hook (`lastBatch`)

When `batch.enabled: true`, the hook populates `lastBatch` on every flush instead of `lastMessage` on every token — reducing React re-renders from one-per-token to one-per-frame:

```tsx
function ChatStream() {
  const [output, setOutput] = useState('');

  const { state, lastBatch } = useNativeSSE(
    'https://api.example.com/chat/completions',
    {
      method:  'POST',
      headers: { Authorization: 'Bearer sk-...' },
      body:    JSON.stringify({ model: 'gpt-4o', stream: true, messages }),
      batch:   { enabled: true, flushIntervalMs: 16, maxBatchSize: 50 },
    },
  );

  useEffect(() => {
    if (!lastBatch) return;
    setOutput(prev => prev + lastBatch.map(e => e.data).join(''));
  }, [lastBatch]);

  return <Text>{output}</Text>;
}
```

`lastBatch` is subject to the same coalescing as `lastMessage`, just far less
often: two flushes landing in the same React tick means only the second is
observed. At the default 16 ms flush interval that is rare, but it is not a
guarantee. When losing a batch is unacceptable, subscribe instead — `onbatch`
fires for every flush:

```tsx
const { sse } = useNativeSSE(url, { batch: { enabled: true } });

useEffect(() => {
  if (!sse) return;
  sse.onbatch = (events) => setOutput(prev => prev + events.map(e => e.data).join(''));
  return () => { sse.onbatch = null; };
}, [sse]);
```

---

### AI token streaming (batch mode)

Reduces React re-renders from one-per-token to one-per-animation-frame:

```ts
const sse = new NativeSSE('https://api.example.com/chat/completions', {
  method:  'POST',
  headers: { Authorization: 'Bearer sk-...' },
  body:    JSON.stringify({ model: 'gpt-4o', stream: true, messages }),
  batch: {
    enabled:         true,
    flushIntervalMs: 50,   // flush every 50 ms
    maxBatchSize:    100,  // or when 100 tokens accumulate
  },
});

sse.onbatch = (events) => {
  setOutput(prev => prev + events.map(e => e.data).join(''));
};
```

---

### Pause on background

```ts
const sse = new NativeSSE('https://api.example.com/stream', {
  pauseOnBackground:  true,
  backgroundBehavior: 'pause', // auto-resume on foreground
});

// Manual control
sse.pause();  // state → 'paused'
sse.resume(); // state → 'connecting'
```

---

### Stale connection detection

Some proxies and mobile NATs silently drop TCP connections, leaving the client in a zombie state. `staleTimeoutMs` reconnects automatically if no data arrives within the configured window:

```ts
const sse = new NativeSSE('https://api.example.com/stream', {
  staleTimeoutMs: 30_000,
});

sse.onerror = (e) => {
  if (e.code === 'TIMEOUT_ERROR' && e.retryable) {
    // Stale connection detected — library is already reconnecting.
  }
};
```

The timer resets on every received chunk, including heartbeat comments (`: ping\n\n`).
Keeping it on is cheap: a chunk only records the time, and the timer re-arms
itself when it expires, so a token stream does not pay for a timer per chunk.

---

### Network awareness

```ts
// Automatic — requires @react-native-community/netinfo
const sse = new NativeSSE(url, { networkAwareness: true });

// Manual observer — integrate any network library
import NetInfo from '@react-native-community/netinfo';

const sse = new NativeSSE(url, {
  networkObserver: {
    subscribe: (cb) =>
      NetInfo.addEventListener((s) => cb(!!s.isConnected)),
  },
});
```

While offline, pending reconnect timers are suspended. When connectivity is restored, reconnect happens immediately, bypassing the backoff delay.

---

### Last-Event-ID persistence

```ts
import { AsyncStorageAdapter } from 'jose-native-sse';

const sse = new NativeSSE('https://api.example.com/stream', {
  persistLastEventId: true,
  storageAdapter: new AsyncStorageAdapter(), // requires @react-native-async-storage/async-storage
  storageKey: 'my-stream:last-event-id',
});
```

Writes are throttled: the first new ID is stored at once, and IDs arriving in
the next `persistLastEventIdThrottleMs` (default 1000) collapse into one write
of the newest. A token stream sending hundreds of events a second therefore
costs about one AsyncStorage write a second, not hundreds. Pending IDs are
written straight away when the stream closes, pauses (including on background
with `pauseOnBackground`) or loses its connection. If the app is killed in
between, the stored ID can be up to one interval behind and the server replays
those events, so handlers should tolerate a duplicate, as SSE's at-least-once
delivery already requires.

---

### Multi-stream manager

```ts
import { SseStreamManager } from 'jose-native-sse';

const manager = new SseStreamManager();

const chat = manager.create('chat', 'https://api.example.com/chat/events', {
  headers: { Authorization: `Bearer ${token}` },
});
const presence = manager.create('presence', 'https://api.example.com/presence');

chat.onmessage     = (e) => handleChat(JSON.parse(e.data));
presence.onmessage = (e) => updatePresence(JSON.parse(e.data));

manager.pauseAll();   // app goes to background
manager.resumeAll();  // app returns

// On logout, nothing should survive — including streams this manager did not
// create. closeAll() would leave those running.
manager.disconnectAllStreams();

const { totalEventsReceived, totalBytesReceived, totalReconnects } =
  manager.getAggregateMetrics();
```

---

### Custom event types

```ts
// Server sends:
// event: user-joined
// data: {"userId":"abc","name":"Alice"}

sse.addEventListener('user-joined', (e) => {
  addUser(JSON.parse(e.data));
});

sse.addEventListener('user-left', (e) => {
  removeUser(JSON.parse(e.data).userId);
});
```

---

## TypeScript

All public types are exported from the package root:

```ts
import type {
  // Options
  SseConnectOptions,
  ReconnectPolicy,
  FixedReconnectPolicy,
  ExponentialReconnectPolicy,
  BatchConfig,
  NetworkObserver,
  StorageAdapter,

  // States
  SseState,
  SseReadyState,

  // Events
  SseOpenEvent,
  SseMessageEvent,
  SseErrorEvent,
  SseStateChangeEvent,

  // Errors
  SseError,
  SseErrorCode,

  // Metrics
  StreamMetrics,

  // Parser
  ParsedEvent,
  SseParserOptions,

  // Hook
  UseNativeSSEOptions,
  UseNativeSSEResult,
} from 'jose-native-sse';
```

Internal building blocks are also exported for advanced use cases (custom transports, testing):

```ts
import {
  StateMachine,
  AppLifecycleManager,
  NetworkMonitor,
  SseParser,
  computeDelay,      // see Reconnect helpers
  resolvePolicy,
  parseRetryAfter,   // Retry-After header → milliseconds, or null
} from 'jose-native-sse';
```

---

## New Architecture

The library targets the React Native New Architecture (TurboModules + Codegen).

Since **React Native 0.82** the New Architecture is the only architecture, so
there is nothing to enable — the `newArchEnabled` Gradle property and the
Podfile's `:new_arch_enabled` flag are both obsolete and can be removed from
your app.

The Codegen spec is in `src/NativeNativeSse.ts`. The toolchain generates the
C++ / ObjC++ / Kotlin bridge at build time. The JS layer resolves the module
through `TurboModuleRegistry`, which falls back to the legacy `NativeModules`
registry on RN versions that still have one.

Native events use codegen's typed emitters (`onOpen`, `onChunk`, `onError`,
`onClose` in the spec): each is delivered to this module's own subscribers,
with its payload type generated from the spec, instead of being broadcast on
the global `RCTDeviceEventEmitter` and matched by name. On RN 0.76–0.81 with the
New Architecture turned off, the module falls back to the old `sse_*` events
through `NativeEventEmitter`; nothing changes for the app either way.

The native layer is a **pure transport**: it opens the HTTP connection and
forwards decoded text. Every SSE limit (`maxLineLength`, `maxEventSize`,
`maxIdLength`) is enforced by `SseParser` in JS, so those options never cross the
bridge.

---

## Architecture — thin transport

```
  iOS / Android native
  ┌──────────────────────────────────────────┐
  │  URLSession / OkHttp                     │
  │  ↓ raw UTF-8 bytes                       │
  │  onChunk(text, byteLength)               │
  │  ↓ onChunk typed TurboModule event       │
  └──────────────────────────────────────────┘
                      ↓
  JavaScript (all transports share this path)
  ┌──────────────────────────────────────────┐
  │  SseParser.ts                            │
  │  • line splitting (\r, \n, \r\n)         │
  │  • field parsing (data/event/id/retry)   │
  │  • event dispatch                        │
  │  • retry: field → reconnect interval     │
  │  • maxLineLength overflow protection     │
  └──────────────────────────────────────────┘
```

On iOS every stream shares one `URLSession` (each connection is its own
task's delegate), so streams reuse TCP connections, TLS sessions and HTTP/2.
On Android every stream shares one `OkHttpClient`. Both allow 64 concurrent
streams per host: the platform defaults (4 on iOS, 5 on Android) would leave
any further long-lived stream to the same host waiting forever.

---

## Limits and hardening

An SSE stream is input from a server, and a client that trusts it without limits
can be steered by it. Every bound below is on by default and configurable; the
defaults are meant to be generous enough that a well-behaved server never
notices them.

| Limit | Default | What it bounds |
|---|---|---|
| `maxLineLength` | 1 MB | One SSE line. A longer line is dropped **along with everything up to the next terminator**, so the tail of an over-long line is never re-read as a fresh set of fields. |
| `maxEventSize` | 4 MB | One event's accumulated `data:`. Without it, a server that never sends a blank line grows the buffer without limit. |
| `maxIdLength` | 1024 | `id:`, which is echoed back in the `Last-Event-ID` header on every reconnect. |
| `minReconnectDelayMs` | 500 | The floor on any reconnect delay, including one the server asked for via `retry:`. |
| `maxReconnectDelayMs` | 5 min | The ceiling on the same, and on a `Retry-After` header. |
| `xhrMaxBufferBytes` | 4 MB | How much the XHR fallback may accumulate in `responseText` before force-reconnecting to release it. |

Beyond the configurable limits:

- **Redirects do not carry credentials off-origin.** `Authorization`, `Cookie`,
  and `Proxy-Authorization` are stripped when a redirect changes scheme, host, or
  port, on both platforms — a server-chosen `Location` cannot harvest the token
  you set for the original host.
- **Text is decoded incrementally.** Both native layers carry a partial UTF-8
  sequence across read boundaries. Decoding each read in isolation corrupts
  non-ASCII content, which for a token stream means roughly every few KB.
- **`retry:` is validated before it is scheduled.** See
  [Server-controlled reconnect delay](#server-controlled-reconnect-delay).
- **Error messages do not reproduce URLs.** SSE endpoints routinely carry a token
  in the query string, and exception text ends up in logs and crash reports, so
  only the origin is reported.

What this does **not** do: certificate pinning, and any validation of event
payloads. Treat `event.data` as untrusted input — parse it defensively, and never
feed it to anything that evaluates code.

---

## Performance

Measured with the on-device benchmark in [`stress/bench/`](./stress/bench/README.md):
the example app in **Release** with Hermes, against an SSE server on the same
machine, so the figures are the library's own cost with no network in the way.
Simulator and emulator CPU is the host Mac's, so compare rows with each other
rather than reading them as phone battery figures.

**Realistic loads** — native transport:

| Load | Latency p50 / p99 | App CPU | Memory |
|---|---|---|---|
| 100 events/s | 1 / 2 ms (iOS) | 4–5 % | +3 MB |
| LLM tokens, 60/s | 1 / 2 ms (iOS) | 3 % | no growth |
| 10 streams × 20/s | 1 / 7 ms (iOS) | 5 % | no growth |
| Open → first event | 1 ms (iOS), 6 ms (Android) | — | — |

At these rates the JS thread stays free (event-loop lag equals the idle
baseline). Batch mode adds the batching interval (~20 ms here) to latency in
exchange for fewer renders.

**Bursts** — events sent as fast as the socket allows:

| | iOS native | iOS XHR | Android native | Android XHR |
|---|---|---|---|---|
| 256 B events | ~500 000 /s | 35 000 /s | 67 000 /s | 16 000 /s |
| 64 KB events | ~460 MB/s | 8 MB/s | 11–15 MB/s | 3.5–4.4 MB/s |
| Memory during the burst | | | +10 MB | +28 MB |

The native transport is 3–60× faster than the XHR fallback and uses less
memory: XHR keeps the whole response in `responseText` and has to reconnect
to release it. Opening and closing streams in a loop (~1 900 cycles/s on iOS)
leaves the JS heap where it started.

**JS cost per event** (`stress/bench/js/`, Node without JIT as a stand-in for
Hermes): 0.75 µs for a small event, 1.0 µs for a token event, including
parsing, metrics and dispatch to the listener.

**Size in the app:**

| | Size |
|---|---|
| JavaScript | 30 KB minified, 9 KB gzipped, 56 KB Hermes bytecode |
| iOS native | ~70 KB (Swift transport, module and generated codegen) |
| Android native | ~25 KB dex before R8, plus ~5 KB of JNI glue |
| Dependencies | none at runtime (AsyncStorage and NetInfo are optional peers) |

---

## Contributing

```sh
git clone https://github.com/EduHo/jose-native-sse.git
cd jose-native-sse
npm install

npm test          # unit tests
npm test -- --watch
npm run typecheck
npm run lint
```

### Stress suite

`stress/` drives the library against a deliberately hostile SSE server over real
sockets — split UTF-8 sequences, over-long lines, events that never terminate,
server-controlled `retry:` values. It is separate from `npm test` so the unit
suite stays a statement about intended behaviour.

```sh
npm run stress          # boots the server, runs the JS scenarios, shuts it down
npm run stress:android  # the Kotlin transport, via MockWebServer on the JVM
npm run stress:ios      # the Swift transport, built for macOS (STRESS_TSAN=1 for ThreadSanitizer)
```

The native halves matter because some defects only exist inside the transport
— the UTF-8 one, for instance, lives in the interaction between OkHttp's read
buffer and Kotlin's decoder and cannot be observed from JS. See
[stress/README.md](./stress/README.md).

### Benchmarks

```sh
bash stress/bench/js/build.sh && node --jitless stress/bench/js/pipeline.mjs   # JS cost per event
node stress/bench/run.mjs --platform ios                                        # on-device, see below
```

The on-device benchmark needs the example app built in Release with
`EXPO_PUBLIC_BENCH=1`; [stress/bench/README.md](./stress/bench/README.md) has
the steps for both platforms.

### Running the example app

`example-expo/` uses Continuous Native Generation, so its `android/` and `ios/`
folders are not committed — generate them first:

```sh
cd example-expo
npm install
npx expo prebuild --clean
npx expo run:ios      # or: npx expo run:android
```

Before opening a PR: all tests must pass, new features need tests, follow the existing code style.

---

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

- **0.4.0** validates the response `Content-Type` by default: a server that
  sends something other than `text/event-stream` now fails with
  `INVALID_CONTENT_TYPE` (opt out with `validateContentType: false`), and
  `SseErrorCode` gains that member. A native rebuild is needed for the typed
  event emitters.
- **0.3.0** is a security and correctness release with breaking changes — read
  its *Changed — breaking* section before upgrading.

---

## License

MIT © Eduardo Gonçalves

See [LICENSE](./LICENSE) for the full text.

---

<div align="center">

Made with ♥ for the React Native community

</div>
