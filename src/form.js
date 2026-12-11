/* Ara Durak · form
 * ebilet's own search form: picks the two stations and presses its search
 * button, as you would. Only runs after you press the panel's button. */
(function (root) {
  'use strict';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s || '').toLocaleUpperCase('tr-TR').replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && el.offsetParent !== null;

  function setValue(el, v) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
  }

  // Home page: #fromTrainInput / #toTrainInput. Results page (/sefer-listesi): no ids, same names.
  const toggleOf = (kind) => {
    const el = document.getElementById(kind === 'from' ? 'fromTrainInput' : 'toTrainInput');
    if (visible(el)) return el;
    return [...document.querySelectorAll(`input[name="${kind === 'from' ? 'Tren kalkış' : 'Tren varış'}"]`)].find(visible) || null;
  };

  // "Sefer Ara" on the home page, "Ara" (.btnSearch) on the results page.
  function searchButton() {
    const b = document.getElementById('searchSeferButton');
    if (visible(b)) return b;
    return [...document.querySelectorAll('button.btnSearch, button')].find((x) => visible(x) && /^(sefer ara|ara)$/i.test(x.innerText.trim())) || null;
  }

  // The results page folds its form under "Yeniden Ara".
  async function openForm() {
    if (toggleOf('from')) return;
    const fold = [...document.querySelectorAll('button.btnAccordionSeferSearch')].find(visible);
    if (fold) { fold.click(); await sleep(400); }
  }

  // ebilet's station list (it keeps it in localStorage "vuex"): names by id,
  // and the stations each one sells tickets to. Read only.
  let vuex = { at: 0, names: null, sells: null };
  function stationData() {
    if (vuex.names && Date.now() - vuex.at < 60e3) return vuex;
    vuex = { at: Date.now(), names: new Map(), sells: new Map() };
    try {
      const list = JSON.parse(localStorage.getItem('vuex') || 'null')?.station?.fromToStations;
      for (const s of Array.isArray(list) ? list : []) {
        vuex.names.set(Number(s.id), s.name);
        if (Array.isArray(s.pairs) && s.pairs.length) vuex.sells.set(Number(s.id), new Set(s.pairs.map(Number)));
      }
    } catch { /* not there */ }
    return vuex;
  }
  const nameOf = (id, fallback) => stationData().names.get(Number(id)) || fallback || String(id);
  // Unknown stations count as selling everything.
  const sells = (a, b) => { const to = stationData().sells.get(Number(a)); return !to || to.has(Number(b)); };

  // Choose a station in the from/to dropdown: 'ok', 'missing' (not in ebilet's list) or 'noform'.
  async function pick(kind, name) {
    const toggle = toggleOf(kind);
    if (!toggle) return 'noform';
    const want = norm(name);
    if (norm(toggle.value).replace(/^İSTASYON /, '').split(' ,')[0] === want) return 'ok';
    const wrap = toggle.closest('.dropdown') || toggle.parentElement;
    if (!wrap.classList.contains('show')) { toggle.click(); await sleep(250); }
    const box = [...wrap.querySelectorAll('input[type="text"]')].find((e) => e !== toggle);
    if (!box) return 'noform';
    setValue(box, name);
    for (let i = 0; i < 30; i++) {
      await sleep(150);
      const btn = [...wrap.querySelectorAll('button.dropdown-item')].find((b) =>
        norm(b.innerText).replace(/^İSTASYON /, '').split(' ,')[0] === want);
      if (btn) { btn.click(); await sleep(250); return 'ok'; }
    }
    setValue(box, '');
    document.body.click();   // close the list
    return 'missing';
  }

  // Pick both stations and press "Sefer Ara": { st: 'ok' | 'missing' | 'noform', which }.
  async function search(fromName, toName) {
    await openForm();
    for (const [which, name] of [['from', fromName], ['to', toName]]) {
      const st = await pick(which, name);
      if (st !== 'ok') return { st, which };
    }
    const btn = searchButton();
    if (!btn) return { st: 'noform' };
    btn.click();
    return { st: 'ok' };
  }

  root.AraDurakForm = { search, nameOf, sells };
})(globalThis);
