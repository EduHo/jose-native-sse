import { __emit, __reset, NativeModules } from '../__mocks__/react-native';
import { NativeSSE } from '../src/EventSource';
import { SSE_STATE } from '../src/types';

const mockConnect    = NativeModules.NativeNativeSse.connect    as jest.Mock;
const mockDisconnect = NativeModules.NativeNativeSse.disconnect as jest.Mock;

const URL = 'http://example.com/events';

function lastStreamId(): string {
  const calls = mockConnect.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
}

beforeEach(() => { jest.useFakeTimers(); __reset(); });
afterEach(()  => { jest.useRealTimers(); });

// ─── PARSE_ERROR is reported, not a reason to reconnect ───────────────────────

describe('PARSE_ERROR keeps the stream open', () => {
  it('native: reports the error, keeps the connection and later events', () => {
    const onerror = jest.fn();
    const onmessage = jest.fn();
    const sse = new NativeSSE(URL, { maxLineLength: 16 });
    sse.onerror = onerror;
    sse.onmessage = onmessage;
    const id = lastStreamId();
    __emit('sse_open', { streamId: id, statusCode: 200, headers: {} });

    // A line over maxLineLength is dropped; the socket itself is fine.
    const chunk = `data: ${'x'.repeat(64)}\n\ndata: ok\n\n`;
    __emit('sse_chunk', { streamId: id, chunk, byteLength: chunk.length });

    expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ code: 'PARSE_ERROR' }));
    expect(sse.state).toBe(SSE_STATE.OPEN);
    expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({ data: 'ok' }));
    expect(mockDisconnect).not.toHaveBeenCalled();

    // Nothing is scheduled behind the caller's back.
    jest.advanceTimersByTime(60_000);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    sse.close();
  });

  it('fetch: reports the error without aborting the body', async () => {
    const abortSignals: AbortSignal[] = [];
    let push: ((s: string) => void) | null = null;
    const enc = new TextEncoder();
    const fetchMock = jest.fn().mockImplementation((_url: string, init: RequestInit) => {
      abortSignals.push(init.signal as AbortSignal);
      const body = new ReadableStream<Uint8Array>({
        start(controller) { push = (s) => controller.enqueue(enc.encode(s)); },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;

    const onmessage = jest.fn();
    const sse = new NativeSSE(URL, { transport: 'fetch', maxLineLength: 16 });
    sse.onmessage = onmessage;
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(sse.state).toBe(SSE_STATE.OPEN);

    push!(`data: ${'x'.repeat(64)}\n\ndata: ok\n\n`);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(sse.state).toBe(SSE_STATE.OPEN);
    expect(abortSignals[0]!.aborted).toBe(false);
    expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({ data: 'ok' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    sse.close();
  });
});

// ─── Transport release on reconnect ───────────────────────────────────────────

describe('scheduling a reconnect releases the current transport', () => {
  it('disconnects the native stream it is reconnecting away from', () => {
    const sse = new NativeSSE(URL, { reconnectPolicy: { type: 'fixed', intervalMs: 100 } });
    const firstId = lastStreamId();
    __emit('sse_open', { streamId: firstId, statusCode: 200, headers: {} });
    __emit('sse_close', { streamId: firstId });
    expect(sse.state).toBe(SSE_STATE.RECONNECTING);
    expect(mockDisconnect).toHaveBeenCalledWith(firstId);
    sse.close();
  });
});

// ─── HTTP status classification ───────────────────────────────────────────────

describe('HTTP status classification is the same on every transport', () => {
  function emitHttpError(statusCode: number, isFatal: boolean) {
    __emit('sse_error', {
      streamId: lastStreamId(),
      message: `HTTP ${statusCode}`,
      statusCode,
      errorCode: 'HTTP_ERROR',
      isFatal,
    });
  }

  it.each([500, 502, 503, 504, 408, 429])(
    'native %i is retried even when the native layer flags it fatal',
    (status) => {
      const onerror = jest.fn();
      const sse = new NativeSSE(URL);
      sse.onerror = onerror;
      emitHttpError(status, /* isFatal (pre-0.4 native) */ true);
      expect(sse.state).toBe(SSE_STATE.RECONNECTING);
      expect(onerror).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'HTTP_ERROR', statusCode: status, retryable: true }),
      );
      sse.close();
    },
  );

  it.each([400, 401, 403, 404, 410])('native %i is fatal', (status) => {
    const sse = new NativeSSE(URL);
    emitHttpError(status, true);
    expect(sse.state).toBe(SSE_STATE.FAILED);
  });

  it('fetch 429 is retried', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 429 }));
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    const sse = new NativeSSE(URL, {
      transport: 'fetch',
      reconnectPolicy: { type: 'fixed', intervalMs: 50 },
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(sse.state).toBe(SSE_STATE.RECONNECTING);
    sse.close();
  });
});
