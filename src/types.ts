// ─── V1 backward-compatible ready states ─────────────────────────────────────

export const CONNECTING = 0 as const;
export const OPEN       = 1 as const;
export const CLOSED     = 2 as const;

export type SseReadyState = typeof CONNECTING | typeof OPEN | typeof CLOSED;

// ─── V2 fine-grained connection states ───────────────────────────────────────

export const SSE_STATE = {
  /** Instance created; connect() not yet called (autoConnect: false). */
  IDLE:         'idle',
  /** HTTP request is in flight; awaiting server response headers. */
  CONNECTING:   'connecting',
  /** Streaming; receiving events. */
  OPEN:         'open',
  /**
   * No data received within staleTimeoutMs. The native connection is being
   * torn down and a reconnect will be scheduled immediately after.
   */
  STALE:        'stale',
  /** Waiting for the reconnect timer before the next attempt. */
  RECONNECTING: 'reconnecting',
  /** Paused by pause() or app backgrounding. Will resume on resume(). */
  PAUSED:       'paused',
  /** Permanently closed by close(). No further reconnects. */
  CLOSED:       'closed',
  /** All reconnect attempts exhausted. No further reconnects. */
  FAILED:       'failed',
} as const;

export type SseState = typeof SSE_STATE[keyof typeof SSE_STATE];

// ─── Structured error ─────────────────────────────────────────────────────────

export type SseErrorCode =
  | 'NETWORK_ERROR'       // TCP/DNS failure
  | 'HTTP_ERROR'          // Non-2xx HTTP status (4xx fatal except 408/429)
  | 'TIMEOUT_ERROR'       // Request / idle timeout
  | 'PARSE_ERROR'         // Malformed SSE or buffer overflow
  | 'INVALID_CONTENT_TYPE'// Response is not text/event-stream
  | 'INVALID_URL'         // URL could not be parsed
  | 'MAX_RETRIES_EXCEEDED'// Reconnect limit hit
  | 'ABORTED';            // Cancelled programmatically (pause/close)

export interface SseError {
  code: SseErrorCode;
  message: string;
  /** HTTP status for HTTP_ERROR. */
  statusCode?: number;
  /** Unix timestamp (ms) of the error. */
  timestamp: number;
  /** Whether the library will attempt to reconnect. */
  retryable: boolean;
  /**
   * Delay before the next attempt, in ms, when the server sent a
   * `Retry-After` header (after clamping to the reconnect delay bounds).
   * Useful for "try again in N seconds" UI.
   */
  retryAfterMs?: number;
}

// ─── Reconnect policies ───────────────────────────────────────────────────────

export interface FixedReconnectPolicy {
  type: 'fixed';
  /** Delay in ms between every reconnect attempt (default 3000). */
  intervalMs: number;
}

export interface ExponentialReconnectPolicy {
  type: 'exponential';
  /** Initial delay in ms (default 1000). */
  initialMs: number;
  /** Maximum delay cap in ms (default 30000). */
  maxMs: number;
  /** Backoff multiplier (default 2). */
  factor?: number;
  /**
   * Add ±20 % random jitter to each interval.
   * Prevents thundering-herd when many clients reconnect simultaneously.
   * Default: true.
   */
  jitter?: boolean;
}

export type ReconnectPolicy = FixedReconnectPolicy | ExponentialReconnectPolicy;

// ─── Batching ─────────────────────────────────────────────────────────────────

export interface BatchConfig {
  /** Enable event batching (default false). */
  enabled: boolean;
  /**
   * Maximum time in ms before a partial batch is flushed.
   * Default: 16 (one animation frame).
   */
  flushIntervalMs?: number;
  /**
   * Flush immediately when this many events accumulate before the timer fires.
   * Default: 50.
   */
  maxBatchSize?: number;
}

// ─── Metrics ──────────────────────────────────────────────────────────────────

export interface StreamMetrics {
  /** Total UTF-8 bytes received (summed from native byteLength fields). */
  bytesReceived: number;
  /** Total number of SSE events dispatched to JS handlers. */
  eventsReceived: number;
  /** Number of reconnect attempts since the stream was created. */
  reconnectCount: number;
  /** Number of times a stale/zombie connection was detected. */
  staleCount: number;
  /** Value of the most recent `id:` field received. */
  lastEventId: string;
  /** Unix timestamp (ms) of the most recent event, or null. */
  lastEventTimestamp: number | null;
  /** The most recent error, or null if no error has occurred. */
  lastError: SseError | null;
  /** Unix timestamp (ms) of the most recent sse_open, or null. */
  connectedAt: number | null;
}

// ─── Storage adapter (for Last-Event-ID persistence) ─────────────────────────

/**
 * Minimal async key-value interface for persisting the last event ID.
 *
 * Built-in implementations: `InMemoryStorageAdapter` (default) and
 * `AsyncStorageAdapter` (requires @react-native-async-storage/async-storage).
 */
export interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

// ─── Network observer (pluggable, no hard dependency) ────────────────────────

/**
 * Minimal interface for network connectivity observation.
 * Implement this to integrate any network library (e.g. @react-native-community/netinfo).
 *
 * @example
 * ```ts
 * import NetInfo from '@react-native-community/netinfo';
 *
 * const sse = new NativeSSE(url, {
 *   networkObserver: {
 *     subscribe: (cb) =>
 *       NetInfo.addEventListener((state) => cb(!!state.isConnected)),
 *   },
 * });
 * ```
 */
export interface NetworkObserver {
  /**
   * Subscribe to connectivity changes.
   * @param onStateChange called with `true` when connected, `false` when not.
   * @returns a cleanup function that removes the subscription.
   */
  subscribe(onStateChange: (isConnected: boolean) => void): () => void;
}

// ─── Connect options (V2 superset of V1) ─────────────────────────────────────

export interface SseConnectOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;

  // ── Reconnect ──────────────────────────────────────────────────────────────
  /**
   * Reconnect policy.
   * V1 compat: if `reconnectInterval` is provided instead, a fixed policy
   * is constructed from it automatically.
   */
  reconnectPolicy?: ReconnectPolicy;
  /** @deprecated V1 compat – use reconnectPolicy instead. */
  reconnectInterval?: number;
  /** Maximum reconnect attempts. -1 = infinite (default). */
  maxReconnectAttempts?: number;

  // ── Transport ──────────────────────────────────────────────────────────────
  /** Request timeout in ms. 0 = no timeout (default). */
  timeout?: number;
  /**
   * Maximum length of a single SSE line.
   *
   * A longer line triggers a PARSE_ERROR and is dropped, along with everything
   * up to the next line terminator — so the tail of an over-long line can never
   * be reinterpreted as a fresh set of SSE fields.
   *
   * Enforced in JS: the native layer is a pure transport and does no parsing.
   * Default: 1 048 576 (1 MB).
   */
  maxLineLength?: number;
  /**
   * Maximum total size of one event's accumulated `data:` payload.
   *
   * `maxLineLength` only bounds a single line, so without this a server that
   * never sends a blank line can grow the buffer without limit. Reaching the cap
   * discards the event in progress and reports a PARSE_ERROR.
   * Default: 4 194 304 (4 MB).
   */
  maxEventSize?: number;
  /**
   * Maximum length of an `id:` value; longer ids are ignored.
   *
   * The id travels back to the server in the `Last-Event-ID` request header on
   * every reconnect, so an unbounded one lets a server provoke requests that
   * proxies reject. Default: 1024.
   */
  maxIdLength?: number;

  // ── Stale detection ───────────────────────────────────────────────────────
  /**
   * If no event (open or message) is received within this many milliseconds,
   * the connection is considered stale (zombie) and a reconnect is triggered.
   * Resets on every received event. Disabled when 0 or omitted (default).
   *
   * Useful when the server may silently drop a connection without closing it
   * (e.g. NAT/proxy timeouts, iOS background HTTP keep-alive limits).
   *
   * @example 30_000  // reconnect if no data for 30 seconds
   */
  staleTimeoutMs?: number;

  // ── Network awareness ─────────────────────────────────────────────────────
  /**
   * Plug-in network observer.
   * When provided, the client will reconnect immediately (bypassing backoff)
   * when connectivity is restored while in RECONNECTING state.
   *
   * See the `NetworkObserver` interface for the expected contract.
   */
  networkObserver?: NetworkObserver;

  // ── Auto network awareness (netinfo) ─────────────────────────────────────
  /**
   * Automatically integrate with @react-native-community/netinfo (optional
   * peer dependency). When true:
   *  - Pending reconnect timers are cancelled while offline.
   *  - Reconnect happens immediately (bypassing backoff) when connectivity
   *    is restored.
   * Silently disabled if netinfo is not installed.
   * Default: false.
   *
   * Note: If `networkObserver` is also provided, it takes precedence.
   */
  networkAwareness?: boolean;

  // ── Last-Event-ID persistence ─────────────────────────────────────────────
  /**
   * Persist the last received event ID to storage so that reconnects after an
   * app restart resume from where they left off.
   * Default: false (in-memory only, lost on restart).
   */
  persistLastEventId?: boolean;
  /**
   * Storage key used to persist the last event ID.
   * Default: `sse:last-event-id:<origin><path>` — scoped to the endpoint, so
   * concurrent streams do not overwrite each other's resume position.
   */
  storageKey?: string;
  /**
   * Minimum time between Last-Event-ID writes to storage, in ms.
   *
   * The first new ID is written at once; IDs arriving within the window are
   * collapsed into one write of the newest. Pending IDs are written straight
   * away when the stream closes, pauses (including on background) or drops.
   * `0` writes every ID. Only used with `persistLastEventId`.
   *
   * After a crash the stored ID can be up to this much behind, so the server
   * may replay those events: the same at-least-once delivery SSE has anyway.
   * Default: 1000.
   */
  persistLastEventIdThrottleMs?: number;
  /**
   * Honour the server's `retry:` field as the reconnect delay.
   *
   * The value is always clamped to
   * [`minReconnectDelayMs`, `maxReconnectDelayMs`] and jittered, because it is
   * server-controlled: `retry: 0` would otherwise mean a reconnect loop with no
   * backoff at all, and a value large enough to overflow to Infinity collapses
   * to ~1ms in `setTimeout` — the same loop by the opposite route.
   *
   * Default: true.
   */
  respectServerRetry?: boolean;
  /**
   * Reject a response whose `Content-Type` is not `text/event-stream`, as the
   * SSE spec requires. The stream fails with `INVALID_CONTENT_TYPE` and does
   * not reconnect.
   *
   * Typically this catches a captive portal, login page or proxy error page
   * served with status 200. A response with no Content-Type at all is still
   * accepted. Set to false for a server that sends the wrong type and cannot
   * be fixed.
   *
   * Default: true.
   */
  validateContentType?: boolean;
  /**
   * Honour an HTTP `Retry-After` header on a retryable error response
   * (typically 429 or 503) as the delay before the next reconnect.
   *
   * Takes precedence over `retry:` and the reconnect policy for that one
   * attempt, and also holds back the immediate reconnect normally made when
   * the network comes back. Clamped to [`minReconnectDelayMs`,
   * `maxReconnectDelayMs`] and jittered upward by up to 20%, never earlier.
   *
   * Default: true.
   */
  respectRetryAfter?: boolean;
  /**
   * Floor for any reconnect delay, including one the server asked for.
   * Default: 500.
   */
  minReconnectDelayMs?: number;
  /**
   * Ceiling for any reconnect delay, including one the server asked for.
   * Default: 300 000 (5 minutes).
   */
  maxReconnectDelayMs?: number;
  /**
   * Byte ceiling for the XHR fallback transport before it force-reconnects.
   *
   * `XMLHttpRequest.responseText` keeps the entire response for the life of the
   * connection, so an SSE stream grows it without bound. Reconnecting resumes
   * from `Last-Event-ID`, so no events are lost. Ignored by the native and
   * fetch transports. Default: 4 194 304 (4 MB).
   */
  xhrMaxBufferBytes?: number;
  /**
   * Storage adapter for last-event-id persistence.
   * Default: `InMemoryStorageAdapter`.
   * Use `AsyncStorageAdapter` for cross-restart persistence (requires
   * @react-native-async-storage/async-storage).
   */
  storageAdapter?: StorageAdapter;

  // ── Transport selection ──────────────────────────────────────────────────
  /**
   * Which transport to use for the SSE connection.
   *
   * - `'auto'` (default): native TurboModule when available; otherwise
   *   streaming fetch, or XHR when the runtime has no streaming bodies.
   * - `'native'`: always use the native TurboModule (throws at runtime if absent).
   * - `'xhr'`: always use XHR — useful for Expo Go or explicit fallback testing.
   * - `'fetch'`: Fetch API + `ReadableStream.getReader()`. No `responseText`
   *   accumulation in memory, ideal for long-lived streams on RN 0.71+ / Hermes.
   *   Throws at construction if the runtime has no streaming bodies.
   */
  transport?: 'auto' | 'native' | 'xhr' | 'fetch';

  // ── Lifecycle ─────────────────────────────────────────────────────────────
  /**
   * When true (default), connect() is called automatically in the constructor.
   * Set to false to control connection timing manually.
   */
  autoConnect?: boolean;
  /**
   * Pause the stream when the app goes to the background or becomes inactive.
   * Default: false.
   *
   * @see backgroundBehavior to control what happens when the app returns to
   * the foreground.
   */
  pauseOnBackground?: boolean;
  /**
   * Controls what happens when the app goes to the background (requires
   * `pauseOnBackground: true`).
   *
   * - `'pause'` (default): stream is paused and **automatically resumed**
   *   when the app returns to the foreground.
   * - `'disconnect'`: stream is paused but **not auto-resumed** on foreground.
   *   Call `resume()` manually when ready.
   */
  backgroundBehavior?: 'pause' | 'disconnect';

  // ── Batching ──────────────────────────────────────────────────────────────
  /** Batch configuration for high-frequency streams (e.g. AI token streaming). */
  batch?: BatchConfig;

  // ── Observability callbacks ───────────────────────────────────────────────
  /**
   * Called each time a reconnect attempt is scheduled.
   * @param attempt  The 1-based attempt number.
   * @param delayMs  Milliseconds until the next connect() is fired.
   */
  onReconnectAttempt?: (attempt: number, delayMs: number) => void;
  /** Called when a reconnect attempt succeeds (connection transitions to OPEN). */
  onReconnectSuccess?: () => void;
  /** Called when a stale/zombie connection is detected before reconnecting. */
  onStale?: () => void;
  /**
   * Called when the stream enters a terminal FAILED state (max retries
   * exceeded or fatal HTTP error). No further reconnects will be attempted.
   */
  onFatalError?: (error: SseError) => void;

  /** Log reconnect/debug events to console (default: false). */
  debug?: boolean;
}

// ─── JS-layer event shapes ────────────────────────────────────────────────────

export interface SseOpenEvent {
  type: 'open';
  origin: string;
  /** HTTP status of the response that opened the stream (a 2xx). */
  statusCode: number;
  /**
   * Response headers. Names are lowercased on every transport and repeated
   * headers are joined with ", ", so look them up as `headers['x-request-id']`.
   */
  headers: Record<string, string>;
}

export interface SseStateChangeEvent {
  from: SseState;
  to: SseState;
}

export interface SseMessageEvent {
  type: string;
  data: string;
  lastEventId: string;
  origin: string;
}

/** V2 structured error (superset of V1 shape). */
// Kept as an interface (not a type alias) so consumers can still augment it.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SseErrorEvent extends SseError {
  // Inherits: code, message, statusCode?, timestamp, retryable
}

// ─── Native bridge event shapes ───────────────────────────────────────────────

export interface NativeOpenEvent {
  streamId: string;
  statusCode: number;
  headers: Record<string, string>;
}

/**
 * Raw network chunk from the native transport.
 * The native layer now sends unprocessed text so all SSE parsing lives in JS.
 */
export interface NativeChunkEvent {
  streamId: string;
  /** Raw SSE text as received from the network (may span multiple lines). */
  chunk: string;
  /** UTF-8 byte length of the chunk (counted natively for accurate metrics). */
  byteLength: number;
}

/**
 * Parsed SSE event passed to JS-layer handlers.
 * Constructed internally from SseParser output; no longer emitted by native.
 */
export interface NativeMessageEvent {
  streamId: string;
  eventType: string;
  data: string;
  id: string;
}

export interface NativeErrorEvent {
  streamId: string;
  message: string;
  statusCode?: number;
  /** Classified error code from the native layer. */
  errorCode: SseErrorCode;
  /** Fatal errors: don't reconnect (e.g. HTTP 4xx, invalid URL). */
  isFatal: boolean;
  /** Raw `Retry-After` response header, when the server sent one. */
  retryAfter?: string;
}

export interface NativeCloseEvent {
  streamId: string;
}
