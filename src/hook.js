/* Ara Durak · hook (runs in the page's own JS world)
 * Reads ebilet's answers to the searches you make and hands them to the
 * extension. It sends nothing anywhere and changes no request. */
(() => {
  'use strict';
  if (window.__araDurakHook) return;
  window.__araDurakHook = true;

  // ".../train/train-availability", not ".../train/multiple-train-availability"
  const MATCH = /\/train\/train-availability(?:[?#]|$)/;
  const post = (body, status, text) =>
    window.postMessage({ araDurak: 'search', body, status, text }, location.origin);

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__araDurak = String(method).toUpperCase() === 'POST' && MATCH.test(String(url));
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__araDurak) {
      this.addEventListener('loadend', () => {
        let text = null;
        try {
          text = this.responseType === '' || this.responseType === 'text' ? this.responseText : JSON.stringify(this.response);
        } catch { /* unreadable */ }
        post(typeof body === 'string' ? body : null, this.status, text);
      });
    }
    return send.apply(this, arguments);
  };

  const fetch0 = window.fetch;
  window.fetch = function (input, init) {
    const p = fetch0.apply(this, arguments);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && input.url) || '';
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method === 'POST' && MATCH.test(url)) {
      const body = init && typeof init.body === 'string' ? init.body : null;
      p.then((r) => r.clone().text().then((t) => post(body, r.status, t))).catch(() => {});
    }
    return p;
  };
})();
