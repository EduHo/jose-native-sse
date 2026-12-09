import { __emit, __reset, NativeModules } from '../__mocks__/react-native';
import { NativeSSE, normalizeHeaders } from '../src/EventSource';
import type { SseOpenEvent } from '../src/types';

const mockConnect = NativeModules.NativeNativeSse.connect as jest.Mock;
const URL = 'http://example.com/events';

function lastStreamId(): string {
  const calls = mockConnect.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
}

beforeEach(() => { jest.useFakeTimers(); __reset(); });
afterEach(()  => { jest.useRealTimers(); });

describe('normalizeHeaders', () => {
  it('lowercases names and joins repeats', () => {
    expect(normalizeHeaders({ 'Content-Type': 'text/event-stream', 'X-A': '1', 'x-a': '2' }))
      .toEqual({ 'content-type': 'text/event-stream', 'x-a': '1, 2' });
  });

  it('handles undefined', () => {
    expect(normalizeHeaders(undefined)).toEqual({});
  });
});

describe('open event carries the response', () => {
  it('native: status and normalised headers', () => {
    const onopen = jest.fn();
    const listener = jest.fn();
    const sse = new NativeSSE(URL);
    sse.onopen = onopen;
    sse.addEventListener('open', listener);
    __emit('sse_open', {
      streamId: lastStreamId(),
      statusCode: 200,
      headers: { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'abc' },
    });

    const expected: SseOpenEvent = {
      type: 'open',
      origin: URL,
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'abc' },
    };
    expect(onopen).toHaveBeenCalledWith(expected);
    expect(listener).toHaveBeenCalledWith(expected);
    sse.close();
  });

  it('fetch: every response header', async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn().mockResolvedValue(
      new Response(new ReadableStream(), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'f1' },
      }),
    );
    const onopen = jest.fn();
    const sse = new NativeSSE(URL, { transport: 'fetch' });
    sse.onopen = onopen;
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(onopen).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 200,
        headers: expect.objectContaining({ 'content-type': 'text/event-stream', 'x-request-id': 'f1' }),
      }),
    );
    sse.close();
  });

  it('xhr: parses getAllResponseHeaders', () => {
    const xhr: Record<string, unknown> = {
      readyState: 0, status: 0, responseText: '',
      open: jest.fn(), send: jest.fn(), abort: jest.fn(), setRequestHeader: jest.fn(),
      getResponseHeader: jest.fn(),
      getAllResponseHeaders: () =>
        'Content-Type: text/event-stream\r\nX-Request-Id: x1\r\nVary: Origin\r\nvary: Accept\r\n',
    };
    (global as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest =
      jest.fn().mockImplementation(() => xhr);
    try {
      const onopen = jest.fn();
      const sse = new NativeSSE(URL, { transport: 'xhr' });
      sse.onopen = onopen;
      xhr.readyState = 2;
      xhr.status = 200;
      (xhr.onreadystatechange as () => void)();
      expect(onopen).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-request-id': 'x1',
            vary: 'Origin, Accept',
          },
        }),
      );
      sse.close();
    } finally {
      delete (global as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    }
  });
});
