/**
 * JS-path microbenchmark: feeds pre-built native chunks through the real
 * NativeSSE (parser, metrics, dispatch) and reports events/s and µs/event.
 *
 *   bash stress/bench/js/build.sh && node [--jitless] stress/bench/js/pipeline.mjs
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { NativeSSE } = require(process.env.BENCH_LIB ?? './out/lib.cjs');

const SCENARIOS = [
  { name: 'small 256B, 8KB chunks', size: 256, n: 40000, chunk: 8192 },
  { name: 'tokens ~60B, 1 event/chunk', size: 60, n: 40000, chunk: 0 },
  { name: 'large 64KB, 16KB chunks', size: 65536, n: 400, chunk: 16384 },
];
const opts = JSON.parse(process.env.BENCH_OPTS ?? '{}');

function build(s) {
  const body = 'x'.repeat(s.size - 24);
  const events = [];
  for (let i = 1; i <= s.n; i++) events.push(`id: ${i}\ndata: ${body}\n\n`);
  if (!s.chunk) return events;
  const all = events.join('');
  const out = [];
  for (let i = 0; i < all.length; i += s.chunk) out.push(all.slice(i, i + s.chunk));
  return out;
}

for (const s of SCENARIOS) {
  const chunks = build(s);
  const runs = [];
  for (let r = 0; r < 5; r++) {
    const sse = new NativeSSE('http://x/stream', opts);
    const id = globalThis.__lastId;
    let got = 0;
    sse.onmessage = () => { got++; };
    for (const f of globalThis.__sse.open) f({ streamId: id, statusCode: 200, headers: { 'content-type': 'text/event-stream' } });
    const t0 = process.hrtime.bigint();
    for (const c of chunks) for (const f of globalThis.__sse.chunk) f({ streamId: id, chunk: c, byteLength: c.length });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (got !== s.n) throw new Error(`${s.name}: got ${got}/${s.n}`);
    sse.close();
    runs.push(ms);
  }
  runs.sort((a, b) => a - b);
  const ms = runs[2];
  console.log(`${s.name.padEnd(30)} ${(s.n / ms * 1000).toFixed(0).padStart(9)} ev/s  ${(ms * 1000 / s.n).toFixed(2).padStart(7)} µs/ev  ${(s.n * s.size / 1048576 / (ms / 1000)).toFixed(0).padStart(5)} MB/s`);
}
