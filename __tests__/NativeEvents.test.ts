import { __emit, __reset, NativeEventEmitter, NativeModules } from '../__mocks__/react-native';
import { __resetNativeWiring, NativeSSE } from '../src/EventSource';

const mod = NativeModules.NativeNativeSse;
const mockConnect = mod.connect as jest.Mock;
const URL = 'http://example.com/events';
const TYPED = ['onOpen', 'onChunk', 'onError', 'onClose'] as const;

function lastStreamId(): string {
  const calls = mockConnect.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
}

function runStream() {
  const onopen = jest.fn();
  const onmessage = jest.fn();
  const onerror = jest.fn();
  const sse = new NativeSSE(URL, { reconnectPolicy: { type: 'fixed', intervalMs: 60_000 } });
  sse.onopen = onopen;
  sse.onmessage = onmessage;
  sse.onerror = onerror;
  const id = lastStreamId();
  __emit('sse_open', { streamId: id, statusCode: 200, headers: {} });
  __emit('sse_chunk', { streamId: id, chunk: 'data: hi\n\n', byteLength: 10 });
  __emit('sse_error', { streamId: id, message: 'reset', errorCode: 'NETWORK_ERROR', isFatal: false });
  return { sse, onopen, onmessage, onerror };
}

beforeEach(() => { jest.useFakeTimers(); __reset(); });
afterEach(()  => { jest.useRealTimers(); });

describe('New Architecture: typed TurboModule emitters', () => {
  it('subscribes through the module emitters, not NativeEventEmitter', () => {
    const spies = TYPED.map((k) => jest.spyOn(mod as Record<string, () => unknown>, k));
    const { sse, onopen, onmessage, onerror } = runStream();

    for (const s of spies) expect(s).toHaveBeenCalledTimes(1);
    expect(NativeEventEmitter).not.toHaveBeenCalled();
    expect(onopen).toHaveBeenCalledTimes(1);
    expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({ data: 'hi' }));
    expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ code: 'NETWORK_ERROR' }));

    sse.close();
    for (const s of spies) s.mockRestore();
  });

  it('many streams share one set of subscriptions', () => {
    const spy = jest.spyOn(mod as Record<string, () => unknown>, 'onChunk');
    const a = new NativeSSE(URL);
    const b = new NativeSSE(URL);
    const c = new NativeSSE(URL);
    expect(spy).toHaveBeenCalledTimes(1);
    a.close(); b.close(); c.close();
    spy.mockRestore();
  });

  it('drops the subscriptions when the last stream closes', () => {
    const removes: jest.Mock[] = [];
    const originals = TYPED.map((k) => mod[k]);
    for (const k of TYPED) {
      const real = mod[k] as (l: unknown) => { remove(): void };
      mod[k] = (l: unknown) => {
        const sub = real(l);
        const remove = jest.fn(() => sub.remove());
        removes.push(remove);
        return { remove };
      };
    }
    try {
      const a = new NativeSSE(URL);
      const b = new NativeSSE(URL);
      a.close();
      for (const r of removes) expect(r).not.toHaveBeenCalled();
      b.close();
      expect(removes).toHaveLength(4);
      for (const r of removes) expect(r).toHaveBeenCalledTimes(1);
    } finally {
      TYPED.forEach((k, i) => { mod[k] = originals[i]; });
    }
  });
});

describe('legacy bridge: NativeEventEmitter fallback', () => {
  let saved: unknown[];
  beforeEach(() => {
    __resetNativeWiring();
    saved = TYPED.map((k) => mod[k]);
    for (const k of TYPED) delete mod[k];
  });
  afterEach(() => {
    __resetNativeWiring();
    TYPED.forEach((k, i) => { mod[k] = saved[i]; });
  });

  it('a module without typed emitters is served through sse_* events', () => {
    const { sse, onopen, onmessage, onerror } = runStream();

    expect(NativeEventEmitter).toHaveBeenCalledTimes(1);
    expect(onopen).toHaveBeenCalledTimes(1);
    expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({ data: 'hi' }));
    expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ code: 'NETWORK_ERROR' }));
    sse.close();
  });
});
