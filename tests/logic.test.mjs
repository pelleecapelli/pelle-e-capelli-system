import assert from 'node:assert/strict';
import {
  toDate, dateKey, timeKey, addDays, weekdayOf, startOfWeek, dayRange, generateSlots,
  qualifiedTechs, pickTechnician, computeTotals, totalDuration, layoutLanes, phoneKey, waNumber, invoiceKey, invoiceProblem, bigPriceChanges,
  cannotReason,
} from '../site/js/logic.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('timezone round-trip', () => {
  const d = toDate('2026-12-11', '10:30');
  assert.equal(d.toISOString(), '2026-12-11T06:30:00.000Z');
  assert.equal(dateKey(d), '2026-12-11');
  assert.equal(timeKey(d), '10:30');
  assert.equal(timeKey(toDate('2026-12-11', '00:05')), '00:05');
});
t('weekday / addDays / week start', () => {
  assert.equal(weekdayOf('2026-12-11'), 5);            // Friday
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(startOfWeek('2026-12-11'), '2026-12-07'); // Monday
  assert.equal(startOfWeek('2026-12-13'), '2026-12-07'); // Sunday belongs to Mon-start week
});
t('dayRange spans 24h in salon time', () => {
  const [a, b] = dayRange('2026-12-11');
  assert.equal(a, '2026-12-10T20:00:00.000Z');
  assert.equal(b, '2026-12-11T20:00:00.000Z');
});

const base = { date: '2027-01-05', openTime: '10:00:00', closeTime: '20:00:00', slotMinutes: 30, bufferMins: 10, now: new Date('2027-01-01T00:00:00Z') };

t('slots: empty day, last slot must fit before closing', () => {
  const s = generateSlots({ ...base, durationMins: 90, busy: [] });
  assert.equal(s[0], '10:00');
  assert.equal(s.at(-1), '18:30');                      // 18:30 + 90 = 20:00
  assert.ok(!s.includes('19:00'));
});
t('slots: existing booking blocks overlap incl. buffer', () => {
  const busy = [{ start_at: toDate('2027-01-05', '12:00').toISOString(), block_end: toDate('2027-01-05', '13:10').toISOString() }];
  const s = generateSlots({ ...base, durationMins: 60, busy });
  assert.ok(s.includes('10:30'));        // 10:30–11:30 (+10 buffer = 11:40) free
  assert.ok(!s.includes('11:30'));       // would run into the 12:00 booking via buffer
  assert.ok(!s.includes('12:30'));
  assert.ok(!s.includes('13:00'));       // still inside blocked 13:10
  assert.ok(s.includes('13:30'));
});
t('slots: back-to-back allowed when buffer fits', () => {
  const busy = [{ start_at: toDate('2027-01-05', '12:00').toISOString(), block_end: toDate('2027-01-05', '13:00').toISOString() }];
  const s = generateSlots({ ...base, bufferMins: 0, durationMins: 60, busy });
  assert.ok(s.includes('11:00') && s.includes('13:00'));
});
t('slots: past times are dropped today (30 min grace)', () => {
  const now = toDate('2027-01-05', '14:10');
  const s = generateSlots({ ...base, now, durationMins: 30, busy: [] });
  assert.equal(s[0], '13:60'.replace('13:60', '14:00')); // 14:00 started <30 min ago → still bookable (walk-in)
  assert.ok(!s.includes('13:30'));
});

const techs = [
  { id: 'a', active: true, working_days: [1, 2, 3] },
  { id: 'b', active: true, working_days: [2, 3] },
  { id: 'c', active: false, working_days: [2] },
];
const ts = new Map([['a', new Set(['s1', 's2'])], ['b', new Set(['s1'])], ['c', new Set(['s1', 's2'])]]);
t('qualifiedTechs: skills, weekday, active', () => {
  assert.deepEqual(qualifiedTechs(techs, ts, ['s1'], 2).map(x => x.id), ['a', 'b']);
  assert.deepEqual(qualifiedTechs(techs, ts, ['s1', 's2'], 2).map(x => x.id), ['a']);
  assert.deepEqual(qualifiedTechs(techs, ts, ['s1'], 1).map(x => x.id), ['a']);
  assert.deepEqual(qualifiedTechs(techs, ts, ['s9'], 2), []);
});
t('pickTechnician: lightest day wins, ties deterministic', () => {
  const busyAll = [{ technician_id: 'a' }, { technician_id: 'a' }, { technician_id: 'b' }];
  assert.equal(pickTechnician(['a', 'b'], busyAll), 'b');
  assert.equal(pickTechnician(['b', 'a'], []), 'a');
});

t('totals: discount capped, VAT on net', () => {
  const lines = [
    { kind: 'booked', price: 100, qty: 1, duration_mins: 45 },
    { kind: 'booked', price: 50, qty: 2, duration_mins: 20 },
    { kind: 'additional', price: 30, qty: 1, duration_mins: 15 },
  ];
  assert.deepEqual(computeTotals(lines, 0, 0.05), { booked: 200, additional: 30, subtotal: 230, discount: 0, net: 230, vat: 11.5, total: 241.5 });
  assert.equal(computeTotals(lines, 30, 0.05).total, 210);
  assert.equal(computeTotals(lines, 9999, 0.05).total, 0);
  assert.equal(totalDuration(lines), 85);              // additional lines don't extend the slot
  assert.equal(totalDuration([{ price: 1, duration_mins: 30, qty: 2 }]), 60); // form lines have no kind
});
t('layoutLanes: overlaps share width, others full', () => {
  const items = [
    { start: 0, end: 60 }, { start: 30, end: 90 }, { start: 100, end: 120 },
  ];
  const out = layoutLanes(items);
  assert.deepEqual(out.map(i => [i.lane, i.lanes]), [[0, 2], [1, 2], [0, 1]]);
});
t('phone normalisation matches SQL', () => {
  assert.equal(phoneKey('050 123 4567'), '0501234567');
  assert.equal(phoneKey('+971 50 123 4567'), '0501234567');
  assert.equal(phoneKey('00971501234567'), '0501234567');
  assert.equal(waNumber('050 123 4567'), '971501234567');
  assert.equal(waNumber('+971501234567'), '971501234567');
});



// ---- Stage A: planner ----
import { expandCart, assignTechnicians, suggestTimes, priceFor } from '../site/js/logic.js';
{
  const svc = (id, code, dur, pis, phs) => ({ id, code, name: code, duration_mins: dur, price_is: pis, price_hs: phs, active: true });
  const mani = svc('m', 'NL-001', 45, 90, 120), pedi = svc('p', 'NL-002', 60, 135, 180), cut = svc('c', 'HR-010', 45, 80, null);
  const combo = { id: 'cb', code: 'CMB-001', name: 'Mani+Pedi', price_is: 225, price_hs: 300 };
  const techs = [
    { id: 'A', name: 'Ann', active: true, does_home: true }, { id: 'B', name: 'Bea', active: true, does_home: false }, { id: 'C', name: 'Cy', active: true, does_home: true },
  ];
  const ts = new Map([['A', new Set(['m', 'p', 'c'])], ['B', new Set(['m', 'p', 'c'])], ['C', new Set(['m'])]]);
  const start = toDate('2027-01-05', '10:00').getTime();
  const ctx = (busy = [], loc = 'IS') => ({ technicians: techs, techServices: ts, busy, loc, travel: 20, buffer: 10, works: () => true, openTime: '10:00', closeTime: '19:00', slotMinutes: 30 });

  t('combo price split in proportion (IS 225 → 90 + 135)', () => {
    const { lines } = expandCart([{ type: 'combo', combo, parts: [mani, pedi], timing: 'same', techIds: {} }], 'IS', start);
    assert.deepEqual(lines.map(l => l.price), [90, 135]);
  });
  t('combo price split HS (300 → 120 + 180) and rounding sums exactly', () => {
    const { lines } = expandCart([{ type: 'combo', combo, parts: [mani, pedi], timing: 'same', techIds: {} }], 'HS', start);
    assert.deepEqual(lines.map(l => l.price), [120, 180]);
    const odd = { ...combo, price_is: 100 };
    const r = expandCart([{ type: 'combo', combo: odd, parts: [mani, pedi], timing: 'same', techIds: {} }], 'IS', start).lines;
    assert.equal(r[0].price + r[1].price, 100);
  });
  t('same-time combo overlaps, sequential does not', () => {
    const same = expandCart([{ type: 'combo', combo, parts: [mani, pedi], timing: 'same', techIds: {} }], 'IS', start);
    assert.equal(same.lines[0].start, same.lines[1].start); assert.equal(same.end, start + 60 * 60000);
    const seq = expandCart([{ type: 'combo', combo, parts: [mani, pedi], timing: 'sequential', techIds: {} }], 'IS', start);
    assert.equal(seq.lines[1].start, seq.lines[0].end); assert.equal(seq.end, start + 105 * 60000);
  });
  t('same-time combo needs two different technicians', () => {
    const cart = [{ type: 'combo', combo, parts: [mani, pedi], timing: 'same', techIds: {} }];
    const { lines } = expandCart(cart, 'IS', start);
    const r = assignTechnicians(lines, ctx());
    assert.ok(r.ok); assert.notEqual(r.lines[0].techId, r.lines[1].techId);
  });
  t('busy technician is skipped; fully busy gives a reason', () => {
    const { lines } = expandCart([{ type: 'service', service: cut, qty: 1, techId: null }], 'IS', start);
    const busyA = [{ technician_id: 'A', s: start, e: start + 3600000 }];
    assert.equal(assignTechnicians(lines, ctx(busyA)).lines[0].techId, 'B');
    const both = [...busyA, { technician_id: 'B', s: start, e: start + 3600000 }];
    assert.equal(assignTechnicians(lines, ctx(both)).ok, false);
  });
  t('home service uses only home technicians and blocks travel', () => {
    const { lines } = expandCart([{ type: 'service', service: mani, qty: 1, techId: null }], 'HS', start);
    const r = assignTechnicians(lines, ctx([], 'HS'));
    assert.ok(['A', 'C'].includes(r.lines[0].techId));
    // A is busy until 5 minutes before start: travel (20) makes the booking clash
    const busy = [{ technician_id: 'A', s: start - 3600000, e: start - 5 * 60000 }, { technician_id: 'C', s: start - 3600000, e: start - 5 * 60000 }];
    assert.equal(assignTechnicians(lines, ctx(busy, 'HS')).ok, false);
    assert.equal(priceFor(cut, 'HS'), null);
  });
  t('suggestTimes offers nearest free time', () => {
    const cart = [{ type: 'service', service: cut, qty: 1, techId: 'A' }];
    const busy = [{ technician_id: 'A', s: start, e: start + 60 * 60000 }];
    const r = suggestTimes(cart, ctx(busy), '2027-01-05', '10:00');
    assert.equal(r.exact, null); assert.ok(r.alts.length > 0); assert.equal(r.alts[0].time, '11:00');
  });
}
import { jobTotals, rankServices } from '../site/js/logic.js';
t('jobTotals: unconfirmed and cancelled lines excluded; approved discount only', () => {
  const lines = [{ status: 'active', confirmed: true, price: 90, qty: 1 }, { status: 'active', confirmed: true, price: 150, qty: 1 },
    { status: 'cancelled', confirmed: true, price: 80, qty: 1 }, { status: 'active', confirmed: false, price: 80, qty: 1 }];
  assert.deepEqual(jobTotals({ vat_rate: 0.05, discount_status: 'none', discount_amount: 0 }, lines), { subtotal: 240, discount: 0, net: 240, vat: 12, total: 252 });
  assert.equal(jobTotals({ vat_rate: 0.05, discount_status: 'pending', discount_amount: 24 }, lines).discount, 0);
  const a = jobTotals({ vat_rate: 0.05, discount_status: 'approved', discount_amount: 24 }, lines);
  assert.deepEqual([a.discount, a.vat, a.total], [24, 10.8, 226.8]);
});
t('rankServices: prefix first, word prefix next, max 5', () => {
  const items = ['Manicure', 'Mani + Pedi combo', 'Pedicure', 'Gel manicure', 'Makeup', 'Massage', 'Mask', 'Mud wrap'].map((name, i) => ({ name, code: `X-${i}`, category: 'c' }));
  const r = rankServices(items, 'm', 5);
  assert.equal(r.shown.length, 5); assert.ok(r.total >= 7);
  assert.equal(rankServices(items, 'ped').shown[0].name, 'Pedicure');
  assert.ok(rankServices(items, 'ped').shown.some(x => x.name === 'Mani + Pedi combo'));
});
t('invoice numbers: same number written differently, and junk', () => {
  assert.equal(invoiceKey(' INV-20417 '), 'inv20417'); assert.equal(invoiceKey('inv 20417'), invoiceKey('INV20417'));
  assert.equal(invoiceProblem(''), ''); assert.equal(invoiceProblem('INV-1'), '');
  for (const bad of ['0', '00', '000', 'x', 'abc', 'aaaa', '1']) assert.notEqual(invoiceProblem(bad), '', bad);
});
t('price changes above 30% are flagged', () => {
  assert.equal(bigPriceChanges({ price_is: 250, price_hs: 300 }, { price_is: 2500, price_hs: 300 }).length, 1);
  assert.equal(bigPriceChanges({ price_is: 100 }, { price_is: 130 }).length, 0);      // exactly 30%
  assert.equal(bigPriceChanges({ price_is: 100 }, { price_is: 69 }).length, 1);       // down by 31%
  assert.equal(bigPriceChanges({ price_is: null }, { price_is: 500 }).length, 0);     // newly offered
  assert.equal(bigPriceChanges({ price_is: 100 }, { price_is: null }).length, 0);     // no longer offered
});
t('why a technician cannot take a service is named', () => {
  const sv = { id: 's1' }, l = { service: sv, name: 'Hair colour' }, skills = new Map([['t1', new Set(['s1'])], ['t2', new Set()]]);
  const c = (t, extra = {}) => cannotReason(t, l, { techServices: skills, works: () => true, date: '2027-01-04', loc: 'IS', ...extra });
  assert.match(c({ id: 't2', name: 'Joy', active: true }), /Joy is not set up for Hair colour/);
  assert.match(c({ id: 't1', name: 'Joy', active: false }), /inactive/);
  assert.match(c({ id: 't1', name: 'Joy', active: true }, { works: () => false }), /not working on that day/);
  assert.match(c({ id: 't1', name: 'Joy', active: true, does_home: false }, { loc: 'HS' }), /home service/);
});
console.log(`\n${n} tests passed`);
