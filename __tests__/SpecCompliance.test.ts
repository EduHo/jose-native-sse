import { __emit, __reset, NativeModules } from '../__mocks__/react-native';
import { isEventStreamContentType, NativeSSE } from '../src/EventSource';
import { SSE_STATE } from '../src/types';

const mockConnect    = NativeModules.NativeNativeSse.connect    as jest.Mock;
const mockDisconnect = NativeModules.NativeNativeSse.disconnect as jest.Mock;
const URL = 'http://example.com/events';

function lastStreamId(): string {
  const calls = mockConnect.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
}

function emitOpen(statusCode: number, headers: Record<string, string> = {}) {
  __emit('sse_open', { streamId: lastStreamId(), statusCode, headers });
}

beforeEach(() => { jest.useFakeTimers(); __reset(); });
afterEach(()  => { jest.useRealTimers(); });

// ─── 204 No Content ───────────────────────────────────────────────────────────

describe('HTTP 204 stops reconnecting', () => {
  it('native: fails the stream instead of opening it', () => {
    const onopen = jest.fn();
    const onerror = jest.fn();
    const onFatalError = jest.fn();
    const sse = new NativeSSE(URL, { onFatalError });
    sse.onopen = onopen;
    sse.onerror = onerror;
    const id = lastStreamId();
    emitOpen(204);

    expect(onopen).not.toHaveBeenCalled();
    expect(sse.state).toBe(SSE_STATE.FAILED);
    expect(onerror).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'HTTP_ERROR', statusCode: 204, retryable: false }),
    );
    expect(onFatalError).toHaveBeenCalledTimes(1);
    expect(mockDisconnect).toHaveBeenCalledWith(id);

    // The empty body then ends: no reconnect.
    __emit('sse_close', { streamId: id });
    jest.advanceTimersByTime(60_000);
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it('a native build that reports 204 as an error is also final', () => {
    const sse = new NativeSSE(URL);
    __emit('sse_error', {
      streamId: lastStreamId(), message: 'HTTP 204', statusCode: 204,
      errorCode: 'HTTP_ERROR', isFatal: false,
    });
    expect(sse.state).toBe(SSE_STATE.FAILED);
  });

  it('fetch: fails and never reads the body', async () => {
    const getReader = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = jest.fn().mockResolvedValue({
      status: 204,
      headers: { get: () => null },
      body: { getReader },
    });
    const sse = new NativeSSE(URL, { transport: 'fetch' });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(sse.state).toBe(SSE_STATE.FAILED);
    expect(getReader).not.toHaveBeenCalled();
  });
});

// ─── Content-Type ─────────────────────────────────────────────────────────────

describe('isEventStreamContentType', () => {
  it.each([
    'text/event-stream',
    'text/event-stream; charset=utf-8',
    'Text/Event-Stream',
    '  text/event-stream ;foo=bar',
    undefined,
    null,
    '',
  ])('accepts %p', (v) => {
    expect(isEventStreamContentType(v as string | null | undefined)).toBe(true);
  });

  it.each(['text/html', 'text/plain', 'application/json', 'text/event-streamx'])(
    'rejects %p',
    (v) => {
      expect(isEventStreamContentType(v)).toBe(false);
    },
  );
});

describe('Content-Type validation', () => {
  it('native: a 200 text/html response fails the stream', () => {
    const onopen = jest.fn();
    const onerror = jest.fn();
    const sse = new NativeSSE(URL);
    sse.onopen = onopen;
    sse.onerror = onerror;
    const id = lastStreamId();
    emitOpen(200, { 'Content-Type': 'text/html; charset=utf-8' });

    expect(onopen).not.toHaveBeenCalled();
    expect(sse.state).toBe(SSE_STATE.FAILED);
    expect(onerror).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'INVALID_CONTENT_TYPE', statusCode: 200, retryable: false }),
    );
    expect(mockDisconnect).toHaveBeenCalledWith(id);

    // Chunks still in flight are not parsed as events.
    const onmessage = jest.fn();
    sse.onmessage = onmessage;
    __emit('sse_chunk', { streamId: id, chunk: 'data: <html>\n\n', byteLength: 14 });
    expect(onmessage).not.toHaveBeenCalled();
  });

  it('header name is matched case-insensitively (OkHttp on HTTP/2)', () => {
    const sse = new NativeSSE(URL);
    emitOpen(200, { 'content-type': 'application/json' });
    expect(sse.state).toBe(SSE_STATE.FAILED);
  });

  it('accepts text/event-stream with parameters', () => {
    const sse = new NativeSSE(URL);
    emitOpen(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    expect(sse.state).toBe(SSE_STATE.OPEN);
    sse.close();
  });

  it('accepts a response without Content-Type', () => {
    const sse = new NativeSSE(URL);
    emitOpen(200, {});
    expect(sse.state).toBe(SSE_STATE.OPEN);
    sse.close();
  });

  it('validateContentType: false accepts the wrong type', () => {
    const sse = new NativeSSE(URL, { validateContentType: false });
    emitOpen(200, { 'Content-Type': 'text/plain' });
    expect(sse.state).toBe(SSE_STATE.OPEN);
    sse.close();
  });

  it('fetch: rejects text/html and aborts the body', async () => {
    let signal: AbortSignal | undefined;
    const getReader = jest.fn();
    (global as unknown as { fetch: unknown }).fetch = jest
      .fn()
      .mockImplementation((_u: string, init: RequestInit) => {
        signal = init.signal as AbortSignal;
        return Promise.resolve({
          status: 200,
          headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'text/html' : null) },
          body: { getReader },
        });
      });
    const onerror = jest.fn();
    const sse = new NativeSSE(URL, { transport: 'fetch' });
    sse.onerror = onerror;
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(sse.state).toBe(SSE_STATE.FAILED);
    expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_CONTENT_TYPE' }));
    expect(signal!.aborted).toBe(true);
    expect(getReader).not.toHaveBeenCalled();
  });

  it('xhr: rejects text/html and aborts the request', () => {
    const xhr: Record<string, unknown> = {
      readyState: 0, status: 0, responseText: '',
      open: jest.fn(), send: jest.fn(), abort: jest.fn(), setRequestHeader: jest.fn(),
      getResponseHeader: (n: string) => (n.toLowerCase() === 'content-type' ? 'text/html' : null),
    };
    (global as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest =
      jest.fn().mockImplementation(() => xhr);
    try {
      const sse = new NativeSSE(URL, { transport: 'xhr' });
      xhr.readyState = 2;
      xhr.status = 200;
      (xhr.onreadystatechange as () => void)();
      expect(sse.state).toBe(SSE_STATE.FAILED);
      expect(xhr.abort).toHaveBeenCalled();
    } finally {
      delete (global as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    }
  });
});
