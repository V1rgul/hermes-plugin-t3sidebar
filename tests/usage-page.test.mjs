import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import plugin, * as usage from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
let root;
const H = 3600, D = 86400;
// Yield to TanStack Query's queued notifications; no animation needs a fixed sleep.
const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const button = label => $$('button').find(node => node.textContent === label || node.getAttribute('aria-label') === label);
async function click(node) { assert.ok(node, 'element to click exists'); await act(async () => node.click()); await tick(); }
async function key(node, name) { await act(async () => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true }))); await tick(); }
async function render(...contributions) {
  root = createRoot($('#app'));
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, ...contributions.map(contribution => contribution.render()))));
  await tick(); await tick();
}
const page = () => mock.control.contributions.find(item => item.id === 'usage');
const limitsPage = () => mock.control.contributions.find(item => item.id === 'limits');
afterEach(async () => {
  if (root) { await act(async () => root.unmount()); root = null; }
  mock.control.disposers.forEach(dispose => dispose());
  mock.reset();
});

// The default `prolite` fixture is Pro 100: one percentage point equals one pool unit.
const account = (id, priority, remaining, resetsAt, period = 604800, fetched = 1000, plan = 'prolite') => ({ id, label: id, priority, plan, fetched_at: fetched,
  windows: [{ key: 'weekly', label: 'Weekly', window_seconds: period, remaining_percent: remaining, resets_at: resetsAt }] });
const codex = { provider: 'openai-codex' };
const remainingOf = result => result.accounts.map(item => ({ id: item.id, remaining: item.remaining }));
const round = points => points.map(point => [Math.round(point.t), Math.round(point.value * 1000) / 1000]);

test('projection drains the lowest priority number first, then the next account', () => {
  const now = 1000;
  const result = usage.projectPool([account('b', 2, 80, now + 10 * D), account('a', 1, 50, now + 10 * D)], [], 'weekly', now, 10 * H, { rate: 10, ...codex });
  assert.equal(result.current, 130); assert.equal(result.capacity, 200);
  assert.deepEqual(round(result.points), [[now, 130], [now + 5 * H, 80], [now + 10 * H, 30]]);
  assert.deepEqual(remainingOf(result), [{ id: 'a', remaining: 0 }, { id: 'b', remaining: 30 }]);
  assert.equal(result.resets.length, 0);
  assert.deepEqual(result.nextReset, { t: now + 10 * D, gain: null });
});

test('projection steps each account back to 100% at every reset and rolls its window forward', () => {
  const now = 1000;
  const result = usage.projectPool([account('a', 1, 20, now + H, 5 * H), account('b', 2, 60, now + 3 * H, 5 * H)], [], 'weekly', now, 8 * H, { rate: 10, ...codex });
  assert.deepEqual(round(result.points), [[now, 80], [now + H, 70], [now + H, 160], [now + 3 * H, 140], [now + 3 * H, 180], [now + 6 * H, 150], [now + 6 * H, 200], [now + 8 * H, 180]]);
  assert.deepEqual(result.resets.map(item => [item.t - now, item.account, Math.round(item.gain)]), [[H, 'a', 90], [3 * H, 'b', 40], [6 * H, 'a', 50]]);
  assert.deepEqual(result.nextReset, { t: now + H, gain: 90 });
});

test('a reset that passed after the last reading counts the account full and schedules the next window', () => {
  const now = 10_000;
  const result = usage.projectPool([account('a', 1, 30, now - 600, D, now - 900)], [], 'weekly', now, 2 * D, { rate: 0, ...codex });
  assert.equal(result.current, 100);
  assert.deepEqual(result.resets.map(item => item.t - now), [D - 600, 2 * D - 600], 'resets continue one window after the missed one');
  const noPeriod = usage.projectPool([{ id: 'a', priority: 1, plan: 'prolite', fetched_at: now - 900, windows: [{ key: 'weekly', remaining_percent: 30, resets_at: now - 600 }] }], [], 'weekly', now, 2 * D, { rate: 0, ...codex });
  assert.equal(noPeriod.current, 100); assert.equal(noPeriod.nextReset, null);
  const already = usage.projectPool([account('a', 1, 30, now - 600, D, now - 300)], [], 'weekly', now, H, { rate: 0, ...codex });
  assert.equal(already.current, 30, 'a reading taken after the reset already reflects it');
});

test('without drain data the projection is flat apart from resets, and unknown readings stay out of the pool', () => {
  const now = 1000;
  const accounts = [account('a', 1, 40, now + 2 * H, 5 * H), { id: 'u', priority: 2, fetched_at: null, windows: [{ key: 'weekly', remaining_percent: null, resets_at: null }] }];
  const result = usage.projectPool(accounts, [], 'weekly', now, 4 * H, codex);
  assert.equal(result.rate, null); assert.equal(result.unknown, true);
  assert.deepEqual(round(result.points), [[now, 40], [now + 2 * H, 40], [now + 2 * H, 100], [now + 4 * H, 100]]);
  assert.deepEqual(result.unknownAccounts, ['u']); assert.equal(result.capacity, 100);
});

test('compacted history gives the same drain rates, pooled line, past resets, projection and verdict as every sample', () => {
  const now = 1_800_000_000;
  const accounts = [
    { id: '7ad3ca', plan: 'prolite', priority: 0, fetched_at: now - 599.6, windows: [{ key: 'weekly', remaining_percent: 66.667, resets_at: now + 7200.2 }, { key: 'five_hour', remaining_percent: 50, resets_at: now + H }] },
    { id: '7c202b', plan: 'prolite', priority: 1, fetched_at: now - 450, windows: [{ key: 'weekly', remaining_percent: 70, resets_at: now + 7200 }] }
  ];
  const readings = (account, window, offsets, remaining_percent, resets) => ({ account, window, plan: 'prolite', t: offsets.map(offset => now + offset), remaining_percent, resets_at: resets.map(offset => now + offset) });
  const other = readings('7c202b', 'weekly', [-2850, -1650, -450], [80, 75, 70], Array(3).fill(7200));
  const all = [-3000, -2700, -2400, -2100, -1800, -1500, -1200, -900, -600];
  const raw = [readings('7ad3ca', 'five_hour', all, [60, 60, 60, 60, 60, 60, 50, 50, 50], Array(9).fill(H)),
    readings('7ad3ca', 'weekly', all, [90, 90, 90, 100, 100, 100, 66.7, 66.7, 66.7], [-2250, -2250, -2250, ...Array(6).fill(7200)]), other];
  // Frozen output of `python tests/test_usage_limits.py --compaction-fixture`, with timestamps written relative to the fixture epoch.
  const wire = [readings('7ad3ca', 'five_hour', [-3000, -1500, -1200, -600], [60, 60, 50, 50], Array(4).fill(H)),
    readings('7ad3ca', 'weekly', [-3000, -2400, -2100, -1500, -1200, -600], [90, 90, 100, 100, 66.7, 66.7], [-2250, -2250, ...Array(4).fill(7200)]), other];
  const parse = history => usage.validUsageLimits({ providers: [{ ...codex, accounts, history }] }).providers[0];
  const full = parse(raw), compact = parse(wire), rounded = value => Math.round(value * 1000) / 1000;
  const cases = [
    { window: 'weekly', covered: 2550, used: 43.333, short: [1375, 925, 23.312], horizon: H / 2,
      steps: [[-3000, 90], [-2850, 170], [-2100, 180], [-1650, 175], [-1200, 141.7], [-600, 141.667], [-450, 136.667]],
      marks: [[-2100, '7ad3ca', 170, 180, 10]], projection: [[0, 136.667], [1800, 106.079]] },
    { window: 'five_hour', covered: 2400.4, used: 10, short: [1375, 775.4, 5.833], horizon: 2 * H,
      steps: [[-3000, 60], [-1200, 50]], marks: [], projection: [[0, 50], [3600, 35.002], [3600, 100], [7200, 85.002]] }
  ];
  for (const data of [full, compact]) {
    for (const { window, covered, used, short, horizon, steps, marks, projection } of cases) {
      const samples = usage.limitSamples(data.accounts, data.history, window, data.provider);
      for (const [lookback, span, consumed, partial] of [[720 * H, covered, used, true], [12 * H, covered, used, true], [H, covered, used, true], [3000, covered, used, false], [...short, true]]) {
        const stats = usage.drainStats(samples, now, lookback);
        assert.deepEqual([rounded(stats.coveredS), rounded(stats.consumed), stats.partial], [span, consumed, partial], `${window}, ${lookback}s lookback coverage and drain`);
        assert.ok(Math.abs(stats.rate - consumed * H / span) < 0.003, `${window}, ${lookback}s rate: ${stats.rate}`);
      }
      const pooled = usage.pooledHistory(samples);
      assert.deepEqual(pooled.filter((point, index) => point.value !== pooled[index - 1]?.value).map(({ t, value }) => [Math.round(t - now), rounded(value)]), steps, `${window} pooled steps`);
      const resets = usage.pastResetMarkers(data.accounts, samples, now - 12 * H, now, data.provider, pooled);
      assert.deepEqual(resets.flatMap(group => group.accounts.map(item => [group.t - now, item.id, item.base, item.top, item.gain])), marks, `${window} past reset markers`);
      const projected = usage.projectPool(data.accounts, data.history, window, now, horizon, { lookbackS: 12 * H, provider: data.provider });
      assert.deepEqual(round(projected.points).map(([t, value]) => [t - now, value]), projection, `${window} projected steps`);
    }
  }
  const verdict = usage.limitsVerdict(compact, usage.USAGE_DEFAULTS, now);
  assert.deepEqual(verdict, usage.limitsVerdict(full, usage.USAGE_DEFAULTS, now));
  assert.deepEqual([verdict.status, verdict.severity, verdict.remaining, verdict.capacity], ['waste', 'low', 136.667, 200]);
});

test('a smaller pool keeps the historical 220-unit scale without counting departures or plan changes as usage', () => {
  const series = (account, plan, t, remaining_percent, ended_at) => ({ account, plan, window: 'weekly', t, remaining_percent, ended_at });
  const accounts = [{ id: 'a', plan: 'prolite' }, { id: 'b', plan: 'team' }];
  const history = usage.limitHistoryRows([
    series('a', 'prolite', [100, 200, 400], [80, 75, 70]), series('b', 'team', [100, 400], [50, 50]),
    series('gone', 'prolite', [100, 200], [90, 85], 300)
  ]);
  const samples = usage.limitSamples(accounts, history, 'weekly', 'openai-codex');
  assert.deepEqual(usage.pooledHistory(samples).map(p => [p.t, p.value, p.capacity]), [[100, 180, 220], [200, 170, 220], [300, 85, 120], [400, 80, 120]]);
  const projection = usage.projectPool(accounts, history, 'weekly', 400, H, codex);
  assert.deepEqual([projection.current, projection.capacity, usage.drainStats(samples, 400).consumed], [80, 120, 15]);
  const changed = usage.limitHistoryRows([series('a', 'team', [100], [50], 200), series('a', 'prolite', [200], [90], 300), series('a', 'team', [300], [50])]);
  const switched = usage.limitSamples([{ id: 'a', plan: 'team' }], changed, 'weekly', 'openai-codex');
  assert.deepEqual(usage.pooledHistory(switched).map(p => p.value), [10, 90, 10]);
  assert.equal(usage.drainStats(switched, 400).consumed, 0);
  assert.deepEqual(usage.pastResetMarkers(accounts, switched, 0, 400, 'openai-codex'), []);
});

test('limit history rows come from the compacted series, in time order', () => {
  const series = [{ account: 'b', window: 'weekly', plan: 'team', t: [10, 30], remaining_percent: [50, 49.5], resets_at: [100, null] }, { account: 'a', window: 'weekly', plan: null, t: [10, 20], remaining_percent: [60, null], resets_at: [90, 90] }, { account: 5, window: 'weekly', t: [1] }, null];
  assert.deepEqual(usage.limitHistoryRows(series), [
    { t: 10, account: 'a', window: 'weekly', plan: null, remaining_percent: 60, resets_at: 90 }, { t: 10, account: 'b', window: 'weekly', plan: 'team', remaining_percent: 50, resets_at: 100 },
    { t: 20, account: 'a', window: 'weekly', plan: null, remaining_percent: null, resets_at: 90 }, { t: 30, account: 'b', window: 'weekly', plan: 'team', remaining_percent: 49.5, resets_at: null }]);
  assert.deepEqual(usage.limitHistoryRows([{ t: 20, account: 'a', window: 'weekly', remaining_percent: 1, resets_at: null }]), []);
  assert.deepEqual([usage.limitHistoryRows(null), usage.validUsageLimits({ providers: [{ provider: 'x', history: series }] }).providers[0].history.length], [[], 4]);
});

test('drain rate pools consumption over the lookback and ignores reset jumps', () => {
  const now = 100 * H;
  const samples = usage.limitSamples([account('a', 1, 90, now + 8 * D, 7 * D, now), { id: 'b', plan: 'prolite' }], [
    { t: now - 8 * H, account: 'a', window: 'weekly', remaining_percent: 99, resets_at: now + D },
    { t: now - 3 * H, account: 'a', window: 'weekly', remaining_percent: 80, resets_at: now + D },
    { t: now - 2 * H, account: 'a', window: 'weekly', remaining_percent: 70, resets_at: now + D },
    { t: now - H, account: 'a', window: 'weekly', remaining_percent: 100, resets_at: now + 8 * D },
    { t: now - 2 * H, account: 'b', window: 'weekly', remaining_percent: 50, resets_at: now + 3 * D },
    { t: now - H, account: 'b', window: 'weekly', remaining_percent: 49, resets_at: now + 4 * D },
    { t: now - H, account: 'b', window: 'five_hour', remaining_percent: 0, resets_at: null }
  ], 'weekly', 'openai-codex');
  assert.deepEqual(samples.filter(item => item.account === 'a').slice(-2).map(item => [item.t, item.value]), [[now - H, 100], [now, 90]], 'a snapshot newer than history joins the samples');
  // A new reset time invalidates even a falling pair; a pair straddling the lookback contributes only its in-range fraction.
  const six = usage.drainStats(samples, now, 6 * H);
  assert.deepEqual([Math.round(six.rate * 1000) / 1000, six.coveredS, Math.round(six.consumed * 1000) / 1000, six.partial], [Math.round(31.4 / 6 * 1000) / 1000, 6 * H, 31.4, false]);
  const wide = usage.drainStats(samples, now, 12 * H);
  assert.deepEqual([wide.rate, wide.coveredS, wide.consumed, wide.partial], [39 / 8, 8 * H, 39, true], 'less history than the lookback uses what exists and says so');
  assert.equal(usage.drainStats(samples, now, 8 * H).partial, false);
  assert.equal(usage.drainStats(samples, now, H).rate, 10, 'one hour sees only the 100→90 drop after the reset');
  assert.equal(usage.drainRate(samples.slice(-1), now), null, 'a single reading has no rate');
  assert.equal(usage.drainRate([{ t: now - 300, account: 'a', value: 50, resets_at: null }, { t: now, account: 'a', value: 49, resets_at: null }], now), 12, 'two readings five minutes apart are enough: the rate uses whatever history exists');
});

test('an earlier unknown plan cannot extend the measured drain or supply a zero rate', () => {
  const now = 12 * H;
  const history = usage.limitHistoryRows([
    { account: 'a', window: 'weekly', plan: null, t: [0, 10 * H], remaining_percent: [99, 95], ended_at: 11 * H },
    { account: 'a', window: 'weekly', plan: 'prolite', t: [11 * H, now], remaining_percent: [92, 80] }
  ]);
  const samples = usage.limitSamples([{ id: 'a', plan: 'prolite' }], history, 'weekly', 'openai-codex');
  assert.equal(usage.drainRate(samples, now), 12);
  assert.equal(usage.drainRate(samples, 11 * H), null);
});

test('drain rate ignores readings at 0% remaining (Hermes reports Anthropic 1% used as 100%)', () => {
  const now = 100 * H, reading = (t, value) => ({ t, account: 'claude-code', value, resets_at: null });
  const stats = usage.drainStats([reading(now - 2 * H, 100), reading(now - H, 0), reading(now, 98)], now, 2 * H);
  assert.deepEqual([stats.rate, stats.coveredS, stats.consumed], [1, 2 * H, 2], 'only the real 100 → 98 delta counts, over the full covered time');
  assert.equal(usage.drainRate([{ t: now - H, account: 'a', value: 0, resets_at: null }, { t: now, account: 'a', value: 0, resets_at: null }], now), null, 'an account seen only at zero has no rate');
});

test('pace tick and windows follow the contract keys', () => {
  assert.equal(usage.paceRemainingPercent({ resets_at: 1000 + 0.25 * 604800, window_seconds: 604800 }, 1000), 25);
  assert.equal(usage.paceRemainingPercent({ resets_at: null, window_seconds: 604800 }, 1000), null);
  const catalog = usage.windowCatalog({ accounts: [{ windows: [{ key: 'weekly:gpt', label: 'Weekly gpt' }, { key: 'weekly', label: 'Weekly' }, { key: 'w7200', label: '2h', window_seconds: 7200 }, { key: 'five_hour', label: '5h' }] }], history: [] });
  assert.deepEqual(catalog.map(item => item.key), ['five_hour', 'weekly', 'w7200', 'weekly:gpt']);
});

test('windows without a provider label are named by their length, in hours below a day', () => {
  const label = win => usage.windowLabel(win);
  assert.equal(label({ key: 'w2592000', label: null, window_seconds: 2592000 }), '30 days');
  assert.equal(label({ key: 'w2592000_2' }), '30 days', 'the length is read from the key when the window has no duration');
  assert.equal(label({ key: 'w18000_2', window_seconds: 18000 }), '5 hours');
  assert.equal(label({ key: 'w129600' }), '36 hours');
  assert.equal(label({ key: 'w86400' }), '1 day');
  assert.equal(label({ key: 'w5400' }), '90 minutes');
  assert.equal(label({ key: 'five_hour' }), '5 hours', 'a named window seen only in history has no provider label');
  assert.equal(label({ key: 'weekly' }), '7 days');
  assert.equal(label({ key: 'five_hour', label: 'Current session' }), 'Current session');
  assert.equal(label({ key: 'w2592000', label: 'Usage pool', window_seconds: 2592000 }), 'Usage pool', 'a provider label wins over the length');
});

test('a window no current account reports is offered only while the chart range still shows its samples', () => {
  const now = 1_000_000_000, D = 86400;
  const provider = history => ({ accounts: [{ windows: [{ key: 'weekly', label: 'Weekly', window_seconds: 604800 }] }], history: usage.limitHistoryRows(history) });
  const gone = { account: 'gone', window: 'w2592000', t: [now - 5 * D, now - 4 * D], remaining_percent: [100, 100] };
  const pooled = provider([gone, { account: 'a', window: 'weekly', t: [now - 30 * D], remaining_percent: [50] }]);
  const range = past => ({ weekly: { past, future: 168 }, session: { past: 5, future: 24 } });
  assert.deepEqual(usage.windowCatalog(pooled, { now, range: range(168) }).map(item => `${item.key}=${item.label}`), ['weekly=Weekly', 'w2592000=30 days']);
  assert.deepEqual(usage.windowCatalog(pooled, { now, range: range(24) }).map(item => item.key), ['weekly'], 'a current window stays even when its history is older than the range');
  assert.deepEqual(usage.windowCatalog(pooled).map(item => item.key), ['weekly', 'w2592000'], 'without a range every recorded window is kept');
  assert.deepEqual(usage.windowCatalog(provider([{ ...gone, ended_at: now - 12 * 3600 }]), { now, range: range(24) }).map(item => item.key), ['weekly', 'w2592000'], 'a series runs until it was closed');
  const session = { accounts: [], history: usage.limitHistoryRows([{ account: 'a', window: 'five_hour', t: [now - 6 * 3600], remaining_percent: [80] }]) };
  assert.deepEqual(usage.windowCatalog(session, { now, range: range(720) }).map(item => item.key), [], 'a session window follows the session range');
  const xai = { accounts: [{ windows: [{ key: 'w2592000', label: 'Usage pool', window_seconds: 2592000 }] }], history: [] };
  assert.deepEqual(usage.sharedWindowCatalog([pooled, xai]).map(item => `${item.key}=${item.label}`), ['weekly=Weekly', 'w2592000=Usage pool'], 'a provider still reporting the window names it, not another\'s history');
});

test('lookback stops are discrete, labeled and drive how much history the limits query asks for', () => {
  assert.equal(usage.USAGE_DEFAULTS.lookback, 12);
  const last = usage.LOOKBACK_STOPS.length - 1;
  const stops = Array.from({ length: last + 1 }, (_, position) => usage.lookbackAtPosition(position));
  assert.deepEqual([stops[0], stops[last]], [720, 1], 'the left end is 30 days and the right end is one hour');
  stops.forEach((hours, position) => {
    if (position > 0) assert.ok(hours < stops[position - 1], 'moving right shortens the averaging period');
    assert.equal(usage.lookbackPosition(hours), position, `stored ${hours}h round-trips through the slider`);
  });
  assert.equal(usage.lookbackAtPosition(usage.lookbackPosition(999)), 12, 'unknown hours show the 12h default');
  assert.deepEqual([-3, last + 3, 'x'].map(usage.lookbackAtPosition), [720, 1, 720], 'out-of-range positions clamp');
  assert.deepEqual([1, 12, 24, 720].map(usage.lookbackLabel), ['1h', '12h', '1d', '30d']);
  assert.deepEqual([1, 12, 168, 360, 720].map(hours => usage.limitsHistoryHours(hours)), [168, 168, 168, 360, 720]);
  // Fetch enough for both window groups so switching windows does not need another history read.
  const range = (weekly, session) => ({ weekly: { past: weekly, future: 168 }, session: { past: session, future: 24 } });
  assert.deepEqual([usage.limitsHistoryHours(12, range(720, 5)), usage.limitsHistoryHours(12, range(24, 168)), usage.limitsHistoryHours(360, range(168, 24)), usage.limitsHistoryHours(12, null)], [720, 168, 360, 168]);
  assert.equal(usage.limitsHistoryHours(2000), 840, 'the backend caps history at 840 hours');
  assert.deepEqual([usage.coverageText(20 * 60), usage.coverageText(5.4 * H), usage.coverageText(47 * H), usage.coverageText(9.8 * D)], ['20m', '5h', '47h', '10d']);
});

test('the projection rate follows the lookback and reports partial coverage', () => {
  const now = 1_000_000;
  const history = [-10, -3, -2, -1, 0].map(hour => ({ t: now + hour * H, account: 'a', window: 'weekly', remaining_percent: hour === -10 ? 98 : 70 - (hour + 3), resets_at: now + 3 * D }));
  const accounts = [account('a', 1, 67, now + 3 * D, 604800, now)];
  const short = usage.projectPool(accounts, history, 'weekly', now, D, { lookbackS: 2 * H, ...codex });
  assert.deepEqual([short.rate, short.partial], [1, false]);
  const wide = usage.projectPool(accounts, history, 'weekly', now, D, { lookbackS: 30 * D, ...codex });
  assert.deepEqual([wide.rate, wide.coveredS, wide.partial], [31 / 10, 10 * H, true]);
  const none = usage.projectPool(accounts, history.slice(-1), 'weekly', now, D, { lookbackS: 12 * H, ...codex });
  assert.deepEqual([none.rate, none.partial, round(none.points)], [null, false, [[now, 67], [now + D, 67]]], 'with a single reading the projection stays flat');
});

test('the first zero crossing is interpolated and ignores a later refill', () => {
  assert.equal(usage.firstEmpty([{ t: 0, value: 50 }, { t: 10, value: 0 }]), 10);
  assert.equal(usage.firstEmpty([{ t: 0, value: 50 }, { t: 10, value: -50 }]), 5);
  const now = 1000;
  const projection = usage.projectPool([account('a', 1, 20, now + 5 * H, D), account('b', 2, 10, now + 20 * H, D)], [], 'weekly', now, 2 * D, { rate: 10, ...codex });
  const empty = usage.firstEmpty(projection.points);
  assert.equal(empty, now + 3 * H, 'both accounts are drained after 30 points at 10 per hour');
  assert.ok(projection.points.some(point => point.t > empty && point.value === 100), 'the pool refills at a later reset');
  assert.equal(usage.firstEmpty(usage.projectPool([account('a', 1, 20, now + H, D)], [], 'weekly', now, D, { rate: 2, ...codex }).points), null, 'a reset before depletion means it never empties');
  assert.equal(usage.firstEmpty([{ t: 7, value: 0 }]), 7, 'an already empty pool is empty now');
  assert.equal(usage.firstEmpty([]), null);
});

test('plan units follow the capacity table: Codex is linear in price in every window, Anthropic differs per window', () => {
  const codexRows = [['plus', 20], ['team', 20], ['business', 20], ['self_serve_business_usage_based', 20], ['self_serve_business_prolite', 100], ['prolite', 100], ['pro', 200], ['promax', 500]];
  for (const [plan, units] of codexRows) for (const key of ['weekly', 'five_hour', 'weekly:gpt-5', 'w7200']) {
    assert.equal(usage.planWeight('openai-codex', plan, key), units, `Codex ${plan} in ${key}`);
    assert.equal(usage.planUnknown('openai-codex', plan), false, `Codex ${plan} is known`);
  }
  // Older Hermes samples store title-cased plan names.
  assert.deepEqual(['Team', 'Prolite', 'Self Serve Business Usage Based', ' PROMAX ', 'Self Serve Business Prolite'].map(plan => usage.planWeight('openai-codex', plan)), [20, 100, 20, 500, 100]);
  assert.deepEqual([usage.planWeight('anthropic', 'max_20x', 'weekly'), usage.planWeight('anthropic', 'max_20x', 'five_hour')], [200, 400], 'Max 20x is 2x Max 5x weekly but 4x in five hours');
  assert.deepEqual([usage.planWeight('anthropic', 'max_20x', 'weekly:opus'), usage.planWeight('anthropic', 'max_20x', 'five_hour:opus'), usage.planWeight('anthropic', 'max_20x', 'w7200'), usage.planWeight('anthropic', 'max_20x', undefined)], [200, 400, 200, 200], 'unknown windows use the weekly weight');
  // Anthropic reports different seat names depending on the source.
  const tolerant = { 'Claude Pro': 20, 'default_claude_max_5x': 100, 'Max 5x': 100, 'default_claude_max_20x': 200, 'MAX 20X': 200, 'Team Standard': 20, 'standard seat': 20, 'Team Premium': 100, premium: 100, 'Enterprise Premium Seat': 100 };
  for (const [plan, units] of Object.entries(tolerant)) assert.equal(usage.planWeight('anthropic', plan), units, `Anthropic "${plan}"`);
  assert.deepEqual([usage.planLabel('anthropic', 'default_claude_max_20x'), usage.planLabel('anthropic', 'team_standard'), usage.planLabel('anthropic', 'premium')], ['Max 20x', 'Standard seat', 'Premium seat']);
  for (const [provider, plan] of [['openai-codex', 'premium'], ['openai-codex', 'enterprise'], ['openai-codex', null], ['anthropic', 'max'], ['anthropic', 'team'], ['nous', 'pro']]) {
    assert.deepEqual([usage.planWeight(provider, plan), usage.planUnknown(provider, plan)], [0, true], `${provider} ${plan} is unknown`);
  }
  assert.equal(usage.BASE_PLAN_UNITS, 20);
});

test('xAI plans follow the published multiples of Plus with Ultra at 200, and older plans take the plan that replaces them', () => {
  const rows = { Free: 0, 'X Basic': 0, Plus: 4, 'X Premium': 4, 'SuperGrok Lite': 4, Premium: 16, 'X Premium+': 16, SuperGrok: 16, Super: 60, 'SuperGrok Plus': 60, Ultra: 200, 'SuperGrok Heavy': 200 };
  for (const [plan, units] of Object.entries(rows)) {
    assert.deepEqual([usage.planWeight('xai-oauth', plan, 'weekly'), usage.planUnknown('xai-oauth', plan), usage.planLabel('xai-oauth', plan)], [units, false, plan], `xAI ${plan}`);
  }
  for (const plan of ['mystery', null]) assert.deepEqual([usage.planWeight('xai-oauth', plan), usage.planUnknown('xai-oauth', plan)], [0, true], `xAI ${plan} is unknown`);
  assert.deepEqual([usage.planUnknown('openai-codex', 'super'), usage.planUnknown('openai-codex', 'X Premium'), usage.planUnknown('nous', 'Ultra')], [true, true, true], 'xAI rows never apply to another provider');
  const now = 1_000_000, free = usage.limitsVerdict(verdictProvider(now, { provider: 'xai-oauth', label: 'xAI Grok', plans: ['Free', 'X Basic'] }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([free.status, free.capacity, free.remaining_pct], ['unknown', null, null]);
  const mixed = usage.limitsVerdict(verdictProvider(now, { provider: 'xai-oauth', label: 'xAI Grok', plans: ['X Basic', 'X Premium'] }), usage.USAGE_DEFAULTS, now);
  assert.equal(mixed.capacity, 4);
});

test('plan labels use T3 Code\'s names', () => {
  const label = plan => usage.planLabel('openai-codex', plan);
  assert.deepEqual(['Prolite', 'pro', 'promax'].map(label), ['Pro 100', 'Pro 200', 'Pro 500'], 'show the tier rather than the provider enum');
  assert.deepEqual(['team', 'Self Serve Business Usage Based', 'self_serve_business_prolite'].map(label), ['Business', 'Business', 'Business Premium'], 'business aliases and the premium tier read distinctly');
  assert.deepEqual(['free', 'go', 'enterprise_cbp_automation', 'edu_plus'].map(label), ['Free', 'Go', 'Enterprise', 'Edu'], 'known display names do not require a published capacity');
  assert.deepEqual([label(' mystery_plan '), label(null), usage.planLabel('anthropic', 'max')], ['mystery_plan', null, 'max']);
});

test('units format and vertical ticks run to the pool capacity', () => {
  assert.deepEqual([74.4, 9.96, 3.25, 0, NaN].map(usage.unitsText), ['74', '10', '3.3', '0', '—']);
  assert.deepEqual(usage.unitTicks(120), [0, 25, 50, 75, 100, 120]);
  assert.deepEqual(usage.unitTicks(20), [0, 5, 10, 15, 20]);
  assert.deepEqual(usage.unitTicks(200), [0, 50, 100, 150, 200]);
  assert.deepEqual(usage.unitTicks(520), [0, 200, 400, 520]);
});

test('the pool weighs accounts by plan units: a raw point on Pro 100 moves it five times one on Business', () => {
  const now = 100 * H;
  const accounts = [{ id: 'biz', plan: 'team', priority: 0, windows: [] }, { id: 'pro', plan: 'prolite', priority: 1, windows: [] }];
  const at = (t, biz, pro) => [{ t, account: 'biz', window: 'weekly', remaining_percent: biz, resets_at: now + D }, { t, account: 'pro', window: 'weekly', remaining_percent: pro, resets_at: now + 2 * D }];
  const pooled = history => usage.pooledHistory(usage.limitSamples(accounts, history, 'weekly', 'openai-codex')).map(point => Math.round(point.value * 1000) / 1000);
  assert.deepEqual(pooled(at(now - H, 60, 60)), [72]);
  const businessDrop = pooled([...at(now - H, 60, 60), ...at(now, 50, 60)]), proDrop = pooled([...at(now - H, 60, 60), ...at(now, 60, 50)]);
  assert.deepEqual([businessDrop.at(-1), proDrop.at(-1)], [70, 62], 'ten raw points cost 2 units on Business and 10 on Pro 100');
  assert.equal((72 - proDrop.at(-1)) / (72 - businessDrop.at(-1)), 5);
  const samples = usage.limitSamples(accounts, [...at(now - H, 60, 60), ...at(now, 50, 50)], 'weekly', 'openai-codex');
  assert.equal(usage.drainRate(samples, now, 2 * H), 12, 'the drain rate is in plan units per hour');
  const withWindows = accounts.map((account, index) => ({ ...account, label: account.id, fetched_at: now, windows: [{ key: 'weekly', window_seconds: 7 * D, remaining_percent: 50, resets_at: now + (index + 1) * D }] }));
  const projection = usage.projectPool(withWindows, [], 'weekly', now, 3 * D, { rate: 0, provider: 'openai-codex' });
  assert.deepEqual([projection.capacity, projection.current], [120, 60]);
  assert.deepEqual(projection.members.map(item => [item.id, item.plan_label, item.weight, item.unknown]), [['biz', 'Business', 20, false], ['pro', 'Pro 100', 100, false]]);
  assert.deepEqual(projection.resets.map(item => [item.account, item.t - now, item.gain, item.lost, item.before]), [['biz', D, 10, 10, 60], ['pro', 2 * D, 50, 50, 70]]);
  assert.deepEqual(usage.projectPool(withWindows, [], 'five_hour', now, D, { rate: 0, provider: 'openai-codex' }).capacity, 0, 'no readings in that window, no capacity');
});

const served = provider => ({ ...provider, history: mock.limitSeries(provider.history) });
function verdictProvider(now, { provider = 'openai-codex', label = 'OpenAI Codex', plans = ['team', 'prolite'], left = 60, perHour = 0.5, stale = false, auth = 'ok', firstReset = 4 * D } = {}) {
  const history = [];
  for (let hour = 12; hour >= 0; hour--) history.push(
    { t: now - hour * H, account: 'second', window: 'weekly', remaining_percent: left + hour * perHour, resets_at: now + D },
    { t: now - hour * H, account: 'first', window: 'weekly', remaining_percent: 0, resets_at: now + firstReset });
  const win = (remaining, resets) => [{ key: 'weekly', label: 'Weekly', window_seconds: 7 * D, remaining_percent: remaining, resets_at: resets }];
  return { provider, label, auth, history, accounts: [
    { id: 'first', label: 'codex-team', priority: 0, plan: plans[0], fetched_at: now, stale, windows: win(0, now + firstReset) },
    { id: 'second', label: 'codex-pro', priority: 1, plan: plans[1], fetched_at: now, stale, windows: win(left, now + D) }] };
}

test('the verdict says waste when resets discard at least 5% of capacity and the pool never runs dry', () => {
  const now = 1_000_000, prefs = usage.USAGE_DEFAULTS;
  const verdict = usage.limitsVerdict(verdictProvider(now), prefs, now);
  assert.deepEqual([verdict.status, verdict.window, verdict.remaining, verdict.capacity, verdict.remaining_pct, verdict.empty_at, verdict.last_loss_at - now], ['waste', 'weekly', 60, 120, 50, null, D]);
  assert.equal(Math.round(verdict.lost * 1000) / 1000, 48); assert.equal(Math.round(verdict.lost_pct * 10) / 10, 40);
  assert.match(usage.verdictText(verdict, now), /^48 units will expire unused by [A-Z][a-z]{2}$/, 'the fact only, no advice');
  assert.deepEqual([verdict.severity, verdict.missing], ['medium', 0], '48 of 120 units lost is 40% of the capacity: orange from 30%');
  const marks = usage.wasteMarks(usage.projectPool(verdictProvider(now).accounts, verdictProvider(now).history, 'weekly', now, 7 * D, { lookbackS: 12 * H, provider: 'openai-codex' }));
  assert.deepEqual(marks.map(mark => [mark.t - now, Math.round(mark.before), Math.round(mark.lost), mark.accounts.map(item => `${item.label} ${item.plan_label}`).join()]), [[D, 48, 48, 'codex-pro Pro 100']]);
  const ok = usage.limitsVerdict(verdictProvider(now, { left: 13 }), prefs, now);
  assert.deepEqual([ok.status, Math.round(ok.lost), ok.severity], ['ok', 1, null]);
  assert.match(usage.verdictText(ok, now), /^On track for the next 7 days/);
});

test('the verdict says waste when a reset discards units before the pool runs dry, keeping the run-out facts', () => {
  const now = 1_000_000;
  const verdict = usage.limitsVerdict(verdictProvider(now, { perHour: 2 }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([verdict.status, Math.round(verdict.empty_at - now), verdict.next_reset_at - now, verdict.last_loss_at - now], ['waste', 74 * H, 4 * D, D]);
  assert.match(usage.verdictText(verdict, now), /^12 units will expire unused by [A-Z][a-z]{2}, then runs out [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM), 22h 0m before the next reset · missing ~168 units$/, 'both facts in the order they happen, no advice');
  assert.deepEqual([Math.round(verdict.lost), verdict.severity, Math.round(verdict.missing * 1000) / 1000, verdict.blocked_s], [12, 'low', 168, 84 * H]);
  const small = usage.limitsVerdict(verdictProvider(now, { perHour: 2.4 }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([small.status, small.severity], ['short', 'high']);
});

test('the verdict skips a reset that discards nothing and judges the next meaningful event', () => {
  const now = 1_000_000;
  const waste = usage.limitsVerdict(verdictProvider(now, { perHour: 2, firstReset: 6 * H }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([waste.status, Math.round(waste.lost), waste.severity, waste.last_loss_at - now, Math.round(waste.empty_at - now)], ['waste', 32, 'caution', D, 74 * H]);
  const short = usage.limitsVerdict(verdictProvider(now, { left: 20, perHour: 2, firstReset: 6 * H }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([short.status, short.lost, Math.round(short.empty_at - now)], ['short', 0, 20 * H]);
});

test('the verdict says short when the projection hits zero before a reset, using the saved lookback', () => {
  const now = 1_000_000;
  const verdict = usage.limitsVerdict(verdictProvider(now, { left: 20, perHour: 2 }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([verdict.status, Math.round(verdict.empty_at - now), verdict.next_reset_at - now], ['short', 10 * H, D]);
  assert.match(usage.verdictText(verdict, now), /^Runs out [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM), 14h 0m before the next reset · missing ~196 units$/, 'the facts only, no advice');
  // The 98 blocked hours include all three empty stretches (14h, 22h, 62h), not just the first.
  assert.deepEqual([Math.round(verdict.missing * 1000) / 1000, verdict.blocked_s, verdict.severity, Math.round(verdict.lost)], [196, 98 * H, 'high', 0]);
  assert.equal(Math.round(usage.limitsVerdict(verdictProvider(now, { perHour: 2 }), { ...usage.USAGE_DEFAULTS, lookback: 1 }, now).empty_at - now), 74 * H);
  const steep = verdictProvider(now, { perHour: 2 });
  steep.history = steep.history.map(item => item.account === 'second' && item.t === now - H ? { ...item, remaining_percent: 70 } : item);
  assert.ok(usage.limitsVerdict(steep, { ...usage.USAGE_DEFAULTS, lookback: 1 }, now).empty_at < usage.limitsVerdict(steep, usage.USAGE_DEFAULTS, now).empty_at, 'a steeper last hour moves the 1h-lookback verdict earlier');
  const now0 = usage.limitsVerdict(verdictProvider(now, { left: 0, perHour: 2 }), usage.USAGE_DEFAULTS, now);
  assert.match(usage.verdictText(now0, now), /^Out of quota now, 1d 0h before the next reset · missing ~\d+ units$/);
});

test('an ended weekly window stays inspectable without taking over the current verdict', async () => {
  const now = Math.floor(Date.now() / 1000), provider = { provider: 'xai-oauth', label: 'xAI Grok',
    accounts: [{ id: 'a', plan: 'super', fetched_at: now, windows: [{ key: 'w2592000', label: 'Usage pool', remaining_percent: 50 }] }],
    history: [{ account: 'a', window: 'weekly', plan: 'super', t: [now - 3 * H], remaining_percent: [75], ended_at: now - H },
      { account: 'a', window: 'w2592000', plan: 'super', t: [now - H, now], remaining_percent: [60, 50] }] };
  mock.control.usageLimits = { generated_at: now, providers: [provider] };
  const data = usage.validUsageLimits(mock.control.usageLimits).providers[0];
  const verdict = usage.limitsVerdict(data, usage.USAGE_DEFAULTS, now);
  assert.deepEqual([verdict.window, verdict.remaining, verdict.capacity], ['w2592000', 30, 60]);
  plugin.register(mock.ctx); await render(limitsPage());
  assert.equal($('.su-pooled').dataset.window, 'weekly');
  assert.match($('.su-verdict').textContent, /^Usage pool: /);
});

test('the verdict is unknown without drain data, with stale readings or for a logged-out provider', () => {
  const now = 1_000_000, prefs = usage.USAGE_DEFAULTS;
  const flat = verdictProvider(now); flat.history = [];
  assert.deepEqual([usage.limitsVerdict(flat, prefs, now).status, usage.limitsVerdict(flat, prefs, now).remaining], ['unknown', 60], 'no drain data still reports what is left');
  assert.equal(usage.limitsVerdict(verdictProvider(now, { stale: true }), prefs, now).status, 'unknown');
  assert.equal(usage.limitsVerdict(verdictProvider(now, { auth: 'logged_out' }), prefs, now).status, 'unknown');
  assert.equal(usage.limitsVerdict(null, prefs, now).status, 'unknown');
  assert.match(usage.verdictText({ status: 'unknown' }, now), /^Not enough recent readings/);
});

test('verdict severity follows the severity bands: hours blocked for a run-out, units lost against capacity for waste', () => {
  assert.deepEqual([24 * H, 24 * H - 1, 6 * H, 6 * H - 1, 2 * H, 2 * H - 1, 900, 899, 0, NaN].map(usage.blockedSeverity), ['high', 'medium', 'medium', 'caution', 'caution', 'low', 'low', null, null, null]);
  assert.deepEqual([[60, 120], [59.99, 120], [36, 120], [35.99, 120], [18, 120], [17.99, 120], [6, 120], [5.99, 120], [0, 120]].map(([lost, capacity]) => usage.lostSeverity(lost, capacity)), ['high', 'medium', 'medium', 'caution', 'caution', 'low', 'low', null, null]);
  assert.deepEqual([usage.lostSeverity(10, 0), usage.lostSeverity(NaN, 120)], [null, null]);
  const now = 1_000_000, at = left => usage.limitsVerdict(verdictProvider(now, { left }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([72, 48, 30, 18, 17].map(left => { const verdict = at(left); return [verdict.status, Math.round(verdict.lost * 1000) / 1000, verdict.severity]; }),
    [['waste', 60, 'high'], ['waste', 36, 'medium'], ['waste', 18, 'caution'], ['waste', 6, 'low'], ['ok', 5, null]]);
  // A starting balance of 11.95 units isolates a six-minute run-out with no later shortfall.
  const brief = usage.limitsVerdict(verdictProvider(now, { left: 11.95, perHour: 0.5 }), usage.USAGE_DEFAULTS, now);
  assert.deepEqual([brief.status, brief.severity, brief.empty_at], ['ok', null, null]);
});

test('accounts resetting together stack their markers in pool priority order on one vertical line', () => {
  const now = 1000;
  const accounts = [account('biz', 0, 0, now + D, 7 * D, now, 'team'), account('pro', 1, 30, now + D, 7 * D, now), account('late', 2, 50, now + D + 600, 7 * D, now)];
  const projection = usage.projectPool(accounts, [], 'weekly', now, 3 * D, { rate: 0, ...codex });
  const markers = usage.resetMarkers(projection, now, now + 3 * D);
  assert.equal(markers.length, 1, 'ten minutes apart is within the 15-minute tolerance: one vertical line');
  assert.deepEqual(markers[0].accounts.map(item => [item.id, item.t - now, item.base, item.top, item.gain]), [['biz', D, 80, 100, 20], ['pro', D, 100, 170, 70], ['late', D + 600, 170, 220, 50]],
    'each segment starts where the previous account left the pool and rises by what this account restores');
  assert.equal(markers[0].t, now + D);
  const waste = usage.wasteMarks(projection);
  assert.deepEqual(waste.map(mark => [mark.t - now, mark.before, mark.lost, mark.accounts.map(item => item.id).join()]), [[D, 80, 80, 'pro,late']], 'the waste arrow of the group sits at the same x below the step');
  const apart = usage.projectPool([accounts[1], { ...accounts[2], windows: [{ ...accounts[2].windows[0], resets_at: now + D + 16 * 60 }] }], [], 'weekly', now, 3 * D, { rate: 0, ...codex });
  assert.equal(usage.resetMarkers(apart, now, now + 3 * D).length, 2, 'sixteen minutes apart are two lines');
  assert.deepEqual(usage.resetMarkers(projection, now, now + D - 1), [], 'resets beyond the visible range get no marker');
  assert.deepEqual(usage.resetMarkLines(markers[0].accounts[1], now).slice(0, 1).concat(usage.resetMarkLines(markers[0].accounts[1], now).slice(2)), ['pro · Pro 100', '+70 units restored', '30 units lost at this reset']);
  assert.match(usage.resetMarkLines(markers[0].accounts[1], now)[1], /^Resets [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM)$/);
  assert.equal(usage.resetMarkLines(markers[0].accounts[0], now).length, 3, 'an empty account loses nothing, so its tooltip has no loss line');
});

test('past step-ups stack below the pooled level after the step', () => {
  const at = (t, account, remaining, resetsAt) => ({ t, account, window: 'weekly', remaining_percent: remaining, resets_at: resetsAt });
  const accounts = [{ id: 'biz', label: 'biz', priority: 0, plan: 'team' }, { id: 'pro', label: 'pro', priority: 1, plan: 'prolite' }];
  const samples = usage.limitSamples(accounts, [at(0, 'biz', 10, 100), at(0, 'pro', 40, 100), at(200, 'biz', 100, 100 + 7 * D), at(200, 'pro', 100, 100 + 7 * D), at(400, 'pro', 90, 100 + 7 * D)], 'weekly', 'openai-codex');
  const markers = usage.pastResetMarkers(accounts, samples, -1, 1000, 'openai-codex');
  assert.deepEqual(markers.map(group => [group.t, group.accounts.map(item => [item.id, item.base, item.top, item.gain, item.reset_at, item.plan_label])]), [[200, [['biz', 42, 60, 18, 100, 'Business'], ['pro', 60, 120, 60, 100, 'Pro 100']]]]);
  assert.deepEqual(usage.pastResetMarkers(accounts, samples, 200, 1000), [], 'a step at the range start is outside it');
});

test('a redeemed reset is judged by the weekly allowance it throws away', () => {
  const win = (key, remaining, extra = {}) => ({ key, label: key === 'weekly' ? 'Weekly' : key, remaining_percent: remaining, window_seconds: key === 'weekly' ? 604800 : 18000, ...extra });
  const team = usage.redeemLoss('openai-codex', { plan: 'team' }, [win('five_hour', 100), win('weekly', 0)]);
  assert.deepEqual([team.win.key, team.percent, team.units], ['weekly', 0, 0]);
  const pro = usage.redeemLoss('openai-codex', { plan: 'prolite' }, [win('weekly', 59.4), win('weekly:gpt', 10, { scope: 'model' })]);
  assert.deepEqual([pro.win.key, pro.percent, pro.units], ['weekly', 59, 59], 'Pro 100 weighs 100 units, so 59% left is 59 units lost');
  assert.equal(usage.redeemWindow([win('five_hour', 50), win('monthly', 30, { window_seconds: 2592000 })]).key, 'monthly', 'without weekly, the longest account-wide window');
  assert.deepEqual([usage.redeemLoss('openai-codex', { plan: 'plus' }, [win('weekly', null)]).percent, usage.redeemLoss('openai-codex', {}, [])], [null, null]);
  assert.deepEqual(['reset', 'already_redeemed'].map(status => usage.redeemFailure({ status })), [null, null]);
  for (const status of ['nothing_to_reset', 'not_exhausted', 'no_credit', 'no_credits_banked', 'unavailable', 'surprise', undefined]) assert.equal(typeof usage.redeemFailure({ status }), 'string', String(status));
  assert.match(usage.redeemFailure({ status: 'nothing_to_reset' }), /not spent/);
});

test('banked reset credits are validated defensively and flagged by expiry', () => {
  assert.equal(usage.validBankedCredits(null), null);
  assert.equal(usage.validBankedCredits([]), null);
  const credits = usage.validBankedCredits({ fetched_at: 5, applicable_count: 2, credits: [
    { status: 'available', expires_at: 300, granted_at: 1 }, { status: 'available', expires_at: null, granted_at: null }, { status: 'available', expires_at: 100 },
    { status: 'used', expires_at: 50 }, { status: 'available', expires_at: '200' }, { status: 'available', expires_at: Infinity }, { status: 'available', expires_at: 80, granted_at: 'x' }, null, 'credit'] });
  assert.deepEqual(credits.credits.map(item => [item.expires_at, item.granted_at]), [[100, null], [300, 1], [null, null]], 'malformed, used and unparseable entries are dropped; the rest are sorted with no expiry last');
  assert.deepEqual([credits.fetched_at, credits.applicable_count], [5, 2]);
  assert.deepEqual([-1, 1.5, '2', null].map(count => usage.validBankedCredits({ applicable_count: count, credits: 'none' })).map(item => [item.applicable_count, item.credits.length]), [[null, 0], [null, 0], [null, 0], [null, 0]]);
  assert.equal(usage.validBankedCredits({ applicable_count: 0, credits: [] }).applicable_count, 0, 'zero is a real answer: the credits exist but cannot be used now');
  const win = (remaining_percent, scope = 'account') => ({ key: 'w', scope, remaining_percent });
  for (const [windows, expected, reason] of [
    [[win(79.9)], true, 'just below 80%'],
    [[win(80), win(85)], false, 'all known and at or above 80%'],
    [[win(100), win(57)], true, 'one low window is enough'],
    [[win(80), win(10, 'model')], false, 'a low model window cannot unlock a reset'],
    [[win(90), win(null, 'model')], false, 'an unknown model window cannot prevent a definite refusal'],
    [[win(90), win(null)], null, 'a null account reading leaves the decision open'],
    [[win(undefined), win(85), win(80)], null, 'a missing account reading leaves the decision open'],
    [[win(90), win(null), win(50)], true, 'a known low reading overrides an unknown reading'],
    [[win(null)], null, 'an unknown reading alone cannot decide'],
    [[win(10, 'model')], null, 'model-only readings cannot decide'],
    [[], null, 'no readings cannot decide']
  ]) assert.equal(usage.bankedRedeemable(windows), expected, reason);
  const parsed = usage.validUsageLimits({ providers: [{ provider: 'openai-codex', accounts: [{ id: 'a', banked_credits: { credits: [{ status: 'available', expires_at: 10 }] } }, { id: 'b', banked_credits: 'broken' }] }] });
  assert.deepEqual(parsed.providers[0].accounts.map(account => account.banked_credits?.credits.length ?? null), [1, null]);
  const now = 1000, accounts = [{ id: 'a', label: 'codex-pro', banked_credits: { credits: [{ expires_at: now + 5 * H }, { expires_at: now + 9 * D }] } }, { id: 'b', label: 'codex-team', banked_credits: { credits: [{ expires_at: now + 5 * H + 600 }, { expires_at: null }] } }];
  const flags = usage.bankedFlags(accounts, now, now + 7 * D);
  assert.deepEqual(flags.map(flag => [flag.t - now, flag.credits.map(item => item.label).join()]), [[5 * H, 'codex-pro'], [5 * H + 600, 'codex-team']], 'one flag per expiry, even ten minutes apart; ones outside the range or without a time get none');
  const minute = 60 * 1000;
  const same = usage.bankedFlags([{ id: 'a', label: 'a', banked_credits: { credits: [{ expires_at: minute + 10 }] } }, { id: 'b', label: 'b', banked_credits: { credits: [{ expires_at: minute + 40 }, { expires_at: minute + 70 }] } }], 0, minute + D);
  assert.deepEqual(same.map(flag => flag.credits.length), [2, 1], 'credits expiring in the same minute share one flag; the next minute gets its own');
  const lines = usage.bankedFlagLines(flags[0], now);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^codex-pro · banked reset expires [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM)$/);
});

test('empty spans start at the zero crossing and end at the refill', () => {
  assert.deepEqual(usage.emptySpans([{ t: 0, value: 10 }, { t: 10, value: 0 }, { t: 20, value: 0 }, { t: 20, value: 50 }, { t: 30, value: 40 }]), [{ start: 10, end: 20 }]);
  assert.deepEqual(usage.emptySpans([{ t: 0, value: 10 }, { t: 10, value: 0 }, { t: 10, value: 100 }]), [{ start: 10, end: 10 }], 'touching zero at a reset is a zero-length span');
  assert.deepEqual(usage.emptySpans([{ t: 0, value: 0 }, { t: 5, value: 0 }]), [{ start: 0, end: null }], 'no refill within the horizon');
});

test('axis labels show the month only when it changes and the date only at the first hour label and midnight', () => {
  const at = text => Date.parse(text) / 1000;
  const days = ['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'].map(day => at(`${day}T00:00:00+01:00`));
  assert.deepEqual(usage.axisLabels(days, 'Europe/Paris', 'day'), ['Oct 30', '31', 'Nov 1', '2']);
  assert.deepEqual(usage.axisLabels([at('2026-12-30T12:00:00Z'), at('2026-12-31T12:00:00Z'), at('2027-01-01T12:00:00Z'), at('2027-01-02T12:00:00Z')], 'UTC', 'day'), ['Dec 30', '31', 'Jan 1', '2']);
  assert.deepEqual(usage.axisLabels([at('2026-01-05T12:00:00Z'), at('2027-01-05T12:00:00Z')], 'UTC', 'day'), ['Jan 5', 'Jan 5'], 'the same month in another year is a change');
  const hours = [21, 24, 27].map(hour => at('2026-10-28T00:00:00Z') + hour * H);
  assert.deepEqual(usage.axisLabels(hours, 'UTC', 'hour'), ['Oct 28, 9 PM', 'Oct 29', '3 AM']);
  assert.deepEqual(usage.axisLabels([at('2026-10-29T00:00:00Z'), at('2026-10-29T03:00:00Z')], 'UTC', 'hour'), ['Oct 29', '3 AM'], 'a first label at midnight is just the date');
});

test('local midnights follow the zone across a DST change', () => {
  const at = text => Date.parse(text) / 1000;
  const midnights = usage.localMidnights(at('2026-10-24T12:00:00Z'), at('2026-10-27T12:00:00Z'), 'Europe/Paris');
  assert.deepEqual(midnights.map(t => new Date(t * 1000).toISOString()), ['2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z', '2026-10-26T23:00:00.000Z']);
  assert.equal(usage.startOfLocalDay(at('2026-10-25T20:00:00Z'), 'Europe/Paris'), at('2026-10-24T22:00:00Z'));
  assert.deepEqual(usage.localMidnights(at('2026-03-28T00:00:00Z'), at('2026-03-30T00:00:00Z'), 'America/New_York').map(t => new Date(t * 1000).toISOString()), ['2026-03-28T04:00:00.000Z', '2026-03-29T04:00:00.000Z']);
  const ticks = usage.timeAxisTicks(at('2026-10-27T18:00:00Z'), at('2026-10-29T00:00:00Z'), 'UTC');
  assert.equal(ticks.resolution, 'hour');
  assert.ok(ticks.times.includes(at('2026-10-28T00:00:00Z')) && ticks.times.length <= 10);
  assert.equal(usage.timeAxisTicks(at('2026-10-26T00:00:00Z'), at('2026-11-04T00:00:00Z'), 'UTC').times.length, 10);
});

const history = { buckets: [0, 1, 2], resolution: 'day', tz: 'UTC', pricing_missing: [],
  by_provider: [{ key: 'openai-codex', label: 'openai-codex', tokens: [5, 1, 0], cost_usd: [1, 0, 0], user_messages: [1, 0, 0] }, { key: 'anthropic', label: 'anthropic', tokens: [1, 2, 3], cost_usd: [0, 0, 0], user_messages: [0, 0, 2] }],
  by_model: [{ key: 'openai-codex/a', label: 'a', tokens: [5, 0, 0] }, { key: 'openai-codex/b', label: 'b', tokens: [0, 1, 0] }, { key: 'anthropic/c', label: 'c', tokens: [1, 2, 3] }] };

test('stacked layers accumulate while independent layers start from zero', () => {
  const series = usage.usageSeries(history, 'provider', 'tokens');
  const stacked = usage.chartLayers(series, 'stacked'), independent = usage.chartLayers(series, 'independent');
  assert.deepEqual(stacked.layers.map(layer => [layer.lower, layer.upper]), [[[0, 0, 0], [5, 1, 0]], [[5, 1, 0], [6, 3, 3]]]);
  assert.equal(stacked.max, 6);
  assert.deepEqual(independent.layers.map(layer => [layer.lower, layer.upper]), [[[0, 0, 0], [5, 1, 0]], [[0, 0, 0], [1, 2, 3]]]);
  assert.equal(independent.max, 5);
  assert.deepEqual(usage.usageSeries(history, 'provider', 'cost_usd').map(item => item.key), ['openai-codex'], 'series with nothing to draw are left out');
  assert.deepEqual(usage.usageSeries(history, 'model', 'tokens').map(item => item.total), [5, 1, 6]);
});

test('usage areas close straight along zero and retrace only shared curves, even with one bucket', () => {
  const points = path => path.match(/[\d.]+,[\d.]+/g);
  for (const buckets of [[0], [0, H, 2 * H]]) {
    const layers = mode => usage.buildUsageCharts({ ...history, buckets }, 'provider', mode).charts[0].layers;
    const [bottom, top] = layers('stacked');
    for (const { line, area } of [bottom, ...layers('independent')]) {
      assert.match(line, /^M0\.00,.* 1000\.00,[\d.]+$/);
      assert.equal(area, `${line} V100 H0 Z`);
    }
    assert.deepEqual(points(top.area.slice(top.line.length)), points(bottom.line).reverse(), 'the next band follows every anchor and control point backwards');
  }
});

test('usage charts plot the amount in each bucket, the bucket size being the unit', () => {
  const hourly = usage.buildUsageCharts({ ...history, resolution: '60m', bucket_minutes: 60, tz: 'UTC', buckets: [0, H, 2 * H], window_end: 3 * H }, 'provider', 'stacked');
  const daily = usage.buildUsageCharts({ ...history, buckets: [0, D, 2 * D] }, 'provider', 'stacked');
  const legacy = usage.buildUsageCharts({ ...history, resolution: 'hour', tz: 'UTC', buckets: [0, H, 2 * H] }, 'provider', 'stacked');
  assert.deepEqual([hourly.unit, daily.unit, legacy.unit], ['h', 'day', 'h'], 'backends without bucket_minutes still read as hour or day buckets');
  assert.deepEqual([10, 60, 360, 1440, 2880].map(usage.bucketUnit), ['10 min', 'h', '6 h', 'day', '2 days']);
  assert.deepEqual(hourly.charts[0].layers.map(layer => layer.upper), [[5, 1, 0], [6, 3, 3]], 'no per-day scaling');
  assert.deepEqual(hourly.charts[0].scale.ticks, [0, 2, 4, 6]);
  assert.deepEqual([hourly.charts[0].total, daily.charts[0].total], [12, 12]);
  assert.deepEqual(hourly.charts.map(chart => chart.metric.unit), ['tokens', '$', 'messages', 'agents']);
  assert.deepEqual([hourly.dayLines, hourly.labelIndexes, hourly.labels], [[0], [0], ['Jan 1']], 'the hourly midnight gets a day line and a date label');
  assert.deepEqual([daily.dayLines, daily.labels], [[0, 1, 2], ['Jan 1', '2', '3']]);
});

test('parallel agents read as a mean: per bucket on the chart, over the time elapsed in the headline and legend', () => {
  const agents = { buckets: [0, H, 2 * H], window_end: 3 * H, generated_at: 2.5 * H, resolution: '60m', bucket_minutes: 60, tz: 'UTC', days: 1, pricing_missing: [],
    by_provider: [{ key: 'anthropic', label: 'anthropic', tokens: [1, 1, 1], agents: [2, 1, 0.5] }, { key: 'openai-codex', label: 'openai-codex', tokens: [9, 9, 9], agents: [0.5, 0, 0] }], by_model: [] };
  const chart = usage.buildUsageCharts(agents, 'provider', 'stacked').charts.find(item => item.metric.key === 'agents');
  assert.deepEqual(chart.series.map(item => [item.key, item.total]), [['anthropic', 3.5 / 2.5], ['openai-codex', 0.5 / 2.5]], 'ranked by their own mean, not by tokens');
  assert.ok(Math.abs(chart.total - 4 / 2.5) < 1e-9, `the headline is the mean of all agents (${chart.total})`);
  assert.deepEqual(chart.layers.at(-1).upper, [2.5, 1, 0.5], 'stacked bands add up to the agents running at once');
  const early = usage.buildUsageCharts({ ...agents, generated_at: undefined }, 'provider', 'stacked').charts.find(item => item.metric.key === 'agents');
  assert.ok(Math.abs(early.total - 4 / 3) < 1e-9, 'without a generation time the whole window counts');
  assert.deepEqual([usage.periodMeanLabel(1), usage.periodMeanLabel(30), usage.periodMeanLabel(undefined)], ['mean over 24 h', 'mean over 30 days', 'mean']);
});

test('agent peaks draw one total line when stacked and one per series when independent, and stretch the y scale only while shown', () => {
  const agents = { buckets: [0, H, 2 * H], window_end: 3 * H, generated_at: 2.5 * H, resolution: '60m', bucket_minutes: 60, tz: 'UTC', days: 1, pricing_missing: [], agents_peak: [3, 9, 1],
    by_provider: [{ key: 'anthropic', label: 'anthropic', tokens: [1, 1, 1], agents: [2, 1, 0.5], agents_peak: [3, 2, 1] }, { key: 'openai-codex', label: 'openai-codex', tokens: [9, 9, 9], agents: [0.5, 0, 0], agents_peak: [1, 8, 0] }], by_model: [] };
  const chart = (mode, shown) => usage.buildUsageCharts(agents, 'provider', mode, shown).charts.find(item => item.metric.key === 'agents');
  const anchors = line => [...line.matchAll(/(?:^M| )(-?[\d.]+),(-?[\d.]+)(?= C|$)/g)].map(match => Number(match[2]));
  const stacked = chart('stacked', true), independent = chart('independent', true), hidden = chart('stacked', false);
  assert.deepEqual(stacked.peaks.lines.map(line => [line.key, anchors(line.line)]), [[null, [70, 10, 90]]], 'the total peak, not the sum of 3 and 1, on a 0–10 scale');
  assert.deepEqual(independent.peaks.lines.map(line => [line.key, anchors(line.line)]), [['anthropic', [62.5, 75, 87.5]], ['openai-codex', [87.5, 0, 100]]], 'each series its own peaks, on a 0–8 scale');
  assert.deepEqual([stacked.scale.max, independent.scale.max, hidden.scale.max, stacked.peaks.value, hidden.peaks.shown], [10, 8, 3, 9, false], 'hidden peaks leave the scale to the means');
  assert.deepEqual(anchors(hidden.peaks.lines[0].line), [0, -200, 66.66666666666667].map(value => Math.round(value * 100) / 100), 'hidden peaks are still drawn, above the plot');
  const legacy = usage.buildUsageCharts({ ...agents, agents_peak: undefined }, 'provider', 'stacked', true).charts.find(item => item.metric.key === 'agents');
  assert.deepEqual([legacy.peaks, legacy.scale.max], [null, 3], 'a backend without peaks keeps the mean chart');
  assert.deepEqual(usage.buildUsageCharts(agents, 'provider', 'stacked', true).charts.filter(item => item.peaks).map(item => item.metric.key), ['agents']);
});

test('sub-day buckets over several days keep their own length and are labelled by day', () => {
  // The fall-back transition makes a six-hour wall-clock bucket span seven elapsed hours.
  const at = text => Date.parse(text) / 1000;
  const buckets = ['2026-10-24T00:00:00+02:00', '2026-10-24T06:00:00+02:00', '2026-10-24T12:00:00+02:00', '2026-10-24T18:00:00+02:00', '2026-10-25T00:00:00+02:00', '2026-10-25T06:00:00+01:00', '2026-10-25T12:00:00+01:00', '2026-10-25T18:00:00+01:00', '2026-10-26T00:00:00+01:00'].map(at);
  const steps = { ...history, resolution: '360m', bucket_minutes: 360, tz: 'Europe/Paris', buckets, window_end: at('2026-10-26T06:00:00+01:00'),
    by_provider: [{ key: 'p', label: 'p', tokens: [6, 6, 6, 6, 7, 6, 6, 6, 3], cost_usd: [], user_messages: [] }], by_model: [] };
  const model = usage.buildUsageCharts(steps, 'provider', 'stacked');
  assert.deepEqual(model.lengths.map(seconds => seconds / H), [6, 6, 6, 6, 7, 6, 6, 6, 6]);
  assert.deepEqual([model.unit, model.charts[0].layers[0].upper], ['6 h', [6, 6, 6, 6, 7, 6, 6, 6, 3]], 'the 7-hour bucket shows its real amount');
  assert.equal(model.charts[0].total, 52);
  assert.deepEqual([model.dayLines, model.labelIndexes, model.labels], [[0, 4, 8], [0, 4, 8], ['Oct 24', '25', '26']], 'day lines and labels sit on the local midnights only');
  assert.deepEqual(usage.bucketLengths([0, 3 * H], undefined, 180), [3 * H, 3 * H], 'a missing window end falls back to the nominal length');
});

test('curve slopes pass through every value without overshooting, and stacked boundaries add their bands\' slopes', () => {
  assert.deepEqual(usage.curveSlopes([0, 2, 4, 1, 1, 0, 0, 3, 9]), [0, 2, 0, 0, 0, 0, 0, 4.5, 0]);
  assert.deepEqual(usage.curveSlopes([0, 1, 10, 10]), [0, 3, 0, 0], 'a steep centred slope is capped at three times the gentler side, and a plateau edge is flat');
  assert.deepEqual(usage.curveSlopes([0, 1, 10, 20]), [0, 3, 9.5, 0]);
  const series = usage.usageSeries(history, 'provider', 'tokens'), stacked = usage.chartLayers(series, 'stacked'), independent = usage.chartLayers(series, 'independent');
  const own = series.map(item => usage.curveSlopes(item.values));
  assert.deepEqual(stacked.layers.map(layer => [layer.lowerSlope, layer.upperSlope]), [[[0, 0, 0], own[0]], [own[0], own[0].map((slope, index) => slope + own[1][index])]]);
  assert.deepEqual(independent.layers.map(layer => [layer.lowerSlope, layer.upperSlope]), [[[0, 0, 0], own[0]], [[0, 0, 0], own[1]]]);
  const values = [0, 3, 9, 4, 4, 0, 1, 7, 7, 2], slopes = usage.curveSlopes(values);
  for (let index = 0; index < values.length - 1; index++) for (let step = 0; step <= 20; step++) {
    const t = step / 20, a = values[index], b = values[index + 1];
    const v = (2 * t ** 3 - 3 * t ** 2 + 1) * a + (t ** 3 - 2 * t ** 2 + t) * slopes[index] + (-2 * t ** 3 + 3 * t ** 2) * b + (t ** 3 - t ** 2) * slopes[index + 1];
    assert.ok(v >= Math.min(a, b) - 1e-9 && v <= Math.max(a, b) + 1e-9, `segment ${index} at ${t}: ${v} outside [${a}, ${b}]`);
  }
});

test('model series are split by model alone and keep their bare model labels', () => {
  const merged = { buckets: [0], by_model: [{ key: 'gpt', label: 'gpt', provider: null, tokens: [6] }, { key: 'c', label: 'c', provider: 'anthropic', tokens: [2] }] };
  assert.deepEqual(usage.usageSeries(merged, 'model', 'tokens').map(item => [item.key, item.label]), [['gpt', 'gpt'], ['c', 'c']]);
});

test('scales, formats and colors are compact and stable per series key', () => {
  assert.deepEqual(usage.niceScale(38_000_000, 4, true), { max: 40_000_000, ticks: [0, 10_000_000, 20_000_000, 30_000_000, 40_000_000] });
  assert.deepEqual(usage.niceScale(3, 4, true).ticks, [0, 1, 2, 3]);
  assert.deepEqual(usage.niceScale(0).ticks, [0, 1]);
  const [tokens, cost, messages, agents] = usage.USAGE_METRICS;
  assert.deepEqual([tokens.format(1_500_000), tokens.format(2_000_000_000), tokens.format(950), cost.format(12.3456), messages.format(1234)], ['1.5M', '2B', '950', '$12.35', '1,234']);
  assert.deepEqual([agents.format(7.81), agents.format(0.47), agents.format(0.0031), agents.format(0)], ['7.8', '0.47', '0.0031', '0'], 'a mean of a few short turns still reads as more than none');
  const first = usage.seriesColors(usage.usageSeries(history, 'model', 'tokens'), 'model');
  const again = usage.seriesColors([...usage.usageSeries(history, 'model', 'tokens')].reverse(), 'model');
  assert.deepEqual([...first.entries()].sort(), [...again.entries()].sort());
  assert.equal(new Set(first.values()).size, 3, 'colliding hashes probe to distinct hues');
});

test('preferences validate every field and fall back to safe defaults', () => {
  assert.deepEqual(usage.validUsagePreferences(null), usage.USAGE_DEFAULTS);
  const range = { weekly: { past: 720, future: 24 }, session: { past: 168, future: 5 } };
  assert.deepEqual(usage.validUsagePreferences({ days: 30, split: 'model', mode: 'independent', peaks: false, lookback: 72, window: 'five_hour', range, accounts: { 'openai-codex': true, anthropic: false } }),
    { days: 30, split: 'model', mode: 'independent', peaks: false, lookback: 72, window: 'five_hour', range, accounts: { 'openai-codex': true, anthropic: false } });
  assert.deepEqual(usage.validUsagePreferences({ days: '7', split: 1, mode: 'stack', peaks: 'no', lookback: 6, window: '', range: 'wide', accounts: 'open' }), usage.USAGE_DEFAULTS);
  // Legacy stored preferences may include `tab`, `provider`, and `horizon`.
  const legacy = usage.validUsagePreferences({ tab: 'limits', provider: 'anthropic' });
  assert.deepEqual([Object.hasOwn(legacy, 'tab'), Object.hasOwn(legacy, 'provider')], [false, false]);
  assert.equal(Object.hasOwn(usage.validUsagePreferences({ horizon: 30 }), 'horizon'), false);
  assert.deepEqual(usage.validUsagePreferences({ range: { weekly: { past: 5, future: 720 }, session: { past: '24', future: 168 } } }).range, { weekly: { past: 168, future: 720 }, session: { past: 5, future: 168 } });
  assert.deepEqual(usage.validUsagePreferences({ range: { weekly: null, session: [] } }).range, { weekly: { past: 168, future: 168 }, session: { past: 5, future: 24 } });
  assert.deepEqual(['five_hour', 'five_hour:opus', 'weekly', 'weekly:opus', 'w7200', undefined].map(usage.rangeGroup), ['session', 'session', 'weekly', 'weekly', 'weekly', 'weekly']);
  for (const bad of ['12', 0, 13, 1000, null, Infinity]) assert.equal(usage.validUsagePreferences({ lookback: bad }).lookback, 12, `lookback ${bad} falls back to 12h`);
  assert.deepEqual(usage.validUsagePreferences({ accounts: { a: true, b: 'yes', c: 1, '': true, ['x'.repeat(201)]: true, d: false } }).accounts, { a: true, d: false });
  assert.deepEqual([usage.validUsagePreferences({ accounts: [true] }).accounts, usage.validUsagePreferences({ accounts: null }).accounts], [{}, {}]);
  mock.control.storageReadError = true;
  assert.deepEqual(usage.readUsagePreferences(mock.ctx.storage), usage.USAGE_DEFAULTS);
  mock.control.storageReadError = false; mock.control.storageWriteError = true;
  assert.equal(usage.writeUsagePreferences(mock.ctx.storage, { days: 30 }), false);
});

test('overview order puts providers with accounts first and logged-out ones last, otherwise keeping the backend order', () => {
  const out = { provider: 'xai', auth: 'logged_out', accounts: [] }, empty = { provider: 'nous', accounts: [] }, first = { provider: 'openai-codex', accounts: [{ id: 'a' }] }, second = { provider: 'anthropic', accounts: [{ id: 'b' }] };
  assert.deepEqual(usage.limitsProviderOrder([out, empty, first, second]).map(item => item.provider), ['openai-codex', 'anthropic', 'nous', 'xai']);
  assert.deepEqual(usage.limitsProviderOrder([second, out, first]).map(item => item.provider), ['anthropic', 'openai-codex', 'xai']);
  const windows = usage.sharedWindowCatalog([{ accounts: [{ windows: [{ key: 'weekly', label: 'Weekly' }] }], history: [] }, { accounts: [{ windows: [{ key: 'five_hour', label: '5-hour' }, { key: 'weekly', label: 'Weekly' }] }], history: [] }, { auth: 'logged_out', accounts: [{ windows: [{ key: 'w7200' }] }], history: [] }]);
  assert.deepEqual(windows.map(item => item.key), ['five_hour', 'weekly'], 'the shared selector offers every logged-in provider\'s windows');
  assert.deepEqual([usage.chartWindow(windows, 'five_hour')?.key, usage.chartWindow([{ key: 'weekly' }], 'five_hour')?.key, usage.chartWindow([{ key: 'w7200' }], 'five_hour')?.key, usage.chartWindow([], 'weekly')], ['five_hour', 'weekly', 'w7200', null]);
  const scoped = usage.sharedWindowCatalog([{ accounts: [{ windows: [{ key: 'weekly:sonnet', label: 'Sonnet week' }, { key: 'weekly', label: 'Weekly' }] }], history: [] }, { accounts: [{ windows: [{ key: 'weekly:fable', label: 'Fable week' }, { key: 'five_hour', label: '5-hour' }] }], history: [] }]);
  assert.deepEqual(usage.windowOptions(scoped).map(item => `${item.id}=${item.label}`), ['five_hour=5-hour', 'weekly=Weekly', 'weekly:fable=Model limit #1', 'weekly:sonnet=Model limit #2']);
});

const ADVICE = /cut optional|background work|room for|optional work/i;
const tipText = node => node.getAttribute('data-sf-tip') ?? node.getAttribute('title');
const adviceFree = () => !ADVICE.test(document.body.textContent) && $$('[aria-label]').every(node => !ADVICE.test(node.getAttribute('aria-label'))) && $$('[title],[data-sf-tip]').every(node => !ADVICE.test(tipText(node)));
test('Usage and Limits register as two routes and the sidebar footer has the Usage icon button then one Limits button', async () => {
  plugin.register(mock.ctx);
  assert.deepEqual([page().area, page().title, page().data.path], ['routes', 'Usage', '/t3sidebar-usage']);
  assert.deepEqual([limitsPage().area, limitsPage().title, limitsPage().data.path], ['routes', 'Limits', '/t3sidebar-limits']);
  assert.equal(mock.control.contributions[0].id, 'sidebar', 'the sidebar pane stays the first contribution');
  await render(mock.control.contributions[0]);
  const footer = $('.sf > footer.sf-footer');
  assert.equal(footer !== null, true); assert.equal($('.sf').lastElementChild?.className, 'sf-footer', 'the footer is the last row of the pane');
  const buttons = [...footer.querySelectorAll('button')];
  assert.deepEqual(buttons.map(node => node.className), ['sf-limits', 'sf-utility'], 'exactly two controls: the single Limits button on the left, then Usage on the right');
  assert.deepEqual([buttons[1].getAttribute('aria-label'), buttons[1].textContent, buttons[1].getAttribute('title'), buttons[1].querySelector('svg')?.getAttribute('data-icon')], ['Usage', '', 'Token usage', 'ChartNoAxesColumn']);
  assert.deepEqual($$('.sf-footer .sf-limit').map(node => node.dataset.provider), ['openai-codex', 'anthropic'], 'the default fixture has two logged-in providers');
  assert.equal(adviceFree(), true);
});

const seriesCount = metric => $$(`.su-chart[data-metric="${metric}"] svg g[data-series]`).length;
const restPaths = () => mock.calls.filter(call => call[0] === 'rest').map(call => call[1]);

test('the Usage page draws four charts from /usage/history only and toggles split and mode', async () => {
  plugin.register(mock.ctx); await render(page());
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.deepEqual(restPaths(), [`/usage/history?days=7&tz=${encodeURIComponent(tz)}`]);
  assert.deepEqual([$('.su').dataset.view, button('Usage') === undefined, button('Limits') === undefined, $('.su-pooled') === null], ['usage', true, true, true]);
  assert.deepEqual($$('.su-chart').map(node => node.dataset.metric), ['tokens', 'cost_usd', 'user_messages', 'agents']);
  assert.equal($('.su-chart[data-metric="cost_usd"] .su-sub').textContent, 'API-equivalent');
  assert.deepEqual([seriesCount('tokens'), seriesCount('cost_usd'), seriesCount('user_messages'), seriesCount('agents')], [2, 2, 2, 2]);
  const order = (metric, selector) => $$(`.su-chart[data-metric="${metric}"] ${selector}`).map(node => node.dataset.series).join();
  assert.deepEqual([order('tokens', '.su-legend-item'), order('tokens', 'svg g[data-series]'), order('cost_usd', '.su-legend-item'), order('cost_usd', 'svg g[data-series]')],
    ['openai-codex,anthropic', 'anthropic,openai-codex', 'anthropic,openai-codex', 'openai-codex,anthropic']);
  assert.equal($$('.su-xaxis').length, 4, 'every chart has its own time axis, as on the Limits page');
  assert.match($('.su-chart[data-metric="tokens"] .su-total').textContent, /^[\d.]+[KMB]? \/ 7 days$/, 'the total names the period shown');
  assert.match($('.su-chart[data-metric="agents"] .su-total').textContent, /^[\d.]+ mean over 7 days$/, 'a mean is not summed over the period');
  assert.match($('.su-footnote').textContent, /approximate/); assert.doesNotMatch($('.su-footnote').textContent, /No price available/, 'every fixture model is priced');
  const stroke = provider => window.getComputedStyle($(`.su-chart[data-metric="tokens"] [data-series="${provider}"] .su-line`)).stroke;
  const oklch = paint => paint.match(/oklch\([^\s]+\s+([\d.]+)\s+([\d.]+)(?:deg)?\)/)?.slice(1).map(Number) ?? [];
  const anthropicPaint = stroke('anthropic'), codexPaint = stroke('openai-codex');
  const [chroma, hue] = oklch(anthropicPaint), [neutral] = oklch(codexPaint);
  assert.ok(chroma > 0.05 && hue >= 25 && hue <= 55, `Anthropic renders warm orange; stroke: ${anthropicPaint}`);
  assert.ok(neutral <= 0.015, `OpenAI renders gray; stroke: ${codexPaint}`);
  const stackedArea = $('.su-chart[data-metric="tokens"] g[data-series="openai-codex"] .su-area').getAttribute('d');
  await click(button('Model'));
  assert.equal(seriesCount('tokens'), 4); assert.equal(seriesCount('cost_usd'), 4);
  await click(button('Provider'));
  await click(button('Independent'));
  assert.equal(seriesCount('tokens'), 2);
  assert.notEqual($('.su-chart[data-metric="tokens"] g[data-series="openai-codex"] .su-area').getAttribute('d'), stackedArea, 'independent bands no longer sit on the series below');
  assert.deepEqual(mock.ctx.storage.get('usage-preferences'), { ...usage.USAGE_DEFAULTS, mode: 'independent' });
  assert.deepEqual(['24h', '7d', '30d', '90d'].map(label => button(label) === undefined), [true, true, true, true]);
  assert.deepEqual($$('.su-axis-range').map(node => `${node.closest('.su-chart')?.dataset.metric}:${node.dataset.side}:${node.dataset.hours}`), ['tokens:past:168', 'cost_usd:past:168', 'user_messages:past:168', 'agents:past:168']);
  const arrows = () => $$('.su-chart[data-metric="cost_usd"] .su-axis-range [data-direction]').map(node => `${node.dataset.direction}:${node.getAttribute('aria-label')}:${node.disabled}`);
  assert.deepEqual(arrows(), ['left:Show 30d before Now:false', 'right:Show 1d before Now:false']);
  assert.deepEqual($$('.su-chart').map(chart => [...chart.querySelector('.su-chart-sub').children].map(node => node.className).join()), Array(4).fill('su-yunit,su-legend'));
  assert.deepEqual($$('.su-yaxis span').filter(node => /^\$?0(\.00)?$/.test(node.textContent)).length, 0);
  await click($('.su-chart[data-metric="cost_usd"] .su-axis-range [data-direction=right]'));
  assert.deepEqual($$('.su-axis-range').map(node => node.dataset.hours), Array(4).fill('24'), 'a change on one chart applies to all four');
  assert.equal(restPaths().at(-1), `/usage/history?days=1&tz=${encodeURIComponent(tz)}`);
  assert.equal(mock.ctx.storage.get('usage-preferences').days, 1);
  assert.deepEqual($$('.su-total-label').map(node => node.textContent), [...Array(3).fill('/ day'), 'mean over 24 h']);
  assert.deepEqual(arrows(), ['left:Show 7d before Now:false', 'right:Shortest past shown:true']);
  const line = $$('.su-chart[data-metric="tokens"] svg g[data-series] .su-line')[0].getAttribute('d');
  const anchors = [...line.matchAll(/(?:^M| )(-?[\d.]+),(-?[\d.]+)(?= C|$)/g)].map(match => Number(match[1]));
  assert.deepEqual([line.split(' C').length, anchors.length, anchors.every((x, index) => Math.abs(x - index / 143 * 1000) < 0.01)], [144, 144, true], 'the day view has 144 ten-minute buckets');
  assert.deepEqual($$('.su-yunit').map(node => node.textContent), ['tokens / 10 min', '$ / 10 min', 'messages / 10 min', 'agents, mean per 10 min']);
  await key($('.su-chart[data-metric="user_messages"] .su-plot'), 'End');
  const rows = $$('.su-chart[data-metric="user_messages"] .su-tip-row b');
  assert.match(rows.at(-1)?.textContent ?? '', /^\d+(?:,\d{3})*$/, 'the 24h tooltip total is a plain bucket count');
  const tipValues = rows.map(node => Number(node.textContent.replace(/,/g, '')));
  assert.deepEqual([tipValues.length, tipValues.at(-1), $$('.su-tip-raw').length], [3, tipValues[0] + tipValues[1], 0]);
});

// Match browser frame batches: callbacks requested during a frame wait for the next one.
function fakeFrames(t, reduced) {
  const frames = new Map(), saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, media: globalThis.matchMedia };
  let last = 0;
  Object.assign(globalThis, { requestAnimationFrame: callback => { frames.set(++last, callback); return last; }, cancelAnimationFrame: handle => { frames.delete(handle); }, matchMedia: () => ({ matches: reduced() }) });
  t.after(() => Object.assign(globalThis, { requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf, matchMedia: saved.media }));
  const run = async time => act(async () => {
    for (const handle of [...frames.keys()]) { const callback = frames.get(handle); if (callback) { frames.delete(handle); callback(time); } }
  });
  return { frames, run };
}

test('hovering a legend series previews it alone in every chart, clicks pin several together, and a second click, Escape or another split releases them', async () => {
  plugin.register(mock.ctx); await render(page());
  const legend = (metric, series) => $(`.su-chart[data-metric="${metric}"] .su-legend-item[data-series="${series}"]`);
  const dimmed = node => { const { opacity } = window.getComputedStyle(node); return opacity !== '' && Number(opacity) < 1; };
  // The series left lit across the four charts' drawings and legends, or "all" when nothing is dimmed.
  const lit = () => { const nodes = $$('.su-chart g[data-series], .su-legend-item'); return nodes.some(dimmed) ? [...new Set(nodes.filter(node => !dimmed(node)).map(node => node.dataset.series))].sort().join() : 'all'; };
  const pressed = () => [...new Set($$('.su-legend-item[aria-pressed=true]').map(node => node.dataset.series))].sort().join();
  const hover = async (node, on) => act(async () => node.dispatchEvent(new window.MouseEvent(on ? 'pointerover' : 'pointerout', { bubbles: true, relatedTarget: on ? null : document.body })));
  assert.equal(lit(), 'all');
  assert.equal($$('.su-legend-item').filter(node => node.closest('[data-sf-tip],[title]')).length, 0, 'the legend repeats no total in a tooltip');
  await hover(legend('cost_usd', 'anthropic'), true);
  assert.equal(lit(), 'anthropic', 'the other provider dims in all four charts and legends');
  await key($('.su-chart[data-metric="tokens"] .su-plot'), 'End');
  assert.deepEqual($$('.su-chart[data-metric="tokens"] .su-tip-row[data-series]').map(node => `${node.dataset.series}:${dimmed(node)}`), ['openai-codex:true', 'anthropic:false'], 'the bucket tooltip dims the same series');
  await key($('.su-chart[data-metric="tokens"] .su-plot'), 'Escape');
  await hover(legend('cost_usd', 'anthropic'), false);
  assert.equal(lit(), 'all', 'leaving the legend without a click restores every series');
  await click(button('Model'));
  await click(legend('tokens', 'gpt-6.1-sol'));
  await click(legend('cost_usd', 'claude-opus-5'));
  assert.deepEqual([lit(), pressed()], ['claude-opus-5,gpt-6.1-sol', 'claude-opus-5,gpt-6.1-sol'], 'a second click adds its series to the first one in every chart');
  await hover(legend('tokens', 'claude-haiku-5'), true);
  assert.equal(lit(), 'claude-haiku-5', 'hovering another series previews it alone');
  await hover(legend('tokens', 'claude-haiku-5'), false);
  assert.equal(lit(), 'claude-opus-5,gpt-6.1-sol', 'and the pinned series come back after');
  await hover(legend('tokens', 'gpt-6.1-mini'), true);
  await click(legend('tokens', 'gpt-6.1-mini'));
  assert.equal(lit(), 'claude-opus-5,gpt-6.1-mini,gpt-6.1-sol', 'a click shows the pinned set at once, without waiting for the pointer to leave');
  await click(legend('agents', 'gpt-6.1-sol'));
  assert.deepEqual([lit(), pressed()], ['claude-opus-5,gpt-6.1-mini', 'claude-opus-5,gpt-6.1-mini'], 'clicking a pinned series again releases only that one');
  await key(legend('tokens', 'gpt-6.1-mini'), 'Escape');
  assert.deepEqual([lit(), pressed()], ['all', ''], 'Escape releases every pin');
  await click(legend('tokens', 'claude-opus-5'));
  await click(legend('tokens', 'claude-opus-5'));
  assert.equal(lit(), 'all', 'releasing the last pin restores every series');
  await click(legend('tokens', 'claude-opus-5'));
  await click(button('Provider'));
  assert.deepEqual([lit(), pressed()], ['all', ''], 'model pins do not carry over to the provider split');
  await click(button('Model'));
  assert.equal(lit(), 'all', 'nor come back with the model split');
});

test('a usage period change glides all four charts: a longer period widens once it arrives, a shorter one zooms in on the old drawing first', async t => {
  let reduce = false;
  const { frames, run } = fakeFrames(t, () => reduce);
  plugin.register(mock.ctx); await render(page());
  const charts = () => $$('.su-chart[data-metric]'), gliding = () => charts().map(chart => chart.dataset.gliding ?? '').join();
  const boxes = () => charts().map(chart => chart.querySelector('.su-plot > svg').getAttribute('viewBox')), box = () => boxes()[0].split(' ').map(Number);
  const days = () => $$('.su-chart[data-metric="user_messages"] .su-day-grid').length, translated = () => $$('.su-xaxis > span').filter(node => node.style.translate !== '').length;
  const settled = Array(4).fill('0 0 1000 100').join();
  const step = direction => click($(`.su-axis-range [data-direction=${direction}]`));
  assert.deepEqual([gliding(), boxes().join(), days()], [',,,', settled, 7], 'nothing glides on the first render');
  await key($('.su-plot'), 'End');
  assert.equal($$('.su-tip').length, 4);
  await step('left');
  assert.equal($$('.su-tip').length, 0, 'the 30-day drawing has fewer buckets, so the old last index is no longer valid');
  let [left, , width] = box();
  assert.deepEqual([gliding(), days(), new Set(boxes()).size], ['true,true,true,true', 30, 1], 'all four charts glide on the 30-day drawing, through one window');
  // The hour in progress can extend the short range beyond the last six-hour bucket's start.
  assert.ok(left > 22 / 30 * 1000 && left < 24 / 30 * 1000 && left + width > 995 && left + width < 1010 && translated() > 0, `the glide opens on the last seven days (${boxes()[0]})`);
  await run(1000); await run(1110);
  [left, , width] = box();
  assert.ok(left > 0 && left < 22 / 30 * 1000 && width > 7 / 30 * 1000 && width < 1000, `half way the window is between the periods (${boxes()[0]})`);
  await run(1300);
  assert.deepEqual([gliding(), boxes().join(), translated(), frames.size], [',,,', settled, 0, 0], 'settled: the React viewBox is back and every translate is cleared');
  await step('right');
  assert.deepEqual([gliding(), days(), boxes()[0]], ['true,true,true,true', 30, '0.000 0 1000.000 100'], 'the click keeps the wide drawing');
  await run(1500); await run(1610);
  [left, , width] = box();
  assert.ok(left > 0 && left < 22 / 30 * 1000 && days() === 30, `half way it zooms inside the same drawing (${boxes()[0]})`);
  await run(1800);
  assert.deepEqual([gliding(), boxes().join(), translated(), days()], [',,,', settled, 0, 7], 'the 7-day period is drawn once, at the end');
  reduce = true;
  await step('left');
  assert.deepEqual([gliding(), boxes().join(), days(), frames.size], [',,,', settled, 30, 0]);
});

test('the peak chip shows and hides the dotted peaks, zooming the agents y scale, and is remembered', async t => {
  let reduce = false;
  const { frames, run } = fakeFrames(t, () => reduce);
  plugin.register(mock.ctx); await render(page());
  const agents = () => $('.su-chart[data-metric="agents"]'), chip = () => agents().querySelector('.su-peak-toggle');
  const box = () => agents().querySelector('.su-plot > svg').getAttribute('viewBox').split(' ').map(Number), top = () => Math.max(...[...agents().querySelectorAll('.su-yaxis span')].map(node => Number(node.dataset.tick)));
  const lines = () => [...agents().querySelectorAll('.su-peak-line')].map(node => `${node.dataset.series ?? 'total'}:${node.dataset.shown}`).join();
  const moved = () => [...agents().querySelectorAll('.su-yaxis span')].filter(node => node.style.translate !== '').length;
  assert.deepEqual([chip().getAttribute('aria-pressed'), /^peak\d+$/.test(chip().textContent), lines(), $$('.su-peak-toggle').length, $$('.su-peak-line').length], ['true', true, 'total:true', 1, 1], 'one chip and one merged line, on the agents chart only');
  assert.match(tipText(chip().closest('[data-sf-tip],[title]') ?? chip()), /^Most agents running at once, per h\. Click to show or hide\.$/);
  const tall = top();
  await click(chip());
  assert.deepEqual([chip().getAttribute('aria-pressed'), lines(), mock.ctx.storage.get('usage-preferences').peaks, agents().dataset.zooming], ['false', 'total:false', false, 'true']);
  assert.ok(top() < tall, `the scale shrinks to the means (${tall} → ${top()})`);
  let [, y, , height] = box();
  assert.ok(y < 0 && height > 100 && moved() > 0, `the zoom opens on the old, taller range (${box()})`);
  await run(1000); await run(1110);
  const half = box()[3];
  assert.ok(half > 100 && half < height, `half way the range is between the scales (${half})`);
  await run(1300);
  assert.deepEqual([agents().dataset.zooming, box().join(' '), moved(), frames.size], [undefined, '0 0 1000 100', 0, 0], 'settled on the new scale');
  await click(button('Independent'));
  assert.equal(lines(), 'openai-codex:false,anthropic:false', 'independent mode has one line per series');
  const means = top();
  await click(chip());
  [, y, , height] = box();
  assert.deepEqual([lines(), agents().dataset.zooming, Math.abs(height - 100 * means / top()) < 1e-6, Math.abs(y + height - 100) < 1e-6], ['openai-codex:true,anthropic:true', 'true', true, true],
    `showing zooms out from the independent means drawn just before, not from the finished zoom's stacked scale (${means} → ${top()}: ${box()})`);
  const midnight = agents().querySelector('.su-day-grid'), mutations = [];
  const watch = new window.MutationObserver(records => mutations.push(...records));
  watch.observe(midnight, { attributes: true, attributeFilter: ['y1'] });
  await run(1500); await run(1610);
  watch.disconnect();
  assert.equal(mutations.length, 0, 'a zoom entirely inside the plot does not move the midnight line endpoints');
  await click(button('Stacked'));
  assert.deepEqual([agents().dataset.zooming, box().join(' ')], [undefined, '0 0 1000 100'], 'a mode change mid-zoom redraws on its own scale and stops the zoom');
  await run(2000); await run(2300);
  assert.deepEqual([agents().dataset.zooming, box().join(' ')], [undefined, '0 0 1000 100']);
  reduce = true;
  await click(chip());
  assert.deepEqual([chip().getAttribute('aria-pressed'), agents().dataset.zooming, box().join(' '), frames.size], ['false', undefined, '0 0 1000 100', 0], 'reduced motion switches at once');
  await key(agents().querySelector('.su-plot'), 'End');
  assert.equal(agents().querySelector('.su-tip').classList.contains('su-tip-peaks'), false, 'hidden peaks leave the tooltip as it was');
  await click(chip());
  await key(agents().querySelector('.su-plot'), 'End');
  const tip = agents().querySelector('.su-tip');
  assert.deepEqual([tip.classList.contains('su-tip-peaks'), tip.querySelector('.su-tip-cols').textContent, [...tip.querySelectorAll('.su-tip-row i')].every(node => /^\d+$/.test(node.textContent))], [true, 'meanpeak', true]);
});

test('preferences persist through a remount and the page shows empty and error states', async () => {
  mock.ctx.storage.set('usage-preferences', { tab: 'limits', days: 30, split: 'model', mode: 'independent', horizon: 7 });
  mock.control.usageHistory = { generated_at: 1, days: 30, tz: 'UTC', resolution: 'day', buckets: [1, 2], by_provider: [], by_model: [], totals: { tokens: 0, cost_usd: 0, user_messages: 0 }, pricing_missing: ['mystery/model-x'] };
  plugin.register(mock.ctx); await render(page());
  assert.match(restPaths()[0], /^\/usage\/history\?days=30&/);
  assert.equal(button('Model').getAttribute('aria-pressed'), 'true'); assert.equal(button('Independent').getAttribute('aria-pressed'), 'true');
  assert.equal($('.su-state').textContent, 'No usage recorded in this period.');
  assert.match($('.su-footnote').textContent, / No price available for: mystery\/model-x \(counted as \$0\)\.$/);
  await act(async () => root.unmount()); root = null; mock.queryClient.clear();
  mock.control.usageHistory = undefined; mock.control.usageError = '404 backend not enabled';
  await render(page());
  assert.equal($('.su-state[role=alert]').textContent, 'Usage history unavailable: 404 backend not enabled Retry');
  mock.control.usageError = null;
  await click(button('Retry'));
  assert.equal(seriesCount('tokens'), 4);
});

test('a refetch behind shown data spins the refresh icon on both pages instead of showing text', async t => {
  const wall = Date.parse('2026-10-28T15:00:00+01:00');
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => 0);
  plugin.register(mock.ctx);
  for (const [contribution, after] of [[page(), 'Refresh'], [limitsPage(), 'Refresh available in 30 s']]) {
    await render(contribution);
    const refresh = () => $('.su-refresh');
    assert.deepEqual([refresh().dataset.spinning, refresh().getAttribute('aria-label')], ['false', 'Refresh']);
    let release; mock.control.usageGate = new Promise(resolve => { release = resolve; });
    await click(refresh());
    assert.deepEqual([refresh().dataset.spinning, refresh().getAttribute('aria-busy'), refresh().getAttribute('aria-label'), refresh().disabled], ['true', 'true', 'Updating', true]);
    assert.ok(!document.body.textContent.includes('Updating'), 'no visible Updating text');
    mock.control.usageGate = null; release(); await tick(); await tick();
    assert.deepEqual([refresh().dataset.spinning, refresh().getAttribute('aria-label')], ['false', after]);
    await act(async () => root.unmount()); root = null;
  }
});

const restCalls = path => mock.calls.filter(call => call[0] === 'rest' && call[1].startsWith(path)).map(call => call[1]);
function controlledClock() {
  const realNow = Date.now, realMonotonic = performance.now;
  let wall = realNow(), elapsed = realMonotonic.call(performance);
  Date.now = () => wall; performance.now = () => elapsed;
  return { advance(ms) { wall += ms; elapsed += ms; }, restore() { Date.now = realNow; performance.now = realMonotonic; } };
}
test('the Limits page\'s Refresh reads the providers once, then follows the cooldown the backend publishes', async () => {
  const clock = controlledClock();
  try {
    plugin.register(mock.ctx); await render(limitsPage());
    mock.calls.length = 0;
    await click($('.su-refresh'));
    assert.deepEqual(mock.calls.filter(call => call[0] === 'rest').map(call => call[1].split('?')[0]), ['/usage/limits/collect', '/usage/limits']);
    assert.equal(mock.calls[0][2].method, 'POST');
    const refresh = () => $('.su-refresh');
    assert.deepEqual([refresh().getAttribute('aria-disabled'), refresh().getAttribute('aria-label'), refresh().disabled], ['true', 'Refresh available in 30 s', false]);
    // Use ARIA-only disabling so the cooldown tooltip stays reachable.
    await click(refresh());
    assert.deepEqual(restCalls('/usage/limits/collect'), ['/usage/limits/collect']);
    await act(async () => root.unmount()); clock.advance(12_000);
    await render(limitsPage());
    assert.equal(refresh().getAttribute('aria-label'), 'Refresh available in 18 s');
    await act(async () => root.unmount()); clock.advance(18_000);
    await render(limitsPage());
    assert.deepEqual([refresh().getAttribute('aria-disabled'), refresh().getAttribute('aria-label')], [null, 'Refresh']);
    await click(refresh());
    assert.equal(restCalls('/usage/limits/collect').length, 2);
    assert.equal(refresh().getAttribute('aria-label'), 'Refresh available in 30 s');
    await act(async () => root.unmount()); root = null;
    await act(async () => mock.switchScope('collect-elsewhere'));
    await render(limitsPage());
    assert.equal(refresh().getAttribute('aria-label'), 'Refresh');
  } finally { clock.restore(); }
});

test('the countdown of an open page moves on its own at each whole second', async t => {
  const wall = Date.parse('2026-10-28T15:00:00+01:00');
  let elapsed = 0;
  t.mock.method(Date, 'now', () => wall + elapsed);
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = ms => act(async () => { elapsed += ms; t.mock.timers.tick(ms); });
  const server = wall / 1000;
  mock.control.usageLimits = { ...mock.syntheticUsageLimits(168), generated_at: server, sampler: { interval_s: 300, last_collect_at: server - 9.75, next_collect_at: server + 20.25 } };
  plugin.register(mock.ctx);
  root = createRoot($('#app'));
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, limitsPage().render())));
  await advance(0); await advance(0);
  const label = () => $('.su-refresh').getAttribute('aria-label');
  assert.equal(label(), 'Refresh available in 21 s');
  await advance(249);
  assert.equal(label(), 'Refresh available in 21 s');
  await advance(1);
  assert.equal(label(), 'Refresh available in 20 s');
});

test('a Limits page opened again during a collection follows it to its end', async () => {
  let release;
  mock.control.collectResult = () => new Promise(resolve => { release = () => resolve({ status: 'collected', error: null }); });
  plugin.register(mock.ctx); await render(limitsPage());
  await click($('.su-refresh'));
  assert.equal($('.su-refresh').getAttribute('aria-label'), 'Updating');
  await act(async () => root.unmount()); root = null;
  await render(limitsPage());
  assert.deepEqual([$('.su-refresh').getAttribute('aria-label'), $('.su-refresh').disabled], ['Updating', true]);
  await act(async () => release()); await tick(); await tick();
  assert.deepEqual([$('.su-refresh').getAttribute('aria-label'), $('.su-refresh').disabled], ['Refresh', false]);
  assert.equal(restCalls('/usage/limits/collect').length, 1);
});

test('a collection\'s end cancels limits reads that left before it, in every lookback and activation of the Source/profile', async () => {
  let release;
  mock.control.collectResult = () => new Promise(resolve => { release = () => resolve({ status: 'collected', error: null }); });
  plugin.register(mock.ctx); await render(limitsPage());
  const shown = mock.queryClient.getQueryCache().findAll().find(query => query.queryKey[4] === 'limits').queryKey;
  await click($('.su-refresh'));
  // Use uncached keys to cover first-load cancellation, not just refetch cancellation.
  let answer;
  const held = new Promise(resolve => { answer = resolve; });
  const others = [[...shown.slice(0, 5), 1], [...shown.slice(0, 3), 'later-activation', 'limits', shown[5]]];
  const reads = others.map(queryKey => mock.queryClient.fetchQuery({ queryKey, queryFn: () => held, retry: false }).catch(error => error));
  await act(async () => release()); await tick(); await tick();
  answer({ stale: 'read before the collection' }); await tick();
  for (const [index, queryKey] of others.entries()) {
    assert.equal(mock.queryClient.getQueryData(queryKey), undefined, `no pre-collection answer lands for ${JSON.stringify(queryKey)}`);
    assert.equal((await reads[index])?.constructor?.name, 'CancelledError');
  }
});

test('a cooldown another client started shows from the backend\'s own times, whatever this client\'s clock says', async () => {
  const clock = controlledClock();
  try {
    // Advance server time from the monotonic clock so changing `Date.now()` affects only the client.
    const start = Date.now() / 1000 + 3600, began = performance.now(), fixture = mock.syntheticUsageLimits(168);
    Object.defineProperty(mock.control, 'usageLimits', { configurable: true, enumerable: true, get: () => {
      const server = start + (performance.now() - began) / 1000;
      return { ...fixture, generated_at: server, sampler: { interval_s: 300, last_collect_at: start - 10, next_collect_at: Math.max(server, start + 20) } };
    } });
    plugin.register(mock.ctx); await render(limitsPage());
    const refresh = () => $('.su-refresh');
    assert.deepEqual([refresh().getAttribute('aria-disabled'), refresh().getAttribute('aria-label')], ['true', 'Refresh available in 20 s']);
    await click(refresh());
    assert.deepEqual(restCalls('/usage/limits/collect'), []);
    await act(async () => root.unmount()); clock.advance(20_000); Date.now = (now => () => now - 3_600_000)(Date.now());
    await render(limitsPage());
    assert.equal(refresh().getAttribute('aria-label'), 'Refresh');
  } finally { clock.restore(); }
});

test('the wait until the next collection counts from the payload\'s arrival, and only when the backend gives one', () => {
  const payload = { generated_at: 5000, receivedAt: 1_000_000, sampler: { next_collect_at: 5012.5 } };
  assert.equal(usage.collectAllowedAt(payload), 1_012_500);
  assert.equal(usage.collectAllowedAt({ ...payload, sampler: { next_collect_at: 5000 } }), 0);
  assert.equal(usage.collectAllowedAt({ ...payload, sampler: { next_collect_at: null } }), 0);
  assert.equal(usage.collectAllowedAt({ ...payload, sampler: null }), 0);
  assert.equal(usage.collectAllowedAt({ ...payload, receivedAt: undefined }), 0);
  assert.equal(usage.collectAllowedAt(undefined), 0);
});

test('a failed collection still reads the stored limits without inventing a wait; the Usage page never asks for one', async () => {
  plugin.register(mock.ctx); await render(limitsPage());
  mock.control.collectResult = () => { throw new Error('404 route not found'); };
  mock.calls.length = 0;
  await click($('.su-refresh'));
  assert.deepEqual(mock.calls.filter(call => call[0] === 'rest').map(call => call[1].split('?')[0]), ['/usage/limits/collect', '/usage/limits']);
  assert.equal($('.su-refresh').getAttribute('aria-label'), 'Refresh');
  assert.equal($('.su-state[role=alert]'), null, 'the page keeps its readings');
  await act(async () => root.unmount()); root = null;
  await render(page());
  mock.calls.length = 0;
  await click($('.su-refresh'));
  assert.deepEqual(restCalls('/usage/'), [restCalls('/usage/history')[0]]);
  assert.equal($('.su-refresh').getAttribute('aria-label'), 'Refresh');
});

async function slide(node, value) {
  assert.ok(node, 'slider exists');
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, String(value)); node.dispatchEvent(new window.Event('input', { bubbles: true })); });
  await tick(); await tick();
}
async function lookbackSlider() {
  if (!$('.su-lookback')) await click($('.su-measure[data-kind="average"] .su-lookback-edit'));
  return $('.su-lookback input[type=range]');
}

test('the Limits page is one overview of every provider under a shared controls bar', async () => {
  plugin.register(mock.ctx); await render(limitsPage());
  assert.deepEqual(restPaths(), ['/usage/limits?hours=168'], 'the Limits page fetches only its own endpoint');
  assert.deepEqual([$('.su').dataset.view, button('Usage') === undefined, $('.su-chart[data-metric]') === null], ['limits', true, true]);
  assert.deepEqual([$$('.su-provider-tabs').length, $$('button.su-provider').length], [0, 0], 'no provider tabs');
  assert.deepEqual($$('.su-provider-limits').map(node => node.dataset.provider), ['openai-codex', 'anthropic']);
  assert.deepEqual($$('.su-provider-head').map(node => [node.textContent, node.querySelector('svg[data-provider-mark]')?.dataset.providerMark]), [['OpenAI Codex', 'openai-codex'], ['Anthropic', 'anthropic']]);
  assert.deepEqual($$('.su-provider-limits').map(node => node.querySelectorAll('.su-pooled').length), [1, 1]);
  assert.deepEqual($$('.su-pooled').map(node => [node.dataset.window, node.getAttribute('aria-label')]), [['weekly', 'OpenAI Codex pooled remaining quota'], ['weekly', 'Anthropic pooled remaining quota']], 'weekly is the default window');
  assert.deepEqual($$('.su-capacity').map(node => node.textContent), ['/ 120 units', '/ 200 units']);
  assert.equal($$('.su-composition').length, 0, 'the plan list stays in the Accounts fold, not the headline');
  assert.equal($$('.su-pool').every(node => /^\d+(\.\d)?$/.test(node.textContent)), true);
  assert.deepEqual([$$('.su-rate').length, $$('.su-measure[data-kind="average"]').every(node => / · ~\d+(\.\d)? units \/ h$/.test(node.textContent))], [0, true]);
  assert.deepEqual($$('.su-pooled').map(chart => [...chart.querySelectorAll('.su-yaxis span')].map(node => node.textContent).join()), ['25,50,75,100,120', '50,100,150,200'], 'no unit caption and no 0 label beside the past range control');
  assert.deepEqual($$('.su-verdict').map(node => node.closest('.su-provider-limits').dataset.provider), ['openai-codex', 'anthropic']);
  assert.equal($$('.su-pooled .su-line.su-past').length + $$('.su-pooled .su-line.su-projected').length + $$('.su-now').length, 6);
  assert.ok($$('.su-pooled')[1].querySelectorAll('.su-day-grid').length >= 13, 'a week of past plus a week ahead crosses at least thirteen midnights');
  assert.equal($('.su-legend') === null, true, 'the Remaining/Projected legend is gone');
  assert.deepEqual([/Next reset/.test(document.body.textContent), /plan units/i.test(document.body.textContent), $$('[title],[data-sf-tip]').some(node => /plan units/i.test(tipText(node)))], [false, false, false]);
  const windows = $$('[role=group][aria-label=Window]'), sliders = () => $$('input[type=range][aria-label="Averaging period"]');
  assert.deepEqual([windows.length, $$('button[aria-label=Refresh]').length, $$('[role=group][aria-label=Horizon]').length, sliders().length], [1, 1, 0, 0], 'one shared Window and Refresh control; averaging is closed by default');
  assert.deepEqual([...windows[0].querySelectorAll('button')].map(node => node.textContent), ['5-hour', 'Weekly']);
  assert.deepEqual($$('.su-pooled').map(chart => [...chart.querySelectorAll('[role=group][aria-label^="Past shown:"], [role=group][aria-label^="Projection:"]')].map(node => node.getAttribute('aria-label'))),
    [['Past shown: 7d', 'Projection: 7d'], ['Past shown: 7d', 'Projection: 7d']], 'both range controls are available on every chart');
  const expanded = () => $$('button[aria-label="Edit averaging period"]').map(node => node.getAttribute('aria-expanded'));
  assert.deepEqual(expanded(), ['false', 'false']);
  const slider = await lookbackSlider();
  assert.deepEqual([expanded(), sliders().length, slider.getAttribute('aria-valuetext')], [['true', 'false'], 1, '12h']);
  await slide(slider, 1);
  assert.deepEqual([sliders()[0].getAttribute('aria-valuetext'), $('.su-lookback-value').textContent], ['15d', '15d'], 'the displayed and accessible values follow the thumb');
  await slide(sliders()[0], 6);
  assert.equal($$('.su-account').length, 0, 'accounts are folded by default');
  assert.deepEqual($$('.su-disclosure').map(node => [node.getAttribute('aria-label'), node.getAttribute('aria-expanded')]), [['Accounts (2)', 'false'], ['Accounts (1)', 'false']]);
  assert.match($('.su-disclosure').textContent, /codex-team · codex-pro/, 'the folded disclosure names the accounts');
  assert.equal($$('.su-footnote').length, 1);
  assert.match($('.su-footnote').textContent, /^Sampled every 5m · last sample .*averaged over the selected period.*20 units = one \$20 plan's allowance/);
  assert.equal($('.su-overview').lastElementChild.className, 'su-footnotes', 'the footnotes close the page');
  assert.equal(button('3d'), undefined, 'the 1d/3d/7d horizon control is gone');
  await click(button('5-hour'));
  assert.deepEqual($$('.su-pooled').map(node => node.dataset.window), ['five_hour', 'five_hour'], 'the window choice applies to every chart');
  assert.deepEqual($$('.su-capacity').map(node => node.textContent), ['/ 20 units', '/ 400 units']);
  assert.deepEqual($$('.su-verdict').map(node => [node.dataset.window, node.textContent.startsWith('Weekly: ')]), [['weekly', true], ['weekly', true]]);
  assert.equal(mock.ctx.storage.get('usage-preferences').window, 'five_hour');
  assert.equal(adviceFree(), true, 'no verdict, label or title gives advice');
});

test('the shared lookback and the page-wide axis ranges change every chart at once', async () => {
  // Pin an active hour so the office-hours fixture gives different 12h and 15d averages.
  const realNow = Date.now, fixed = Date.parse('2026-10-28T15:00:00+01:00');
  Date.now = () => fixed;
  try {
    plugin.register(mock.ctx); await render(limitsPage());
    const rates = () => $$('.su-measure[data-kind="average"]').map(node => node.textContent.split(' · ')[1]);
    const before = rates();
    await slide(await lookbackSlider(), 1);
    assert.equal($('.su-lookback input[type=range]').getAttribute('aria-valuetext'), '15d');
    const after = rates();
    assert.deepEqual(after.map((text, index) => text !== before[index] && /^(~\d+(\.\d)? units \/ h|no drain data)$/.test(text)), [true, true], `every provider's rate follows the slider (${before} → ${after})`);
    assert.deepEqual($$('.su-measure[data-kind="average"]').map(node => node.textContent.split(' · ')[0]), ['Average over 10d', 'Average over 10d']);
    const spans = () => $$('.su-pooled .su-plot').map(node => Math.round((Number(node.dataset.end) - Number(node.dataset.start)) / D * 100) / 100);
    assert.deepEqual(spans(), [14, 14]);
    await click($$('.su-pooled')[1].querySelector('.su-axis-range[data-side=future] [data-direction=right]'));
    assert.deepEqual([spans(), $$('.su-pooled').map(node => node.dataset.future)], [[37, 37], ['720', '720']], 'one future choice extends every chart');
    await click($$('.su-pooled')[0].querySelector('.su-axis-range[data-side=past] [data-direction=left]'));
    assert.deepEqual([spans(), $$('.su-pooled').map(node => node.dataset.past)], [[60, 60], ['720', '720']], 'one past choice extends every chart');
    await click($('.su-axis-range[data-side=future] [data-direction=left]'));
    await click($('.su-axis-range[data-side=past] [data-direction=right]'));
    assert.deepEqual(spans(), [14, 14]);
  } finally { Date.now = realNow; }
});

test('account details are folded by default and each provider remembers its own fold across a remount', async () => {
  plugin.register(mock.ctx); await render(limitsPage());
  const section = id => $(`.su-provider-limits[data-provider="${id}"]`);
  const toggle = id => section(id).querySelector('.su-disclosure');
  await click(toggle('openai-codex'));
  assert.deepEqual([toggle('openai-codex').getAttribute('aria-expanded'), toggle('anthropic').getAttribute('aria-expanded')], ['true', 'false']);
  assert.equal(toggle('openai-codex').getAttribute('aria-controls'), section('openai-codex').querySelector('.su-accounts').id);
  assert.deepEqual([section('openai-codex').querySelectorAll('.su-account').length, section('anthropic').querySelectorAll('.su-account').length], [2, 0]);
  assert.deepEqual(mock.ctx.storage.get('usage-preferences').accounts, { 'openai-codex': true });
  assert.deepEqual([section('openai-codex').querySelector('.su-accounts').parentElement.className, toggle('openai-codex').querySelector('.su-disclosure-names') === null, toggle('anthropic').querySelector('.su-disclosure-names') !== null], ['su-accounts-group', true, true]);
  const first = $('.su-account[data-account="acct-team"]');
  assert.match(first.querySelector('.su-account-head').textContent, /^codex-teampriority0Business20 units/);
  assert.equal($$('.su-badge').some(node => /banked|usable/.test(node.textContent)), false, 'banked resets have no header pill: the redeem button carries their state');
  const plan = (id, part = '.su-badge[data-badge=plan]') => [...$(`.su-account[data-account="${id}"] ${part}`).children].map(half => `${half.dataset.tone ?? ''}|${half.textContent}`).join(' ');
  assert.equal(plan('acct-prolite'), '|Pro 100 primary|100 units', 'the plan pill splits, units in the primary colour');
  assert.equal(plan('acct-prolite', '.su-badge[data-badge=priority]'), '|priority primary|1', 'the priority pill splits, its number in the primary colour');
  assert.equal($('.su-assumed') === null, true, 'every plan is in the capacity table');
  assert.equal(first.querySelectorAll('.su-window').length, 2);
  assert.equal(first.querySelectorAll('.su-pace').length, 2, 'every window with a length and reset time has a pace tick');
  assert.match(first.querySelector('.su-window[data-window="weekly"] .su-window-reset').textContent, /^resets in (23h \d+m|1d 0h)$/);
  await act(async () => root.unmount()); root = null; mock.queryClient.clear();
  await render(limitsPage());
  assert.deepEqual([toggle('openai-codex').getAttribute('aria-expanded'), toggle('anthropic').getAttribute('aria-expanded'), $$('.su-account').length], ['true', 'false', 2], 'the fold survives a remount');
  await click(toggle('anthropic'));
  assert.equal(plan('acct-claude'), '|Max 20x primary|200 units');
  for (const card of $$('.su-account')) {
    const badges = [...card.querySelectorAll('[data-badge]')];
    assert.deepEqual(badges.map(badge => [badge.dataset.badge, [...badge.children].map(half => half.dataset.tone ?? null)]),
      [['priority', [null, 'primary']], ['plan', [null, 'primary']]], `${card.dataset.account}: only the priority number and plan units use the primary tone`);
  }
  await click(toggle('openai-codex'));
  assert.deepEqual(mock.ctx.storage.get('usage-preferences').accounts, { 'openai-codex': false, anthropic: true });
  assert.deepEqual($$('.su-account').map(node => node.dataset.account), ['acct-claude']);
});

test('the mixed fixture stacks both Codex resets on one line, flags banked credits and lists them under each account', async () => {
  const realNow = Date.now, fixed = Date.parse('2026-10-28T15:00:00+01:00');
  Date.now = () => fixed;
  try {
    plugin.register(mock.ctx); await render(limitsPage());
    const codexSection = $('.su-provider-limits[data-provider="openai-codex"]');
    const stacked = [...codexSection.querySelectorAll('.su-reset[data-kind=projected]')].find(node => node.querySelectorAll('.su-reset-mark').length === 2);
    assert.equal(stacked !== undefined, true, 'both Codex accounts reset at the same time');
    const marks = [...stacked.querySelectorAll('.su-reset-mark')].map(node => ({ id: node.dataset.account, base: Number(node.dataset.base), top: Number(node.dataset.top), weight: Number(node.dataset.weight), gain: Number(node.dataset.gain), label: node.querySelector('.su-reset-text').textContent }));
    assert.deepEqual(marks.map(item => item.id), ['acct-team', 'acct-prolite'], 'stacked in pool priority order');
    assert.deepEqual([Math.abs(marks[1].base - marks[0].top) < 1e-9, Math.abs(marks[1].top - 120) < 1e-9], [true, true], 'the Pro 100 segment starts where the Business one ends and refills the pool');
    assert.deepEqual(marks.map(item => item.label), marks.map(item => `⟳${usage.unitsText(item.weight)} +${usage.unitsText(item.gain)}`), 'each label reads the account\'s full plan units, then what the reset adds');
    assert.equal(codexSection.querySelector('.su-reset-seg') === null, true, 'only the normal curve connects reset discs');
    for (const node of stacked.querySelectorAll('.su-reset-mark')) {
      assert.ok(Math.abs(parseFloat(node.style.bottom) - Number(node.dataset.top) / 120 * 100) < 1e-9, 'each disc is anchored directly at its cumulative level');
      assert.equal(node.style.height, '', 'a reset mark does not span the reset step');
    }
    assert.deepEqual([Number(stacked.dataset.t), codexSection.querySelector('.su-waste').dataset.t], [Math.round(fixed / 1000 + D), stacked.dataset.t], 'the waste arrow sits at the same x');
    const flags = () => [...codexSection.querySelectorAll('.su-flag')].map(node => [node.dataset.account, node.getAttribute('aria-label').replace(/expires \w{3} \d{1,2}:\d{2} (AM|PM)/g, 'expires <time>')]);
    assert.deepEqual(flags(), [['acct-team', 'codex-team · banked reset expires <time>'], ['acct-prolite', 'codex-pro · banked reset expires <time>']]);
    assert.equal(codexSection.querySelectorAll('.su-flag-count').length, 0, 'different expiries are never counted together');
    assert.equal($$('.su-provider-limits[data-provider="anthropic"] .su-flag').length, 0, 'never-read credits draw no flag');
    const axisStep = (side, direction) => click(codexSection.querySelector(`.su-axis-range[data-side=${side}] [data-direction=${direction}]`));
    await axisStep('future', 'right'); await axisStep('past', 'left');
    assert.deepEqual([flags().length, [...codexSection.querySelectorAll('.su-flag-count')].map(node => node.textContent).join()], [3, '×2'], 'the 30-day projection adds one ×2 flag for the two credits expiring at the same instant');
    const past = [...codexSection.querySelectorAll('.su-reset[data-kind=past]')].find(node => node.querySelectorAll('.su-reset-mark').length === 2);
    assert.deepEqual([past !== undefined, past?.querySelectorAll('.su-reset-text').length], [true, 0]);
    await axisStep('future', 'left'); await axisStep('past', 'right');
    await click(codexSection.querySelector('.su-disclosure'));
    const lines = id => [...$(`.su-account[data-account="${id}"]`).querySelectorAll('.su-banked-credit')].map(node => `${node.dataset.soon}|${node.textContent}`);
    const team = lines('acct-team'), prolite = lines('acct-prolite');
    assert.equal(team.length, 2); assert.equal(prolite.length, 2);
    assert.match(team[0], /^true\|Banked reset · expires [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM) in 5h 0m$/, 'within a day: orange');
    assert.match(team[1], /^false\|Banked reset · expires [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (AM|PM) in 9d 0h$/);
    assert.match(prolite[0], /^true\|Banked reset · expires .* in 5h 10m$/, 'usability is the account button\'s state, not repeated on each credit');
    assert.match(prolite[1], /^false\|Banked reset · expires .* in 9d 0h$/);
    const countdowns = $$('.su-account .su-banked-credit').map(node => node.querySelector('.su-banked-in')?.textContent ?? null);
    assert.equal(countdowns.every(text => /^in \d+[dhm] \d+[hm]$/.test(text ?? '')), true, 'each countdown is its own span, without parentheses');
    const use = id => [...$$(`.su-account[data-account="${id}"] .su-redeem-use`)].map(node => `${node.dataset.state}|${node.getAttribute('aria-disabled') ?? ''}|${node.textContent}`);
    assert.deepEqual([use('acct-team'), use('acct-prolite')], [['usable||Use one'], ['usable||Use one']], 'one button per account; codex-pro is redeemable below 80% left even though Codex\'s applicable count is 0');
  } finally { Date.now = realNow; }
});

test('a logged-out provider is a compact muted row after every chart', async () => {
  mock.control.limitsScenario = 'logged-out';
  plugin.register(mock.ctx); await render(limitsPage());
  assert.deepEqual($$('.su-provider-limits').map(node => [node.dataset.provider, node.dataset.auth ?? 'ok']), [['openai-codex', 'ok'], ['anthropic', 'logged_out']]);
  const row = $('.su-provider-limits[data-auth="logged_out"]');
  assert.equal(row.querySelector('.su-logged-out-row').textContent, 'Anthropic · logged out in Hermes — sign in to track limits' + 'No usable Anthropic credential in the Hermes pool');
  assert.deepEqual([row.querySelectorAll('.su-pooled').length, row.querySelectorAll('.su-disclosure').length, row.querySelector('svg[data-provider-mark]')?.dataset.providerMark], [0, 0, 'anthropic']);
  assert.equal($$('.su-pooled').length, 1);
  const data = mock.syntheticUsageLimits(168, 'logged-out');
  mock.control.usageLimits = { ...data, providers: [...data.providers].reverse() };
  await click(button('Refresh'));
  assert.deepEqual($$('.su-provider-limits').map(node => node.dataset.provider), ['openai-codex', 'anthropic']);
});

test('the chart keeps the old scale while the headline and disclosure use only current accounts', async () => {
  const now = Date.now() / 1000, provider = served(verdictProvider(now));
  provider.history.push({ account: 'former', plan: 'prolite', window: 'weekly', t: [now - 6 * H], remaining_percent: [11], ended_at: now - H });
  mock.control.usageLimits = { generated_at: now, providers: [provider] };
  plugin.register(mock.ctx); await render(limitsPage());
  assert.equal($('.su-pooled .su-plot').dataset.cap, '220');
  assert.equal($('.su-capacity').textContent, '/ 120 units');
  assert.equal($('.su-disclosure').getAttribute('aria-label'), 'Accounts (2)');
});

test('the Limits page shows the verdict and a waste measurement at each reset that discards quota', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = { generated_at: now, sampler: null, providers: [served(verdictProvider(now))] };
  plugin.register(mock.ctx); await render(limitsPage());
  assert.deepEqual([$('.su-pool').textContent, $('.su-capacity').textContent], ['60', '/ 120 units']);
  assert.equal(tipText($('.su-capacity')), '20 units = one $20 plan\'s allowance (ChatGPT Plus, Claude Pro); units measure capacity, not price.');
  const verdict = $('.su-verdict');
  assert.equal(verdict.dataset.status, 'waste');
  assert.match(verdict.textContent, /\b48 units\b.*\bunused\b/, 'the status line shows the projected loss');
  assert.deepEqual([verdict.dataset.severity, verdict.querySelector('[data-verdict-icon]')?.dataset.verdictIcon, verdict.querySelector('[data-verdict-icon]')?.dataset.severity, verdict.querySelector('svg')?.getAttribute('data-icon')], ['medium', 'waste', 'medium', 'ClockX']);
  const marks = $$('.su-pooled .su-waste');
  assert.equal(marks.length, 1);
  const mark = marks[0], near = (a, b, tolerance = 0.01) => Math.abs(a - b) < tolerance;
  assert.ok(near(parseFloat(mark.style.left), 192 / 336 * 100), `x ${mark.style.left}`);
  assert.ok(near(parseFloat(mark.style.top), 60) && near(parseFloat(mark.style.height), 40), `span ${mark.style.top} + ${mark.style.height}`);
  assert.deepEqual([mark.querySelector('.su-waste-text').textContent, mark.querySelectorAll('.su-waste-arrow').length, mark.querySelectorAll('.su-waste-tick').length], ['48 lost', 2, 2]);
  assert.match(tipText(mark), /^codex-pro · Pro 100 · 48 units unused at reset [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM)$/);
  const resets = $$('.su-pooled .su-reset[data-kind=projected] .su-reset-mark').map(node => [node.dataset.account, Math.round(Number(node.dataset.base)), Math.round(Number(node.dataset.top)), node.querySelector('.su-reset-text')?.textContent]);
  assert.deepEqual(resets, [['second', 48, 100, '⟳100 +52'], ['first', 64, 84, '⟳20 +20']]);
  const dot = $('.su-reset-mark[data-account=second] .su-reset-dot');
  assert.deepEqual([dot.getAttribute('role'), dot.getAttribute('aria-label').replace(/Resets \w{3} \d{1,2}:\d{2} (AM|PM)/, 'Resets <time>')], ['img', 'codex-pro · Pro 100. Resets <time>. +52 units restored. 48 units lost at this reset']);
  assert.equal($('.su-reset-mark[data-account=first] .su-reset-dot').getAttribute('aria-label').endsWith('+20 units restored'), true, 'an empty account loses nothing at its reset');
  assert.equal($('.su-measure[data-kind="empty"]') === null, true, 'this pool never runs dry');
});

test('a pool that wastes at a reset before running dry gets the waste glyph, both facts and its waste and time-to-empty measurements', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = { generated_at: now, sampler: null, providers: [served(verdictProvider(now, { perHour: 2 }))] };
  plugin.register(mock.ctx); await render(limitsPage());
  assert.equal($('.su-verdict').dataset.status, 'waste');
  assert.match($('.su-verdict').textContent, /\b12 units\b.*\bruns out\b/, 'the mixed verdict communicates both projected events');
  assert.deepEqual([$('.su-verdict [data-verdict-icon]').dataset.verdictIcon, $('.su-verdict [data-verdict-icon]').dataset.severity, $('.su-verdict svg')?.getAttribute('data-icon')], ['waste', 'low', 'ClockX']);
  assert.deepEqual($$('.su-pooled .su-waste .su-waste-text').map(node => node.textContent), ['12 lost']);
  // A render just after seeding can floor the 74-hour interval to 73 hours.
  assert.match($('.su-measure[data-kind="empty"]').textContent, /^Empty in 3d [12]h · /);
});

const footerItems = () => $$('.sf-footer .sf-limits .sf-limit').map(node => ({ provider: node.dataset.provider, status: node.dataset.status, value: node.querySelector('.sf-limit-value').textContent,
  icon: node.querySelector('[data-verdict-icon]')?.dataset.verdictIcon ?? null, mark: node.querySelector('svg[data-provider-mark]')?.dataset.providerMark ?? null }));

test('the single Limits button shows each provider\'s pooled units with a verdict glyph only when the week runs short or wastes quota', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = { generated_at: now, sampler: null, providers: [
    { provider: 'xai', label: 'xAI', auth: 'logged_out', accounts: [], history: [] },
    served(verdictProvider(now, { left: 20, perHour: 2 })),
    served(verdictProvider(now, { provider: 'anthropic', label: 'Anthropic', plans: ['pro', 'max_5x'] })),
    served(verdictProvider(now, { provider: 'xai-oauth', label: 'xAI Grok', plans: ['Premium', 'Premium'], left: 13 })),
    served(verdictProvider(now, { provider: 'nous', label: 'Nous', plans: [null, null], left: 13 }))] };
  plugin.register(mock.ctx); await render(mock.control.contributions[0]);
  assert.equal(restPaths().filter(path => path.startsWith('/usage/limits?')).length, 1, 'one limits request, keyed like the Limits page');
  assert.equal(restPaths().find(path => path.startsWith('/usage/limits?')), '/usage/limits?hours=168');
  assert.deepEqual(footerItems().map(item => [item.provider, item.status, item.value, item.icon, item.mark]), [
    ['openai-codex', 'short', '20', 'short', 'openai-codex'], ['anthropic', 'waste', '60', 'waste', 'anthropic'], ['xai-oauth', 'ok', '2.1', null, 'xai-oauth']], 'the logged-out provider and the one whose plans have no known capacity are left out');
  assert.deepEqual($$('.sf-footer .sf-limit').map(node => [node.dataset.severity ?? null, node.querySelector('[data-verdict-icon]')?.dataset.severity ?? null, node.querySelector('[data-verdict-icon] svg')?.getAttribute('data-icon') ?? null]),
    [['high', 'high', 'ArrowBarToDownTouching'], ['medium', 'medium', 'ClockX'], [null, null, null]]);
  const limits = $('.sf-footer .sf-limits');
  assert.deepEqual([$$('.sf-footer button').length, limits.querySelectorAll('button').length, limits.dataset.empty, limits.getAttribute('title')], [2, 0, 'false', null], 'one button holds every item; its tooltip is the SDK Tip, not a title');
  const name = limits.getAttribute('aria-label');
  const [label, openAI, anthropic, grok] = name.split(/(?=OpenAI Codex:|Anthropic:|xAI Grok:)/);
  assert.match(label, /^Limits\b/);
  assert.match(openAI ?? '', /^OpenAI Codex:\s+20 \/ 120 units\b.*\bRuns out\b/);
  assert.match(anthropic ?? '', /^Anthropic:\s+60 \/ 120 units\b.*\bexpire unused\b/);
  assert.match(grok ?? '', /^xAI Grok:\s+2\.1 \/ 32 units\b.*\bOn track\b/);
  assert.equal(ADVICE.test(name), false);
  await click(limits);
  assert.deepEqual(mock.calls.filter(call => call[0] === 'navigate').map(call => call[1]), ['/t3sidebar-limits']);
  assert.equal(mock.ctx.storage.get('usage-preferences', null), null, 'clicking only opens the page');
});

test('a provider whose verdict cannot be computed shows a muted warning glyph in the footer and on the Limits page', async () => {
  const now = Date.now() / 1000;
  const flat = verdictProvider(now, { provider: 'anthropic', label: 'Anthropic', plans: ['pro', 'max_5x'] }); flat.history = [];
  mock.control.usageLimits = { generated_at: now, sampler: null, providers: [served(verdictProvider(now, { stale: true })), served(flat)] };
  plugin.register(mock.ctx); await render(mock.control.contributions[0]);
  // No glyph must always mean on track, not missing data.
  assert.deepEqual(footerItems().map(item => [item.provider, item.status, item.icon]), [['openai-codex', 'unknown', 'unknown'], ['anthropic', 'unknown', 'unknown']]);
  assert.deepEqual($$('.sf-footer .sf-limit [data-verdict-icon]').map(node => [node.dataset.severity ?? null, node.querySelector('svg')?.getAttribute('data-icon')]), [[null, 'AlertTriangle'], [null, 'AlertTriangle']]);
  await act(async () => { root.unmount(); }); root = null;
  plugin.register(mock.ctx); await render(limitsPage());
  assert.deepEqual($$('.su-verdict').map(node => [node.dataset.status, node.querySelector('[data-verdict-icon] svg')?.getAttribute('data-icon'), node.querySelector('[data-verdict-icon]')?.dataset.severity ?? null]),
    [['unknown', 'AlertTriangle', null], ['unknown', 'AlertTriangle', null]]);
});

test('the Limits button shares the page cache, follows its preferences and falls back to the gauge without data', async t => {
  const wall = Date.parse('2026-10-28T15:00:00+01:00'), now = wall / 1000;
  t.mock.method(Date, 'now', () => wall);
  plugin.register(mock.ctx);
  mock.control.usageError = 'fixture limits unavailable';
  await render(mock.control.contributions[0]);
  const gauge = () => { const node = $('.sf-footer .sf-limits'); return node && [node.dataset.empty, node.getAttribute('aria-label'), node.getAttribute('title'), node.querySelector('svg')?.getAttribute('data-icon'), node.querySelectorAll('.sf-limit').length, node.textContent]; };
  assert.deepEqual(gauge(), ['true', 'Limits', 'Subscription limits', 'Gauge', 0, ''], 'a failed read leaves the gauge, never an error');
  assert.equal($$('.sf-footer button').length, 2);
  await click($('.sf-footer .sf-limits'));
  assert.deepEqual(mock.calls.filter(call => call[0] === 'navigate').map(call => call[1]), ['/t3sidebar-limits'], 'the page stays reachable');
  await act(async () => root.unmount()); root = null; mock.queryClient.clear(); mock.calls.length = 0;
  mock.control.usageError = null; mock.control.backendMissing = true;
  await render(mock.control.contributions[0]);
  assert.equal(restPaths().some(path => path.startsWith('/usage/')), false, 'without the companion the footer does not ask for limits');
  assert.deepEqual(gauge(), ['true', 'Limits', 'Subscription limits', 'Gauge', 0, '']);
  await act(async () => root.unmount()); root = null; mock.queryClient.clear(); mock.calls.length = 0;
  mock.control.backendMissing = false;
  const payload = (codexLeft, claudeLeft) => ({ generated_at: now, providers: [served(verdictProvider(now, { left: codexLeft })),
    served(verdictProvider(now, { provider: 'anthropic', label: 'Anthropic', plans: ['pro', 'max_5x'], left: claudeLeft }))] });
  const reads = () => restPaths().filter(path => path.startsWith('/usage/limits?'));
  const pagePools = () => $$('.su-provider-limits').map(node => [node.dataset.provider, node.querySelector('.su-pool')?.textContent]);
  const footerPools = () => footerItems().map(item => [item.provider, item.value]);
  const initial = [['openai-codex', '60'], ['anthropic', '50']];
  mock.control.usageLimits = payload(60, 50);
  await render(mock.control.contributions[0], limitsPage());
  assert.deepEqual(reads(), ['/usage/limits?hours=168'], 'mounting both consumers makes one shared request');
  assert.deepEqual([pagePools(), footerPools()], [initial, initial]);
  mock.control.usageLimits = payload(42, 37);
  await slide(await lookbackSlider(), 1);
  assert.deepEqual(reads(), ['/usage/limits?hours=168', '/usage/limits?hours=360'], 'changing the page to a 15-day average makes one shared wider request');
  const updated = [['openai-codex', '42'], ['anthropic', '37']];
  assert.deepEqual([pagePools(), footerPools()], [updated, updated], 'both consumers follow the live preference change');
  mock.control.usageLimits = undefined;
  await act(async () => root.unmount()); root = null; mock.queryClient.clear();
  mock.control.limitsScenario = 'logged-out';
  await render(mock.control.contributions[0]);
  assert.deepEqual(footerItems().map(item => item.provider), ['openai-codex'], 'logged-out Anthropic is left out');
});

test('the lookback slider moves between stops, changes the drain rate and widens the history request', async () => {
  const now = Date.now() / 1000;
  const history = [[-10 * H + 30, 90], [-2 * H + 30, 82], [-H + 30, 78], [-30, 74]].map(([offset, value]) => ({ t: now + offset, account: 'a', window: 'weekly', remaining_percent: value, resets_at: now + 5 * D }));
  mock.control.usageLimits = { generated_at: now, sampler: null, providers: [{ provider: 'openai-codex', label: 'OpenAI Codex', history: mock.limitSeries(history),
    accounts: [{ id: 'a', label: 'a', priority: 0, plan: 'prolite', fetched_at: now - 60, windows: [{ key: 'weekly', label: 'Weekly', window_seconds: 604800, remaining_percent: 74, resets_at: now + 5 * D }] }] }] };
  mock.ctx.storage.set('usage-preferences', { lookback: 2 });
  plugin.register(mock.ctx); await render(limitsPage());
  const slider = await lookbackSlider();
  assert.deepEqual([slider.min, slider.max, slider.step, slider.value, slider.getAttribute('aria-valuetext'), slider.style.getPropertyValue('--su-share')], ['0', '9', '1', '8', '2h', String(8 / 9)]);
  assert.equal($('.su-measure[data-kind="average"]').textContent.split(' · ')[1], '~4.0 units / h', 'a Pro 100 account: one percent is one plan unit');
  assert.equal(document.querySelectorAll('.su-coverage').length, 0, 'the headline never carries a coverage note');
  assert.match($('.su-measure[data-kind="empty"]').textContent, /^Empty in 18h \d+m · /, '74 points at about 4 per hour');
  assert.equal($('.su-measure[data-kind="average"]').textContent, 'Average over 2h · ~4.0 units / h');
  const trend = () => {
    const plot = $('.su-pooled .su-plot'), path = $('.su-pooled .su-trend').getAttribute('d'), [x0, y0, x1, y1] = path.match(/-?\d+(\.\d+)?/g).map(Number);
    const start = Number(plot.dataset.start), end = Number(plot.dataset.end), cap = Number(plot.dataset.cap), at = xv => start + xv / 1000 * (end - start), value = yv => (100 - yv) / 100 * cap;
    return { hours: (at(x1) - at(x0)) / H, toNow: Math.abs(at(x1) - now), left: value(y1), rate: (value(y0) - value(y1)) / ((at(x1) - at(x0)) / H) };
  };
  let line = trend();
  assert.ok(Math.abs(line.hours - 2) < 0.02 && line.toNow < 60 && Math.abs(line.left - 74) < 0.2 && Math.abs(line.rate - 4.03) < 0.05, `the 2h trendline rises ~4 units/h back from 74 units at Now (${JSON.stringify(line)})`);
  await slide(slider, 6);
  assert.deepEqual([$('.su-lookback input[type=range]').getAttribute('aria-valuetext'), $('.su-lookback-value').textContent, document.querySelectorAll('.su-coverage').length], ['12h', '12h', 0], 'the slider shows the chosen 12h while the label names the 10h it covers');
  const averaged = $('.su-measure[data-kind="average"]');
  assert.deepEqual([averaged.textContent, averaged.getAttribute('aria-label'), averaged.dataset.seconds], ['Average over 10h · ~1.6 units / h', 'Average over 10h · ~1.6 units / h (all the data in the last 12h)', String(10 * H - 60)]);
  assert.equal(mock.ctx.storage.get('usage-preferences').lookback, 12);
  line = trend();
  assert.ok(Math.abs(line.hours - (10 - 1 / 60)) < 0.02 && line.toNow < 60 && Math.abs(line.left - 74) < 0.2 && Math.abs(line.rate - 16 / (10 - 1 / 60)) < 0.05, `the trendline follows the lookback over the ten covered hours (${JSON.stringify(line)})`);
  assert.equal(restPaths().at(-1), '/usage/limits?hours=168');
  await slide(await lookbackSlider(), 1);
  assert.equal($('.su-lookback input[type=range]').getAttribute('aria-valuetext'), '15d');
  assert.equal(restPaths().at(-1), '/usage/limits?hours=360', 'a lookback beyond a week asks for that much history');
  await slide(await lookbackSlider(), 9);
  assert.equal(mock.ctx.storage.get('usage-preferences').lookback, 1, 'the rightmost stop is the shortest lookback');
  await slide(await lookbackSlider(), 0);
  assert.equal(mock.ctx.storage.get('usage-preferences').lookback, 720, 'the leftmost stop is the longest lookback');
});

test('a fold and a new projection reuse the pooled history path until the drawn range changes', async t => {
  const { run } = fakeFrames(t, () => false);
  const now = Date.parse('2026-10-28T15:00:00+01:00') / 1000;
  t.mock.method(Date, 'now', () => now * 1000);
  const history = [[-8 * D, 90], [-3.5 * D, 20], [-D, 95], [-6 * H, 80], [0, 65]].map(([offset, remaining_percent]) => ({ t: now + offset, account: 'a', window: 'weekly', remaining_percent }));
  mock.control.usageLimits = { providers: [{ ...codex, accounts: [account('a', 0, 65, now + 5 * D, 7 * D, now)], history: mock.limitSeries(history) }] };
  // Only the step 3.5 days ago has x=250 on the 7d + 7d plot. Count its formatting, not DOM writes (React skips equal strings).
  const fixed = t.mock.method(Number.prototype, 'toFixed');
  const stepCount = () => fixed.mock.calls.filter(call => call.this === 250 && call.arguments[0] === 2).length;
  const sort = Array.prototype.sort, firstReadings = [];
  t.after(() => { Array.prototype.sort = sort; });
  Array.prototype.sort = function (...args) {
    const rows = sort.apply(this, args);
    if (rows.length === history.length && rows[0]?.account === 'a' && Number.isFinite(rows[0].units)) firstReadings.push(rows[0]);
    return rows;
  };
  plugin.register(mock.ctx); await render(limitsPage());
  assert.ok(firstReadings.length > 0);
  assert.equal(firstReadings.length, new Set(firstReadings).size, 'the pooled line and past resets must not re-sort the same readings');
  const path = kind => $(`.su-line.su-${kind}`).getAttribute('d');
  const past = path('past'), projected = path('projected');
  assert.match(past, /^M0\.00,10\.00 H250\.00 V80\.00 H428\.57 V5\.00 .* H500\.00$/);
  assert.ok(stepCount() > 0);
  fixed.mock.resetCalls();
  await click($('.su-disclosure'));
  await slide(await lookbackSlider(), usage.lookbackPosition(24));
  assert.notEqual(path('projected'), projected);
  assert.equal(path('past'), past);
  assert.equal(stepCount(), 0, 'neither action reformatted the past step');
  await click($('.su-axis-range[data-side=future] [data-direction=left]'));
  assert.equal(path('past'), past, 'shrinking the horizon holds the wider drawing during the glide');
  await run(1000); await run(1300);
  assert.match(path('past'), / H875\.00$/, 'Now moves to seven eighths of the shorter plot');
});

test('unfold arrows beside each end of the x axis set four page-wide ranges that survive a remount', async () => {
  mock.ctx.storage.set('usage-preferences', { horizon: 30 });
  plugin.register(mock.ctx); await render(limitsPage());
  const chart = () => $('.su-pooled'), group = side => chart().querySelector(`.su-axis-range[data-side=${side}]`);
  const arrows = side => [...group(side).querySelectorAll('button')].map(node => `${node.dataset.direction}:${node.getAttribute('aria-label')}:${node.disabled}`);
  const days = () => { const node = chart().querySelector('.su-plot'); return Math.round((Number(node.dataset.end) - Number(node.dataset.start)) / D * 1000) / 1000; };
  const stored = () => mock.ctx.storage.get('usage-preferences').range;
  assert.deepEqual([group('past').getAttribute('role'), group('past').getAttribute('aria-label'), group('future').getAttribute('aria-label')], ['group', 'Past shown: 7d', 'Projection: 7d']);
  for (const side of ['past', 'future']) assert.equal(group(side).querySelector('.su-axis-crease')?.getAttribute('aria-hidden'), 'true', `${side} crease is decorative`);
  assert.deepEqual([arrows('past'), arrows('future')], [['left:Show 30d before Now:false', 'right:Show 1d before Now:false'], ['left:Project 1d ahead:false', 'right:Project 30d ahead:false']]);
  assert.deepEqual([chart().dataset.past, chart().dataset.future, days()], ['168', '168', 14]);
  assert.equal(restPaths().at(-1), '/usage/limits?hours=168');
  await click(group('past').querySelector('[data-direction=right]'));
  assert.deepEqual([arrows('past'), days()], [['left:Show 7d before Now:false', 'right:Shortest past shown:true'], 8], 'one day back, the first weekly stop');
  await click(group('past').querySelector('[data-direction=left]'));
  await click(group('past').querySelector('[data-direction=left]'));
  assert.deepEqual([arrows('past'), days()], [['left:Longest past shown:true', 'right:Show 7d before Now:false'], 37], 'thirty days back, the last weekly stop');
  assert.equal(restPaths().at(-1), '/usage/limits?hours=720', 'thirty days of past need 720 hours of history');
  await click(group('future').querySelector('[data-direction=left]'));
  assert.deepEqual([arrows('future'), days()], [['left:Shortest projection shown:true', 'right:Project 7d ahead:false'], 31]);
  assert.deepEqual(stored(), { weekly: { past: 720, future: 24 }, session: { past: 5, future: 24 } });
  await click(button('5-hour'));
  assert.deepEqual([chart().dataset.past, chart().dataset.future, group('past').getAttribute('aria-label'), group('future').getAttribute('aria-label'), days()], ['5', '24', 'Past shown: 5h', 'Projection: 1d', 1.208]);
  assert.deepEqual([arrows('past'), arrows('future')], [['left:Show 1d before Now:false', 'right:Shortest past shown:true'], ['left:Project 5h ahead:false', 'right:Project 7d ahead:false']]);
  await click(group('future').querySelector('[data-direction=right]'));
  await click(group('past').querySelector('[data-direction=left]'));
  assert.deepEqual([chart().dataset.past, chart().dataset.future, days()], ['24', '168', 8]);
  assert.deepEqual(stored(), { weekly: { past: 720, future: 24 }, session: { past: 24, future: 168 } });
  await act(async () => root.unmount()); root = null; mock.queryClient.clear();
  await render(limitsPage());
  assert.deepEqual([chart().dataset.window, chart().dataset.past, chart().dataset.future], ['five_hour', '24', '168']);
  await click(button('Weekly'));
  assert.deepEqual([chart().dataset.past, chart().dataset.future], ['720', '24']);
});

test('Limits zooms both axes together and reverses from the visible capacity without restarting at either endpoint', async t => {
  let reduce = false;
  const { frames, run } = fakeFrames(t, () => reduce), now = 1_800_000_000;
  t.mock.method(Date, 'now', () => now * 1000);
  const data = served(verdictProvider(now));
  for (const series of data.history) {
    series.t.unshift(now - 4 * D); series.remaining_percent.unshift(series.remaining_percent[0]); series.resets_at.unshift(series.resets_at[0]);
  }
  data.history.push({ account: 'former', plan: 'prolite', window: 'weekly', t: [now - 3 * D], remaining_percent: [50], ended_at: now - 2 * D });
  mock.control.usageLimits = { generated_at: now, providers: [data] };
  plugin.register(mock.ctx); await render(limitsPage());
  const step = direction => click($(`.su-axis-range[data-side=past] [data-direction=${direction}]`));
  const grid = $('.su-limits-grid'), plot = grid.querySelector('.su-plot'), svg = plot.querySelector(':scope > svg');
  const shown = () => {
    const [, top, width, height] = svg.getAttribute('viewBox').split(' ').map(Number);
    assert.ok(Math.abs(top + height - 100) < 0.001, 'zero stays at the bottom');
    return [width, Math.round(height * Number(plot.dataset.cap) / 100)];
  };
  assert.deepEqual(shown(), [1000, 220]);
  await step('right'); await run(100); await run(170);
  const [width, cap] = shown();
  assert.ok(width < 1000 && cap > 120 && cap < 220, `both axes move: ${width} / ${cap}`);
  await step('left');
  assert.equal(shown()[1], cap, 'reversing starts from the frame on screen');
  await run(200); await run(450);
  assert.deepEqual(shown(), [1000, 220]);
  await step('right'); await run(500); await run(750);
  assert.deepEqual(shown(), [1000, 120]);
  assert.equal(frames.size, 0, 'settling the smaller drawing starts no second zoom');
  reduce = true; await step('left');
  assert.deepEqual(shown(), [1000, 220]);
  assert.equal(frames.size, 0);
});

test('a range change glides through the viewBox and translates, then settles; polls, window switches and reduced motion do not glide', async t => {
  let reduce = false;
  const { frames, run } = fakeFrames(t, () => reduce);
  let wall = Date.parse('2026-10-28T15:00:00+01:00');
  t.mock.method(Date, 'now', () => wall);
  plugin.register(mock.ctx); await render(limitsPage());
  const grid = () => $('.su-limits-grid'), viewBox = () => grid().querySelector('.su-plot > svg').getAttribute('viewBox');
  const translated = () => $$('.su-limits-grid .su-xaxis > span, .su-limits-grid .su-marks > *, .su-limits-grid .su-now').filter(node => node.style.translate !== '').length;
  assert.deepEqual([grid().dataset.gliding, viewBox()], [undefined, '0 0 1000 100'], 'nothing glides on the first render');
  const spans = () => $$('.su-limits-grid .su-measure-span').map(node => `${node.style.left}|${node.style.width}`).join(), sevenDays = spans();
  // The glide and React map positions separately, so even identical geometry can differ by rounding.
  const near = (a, b) => { const x = a.split(/[|,]/).map(parseFloat), y = b.split(/[|,]/).map(parseFloat); return x.length === y.length && x.every((value, index) => Math.abs(value - y[index]) < 1e-9); };
  await click($('.su-axis-range[data-side=future] [data-direction=right]'));
  assert.deepEqual($$('.su-limits-grid').map(node => node.dataset.gliding), ['true', 'true'], 'both charts glide, since the range is page-wide');
  assert.equal(viewBox(), `0.000 0 ${(14 / 37 * 1000).toFixed(3)} 100`);
  assert.ok(translated() > 0, 'marks, the Now line and axis labels carry a translate');
  const gliding = spans();
  await run(1000); await run(1110);
  const middle = Number(viewBox().split(' ')[2]);
  assert.ok(middle > 14 / 37 * 1000 && middle < 1000, `half way the window is between the ranges (${viewBox()})`);
  await run(1300);
  assert.deepEqual([grid().dataset.gliding, viewBox(), translated(), frames.size], [undefined, '0 0 1000 100', 0, 0], 'settled: the React viewBox is back and every translate is cleared');
  const settled = spans();
  assert.ok(settled !== gliding && settled.split(',').every(item => /^[\d.]+%\|[\d.]+%$/.test(item)), `measurement spans moved (${gliding}) and settled on React's percentages (${settled})`);
  const plotEnd = () => $('.su-pooled .su-plot').dataset.end, ends = [];
  const observer = new window.MutationObserver(records => records.forEach(() => ends.push(plotEnd())));
  observer.observe($('.su-pooled .su-plot'), { attributes: true, attributeFilter: ['data-end'] });
  await click($('.su-axis-range[data-side=future] [data-direction=left]'));
  const gridline = () => grid().querySelector('.su-plot > svg > line.su-grid');
  assert.deepEqual([grid().dataset.gliding, viewBox(), gridline().getAttribute('x2'), near(spans(), settled), ends.length], ['true', '0.000 0 1000.000 100', '1000.000', true, 0], 'the click keeps the wide drawing');
  const endpoints = [];
  const watch = new window.MutationObserver(records => endpoints.push(...records));
  watch.observe(gridline(), { attributes: true, attributeFilter: ['x1', 'x2'] });
  await run(1500); await run(1610);
  watch.disconnect();
  assert.equal(endpoints.length, 0, 'zooming inside the drawing does not rewrite stationary gridlines');
  const zoom = Number(viewBox().split(' ')[2]);
  assert.ok(zoom < 1000 && zoom > 14 / 37 * 1000 && ends.length === 0, `half way it zooms inside the same drawing (${viewBox()})`);
  await run(1800);
  assert.deepEqual([grid().dataset.gliding, viewBox(), translated(), gridline().getAttribute('x2'), spans(), ends.length], [undefined, '0 0 1000 100', 0, '1000', sevenDays, 1], 'the 7-day range is drawn once, at the end, with React\'s spans');
  ends.length = 0;
  await click($('.su-axis-range[data-side=future] [data-direction=right]'));
  assert.equal(ends.length, 1);
  await run(1900); await run(2200);
  assert.deepEqual([ends.length, spans(), grid().dataset.gliding], [1, settled, undefined]);
  observer.disconnect();
  await click($('.su-axis-range[data-side=future] [data-direction=left]'));
  await run(3000); await run(3050);
  const shown = viewBox();
  await click($('.su-axis-range[data-side=past] [data-direction=right]'));
  assert.equal(grid().dataset.gliding, 'true');
  assert.equal(frames.size, $$('.su-limits-grid[data-gliding]').length, 'the interrupted glides cancelled the frames they had requested after their last step; only the new ones are pending');
  await run(4000); await run(4300);
  const plot = $('.su-pooled .su-plot');
  assert.deepEqual([grid().dataset.gliding, viewBox(), translated(), gridline().getAttribute('x1'), gridline().getAttribute('x2'), (Number(plot.dataset.end) - Number(plot.dataset.start)) / D],
    [undefined, '0 0 1000 100', 0, '0', '1000', 8], `the interrupted glide (at ${shown}) settles on one day back and seven ahead`);
  const before = Number($('.su-pooled .su-plot').dataset.start);
  wall += H * 1000;
  await act(async () => { await mock.queryClient.refetchQueries(); }); await tick();
  const moved = Number($('.su-pooled .su-plot').dataset.start) - before;
  assert.deepEqual([moved, grid().dataset.gliding, viewBox()], [H, undefined, '0 0 1000 100'], 'the poll moves the axis one hour without gliding');
  // A window switch changes the series, so there is no shared drawing to glide through.
  await click(button('5-hour'));
  assert.deepEqual([grid().dataset.gliding, viewBox()], [undefined, '0 0 1000 100']);
  reduce = true;
  await click($('.su-axis-range[data-side=future] [data-direction=right]'));
  assert.deepEqual([grid().dataset.gliding, viewBox(), grid().closest('.su-pooled').dataset.future], [undefined, '0 0 1000 100', '168']);
});

test('the averaging period is measured left of Now and cut at the plot edge without a left arrowhead', async () => {
  plugin.register(mock.ctx); await render(limitsPage());
  const shape = () => {
    const span = $('.su-measure[data-kind="average"] .su-measure-span');
    return { cap: span.dataset.startCap, startArrows: span.querySelectorAll('[data-end="start"]').length, endArrows: span.querySelectorAll('.su-arrow[data-end="end"]').length,
      endTicks: span.querySelectorAll('.su-measure-tick[data-end="end"]').length, left: parseFloat(span.style.left), right: parseFloat(span.style.left) + parseFloat(span.style.width) };
  };
  const nowPct = () => parseFloat($('.su-now').style.left);
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  let geometry = shape();
  assert.deepEqual([geometry.cap, geometry.startArrows, geometry.endArrows, geometry.endTicks], ['true', 2, 1, 1], 'inside the plot both ends get an arrowhead and a tick');
  assert.ok(near(geometry.left, 156 / 336 * 100) && near(geometry.right, nowPct()), `12h spans its lookback up to Now (${JSON.stringify(geometry)})`);
  const label = $('.su-measure[data-kind="average"] .su-measure-label');
  assert.deepEqual([label.dataset.side, Number(label.dataset.low), near(Number(label.dataset.high), nowPct())], ['left', 0, true], 'the averaging label stays left of Now');
  await slide(await lookbackSlider(), 1);
  geometry = shape();
  assert.deepEqual([geometry.cap, geometry.startArrows, geometry.endArrows, geometry.left, near(geometry.right, nowPct())], ['false', 0, 1, 0, true], '15d reaches past the plot: cut at the edge, no left arrowhead or tick');
  assert.match($('.su-measure[data-kind="average"]').textContent, /^Average over 10d · (~\d+(\.\d)? units \/ h|no drain data)$/, 'ten days of history: the span and label cover those, still past the plot edge');
  await click($('.su-axis-range[data-side=past] [data-direction=right]'));
  assert.equal(shape().cap, 'false', 'one day of past still starts after 15 days back');
  await slide(await lookbackSlider(), 6);
  geometry = shape();
  assert.ok(geometry.cap === 'true' && near(geometry.left, (24 - 12) / 192 * 100), '12h sits inside one day of past too');
});

test('stale, failing and unread accounts keep the normal view', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = { generated_at: now, sampler: null, providers: [{ provider: 'anthropic', label: 'Anthropic', auth: 'ok', history: [], accounts: [
    { id: 'acct-b1', label: 'claude-max', priority: 1, plan: 'max', fetched_at: now - 3 * H, stale: true, error: null, windows: [{ key: 'weekly', label: 'Weekly', window_seconds: 604800, remaining_percent: 39, resets_at: now + D }] },
    { id: 'acct-b2', label: 'claude-team', priority: 2, fetched_at: null, stale: false, error: 'http_401', windows: [{ key: 'weekly', label: 'Weekly', window_seconds: 604800, remaining_percent: null, resets_at: null }] }] }] };
  plugin.register(mock.ctx); await render(limitsPage());
  assert.equal($('.su-disclosure').getAttribute('aria-label'), 'Accounts (2)');
  await click($('.su-disclosure'));
  assert.deepEqual([$('.su-pool').textContent, $('.su-capacity').textContent], ['—', 'capacity unknown']);
  assert.deepEqual([$('.su-account[data-account="acct-b1"] .su-badge[data-badge=plan]').textContent, $('.su-account[data-account="acct-b1"] .su-assumed').textContent], ['maxunknown', 'capacity unknown, not counted*']);
  assert.match($('.su-assumption').textContent, /^\* Capacity unknown for claude-max \(max\), claude-team \(no plan reported\): not counted in the pool\.$/);
  assert.equal($('.su-verdict').dataset.status, 'unknown', 'a stale pool without drain data gets no verdict');
  assert.match($('.su-chart-notes').textContent, /1 account without a reading left out of the pool/);
  // Assert scalar values: a failed JSDOM node comparison can diff the entire DOM.
  assert.match($('.su-measure[data-kind="average"]')?.textContent ?? '', /· no drain data$/, 'the averaging label says there is no drain data');
  assert.equal($('.su-measure[data-kind="empty"]') === null, true, 'a flat projection never empties');
  const unknown = $('.su-account[data-account="acct-b2"]');
  assert.equal(unknown.querySelector('.su-window-value').textContent, '—', 'unknown stays a dash, never 0%');
  assert.equal(unknown.querySelector('.su-bar-fill') === null, true);
  assert.deepEqual([unknown.querySelector('.su-status').textContent, unknown.querySelector('.su-auth-action')?.textContent], ['401 Unauthorized', 'Refresh auth'], 'a rejected login can be renewed before its first reading');
  assert.equal($('.su-account[data-account="acct-b1"] .su-badge[data-tone=warn]').textContent, 'Stale');
});

test('a pool with no account readings shows a dash instead of 0%', async () => {
  mock.control.usageLimits = { generated_at: 1, sampler: null, providers: [{ provider: 'anthropic', label: 'Anthropic', history: [], accounts: [
    { id: 'x', label: 'x', priority: 1, fetched_at: null, stale: false, error: 'timeout', windows: [{ key: 'weekly', label: 'Weekly', window_seconds: 604800, remaining_percent: null, resets_at: null }] }] }] };
  plugin.register(mock.ctx); await render(limitsPage());
  assert.deepEqual([$('.su-pool').textContent, $('.su-capacity').textContent], ['—', 'no account readings yet']);
  await click($('.su-disclosure'));
  assert.equal($('.su-window-value').textContent, '—');
});

test('the Limits page reports a missing backend and an empty sampler', async () => {
  mock.control.usageError = 'fixture limits unavailable';
  plugin.register(mock.ctx); await render(limitsPage());
  assert.equal($('.su-state[role=alert]').textContent, 'Limits unavailable: fixture limits unavailable Retry');
  mock.control.usageError = null; mock.control.usageLimits = { generated_at: 1, sampler: null, providers: [] };
  await click(button('Retry'));
  assert.equal($('.su-state').textContent, 'No subscription limits recorded yet.');
  assert.equal($('.su-footnote').textContent, 'The limits sampler has not reported yet.');
});

const redeemPool = (now, accounts) => ({ generated_at: now, sampler: null, providers: [{ provider: 'openai-codex', label: 'OpenAI Codex', auth: 'ok', history: [], accounts: accounts.map(({ id, plan = 'prolite', left, five = null, credits = 2 }) => ({
  id, label: id, priority: 0, plan, fetched_at: now - 60, stale: false, error: null, banked_resets: credits,
  banked_credits: { fetched_at: now - 60, applicable_count: 0, credits: Array.from({ length: credits }, (_, index) => ({ status: 'available', granted_at: now - 7 * D, expires_at: now + (index + 1) * D })) },
  windows: [...(five === null ? [] : [{ key: 'five_hour', label: '5-hour', window_seconds: 18000, remaining_percent: five, resets_at: now + H }]), { key: 'weekly', label: 'Weekly', window_seconds: 604800, remaining_percent: left, resets_at: now + 3 * D }] })) }] });
const openCodexAccounts = async () => { plugin.register(mock.ctx); await render(limitsPage()); await click($('.su-disclosure')); };
const dialog = () => $('[role=dialog]');

test('one status badge names the failing HTTP status and code, and a Codex 401 offers Refresh auth, which renews then rereads', async () => {
  const now = Date.now() / 1000;
  const pool = redeemPool(now, [{ id: 'expired', left: 0 }, { id: 'offline', left: 40 }, { id: 'fine', left: 60 }]);
  Object.assign(pool.providers[0].accounts[0], { label: 'Team', error: 'http_401:token_expired', stale: true, fetched_at: now - 2 * D });
  pool.providers[0].accounts[1].error = 'refresh_failed';
  mock.control.usageLimits = pool;
  let release;
  const gate = new Promise(resolve => { release = resolve; }), bodies = [];
  mock.control.authRefreshResult = async body => {
    bodies.push(body); await gate;
    const healed = structuredClone(pool);
    Object.assign(healed.providers[0].accounts[0], { error: null, stale: false, fetched_at: Date.now() / 1000 });
    mock.control.usageLimits = healed;
    return { status: 'refreshed', profile: 'default' };
  };
  await openCodexAccounts();
  const card = id => $(`.su-account[data-account="${id}"]`);
  const status = id => card(id).querySelector('.su-status')?.textContent ?? null;
  assert.deepEqual(['expired', 'offline', 'fine'].map(status), ['401 Unauthorized · token_expired', 'refresh_failed', null]);
  assert.equal($$('.su-badge').some(node => node.textContent === 'Error'), false);
  assert.deepEqual(['expired', 'fine'].map(id => card(id).querySelector('.su-account-side .su-muted').dataset.stale), ['true', 'false'], 'a stale read time is marked for its orange colour');
  // Badges stay in the left group and the action in the right one, whatever wraps.
  const refresh = card('expired').querySelector('.su-auth-action');
  assert.deepEqual([refresh.textContent, refresh.querySelector('svg')?.dataset.icon, !!refresh.closest('.su-account-side'), !!card('expired').querySelector('.su-account-tags .su-status')], ['Refresh auth', 'RotateClockwiseKey', true, true]);
  assert.match(tipText(refresh), /^hermes auth refresh openai-codex expired$/, 'the command names the row by id: labels can repeat or be generated');
  assert.deepEqual(['offline', 'fine'].map(id => card(id).querySelector('.su-auth-action')), [null, null], 'only a rejected login offers the renewal');
  await click(refresh);
  assert.deepEqual([refresh.disabled, refresh.getAttribute('aria-busy'), !!refresh.querySelector('.su-spinner')], [true, 'true', true]);
  await click($('.su-disclosure')); await click($('.su-disclosure'));
  const remounted = card('expired').querySelector('.su-auth-action');
  assert.deepEqual([remounted.disabled, !!remounted.querySelector('.su-spinner')], [true, true], 'folding the accounts away and back keeps the renewal under way');
  await click(remounted);
  assert.deepEqual(bodies, [{ provider: 'openai-codex', account: 'expired' }], 'a click during the renewal sends nothing more');
  assert.equal(mock.calls.find(call => call[0] === 'rest' && call[1] === '/usage/limits/auth-refresh')[2].timeoutMs, 120_000, 'the renewal waits for the sampler pass beyond the 30 s default');
  release(); await tick(); await tick();
  assert.deepEqual([status('expired'), card('expired').querySelector('.su-auth-action'), card('expired').querySelector('.su-account-side .su-muted').dataset.stale], [null, null, 'false'], 'a 200 reading removes the badge');
});

test('an expired or rejected login offers Refresh auth for every provider', async () => {
  const now = Date.now() / 1000;
  const pool = redeemPool(now, []);
  const account = (id, error) => ({ ...redeemPool(now, [{ id, left: 40, credits: 0 }]).providers[0].accounts[0], error });
  pool.providers = [
    { ...pool.providers[0], provider: 'anthropic', label: 'Anthropic', accounts: [account('claude-code', 'token_expired'), account('a00001', 'http_401'), account('a00002', 'http_429')] },
    { ...pool.providers[0], provider: 'xai-oauth', label: 'xAI Grok', accounts: [account('x00001', 'token_expired'), account('x00002', 'refresh_failed')] }
  ];
  mock.control.usageLimits = pool;
  plugin.register(mock.ctx); await render(limitsPage());
  for (const disclosure of [...$$('.su-disclosure')]) await click(disclosure);
  const action = id => $(`.su-account[data-account="${id}"] .su-auth-action`);
  assert.deepEqual(['claude-code', 'a00001', 'a00002', 'x00001', 'x00002'].map(id => action(id)?.textContent ?? null), ['Refresh auth', 'Refresh auth', null, 'Refresh auth', null]);
  assert.deepEqual($$('.su-auth-action').filter(node => node.textContent === 'Sign in again').map(node => node.closest('.su-account').dataset.account), ['claude-code'], 'the other providers have no login of their own CLI to renew');
  assert.deepEqual(['claude-code', 'a00001', 'x00001'].map(id => tipText(action(id))),
    ['Have Claude Code renew its own login', 'hermes auth refresh anthropic a00001', 'hermes auth refresh xai-oauth x00001'], 'no hermes command names Claude Code\'s own login');
  const bodies = [];
  mock.control.authRefreshResult = async body => { bodies.push(body); return { status: 'refreshed', profile: 'default' }; };
  for (const id of ['claude-code', 'x00001']) await click(action(id));
  assert.deepEqual(bodies, [{ provider: 'anthropic', account: 'claude-code' }, { provider: 'xai-oauth', account: 'x00001' }]);
});

// Plays Hermes's sign-in: each poll answers with the next queued state, and waits when none is left.
function playSignIn() {
  const requests = [], states = [], waiting = [];
  const push = state => { const next = { status: 'pending', auth_url: null, message: null, error: null, ...state }; if (waiting.length) waiting.shift()(next); else states.push(next); };
  mock.control.signIn = (path, options) => {
    const method = options?.method ?? 'GET';
    requests.push([method, path, options?.body]);
    if (method === 'GET') return states.length ? states.shift() : new Promise(resolve => waiting.push(resolve));
    return method === 'POST' && path === '/usage/limits/sign-in' ? { session: 's1', provider: 'claude-plugin', profile: 'default' } : { ok: true };
  };
  return { requests, push, sent: method => requests.filter(([name]) => name === method).map(([, path, body]) => body ? [path, body] : path) };
}
const PAGE = 'https://claude.ai/oauth/authorize?x';
const setInput = async (node, value) => { await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new window.Event('input', { bubbles: true })); }); };
const settle = async check => { for (let n = 0; n < 100 && !check(); n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); assert.equal(check(), true); };
const openClaudeSignIn = async (error = 'token_expired') => {
  const pool = resetsPool(Date.now() / 1000, { grants: [] });
  pool.providers[0].accounts[0].error = error;
  mock.control.usageLimits = pool;
  plugin.register(mock.ctx); await render(limitsPage()); await click($('.su-disclosure'));
  const button = $$('.su-auth-action').find(node => node.textContent === 'Sign in again');
  return { pool, button };
};

test('Claude Code can be signed in again from its card: the page opens, a refused code can be retried, and the limits are read again', async () => {
  const flow = playSignIn(), { pool, button: signIn } = await openClaudeSignIn();
  assert.equal(tipText(signIn), 'claude auth login');
  await click(signIn);
  assert.match(dialog().textContent, /Starting Claude Code/);
  flow.push({ auth_url: PAGE });
  await settle(() => !!dialog().querySelector('input'));
  assert.deepEqual(mock.calls.filter(call => call[0] === 'external').map(call => call[1]), [PAGE], 'the page opens once by itself');
  await setInput(dialog().querySelector('input'), ' wrong#code ');
  await click(button('Sign in'));
  assert.equal(button('Signing in…').disabled, true);
  await settle(() => flow.sent('GET').length === 2);
  flow.push({ auth_url: PAGE, message: 'Invalid code' });
  await settle(() => dialog().querySelector('[role=alert]')?.textContent === 'Invalid code');
  assert.equal(button('Sign in').disabled, false, 'a refused code can be corrected');
  const healed = structuredClone(pool); healed.providers[0].accounts[0].error = null;
  mock.control.usageLimits = healed;
  await settle(() => flow.sent('GET').length === 3);
  flow.push({ status: 'approved' });
  await settle(() => dialog() === null);
  await settle(() => $('.su-status') === null);
  assert.deepEqual(flow.sent('GET'), [1, 20, 20].map(wait => `/usage/limits/sign-in/claude-plugin/s1?wait=${wait}`));
  assert.deepEqual(flow.sent('POST'), ['/usage/limits/sign-in', ['/usage/limits/sign-in/claude-plugin/s1/code', { code: 'wrong#code' }]]);
  assert.deepEqual(flow.sent('DELETE'), [], 'a finished sign-in is not cancelled');
});

test('closing the Claude Code sign-in stops it on the host, also while it is still starting', async () => {
  const flow = playSignIn(), { button: signIn } = await openClaudeSignIn('http_401');
  await click(signIn); await click(button('Cancel'));
  await settle(() => flow.sent('DELETE').length === 1);
  const play = mock.control.signIn; let release;
  mock.control.signIn = async (path, options) => { if (options?.method === 'POST') await new Promise(resolve => { release = resolve; }); return play(path, options); };
  await click(signIn); await click(button('Cancel'));
  release();
  await settle(() => flow.sent('DELETE').length === 2);
  assert.deepEqual([dialog() === null, flow.sent('DELETE')], [true, ['/usage/limits/sign-in/s1', '/usage/limits/sign-in/s1']]);
});

test('a Claude Code sign-in that fails says why, never opens a page that is not https, and can be tried again', async () => {
  const flow = playSignIn(), { button: signIn } = await openClaudeSignIn();
  await click(signIn);
  flow.push({ auth_url: 'http://example.invalid/' }); flow.push({ status: 'error', error: 'Login expired' });
  await settle(() => dialog().querySelector('[role=alert]')?.textContent === 'Login expired');
  assert.equal(mock.calls.some(call => call[0] === 'external'), false);
  await click(button('Try again'));
  assert.equal(flow.sent('POST').length, 2);
  assert.equal(dialog().querySelector('[role=alert]') === null, true);
  await click(button('Cancel'));
});

test('a login Hermes retired offers its sign-in command instead of a renewal', async () => {
  const now = Date.now() / 1000;
  const pool = redeemPool(now, [{ id: 'dead', left: 10 }]);
  pool.providers[0].accounts[0].error = 'credential_dead:invalid_grant';
  mock.control.usageLimits = pool;
  await openCodexAccounts();
  const card = $('.su-account[data-account="dead"]'), copy = card.querySelector('.su-auth-action');
  assert.deepEqual([card.querySelector('.su-status').textContent, copy.textContent, tipText(copy)], ['credential_dead · invalid_grant', 'auth add', 'hermes auth add openai-codex']);
  await click(copy);
  assert.deepEqual([mock.calls.filter(call => call[0] === 'clipboard').map(call => call[1]), copy.textContent], [['hermes auth add openai-codex'], 'copied']);
  assert.equal(restPaths().includes('/usage/limits/auth-refresh'), false);
});

test('a refused reset keeps its button but locks it, naming that every bar is at 80% or more', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = redeemPool(now, [{ id: 'spare', plan: 'plus', left: 85, five: 92 }, { id: 'edge', left: 79.9 }]);
  await openCodexAccounts();
  const locked = $('.su-account[data-account="spare"] .su-redeem-use');
  assert.deepEqual([locked.dataset.state, locked.getAttribute('aria-disabled'), locked.querySelector('small').textContent, locked.querySelector('svg')?.dataset.icon], ['locked', 'true', 'all ≥80% left', 'TicketLocked']);
  assert.match(tipText(locked), /less than 80% left; every one here has 80% or more/);
  await click(locked);
  assert.equal(dialog() === null, true, 'a locked reset opens no confirmation');
  const usable = $('.su-account[data-account="edge"] .su-redeem-use');
  assert.deepEqual([usable.dataset.state, usable.getAttribute('aria-disabled'), usable.querySelector('small') === null, usable.querySelector('svg')?.dataset.icon], ['usable', null, true, 'Ticket']);
  assert.equal(restPaths().includes('/usage/limits/redeem'), false);
});

test('hovering or focusing a usable reset shows in green what it would give back on each account-wide bar', async () => {
  const now = Date.now() / 1000;
  const pool = redeemPool(now, [{ id: 'spare', plan: 'plus', left: 85, five: 92 }, { id: 'edge', plan: 'plus', left: 40, five: 70 }]);
  pool.providers[0].accounts[1].windows.push({ key: 'weekly:gpt', label: 'Weekly gpt', scope: 'model', window_seconds: 604800, remaining_percent: 10, resets_at: now + D });
  mock.control.usageLimits = pool;
  await openCodexAccounts();
  const gains = id => [...$$(`.su-account[data-account="${id}"] .su-window`)].map(row => `${row.dataset.window}=${row.querySelector('.su-bar-gain')?.dataset.gain ?? '-'}`).join();
  const pointer = async (node, type) => { await act(async () => node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, relatedTarget: document.body }))); await tick(); };
  const usable = $('.su-account[data-account="edge"] .su-redeem-use');
  assert.equal(gains('edge'), 'five_hour=-,weekly=-,weekly:gpt=-', 'nothing is shown before the button is pointed at');
  await pointer(usable, 'pointerover');
  assert.equal(gains('edge'), 'five_hour=30,weekly=60,weekly:gpt=-');
  assert.equal(gains('spare'), 'five_hour=-,weekly=-', 'only the hovered account previews');
  await pointer(usable, 'pointerout');
  assert.equal(gains('edge'), 'five_hour=-,weekly=-,weekly:gpt=-');
  await act(async () => usable.focus()); await tick();
  assert.equal(gains('edge'), 'five_hour=30,weekly=60,weekly:gpt=-', 'keyboard focus previews too');
  await act(async () => usable.blur()); await tick();
  await pointer($('.su-account[data-account="spare"] .su-redeem-use'), 'pointerover');
  assert.equal(gains('spare'), 'five_hour=-,weekly=-', 'a locked reset gives nothing back, so it previews nothing');
});

const resetsPool = (now, { week = 40, five = 70, fable = 30, share = 12, grants }) => ({ generated_at: now, sampler: null, providers: [{ provider: 'anthropic', label: 'Anthropic', auth: 'ok', history: [], accounts: [{
  id: 'claude-code', label: 'Claude Code', priority: 0, plan: 'default_claude_max_5x', fetched_at: now - 60, stale: false, error: null,
  reset_grants: { fetched_at: now - 60, weekly_share_used: share, grants },
  windows: [{ key: 'five_hour', label: 'Current session', window_seconds: 18000, remaining_percent: five, resets_at: now + H }, { key: 'weekly', label: 'Current week', window_seconds: 604800, remaining_percent: week, resets_at: now + 3 * D },
    { key: 'weekly:fable', label: 'Fable week', scope: 'model', model: 'fable', window_seconds: 604800, remaining_percent: fable, resets_at: now + 3 * D }] }] }] });
const resetGrant = (now, fields) => ({ id: 'grant_fable_1', kind: 'fable', resets_left: 1, ends_at: now + 6 * D, usable: true, reason: null, clears: [], ...fields });

test('each Anthropic limit reset gets a line and its own button, previewing on hover what it gives back', async t => {
  const wall = Date.parse('2026-10-28T15:00:00+01:00'), now = wall / 1000;
  t.mock.method(Date, 'now', () => wall);
  mock.control.usageLimits = resetsPool(now, { grants: [resetGrant(now, { ends_at: now + 6 * D - H / 2 }), resetGrant(now, { id: 'grant_session', kind: 'session', ends_at: now + 2 * H, usable: false, reason: 'needs_limit' }), resetGrant(now, { id: 'grant_gone', kind: 'weekly', ends_at: now - 60 })] });
  plugin.register(mock.ctx); await render(limitsPage()); await click($('.su-disclosure'));
  const lines = $$('.su-reset-line');
  assert.deepEqual(lines.map(line => `${line.dataset.reset}|${line.dataset.soon}`), ['session|true', 'fable|false'], 'soonest expiry first; an expired reset is not offered');
  assert.match(lines[1].querySelector('.su-reset-label').textContent, /^Fable reset · expires .+ in 5d 23h$/);
  const [locked, usable] = lines.map(line => line.querySelector('.su-redeem-use'));
  assert.deepEqual([locked.dataset.state, locked.getAttribute('aria-disabled'), usable.dataset.state, usable.querySelector('svg')?.dataset.icon], ['locked', 'true', 'usable', 'Ticket']);
  assert.deepEqual([locked.querySelector('svg')?.dataset.icon, locked.querySelector('small')?.textContent, locked.dataset.size], ['TicketLocked', 'at a limit only', undefined]);
  assert.match(locked.title || locked.dataset.sfTip, /only once you reach a limit it refills/);
  const gains = () => $$('.su-account .su-window').map(row => `${row.dataset.window}=${row.querySelector('.su-bar-gain')?.dataset.gain ?? '-'}`).join();
  const pointer = async (node, type) => { await act(async () => node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, relatedTarget: document.body }))); await tick(); };
  await pointer(usable, 'pointerover');
  assert.equal(gains(), 'five_hour=-,weekly=12,weekly:fable=70');
  await pointer(usable, 'pointerout');
  await pointer(locked, 'pointerover');
  assert.equal(gains(), 'five_hour=-,weekly=-,weekly:fable=-', 'a reset Anthropic would refuse previews nothing');
  await click(locked);
  assert.equal(dialog() === null, true);
});

test('using an Anthropic reset confirms the loss on the window it refills and posts that reset', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = resetsPool(now, { fable: 30, grants: [resetGrant(now)] });
  mock.control.redeemResult = { status: 'reset', resets_left: 0 };
  plugin.register(mock.ctx); await render(limitsPage()); await click($('.su-disclosure'));
  await click($('.su-reset-line .su-redeem-use'));
  assert.equal(dialog().getAttribute('aria-label'), 'Use one fable reset on Claude Code?');
  assert.deepEqual([dialog().querySelector('.su-redeem-lost').textContent, dialog().querySelector('.su-redeem-gain').textContent], ['30%of the fable week allowance lost · 30 units', '+70%']);
  await click([...dialog().querySelectorAll('button')].find(node => node.textContent === 'Cancel'));
  assert.deepEqual([dialog(), restPaths().includes('/usage/limits/redeem')], [null, false], 'Cancel closes the confirmation without posting');
  await click($('.su-reset-line .su-redeem-use'));
  await click([...dialog().querySelectorAll('button')].find(node => node.textContent === 'Use reset')); await tick();
  assert.deepEqual(mock.calls.filter(call => call[0] === 'rest' && call[1] === '/usage/limits/redeem').map(call => call[2].body), [{ provider: 'anthropic', account: 'claude-code', grant: 'grant_fable_1' }]);
  assert.equal(dialog() === null, true);
  mock.control.redeemResult = { status: 'not_limited', resets_left: 1 };
  await click($('.su-reset-line .su-redeem-use'));
  await click([...dialog().querySelectorAll('button')].find(node => node.textContent === 'Use reset')); await tick();
  assert.match(dialog().textContent, /only works once you reach a limit it refills\. It was not used\./);
  assert.deepEqual([usage.redeemFailure({ status: 'already_used' }, 'anthropic'), usage.redeemFailure({ status: 'signed_out' }, 'anthropic') !== null, usage.redeemFailure({ status: 'unknown' }, 'anthropic')],
    [null, true, 'Anthropic could not confirm the reset. Refresh to check whether it was used.']);
});

test('reset previews follow what each Anthropic reset kind clears', () => {
  const win = (key, remaining, extra = {}) => ({ key, remaining_percent: remaining, ...extra });
  const five = win('five_hour', 70), week = win('weekly', 40), fable = win('weekly:fable', 30, { scope: 'model', model: 'fable' }), opus = win('weekly:opus', 10, { scope: 'model', model: 'opus' });
  const gains = (grant, share = 12) => [five, week, fable, opus].map(item => usage.anthropicResetGain({ clears: [], ...grant }, item, share));
  assert.deepEqual(gains({ kind: 'session' }), [30, 0, 0, 0]);
  assert.deepEqual(gains({ kind: 'weekly' }), [0, 60, 0, 0]);
  assert.deepEqual(gains({ kind: 'full' }), [30, 60, 0, 0]);
  assert.deepEqual(gains({ kind: 'fable' }), [0, 12, 70, 0]);
  assert.deepEqual(gains({ kind: 'fable' }, null), [0, 0, 70, 0], 'without Fable\'s weekly share the weekly gain is not guessed');
  assert.deepEqual(gains({ kind: 'weekly', clears: ['seven_day_opus'] }), [0, 0, 0, 90], 'a reset naming what it clears refills exactly that');
  assert.deepEqual(usage.validResetGrants({ fetched_at: 1, weekly_share_used: 140, grants: [{ id: 'g1', kind: 'fable', resets_left: 1, ends_at: null }, { id: 'g2', kind: 'monthly', resets_left: 1 }, { id: 'Bad!', kind: 'fable', resets_left: 1 }, { id: 'g3', kind: 'session', resets_left: 0 }] }),
    { fetched_at: 1, weekly_share_used: 100, grants: [{ id: 'g1', kind: 'fable', resets_left: 1, ends_at: null, usable: false, reason: null, clears: [] }] });
  assert.equal(usage.validResetGrants(undefined), null);
});

test('using a reset confirms the weekly loss, posts the account and reloads the limits', async () => {
  const now = Date.now() / 1000;
  mock.control.usageLimits = redeemPool(now, [{ id: 'codex-pro', left: 59 }, { id: 'codex-team', plan: 'team', left: 0, five: 100, credits: 1 }]);
  await openCodexAccounts();
  await click($('.su-account[data-account="codex-pro"] .su-redeem-use'));
  assert.equal(dialog().getAttribute('aria-label'), 'Use one banked reset on codex-pro?');
  assert.deepEqual([dialog().querySelector('.su-redeem-lost').textContent, dialog().querySelector('.su-redeem-bar').getAttribute('aria-label'), dialog().querySelector('.su-redeem-lose').style.width, dialog().querySelector('.su-redeem-gain').textContent],
    ['59%of the weekly allowance lost · 59 units', '59% lost, 41% restored', '59%', '+41%']);
  assert.equal(dialog().querySelector('p:not(.su-redeem-lost)') === null, true, 'no description or explanation besides the loss');
  const confirm = [...dialog().querySelectorAll('button')].find(node => node.textContent === 'Use reset');
  assert.equal(confirm.dataset.destructive, 'true', 'a reset that loses weekly allowance confirms in the destructive style');
  const reads = () => restPaths().filter(path => path.startsWith('/usage/limits?')).length, before = reads();
  await click(confirm); await tick();
  assert.deepEqual(mock.calls.filter(call => call[0] === 'rest' && call[1] === '/usage/limits/redeem').map(call => call[2]), [{ method: 'POST', body: { provider: 'openai-codex', account: 'codex-pro' } }]);
  assert.equal(dialog() === null, true, 'the confirmation closes once the reset is used');
  assert.ok(reads() > before, 'the limits are read again to show the restored allowance');
  await click($('.su-account[data-account="codex-team"] .su-redeem-use'));
  assert.deepEqual([dialog().querySelector('.su-redeem-lost').textContent, dialog().querySelector('.su-redeem-lost b').dataset.zero, dialog().querySelector('.su-redeem-gain').textContent], ['0%of the weekly allowance lost', 'true', '+100%']);
  assert.equal([...dialog().querySelectorAll('button')].find(node => node.textContent === 'Use reset').dataset.destructive, 'false');
});
