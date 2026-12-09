/**
 * On-device benchmark runner.
 *
 * Serves the SSE scenarios, launches the example app (built in Release with
 * EXPO_PUBLIC_BENCH=1, see stress/bench/README.md), samples the app process's
 * CPU time and resident memory from the host while the app runs each
 * scenario, and writes a report.
 *
 *   node stress/bench/run.mjs --platform ios|android [--port 3100] [--only name,name]
 *
 * The app fetches the scenario list from /bench/plan, so changing scenarios
 * needs no rebuild.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]?.startsWith('--') ? true : all[i + 1] ?? true]);
    return acc;
  }, []),
);
const PLATFORM = args.platform ?? 'ios';
const PORT = Number(args.port ?? 3100);
const APP_ID = args.app ?? 'com.eduardo.ceiia.exampleexpo';
const ONLY = typeof args.only === 'string' ? new Set(args.only.split(',')) : null;
const SAMPLE_MS = 250;

// ─── Scenarios ────────────────────────────────────────────────────────────────

// `fetch` is left out by default: React Native's fetch has no streaming body,
// so the library refuses it at construction. `--transports native,xhr,fetch`
// adds it back for a runtime that has one.
const TRANSPORTS = (typeof args.transports === 'string' ? args.transports : 'native,xhr').split(',');

function buildPlan() {
  const plan = [];
  for (const t of TRANSPORTS) {
    plan.push({ name: `connect:${t}`, kind: 'connect', transport: t, runs: 30, path: '/bench/once' });
  }
  for (const t of TRANSPORTS) {
    plan.push({ name: `burst-small:${t}`, kind: 'stream', transport: t, path: '/bench/burst?n=20000&size=256', expect: 20000, minMs: 6000 });
  }
  for (const t of TRANSPORTS) {
    plan.push({ name: `burst-large:${t}`, kind: 'stream', transport: t, path: '/bench/burst?n=200&size=65536', expect: 200, minMs: 6000 });
  }
  for (const t of TRANSPORTS) {
    plan.push({ name: `rate-100hz:${t}`, kind: 'stream', transport: t, path: '/bench/rate?hz=100&n=1000&size=128', expect: 1000, latency: true });
  }
  plan.push({ name: 'tokens-60hz:native', kind: 'stream', transport: 'native', path: '/bench/tokens?hz=60&n=600', expect: 600, latency: true });
  plan.push({ name: 'tokens-60hz:native+batch', kind: 'stream', transport: 'native', batch: true, path: '/bench/tokens?hz=60&n=600', expect: 600, latency: true });
  plan.push({ name: 'streams-10x20hz:native', kind: 'multi', transport: 'native', streams: 10, path: '/bench/rate?hz=20&n=200&size=128', expect: 200, latency: true });
  plan.push({ name: 'churn:native', kind: 'churn', transport: 'native', minMs: 8000, path: '/bench/once' });
  return ONLY ? plan.filter((s) => ONLY.has(s.name) || ONLY.has(s.name.split(':')[0])) : plan;
}

// ─── SSE routes ───────────────────────────────────────────────────────────────

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  'X-Accel-Buffering': 'no',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => 'x'.repeat(Math.max(0, n));

function startId(req) {
  const last = Number(req.headers['last-event-id']);
  return Number.isFinite(last) && last > 0 ? last + 1 : 1;
}

async function write(res, text) {
  if (res.writableEnded || res.destroyed) return false;
  if (!res.write(Buffer.from(text, 'utf8'))) await new Promise((r) => res.once('drain', r));
  return !res.destroyed;
}

async function done(res) {
  await write(res, 'event: done\ndata: end\n\n');
  res.end();
}

const routes = {
  '/bench/once': (_req, res) => {
    res.writeHead(200, SSE_HEADERS);
    res.end(`id: 1\ndata: ${Date.now()}|1|\n\nevent: done\ndata: end\n\n`);
  },

  /** n events of `size` payload bytes, as fast as the socket takes them. */
  '/bench/burst': async (req, res, q) => {
    const n = Number(q.get('n')), size = Number(q.get('size'));
    res.writeHead(200, SSE_HEADERS);
    const body = pad(size - 20);
    for (let i = startId(req); i <= n; i++) {
      if (!(await write(res, `id: ${i}\ndata: ${Date.now()}|${i}|${body}\n\n`))) return;
    }
    await done(res);
  },

  /** n events at a fixed rate; payload starts with the send time for latency. */
  '/bench/rate': async (req, res, q) => {
    const hz = Number(q.get('hz')), n = Number(q.get('n')), size = Number(q.get('size'));
    res.writeHead(200, SSE_HEADERS);
    const body = pad(size - 20);
    const t0 = Date.now();
    for (let i = startId(req); i <= n; i++) {
      const due = t0 + (i - 1) * (1000 / hz);
      const wait = due - Date.now();
      if (wait > 0) await sleep(wait);
      if (!(await write(res, `id: ${i}\ndata: ${Date.now()}|${i}|${body}\n\n`))) return;
    }
    await done(res);
  },

  /** LLM-style token stream: tiny JSON events at a steady rate. */
  '/bench/tokens': async (req, res, q) => {
    const hz = Number(q.get('hz')), n = Number(q.get('n'));
    const words = ['The', ' quick', ' brown', ' fox', ' jumps', ' over', ' the', ' lazy', ' dog', '.'];
    res.writeHead(200, SSE_HEADERS);
    const t0 = Date.now();
    for (let i = startId(req); i <= n; i++) {
      const wait = t0 + (i - 1) * (1000 / hz) - Date.now();
      if (wait > 0) await sleep(wait);
      const json = JSON.stringify({ t: Date.now(), i, delta: words[i % words.length] });
      if (!(await write(res, `id: ${i}\nevent: token\ndata: ${json}\n\n`))) return;
    }
    await done(res);
  },
};

// ─── Process sampling ─────────────────────────────────────────────────────────

const sh = (cmd, a) => execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function parseCpuTime(s) {
  // macOS ps `time`: [[dd-]hh:]mm:ss.cc
  const parts = s.trim().split(':').map(Number);
  return parts.reduce((acc, p) => acc * 60 + p, 0) * 1000;
}

const sampler = {
  ios: {
    launch() {
      try { sh('xcrun', ['simctl', 'terminate', 'booted', APP_ID]); } catch { /* not running */ }
      const out = sh('xcrun', ['simctl', 'launch', 'booted', APP_ID]);
      return Number(out.trim().split(':').pop());
    },
    sample(pid) {
      const [time, rss] = sh('ps', ['-o', 'time=,rss=', '-p', String(pid)]).trim().split(/\s+/);
      return { cpuMs: parseCpuTime(time), rssKb: Number(rss) };
    },
    stop() { try { sh('xcrun', ['simctl', 'terminate', 'booted', APP_ID]); } catch { /* gone */ } },
  },
  android: {
    launch() {
      sh('adb', ['reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
      sh('adb', ['shell', 'am', 'force-stop', APP_ID]);
      sh('adb', ['shell', 'am', 'start', '-n', `${APP_ID}/.MainActivity`]);
      for (let i = 0; i < 50; i++) {
        try {
          const pid = Number(sh('adb', ['shell', 'pidof', APP_ID]).trim());
          if (pid) return pid;
        } catch { /* not yet */ }
        execFileSync('sleep', ['0.1']);
      }
      throw new Error('app did not start');
    },
    sample(pid) {
      const out = sh('adb', ['shell', `cat /proc/${pid}/stat; grep VmRSS /proc/${pid}/status`]);
      const [stat, rssLine] = out.trim().split('\n');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // fields after ")" start at #3 (state): utime is #14, stime #15; CLK_TCK 100
      const ticks = Number(f[11]) + Number(f[12]);
      return { cpuMs: ticks * 10, rssKb: Number(rssLine.match(/(\d+)/)[1]) };
    },
    stop() { try { sh('adb', ['shell', 'am', 'force-stop', APP_ID]); } catch { /* gone */ } },
  },
}[PLATFORM];

// ─── Run ──────────────────────────────────────────────────────────────────────

const plan = buildPlan();
const samples = [];
const marks = [];
let current = null;   // scenario being served to the app right now
let finish = () => {};

// Each scenario runs in a fresh app process: a few seconds idle first (the
// baseline), then the scenario. Memory left over from an earlier scenario
// cannot be charged to the next one that way.
const WARMUP = { name: 'baseline', kind: 'idle', durationMs: 3000 };

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; });
    req.on('end', () => resolve(s ? JSON.parse(s) : {}));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/bench/plan') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ platform: PLATFORM, scenarios: current ? [WARMUP, current] : [] }));
    return;
  }
  if (url.pathname === '/bench/time') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(String(Date.now()));
    return;
  }
  if (url.pathname === '/bench/mark' && req.method === 'POST') {
    const body = await readBody(req);
    const phase = body.phase === 'baseline' ? `${current?.name}#baseline` : body.phase;
    marks.push({ ...body, phase, at: Date.now() });
    if (body.phase !== 'baseline') {
      const tag = body.event === 'end' ? summarizeInline(body) : '';
      if (body.event === 'info') console.log(`[bench] clock offset ${body.clock.offset.toFixed(1)} ms (rtt ${body.clock.rtt} ms)`);
      else if (body.event !== 'finished') console.log(`[bench] ${body.event.padEnd(5)} ${phase}${tag}`);
    }
    res.writeHead(204).end();
    if (body.event === 'finished') finish();
    return;
  }
  const route = routes[url.pathname];
  if (!route) { res.writeHead(404).end(); return; }
  req.on('close', () => {});
  Promise.resolve(route(req, res, url.searchParams)).catch(() => res.end());
});
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
console.log(`[bench] ${PLATFORM}: ${plan.length} scenarios on 127.0.0.1:${PORT}, fresh app per scenario`);

function summarizeInline(b) {
  const r = b.result ?? {};
  if (r.error) return `  ✗ ${r.error}`;
  const bits = [];
  if (r.eventsPerSec) bits.push(`${Math.round(r.eventsPerSec)} ev/s`);
  if (r.mbPerSec >= 0.1) bits.push(`${r.mbPerSec.toFixed(1)} MB/s`);
  if (r.latency) bits.push(`lat p50 ${r.latency.p50}ms p99 ${r.latency.p99}ms`);
  if (r.openMs) bits.push(`open p50 ${r.openMs.p50}ms`);
  if (r.loopLag) bits.push(`JS lag max ${r.loopLag.max}ms`);
  return bits.length ? `  ${bits.join(', ')}` : '';
}

const TIMEOUT_MS = Number(args.timeout ?? 5 * 60_000);
for (const scenario of plan) {
  current = scenario;
  const finished = new Promise((r) => { finish = r; });
  const pid = sampler.launch();
  const timer = setInterval(() => {
    try { samples.push({ at: Date.now(), scenario: scenario.name, ...sampler.sample(pid) }); } catch { /* gone */ }
  }, SAMPLE_MS);
  let timeoutId;
  const timedOut = new Promise((r) => { timeoutId = setTimeout(() => { console.log(`[bench] ${scenario.name} timed out`); r(); }, TIMEOUT_MS); });
  await Promise.race([finished, timedOut]);
  clearTimeout(timeoutId);
  clearInterval(timer);
  sampler.stop();
  await sleep(1000);
}
server.close();

// ─── Report ──────────────────────────────────────────────────────────────────

function window(name, from, to) {
  const inside = samples.filter((s) => s.scenario === name && s.at >= from && s.at <= to);
  if (inside.length < 2) return null;
  const a = inside[0], b = inside[inside.length - 1];
  return {
    cpuPct: +(((b.cpuMs - a.cpuMs) / (b.at - a.at)) * 100).toFixed(1),
    rssStartMb: +(a.rssKb / 1024).toFixed(1),
    rssPeakMb: +(Math.max(...inside.map((s) => s.rssKb)) / 1024).toFixed(1),
    rssEndMb: +(b.rssKb / 1024).toFixed(1),
  };
}

const rows = [];
for (const s of plan) {
  const start = marks.find((m) => m.phase === s.name && m.event === 'start');
  const end = marks.find((m) => m.phase === s.name && m.event === 'end');
  const bStart = marks.find((m) => m.phase === `${s.name}#baseline` && m.event === 'start');
  const bEnd = marks.find((m) => m.phase === `${s.name}#baseline` && m.event === 'end');
  rows.push({
    name: s.name,
    result: end?.result ?? null,
    baseline: bStart && bEnd ? window(s.name, bStart.at, bEnd.at) : null,
    process: start && end ? window(s.name, start.at, end.at) : null,
  });
}

const device = marks.find((m) => m.event === 'finished')?.device ?? null;

const report = { platform: PLATFORM, device, at: new Date().toISOString(), rows, samples, marks };
const outDir = path.join(here, 'results');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `${PLATFORM}-${report.at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

const fmt = (v, d = 0) => (v == null ? '—' : typeof v === 'number' ? v.toFixed(d) : String(v));
console.log(`\n| scenario | ev/s | MB/s | latency p50/p95/p99 ms | open p50/p95 ms | JS lag p95/max ms | CPU % (idle) | RSS idle→peak MB (+Δ) | JS heap MB |`);
console.log(`|---|---|---|---|---|---|---|---|---|`);
for (const r of rows) {
  const x = r.result ?? {};
  const p = r.process, b = r.baseline;
  const rss = p && b ? `${b.rssEndMb}→${p.rssPeakMb} (+${(p.rssPeakMb - b.rssEndMb).toFixed(1)})` : '—';
  const heap = x.heapBeforeMb != null ? `${x.heapBeforeMb}→${x.heapAfterMb}` : fmt(x.heapMb, 1);
  console.log(`| ${r.name}${x.error ? ` ✗ ${x.error}` : ''} | ${fmt(x.eventsPerSec)} | ${x.mbPerSec >= 0.1 ? x.mbPerSec.toFixed(1) : '—'} | ${x.latency ? `${x.latency.p50}/${x.latency.p95}/${x.latency.p99}` : '—'} | ${x.openMs ? `${x.openMs.p50}/${x.openMs.p95}` : '—'} | ${x.loopLag ? `${x.loopLag.p95}/${x.loopLag.max}` : '—'} | ${fmt(p?.cpuPct, 1)} (${fmt(b?.cpuPct, 1)}) | ${rss} | ${heap} |`);
}
console.log(`\n[bench] report: ${outFile}`);
