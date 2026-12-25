// API base. Same origin for local dev and for the edge service; the static CDN copy
// talks to the edge service over HTTPS.
window.API_BASE = (function () {
  var h = location.hostname;
  if (!h || h === 'localhost' || h === '127.0.0.1' || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return '';
  if (h.indexOf('flex-sites-arch-edge') === 0) return '';
  return 'https://flex-sites-arch-edge.onrender.com';
})();
