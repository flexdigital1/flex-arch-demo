'use strict';
// flex.sites architecture demo
// Browser -> CDN (static site) -> this edge service:
//   load balancer -> app-a / app-b -> (Redis cache | db)
//   every request also drops a job on the queue, consumed by the worker below.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createStore } = require('./lib/store');

const PORT = Number(process.env.PORT || 8080);
const ORIGIN_PORTS = (process.env.ORIGIN_PORTS || '4101,4102').split(',').map(Number);
const DB_PORT = Number(process.env.DB_PORT || 4103);
const SPAWN = process.env.NO_SPAWN !== '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const store = createStore(process.env.REDIS_URL);
const startedAt = Date.now();

const servers = ORIGIN_PORTS.map((port, i) => ({
  id: 'app-' + String.fromCharCode(97 + i),
  port,
  healthy: false,
  pid: null,
  uptime: 0,
  inflight: 0,
  lastCheckMs: 0
}));
let rr = 0;
const requestTimes = [];
let lastEdgeMs = 0;
const processedTimes = [];
let restarts = 0;

// ---------- child processes ----------
function launch(file, env, label) {
  const child = spawn(process.execPath, [path.join(__dirname, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.stdout.write(`[${label}] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[${label}] ${d}`));
  child.on('exit', (code) => {
    if (!SPAWN) return;
    console.error(`[${label}] exited with ${code}; restarting`);
    if (restarts++ < 50) setTimeout(() => launch(file, env, label), 800);
  });
  return child;
}

if (SPAWN) {
  launch('db.js', { DB_PORT: String(DB_PORT) }, 'db');
  ORIGIN_PORTS.forEach((port, i) => {
    const id = 'app-' + String.fromCharCode(97 + i);
    launch('origin.js', { APP_ID: id, ORIGIN_PORT: String(port), DB_URL: `http://127.0.0.1:${DB_PORT}` }, id);
  });
}

// ---------- load balancer ----------
function pickServer() {
  const live = servers.filter((s) => s.healthy);
  if (!live.length) return null;
  const target = live[rr % live.length];
  rr += 1;
  return target;
}

async function healthCheck() {
  await Promise.all(
    servers.map(async (s) => {
      const t0 = Date.now();
      try {
        const r = await fetch(`http://127.0.0.1:${s.port}/health`, { signal: AbortSignal.timeout(1500) });
        const j = await r.json();
        s.healthy = r.ok;
        s.pid = j.pid;
        s.uptime = j.uptime;
      } catch (_) {
        s.healthy = false;
      } finally {
        s.lastCheckMs = Date.now() - t0;
      }
    })
  );
}
let healthRunning = false;
async function ensureHealth() {
  if (healthRunning) return;
  healthRunning = true;
  try { await healthCheck(); } finally { healthRunning = false; }
}
(async () => {
  for (let i = 0; i < 40; i++) {
    await ensureHealth();
    if (servers.every((s) => s.healthy)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log('[edge] origins ready:', servers.map((s) => s.id + '=' + s.healthy).join(' '));
})();
setInterval(ensureHealth, 5000);

// ---------- queue worker ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function workerLoop() {
  for (;;) {
    try {
      const item = await store.brpop('queue:jobs', 2);
      if (!item) continue;
      let job = {};
      try { job = JSON.parse(item[1]); } catch (_) {}
      await sleep(25 + Math.random() * 55);
      await store.incr('stats:queue:processed');
      processedTimes.push(Date.now());
      await store.set('queue:last', JSON.stringify({ id: job.id, kind: job.kind, doneAt: Date.now() }));
    } catch (e) {
      console.error('[worker]', e.message);
      await sleep(1000);
    }
  }
}
workerLoop();

// ---------- helpers ----------
function sendJson(res, code, body, extraHeaders) {
  const buf = Buffer.from(JSON.stringify(body));
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'X-Served-By, X-Cache, X-Origin-Ms, X-Edge-Ms, X-Job-Id',
    ...(extraHeaders || {})
  };
  res.writeHead(code, headers);
  res.end(buf);
}

function rate(times, windowMs) {
  const cutoff = Date.now() - windowMs;
  while (times.length && times[0] < cutoff) times.shift();
  return Math.round((times.length / (windowMs / 1000)) * 10) / 10;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    const index = path.join(PUBLIC_DIR, 'index.html');
    if (!fs.existsSync(index)) { res.writeHead(404); return res.end('not found'); }
    return stream(index);
  }
  return stream(filePath);

  function stream(p) {
    const ext = path.extname(p).toLowerCase();
    const isHtml = ext === '.html';
    const body = fs.readFileSync(p);
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': isHtml ? 'public, max-age=30' : 'public, max-age=600',
      etag: `"${require('crypto').createHash('sha1').update(body).digest('hex').slice(0, 16)}"`
    });
    res.end(body);
  }
}

// ---------- api ----------
async function handleData(req, res, url) {
  const q = (url.searchParams.get('q') || 'visits').slice(0, 40);
  const t0 = Date.now();
  let target = pickServer();
  if (!target) {
    await ensureHealth();
    target = pickServer();
  }
  if (!target) return sendJson(res, 503, { error: 'no_healthy_origin' });

  let out = null;
  target.inflight += 1;
  try {
    const r = await fetch(`http://127.0.0.1:${target.port}/data?q=${encodeURIComponent(q)}`, {
      signal: AbortSignal.timeout(10000)
    });
    out = await r.json();
  } catch (e) {
    target.healthy = false;
  } finally {
    target.inflight -= 1;
  }
  if (!out) return sendJson(res, 502, { error: 'origin_failed', server: target.id });

  const jobId = 'job-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // queue + counters are fired without awaiting: the client should not wait on Redis round trips
  store.rpush('queue:jobs', JSON.stringify({ id: jobId, kind: 'email+analytics', q, at: Date.now() }));
  store.incr('stats:queue:enqueued');
  store.incr('stats:requests');

  requestTimes.push(Date.now());
  const edgeMs = Date.now() - t0;
  lastEdgeMs = edgeMs;
  const cache = out.source === 'redis' ? 'HIT' : 'MISS';
  return sendJson(res, 200, {
    ...out,
    edge: { ms: edgeMs, server: target.id, cache, jobId, at: new Date().toISOString() }
  }, {
    'X-Served-By': target.id,
    'X-Cache': cache,
    'X-Origin-Ms': String(out.ms || 0),
    'X-Edge-Ms': String(edgeMs),
    'X-Job-Id': jobId
  });
}

async function dbHealth() {
  try {
    const r = await fetch(`http://127.0.0.1:${DB_PORT}/health`, { signal: AbortSignal.timeout(1200) });
    return await r.json();
  } catch (_) {
    return { ok: false };
  }
}

async function handleStats(req, res) {
  const [total, a, b, hits, misses, enqueued, processed, depth, last, keys, db] = await Promise.all([
    store.get('stats:requests'),
    store.get('stats:origin:app-a'),
    store.get('stats:origin:app-b'),
    store.get('stats:cache:hit'),
    store.get('stats:cache:miss'),
    store.get('stats:queue:enqueued'),
    store.get('stats:queue:processed'),
    store.llen('queue:jobs'),
    store.get('queue:last'),
    store.dbsize(),
    dbHealth()
  ]);
  const h = Number(hits || 0);
  const m = Number(misses || 0);
  return sendJson(res, 200, {
    ok: true,
    now: Date.now(),
    store: store.kind,
    region: process.env.RENDER_REGION || process.env.REGION || 'local',
    uptime: Math.round((Date.now() - startedAt) / 1000),
    total: Number(total || 0),
    rps: rate(requestTimes, 5000),
    lastEdgeMs,
    edgePid: process.pid,
    servers: servers.map((s) => ({
      id: s.id,
      port: s.port,
      pid: s.pid,
      healthy: s.healthy,
      inflight: s.inflight,
      requests: Number(s.id === 'app-a' ? a || 0 : b || 0),
      checkMs: s.lastCheckMs
    })),
    db: { pid: db.pid || null, ok: !!db.ok, uptime: db.uptime || 0 },
    cache: {
      hits: h,
      misses: m,
      ratio: h + m ? Math.round((h / (h + m)) * 1000) / 10 : 0,
      keys: Number(keys || 0)
    },
    queue: {
      enqueued: Number(enqueued || 0),
      processed: Number(processed || 0),
      depth: Number(depth || 0),
      rate: rate(processedTimes, 5000),
      last: last ? JSON.parse(last) : null
    }
  });
}

// ---------- http ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET,OPTIONS'
      });
      return res.end();
    }
    if (url.pathname === '/api/data') return await handleData(req, res, url);
    if (url.pathname === '/api/stats') return await handleStats(req, res);
    if (url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        uptime: Math.round((Date.now() - startedAt) / 1000),
        store: store.kind,
        origins: servers.map((s) => ({ id: s.id, healthy: s.healthy }))
      });
    }
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    console.error('[edge]', e);
    return sendJson(res, 500, { error: 'edge_error', message: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`edge listening on ${PORT} pid ${process.pid}`));

process.on('SIGTERM', () => {
  server.close();
  store.close();
  process.exit(0);
});
