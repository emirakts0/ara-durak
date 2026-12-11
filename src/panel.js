/* Ara Durak · panel
 * Takes in ebilet's answers (from hook.js) and keeps them for 6 hours. After
 * you search a trip, one press of "Alternatif yolları bul" makes the searches
 * the routes need, one after another, through ebilet's own form. Nothing runs
 * until you press it. */
(() => {
  'use strict';
  if (window.__araDurakPanel) return;
  window.__araDurakPanel = true;

  const A = globalThis.AraDurak, F = globalThis.AraDurakForm;
  const KEY = 'araDurak', SKEY = 'araDurakSettings', UKEY = 'araDurakView';
  const KEEP = 6 * 3600e3, STALE = 20 * 60e3;
  const WAIT = 45e3;      // an answer may wait on ebilet's Cloudflare check
  const BREATH = 1500;    // between two searches
  const MAX_RUN = 30;     // searches per press, a safety stop
  const DEFAULTS = { minTransfer: 10, maxWait: 240, maxLegs: 4, fastOnly: true, withDsb: false };

  let db = A.emptyDb();
  let cfg = Object.assign({}, DEFAULTS);
  const ui = {
    loaded: false, open: true, settings: false, tab: 'routes', sort: 'price', all: false,
    running: false, // the searches of one press are under way
    busy: null,    // { a, b } while a search runs
    waiter: null,  // { a, b, done } the answer the run waits for
    note: null,    // a problem with the last search
    empty: null,   // the last trip searched had no trains
    shown: [],     // routes on screen, for their buttons
    size: {},      // { w, h } the panel was dragged to
  };
  const early = [];

  /* ---------------- input ---------------- */

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.araDurak !== 'search') return;
    if (ui.loaded) onAnswer(e.data); else early.push(e.data);
  });
  chrome.runtime.onMessage.addListener((m) => { if (m && m.type === 'toggle') setOpen(!ui.open); });

  chrome.storage.local.get([KEY, SKEY, UKEY]).then((r) => {
    db = A.prune(Object.assign(A.emptyDb(), r[KEY]), Date.now(), KEEP);
    cfg = Object.assign({}, DEFAULTS, r[SKEY]);
    const v = r[UKEY] || {};
    ui.open = v.open !== false;
    ui.size = v.size || {};
    ui.loaded = true;
    for (const m of early.splice(0)) onAnswer(m);
    render();
  });

  const store = (o) => { try { chrome.storage.local.set(o); } catch { /* extension reloaded */ } };
  const save = () => store({ [KEY]: db });
  const saveView = () => store({ [UKEY]: { open: ui.open, size: ui.size } });
  const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const opts = () => Object.assign({}, cfg, { people: (db.journey && db.journey.people) || 1 });

  function onAnswer({ body, status, text }) {
    const req = json(body), res = json(text);
    const route = req && Array.isArray(req.searchRoutes) && req.searchRoutes[0];
    if (!route) return;
    const none = !!(res && res.code === 604);   // "no journeys match"
    const s = status === 200 || none ? A.parseSearch(req, none ? { trainLegs: [] } : res) : null;
    ui.busy = null;
    if (!s) return onRefused(route, status);
    const now = Date.now(), j = db.journey;
    ui.note = null;
    ui.empty = null;
    A.record(db, s, now);
    if (j && s.day === j.day && A.onLine(j, s.a, s.b)) {
      if (s.a === j.o && s.b === j.d) db.journey = A.newJourney(s, j, opts(), now);
      else j.ts = now;
    } else if (j && A.onLine(j, s.a, s.b) && !(s.a === j.o && s.b === j.d)) {
      ui.note = `Formdaki tarih farklı. ebilet'te ${dayShort(j.day)} seçip yeniden bas.`;
    } else if (s.trains.length) {
      db.journey = A.newJourney(s, j, opts(), now);
      Object.assign(ui, { tab: 'trains', all: false });
    } else {
      ui.empty = s;
    }
    save();
    answered(s.a, s.b, !ui.note);
    render();
    announce(said(s));
  }

  function answered(a, b, ok) {
    const w = ui.waiter;
    if (w && w.a === a && w.b === b) { ui.waiter = null; w.done(ok); }
  }

  // ebilet answered with an error. A 4xx on one of the journey's pieces (not a
  // sign-in or rate limit) comes back the same each time: count it as no seats.
  function onRefused(route, status) {
    const j = db.journey;
    const a = route.departureStationId, b = route.arrivalStationId, day = A.dayOfApi(route.departureDate);
    const piece = j && day === j.day && A.onLine(j, a, b) && !(a === j.o && b === j.d);
    if (piece && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status)) {
      markSearched(a, b);   // asking again gets the same answer: no seats there
      ui.note = null;
      save();
      answered(a, b, true);
    } else {
      ui.note = `ebilet yanıt vermedi${status ? ` (${status})` : ''}.`;
      answered(a, b, false);
    }
    render();
    if (ui.note) announce(ui.note);
  }

  function markSearched(a, b) { db.searched[A.searchKey(db.journey.day, a, b)] = Date.now(); }

  /* ---------------- searching ---------------- */

  // One search: a → b into ebilet's form, its search button pressed, then
  // wait for the answer. true: go on; false: stop (ui.note says why).
  async function searchOnce(a, b) {
    ui.busy = { a, b };
    ui.note = null;
    render();
    const answer = new Promise((done) => { ui.waiter = { a, b, done }; });
    const r = await F.search(F.nameOf(a, db.names[a]), F.nameOf(b, db.names[b]));
    if (r.st !== 'ok') {
      ui.waiter = null;
      ui.busy = null;
      if (r.st === 'missing') {   // ebilet does not sell this station: skip the pair
        const gone = r.which === 'from' ? a : b;
        if (db.journey && db.searched[A.searchKey(db.journey.day, a, b)] == null) {
          markSearched(a, b);
          db.missed[A.searchKey(db.journey.day, a, b)] = gone;
          save();
          return true;
        }
        ui.note = `${st(gone)} ebilet'te bulunamadı.`;
      } else {
        ui.note = 'ebilet\'in arama formu bu sayfada yok.';
      }
      return false;
    }
    const ok = await Promise.race([answer, sleep(WAIT).then(() => null)]);
    if (ok === null) {
      ui.waiter = null;
      ui.busy = null;
      ui.note = 'ebilet yanıt vermedi.';
      return false;
    }
    return ok;
  }

  // The button: every search the routes need, one after another.
  async function run() {
    if (ui.running || ui.busy) return;
    Object.assign(ui, { running: true, note: null, tab: 'routes' });
    for (let n = 0; ui.running && n < MAX_RUN; n++) {
      const next = model().plan.next;
      if (!next || !(await searchOnce(next[0], next[1]))) break;
      if (ui.running) await sleep(BREATH);
    }
    Object.assign(ui, { running: false, busy: null });
    render('@first');
    const m = model();
    if (m.phase === 'done') announce(m.routes.length ? `${m.routes.length} yol bulundu.` : 'Alternatif yol yok.');
  }

  // A route's "Ara": that one piece, so you can buy it.
  async function searchLeg(a, b) {
    if (ui.running || ui.busy) return;
    await searchOnce(a, b);
    ui.busy = null;
    render();
  }

  function recheck(pairs, first) {
    const j = db.journey;
    A.forget(db, j.day, pairs);
    j.again = first || pairs;
    ui.note = null;
    save();
    run();
  }

  function setOpen(v) {
    ui.open = v;
    saveView();
    render(v ? '@first' : 'open|');
  }

  const ACTIONS = {
    open: () => setOpen(true),
    close: () => setOpen(false),
    settings: () => { ui.settings = !ui.settings; render('settings|'); },
    tab: (el) => { ui.tab = el.dataset.v; render(`tab|${ui.tab}`); },
    sort: (el) => { ui.sort = el.dataset.v; render(); },
    all: () => { ui.all = !ui.all; render(); },
    run: () => run(),
    stop: () => { ui.running = false; render(); },
    leg: (el) => searchLeg(Number(el.dataset.a), Number(el.dataset.b)),
    recheck: (el) => { const r = ui.shown[Number(el.dataset.v)]; if (r) recheck(r.legs.map((l) => [l.a, l.b])); },
    recheckAll: () => {
      const j = db.journey, line = A.lineOf(j.trains), pairs = [];
      for (let i = 0; i < line.length; i++) for (let k = i + 1; k < line.length; k++) pairs.push([line[i], line[k]]);
      recheck(pairs, [[j.o, j.d]]);   // the trip first; the pieces are planned from its answer
    },
    wipe: () => {
      db = A.emptyDb();
      Object.assign(ui, { settings: false, note: null, empty: null, busy: null });
      save();
      render('@first');
    },
  };

  function pick(id, on) {
    const j = db.journey;
    j.picked = on ? [...new Set(j.picked.concat(id))] : j.picked.filter((x) => x !== id);
    save();
    render();
  }

  function setting(el) {
    const k = el.dataset.set;
    if (el.type === 'checkbox') cfg[k] = el.checked;
    else cfg[k] = Math.max(Number(el.min), Math.min(Number(el.max), Math.round(Number(el.value) || 0)));
    store({ [SKEY]: cfg });
    render();
  }

  /* ---------------- model ---------------- */

  const SORTS = {
    price: { label: 'En ucuz', fn: (x, y) => (x.price ?? Infinity) - (y.price ?? Infinity) || x.arr - y.arr },
    arr: { label: 'En erken', fn: (x, y) => x.arr - y.arr || (x.price ?? Infinity) - (y.price ?? Infinity) },
    tickets: { label: 'En az bilet', fn: (x, y) => x.tickets - y.tickets || x.changes - y.changes || (x.price ?? Infinity) - (y.price ?? Infinity) },
  };

  function model() {
    const j = db.journey;
    if (!j) return { phase: 'idle', plan: { next: null, going: [] }, routes: [] };
    const o = opts();
    const plan = A.nextSearch(db, j, o, F.sells);
    const routes = A.findRoutes(db, j, o).sort(SORTS[ui.sort].fn);
    const done = A.searchedCount(db, j);
    const phase = ui.running || ui.busy ? 'running' : plan.next ? 'ready' : j.picked.length ? 'done' : 'none';
    return { phase, j, o, plan, routes, done, total: done + plan.left };
  }

  /* ---------------- formatting ---------------- */

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const KEEP_AS = { YHT: 'YHT', BUSINESS: 'Business' };   // Turkish lower-casing would give "Busıness"
  const title = (s) => String(s || '').split(/(\s+|\(|\))/).map((w) => KEEP_AS[w]
    || w.charAt(0).toLocaleUpperCase('tr-TR') + w.slice(1).toLocaleLowerCase('tr-TR')).join('');
  const st = (id) => title(db.names[id] || F.nameOf(id));
  const hm = (ms) => (ms == null ? '--:--' : A.hhmm(ms));
  const tl = (p) => (p == null ? '₺—' : '₺' + Math.round(p).toLocaleString('tr-TR'));
  const dur = (ms) => { const m = Math.round(ms / 60e3), h = Math.floor(m / 60); return h ? `${h} sa${m % 60 ? ` ${m % 60} dk` : ''}` : `${m} dk`; };
  const ago = (ts) => { const m = Math.round((Date.now() - ts) / 60e3); return m < 60 ? `${m} dk önce` : `${Math.floor(m / 60)} sa önce`; };
  const dayShort = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', weekday: 'short', timeZone: 'UTC' });
  const pairHtml = (a, b) => `${esc(st(a))} <span class="to" aria-label="→">→</span> ${esc(st(b))}`;

  function said(s) {
    const o = Object.assign(opts(), { people: s.people });
    const free = s.trains.filter((t) => A.seatsIn(t.cl, o) >= s.people).length;
    let t = `${st(s.a)} → ${st(s.b)}: ` + (s.trains.length ? (free ? `${free} seferde yer var.` : 'hepsi dolu.') : 'sefer yok.');
    const m = model();
    if (m.phase === 'done') t += m.routes.length ? ` ${m.routes.length} yol.` : ' Alternatif yol yok.';
    return ui.note ? `${t} ${ui.note}` : t;
  }

  const ICON = {
    logo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M5 18c3.5 0 3.5-6 7-6s3.5-6 7-6"/><circle cx="5" cy="18" r="2.3" fill="currentColor"/><circle cx="12" cy="12" r="2.6" fill="#0f766e"/><circle cx="19" cy="6" r="2.3" fill="currentColor"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h9m4 0h3M4 17h3m4 0h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
    minus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12"/></svg>',
    arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"/></svg>',
  };

  /* ---------------- views ---------------- */

  function header(m) {
    const sub = m.j ? `${st(m.j.o)} → ${st(m.j.d)} · ${dayShort(m.j.day)}${m.j.people > 1 ? ` · ${m.j.people} kişi` : ''}` : '';
    return `<header>
      <span class="logo">${ICON.logo}</span>
      <div class="ttl"><h2>Ara Durak</h2>${sub ? `<p title="${esc(sub)}">${esc(sub)}</p>` : ''}</div>
      <button class="icon" data-act="settings" aria-label="Ayarlar" aria-pressed="${ui.settings}">${ICON.sliders}</button>
      <button class="icon" data-act="close" aria-label="Küçült">${ICON.minus}</button>
    </header>`;
  }

  const noteHtml = () => (ui.note ? `<p class="warn" role="alert">${esc(ui.note)}</p>` : '');

  function stepHtml(m) {
    if (m.phase === 'idle') {
      const e = ui.empty;
      return `<div class="step">${e ? `<p>${pairHtml(e.a, e.b)}: sefer yok.</p>` : '<p>ebilet\'te yolculuğunu ara.</p>'}</div>`;
    }
    if (m.phase === 'none') {
      const { j, o } = m;
      const full = j.trains.some((t) => A.seatsOf(db.pairs[A.pairKey(j.day, t.id, j.o, j.d)], o) < o.people);
      return `<div class="step"><h3>${full ? 'Sefer seçilmedi' : 'Bütün seferlerde yer var'}</h3></div>`;
    }
    if (m.phase === 'ready') {
      return `<div class="step row">
        <div class="txt"><h3>${m.j.picked.length} sefer dolu</h3>${noteHtml()}</div>
        <button class="btn go" data-act="run">Alternatif yolları bul ${ICON.arrow}</button>
      </div>`;
    }
    if (m.phase === 'running') {
      const pct = m.total ? Math.round((m.done / m.total) * 100) : 0;
      const now = ui.busy || (m.plan.next ? { a: m.plan.next[0], b: m.plan.next[1] } : {});
      return `<div class="step run">
        <div class="lab"><span>Aranıyor</span>${ui.running ? `<span>${m.done}/${m.total}</span>` : ''}</div>
        <div class="pair">${now.a ? pairHtml(now.a, now.b) : '…'}</div>
        ${ui.running ? `<div class="bar" role="progressbar" aria-label="İlerleme" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>
        <div class="acts end"><button class="btn" data-act="stop">Durdur</button></div>` : ''}
      </div>`;
    }
    const { j } = m;
    const missed = [...new Set(Object.entries(db.missed).filter(([k]) => k.startsWith(j.day + '|')).map(([, id]) => id))];
    return `<div class="step row done${m.routes.length ? ' ok' : ''}">
      <div class="txt"><h3>${m.routes.length ? `${m.routes.length} yol bulundu` : 'Alternatif yol yok'}</h3>
        ${missed.length ? `<p class="warn">ebilet'te yok: ${missed.map((id) => esc(st(id))).join(', ')}</p>` : ''}${noteHtml()}</div>
      <button class="btn" data-act="recheckAll">Yenile</button>
    </div>`;
  }

  function tabsHtml(m) {
    const tab = (id, label, badge) => `<button class="tab" role="tab" id="ad-tab-${id}" aria-controls="ad-body" aria-selected="${ui.tab === id}" tabindex="${ui.tab === id ? 0 : -1}" data-act="tab" data-v="${id}">${label}${badge}</button>`;
    return `<div class="tabs" role="tablist">
      ${tab('routes', 'Yollar', m.routes.length ? `<em>${m.routes.length}</em>` : '')}
      ${tab('trains', 'Seferler', `<em class="dim">${m.j.picked.length}/${m.j.trains.length}</em>`)}
    </div>`;
  }

  const fareText = (l) => l.parts.map((x) => `${opts().people > 1 ? `${x.k}× ` : ''}${title(x.name)} ${tl(x.price)}`).join(' + ');

  function routeCard(r, i) {
    const kind = r.tickets === 1 ? 'tek bilet' : `${r.tickets} bilet · ${r.changes ? `${r.changes} aktarma` : 'aynı tren'}`;
    let legs = '';
    r.legs.forEach((l, k) => {
      if (k) {
        const p = r.legs[k - 1];
        legs += l.train === p.train
          ? `<li class="chg same">${esc(st(l.a))} · koltuk değiştir</li>`
          : `<li class="chg">${esc(st(l.a))} · ${dur(l.dep - p.arr)} bekle</li>`;
      }
      legs += `<li class="leg"><time>${hm(l.dep)}</time><span class="where">${esc(st(l.a))}</span><span class="fare">${esc(fareText(l))}</span>
        <button class="link" data-act="leg" data-a="${l.a}" data-b="${l.b}" aria-label="${esc(`${st(l.a)} → ${st(l.b)} ara`)}" ${ui.busy ? 'disabled' : ''}>Ara</button></li>`;
    });
    const last = r.legs[r.legs.length - 1];
    legs += `<li class="leg"><time>${hm(last.arr)}</time><span class="where">${esc(st(last.b))}</span></li>`;
    const stale = Date.now() - r.checked > STALE;
    return `<article class="route${i === 0 ? ' best' : ''}">
      <div class="rt"><span class="price">${tl(r.price)}</span><span class="times">${hm(r.dep)} → ${hm(r.arr)}</span></div>
      <div class="meta">${dur(r.arr - r.dep)} · ${kind}</div>
      <ol class="legs">${legs}</ol>
      ${stale ? `<div class="rf"><span>${ago(r.checked)}</span><button class="link" data-act="recheck" data-v="${i}">Yenile</button></div>` : ''}
    </article>`;
  }

  function routesHtml(m) {
    ui.shown = [];
    if (!m.routes.length) return `<div class="empty">${m.phase === 'done' ? 'Alternatif yol yok' : 'Henüz yol yok'}</div>`;
    ui.shown = ui.all ? m.routes : m.routes.slice(0, 5);
    const seg = Object.entries(SORTS).map(([k, s]) =>
      `<button data-act="sort" data-v="${k}" aria-pressed="${ui.sort === k}">${s.label}</button>`).join('');
    return `<div class="seg" role="group" aria-label="Sıralama">${seg}</div>
      ${ui.shown.map(routeCard).join('')}
      ${m.routes.length > 5 ? `<button class="btn wide" data-act="all" aria-expanded="${ui.all}">${ui.all ? 'Daha az' : `Tümü (${m.routes.length})`}</button>` : ''}`;
  }

  function trainsHtml(m) {
    const { j, o } = m;
    return `<ul class="trains">${j.trains.slice().sort((x, y) => x.dep - y.dep).map((t) => {
      const p = db.pairs[A.pairKey(j.day, t.id, j.o, j.d)];
      const n = A.seatsOf(p, o);
      const f = n >= o.people ? A.fareOf(p, o) : null;
      return `<li><label class="train">
        <input type="checkbox" data-act="pick" value="${esc(t.id)}" ${j.picked.includes(t.id) ? 'checked' : ''}>
        <span class="tm">${hm(t.dep)} → ${hm(t.arr)}</span><span class="ty">${esc(t.type)}</span>
        ${f ? `<span class="badge free">${n} boş · ${tl(f.price)}</span>` : '<span class="badge full">Dolu</span>'}
      </label></li>`;
    }).join('')}</ul>`;
  }

  function settingsHtml() {
    const num = (k, label, min, max, step) => `<label class="row"><span>${label}</span>
      <input type="number" data-set="${k}" min="${min}" max="${max}" step="${step}" value="${cfg[k]}"></label>`;
    const chk = (k, label) => `<label class="row"><span>${label}</span><input type="checkbox" data-set="${k}" ${cfg[k] ? 'checked' : ''}></label>`;
    return `<div class="set">
      ${num('minTransfer', 'En az aktarma (dk)', 0, 120, 5)}
      ${num('maxWait', 'En çok bekleme (dk)', 15, 720, 15)}
      ${chk('fastOnly', 'Yalnız hızlı trenler')}
      ${chk('withDsb', 'Engelli koltuklarını say')}
      <button class="btn ghost" data-act="wipe">Verileri sil</button>
    </div>`;
  }

  function pill(m) {
    const sub = m.phase === 'running' ? 'aranıyor' : m.routes.length ? `${m.routes.length} yol` : '';
    return `<button class="pill" data-act="open" aria-label="Ara Durak${sub ? `, ${esc(sub)}` : ''}"><span class="logo">${ICON.logo}</span>Ara Durak${sub ? ` <small>${esc(sub)}</small>` : ''}</button>`;
  }

  function cardHtml(m) {
    const grips = '<div class="grip w" data-grip="w"></div><div class="grip n" data-grip="n"></div><div class="grip nw" data-grip="nw"></div>';
    const inner = ui.settings
      ? `<div class="body">${settingsHtml()}</div>`
      : stepHtml(m) + (m.j ? `${tabsHtml(m)}<div class="body" id="ad-body" role="tabpanel" aria-labelledby="ad-tab-${ui.tab}" tabindex="0">${ui.tab === 'trains' ? trainsHtml(m) : routesHtml(m)}</div>` : '');
    return `<section class="card" aria-label="Ara Durak">${grips}${header(m)}${inner}</section>`;
  }

  /* ---------------- shadow root ---------------- */

  let host, root, view, live;
  function mount() {
    if (host && host.isConnected) return;
    host = document.createElement('ara-durak');
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${CSS}</style><div class="sr" role="status" aria-live="polite"></div><div class="wrap" lang="tr"></div>`;
    live = root.querySelector('.sr');
    view = root.querySelector('.wrap');
    applySize();
    root.addEventListener('click', (e) => {
      const el = e.target.closest('[data-act]');
      if (!el || el.tagName === 'INPUT' || !ACTIONS[el.dataset.act]) return;
      e.preventDefault();
      ACTIONS[el.dataset.act](el);
    });
    root.addEventListener('change', (e) => {
      const el = e.target;
      if (el.dataset.act === 'pick') pick(el.value, el.checked);
      else if (el.dataset.set) setting(el);
    });
    root.addEventListener('keydown', (e) => {
      const tab = e.target.closest && e.target.closest('[role="tab"]');
      const to = tab && { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (to) { e.preventDefault(); ui.tab = ui.tab === 'routes' ? 'trains' : 'routes'; render(`tab|${ui.tab}`); }
      e.stopPropagation();   // keep the page's own keys out of the panel
    });
    // Drag the left edge, the top edge or the corner to resize.
    root.addEventListener('pointerdown', (e) => {
      const dir = e.target.dataset && e.target.dataset.grip;
      if (!dir) return;
      e.preventDefault();
      const r = view.querySelector('.card').getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY;
      const move = (ev) => {
        if (dir.includes('w')) ui.size.w = r.width + x0 - ev.clientX;
        if (dir.includes('n')) ui.size.h = r.height + y0 - ev.clientY;
        applySize();
      };
      const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); saveView(); };
      addEventListener('pointermove', move);
      addEventListener('pointerup', up);
    });
    document.documentElement.appendChild(host);
  }

  function applySize() {
    const { w, h } = ui.size;
    if (w) ui.size.w = Math.round(Math.max(320, Math.min(w, innerWidth - 32)));
    if (h) ui.size.h = Math.round(Math.max(240, Math.min(h, innerHeight - 32)));
    host.style.setProperty('--ad-w', ui.size.w ? `${ui.size.w}px` : '392px');
    host.style.setProperty('--ad-h', ui.size.h ? `${ui.size.h}px` : 'auto');
  }

  const keyOf = (el) => (el && el.dataset && el.dataset.act ? `${el.dataset.act}|${el.dataset.v || el.value || ''}${el.dataset.a || ''}${el.dataset.b || ''}` : null);

  // Redraw. Focus is put back only if it was in the panel (or asked for).
  function render(focus) {
    if (!ui.loaded) return;
    mount();
    const m = model();
    const want = focus || keyOf(root.activeElement);
    const body = view.querySelector('.body');
    const scroll = body ? body.scrollTop : 0;
    view.innerHTML = ui.open ? cardHtml(m) : pill(m);
    const nb = view.querySelector('.body');
    if (nb) nb.scrollTop = scroll;
    if (want) {
      const els = [...view.querySelectorAll('[data-act]')];
      const el = want === '@first'
        ? view.querySelector('.step .btn:not([disabled])') || view.querySelector('.icon')
        : els.find((x) => keyOf(x) === want) || els.find((x) => keyOf(x).split('|')[0] === want.split('|')[0]);
      if (el) el.focus({ preventScroll: true });
    }
  }

  function announce(text) {
    if (!live || !text) return;
    live.textContent = '';
    setTimeout(() => { live.textContent = text; }, 50);   // cleared first, so a repeat is read again
  }

  const CSS = `
:host{all:initial}
*{box-sizing:border-box}
.wrap{font:13.5px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);-webkit-font-smoothing:antialiased;
  --ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--soft:#f8fafc;--ac:#0d9488;--acd:#0f766e;--acs:#f0fdfa;--acl:#99f6e4;--warn:#92400e}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
:focus-visible{outline:2px solid var(--ac);outline-offset:2px}
h2,h3,p{margin:0}
.card{position:relative;width:min(var(--ad-w),calc(100vw - 32px));height:var(--ad-h);max-height:calc(100vh - 32px);display:flex;flex-direction:column;background:#fff;border:1px solid var(--line);border-radius:18px;box-shadow:0 24px 60px -12px rgba(15,23,42,.30),0 2px 6px rgba(15,23,42,.06);overflow:hidden}
.grip{position:absolute;z-index:2;touch-action:none}
.grip.w{left:0;top:14px;bottom:14px;width:7px;cursor:ew-resize}
.grip.n{top:0;left:14px;right:14px;height:7px;cursor:ns-resize}
.grip.nw{left:0;top:0;width:14px;height:14px;cursor:nwse-resize}
header{display:flex;align-items:center;gap:10px;padding:12px 8px 12px 12px}
.logo{flex:none;width:32px;height:32px;border-radius:10px;background:linear-gradient(135deg,#2dd4bf,#0f766e);color:#fff;display:grid;place-items:center}
.logo svg{width:20px;height:20px}
.ttl{flex:1;min-width:0}
h2{font-size:14.5px;font-weight:700;letter-spacing:-.01em}
.ttl p{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.icon{flex:none;width:32px;height:32px;border:0;border-radius:9px;background:none;color:#475569;display:grid;place-items:center;cursor:pointer}
.icon:hover,.icon[aria-pressed="true"]{background:#f1f5f9;color:var(--ink)}
.icon svg{width:18px;height:18px}
.step{margin:0 12px;padding:14px;border-radius:14px;background:var(--soft);border:1px solid var(--line)}
.card>.step:last-child{margin-bottom:12px}
.step.run{background:var(--acs);border-color:var(--acl)}
.step.done.ok{background:#ecfdf5;border-color:#a7f3d0}
.step h3{font-size:15px;font-weight:700;letter-spacing:-.01em}
.step p{color:#334155}
.step.row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.txt{flex:1;min-width:0}
.warn{color:var(--warn)!important;font-size:12.5px;margin:4px 0 0}
.lab{display:flex;justify-content:space-between;gap:8px;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin-bottom:4px}
.run .lab{color:var(--acd)}
.pair{font-size:17px;font-weight:700;letter-spacing:-.01em;margin-bottom:10px}
.to{color:var(--ac);margin:0 2px}
.bar{height:4px;border-radius:2px;background:rgba(15,23,42,.08);overflow:hidden;margin-bottom:12px}
.bar i{display:block;height:100%;background:var(--ac);border-radius:2px;transition:width .3s}
.acts{display:flex;gap:8px;flex-wrap:wrap}
.acts.end{justify-content:flex-end}
.btn{font:inherit;font-size:13px;font-weight:600;min-height:34px;padding:6px 12px;border-radius:10px;border:1px solid #cbd5e1;background:#fff;color:var(--ink);cursor:pointer;white-space:nowrap}
.btn:hover{background:#f1f5f9}
.btn.primary{background:var(--acd);border-color:var(--acd);color:#fff}
.btn.primary:hover{background:#115e59}
.btn.ghost{border-color:transparent;background:none;color:#475569}
.btn.ghost:hover{background:rgba(15,23,42,.05)}
.btn.go{display:inline-flex;align-items:center;gap:8px;min-height:42px;padding:0 22px;border-radius:12px;font-size:15px;font-weight:700;background:var(--acd);border-color:var(--acd);color:#fff;box-shadow:0 6px 16px -6px rgba(15,118,110,.6)}
.btn.go:hover{background:#115e59}
.btn.go svg{width:18px;height:18px}
.btn[disabled]{opacity:.65;cursor:default}
.btn.wide{width:100%}
.tabs{display:flex;gap:4px;margin:12px 12px 0;padding:3px;background:#f1f5f9;border-radius:11px}
.tab{flex:1;border:0;background:none;border-radius:8px;padding:6px;font:inherit;font-size:13px;font-weight:600;color:#475569;cursor:pointer}
.tab[aria-selected="true"]{background:#fff;color:var(--ink);box-shadow:0 1px 2px rgba(15,23,42,.12)}
.tab em{font-style:normal;font-size:11px;margin-left:6px;padding:1px 7px;border-radius:999px;background:var(--acd);color:#fff}
.tab em.dim{background:#e2e8f0;color:#475569}
.body{flex:1;min-height:0;overflow:auto;padding:12px}
.seg{display:flex;gap:4px;margin-bottom:10px;flex-wrap:wrap}
.seg button{font:inherit;font-size:12px;font-weight:600;padding:4px 10px;min-height:28px;border-radius:999px;border:1px solid var(--line);background:#fff;color:#475569;cursor:pointer}
.seg button[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:#fff}
.route{border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:8px}
.route.best{border-color:var(--ac);box-shadow:inset 0 0 0 1px var(--ac)}
.rt{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.price{font-size:19px;font-weight:800;color:var(--acd);letter-spacing:-.02em}
.times{font-weight:700;font-variant-numeric:tabular-nums}
.meta{color:var(--muted);font-size:12px;margin:1px 0 10px}
.legs{list-style:none;margin:0 0 0 5px;padding:0 0 0 14px;border-left:2px solid var(--line)}
.leg{position:relative;display:flex;align-items:center;gap:8px;padding:3px 0;font-size:13px}
.leg::before{content:"";position:absolute;left:-21px;top:50%;margin-top:-6px;width:12px;height:12px;border-radius:50%;background:#fff;border:2.5px solid var(--ink)}
.leg time{flex:none;width:38px;font-weight:700;font-variant-numeric:tabular-nums}
.leg .where{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.leg .fare{color:var(--muted);font-size:12px;white-space:nowrap}
.chg{font-size:12px;padding:3px 8px;border-radius:7px;margin:3px 0;background:#fff7ed;color:#9a3412}
.chg.same{background:#eff6ff;color:#1e40af}
.link{flex:none;border:0;background:none;padding:2px 6px;font:inherit;font-size:12px;font-weight:700;color:var(--acd);cursor:pointer;border-radius:6px;white-space:nowrap}
.link:hover{background:var(--acs)}
.link[disabled]{opacity:.4;cursor:default}
.rf{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;font-size:11.5px;color:var(--warn)}
.empty{text-align:center;padding:20px 8px;color:var(--muted)}
.trains{list-style:none;margin:0;padding:0}
.train{display:flex;align-items:center;gap:10px;padding:8px;border-radius:10px;cursor:pointer}
.train:hover{background:var(--soft)}
.train input{flex:none;width:16px;height:16px;margin:0;accent-color:var(--acd)}
.train .tm{flex:1;font-weight:600;font-variant-numeric:tabular-nums}
.ty{font-size:11px;font-weight:600;color:var(--muted)}
.badge{font-size:12px;font-weight:600;border-radius:999px;padding:2px 9px;white-space:nowrap}
.badge.free{background:#ecfdf5;color:#047857}
.badge.full{background:#f1f5f9;color:#475569}
.set .row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid #f1f5f9;cursor:pointer}
.set .btn{margin-top:10px}
.set input[type="number"]{flex:none;width:76px;font:inherit;font-size:14px;padding:5px 8px;border:1px solid #cbd5e1;border-radius:8px;text-align:right}
.set input[type="checkbox"]{flex:none;width:18px;height:18px;accent-color:var(--acd)}
.pill{display:flex;align-items:center;gap:8px;border:0;border-radius:999px;padding:6px 14px 6px 6px;background:var(--ink);color:#fff;font:600 13px/1.2 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;box-shadow:0 12px 30px -6px rgba(15,23,42,.45);cursor:pointer}
.pill .logo{width:28px;height:28px;border-radius:50%}
.pill .logo svg{width:17px;height:17px}
.pill small{font-weight:400;color:#cbd5e1}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;
})();
