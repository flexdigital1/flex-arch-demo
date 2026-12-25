'use strict';
// Stand-in for the database: a separate process with its own data and its own latency.
const http = require('http');
const PORT = Number(process.env.DB_PORT || 4103);
const started = Date.now();

const base = {
  visits: { today: 18432, lastWeek: 15120, growth: 21.9 },
  orders: { today: 214, avgValue: 780, currency: 'EGP' },
  signups: { today: 96, source: 'instagram' },
  carts: { open: 37, abandoned: 11 }
};
const counters = { visits: 0, orders: 0, signups: 0, carts: 0 };

function rowFor(q) {
  const key = base[q] ? q : 'visits';
  counters[key] += 1 + Math.floor(Math.random() * 3);
  const row = { ...base[key], reads: counters[key], fetchedAt: new Date().toISOString() };
  if (key === 'visits') row.today += counters[key];
  if (key === 'orders') row.today += Math.floor(counters[key] / 2);
  if (key === 'signups') row.today += counters[key];
  if (key === 'carts') row.open += counters[key] % 5;
  return row;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') {
    return send(res, 200, { ok: true, pid: process.pid, uptime: Math.round((Date.now() - started) / 1000) });
  }
  if (url.pathname === '/query') {
    const q = url.searchParams.get('q') || 'visits';
    const delay = 35 + Math.floor(Math.random() * 45);
    const scanned = 900 + Math.floor(Math.random() * 1400);
    return setTimeout(() => {
      send(res, 200, { q, row: rowFor(q), scannedRows: scanned, queryMs: delay });
    }, delay);
  }
  send(res, 404, { error: 'not_found' });
});

function send(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': buf.length });
  res.end(buf);
}

server.listen(PORT, '127.0.0.1', () => console.log(`db listening on ${PORT} pid ${process.pid}`));
