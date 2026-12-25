'use strict';
// Thin cache/queue store. Uses real Redis when REDIS_URL is set (Render Key Value),
// and an in-process fallback so the demo never hard-crashes if the cache restarts.
const Redis = require('ioredis');

function memoryStore() {
  const kv = new Map();
  const lists = new Map();
  const now = () => Date.now();
  const api = {
    kind: 'memory',
    async get(k) {
      const e = kv.get(k);
      if (!e) return null;
      if (e.exp && e.exp < now()) { kv.delete(k); return null; }
      return e.v;
    },
    async set(k, v) { kv.set(k, { v: String(v) }); return 'OK'; },
    async setex(k, ttl, v) { kv.set(k, { v: String(v), exp: now() + ttl * 1000 }); return 'OK'; },
    async incr(k) {
      const cur = Number((await api.get(k)) || 0) + 1;
      kv.set(k, { v: String(cur) });
      return cur;
    },
    async rpush(k, v) {
      const l = lists.get(k) || [];
      l.push(String(v));
      lists.set(k, l);
      return l.length;
    },
    async llen(k) { return (lists.get(k) || []).length; },
    async brpop(k, timeoutSec) {
      const deadline = now() + Math.max(1, timeoutSec) * 1000;
      for (;;) {
        const l = lists.get(k) || [];
        if (l.length) { const v = l.shift(); lists.set(k, l); return [k, v]; }
        if (now() > deadline) return null;
        await new Promise(r => setTimeout(r, 40));
      }
    },
    async dbsize() { return kv.size; },
    async ping() { return 'PONG'; },
    async close() {}
  };
  return api;
}

function redisStore(url) {
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    connectTimeout: 4000,
    retryStrategy: (t) => Math.min(t * 200, 2000)
  });
  const blocker = client.duplicate();
  client.on('error', (e) => console.error('[redis]', e.message));
  blocker.on('error', (e) => console.error('[redis-block]', e.message));

  const wrap = async (fn, fallback) => {
    try { return await fn(); } catch (e) { console.error('[redis-op]', e.message); return fallback; }
  };
  return {
    kind: 'redis',
    get: (k) => wrap(() => client.get(k), null),
    set: (k, v) => wrap(() => client.set(k, v), 'OK'),
    setex: (k, ttl, v) => wrap(() => client.setex(k, ttl, v), 'OK'),
    incr: (k) => wrap(() => client.incr(k), 0),
    rpush: (k, v) => wrap(() => client.rpush(k, v), 0),
    llen: (k) => wrap(() => client.llen(k), 0),
    brpop: (k, t) => wrap(() => blocker.brpop(k, t), null),
    dbsize: () => wrap(() => client.dbsize(), 0),
    ping: () => wrap(() => client.ping(), 'ERR'),
    close: () => { try { client.disconnect(); blocker.disconnect(); } catch (_) {} }
  };
}

function createStore(url) {
  if (!url) return memoryStore();
  return redisStore(url);
}

module.exports = { createStore };
