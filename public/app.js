'use strict';
(function () {
  var API = (window.API_BASE || '').replace(/\/$/, '');
  var $ = function (id) { return document.getElementById(id); };
  var lastTotal = null;
  var lastEdgeMs = 0;
  var busy = false;
  var sessionStart = null;
  var samples = [];
  var cdnLastMs = null;

  function fmt(n) { return (n || 0).toLocaleString('en-US'); }

  function setNum(el, value, text) {
    if (!el) return;
    var next = text !== undefined ? text : fmt(value);
    if (el.textContent === next) return;
    el.textContent = next;
    el.classList.remove('bump');
    void el.offsetWidth;
    el.classList.add('bump');
  }

  function api(path) { return API + path; }

  async function poll() {
    try {
      var r = await fetch(api('/api/stats'), { cache: 'no-store' });
      var s = await r.json();
      try { render(s); } catch (e) { if (window.console) console.warn('render error', e && e.message); }
      $('liveText').textContent = 'متصل';
    } catch (e) {
      $('liveText').textContent = 'انقطع الاتصال';
    }
  }

  function render(s) {
    var total = s.total || 0;
    if (sessionStart === null) sessionStart = total;
    setNum($('total'), total);
    $('sessionTotal').textContent = fmt(total - sessionStart);
    samples.push(s.rps || 0);
    if (samples.length > 44) samples.shift();
    drawSpark();
    $('rps').textContent = s.rps || 0;
    $('archRate').textContent = s.rps || 0;
    var edge = lastEdgeMs || s.lastEdgeMs || 0;
    if (edge) $('edgeMs').textContent = edge;
    lastTotal = total;

    // LB
    var maxReq = Math.max(1, ...s.servers.map(function (x) { return x.requests || 0; }));
    var box = $('servers');
    var html = '';
    s.servers.forEach(function (srv) {
      var pct = Math.round(((srv.requests || 0) / maxReq) * 100);
      html += '<div class="srv">' +
        '<div class="srv-top">' +
          '<span class="srv-name"><i class="srv-dot ' + (srv.healthy ? '' : 'off') + '"></i>' + srv.id + '</span>' +
          '<span class="srv-meta">' + fmt(srv.requests || 0) + ' طلب · pid ' + (srv.pid || '—') + '</span>' +
        '</div>' +
        '<div class="bar"><i style="width:' + pct + '%"></i></div>' +
      '</div>';
    });
    box.innerHTML = html;
    var a = s.servers[0] ? s.servers[0].requests || 0 : 0;
    var b = s.servers[1] ? s.servers[1].requests || 0 : 0;
    var sum = a + b;
    $('chipLb').textContent = sum ? Math.round((a / sum) * 100) + '/' + Math.round((b / sum) * 100) : '—';
    $('chipApp').textContent = s.servers.filter(function (x) { return x.healthy; }).length + '/2';

    // Redis
    setNum($('hitCount'), s.cache.hits);
    setNum($('missCount'), s.cache.misses);
    $('hitRatio').textContent = (s.cache.ratio || 0) + '%';
    $('hitBar').style.width = Math.min(100, s.cache.ratio || 0) + '%';
    $('redisTag').textContent = s.store === 'redis' ? 'redis' : 'memory';
    $('chipRedis').textContent = (s.cache.ratio || 0) + '%';
    $('redisFine').textContent = 'keys: ' + s.cache.keys + ' · hits ' + s.cache.hits + ' · misses ' + s.cache.misses;

    // Queue
    setNum($('qDepth'), s.queue.depth);
    setNum($('qDone'), s.queue.processed);
    $('qRate').textContent = s.queue.rate || 0;
    $('chipQueue').textContent = s.queue.depth;
    if (s.queue.last) {
      var jobs = $('jobs');
      if (!jobs.dataset.last || jobs.dataset.last !== s.queue.last.id) {
        jobs.dataset.last = s.queue.last.id;
        var el = document.createElement('span');
        el.className = 'job';
        el.textContent = s.queue.last.kind + ' ✓';
        jobs.prepend(el);
        while (jobs.children.length > 6) jobs.lastChild.remove();
      }
    }

    $('chipDb').textContent = s.db && s.db.pid ? 'pid ' + s.db.pid : '—';

    $('footMeta').textContent = 'edge pid ' + s.edgePid + ' · store ' + s.store + ' · region ' + s.region + ' · uptime ' + s.uptime + 's';
  }

  function drawSpark() {
    var el = $('spark');
    if (!el) return;
    var max = Math.max(1, ...samples) * 1.15;
    if (el.children.length !== samples.length) {
      el.innerHTML = samples.map(function () { return '<i></i>'; }).join('');
    }
    for (var i = 0; i < samples.length; i++) {
      el.children[i].style.height = Math.max(3, Math.round((samples[i] / max) * 30)) + 'px';
    }
  }

  async function runLoad(n) {
    if (busy) return;
    busy = true;
    var btn = $('loadBtn');
    btn.disabled = true;
    var label = btn.textContent;
    var keys = ['visits', 'orders', 'signups', 'carts'];
    var i = 0;
    var done = 0;
    var hits = 0;
    var misses = 0;
    var worst = 0;

    async function worker() {
      while (i < n) {
        var k = i++;
        try {
          var r = await fetch(api('/api/data?q=' + keys[k % keys.length]), { cache: 'no-store' });
          var ms = Number(r.headers.get('X-Edge-Ms') || 0);
          if (ms > worst) worst = ms;
          if (r.headers.get('X-Cache') === 'HIT') hits++; else misses++;
        } catch (e) {}
        done++;
        btn.textContent = 'بيشغّل… ' + done + '/' + n;
      }
    }
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker(), worker(), worker()]);
    btn.disabled = false;
    btn.textContent = label;
    lastEdgeMs = worst;
    $('hint').textContent = n + ' طلب خلصوا: ' + hits + ' من الكاش، ' + misses + ' من الداتابيز، وأبطأ طلب ' + worst + ' مللي.';
    busy = false;
    poll();
  }

  async function cacheTest() {
    if (busy) return;
    busy = true;
    var btn = $('cacheBtn');
    btn.disabled = true;
    var seq = [];
    for (var i = 0; i < 6; i++) {
      try {
        var r = await fetch(api('/api/data?q=carts'), { cache: 'no-store' });
        var c = r.headers.get('X-Cache') || '?';
        var ms = r.headers.get('X-Edge-Ms') || '0';
        seq.push(c + ' ' + ms + 'ms');
      } catch (e) { seq.push('ERR'); }
      await new Promise(function (res) { setTimeout(res, 120); });
    }
    $('hint').textContent = 'نفس الطلب 6 مرات: ' + seq.join('  ←  ');
    btn.disabled = false;
    busy = false;
    poll();
  }

  function probeCdn() {
    var t0 = performance.now();
    // no-store bypasses the browser cache so the numbers describe the CDN edge, not the phone
    fetch('cdn-probe.json', { cache: 'no-store' })
      .then(function (r) {
        var ms = Math.round(performance.now() - t0);
        if (cdnLastMs === null) cdnLastMs = ms;
        $('cdnMs').textContent = ms;
        var age = r.headers.get('age');
        $('cdnAge').textContent = age === null ? '0' : age;
        var len = r.headers.get('content-length');
        $('cdnKb').textContent = len ? (Math.round(Number(len) / 102.4) / 10) : '—';
        $('chipCdn').textContent = age === null ? ms + 'ms' : age + 's';
        var rows = [
          ['cache-control', r.headers.get('cache-control') || '—'],
          ['age', r.headers.get('age') || '—'],
          ['etag', r.headers.get('etag') || '—'],
          ['server', r.headers.get('server') || '—'],
          ['x-cache', r.headers.get('x-cache') || r.headers.get('cf-cache-status') || '—']
        ];
        $('cdnHeaders').innerHTML = rows.map(function (row) {
          return '<li><span>' + row[0] + '</span><b>' + row[1] + '</b></li>';
        }).join('');
        $('cdnTag').textContent = r.headers.get('server') || 'CDN';
      })
      .catch(function () {});
  }

  // assets that arrived without a network transfer came from a cache
  function measureCdn() {
    var entries = performance.getEntriesByType('resource').filter(function (e) {
      return /\.(css|js|json|woff2?|png|jpg|svg)(\?|$)/.test(e.name);
    });
    if (!entries.length) return;
    var cached = entries.filter(function (e) { return e.transferSize === 0 && e.decodedBodySize > 0; }).length;
    var box = $('cdnKb');
    if (box) box.title = 'assets ' + entries.length + ' · from cache ' + cached;
  }

  $('loadBtn').addEventListener('click', function () { runLoad(40); });
  $('cacheBtn').addEventListener('click', cacheTest);

  function safe(fn) {
    return function () {
      try { return fn.apply(null, arguments); } catch (e) { if (window.console) console.warn('panel error', e && e.message); }
    };
  }

  window.addEventListener('load', function () {
    safe(probeCdn)();
    safe(measureCdn)();
    poll();
    setInterval(poll, 1200);
    setInterval(safe(probeCdn), 5000);
  });
})();
