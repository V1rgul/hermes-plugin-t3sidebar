import test from 'node:test';
import assert from 'node:assert/strict';
import { pooledHistory, pastResetMarkers, planLabel, resetGroups } from '../desktop/plugin.js';

const sampleUnits = sample => Number.isFinite(sample.units) ? sample.units : sample.value;
function referencePooledHistory(samples) {
  const last = new Map(), points = [];
  for (const sample of [...samples].sort((a, b) => a.t - b.t)) {
    last.set(sample.account, sampleUnits(sample));
    let value = 0;
    for (const item of last.values()) value += item;
    const point = { t: sample.t, value, capacity: 0, count: last.size };
    if (points.length && points.at(-1).t === sample.t) points[points.length - 1] = point; else points.push(point);
  }
  return points;
}
function referencePastResetMarkers(accounts, samples, from, to, provider = null) {
  const info = new Map((accounts || []).map((account, index) => [account.id, { label: account.label || account.id, plan_label: planLabel(provider, account.plan), priority: Number.isFinite(account.priority) ? account.priority : Infinity, index }]));
  const previous = new Map(), steps = [];
  for (const sample of [...(samples || [])].sort((a, b) => a.t - b.t)) {
    const before = previous.get(sample.account);
    previous.set(sample.account, sample);
    if (!before || sample.t <= from || sample.t > to) continue;
    const restarted = sample.value > before.value || sample.resets_at !== null && before.resets_at !== null && sample.resets_at > before.resets_at + 60;
    const gain = sampleUnits(sample) - sampleUnits(before);
    if (restarted && gain > 1e-9) steps.push({ t: sample.t, account: sample.account, gain, reset_at: before.resets_at !== null && before.resets_at <= sample.t ? before.resets_at : sample.t });
  }
  const pooled = referencePooledHistory(samples || []);
  const levelAt = t => { let value = 0; for (const point of pooled) { if (point.t > t) break; value = point.value; } return value; };
  const rank = id => info.get(id) ?? { priority: Infinity, index: Infinity };
  return resetGroups(steps, 0).map(group => {
    const ordered = [...group.items].sort((a, b) => rank(a.account).priority - rank(b.account).priority || rank(a.account).index - rank(b.account).index);
    let top = levelAt(group.t) - ordered.reduce((sum, item) => sum + item.gain, 0);
    return { t: group.t, accounts: ordered.map(item => { const base = top; top += item.gain; return { id: item.account, label: info.get(item.account)?.label ?? item.account, plan_label: info.get(item.account)?.plan_label ?? null, reset_at: item.reset_at, base, top, gain: item.gain }; }) };
  });
}

function mulberry32(seed) {
  return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const ACCOUNTS = ['a', 'b', 'c', 'd', 'e'];
const WEIGHTS = { a: 100, b: 20, c: 33.3, d: 7.5, e: 250 };
function randomSamples(random, size) {
  const accounts = ACCOUNTS.slice(0, 1 + Math.floor(random() * ACCOUNTS.length)), samples = [];
  for (let index = 0; index < size; index++) {
    const account = accounts[Math.floor(random() * accounts.length)];
    const t = 1_000_000 + Math.floor(random() * size * 0.6) * 300;
    const value = random() < 0.15 ? 0 : random() < 0.3 ? Math.round(random() * 100) : random() * 100;
    const sample = { t, account, value, resets_at: random() < 0.2 ? null : t + Math.floor(random() * 6) * 3600 };
    // Hand-built samples may omit units, in which case percent is the fallback.
    if (random() >= 0.1) sample.units = value * WEIGHTS[account] / 100;
    samples.push(sample);
  }
  return samples;
}
const randomAccounts = random => ACCOUNTS.filter(() => random() < 0.8).map(id => ({ id, label: random() < 0.3 ? undefined : `Account ${id}`, plan: ['prolite', 'plus', 'team', undefined][Math.floor(random() * 4)], priority: random() < 0.2 ? undefined : Math.floor(random() * 3) }));

test('the pooled history summed once per distinct time equals the one re-summed per reading exactly, ties and missing units included', () => {
  assert.deepEqual(pooledHistory([]), []);
  const samples = Object.freeze([
    { t: 7, account: 'c', value: 0.7, units: 0.3 }, { t: 3, account: 'a', value: 10 },
    { t: 5, account: 'a', value: 9 }, { t: 5, account: 'b', value: 0.1, units: NaN }, { t: 5, account: 'a', value: 0.2 },
    { t: 8, account: 'b', value: 0.1, units: 0 }
  ].map(sample => Object.freeze(sample)));
  assert.deepEqual(pooledHistory(samples), [
    { t: 3, value: 10, capacity: 0, count: 1 }, { t: 5, value: 0.2 + 0.1, capacity: 0, count: 2 },
    { t: 7, value: 0.2 + 0.1 + 0.3, capacity: 0, count: 3 }, { t: 8, value: 0.2 + 0.3, capacity: 0, count: 3 }
  ]);
  const random = mulberry32(20261111);
  for (const size of [1, 2, 5, 8, 13, 21, 34, 55, 79]) {
    const seeded = randomSamples(random, size);
    assert.deepEqual(pooledHistory(seeded), referencePooledHistory(seeded), `size ${size}`);
  }
});

test('pooling and past resets reuse ordered readings and sort a shuffled history only once when rebuilding the pool', t => {
  const readings = Object.freeze([
    { t: 1, account: 'a', value: 10 }, { t: 2, account: 'b', value: 5 },
    { t: 2, account: 'a', value: 20 }, { t: 2, account: 'a', value: 30 }
  ].map(Object.freeze));
  const shuffled = Object.freeze([readings[1], readings[2], readings[0], readings[3]]);
  const points = referencePooledHistory(readings), markers = referencePastResetMarkers([], readings, 1, 2);
  const sort = Array.prototype.sort;
  let sorts = 0;
  t.after(() => { Array.prototype.sort = sort; });
  Array.prototype.sort = function (...args) { if (readings.includes(this[0])) sorts++; return sort.apply(this, args); };
  const pooled = pooledHistory(readings);
  assert.deepEqual(pooled, points);
  assert.deepEqual(pastResetMarkers([], readings, 1, 2, null, pooled), markers);
  assert.equal(sorts, 0);
  assert.deepEqual(pastResetMarkers([], shuffled, 1, 2), markers);
  assert.equal(sorts, 1);
});

test('past reset markers from the caller\'s pooled series equal the ones that rebuilt it, for every range', () => {
  const accounts = [{ id: 'b', label: 'Business', priority: 2 }, { id: 'c', plan: 'prolite', priority: 1 }, { id: 'a', priority: 1 }];
  const sample = (t, account, value, resets_at = null, units) => ({ t, account, value, resets_at, units });
  const samples = [
    sample(30, 'a', 60, 100, 6), sample(30, 'b', 7), sample(30, 'c', 2, 120), sample(30, 'unlisted', 3),
    sample(10, 'a', 20, 15, 2), sample(10, 'b', 3), sample(10, 'c', 1, 100), sample(10, 'unlisted', 1),
    sample(20, 'a', 40, 100, 4), sample(40, 'a', 58, 161, 7), sample(40, 'b', 6, null, 8), sample(40, 'c', 3, 120, 2)
  ];
  const provider = 'openai-codex', pooled = pooledHistory(samples);
  for (const [from, to, times] of [[-Infinity, Infinity, [20, 30, 40]], [20, 30, [30]], [30, 39, []], [30, 40, [40]], [15, 19, []]]) {
    const expected = referencePastResetMarkers(accounts, samples, from, to, provider);
    const actual = pastResetMarkers(accounts, samples, from, to, provider, pooled);
    assert.deepEqual(actual.map(group => group.t), times);
    assert.deepEqual(actual, expected, `range (${from}, ${to}] with the caller's series`);
    assert.deepEqual(pastResetMarkers(accounts, samples, from, to, provider), expected, `range (${from}, ${to}] without it`);
  }
  const [before, tied, after] = pastResetMarkers(accounts, samples, 10, 40, provider, pooled);
  assert.equal(before.accounts[0].reset_at, 15, 'a reported reset before the new reading supplies the marker time');
  assert.deepEqual(tied.accounts.map(item => [item.id, item.label, item.plan_label, item.reset_at]), [
    ['c', 'c', 'Pro 100', 30], ['a', 'a', null, 30], ['b', 'Business', null, 30], ['unlisted', 'unlisted', null, 30]
  ]);
  assert.deepEqual(after.accounts.map(item => [item.id, item.gain]), [['a', 1]], 'the reset-time jump counts despite a drop in percent, but a gain without a reset or a reset without a gain does not');
  assert.deepEqual(pastResetMarkers([], [], 0, 10), []);
  assert.deepEqual(pastResetMarkers(undefined, undefined, 0, 10, null, []), []);

  const random = mulberry32(4242);
  for (const size of [5, 8, 13, 21, 34, 55, 79]) {
    const seeded = randomSamples(random, size), metadata = randomAccounts(random), family = size % 2 ? 'openai-codex' : null;
    const times = [...new Set(seeded.map(item => item.t))].sort((a, b) => a - b);
    const from = times[Math.floor(times.length / 4)] - (size % 2 ? 0 : 150), to = times[Math.floor(times.length * 3 / 4)];
    assert.deepEqual(pastResetMarkers(metadata, seeded, from, to, family, pooledHistory(seeded)), referencePastResetMarkers(metadata, seeded, from, to, family), `size ${size}`);
  }
});
