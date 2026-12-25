'use strict';
// One app server. Two of these run behind the load balancer.
const http = require('http');
const { createStore } = require('./lib/store');

const APP_ID = process.env.APP_ID || 'app-a';
const PORT = Number(process.env.ORIGIN_PORT || 4101);
const DB_URL = process.env.DB_URL || 'http://127.0.0.1:4103';
const store = createStore(process.env.REDIS_URL);
const started = Date.now();
const CACHE_TTL = Number(process.env.CACHE_TTL || 20);
const inflight = new Map(); // single-flight: one DB read per key even under a burst

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') {
      return send(res, 200, { ok: true, id: APP_ID, pid: process.pid, uptime: Math.round((Date.now() - started) / 1000) });
    }
    if (url.pathname === '/data') {
      const q = (url.searchParams.get('q') || 'visits').slice(0, 40);
      const key = `cache:${q}`;
      const t0 = Date.now();

      const cached = await store.get(key);
      if (cached) {
        await store.incr('stats:cache:hit');
        await store.incr(`stats:origin:${APP_ID}`);
        return send(res, 200, {
          server: APP_ID, pid: process.pid, source: 'redis', cacheKey: key,
          ms: Date.now() - t0, data: JSON.parse(cached)
        });
      }

      await store.incr('stats:cache:miss');
      let pending = inflight.get(key);
      if (!pending) {
        pending = (async () => {
          const dbRes = await fetch(`${DB_URL}/query?q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(4000) });
          const dbData = await dbRes.json();
          await store.setex(key, CACHE_TTL, JSON.stringify(dbData));
          return dbData;
        })().finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      const dbData = await pending;
      await store.incr(`stats:origin:${APP_ID}`);
      return send(res, 200, {
        server: APP_ID, pid: process.pid, source: 'db', cacheKey: key,
        ms: Date.now() - t0, data: dbData
      });
    }
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    send(res, 500, { error: 'origin_error', message: e.message, server: APP_ID });
  }
});

function send(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length });
  res.end(buf);
}

server.listen(PORT, '127.0.0.1', () => console.log(`${APP_ID} listening on ${PORT} pid ${process.pid}`));
