// iOS transport harness — runs the shipped ios/SseConnection.swift against the
// stress server over real sockets.
//
// SseConnection.swift depends only on Foundation, so it compiles unchanged for
// macOS, whose URLSession is the same implementation iOS uses. This covers what
// the JS suite cannot: the URLSession delegate plumbing itself.
//
//   npm run stress:ios        (boots the server, builds, runs)

import Foundation

let port = Int(ProcessInfo.processInfo.environment["STRESS_PORT"] ?? "3000")!
let base = "http://127.0.0.1:\(port)"
let multibyte = "Olá coração — 汉字 🚀 ãõç"

var failures = 0
func check(_ ok: Bool, _ name: String, _ detail: @autoclosure () -> String = "") {
    if ok {
        print("  ✓ \(name)")
    } else {
        failures += 1
        print("  ✗ \(name) \(detail())")
    }
}

/// Thread-safe box for values written from the delegate queue.
final class Box<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var _v: T
    init(_ v: T) { _v = v }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return _v }
        set { lock.lock(); _v = newValue; lock.unlock() }
    }
    func mutate(_ f: (inout T) -> Void) { lock.lock(); f(&_v); lock.unlock() }
}

func make(
    _ path: String,
    id: String = UUID().uuidString,
    base b: String = base,
    headers: [String: String] = ["Accept": "text/event-stream"],
    timeoutMs: Double = 0
) -> SseConnectionSwift {
    SseConnectionSwift(
        streamId: id, url: URL(string: b + path)!, method: "GET",
        headers: headers, body: nil, timeoutMs: timeoutMs
    )
}

func wait(_ sem: DispatchSemaphore, _ seconds: Double) -> Bool {
    sem.wait(timeout: .now() + seconds) == .success
}

// ─── 1. Multi-byte characters split across reads ─────────────────────────────

print("UTF-8 split across reads")
do {
    let text = Box("")
    let done = DispatchSemaphore(value: 0)
    let c = make("/utf8-split")
    c.onChunk = { s, _ in text.mutate { $0 += s } }
    c.onClose = { done.signal() }
    c.onError = { _, _, _, _, _ in done.signal() }
    c.connect()
    check(wait(done, 15), "stream completed")
    let t = text.value
    check(t.components(separatedBy: multibyte).count - 1 == 50, "50 intact payloads")
    check(!t.contains("\u{FFFD}"), "no replacement characters")
}

// ─── 2. Many concurrent streams to one host ──────────────────────────────────

print("Concurrent streams to one host")
do {
    let n = 12
    let opened = Box(0)
    let all = DispatchSemaphore(value: 0)
    var conns: [SseConnectionSwift] = []
    for i in 0..<n {
        let c = make("/silent", id: "c\(i)")
        c.onOpen = { _, _ in
            opened.mutate { $0 += 1 }
            if opened.value == n { all.signal() }
        }
        conns.append(c)
        c.connect()
    }
    // HTTP/1.1 sessions cap connections per host; a long-lived stream holds
    // one forever, so a too-low cap leaves later streams queued for good.
    check(wait(all, 10), "all \(n) open", "(only \(opened.value))")
    conns.forEach { $0.disconnect() }
}

// ─── 3. No callbacks after disconnect ────────────────────────────────────────

print("Disconnect")
do {
    let first = DispatchSemaphore(value: 0)
    let after = Box(0)
    let disconnected = Box(false)
    let c = make("/events")
    c.onChunk = { _, _ in
        if disconnected.value { after.mutate { $0 += 1 } } else { first.signal() }
    }
    c.onClose = { if disconnected.value { after.mutate { $0 += 1 } } }
    c.onError = { _, _, _, _, _ in if disconnected.value { after.mutate { $0 += 1 } } }
    c.connect()
    check(wait(first, 5), "received data")
    disconnected.value = true
    c.disconnect()
    Thread.sleep(forTimeInterval: 0.6)
    check(after.value == 0, "silent after disconnect", "(\(after.value) callbacks)")
}

// ─── 4. Connect/disconnect churn ─────────────────────────────────────────────

print("Churn")
do {
    let rounds = 100
    let opened = Box(0)
    for i in 0..<rounds {
        let open = DispatchSemaphore(value: 0)
        let c = make("/events", id: "churn\(i)")
        c.onOpen = { _, _ in opened.mutate { $0 += 1 }; open.signal() }
        c.connect()
        _ = wait(open, 5)
        c.disconnect()
    }
    check(opened.value == rounds, "\(rounds) sequential connections opened", "(\(opened.value))")
}

// ─── 4b. Connection reuse ────────────────────────────────────────────────────

func socketCount() -> Int {
    Int((try? String(contentsOf: URL(string: base + "/sockets")!, encoding: .utf8)) ?? "") ?? -1
}

print("Connection reuse")
do {
    // Let streams cancelled above finish closing, so they are not counted.
    Thread.sleep(forTimeInterval: 0.3)
    let before = socketCount()
    let rounds = 20
    for i in 0..<rounds {
        let done = DispatchSemaphore(value: 0)
        let c = make("/once", id: "reuse\(i)")
        c.onClose = { done.signal() }
        c.onError = { _, _, _, _, _ in done.signal() }
        c.connect()
        _ = wait(done, 5)
    }
    // Streams that end normally hand their keep-alive socket back to the
    // shared pool. A session per connection (or cancelling a completed task)
    // opens a fresh TCP connection every time.
    let used = socketCount() - before
    check(used <= 3, "\(rounds) sequential streams reuse connections", "(\(used) TCP connections)")
}

// ─── 5. Redirects ────────────────────────────────────────────────────────────

func echoAfterRedirect(_ path: String) -> String {
    let text = Box("")
    let done = DispatchSemaphore(value: 0)
    let c = make(path, headers: [
        "Accept": "text/event-stream",
        "Authorization": "Bearer secret",
        "Cookie": "session=abc",
    ])
    c.onChunk = { s, _ in text.mutate { $0 += s } }
    c.onClose = { done.signal() }
    c.onError = { m, _, _, _, _ in text.value = "error: \(m)"; done.signal() }
    c.connect()
    _ = wait(done, 5)
    return text.value
}

print("Redirects")
do {
    let cross = echoAfterRedirect("/redirect-cross-origin")
    check(cross.contains("\"authorization\":null"), "cross-origin drops Authorization", cross)
    check(cross.contains("\"cookie\":null"), "cross-origin drops Cookie", cross)
    let same = echoAfterRedirect("/redirect-same-origin")
    check(same.contains("Bearer secret"), "same-origin keeps Authorization", same)
}

// ─── 6. Errors ───────────────────────────────────────────────────────────────

print("Errors")
do {
    let done = DispatchSemaphore(value: 0)
    let got = Box<(Int, Bool, String?)?>(nil)
    let c = make("/busy")
    c.onError = { _, status, _, fatal, retryAfter in got.value = (status, fatal, retryAfter); done.signal() }
    c.connect()
    check(wait(done, 5), "503 reported")
    check(got.value?.0 == 503 && got.value?.1 == false, "503 is retryable")
    check(got.value?.2 == "7", "Retry-After forwarded", "(\(String(describing: got.value?.2)))")
}
do {
    let done = DispatchSemaphore(value: 0)
    let fatal = Box<Bool?>(nil)
    let c = make("/forbidden")
    c.onError = { _, _, _, f, _ in fatal.value = f; done.signal() }
    c.connect()
    check(wait(done, 5) && fatal.value == true, "403 is fatal")
}
do {
    // Nothing listens on this port of a non-routable address: the connect
    // deadline is the only thing that can end the attempt.
    let done = DispatchSemaphore(value: 0)
    let code = Box("")
    let start = Date()
    let c = make("/", base: "http://10.255.255.1:81", timeoutMs: 500)
    c.onError = { _, _, ec, _, _ in code.value = ec; done.signal() }
    c.connect()
    check(wait(done, 5), "connect timeout fires")
    let elapsed = Date().timeIntervalSince(start)
    check(code.value == "TIMEOUT_ERROR" && elapsed < 2, "TIMEOUT_ERROR in ~0.5s", "(\(code.value), \(elapsed)s)")
}

// ─── 7. Response headers ─────────────────────────────────────────────────────

print("Response headers")
do {
    let done = DispatchSemaphore(value: 0)
    let headers = Box<[String: String]>([:])
    let c = make("/repeated-headers")
    c.onOpen = { _, h in headers.value = h; done.signal() }
    c.connect()
    check(wait(done, 5), "opened")
    let v = headers.value.first { $0.key.lowercased() == "x-repeat" }?.value
    check(v == "a, b", "repeated header joined", "(\(String(describing: v)))")
    c.disconnect()
}

// ─── 8. Detach racing completion ─────────────────────────────────────────────

// NativeSse.mm clears the callbacks from its own queue when JS closes a stream,
// while URLSession may be calling them on the delegate queue because the
// server ended the response at the same moment. Unsynchronised, that crashed
// with EXC_BAD_ACCESS under rapid open/close. Run with STRESS_TSAN=1 to have
// the Thread Sanitizer flag the race itself, not only a lucky crash.
print("Detach racing completion")
do {
    let moduleQueue = DispatchQueue(label: "module")
    let cycles = 300
    let finished = Box(0)
    for _ in 0 ..< cycles {
        let settled = DispatchSemaphore(value: 0)
        let c = make("/once")
        let detach = {
            moduleQueue.async {
                c.onOpen = nil; c.onChunk = nil; c.onError = nil; c.onClose = nil
                c.disconnect()
                settled.signal()
            }
        }
        // Detach as early as possible: /once sends its body and ends the
        // response right after the headers, so completion is in flight.
        c.onOpen = { _, _ in detach() }
        c.onChunk = { _, _ in }
        c.onClose = { finished.mutate { $0 += 1 } }
        c.onError = { _, _, _, _, _ in detach() }
        c.connect()
        _ = wait(settled, 5)
    }
    check(true, "\(cycles) detach/complete races without a crash (\(finished.value) closes seen)")
}

print(failures == 0 ? "\nAll iOS transport checks passed." : "\n\(failures) check(s) FAILED.")
exit(failures == 0 ? 0 : 1)
