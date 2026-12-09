/**
 * react-native mock for Jest (V2).
 *
 * Exports test helpers:
 *   __emit(event, data)       – simulate a native event (typed or legacy path)
 *   __reset()                 – clear all state between tests
 *   __setAppState(state)      – simulate app going background/foreground
 */

type Listener = (data: unknown) => void;
type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

const _listeners = new Map<string, Listener[]>();
let _appStateHandlers: Array<(state: AppStateStatus) => void> = [];

// ─── NativeEventEmitter ───────────────────────────────────────────────────────

export const NativeEventEmitter = jest.fn().mockImplementation(() => ({
  addListener: jest.fn().mockImplementation((event: string, listener: Listener) => {
    if (!_listeners.has(event)) _listeners.set(event, []);
    _listeners.get(event)!.push(listener);
    return {
      remove: jest.fn().mockImplementation(() => {
        const arr = _listeners.get(event);
        if (!arr) return;
        const idx = arr.indexOf(listener);
        if (idx !== -1) arr.splice(idx, 1);
      }),
    };
  }),
  removeAllListeners: jest.fn().mockImplementation((event: string) => {
    _listeners.delete(event);
  }),
}));

// ─── Typed TurboModule emitters ──────────────────────────────────────────────

/**
 * A codegen `EventEmitter` member: `module.onOpen(handler)` returns a
 * subscription. It feeds from the same listener table as NativeEventEmitter
 * under the legacy `sse_*` name, so `__emit('sse_open', …)` reaches either
 * path.
 */
function typedEmitter(event: string) {
  return (listener: Listener) => {
    if (!_listeners.has(event)) _listeners.set(event, []);
    _listeners.get(event)!.push(listener);
    return {
      remove: () => {
        const arr = _listeners.get(event);
        if (!arr) return;
        const idx = arr.indexOf(listener);
        if (idx !== -1) arr.splice(idx, 1);
      },
    };
  };
}

// ─── NativeModules ────────────────────────────────────────────────────────────

export const NativeModules = {
  NativeNativeSse: {
    connect: jest.fn(),
    disconnect: jest.fn(),
    disconnectAll: jest.fn(),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
    onOpen: typedEmitter('sse_open'),
    onChunk: typedEmitter('sse_chunk'),
    onError: typedEmitter('sse_error'),
    onClose: typedEmitter('sse_close'),
  } as Record<string, unknown>,
};

// ─── TurboModuleRegistry ──────────────────────────────────────────────────────

// `src/NativeNativeSse.ts` resolves the native module through this registry, so
// the mock mirrors the real fallback-to-NativeModules behaviour.
export const TurboModuleRegistry = {
  get: <T,>(name: string): T | null =>
    ((NativeModules as Record<string, unknown>)[name] as T | undefined) ?? null,
  getEnforcing: <T,>(name: string): T => {
    const module = (NativeModules as Record<string, unknown>)[name];
    if (module == null) {
      throw new Error(
        `TurboModuleRegistry.getEnforcing(...): '${name}' could not be found.`,
      );
    }
    return module as T;
  },
};

// ─── Platform ────────────────────────────────────────────────────────────────

export const Platform = {
  OS: 'ios' as const,
  select: (obj: { ios?: unknown; android?: unknown; default?: unknown }) =>
    obj.ios ?? obj.default,
};

// ─── AppState ────────────────────────────────────────────────────────────────

export const AppState = {
  currentState: 'active' as AppStateStatus,
  addEventListener: jest.fn().mockImplementation(
    (_event: string, handler: (state: AppStateStatus) => void) => {
      _appStateHandlers.push(handler);
      return {
        remove: jest.fn().mockImplementation(() => {
          _appStateHandlers = _appStateHandlers.filter((h) => h !== handler);
        }),
      };
    },
  ),
};

// ─── Test helpers ─────────────────────────────────────────────────────────────

/** Simulate a native event being sent to JS. */
export function __emit(event: string, data: unknown): void {
  const listeners = _listeners.get(event);
  if (!listeners) return;
  for (const l of [...listeners]) l(data);
}

/** Simulate a change in the app foreground/background state. */
export function __setAppState(state: AppStateStatus): void {
  AppState.currentState = state;
  for (const h of [..._appStateHandlers]) h(state);
}

/** Reset all listener/mock state between tests. */
export function __reset(): void {
  _listeners.clear();
  _appStateHandlers = [];
  AppState.currentState = 'active';
  jest.clearAllMocks();
  // Re-wire addListener so future NativeEventEmitter instances work.
  (NativeEventEmitter as jest.Mock).mockImplementation(() => ({
    addListener: jest.fn().mockImplementation((event: string, listener: Listener) => {
      if (!_listeners.has(event)) _listeners.set(event, []);
      _listeners.get(event)!.push(listener);
      return {
        remove: jest.fn().mockImplementation(() => {
          const arr = _listeners.get(event);
          if (!arr) return;
          const idx = arr.indexOf(listener);
          if (idx !== -1) arr.splice(idx, 1);
        }),
      };
    }),
    removeAllListeners: jest.fn().mockImplementation((event: string) => {
      _listeners.delete(event);
    }),
  }));
  (AppState.addEventListener as jest.Mock).mockImplementation(
    (_event: string, handler: (state: AppStateStatus) => void) => {
      _appStateHandlers.push(handler);
      return {
        remove: jest.fn().mockImplementation(() => {
          _appStateHandlers = _appStateHandlers.filter((h) => h !== handler);
        }),
      };
    },
  );
}
