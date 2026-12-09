// Minimal react-native stand-in: a TurboModule whose typed emitters the
// benchmark drives directly, so only the library's JS path is measured.
const listeners = { open: [], chunk: [], error: [], close: [] };
const sub = (k) => (fn) => { listeners[k].push(fn); return { remove() { listeners[k] = listeners[k].filter((f) => f !== fn); } }; };
globalThis.__sse = listeners;
module.exports = {
  Platform: { OS: 'ios', select: (o) => o.ios ?? o.default },
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  NativeEventEmitter: class {},
  TurboModuleRegistry: {
    get: () => ({
      connect: (id) => { globalThis.__lastId = id; },
      disconnect() {}, disconnectAll() {}, addListener() {}, removeListeners() {},
      onOpen: sub('open'), onChunk: sub('chunk'), onError: sub('error'), onClose: sub('close'),
    }),
  },
};
