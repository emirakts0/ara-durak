// node --test   (from the project folder)
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/core.js');

const NOW = Date.now();
const MIN = 60e3;
const OPTS = { people: 1, withDsb: false, minTransfer: 10, maxWait: 240, maxLegs: 4, fastOnly: true };

// A fake ebilet. Each train stops at `stops` (station ids in travel order),
// 30 minutes apart; `seats` are [from, to] stretches one seat is free on.
// Like a real train, a seat counts for a→b only if it is free the whole way.
function train(id, depHour, stops, seats, extra = {}) {
  const dep = Date.UTC(2026, 11, 12, depHour - 3, 0);   // Turkish time
  return { id, dep, stops, seats, type: 'YHT', ...extra };
}
const freeOn = (t, a, b) => {
  const i = (x) => t.stops.indexOf(x);
  return t.seats.filter(([f, to]) => i(f) <= i(a) && i(b) <= i(to)).length;
};
function answer(trains, a, b) {
  const runs = trains.filter((t) => t.stops.indexOf(a) >= 0 && t.stops.indexOf(b) > t.stops.indexOf(a));
  return {
    trainLegs: [{
      trainAvailabilities: runs.map((t) => {
        const ia = t.stops.indexOf(a), ib = t.stops.indexOf(b), segments = [];
        for (let i = ia; i < ib; i++) {
          segments.push({
            segment: { departureStation: { id: t.stops[i], name: `S${t.stops[i]}` }, arrivalStation: { id: t.stops[i + 1], name: `S${t.stops[i + 1]}` } },
            departureTime: t.dep + i * 30 * MIN,
            arrivalTime: new Date(t.dep + (i + 1) * 30 * MIN - 2 * MIN).toISOString(),   // both forms occur
          });
        }
        const cabin = [{ cabinClass: { code: 'Y1', name: 'EKONOMİ' }, availabilityCount: freeOn(t, a, b), minPrice: 100 * (ib - ia) }];
        if (t.dsb) cabin.push({ cabinClass: { code: 'DSB', name: 'TEKERLEKLİ SANDALYE' }, availabilityCount: t.dsb, minPrice: 90 * (ib - ia) });
        return { trains: [{ id: t.id, name: `YHT ${t.id}`, type: t.type, segments, availableFareInfo: [{ cabinClasses: cabin }] }] };
      }),
    }],
  };
}
const request = (a, b, people = 1) => ({
  searchRoutes: [{ departureStationId: a, departureStationName: `S${a}`, arrivalStationId: b, arrivalStationName: `S${b}`, departureDate: '11-12-2026 21:00:00' }],
  passengerTypeCounts: [{ id: 0, count: people }],
});

// Search o→d, then keep making the search the planner asks for.
function run(trains, o, d, opts = OPTS) {
  const db = A.emptyDb(), log = [];
  const ask = (a, b) => {
    log.push(`${a}>${b}`);
    const s = A.parseSearch(request(a, b, opts.people), answer(trains, a, b));
    A.record(db, s, NOW);
    return s;
  };
  db.journey = A.newJourney(ask(o, d), null, opts, NOW);
  for (let i = 0; i < 60; i++) {
    const plan = A.nextSearch(db, db.journey, opts);
    if (!plan.next) return { db, plan, log, routes: A.findRoutes(db, db.journey, opts) };
    assert.ok(!log.includes(plan.next.join('>')), `asked twice: ${plan.next}`);
    ask(...plan.next);
  }
  throw new Error('the searches never end');
}

const LINE = [1, 2, 3, 4, 5, 6, 7];

test('the API day and Turkish clock', () => {
  assert.equal(A.dayOfApi('11-12-2026 21:00:00'), '2026-12-12');
  assert.equal(A.dayOfApi('nonsense'), null);
  assert.equal(A.hhmm(Date.UTC(2026, 11, 12, 5, 7)), '08:07');
});

test('seat change on the same train is found and the searches stop', () => {
  const r = run([train('T1', 8, LINE, [[1, 3], [3, 7]])], 1, 7);
  assert.deepEqual(r.plan.going, ['T1']);
  assert.ok(r.log.length <= 6, r.log.join(' '));
  const best = r.routes.find((x) => x.tickets === 2);
  assert.ok(best, 'a two-ticket route');
  assert.equal(best.changes, 0);
  assert.deepEqual(best.legs.map((l) => [l.a, l.b]), [[1, 3], [3, 7]]);
  assert.equal(best.price, 200 + 400);
});

test('three tickets on one train', () => {
  const r = run([train('T1', 8, LINE, [[1, 3], [3, 5], [5, 7]])], 1, 7);
  assert.deepEqual(r.plan.going, ['T1']);
  assert.ok(r.routes.some((x) => x.tickets === 3 && x.changes === 0));
});

test('a change of train with a wait', () => {
  const r = run([train('T1', 8, LINE, [[1, 3]]), train('T2', 10, LINE, [[3, 7]])], 1, 7);
  assert.deepEqual(r.plan.going, []);
  const x = r.routes.find((y) => y.changes === 1);
  assert.ok(x, 'a route with one change');
  assert.deepEqual(x.legs.map((l) => l.train), ['T1', 'T2']);
  // T1 reaches 3 at 08:58, T2 leaves 3 at 11:00
  assert.equal(x.legs[1].dep - x.legs[0].arr, 122 * MIN);
  assert.deepEqual(run([train('T1', 8, LINE, [[1, 3]]), train('T2', 10, LINE, [[3, 7]])], 1, 7, { ...OPTS, maxWait: 60 }).routes, []);
});

test('a seat-change chain on one train is found even if another train gets farther', () => {
  // T2 reaches 5, beyond T1's change stop 3: the shared search moves on from 5 and finds nothing there.
  const r = run([train('T1', 7, LINE, [[1, 3], [3, 7]]), train('T2', 9, LINE, [[1, 5]])], 1, 7);
  assert.deepEqual(r.plan.going, ['T1']);
  assert.ok(r.routes.some((x) => x.changes === 0 && x.tickets === 2));
});

test('no seats anywhere: the searches end with nothing', () => {
  const r = run([train('T1', 8, LINE, []), train('T2', 9, LINE, [])], 1, 7);
  assert.equal(r.plan.next, null);
  assert.deepEqual(r.routes, []);
  assert.ok(r.log.length <= 8, r.log.join(' '));
});

test('wheelchair seats are not counted unless asked for', () => {
  const t = train('T1', 8, LINE, [], { dsb: 2 });
  const s = A.parseSearch(request(1, 7), answer([t], 1, 7));
  assert.deepEqual(A.newJourney(s, null, OPTS, NOW).picked, ['T1']);                       // full for us
  assert.deepEqual(A.newJourney(s, null, { ...OPTS, withDsb: true }, NOW).picked, []);    // has seats
});

test('trains with seats and slow trains are not picked', () => {
  const s = A.parseSearch(request(1, 7), answer([
    train('T1', 8, LINE, []), train('T2', 9, LINE, [[1, 7]]), train('R1', 7, LINE, [], { type: 'BÖLGESEL' }),
  ], 1, 7));
  assert.deepEqual(A.newJourney(s, null, OPTS, NOW).picked, ['T1']);
  assert.deepEqual(A.newJourney(s, null, { ...OPTS, fastOnly: false }, NOW).picked.sort(), ['R1', 'T1']);
});

test('a train missing from a new answer has no seats left', () => {
  const db = A.emptyDb();
  const t = train('T1', 8, LINE, [[1, 7]]);
  A.record(db, A.parseSearch(request(1, 7), answer([t], 1, 7)), NOW);
  assert.equal(A.seatsOf(db.pairs[A.pairKey('2026-12-12', 'T1', 1, 7)], OPTS), 1);
  A.record(db, A.parseSearch(request(1, 7), answer([], 1, 7)), NOW + 1);
  assert.equal(A.seatsOf(db.pairs[A.pairKey('2026-12-12', 'T1', 1, 7)], OPTS), 0);
});

test('two people: the cheapest classes first', () => {
  const p = { cl: [{ name: 'BUSINESS', n: 3, price: 150 }, { name: 'EKONOMİ', n: 1, price: 100 }, { name: 'DSB', n: 5, price: 10, dsb: true }] };
  const f = A.fareOf(p, { ...OPTS, people: 2 });
  assert.equal(f.price, 250);
  assert.deepEqual(f.parts.map((x) => [x.name, x.k]), [['EKONOMİ', 1], ['BUSINESS', 1]]);
  assert.equal(A.fareOf(p, { ...OPTS, people: 5 }).price, null);
});

// On one train seats are free over sub-stretches, so the farthest stop one
// can reach is the best next step: the planner must find, for every full
// train, a chain of at most maxLegs tickets whenever one exists, and never
// ask the same thing twice.
test('random seat layouts: a chain is found exactly when one exists', () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
  const chainOf = (t, line) => {   // fewest tickets o→d on t alone, from the truth
    const best = new Map([[line[0], 0]]);
    for (let i = 0; i < line.length; i++) {
      if (!best.has(line[i])) continue;
      for (let j = i + 1; j < line.length; j++) if (freeOn(t, line[i], line[j]) && !(best.get(line[j]) <= best.get(line[i]) + 1)) best.set(line[j], best.get(line[i]) + 1);
    }
    return best.get(line[line.length - 1]) ?? Infinity;
  };
  for (let k = 0; k < 400; k++) {
    const len = 4 + rnd(8), line = Array.from({ length: len }, (_, i) => 100 + i), trains = [];
    for (let n = 1 + rnd(3); n > 0; n--) {
      const seats = [];
      for (let s = rnd(4); s > 0; s--) { const f = rnd(len - 1), to = f + 1 + rnd(len - 1 - f); seats.push([line[f], line[to]]); }
      trains.push(train(`T${n}`, 6 + 2 * n, line, seats));
    }
    const full = trains.filter((t) => !freeOn(t, line[0], line[len - 1]));   // trains with a seat are not split
    const want = full.filter((t) => chainOf(t, line) <= OPTS.maxLegs).map((t) => t.id).sort();
    const r = run(trains, line[0], line[len - 1]);
    assert.deepEqual(r.db.journey.picked.sort(), full.map((t) => t.id).sort());
    assert.deepEqual(r.plan.going.slice().sort(), want, `${JSON.stringify(trains.map((t) => t.seats))} on ${len} stops: ${r.log.join(' ')}`);
  }
});
