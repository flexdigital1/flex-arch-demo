# flex.sites — architecture demo

A live demo site that proves the stack behind it, not a mockup:

- **CDN** — the page is a static site served from Render's CDN.
- **Load balancer** — `server.js` round-robins every API request across two app servers and drops a failed one out of rotation.
- **Two app servers** — `origin.js` runs twice (app-a, app-b), each with its own PID and port.
- **Redis cache** — `origin.js` reads through Render Key Value (Valkey) with a 20s TTL and single-flight so a burst causes one database read.
- **Queue** — every request pushes a job to a Redis list; a worker in the edge process drains it in the background.
- **Database** — `db.js`, a separate process with its own data and 35-80ms query latency.

Every number on the page comes from those processes: `/api/stats` reads the live counters out of Redis.

## Run locally

```bash
npm install
redis-server --port 6399 &
REDIS_URL=redis://127.0.0.1:6399 PORT=8080 node server.js
# open http://127.0.0.1:8080
```

Without `REDIS_URL` the store falls back to in-process memory (fine for a quick look, but the
two app servers then stop sharing counters).

## Deploy

`render.yaml` is a Render Blueprint: one free web service (edge + two app processes + worker),
one free Key Value instance, and one free static site for the CDN copy.
