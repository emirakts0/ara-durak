/* Ara Durak · core
 * Pure logic (no DOM, no chrome.*): reading ebilet's train-availability
 * answers, finding split-ticket routes and choosing the next search.
 * Loaded as a content script (globalThis.AraDurak) and by the Node tests. */
(function (root) {
  'use strict';

  const TR = 3 * 3600e3;          // Türkiye is UTC+3 all year
  const MAX_ROUTES = 500;
  const DSB = /tekerlek|engel|wheelchair/i;

  const toMs = (v) => (v == null || v === '' ? null : typeof v === 'number' ? v : Date.parse(v));
  const dayOfMs = (ms) => new Date(ms + TR).toISOString().slice(0, 10);
  const hhmm = (ms) => new Date(ms + TR).toISOString().slice(11, 16);
  const searchKey = (day, a, b) => `${day}|${a}>${b}`;
  const pairKey = (day, train, a, b) => `${day}|${train}|${a}>${b}`;
  const timeAt = (s) => (s.dep != null ? s.dep : s.arr);

  // "11-12-2026 21:00:00" is the UTC start of the Turkish day searched: 2026-12-12.
  function dayOfApi(s) {
    const m = String(s || '').match(/^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})/);
    return m ? dayOfMs(Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5])) : null;
  }

  function emptyDb() {
    return { names: {}, pairs: {}, searched: {}, missed: {}, journey: null };
  }

  function prune(db, now, keep) {
    for (const k of Object.keys(db.pairs)) if (now - db.pairs[k].ts > keep) delete db.pairs[k];
    for (const k of Object.keys(db.searched)) if (now - db.searched[k] > keep) delete db.searched[k];
    for (const k of Object.keys(db.missed)) if (db.searched[k] == null) delete db.missed[k];
    if (db.journey && !(now - db.journey.ts <= keep)) db.journey = null;
    return db;
  }

  /* ---------------- reading an answer ---------------- */

  // Seats and the lowest price per cabin class, merged from both lists ebilet sends.
  function classesOf(t) {
    const rows = [];
    for (const f of t.availableFareInfo || []) rows.push(...(f.cabinClasses || []));
    rows.push(...(t.cabinClassAvailabilities || []));
    const by = new Map();
    for (const r of rows) {
      const cc = r.cabinClass || {};
      const name = cc.name || cc.code || '?';
      const n = Math.max(0, Number(r.availabilityCount) || 0);
      const price = typeof r.minPrice === 'number' ? r.minPrice : null;
      const c = by.get(name) || { name, n: 0, price: null, dsb: cc.code === 'DSB' || DSB.test(name) };
      c.n = Math.max(c.n, n);
      if (n > 0 && price != null && (c.price == null || price < c.price)) c.price = price;
      by.set(name, c);
    }
    return [...by.values()];
  }

  function stopsOf(t) {
    const stops = [];
    const at = (st) => stops.find((x) => x.id === st.id);
    for (const s of t.segments || []) {
      const seg = s.segment || {};
      const d = seg.departureStation, a = seg.arrivalStation;
      if (d) {
        const x = at(d) || (stops.push({ id: d.id, name: d.name, arr: null, dep: null }), stops[stops.length - 1]);
        if (x.dep == null) x.dep = toMs(s.departureTime);
      }
      if (a && !at(a)) stops.push({ id: a.id, name: a.name, arr: toMs(s.arrivalTime), dep: null });
    }
    return stops;
  }

  // One search answer → { a, b, day, people, trains, names }, or null if it is not one.
  function parseSearch(req, res) {
    const r = req && Array.isArray(req.searchRoutes) && req.searchRoutes[0];
    const day = r && dayOfApi(r.departureDate);
    if (!day || !res) return null;
    const a = r.departureStationId, b = r.arrivalStationId;
    const people = Math.max(1, (req.passengerTypeCounts || []).reduce((n, x) => n + (Number(x.count) || 0), 0));
    const names = {};
    if (r.departureStationName) names[a] = r.departureStationName;
    if (r.arrivalStationName) names[b] = r.arrivalStationName;
    const trains = [];
    for (const leg of res.trainLegs || []) {
      for (const av of leg.trainAvailabilities || []) {
        for (const t of av.trains || []) {
          let stops = stopsOf(t);
          const i = stops.findIndex((s) => s.id === a), k = stops.findIndex((s) => s.id === b);
          if (i >= 0 && k > i) stops = stops.slice(i, k + 1);
          if (stops.length < 2) continue;
          const dep = timeAt(stops[0]), arr = stops[stops.length - 1].arr;
          if (dep == null || arr == null) continue;
          for (const s of stops) names[s.id] = names[s.id] || s.name;
          trains.push({
            id: String(t.id), name: t.name || '', type: t.type || '', dep, arr,
            stops: stops.map((s) => ({ id: s.id, t: timeAt(s) })), cl: classesOf(t),
          });
        }
      }
    }
    return { a, b, day, people, trains, names };
  }

  // Store an answer: it covers every train on a→b that day, so a train we
  // knew there that is missing now has no seats left.
  function record(db, s, now) {
    Object.assign(db.names, s.names || {});
    const seen = new Set();
    for (const t of s.trains) {
      seen.add(t.id);
      db.pairs[pairKey(s.day, t.id, s.a, s.b)] = { dep: t.dep, arr: t.arr, type: t.type, cl: t.cl, ts: now };
    }
    const head = s.day + '|', tail = `|${s.a}>${s.b}`;
    for (const [k, p] of Object.entries(db.pairs)) {
      if (k.startsWith(head) && k.endsWith(tail) && !seen.has(k.split('|')[1])) db.pairs[k] = Object.assign({}, p, { cl: [], ts: now });
    }
    db.searched[searchKey(s.day, s.a, s.b)] = now;
    delete db.missed[searchKey(s.day, s.a, s.b)];
  }

  // Forget that these pairs were searched, so they are asked again.
  function forget(db, day, pairs) {
    for (const [a, b] of pairs) {
      delete db.searched[searchKey(day, a, b)];
      delete db.missed[searchKey(day, a, b)];
    }
  }

  /* ---------------- seats and fares ---------------- */
  // o: { people, withDsb, minTransfer, maxWait, maxLegs, fastOnly }

  const usable = (cl, o) => (cl || []).filter((c) => c.n > 0 && (o.withDsb || !c.dsb));
  const seatsIn = (cl, o) => usable(cl, o).reduce((n, c) => n + c.n, 0);
  const seatsOf = (p, o) => (p ? seatsIn(p.cl, o) : 0);

  // What o.people pay on a pair: the seats may be spread over classes, cheapest first.
  function fareOf(p, o) {
    const cl = usable(p.cl, o).sort((x, y) => (x.price ?? Infinity) - (y.price ?? Infinity));
    const parts = [];
    let left = o.people, total = 0;
    for (const c of cl) {
      if (!left) break;
      const k = Math.min(left, c.n);
      parts.push({ name: c.name, k, price: c.price });
      total = total == null || c.price == null ? null : total + k * c.price;
      left -= k;
    }
    return { price: left ? null : total, parts };
  }

  /* ---------------- the journey ---------------- */

  // The trip searched: its trains and stops. The full fast trains are picked
  // to be worked on; a search of the same trip again keeps your picks.
  function newJourney(s, prev, o, now) {
    const same = !!(prev && prev.o === s.a && prev.d === s.b && prev.day === s.day);
    const fastOnly = o.fastOnly && s.trains.some((t) => t.type === 'YHT');
    const trains = s.trains.map((t) => ({ id: t.id, name: t.name, type: t.type, dep: t.dep, arr: t.arr, stops: t.stops }));
    const picked = same
      ? prev.picked.filter((id) => trains.some((t) => t.id === id))
      : s.trains.filter((t) => (!fastOnly || t.type === 'YHT') && seatsIn(t.cl, Object.assign({}, o, { people: s.people })) < s.people).map((t) => t.id);
    return { o: s.a, d: s.b, day: s.day, people: s.people, trains, picked, again: same ? prev.again || [] : [], ts: now };
  }

  // Stations of these trains in travel order.
  function lineOf(trains) {
    let line = [];
    for (const t of trains) if (t.stops.length > line.length) line = t.stops.map((s) => s.id);
    for (const t of trains) {
      t.stops.forEach((s, k) => {
        if (line.includes(s.id)) return;
        const prev = t.stops.slice(0, k).reverse().find((x) => line.includes(x.id));
        line.splice(prev ? line.indexOf(prev.id) + 1 : 0, 0, s.id);
      });
    }
    return line;
  }

  // a → b is a piece of the journey (or the journey itself).
  function onLine(j, a, b) {
    const line = lineOf(j.trains), i = line.indexOf(a);
    return i >= 0 && line.indexOf(b) > i;
  }

  // How many of the journey's pieces have been searched.
  function searchedCount(db, j) {
    const line = lineOf(j.trains.filter((t) => j.picked.includes(t.id)));
    let n = 0;
    for (let i = 0; i < line.length; i++) {
      for (let k = i + 1; k < line.length; k++) if (db.searched[searchKey(j.day, line[i], line[k])] != null) n++;
    }
    return n;
  }

  /* ---------------- routes ---------------- */
  // Every way from o to d over pairs with seats: a seat change on the same
  // train, or a wait of minTransfer..maxWait minutes for another train. The
  // first ticket leaves at the time of one of the picked departures.
  function findRoutes(db, j, o) {
    const picked = j.trains.filter((t) => j.picked.includes(t.id));
    if (!picked.length) return [];
    const line = lineOf(picked);
    const idx = new Map(line.map((s, i) => [s, i]));
    const lo = Math.min(...picked.map((t) => t.dep)), hi = Math.max(...picked.map((t) => t.dep));
    const fastOnly = o.fastOnly && j.trains.some((t) => t.type === 'YHT');
    const from = new Map();
    for (const [k, p] of Object.entries(db.pairs)) {
      const [day, train, ab] = k.split('|');
      if (day !== j.day) continue;
      const [a, b] = ab.split('>').map(Number);
      if (!(idx.get(a) < idx.get(b)) || (fastOnly && p.type !== 'YHT')) continue;
      const seats = seatsOf(p, o);
      if (seats < o.people) continue;
      const f = fareOf(p, o);
      if (!from.has(a)) from.set(a, []);
      from.get(a).push({ train, a, b, dep: p.dep, arr: p.arr, price: f.price, parts: f.parts, seats, ts: p.ts });
    }
    const oneTicket = (x, y) => seatsOf(db.pairs[pairKey(j.day, x.train, x.a, y.b)], o) >= o.people;
    // Changing onto a train that has seats from the origin to the end is a detour: take that train instead.
    const direct = (t) => seatsOf(db.pairs[pairKey(j.day, t, j.o, j.d)], o) >= o.people;
    const out = [];
    const walk = (st, legs) => {
      if (out.length >= MAX_ROUTES) return;
      if (st === j.d) { out.push(summary(legs)); return; }
      if (legs.length >= o.maxLegs) return;
      const last = legs[legs.length - 1];
      for (const e of from.get(st) || []) {
        if (!last) {
          if (e.dep < lo || e.dep > hi) continue;
        } else if (e.train === last.train) {
          if (e.dep < last.arr - 60e3 || oneTicket(last, e)) continue;   // one ticket covers it
        } else {
          const w = e.dep - last.arr;
          if (w < o.minTransfer * 60e3 || w > o.maxWait * 60e3 || direct(e.train)) continue;
        }
        walk(e.b, legs.concat(e));
      }
    };
    walk(j.o, []);
    return out;
  }

  function summary(legs) {
    return {
      legs,
      dep: legs[0].dep,
      arr: legs[legs.length - 1].arr,
      price: legs.some((l) => l.price == null) ? null : legs.reduce((s, l) => s + l.price, 0),
      tickets: legs.length,
      changes: legs.filter((l, i) => i && l.train !== legs[i - 1].train).length,
      seats: Math.min(...legs.map((l) => l.seats)),
      checked: Math.min(...legs.map((l) => l.ts)),
    };
  }

  /* ---------------- the next search ---------------- */

  // Can this train take you o → d on its own, changing seats at stops?
  function ownChain(stops, o, d, free, maxLegs) {
    const i0 = stops.indexOf(o);
    if (i0 < 0) return false;
    const best = new Map([[o, 0]]);
    for (let i = i0; i < stops.length; i++) {
      const n = best.get(stops[i]);
      if (n == null) continue;
      for (let k = i + 1; k < stops.length; k++) {
        if ((best.get(stops[k]) ?? Infinity) > n + 1 && free(stops[i], stops[k])) best.set(stops[k], n + 1);
      }
    }
    return (best.get(d) ?? Infinity) <= maxLegs;
  }

  const median = (v) => (v.length ? v.slice().sort((x, y) => x - y)[v.length >> 1] : NaN);

  // The search to make next, as { next: [a, b] | null, left, going }.
  // First the pairs asked for again and the trip itself. A picked train that
  // goes the whole way on its own (seats to change) is done (`going`); the
  // others are searched on. For them, a binary search for the farthest stop one can reach: from → a
  // stop halfway (in time). A seat there: that stop → destination next; none:
  // a nearer stop. If nothing goes on from the farthest stop, the same again
  // from there. Main stops (where most picked trains stop) come first.
  // shortcut: `left` is a rough count for the progress bar, not exact.
  function nextSearch(db, j, o, sells) {
    const ok = sells || (() => true);
    const asked = (a, b) => db.searched[searchKey(j.day, a, b)] != null;
    const free = (t) => (a, b) => asked(a, b) && seatsOf(db.pairs[pairKey(j.day, t, a, b)], o) >= o.people;
    for (const [a, b] of (j.again || []).concat([[j.o, j.d]])) if (a !== b && !asked(a, b)) return { next: [a, b], left: 1, going: [] };
    const trains = j.trains.filter((t) => j.picked.includes(t.id));
    if (!trains.length) return { next: null, left: 0, going: [] };
    const stops = new Map(trains.map((t) => [t.id, t.stops.map((s) => s.id)]));
    const going = trains.filter((t) => ownChain(stops.get(t.id), j.o, j.d, free(t.id), o.maxLegs)).map((t) => t.id);
    const rest = trains.filter((t) => !going.includes(t.id));
    if (!rest.length) return { next: null, left: 0, going };

    const line = lineOf(rest);
    const time = (t, m) => { const s = t.stops.find((x) => x.id === m); return s ? s.t : NaN; };
    const offset = (m, from, ts) => median(ts.map((t) => time(t, m) - time(t, from)).filter(Number.isFinite));
    // The stop between C[lo] and C[hi] (or the ends) nearest the middle of that ride in time.
    const middle = (C, lo, hi, from, ts) => {
      let best = (lo + hi + 1) >> 1;
      const t0 = lo < 0 ? 0 : offset(C[lo], from, ts), t1 = offset(hi < C.length ? C[hi] : j.d, from, ts);
      if (!Number.isFinite(t0) || !Number.isFinite(t1)) return best;
      let gap = Infinity;
      for (let i = lo + 1; i < hi; i++) {
        const g = Math.abs(offset(C[i], from, ts) - (t0 + t1) / 2);
        if (g <= gap) { gap = g; best = i; }   // a tie: the farther one
      }
      return best;
    };

    // All picked trains together first (that also finds changes of train),
    // then each train on its own: the farthest stop any train reaches may be
    // one where the train with a seat-change chain does not get to.
    const groups = [[rest, true], [rest, false]].concat(rest.slice().sort((x, y) => x.dep - y.dep).map((t) => [[t], false]));
    for (const [group, mainOnly] of groups) {
      let from = j.o, ts = group;
      for (let hop = 1; hop < o.maxLegs; hop++) {
        const runs = (t, m) => { const s = stops.get(t.id), i = s.indexOf(from); return i >= 0 && s.indexOf(m) > i; };
        const C = line.slice(line.indexOf(from) + 1, line.indexOf(j.d)).filter((m) => {
          const n = ts.filter((t) => runs(t, m)).length;
          return (mainOnly ? n * 2 >= ts.length : n > 0) && ok(from, m);
        });
        const reach = (m) => ts.filter((t) => runs(t, m) && free(t.id)(from, m));
        let lo = -1;
        C.forEach((m, i) => { if (reach(m).length) lo = i; });
        let hi = C.length;
        for (let i = C.length - 1; i > lo; i--) if (asked(from, C[i])) hi = i;
        const probes = Math.ceil(Math.log2(Math.max(1, hi - lo)));
        if (lo >= 0 && !asked(C[lo], j.d) && ok(C[lo], j.d)) return { next: [C[lo], j.d], left: 1 + probes, going };
        if (hi - lo > 1) return { next: [from, C[middle(C, lo, hi, from, ts)]], left: 1 + probes, going };
        if (lo < 0) break;
        ts = reach(C[lo]);
        from = C[lo];
      }
    }
    return { next: null, left: 0, going };
  }

  const api = {
    dayOfApi, dayOfMs, hhmm, searchKey, pairKey, emptyDb, prune, parseSearch, record, forget,
    seatsOf, seatsIn, fareOf, newJourney, lineOf, onLine, searchedCount, findRoutes, nextSearch,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AraDurak = api;
})(globalThis);
