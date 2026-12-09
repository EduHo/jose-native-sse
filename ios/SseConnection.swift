// SseConnection.swift
// Swift implementation using URLSession streaming data tasks.
//
// Design:
//  • Thin transport: raw UTF-8 chunks are forwarded to JS for SSE parsing.
//    All SSE protocol parsing (line splitting, field extraction, event dispatch)
//    lives in the JS SseParser, keeping native code minimal.
//  • Decoding is incremental: URLSession hands over arbitrary byte boundaries,
//    so a partial multi-byte sequence is held back until its remaining bytes
//    arrive. Decoding each delivery in isolation would corrupt — or, with
//    `String(data:encoding:)`, silently discard — any non-ASCII stream.
//  • One URLSession for the whole process. Each connection is the delegate of
//    its own task (`URLSessionTask.delegate`, iOS 15+), not of a session, so
//    reconnects reuse the session's connection pool, TLS sessions and HTTP/2
//    connections instead of building — and tearing down — a session each time.
//  • Exposed to ObjC++ via @objcMembers so NativeSse.mm can use it directly.

import Foundation

// MARK: - SseConnectionSwift

@objcMembers
public final class SseConnectionSwift: NSObject {

    // MARK: Public properties

    public let streamId: String

    // Callbacks set by NativeSse.mm before connect(), and cleared by it from
    // its own queue on disconnect while URLSession may be calling them on the
    // delegate queue. An unsynchronised read and write of a Swift closure
    // property is a data race that over-releases the closure: it crashed under
    // rapid open/close (EXC_BAD_ACCESS in didCompleteWithError). Every access
    // goes through the lock; callers get a retained copy and call it unlocked.
    private var _onOpen:  ((Int, [String: String]) -> Void)?
    private var _onChunk: ((String, Int) -> Void)?
    private var _onError: ((String, Int, String, Bool, String?) -> Void)?
    private var _onClose: (() -> Void)?

    public var onOpen: ((Int, [String: String]) -> Void)? {
        get { lock.lock(); defer { lock.unlock() }; return _onOpen }
        set { lock.lock(); _onOpen = newValue; lock.unlock() }
    }
    /// Parameters: (decodedText, byteLength)
    public var onChunk: ((String, Int) -> Void)? {
        get { lock.lock(); defer { lock.unlock() }; return _onChunk }
        set { lock.lock(); _onChunk = newValue; lock.unlock() }
    }
    /// Parameters: (message, statusCode or -1, errorCode, isFatal, Retry-After header or nil)
    public var onError: ((String, Int, String, Bool, String?) -> Void)? {
        get { lock.lock(); defer { lock.unlock() }; return _onError }
        set { lock.lock(); _onError = newValue; lock.unlock() }
    }
    public var onClose: (() -> Void)? {
        get { lock.lock(); defer { lock.unlock() }; return _onClose }
        set { lock.lock(); _onClose = newValue; lock.unlock() }
    }

    // MARK: Private configuration

    private let url: URL
    private let method: String
    private let headers: [String: String]
    private let body: String?
    private let timeoutMs: TimeInterval   // in ms; 0 = no timeout

    // MARK: Shared session

    /// Headers a redirect must not carry to another origin, and that URLSession
    /// drops even on a same-origin redirect unless they are put back.
    private static let credentialHeaders = ["Authorization", "Cookie", "Proxy-Authorization"]

    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        // `timeoutIntervalForRequest` is an inactivity timeout, and silence is
        // normal on an SSE stream. Zombie detection belongs to the JS
        // `staleTimeoutMs` option, which knows whether events are arriving.
        cfg.timeoutIntervalForRequest  = .greatestFiniteMagnitude
        cfg.timeoutIntervalForResource = .greatestFiniteMagnitude
        // An SSE stream holds its HTTP/1.1 connection for as long as it lives.
        // With the default per-host cap (4 on iOS), a fifth stream to the same
        // host would queue until another one ended — possibly never.
        cfg.httpMaximumConnectionsPerHost = 64
        // No session delegate: every task carries its own (see `connect`).
        // delegateQueue nil → one serial background queue for all callbacks,
        // which is what keeps each connection's `pending` buffer single-threaded.
        return URLSession(configuration: cfg, delegate: nil, delegateQueue: nil)
    }()

    // MARK: Private networking state

    private var task: URLSessionDataTask?

    // NSLock rather than os_unfair_lock: taking `&_lock` on a stored property of
    // a class does not guarantee a stable address in Swift, so the lock may not
    // actually lock. This is taken once per delivery — the cost is noise next to
    // the bridge crossing that follows.
    private let lock = NSLock()
    private var _cancelled = false
    private var _didOpen = false
    private var _connectTimer: DispatchWorkItem?

    /// Bytes received but not yet decodable: the tail of a split UTF-8 sequence.
    /// Never exceeds 3 bytes. Only touched on the delegate queue.
    private var pending = Data()

    // MARK: Init

    public init(
        streamId:  String,
        url:       URL,
        method:    String,
        headers:   [String: String],
        body:      String?,
        timeoutMs: Double
    ) {
        self.streamId  = streamId
        self.url       = url
        self.method    = method
        self.headers   = headers
        self.body      = body
        self.timeoutMs = timeoutMs
        super.init()
    }

    // MARK: Public API

    public func connect() {
        lock.lock()
        _cancelled = false
        _didOpen = false
        pending.removeAll(keepingCapacity: true)
        lock.unlock()

        var request = URLRequest(url: url)
        request.httpMethod = method
        headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }

        if let b = body, !b.isEmpty, method.uppercased() != "GET" {
            request.httpBody = b.data(using: .utf8)
        }
        request.cachePolicy = .reloadIgnoringLocalCacheData

        let newTask = Self.session.dataTask(with: request)
        // The task retains its delegate until it completes, so this object
        // lives exactly as long as the request does — no session to invalidate.
        newTask.delegate = self
        lock.lock(); task = newTask; lock.unlock()

        if timeoutMs > 0 {
            // Approximate a connect timeout: URLSession has no dedicated one, so
            // bound how long the task may sit before a response arrives.
            scheduleConnectTimeout(seconds: timeoutMs / 1_000)
        }
        newTask.resume()
    }

    public func disconnect() {
        lock.lock()
        _cancelled = true
        let timer = _connectTimer
        _connectTimer = nil
        let t = task
        task = nil
        lock.unlock()

        timer?.cancel()
        t?.cancel()
    }

    // MARK: Private helpers

    private var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _cancelled
    }

    private func scheduleConnectTimeout(seconds: TimeInterval) {
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let fire = !self._cancelled && !self._didOpen
            self.lock.unlock()
            guard fire else { return }
            self.onError?("Connection timed out", -1, "TIMEOUT_ERROR", false, nil)
            self.teardown(cancelTask: true)
        }
        lock.lock(); _connectTimer = item; lock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds, execute: item)
    }

    /// Mark the response as arrived and cancel the connect deadline.
    private func markOpened() {
        lock.lock()
        _didOpen = true
        let timer = _connectTimer
        _connectTimer = nil
        lock.unlock()
        timer?.cancel()
    }

    /// Drop the task reference and the connect deadline. Safe to call more
    /// than once, from any queue.
    ///
    /// - Parameter cancelTask: end a task that is still running (the connect
    ///   deadline). Must be false once the task has completed: cancelling it
    ///   from inside `didCompleteWithError` closes the connection instead of
    ///   returning it to the pool, so nothing would ever be reused.
    private func teardown(cancelTask: Bool) {
        lock.lock()
        let timer = _connectTimer
        _connectTimer = nil
        let t = task
        task = nil
        lock.unlock()

        timer?.cancel()
        if cancelTask { t?.cancel() }
    }

    /**
     Number of leading bytes of `data` that form only complete UTF-8 sequences.

     Scans back at most four bytes for the last lead byte; if the sequence it
     starts is short of the length its prefix declares, that sequence is held
     back for the next delivery.
     */
    private static func completeByteCount(_ data: Data) -> Int {
        guard !data.isEmpty else { return 0 }
        let count = data.count
        var offset = 0

        while offset < 4 && offset < count {
            let b = data[data.startIndex + count - 1 - offset]
            let isContinuation = (b & 0xC0) == 0x80
            if !isContinuation {
                let need: Int
                if b & 0x80 == 0        { need = 1 }
                else if b & 0xE0 == 0xC0 { need = 2 }
                else if b & 0xF0 == 0xE0 { need = 3 }
                else if b & 0xF8 == 0xF0 { need = 4 }
                else                     { need = 1 }  // invalid lead: let the decoder replace it
                let have = offset + 1
                return have >= need ? count : count - have
            }
            offset += 1
        }
        // Four or more continuation bytes with no lead in sight: malformed, so
        // hand it all to the decoder and let it substitute.
        return count
    }

    /// Decode as much of `pending` as forms whole characters and hand it to JS.
    private func drain(reportingBytes byteLength: Int) {
        let safe = Self.completeByteCount(pending)
        guard safe > 0 else { return }  // whole delivery was a partial sequence

        let decodable = pending.prefix(safe)
        pending.removeFirst(safe)

        // `String(decoding:as:)` substitutes U+FFFD instead of returning nil, so
        // a malformed byte costs one character rather than the whole chunk.
        let text = String(decoding: decodable, as: UTF8.self)
        if !text.isEmpty {
            onChunk?(text, byteLength)
        }
    }
}

// MARK: - URLSessionDataDelegate

extension SseConnectionSwift: URLSessionDataDelegate {

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard !isCancelled else { completionHandler(.cancel); return }
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            onError?("Non-HTTP response", -1, "NETWORK_ERROR", true, nil)
            return
        }

        let status = http.statusCode
        guard (200 ..< 300).contains(status) else {
            completionHandler(.cancel)
            // Same rule as JS `isFatalHttpStatus`: 4xx is permanent except
            // 408/429; 5xx is transient and must be retried.
            let isFatal = (400 ..< 500).contains(status) && status != 408 && status != 429
            // Raw header; JS parses both the seconds and HTTP-date forms.
            let retryAfter = http.value(forHTTPHeaderField: "Retry-After")
            onError?("HTTP \(status)", status, "HTTP_ERROR", isFatal, retryAfter)
            return
        }

        markOpened()

        var respHeaders = [String: String]()
        http.allHeaderFields.forEach { respHeaders["\($0.key)"] = "\($0.value)" }
        onOpen?(status, respHeaders)
        completionHandler(.allow)
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        guard !isCancelled else { return }
        pending.append(data)
        drain(reportingBytes: data.count)
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        guard !isCancelled else { teardown(cancelTask: false); return }

        // Flush any trailing partial sequence so the server's last bytes are not
        // swallowed; the decoder substitutes for whatever is truncated.
        if !pending.isEmpty {
            let text = String(decoding: pending, as: UTF8.self)
            pending.removeAll(keepingCapacity: false)
            if !text.isEmpty { onChunk?(text, 0) }
        }

        defer { teardown(cancelTask: false) }

        guard let err = error as NSError? else { onClose?(); return }
        if err.code == NSURLErrorCancelled { return }
        let code = err.code == NSURLErrorTimedOut ? "TIMEOUT_ERROR" : "NETWORK_ERROR"
        onError?(err.localizedDescription, -1, code, false, nil)
    }

    /**
     Redirects are followed, but credentials are not carried to a different
     origin: a server-chosen `Location` must not be able to harvest the
     Authorization header the caller set for the original host.

     On a same-origin redirect they are put back: URLSession strips
     Authorization from every redirected request, which turned a redirect as
     harmless as a trailing slash into a 401 — on iOS only, since OkHttp keeps it.
     */
    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard !isCancelled else { completionHandler(nil); return }

        let sameOrigin =
            request.url?.host == url.host &&
            request.url?.scheme == url.scheme &&
            request.url?.port == url.port

        if sameOrigin {
            var restored = request
            for name in Self.credentialHeaders
            where restored.value(forHTTPHeaderField: name) == nil {
                // Caller headers come from JS with arbitrary casing.
                if let value = headers.first(where: { $0.key.caseInsensitiveCompare(name) == .orderedSame })?.value {
                    restored.setValue(value, forHTTPHeaderField: name)
                }
            }
            completionHandler(restored)
            return
        }

        var stripped = request
        for header in Self.credentialHeaders {
            stripped.setValue(nil, forHTTPHeaderField: header)
        }
        completionHandler(stripped)
    }
}
