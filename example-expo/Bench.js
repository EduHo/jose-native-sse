/**
 * On-device benchmark screen. Runs only in a build made with
 * EXPO_PUBLIC_BENCH=1 and talks to stress/bench/run.mjs on the host
 * (127.0.0.1:3100; Android reaches it through `adb reverse`).
 *
 * Fetches the scenario list from the runner, runs each one, and posts the
 * measurements back. The runner samples process CPU and memory meanwhile.
 */
import React, { useEffect, useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { NativeSSE } from 'jose-native-sse';

const BASE = 'http://127.0.0.1:3100';
const STREAM_TIMEOUT_MS = 180_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentiles(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  return { p50: at(50), p95: at(95), p99: at(99), max: s[s.length - 1], avg: Math.round(avg * 10) / 10, n: s.length };
}

function jsHeapMb() {
  const stats = global.HermesInternal?.getInstrumentedStats?.();
  // Live bytes, not js_heapSize (the reserved segment size, which barely moves).
  return stats ? Math.round((stats.js_allocatedBytes / 1048576) * 100) / 100 : null;
}

/** JS event-loop lag: how late a 10 ms interval fires while work is running. */
function lagMeter() {
  const lags = [];
  let last = Date.now();
  const id = setInterval(() => {
    const now = Date.now();
    lags.push(Math.max(0, now - last - 10));
    last = now;
  }, 10);
  // Stop after a short pause, so a tick held back by a fully busy JS thread
  // still fires and the block is counted.
  return async () => { await sleep(30); clearInterval(id); return percentiles(lags); };
}

async function mark(phase, event, extra = {}) {
  try {
    await fetch(`${BASE}/bench/mark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phase, event, ...extra }),
    });
  } catch { /* runner gone */ }
}

/**
 * Device clock minus host clock, from the fastest of several round trips.
 * The Android emulator's clock can be tens of seconds off the host's, and
 * latency compares a host timestamp with a device one.
 */
async function clockOffset() {
  let best = null;
  for (let i = 0; i < 20; i++) {
    const t0 = Date.now();
    const host = Number(await (await fetch(`${BASE}/bench/time`)).text());
    const t1 = Date.now();
    if (!best || t1 - t0 < best.rtt) best = { rtt: t1 - t0, offset: (t0 + t1) / 2 - host };
  }
  return best;
}

let OFFSET = 0;

function sendTime(data) {
  if (data[0] === '{') return JSON.parse(data).t;
  return Number(data.slice(0, data.indexOf('|')));
}

/**
 * Opens one stream and resolves when the server's `done` event arrives.
 * Measures what the app sees: arrival time of each event, bytes, latency.
 */
function runStream(s, onProgress) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let tOpen = null, tFirst = null, received = 0, payloadBytes = 0;
    const latencies = [];
    let sse;
    const finish = (error) => {
      clearTimeout(timeout);
      const tEnd = Date.now();
      const metrics = sse?.getMetrics();
      sse?.close();
      const secs = (tEnd - (tOpen ?? t0)) / 1000;
      const bytes = metrics?.bytesReceived || payloadBytes;
      resolve({
        error,
        received,
        openMs: tOpen != null ? tOpen - t0 : null,
        firstEventMs: tFirst != null ? tFirst - t0 : null,
        durationMs: tEnd - t0,
        eventsPerSec: received / secs,
        mbPerSec: bytes / 1048576 / secs,
        bytes,
        reconnects: metrics?.reconnectCount ?? 0,
        latency: s.latency ? percentiles(latencies) : null,
        _latencies: s.latency ? latencies : undefined,
      });
    };
    const timeout = setTimeout(() => finish(`timeout after ${received} events`), STREAM_TIMEOUT_MS);
    const onEvent = (e) => {
      const now = Date.now();
      if (tFirst == null) tFirst = now;
      received++;
      payloadBytes += e.data.length;
      if (s.latency) latencies.push(now - OFFSET - sendTime(e.data));
      if (onProgress && received % 1000 === 0) onProgress(received);
    };
    try {
      sse = new NativeSSE(`${BASE}${s.path}`, {
        transport: s.transport,
        reconnectPolicy: { type: 'fixed', intervalMs: 500 },
        batch: s.batch ? { enabled: true } : undefined,
      });
    } catch (e) {
      finish(String(e?.message ?? e).slice(0, 120));
      return;
    }
    sse.onopen = () => { if (tOpen == null) tOpen = Date.now(); };
    sse.addEventListener('message', onEvent);
    sse.addEventListener('token', onEvent);
    sse.addEventListener('done', () => finish(null));
    sse.onerror = (err) => { if (!err.retryable) finish(`${err.code}: ${err.message}`.slice(0, 120)); };
  });
}

async function runScenario(s, setStatus) {
  switch (s.kind) {
    case 'idle':
      await sleep(s.durationMs);
      return {};

    case 'stream': {
      // Repeat until the phase lasts long enough for the host CPU sampler.
      const lag = lagMeter();
      const t0 = Date.now();
      const runs = [];
      do {
        const r = await runStream(s, (n) => setStatus(`${s.name}: ${n}`));
        runs.push(r);
        if (r.error) break;
      } while (Date.now() - t0 < (s.minMs ?? 0));
      const busy = runs.reduce((a, r) => a + r.durationMs, 0) / 1000;
      const received = runs.reduce((a, r) => a + r.received, 0);
      const bytes = runs.reduce((a, r) => a + r.bytes, 0);
      const lats = runs.flatMap((r) => r._latencies ?? []);
      return {
        error: runs.find((r) => r.error)?.error ?? null,
        runs: runs.length,
        received,
        eventsPerSec: received / busy,
        mbPerSec: bytes / 1048576 / busy,
        reconnects: runs.reduce((a, r) => a + r.reconnects, 0),
        latency: s.latency ? percentiles(lats) : null,
        loopLag: await lag(),
      };
    }

    case 'multi': {
      const lag = lagMeter();
      const t0 = Date.now();
      const all = await Promise.all(Array.from({ length: s.streams }, () => runStream(s)));
      const secs = (Date.now() - t0) / 1000;
      const lat = all.flatMap((r) => (r.latency ? [r.latency] : []));
      for (const r of all) delete r._latencies;
      return {
        error: all.find((r) => r.error)?.error ?? null,
        received: all.reduce((a, r) => a + r.received, 0),
        eventsPerSec: all.reduce((a, r) => a + r.received, 0) / secs,
        // per-stream percentiles; report the worst stream
        latency: lat.length ? {
          p50: Math.max(...lat.map((l) => l.p50)),
          p95: Math.max(...lat.map((l) => l.p95)),
          p99: Math.max(...lat.map((l) => l.p99)),
          max: Math.max(...lat.map((l) => l.max)),
        } : null,
        loopLag: await lag(),
      };
    }

    case 'connect': {
      const opens = [], firsts = [];
      let error = null;
      for (let i = 0; i < s.runs && !error; i++) {
        const r = await runStream(s);
        if (r.error) error = r.error;
        else { opens.push(r.openMs); firsts.push(r.firstEventMs); }
      }
      return { error, openMs: percentiles(opens), firstEventMs: percentiles(firsts) };
    }

    case 'churn': {
      const heapBefore = jsHeapMb();
      let error = null;
      let cycles = 0;
      const t0 = Date.now();
      while (!error && Date.now() - t0 < (s.minMs ?? 0)) {
        const r = await runStream(s);
        if (r.error) error = r.error;
        if (++cycles % 200 === 0) setStatus(`${s.name}: ${cycles}`);
      }
      // Give the GC a chance before reading the heap again.
      global.gc?.();
      await sleep(500);
      return { error, cycles, cyclesPerSec: cycles / ((Date.now() - t0 - 500) / 1000), heapBeforeMb: heapBefore, heapAfterMb: jsHeapMb() };
    }

    default:
      return { error: `unknown kind ${s.kind}` };
  }
}

export default function Bench() {
  const [lines, setLines] = useState(['loading plan…']);
  const [status, setStatus] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let plan;
      for (;;) {
        try { plan = await (await fetch(`${BASE}/bench/plan`)).json(); break; }
        catch { setStatus('waiting for runner on :3100'); await sleep(1000); }
        if (cancelled) return;
      }
      const clock = await clockOffset();
      OFFSET = clock.offset;
      await mark('clock', 'info', { clock });
      for (const s of plan.scenarios) {
        if (cancelled) return;
        setStatus(s.name);
        await mark(s.name, 'start', { heapMb: jsHeapMb() });
        const result = await runScenario(s, setStatus);
        result.heapMb = jsHeapMb();
        await mark(s.name, 'end', { result });
        setLines((l) => [...l, `${s.name}: ${result.error ? `✗ ${result.error}` : 'ok'}`]);
        await sleep(1000); // let the sampler see a quiet gap between phases
      }
      await mark('all', 'finished', {
        device: {
          os: Platform.OS,
          version: Platform.Version,
          model: Platform.constants?.Model ?? Platform.constants?.model ?? null,
          hermes: !!global.HermesInternal,
          dev: __DEV__,
        },
      });
      setStatus('finished');
    })();
    return () => { cancelled = true; };
  }, []);

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root}>
        <Text style={styles.title}>jose-native-sse bench</Text>
        <Text style={styles.status}>{status}</Text>
        <ScrollView>{lines.map((l, i) => <Text key={i} style={styles.line}>{l}</Text>)}</ScrollView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 16, backgroundColor: '#fff' },
  title: { fontSize: 20, fontWeight: '600' },
  status: { marginVertical: 8, color: '#555' },
  line: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12 },
});
