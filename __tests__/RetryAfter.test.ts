import { __emit, __reset, NativeModules } from '../__mocks__/react-native';
import { NativeSSE } from '../src/EventSource';
import { parseRetryAfter } from '../src/retryAfter';
import { SSE_STATE } from '../src/types';
import type { NetworkObserver } from '../src/types';

const mockConnect = NativeModules.NativeNativeSse.connect as jest.Mock;
const URL = 'http://example.com/events';

function lastStreamId(): string {
  const calls = mockConnect.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
}

function emitHttpError(statusCode: number, retryAfter?: string) {
  const payload: Record<string, unknown> = {
    streamId: lastStreamId(),
    message: `HTTP ${statusCode}`,
    statusCode,
    errorCode: 'HTTP_ERROR',
    isFatal: false,
  };
  if (retryAfter !== undefined) payload.retryAfter = retryAfter;
  __emit('sse_error', payload);
}

beforeEach(() => {
  jest.useFakeTimers();
  __reset();
  // Pin jitter: upward Retry-After jitter becomes +0%, ±20% becomes +0%.
  jest.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// ─── Parser ───────────────────────────────────────────────────────────────────

describe('parseRetryAfter', () => {
  const now = Date.UTC(2026, 9, 21, 7, 28, 0);

  it('reads delay-seconds', () => {
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
  });

  it('reads an HTTP-date relative to now', () => {
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:30 GMT', now)).toBe(30_000);
  });

  it('treats a date in the past as no wait', () => {
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:00:00 GMT', now)).toBe(0);
  });

  it.each([undefined, null, '', 'soon', '-5', '1.5', '1e3'])(
    'rejects %p',
    (v) => {
      expect(parseRetryAfter(v as string | null | undefined, now)).toBeNull();
    },
  );
});

// ─── Scheduling ───────────────────────────────────────────────────────────────

describe('Retry-After on a retryable HTTP error', () => {
  it('waits the server-named delay instead of the policy', () => {
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, {
      reconnectPolicy: { type: 'fixed', intervalMs: 1_000 },
      onReconnectAttempt,
    });
    emitHttpError(503, '10');

    expect(sse.state).toBe(SSE_STATE.RECONNECTING);
    // Upward-only jitter with random()=0.5 → +10%.
    expect(onReconnectAttempt).toHaveBeenCalledWith(1, 11_000);

    jest.advanceTimersByTime(10_999);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(mockConnect).toHaveBeenCalledTimes(2);
    sse.close();
  });

  it('is never earlier than asked, whatever the jitter', () => {
    (Math.random as jest.Mock).mockReturnValue(0);
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, { onReconnectAttempt });
    emitHttpError(429, '5');
    expect(onReconnectAttempt).toHaveBeenCalledWith(1, 5_000);
    sse.close();
  });

  it('exposes the delay on the error for UI', () => {
    const onerror = jest.fn();
    const sse = new NativeSSE(URL);
    sse.onerror = onerror;
    emitHttpError(429, '30');
    expect(onerror).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'HTTP_ERROR', statusCode: 429, retryAfterMs: 30_000 }),
    );
    expect(sse.getMetrics().lastError?.retryAfterMs).toBe(30_000);
    sse.close();
  });

  it('takes precedence over a server retry: field', () => {
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, { onReconnectAttempt });
    __emit('sse_open', { streamId: lastStreamId(), statusCode: 200, headers: {} });
    const chunk = 'retry: 2000\n\n';
    __emit('sse_chunk', { streamId: lastStreamId(), chunk, byteLength: chunk.length });
    __emit('sse_close', { streamId: lastStreamId() });
    expect(onReconnectAttempt).toHaveBeenLastCalledWith(1, 2_000);

    jest.advanceTimersByTime(2_000);
    emitHttpError(503, '20');
    expect(onReconnectAttempt).toHaveBeenLastCalledWith(2, 22_000);
    sse.close();
  });

  it('applies to one reconnect only', () => {
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, {
      reconnectPolicy: { type: 'fixed', intervalMs: 1_000 },
      onReconnectAttempt,
    });
    emitHttpError(503, '10');
    jest.advanceTimersByTime(11_000);
    emitHttpError(503);
    expect(onReconnectAttempt).toHaveBeenLastCalledWith(2, 1_000);
    sse.close();
  });

  it('is clamped to maxReconnectDelayMs', () => {
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, { maxReconnectDelayMs: 60_000, onReconnectAttempt });
    emitHttpError(503, '86400');
    expect(onReconnectAttempt).toHaveBeenCalledWith(1, 66_000);
    sse.close();
  });

  it('is clamped up to minReconnectDelayMs', () => {
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, { minReconnectDelayMs: 2_000, onReconnectAttempt });
    emitHttpError(503, '0');
    expect(onReconnectAttempt).toHaveBeenCalledWith(1, 2_200);
    sse.close();
  });

  it('is ignored with respectRetryAfter: false', () => {
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, {
      respectRetryAfter: false,
      reconnectPolicy: { type: 'fixed', intervalMs: 1_000 },
      onReconnectAttempt,
    });
    emitHttpError(503, '10');
    expect(onReconnectAttempt).toHaveBeenCalledWith(1, 1_000);
    sse.close();
  });

  it('is ignored on a fatal error', () => {
    const onerror = jest.fn();
    const sse = new NativeSSE(URL);
    sse.onerror = onerror;
    emitHttpError(404, '10');
    expect(sse.state).toBe(SSE_STATE.FAILED);
    expect(onerror.mock.calls[0]![0].retryAfterMs).toBeUndefined();
  });

  it('manual reconnect() overrides the wait', () => {
    const sse = new NativeSSE(URL);
    emitHttpError(503, '60');
    sse.reconnect();
    expect(mockConnect).toHaveBeenCalledTimes(2);
    sse.close();
  });
});

// ─── Network restore ──────────────────────────────────────────────────────────

describe('Retry-After and network restore', () => {
  function observer() {
    let cb: (c: boolean) => void = () => {};
    const obs: NetworkObserver = { subscribe: (fn) => { cb = fn; return () => {}; } };
    return { obs, set: (c: boolean) => cb(c) };
  }

  it('network coming back does not cut the wait short', () => {
    const net = observer();
    const sse = new NativeSSE(URL, { networkObserver: net.obs });
    emitHttpError(503, '10'); // waits 11s
    net.set(false);
    jest.advanceTimersByTime(4_000);
    net.set(true);
    expect(mockConnect).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(6_999);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(mockConnect).toHaveBeenCalledTimes(2);
    sse.close();
  });

  it('reconnects immediately once the wait has passed', () => {
    const net = observer();
    const sse = new NativeSSE(URL, { networkObserver: net.obs });
    emitHttpError(503, '10');
    net.set(false);
    jest.advanceTimersByTime(20_000);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    net.set(true);
    expect(mockConnect).toHaveBeenCalledTimes(2);
    sse.close();
  });
});

// ─── Fallback transports read the header ─────────────────────────────────────

describe('fetch transport', () => {
  it('reads Retry-After from the response', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
    );
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    const onReconnectAttempt = jest.fn();
    const sse = new NativeSSE(URL, { transport: 'fetch', onReconnectAttempt });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(onReconnectAttempt).toHaveBeenCalledWith(1, 7_700);
    sse.close();
  });
});

describe('XHR transport', () => {
  it('reads Retry-After from the response', () => {
    const xhrs: Array<Record<string, unknown>> = [];
    (global as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = jest
      .fn()
      .mockImplementation(() => {
        const x: Record<string, unknown> = {
          readyState: 0,
          status: 0,
          responseText: '',
          open: jest.fn(),
          send: jest.fn(),
          abort: jest.fn(),
          setRequestHeader: jest.fn(),
          getResponseHeader: (name: string) =>
            name.toLowerCase() === 'retry-after' ? '4' : null,
        };
        xhrs.push(x);
        return x;
      });
    try {
      const onReconnectAttempt = jest.fn();
      const sse = new NativeSSE(URL, { transport: 'xhr', onReconnectAttempt });
      const xhr = xhrs[0]!;
      xhr.readyState = 2;
      xhr.status = 503;
      (xhr.onreadystatechange as () => void)();
      expect(onReconnectAttempt).toHaveBeenCalledWith(1, 4_400);
      sse.close();
    } finally {
      delete (global as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    }
  });
});
