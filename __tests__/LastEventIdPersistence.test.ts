import { __emit, __reset, NativeModules } from '../__mocks__/react-native';
import { NativeSSE } from '../src/EventSource';
import { LastEventIdPersister } from '../src/LastEventIdPersister';
import type { StorageAdapter } from '../src/types';

const mockConnect = NativeModules.NativeNativeSse.connect as jest.Mock;
const URL = 'http://example.com/events';

function lastStreamId(): string {
  const calls = mockConnect.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
}

/** Adapter whose writes resolve only when the test says so. */
function manualAdapter() {
  const writes: { value: string; resolve: () => void; reject: () => void }[] = [];
  const store: Record<string, string> = {};
  const adapter: StorageAdapter = {
    getItem: jest.fn(async (k: string) => store[k] ?? null),
    setItem: jest.fn((k: string, v: string) =>
      new Promise<void>((resolve, reject) => {
        writes.push({
          value: v,
          resolve: () => { store[k] = v; resolve(); },
          reject: () => reject(new Error('disk full')),
        });
      })),
    removeItem: jest.fn(async () => {}),
  };
  return { adapter, writes, store };
}

/** Adapter that resolves every write immediately. */
function instantAdapter() {
  const store: Record<string, string> = {};
  const adapter: StorageAdapter = {
    getItem: jest.fn(async (k: string) => store[k] ?? null),
    setItem: jest.fn(async (k: string, v: string) => { store[k] = v; }),
    removeItem: jest.fn(async () => {}),
  };
  return { adapter, store };
}

const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeEach(() => { jest.useFakeTimers(); __reset(); });
afterEach(()  => { jest.useRealTimers(); });

describe('LastEventIdPersister', () => {
  it('writes the first ID at once and collapses a burst into one trailing write', async () => {
    const { adapter } = instantAdapter();
    const p = new LastEventIdPersister(adapter, 'k', 1000);

    p.set('1');
    await settle();
    for (let i = 2; i <= 500; i++) p.set(String(i));
    await settle();
    expect(adapter.setItem).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1000);
    await settle();
    expect(adapter.setItem).toHaveBeenCalledTimes(2);
    expect(adapter.setItem).toHaveBeenLastCalledWith('k', '500');
  });

  it('never has two writes in flight, so an old value cannot land last', async () => {
    const { adapter, writes, store } = manualAdapter();
    const p = new LastEventIdPersister(adapter, 'k', 0);

    p.set('1');
    p.set('2');
    p.set('3');
    expect(writes.map((w) => w.value)).toEqual(['1']);

    writes[0]!.resolve();
    await settle();
    expect(writes.map((w) => w.value)).toEqual(['1', '3']);
    writes[1]!.resolve();
    await settle();
    expect(store.k).toBe('3');
    expect(writes).toHaveLength(2);
  });

  it('flush writes the pending ID without waiting for the window', async () => {
    const { adapter } = instantAdapter();
    const p = new LastEventIdPersister(adapter, 'k', 60_000);

    p.set('1');
    await settle();
    p.set('2');
    p.flush();
    await settle();
    expect(adapter.setItem).toHaveBeenLastCalledWith('k', '2');

    // Nothing left: the old trailing timer must not write again.
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(adapter.setItem).toHaveBeenCalledTimes(2);
  });

  it('flush during an in-flight write writes the newest right after it', async () => {
    const { adapter, writes } = manualAdapter();
    const p = new LastEventIdPersister(adapter, 'k', 60_000);

    p.set('1');
    p.set('2');
    p.flush();
    expect(writes).toHaveLength(1);
    writes[0]!.resolve();
    await settle();
    expect(writes.map((w) => w.value)).toEqual(['1', '2']);
  });

  it('skips a write of the value already stored', async () => {
    const { adapter } = instantAdapter();
    const p = new LastEventIdPersister(adapter, 'k', 0);

    p.set('a');
    await settle();
    p.set('a');
    p.flush();
    await settle();
    expect(adapter.setItem).toHaveBeenCalledTimes(1);
  });

  it('retries a failed value on the next opportunity', async () => {
    const { adapter, writes } = manualAdapter();
    const p = new LastEventIdPersister(adapter, 'k', 0);

    p.set('a');
    writes[0]!.reject();
    await settle();
    p.set('a');
    expect(writes.map((w) => w.value)).toEqual(['a', 'a']);
  });

  it('survives an adapter that throws synchronously', async () => {
    const adapter: StorageAdapter = {
      getItem: async () => null,
      setItem: jest.fn(() => { throw new Error('boom'); }),
      removeItem: async () => {},
    };
    const p = new LastEventIdPersister(adapter, 'k', 0);
    expect(() => p.set('a')).not.toThrow();
    await settle();
    p.set('b');
    expect(adapter.setItem).toHaveBeenCalledTimes(2);
  });
});

describe('NativeSSE persistLastEventId throttling', () => {
  async function openStream(opts: Record<string, unknown>) {
    const sse = new NativeSSE(URL, { persistLastEventId: true, ...opts });
    await settle(); // storage load before connect
    const id = lastStreamId();
    __emit('sse_open', { streamId: id, statusCode: 200, headers: {} });
    return { sse, id };
  }

  function sendIds(id: string, from: number, to: number) {
    for (let i = from; i <= to; i++) {
      __emit('sse_chunk', { streamId: id, chunk: `id: ${i}\ndata: x\n\n` });
    }
  }

  it('a burst of 1000 events costs two storage writes, not 1000', async () => {
    const { adapter, store } = instantAdapter();
    const { sse, id } = await openStream({ storageAdapter: adapter });

    sendIds(id, 1, 1000);
    await settle();
    jest.advanceTimersByTime(1000);
    await settle();

    expect(adapter.setItem).toHaveBeenCalledTimes(2);
    expect(Object.values(store)).toEqual(['1000']);
    sse.close();
  });

  it('close() writes the newest ID straight away', async () => {
    const { adapter, store } = instantAdapter();
    const { sse, id } = await openStream({ storageAdapter: adapter });

    sendIds(id, 1, 50);
    sse.close();
    await settle();
    expect(Object.values(store)).toEqual(['50']);
  });

  it('pause() writes the newest ID straight away', async () => {
    const { adapter, store } = instantAdapter();
    const { sse, id } = await openStream({ storageAdapter: adapter });

    sendIds(id, 1, 7);
    sse.pause();
    await settle();
    expect(Object.values(store)).toEqual(['7']);
    sse.close();
  });

  it('a dropped connection writes the newest ID before reconnecting', async () => {
    const { adapter, store } = instantAdapter();
    const { sse, id } = await openStream({ storageAdapter: adapter });

    sendIds(id, 1, 9);
    __emit('sse_error', { streamId: id, message: 'reset', isFatal: false });
    await settle();
    expect(Object.values(store)).toEqual(['9']);
    sse.close();
  });

  it('persistLastEventIdThrottleMs: 0 writes every ID', async () => {
    const { adapter } = instantAdapter();
    const { sse, id } = await openStream({
      storageAdapter: adapter,
      persistLastEventIdThrottleMs: 0,
    });

    for (let i = 1; i <= 5; i++) {
      sendIds(id, i, i);
      await settle();
    }
    expect((adapter.setItem as jest.Mock).mock.calls.map((c) => c[1]))
      .toEqual(['1', '2', '3', '4', '5']);
    sse.close();
  });

  it('nothing is written without persistLastEventId', async () => {
    const { adapter } = instantAdapter();
    const sse = new NativeSSE(URL, { storageAdapter: adapter });
    const id = lastStreamId();
    __emit('sse_open', { streamId: id, statusCode: 200, headers: {} });
    sendIds(id, 1, 3);
    sse.close();
    await settle();
    expect(adapter.setItem).not.toHaveBeenCalled();
  });
});
