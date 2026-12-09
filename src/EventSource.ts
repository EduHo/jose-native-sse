import { NativeEventEmitter, Platform } from 'react-native';
import type { EventSubscription } from 'react-native';
import { AppLifecycleManager } from './AppLifecycleManager';
import NativeNativeSse from './NativeNativeSse';
import { NetworkMonitor } from './NetworkMonitor';
import { StateMachine } from './StateMachine';
import { computeDelay, resolvePolicy } from './reconnect';
import { InMemoryStorageAdapter } from './storage';
import { LastEventIdPersister } from './LastEventIdPersister';
import { parseRetryAfter } from './retryAfter';
import { SseParser } from './SseParser';
import { CLOSED, CONNECTING, OPEN, SSE_STATE } from './types';
import type {
  BatchConfig,
  NativeChunkEvent,
  NativeCloseEvent,
  NativeErrorEvent,
  NativeMessageEvent,
  NativeOpenEvent,
  ReconnectPolicy,
  SseConnectOptions,
  SseError,
  SseErrorCode,
  SseErrorEvent,
  SseMessageEvent,
  SseOpenEvent,
  SseReadyState,
  SseState,
  SseStateChangeEvent,
  StorageAdapter,
  StreamMetrics,
} from './types';

// ─── Native module resolution ─────────────────────────────────────────────────

// `NativeNativeSse` comes from `TurboModuleRegistry.get`, which resolves through
// the TurboModule proxy and already falls back to the legacy `NativeModules`
// registry — so no architecture branching is needed here. Branching on
// `global.__turboModuleProxy` was also unreliable in bridgeless mode (RN 0.82+),
// where that global can be absent.

// Legacy-bridge event names (RN 0.76–0.81 with the New Architecture off).
// RN 0.87+ types `addListener` from this map.
type LegacyNativeSseEvents = {
  sse_open: [NativeOpenEvent];
  sse_chunk: [NativeChunkEvent];
  sse_error: [NativeErrorEvent];
  sse_close: [NativeCloseEvent];
};

// ─── Streaming-fetch capability ───────────────────────────────────────────────

/**
 * Whether `fetch` can deliver a body incrementally. Without this, a fetch
 * response can only be read with `response.text()`, which never resolves for a
 * stream that does not end — so the transport must not be selected at all.
 */
const STREAMING_FETCH_AVAILABLE: boolean = (() => {
  try {
    return (
      typeof fetch === 'function' &&
      typeof ReadableStream !== 'undefined' &&
      typeof TextDecoder !== 'undefined' &&
      typeof Response !== 'undefined' &&
      'body' in Response.prototype
    );
  } catch {
    return false;
  }
})();

// ─── Native event demultiplexer ───────────────────────────────────────────────

/**
 * Native events carry a `streamId`, so a single set of listeners can route them.
 *
 * Registering four listeners per NativeSSE instance meant every chunk was
 * delivered to every listener of every open stream, each discarding it after a
 * string compare — O(streams) work per chunk. This keeps it O(1).
 */
interface NativeStreamHandlers {
  open: (e: NativeOpenEvent) => void;
  chunk: (e: NativeChunkEvent) => void;
  error: (e: NativeErrorEvent) => void;
  close: (e: NativeCloseEvent) => void;
}

const streamRegistry = new Map<string, NativeStreamHandlers>();
let nativeSubscriptions: EventSubscription[] = [];
let legacyEmitter: NativeEventEmitter<LegacyNativeSseEvents> | null = null;

const routeOpen  = (e: NativeOpenEvent)  => streamRegistry.get(e.streamId)?.open(e);
const routeChunk = (e: NativeChunkEvent) => streamRegistry.get(e.streamId)?.chunk(e);
const routeError = (e: NativeErrorEvent) => streamRegistry.get(e.streamId)?.error(e);
const routeClose = (e: NativeCloseEvent) => streamRegistry.get(e.streamId)?.close(e);

function ensureNativeWiring(): void {
  const mod = NativeNativeSse;
  if (!mod || nativeSubscriptions.length > 0) return;

  // New Architecture: the module's own typed emitters (codegen `EventEmitter`
  // members). On the legacy bridge the module object has no such members.
  if (typeof mod.onOpen === 'function') {
    nativeSubscriptions = [
      mod.onOpen(routeOpen),
      mod.onChunk(routeChunk),
      // The spec types errorCode as string; native only sends SseErrorCode values.
      mod.onError((e) => routeError(e as NativeErrorEvent)),
      mod.onClose(routeClose),
    ];
    return;
  }

  legacyEmitter ??= new NativeEventEmitter<LegacyNativeSseEvents>(mod);
  nativeSubscriptions = [
    legacyEmitter.addListener('sse_open', routeOpen),
    legacyEmitter.addListener('sse_chunk', routeChunk),
    legacyEmitter.addListener('sse_error', routeError),
    legacyEmitter.addListener('sse_close', routeClose),
  ];
}

function registerStream(streamId: string, handlers: NativeStreamHandlers): void {
  ensureNativeWiring();
  streamRegistry.set(streamId, handlers);
}

function unregisterStream(streamId: string): void {
  streamRegistry.delete(streamId);
  // The shared listeners exist only while something is routing through them.
  // Reconnects register the new id before releasing the old one, so this does
  // not churn on every reconnect.
  if (streamRegistry.size === 0) {
    for (const sub of nativeSubscriptions) sub.remove();
    nativeSubscriptions = [];
  }
}

/** Test seam: drop the shared listeners and every routing entry. */
export function __resetNativeWiring(): void {
  for (const sub of nativeSubscriptions) sub.remove();
  nativeSubscriptions = [];
  streamRegistry.clear();
}

/**
 * A URL reduced to what is safe to put in an error message. SSE endpoints often
 * carry credentials in the query string, so never reproduce one verbatim.
 */
function safeUrlLabel(url: unknown): string {
  if (typeof url !== 'string') return `type ${typeof url}`;
  try {
    return new URL(url).origin;
  } catch {
    // Unparseable: report only its shape, never its contents.
    return `${url.length} chars, no parseable origin`;
  }
}

/** Default Last-Event-ID storage key, scoped to the stream's own endpoint. */
function defaultStorageKey(url: string): string {
  try {
    const u = new URL(url);
    return `sse:last-event-id:${u.origin}${u.pathname}`;
  } catch {
    return 'sse:last-event-id';
  }
}

/**
 * Whether an HTTP status means "do not retry".
 *
 * 204 is the SSE spec's way to tell a client to stop. Client errors are
 * permanent — except 408 (Request Timeout) and 429 (Too Many
 * Requests), which ask the client to come back later. Everything else,
 * including 5xx during a deploy or an overloaded proxy, is transient.
 *
 * Decided here rather than trusted from the transport, so the native, fetch
 * and XHR paths cannot disagree about whether a 503 ends the stream.
 */
export function isFatalHttpStatus(status: number): boolean {
  // 204 No Content is the SSE spec's "stop reconnecting" signal.
  if (status === 204) return true;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Lowercase every header name and merge duplicates with ", " (RFC 9110
 * §5.3), so the open event looks the same whichever transport produced it:
 * iOS canonicalises names, OkHttp keeps the wire casing, fetch lowercases.
 */
export function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    out[key] = key in out ? `${out[key]}, ${v}` : v;
  }
  return out;
}

/** Parse `XMLHttpRequest.getAllResponseHeaders()` (CRLF-separated `name: value`). */
function parseRawHeaders(raw: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const line of raw.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    out[key] = key in out ? `${out[key]}, ${value}` : value;
  }
  return out;
}

/** Case-insensitive header lookup: OkHttp keeps the wire casing (lowercase on HTTP/2). */
function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === wanted) return headers[k];
  }
  return undefined;
}

/**
 * Whether a Content-Type names an event stream. Parameters such as
 * `; charset=utf-8` are allowed; an absent header is accepted, since a missing
 * header is a server omission, not a different kind of response.
 */
export function isEventStreamContentType(value: string | undefined | null): boolean {
  if (value == null || value.trim() === '') return true;
  const [mediaType = ''] = value.split(';');
  return mediaType.trim().toLowerCase() === 'text/event-stream';
}

// ─── Stream ID generator ─────────────────────────────────────────────────────

let _counter = 0;
function nextStreamId(): string {
  return `sse_${Platform.OS}_${Date.now()}_${++_counter}`;
}

// ─── Event Batcher ───────────────────────────────────────────────────────────

class EventBatcher {
  private queue: SseMessageEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly cfg: Required<BatchConfig>;
  private readonly flush: (events: SseMessageEvent[]) => void;

  constructor(cfg: BatchConfig, flush: (events: SseMessageEvent[]) => void) {
    this.cfg = {
      enabled:         cfg.enabled,
      flushIntervalMs: cfg.flushIntervalMs ?? 16,
      maxBatchSize:    cfg.maxBatchSize    ?? 50,
    };
    this.flush = flush;
  }

  push(event: SseMessageEvent): void {
    this.queue.push(event);
    if (this.queue.length >= this.cfg.maxBatchSize) {
      this.doFlush();
    } else if (this.timer === null) {
      this.timer = setTimeout(() => this.doFlush(), this.cfg.flushIntervalMs);
    }
  }

  doFlush(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.queue.length > 0) {
      this.flush(this.queue.splice(0));
    }
  }

  clear(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.queue = [];
  }
}

// ─── Handler types ────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = (event: any) => void;
type BatchHandler = (events: SseMessageEvent[]) => void;

// ─── NativeSSE ────────────────────────────────────────────────────────────────

/**
 * NativeSSE V2 – production-grade mobile SSE client.
 *
 * **Transport selection (automatic):**
 * - TurboModule / native bridge (URLSession on iOS, OkHttp on Android) when the
 *   native module is available — dev builds, EAS Build, bare workflow.
 * - XHR fallback when the native module is absent (Expo Go) — same API, same
 *   reconnect logic, slightly higher memory usage on long-lived connections.
 *
 * Backward-compatible with V1: all V1 constructor options, event handlers,
 * `readyState` constants, and `addEventListener/removeEventListener/close()`
 * continue to work unchanged.
 */
export class NativeSSE {
  // Static ready-state constants (browser EventSource compat).
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN       = OPEN;
  static readonly CLOSED     = CLOSED;

  readonly CONNECTING = CONNECTING;
  readonly OPEN       = OPEN;
  readonly CLOSED     = CLOSED;

  // ── Configuration ───────────────────────────────────────────────────────────
  private readonly _url: string;
  private readonly _opts: SseConnectOptions;
  private readonly _policy: ReconnectPolicy;
  private readonly _maxAttempts: number;
  private readonly _batcher: EventBatcher | null;
  private readonly _staleTimeoutMs: number;
  /** True when the native module is unavailable (Expo Go, unlinked). */
  private readonly _useFallback: boolean;
  /** Which fallback transport to use when _useFallback is true. */
  private readonly _fallbackType: 'xhr' | 'fetch';

  // ── Connection state ────────────────────────────────────────────────────────
  private readonly _sm: StateMachine;
  private readonly _appLifecycle: AppLifecycleManager | null;
  private readonly _networkMonitor: NetworkMonitor;
  private _streamId: string = '';
  private _lastEventId = '';
  private _reconnectAttempts = 0;
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _staleTimer: ReturnType<typeof setTimeout> | null = null;
  private _networkBlocked = false;
  // Reconnect interval sent by the server via `retry:` field.
  // Overrides the configured policy for all subsequent reconnects.
  private _serverRetryMs: number | null = null;
  // Earliest time (epoch ms) a reconnect may start, set from an HTTP
  // `Retry-After` header. Network-restore reconnects honour it too.
  private _notBefore = 0;

  // ── Fallback transport state ─────────────────────────────────────────────────
  private _xhr: XMLHttpRequest | null = null;
  private _fetchController: AbortController | null = null;
  private _parser: SseParser | null = null;

  // ── Storage (Last-Event-ID persistence) ─────────────────────────────────────
  private readonly _storageAdapter: StorageAdapter;
  private readonly _storageKey: string;
  private _storageLoaded = false;
  private readonly _persister: LastEventIdPersister | null;

  // ── Metrics ─────────────────────────────────────────────────────────────────
  private _metrics: StreamMetrics = {
    bytesReceived:      0,
    eventsReceived:     0,
    reconnectCount:     0,
    staleCount:         0,
    lastEventId:        '',
    lastEventTimestamp: null,
    lastError:          null,
    connectedAt:        null,
  };

  // ── Event handlers ──────────────────────────────────────────────────────────
  onopen:        ((event: SseOpenEvent)        => void) | null = null;
  onmessage:     ((event: SseMessageEvent)     => void) | null = null;
  onerror:       ((error: SseErrorEvent)       => void) | null = null;
  onstatechange: ((event: SseStateChangeEvent) => void) | null = null;
  /** Batch handler: called with an array of events when batch mode is active. */
  onbatch:       BatchHandler | null = null;

  private _handlers: Record<string, AnyHandler[]> = {};

  // ── Constructor ─────────────────────────────────────────────────────────────

  constructor(url: string, options: SseConnectOptions = {}) {
    // Validate URL early — mirrors browser EventSource SyntaxError behaviour.
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new TypeError(`Unsupported protocol "${parsed.protocol}"`);
      }
    } catch {
      // Only the scheme and host: SSE URLs routinely carry a token in the query
      // string, and exception messages end up in logs and crash reports.
      throw new TypeError(
        `[NativeSSE] Invalid URL (${safeUrlLabel(url)}). ` +
          'Must be an absolute URL with http:// or https://.',
      );
    }

    const t = options.transport ?? 'auto';
    if (t === 'native') {
      if (!NativeNativeSse) {
        throw new Error(
          '[NativeSSE] transport: "native" was specified but the native module is not available. ' +
          'Use transport: "auto", "fetch", or "xhr" for Expo Go and unlinked builds.',
        );
      }
      this._useFallback  = false;
      this._fallbackType = 'xhr'; // unused
    } else if (t === 'xhr') {
      this._useFallback  = true;
      this._fallbackType = 'xhr';
    } else if (t === 'fetch') {
      if (!STREAMING_FETCH_AVAILABLE) {
        throw new Error(
          '[NativeSSE] transport: "fetch" requires streaming response bodies ' +
          '(ReadableStream), which this runtime does not provide. Without them a ' +
          'fetch response can only be read after the stream ends, so no event would ' +
          'ever be delivered. Use transport: "auto" or "xhr".',
        );
      }
      this._useFallback  = true;
      this._fallbackType = 'fetch';
    } else {
      // 'auto': native first. Otherwise prefer streaming fetch — the XHR path
      // has to keep the whole response in `responseText` for the life of the
      // connection, so it grows without bound on a long-lived stream.
      this._useFallback  = !NativeNativeSse;
      this._fallbackType = STREAMING_FETCH_AVAILABLE ? 'fetch' : 'xhr';
    }

    if (this._useFallback && options.debug) {
      console.warn(
        `[NativeSSE] Native module not available — using ${this._fallbackType.toUpperCase()} fallback transport.\n` +
          'Performance is reduced compared to native. To use the native transport,\n' +
          'run a development build: npx expo run:ios / npx expo run:android.',
      );
    }

    this._url            = url;
    this._opts           = options;
    this._policy         = resolvePolicy(options);
    this._maxAttempts    = options.maxReconnectAttempts ?? -1;
    this._staleTimeoutMs = options.staleTimeoutMs ?? 0;
    this._batcher        = options.batch?.enabled
      ? new EventBatcher(options.batch, (evts) => this._deliverBatch(evts))
      : null;
    this._storageAdapter = options.storageAdapter ?? new InMemoryStorageAdapter();
    // Scoped to the endpoint: a single shared key made concurrent streams
    // overwrite each other's resume position.
    this._storageKey     = options.storageKey ?? defaultStorageKey(url);
    this._persister      = options.persistLastEventId
      ? new LastEventIdPersister(
          this._storageAdapter,
          this._storageKey,
          options.persistLastEventIdThrottleMs ?? 1000,
        )
      : null;

    this._sm = new StateMachine(SSE_STATE.IDLE);

    this._appLifecycle = options.pauseOnBackground
      ? new AppLifecycleManager(
          () => this.pause(),
          () => { if (options.backgroundBehavior !== 'disconnect') this.resume(); },
        )
      : null;
    this._appLifecycle?.start();

    this._networkMonitor = new NetworkMonitor(this._handleNetworkChange);
    this._networkMonitor.start(options.networkObserver, options.networkAwareness);

    if (options.autoConnect !== false) {
      this.connect();
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  get url(): string       { return this._url; }
  get state(): SseState   { return this._sm.state; }

  /** True when running with the XHR fallback (native module unavailable). */
  get usingFallback(): boolean { return this._useFallback; }

  /** V1-compatible ready state (0 | 1 | 2). */
  get readyState(): SseReadyState {
    switch (this._sm.state) {
      case SSE_STATE.OPEN:               return OPEN;
      case SSE_STATE.CLOSED:
      case SSE_STATE.FAILED:             return CLOSED;
      default:                           return CONNECTING;
    }
  }

  /** Snapshot of current stream metrics. */
  getMetrics(): StreamMetrics {
    return { ...this._metrics };
  }

  connect(): void {
    const s = this._sm.state;
    if (s === SSE_STATE.CLOSED || s === SSE_STATE.FAILED) return;
    if (s === SSE_STATE.CONNECTING || s === SSE_STATE.OPEN) return;
    this._doConnect();
  }

  close(): void {
    const prev = this._sm.state;
    // Idempotent: a second close() must not re-run teardown or re-emit a
    // stateChange for a stream that is already gone.
    if (prev === SSE_STATE.CLOSED) return;
    this._transition(SSE_STATE.CLOSED);
    this._cleanup(/* removeAll */ true);
    if (prev !== SSE_STATE.IDLE && !this._useFallback) {
      NativeNativeSse?.disconnect(this._streamId);
    }
  }

  pause(): void {
    const s = this._sm.state;
    if (
      s === SSE_STATE.CLOSED  ||
      s === SSE_STATE.FAILED  ||
      s === SSE_STATE.PAUSED  ||
      s === SSE_STATE.IDLE
    ) return;

    this._transition(SSE_STATE.PAUSED);
    this._cleanup();
    if (!this._useFallback) NativeNativeSse?.disconnect(this._streamId);
    this._batcher?.clear();
  }

  resume(): void {
    if (this._sm.state !== SSE_STATE.PAUSED) return;
    this._doConnect();
  }

  /**
   * Force an immediate reconnect from any non-terminal state, bypassing the
   * reconnect policy entirely (no backoff delay).
   *
   * Unlike automatic reconnects, this does NOT increment the reconnect attempt
   * counter and does NOT reset `maxReconnectAttempts` tracking — it is treated
   * as a fresh user-initiated connection.
   *
   * Common use cases:
   *  - Auth token refreshed: update headers externally then call `reconnect()`
   *    to pick them up on the next request.
   *  - "Retry" button in UI after a fatal error.
   *
   * No-op when state is `closed` or `failed`.
   */
  reconnect(): void {
    const s = this._sm.state;
    if (s === SSE_STATE.CLOSED || s === SSE_STATE.FAILED) return;

    // Tear down the current connection without permanently closing the stream.
    this._cleanup();
    if (s !== SSE_STATE.IDLE && !this._useFallback) {
      NativeNativeSse?.disconnect(this._streamId);
    }

    // User-initiated — reset the backoff counter so the next auto-reconnect
    // after a future error starts from attempt 1 again.
    this._reconnectAttempts = 0;
    // An explicit reconnect is the caller overriding any Retry-After wait.
    this._notBefore = 0;

    this._doConnect();
  }

  addEventListener(type: string, listener: AnyHandler): void {
    const handlers = this._handlers[type] ?? (this._handlers[type] = []);
    if (!handlers.includes(listener)) handlers.push(listener);
  }

  removeEventListener(type: string, listener: AnyHandler): void {
    const handlers = this._handlers[type];
    if (!handlers) return;
    this._handlers[type] = handlers.filter((l) => l !== listener);
  }

  // ── Internal event handlers (shared by native + fallback transports) ─────────

  private _onOpen = (raw: NativeOpenEvent): void => {
    if (raw.streamId !== this._streamId) return;

    // Both checks live here, not in each transport, so native, fetch and XHR —
    // and native builds that predate them — all behave the same.

    // SSE spec: 204 No Content is how a server tells clients to stop
    // reconnecting. Treating it as an open stream meant an empty body, a
    // close, and a reconnect loop against a server asking for the opposite.
    if (raw.statusCode === 204) {
      this._onError({
        streamId:   raw.streamId,
        message:    'HTTP 204 No Content — server asked the client to stop reconnecting',
        statusCode: 204,
        errorCode:  'HTTP_ERROR',
        isFatal:    true,
      });
      return;
    }

    // SSE spec: a response that is not text/event-stream fails the connection.
    // In practice this is a captive portal, login page or proxy error served
    // with 200 — parsing its HTML as events would deliver garbage silently.
    const contentType = headerValue(raw.headers, 'Content-Type');
    if (this._opts.validateContentType !== false && !isEventStreamContentType(contentType)) {
      this._onError({
        streamId:   raw.streamId,
        message:    `Unexpected Content-Type "${contentType}" (expected text/event-stream)`,
        statusCode: raw.statusCode,
        errorCode:  'INVALID_CONTENT_TYPE',
        isFatal:    true,
      });
      return;
    }

    this._transition(SSE_STATE.OPEN);
    this._notBefore = 0;
    const wasReconnect = this._reconnectAttempts > 0;
    this._reconnectAttempts = 0;
    this._metrics.connectedAt = Date.now();
    this._resetStaleTimer();
    if (wasReconnect) this._opts.onReconnectSuccess?.();

    const evt: SseOpenEvent = {
      type:       'open',
      origin:     this._url,
      statusCode: raw.statusCode,
      headers:    normalizeHeaders(raw.headers),
    };
    this.onopen?.(evt);
    this._dispatch('open', evt);
  };

  /** Called by SseParser for all transports (native, XHR, Fetch). */
  private _onMessage = (raw: NativeMessageEvent): void => {
    if (raw.streamId !== this._streamId) return;

    if (raw.id) {
      this._lastEventId         = raw.id;
      this._metrics.lastEventId = raw.id;
      this._persister?.set(raw.id);
    }

    this._metrics.eventsReceived    += 1;
    this._metrics.lastEventTimestamp = Date.now();

    const evt: SseMessageEvent = {
      type:        raw.eventType || 'message',
      data:        raw.data,
      lastEventId: this._lastEventId,
      origin:      this._url,
    };

    if (this._batcher) {
      this._batcher.push(evt);
    } else {
      this._deliverSingle(evt);
    }
  };

  /** Called by the native transport for each raw SSE chunk received. */
  private _onChunk = (raw: NativeChunkEvent): void => {
    if (raw.streamId !== this._streamId) return;
    this._metrics.bytesReceived += raw.byteLength;
    this._resetStaleTimer();
    this._parser?.feed(raw.chunk);
  };

  private _onError = (raw: NativeErrorEvent): void => {
    if (raw.streamId !== this._streamId) return;
    // A callback still in flight when the stream reached a terminal state must
    // not report, reconnect, or transition — CLOSED and FAILED are final.
    const prev = this._sm.state;
    if (prev === SSE_STATE.CLOSED || prev === SSE_STATE.FAILED) return;

    // Native builds before 0.4 flagged every non-2xx response as fatal, so a
    // 503 during a deploy ended the stream for good. Classify from the status.
    if (raw.errorCode === 'HTTP_ERROR' && raw.statusCode !== undefined) {
      raw = { ...raw, isFatal: isFatalHttpStatus(raw.statusCode) };
    }

    const retryAfterMs = raw.isFatal ? null : this._acceptRetryAfter(raw.retryAfter);

    const err = this._buildError(raw);
    if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
    this._metrics.lastError = err;

    this.onerror?.(err);
    this._dispatch('error', err);

    // The parser has already dropped the offending line and resynchronised on
    // the next line terminator, so the stream is still good. Reconnecting here
    // used to leave the old connection streaming in the background, and would
    // loop if the server resent the same oversized event after Last-Event-ID.
    if (raw.errorCode === 'PARSE_ERROR') return;

    const s = this._sm.state;
    if (raw.isFatal) {
      this._transition(SSE_STATE.FAILED);
      // A fatal error raised from a successful response (204, wrong
      // Content-Type) leaves the socket open; close it.
      this._releaseTransport();
      this._cleanup(true);
      this._opts.onFatalError?.(err);
    } else if (s !== SSE_STATE.PAUSED) {
      this._scheduleReconnect(retryAfterMs);
    }
  };

  private _onClose = (raw: NativeCloseEvent): void => {
    if (raw.streamId !== this._streamId) return;
    const s = this._sm.state;
    if (
      s === SSE_STATE.CLOSED ||
      s === SSE_STATE.FAILED ||
      s === SSE_STATE.PAUSED
    ) return;
    this._scheduleReconnect();
  };

  // ── Native transport listeners ───────────────────────────────────────────────

  private _attachNativeListeners(): void {
    if (!NativeNativeSse) return;
    registerStream(this._streamId, {
      open: this._onOpen,
      chunk: this._onChunk,
      error: this._onError,
      close: this._onClose,
    });
  }

  // ── XHR fallback transport ───────────────────────────────────────────────────

  private _doConnectFetch(): void {
    if (this._sm.state !== SSE_STATE.CONNECTING) return;

    const sid = this._streamId;

    const headers: Record<string, string> = {
      Accept:          'text/event-stream',
      'Cache-Control': 'no-cache',
      ...this._opts.headers,
    };
    if (this._lastEventId) headers['Last-Event-ID'] = this._lastEventId;

    // Create a fresh parser for this connection attempt.
    this._parser = new SseParser({
      maxLineLength: this._opts.maxLineLength ?? 1_048_576,
      maxEventSize: this._opts.maxEventSize,
      maxIdLength: this._opts.maxIdLength,
      onEvent: (parsed) => {
        this._onMessage({
          streamId:  sid,
          eventType: parsed.type,
          data:      parsed.data,
          id:        parsed.id ?? '',
        });
      },
      onRetry: (ms) => { this._serverRetryMs = this._acceptServerRetry(ms); },
      onParseError: (reason) => {
        this._onError({
          streamId:  sid,
          message:   reason,
          errorCode: 'PARSE_ERROR',
          isFatal:   false,
        });
      },
    });

    const xhr = new XMLHttpRequest();
    this._xhr = xhr;
    let prevLength = 0;

    xhr.open(this._opts.method ?? 'GET', this._url, /* async */ true);
    for (const [k, v] of Object.entries(headers)) {
      xhr.setRequestHeader(k, v);
    }
    if (this._opts.timeout) xhr.timeout = this._opts.timeout;

    xhr.onreadystatechange = () => {
      // HEADERS_RECEIVED
      if (xhr.readyState === 2) {
        if (xhr.status >= 200 && xhr.status < 300) {
          const respHeaders = parseRawHeaders(xhr.getAllResponseHeaders?.());
          // Content-Type validation must not hinge on the bulk accessor.
          if (!('content-type' in respHeaders)) {
            const ct = xhr.getResponseHeader?.('Content-Type');
            if (ct) respHeaders['content-type'] = ct;
          }
          this._onOpen({ streamId: sid, statusCode: xhr.status, headers: respHeaders });
          if (sid !== this._streamId || this._sm.state !== SSE_STATE.OPEN) return;
        } else {
          const isFatal = isFatalHttpStatus(xhr.status);
          this._onError({
            retryAfter: xhr.getResponseHeader('Retry-After') ?? undefined,
            streamId:  sid,
            message:   `HTTP error ${xhr.status}`,
            statusCode: xhr.status,
            errorCode: 'HTTP_ERROR',
            isFatal,
          });
          xhr.abort();
        }
      }
    };

    const xhrMaxBuffer = this._opts.xhrMaxBufferBytes ?? 4_194_304;

    xhr.onprogress = () => {
      const chunk = xhr.responseText.slice(prevLength);
      prevLength = xhr.responseText.length;
      if (chunk && sid === this._streamId) {
        this._metrics.bytesReceived += chunk.length;
        this._resetStaleTimer();
        this._parser?.feed(chunk);
      }

      // `responseText` never shrinks, so a long-lived stream would grow it until
      // the process runs out of memory. Reconnecting drops the buffer and
      // resumes from Last-Event-ID.
      if (prevLength >= xhrMaxBuffer && sid === this._streamId) {
        if (this._opts.debug) {
          console.log(
            `[NativeSSE] XHR buffer reached ${prevLength} bytes — ` +
              'reconnecting to release it (resumes from Last-Event-ID).',
          );
        }
        xhr.abort();
        this._xhr = null;
        this._parser?.reset();
        this._scheduleReconnect();
      }
    };

    xhr.onerror = () => {
      this._onError({ streamId: sid, message: 'Network request failed', errorCode: 'NETWORK_ERROR', isFatal: false });
    };

    xhr.ontimeout = () => {
      this._onError({ streamId: sid, message: 'Request timed out', errorCode: 'TIMEOUT_ERROR', isFatal: false });
    };

    xhr.onload = () => {
      if (sid !== this._streamId) return;
      this._parser?.flush();
      this._onClose({ streamId: sid });
    };

    xhr.send(this._opts.body ?? null);
  }

  // ── Fetch API fallback transport ─────────────────────────────────────────────

  private _doConnectFetchApi(): void {
    if (this._sm.state !== SSE_STATE.CONNECTING) return;

    const sid = this._streamId;
    const controller = new AbortController();
    this._fetchController = controller;

    const headers: Record<string, string> = {
      Accept:          'text/event-stream',
      'Cache-Control': 'no-cache',
      ...this._opts.headers,
    };
    if (this._lastEventId) headers['Last-Event-ID'] = this._lastEventId;

    this._parser = new SseParser({
      maxLineLength: this._opts.maxLineLength ?? 1_048_576,
      maxEventSize: this._opts.maxEventSize,
      maxIdLength: this._opts.maxIdLength,
      onEvent: (parsed) => {
        this._onMessage({
          streamId:  sid,
          eventType: parsed.type,
          data:      parsed.data,
          id:        parsed.id ?? '',
        });
      },
      onRetry: (ms) => { this._serverRetryMs = this._acceptServerRetry(ms); },
      onParseError: (reason) => {
        this._onError({
          streamId:  sid,
          message:   reason,
          errorCode: 'PARSE_ERROR',
          isFatal:   false,
        });
      },
    });

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    if (this._opts.timeout) {
      timeoutId = setTimeout(() => {
        timeoutId = null;
        if (sid !== this._streamId || controller.signal.aborted) return;
        controller.abort();
        this._onError({
          streamId:  sid,
          message:   'Request timed out',
          errorCode: 'TIMEOUT_ERROR',
          isFatal:   false,
        });
      }, this._opts.timeout);
    }

    const fetchInit: RequestInit = {
      method:  this._opts.method ?? 'GET',
      headers,
      signal:  controller.signal,
    };
    if (this._opts.body) fetchInit.body = this._opts.body;

    fetch(this._url, fetchInit)
      .then(async (response) => {
        if (timeoutId !== null) { clearTimeout(timeoutId); timeoutId = null; }
        if (sid !== this._streamId || controller.signal.aborted) return;

        if (response.status < 200 || response.status >= 300) {
          const isFatal = isFatalHttpStatus(response.status);
          this._onError({
            retryAfter: response.headers?.get('Retry-After') ?? undefined,
            streamId:   sid,
            message:    `HTTP error ${response.status}`,
            statusCode: response.status,
            errorCode:  'HTTP_ERROR',
            isFatal,
          });
          return;
        }

        const respHeaders: Record<string, string> = {};
        if (typeof response.headers?.forEach === 'function') {
          // Fetch already lowercases names and merges duplicates.
          response.headers.forEach((value, key) => { respHeaders[key] = value; });
        } else {
          const ct = response.headers?.get?.('Content-Type');
          if (ct) respHeaders['content-type'] = ct;
        }
        this._onOpen({
          streamId: sid,
          statusCode: response.status,
          headers: respHeaders,
        });
        // Rejected by _onOpen (204 / wrong Content-Type): don't read the body.
        if (controller.signal.aborted || this._sm.state !== SSE_STATE.OPEN) return;

        // Without a readable body the only option would be `response.text()`,
        // which never resolves for a stream that does not end — so report it
        // rather than hanging in silence.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (!response.body || typeof (response.body as any).getReader !== 'function') {
          this._onError({
            streamId:  sid,
            message:
              'Fetch transport returned a non-streaming body; ' +
              'use transport: "xhr" on this runtime.',
            errorCode: 'NETWORK_ERROR',
            isFatal:   true,
          });
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        try {
           
          while (true) {
            const { done, value } = await reader.read();
            if (sid !== this._streamId || controller.signal.aborted) break;
            if (done) {
              this._parser?.flush();
              this._onClose({ streamId: sid });
              break;
            }
            this._metrics.bytesReceived += value.byteLength;
            this._resetStaleTimer();
            this._parser?.feed(decoder.decode(value, { stream: true }));
          }
        } catch (err) {
          if (sid !== this._streamId || controller.signal.aborted) return;
          this._onError({
            streamId:  sid,
            message:   err instanceof Error ? err.message : 'Stream read error',
            errorCode: 'NETWORK_ERROR',
            isFatal:   false,
          });
        } finally {
          reader.releaseLock();
          // Null the controller ref if this stream is still the active one,
          // so it can be garbage-collected after natural completion.
          if (this._fetchController === controller) this._fetchController = null;
        }
      })
      .catch((err: Error) => {
        if (timeoutId !== null) { clearTimeout(timeoutId); timeoutId = null; }
        if (sid !== this._streamId || controller.signal.aborted) return;
        this._onError({
          streamId:  sid,
          message:   err.message ?? 'Network request failed',
          errorCode: 'NETWORK_ERROR',
          isFatal:   false,
        });
      });
  }

  // ── Internal connect / reconnect ────────────────────────────────────────────

  private _doConnect(): void {
    const previousStreamId = this._streamId;
    this._streamId = nextStreamId();
    this._transition(SSE_STATE.CONNECTING);

    if (!this._useFallback) {
      // Move this stream's routing entry to the new id, adding before removing
      // so the shared listeners are never torn down mid-reconnect.
      this._attachNativeListeners();
      if (previousStreamId) unregisterStream(previousStreamId);
    }

    const start = (): void => {
      if (this._sm.state !== SSE_STATE.CONNECTING) return;
      if (!this._useFallback) {
        this._connectNative();
      } else if (this._fallbackType === 'fetch') {
        this._doConnectFetchApi();
      } else {
        this._doConnectFetch();
      }
    };

    if (this._opts.persistLastEventId && !this._storageLoaded) {
      this._storageAdapter
        .getItem(this._storageKey)
        .then((stored) => {
          this._storageLoaded = true;
          if (stored && !this._lastEventId) {
            this._lastEventId         = stored;
            this._metrics.lastEventId = stored;
          }
          start();
        })
        .catch(() => { this._storageLoaded = true; start(); });
    } else {
      start();
    }
  }

  private _connectNative(): void {
    if (this._sm.state !== SSE_STATE.CONNECTING) return;

    // Only reachable when `_useFallback` is false, which implies the native
    // module resolved. The local binding narrows the nullable spec type.
    const native = NativeNativeSse;
    if (native == null) return;

    const sid = this._streamId;

    const headers: Record<string, string> = {
      Accept:          'text/event-stream',
      'Cache-Control': 'no-cache',
      ...this._opts.headers,
    };
    if (this._lastEventId) headers['Last-Event-ID'] = this._lastEventId;

    // Create a fresh parser for this native connection attempt.
    this._parser = new SseParser({
      maxLineLength: this._opts.maxLineLength ?? 1_048_576,
      maxEventSize: this._opts.maxEventSize,
      maxIdLength: this._opts.maxIdLength,
      onEvent: (parsed) => {
        this._onMessage({
          streamId:  sid,
          eventType: parsed.type,
          data:      parsed.data,
          id:        parsed.id ?? '',
        });
      },
      onRetry: (ms) => { this._serverRetryMs = this._acceptServerRetry(ms); },
      onParseError: (reason) => {
        this._onError({
          streamId:  sid,
          message:   reason,
          errorCode: 'PARSE_ERROR',
          isFatal:   false,
        });
      },
    });

    native.connect(this._streamId, this._url, {
      method:        this._opts.method        ?? 'GET',
      headers,
      body:          this._opts.body          ?? '',
      lastEventId:   this._lastEventId,
      timeout:       this._opts.timeout       ?? 0,
    });
  }

  /**
   * Clamp a server-provided `retry:` value into something safe to schedule.
   * Returns null when the value must be ignored entirely.
   */
  private _acceptServerRetry(ms: number): number | null {
    if (this._opts.respectServerRetry === false) return null;
    if (!Number.isFinite(ms) || ms < 0) return null;

    const clamped = this._clampDelay(ms);

    if (clamped !== ms && this._opts.debug) {
      console.log(
        `[NativeSSE] Server asked for retry: ${ms}ms — clamped to ${clamped}ms.`,
      );
    }
    return clamped;
  }

  /** Clamp a server-chosen delay into [minReconnectDelayMs, maxReconnectDelayMs]. */
  private _clampDelay(ms: number): number {
    const floor = this._opts.minReconnectDelayMs ?? 500;
    const ceil  = this._opts.maxReconnectDelayMs ?? 300_000;
    return Math.min(Math.max(ms, floor), Math.max(floor, ceil));
  }

  /**
   * Turn an HTTP `Retry-After` header into a reconnect delay, or null to fall
   * back to `retry:` / the reconnect policy.
   */
  private _acceptRetryAfter(header: string | undefined): number | null {
    if (this._opts.respectRetryAfter === false) return null;
    const ms = parseRetryAfter(header);
    if (ms === null) return null;
    const clamped = this._clampDelay(ms);
    if (clamped !== ms && this._opts.debug) {
      console.log(
        `[NativeSSE] Server sent Retry-After: ${header} (${ms}ms) — clamped to ${clamped}ms.`,
      );
    }
    return clamped;
  }

  /**
   * @param retryAfterMs  Delay the server asked for via `Retry-After`, already
   *                      clamped. Takes precedence over `retry:` and the policy
   *                      for this one reconnect.
   */
  private _scheduleReconnect(retryAfterMs: number | null = null): void {
    // A dropped connection is the likeliest moment for the app to be killed
    // next; don't leave the resume position sitting in the throttle window.
    this._persister?.flush();
    const s = this._sm.state;
    if (
      s === SSE_STATE.CLOSED ||
      s === SSE_STATE.FAILED ||
      s === SSE_STATE.PAUSED
    ) return;

    // Some errors arrive while the connection is still up — a PARSE_ERROR is
    // reported mid-stream. Without this the old socket kept streaming into a
    // routing entry nobody reads until the server happened to close it.
    this._releaseTransport();

    if (this._maxAttempts !== -1 && this._reconnectAttempts >= this._maxAttempts) {
      this._transition(SSE_STATE.FAILED);
      this._cleanup(true);
      const err = this._makeError('MAX_RETRIES_EXCEEDED', `Max reconnect attempts (${this._maxAttempts}) reached`, undefined, false);
      this._metrics.lastError = err;
      this._opts.onFatalError?.(err);
      this.onerror?.(err);
      this._dispatch('error', err);
      return;
    }

    this._reconnectAttempts += 1;
    this._metrics.reconnectCount += 1;
    this._transition(SSE_STATE.RECONNECTING);

    // Jitter upward only (0–20%): coming back before the time the server
    // named is exactly what it asked us not to do, but a fleet that all got
    // the same value must not return in lockstep.
    const retryAfterDelay = retryAfterMs === null
      ? null
      : Math.floor(retryAfterMs * (1 + Math.random() * 0.2));
    if (retryAfterDelay !== null) this._notBefore = Date.now() + retryAfterDelay;

    if (this._networkBlocked) {
      if (this._opts.debug) console.log('[NativeSSE] Offline — will reconnect when network returns.');
      return;
    }

    const fromServer = this._serverRetryMs !== null;
    const delay = retryAfterDelay !== null
      ? retryAfterDelay
      : fromServer
        // ±20% jitter: a server-sent value is identical across the whole fleet,
        // so scheduling it verbatim synchronises every client's reconnect.
        ? Math.floor((this._serverRetryMs as number) * (0.8 + Math.random() * 0.4))
        : computeDelay(this._policy, this._reconnectAttempts);
    this._opts.onReconnectAttempt?.(this._reconnectAttempts, delay);

    if (this._opts.debug) {
      // Name where the delay came from. Reporting the configured policy while
      // actually using the server's `retry:` makes the policy look broken.
      const source = retryAfterDelay !== null
        ? `Retry-After (${retryAfterMs}ms + jitter)`
        : fromServer
          ? `server retry (${this._serverRetryMs}ms + jitter)`
          : `${this._policy.type} policy`;
      console.log(
        `[NativeSSE] Reconnecting in ${delay}ms (attempt ${this._reconnectAttempts}` +
          (this._maxAttempts !== -1 ? `/${this._maxAttempts}` : '') +
          `) via ${source}`,
      );
    }

    this._armReconnectTimer(delay);
  }

  private _armReconnectTimer(delay: number): void {
    if (this._reconnectTimer !== null) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      const cur = this._sm.state;
      if (
        cur !== SSE_STATE.CLOSED &&
        cur !== SSE_STATE.FAILED &&
        cur !== SSE_STATE.PAUSED
      ) {
        this._doConnect();
      }
    }, delay);
  }

  // ── Lifecycle (network) ─────────────────────────────────────────────────────

  private _handleNetworkChange = (isConnected: boolean): void => {
    if (!isConnected) {
      this._networkBlocked = true;
      if (this._reconnectTimer !== null) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      if (this._opts.debug) console.log('[NativeSSE] Network lost — reconnect suspended.');
      return;
    }

    this._networkBlocked = false;
    if (this._sm.state === SSE_STATE.RECONNECTING) {
      // A server that sent Retry-After still gets its quiet period: the
      // network coming back says nothing about the server being ready.
      const wait = this._notBefore - Date.now();
      if (wait > 0) {
        if (this._opts.debug) console.log(`[NativeSSE] Network restored — waiting ${wait}ms for Retry-After.`);
        this._armReconnectTimer(wait);
        return;
      }
      if (this._opts.debug) console.log('[NativeSSE] Network restored — reconnecting immediately.');
      this._doConnect();
    }
  };

  // ── State transition (with stateChange event) ───────────────────────────────

  private _transition(next: SseState): void {
    const from = this._sm.state;
    this._sm.transition(next);
    const evt: SseStateChangeEvent = { from, to: next };
    this.onstatechange?.(evt);
    this._dispatch('stateChange', evt);
  }

  // ── Event delivery ──────────────────────────────────────────────────────────

  private _deliverSingle(evt: SseMessageEvent): void {
    this._dispatch(evt.type, evt);
    if (evt.type === 'message') this.onmessage?.(evt);
  }

  private _deliverBatch(evts: SseMessageEvent[]): void {
    this.onbatch?.(evts);
    for (const evt of evts) {
      this._dispatch(evt.type, evt);
      if (evt.type === 'message') this.onmessage?.(evt);
    }
  }

  private _dispatch(type: string, event: unknown): void {
    const handlers = this._handlers[type];
    if (!handlers?.length) return;
    for (const h of handlers) {
      try { h(event); } catch (e) {
        console.error(`[NativeSSE] Uncaught error in "${type}" handler:`, e);
      }
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private _resetStaleTimer(): void {
    if (!this._staleTimeoutMs) return;
    if (this._staleTimer !== null) clearTimeout(this._staleTimer);
    this._staleTimer = setTimeout(() => {
      this._staleTimer = null;
      const s = this._sm.state;
      if (s !== SSE_STATE.OPEN && s !== SSE_STATE.CONNECTING) return;

      if (this._opts.debug) {
        console.log(`[NativeSSE] Stale connection detected (no data for ${this._staleTimeoutMs}ms) — reconnecting.`);
      }

      this._transition(SSE_STATE.STALE);
      this._metrics.staleCount += 1;
      this._opts.onStale?.();

      const err = this._makeError('TIMEOUT_ERROR', `No data received for ${this._staleTimeoutMs}ms (stale connection)`, undefined, true);
      this._metrics.lastError = err;
      this.onerror?.(err);
      this._dispatch('error', err);

      if (this._useFallback) {
        this._xhr?.abort();
        this._xhr = null;
        this._fetchController?.abort();
        this._fetchController = null;
      } else {
        NativeNativeSse?.disconnect(this._streamId);
      }
      this._scheduleReconnect();
    }, this._staleTimeoutMs);
  }

  private _clearStaleTimer(): void {
    if (this._staleTimer !== null) {
      clearTimeout(this._staleTimer);
      this._staleTimer = null;
    }
  }

  /**
   * Drop the current connection attempt so nothing more arrives from it.
   * Idempotent: disconnecting a stream the native side already ended is a
   * no-op there.
   */
  private _releaseTransport(): void {
    this._clearStaleTimer();
    if (this._useFallback) {
      this._xhr?.abort();
      this._xhr = null;
      this._fetchController?.abort();
      this._fetchController = null;
    } else if (this._streamId) {
      NativeNativeSse?.disconnect(this._streamId);
    }
    this._parser?.reset();
  }

  private _cleanup(removeAll = false): void {
    this._persister?.flush();
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._clearStaleTimer();

    // Abort fallback transport connections.
    if (this._xhr !== null) {
      this._xhr.abort();
      this._xhr = null;
    }
    if (this._fetchController !== null) {
      this._fetchController.abort();
      this._fetchController = null;
    }
    this._parser?.reset();

    if (this._streamId) unregisterStream(this._streamId);

    // AppState and network subscriptions survive pause/resume; only close() removes them.
    if (removeAll) {
      this._appLifecycle?.stop();
      this._networkMonitor.stop();
    }
    this._batcher?.clear();
  }

  private _buildError(raw: NativeErrorEvent): SseError {
    return this._makeError(
      raw.errorCode ?? (raw.isFatal ? 'HTTP_ERROR' : 'NETWORK_ERROR'),
      raw.message,
      raw.statusCode,
      !raw.isFatal,
    );
  }

  private _makeError(
    code: SseErrorCode,
    message: string,
    statusCode?: number,
    retryable = false,
  ): SseError {
    return { code, message, statusCode, timestamp: Date.now(), retryable };
  }
}

