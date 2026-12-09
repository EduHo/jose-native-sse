/**
 * TurboModule spec for jose-native-sse.
 *
 * This file is the codegen source. The RN codegen tool reads it and generates
 * the corresponding C++ / ObjC++ / Kotlin boilerplate during the build step.
 *
 * Naming convention: the file must be named `Native<ModuleName>.ts` and the
 * module name passed to TurboModuleRegistry must equal the native module name.
 */

import type { CodegenTypes, TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

// Codegen before RN 0.79 only recognises an emitter by the bare name
// `EventEmitter`, not the qualified `CodegenTypes.EventEmitter`.
type EventEmitter<T> = CodegenTypes.EventEmitter<T>;

/** Options forwarded verbatim from JS to native on each connect() call. */
export type ConnectOptions = {
  /** HTTP method, e.g. "GET" or "POST". */
  method: string;
  /** Key/value request headers including Accept and Last-Event-ID. */
  headers: { [key: string]: string };
  /** Request body string (empty string = no body). */
  body: string;
  /** Last received event ID used to populate Last-Event-ID header. */
  lastEventId: string;
  /**
   * Connection-establishment timeout in milliseconds. 0 = platform default.
   *
   * This is not a read timeout: silence is normal on an SSE stream, so zombie
   * detection lives in JS via the `staleTimeoutMs` option.
   */
  timeout: number;
};

// ── Event payloads ──────────────────────────────────────────────────────────
// Every event carries the `streamId` it belongs to; JS routes on it.

/** The response arrived with a 2xx status: the stream is open. */
export type OpenEvent = {
  streamId: string;
  statusCode: number;
  /** Response headers; repeated headers joined with ", ". */
  headers: { [key: string]: string };
};

/** Raw UTF-8 text from the network. SSE parsing happens in JS. */
export type ChunkEvent = {
  streamId: string;
  chunk: string;
  /** UTF-8 byte length of `chunk`, counted natively. */
  byteLength: number;
};

/** The connection failed or ended with an error. Always terminal for this id. */
export type ErrorEvent = {
  streamId: string;
  message: string;
  /** One of `SseErrorCode`. */
  errorCode: string;
  /** True when reconnecting cannot help (e.g. 4xx, invalid URL). */
  isFatal: boolean;
  statusCode?: number;
  /** Raw `Retry-After` response header, when the server sent one. */
  retryAfter?: string;
};

/** The server ended the response normally. */
export type CloseEvent = {
  streamId: string;
};

export interface Spec extends TurboModule {
  /**
   * Open an SSE stream identified by `streamId`. Its events arrive on
   * `onOpen`, `onChunk`, `onError` and `onClose`.
   */
  connect(streamId: string, url: string, options: ConnectOptions): void;

  /** Close the stream identified by `streamId`. */
  disconnect(streamId: string): void;

  /** Close all open streams (called on app background / unmount). */
  disconnectAll(): void;

  // ── Typed events (New Architecture) ───────────────────────────────────────
  readonly onOpen:  EventEmitter<OpenEvent>;
  readonly onChunk: EventEmitter<ChunkEvent>;
  readonly onError: EventEmitter<ErrorEvent>;
  readonly onClose: EventEmitter<CloseEvent>;

  // Legacy-architecture fallback (RN 0.76–0.81 with the bridge): there the
  // module emits sse_open / sse_chunk / sse_error / sse_close through
  // RCTEventEmitter / RCTDeviceEventEmitter, which needs these two methods.
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.get<Spec>('NativeNativeSse');
