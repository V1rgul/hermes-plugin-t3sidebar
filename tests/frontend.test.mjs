import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import babel from 'playwright/lib/transform/babelBundle';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import plugin, * as flow from '../desktop/plugin.js';
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
dom.window.document.hasFocus = () => true;
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, KeyboardEvent: dom.window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
let root, controller;
const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const row = id => { const element = $(`[data-session-id="${id}"]`); return element?.closest('[data-closed=true]') ? null : element; };
const shelf = name => $(`section[aria-label="${name}"]`);
const button = label => all('button').find(node => node.getAttribute('aria-label') === label || node.textContent === label);
// The SDK mock follows Radix's Escape dismissal rather than exposing a test-only Close control.
async function dismiss() { await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }); await tick(); }
async function click(node) { assert.ok(node, 'button exists'); await act(async () => { node.click(); }); await tick(); }
async function input(node, value) {
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); await tick();
}
async function refresh() { await act(async () => mock.queryClient.invalidateQueries({ queryKey: flow.scopeKey(flow.captureScope()) })); await tick(); }
async function mount(ctx = mock.ctx) {
  controller = flow.createController(ctx);
  root = createRoot($('#app'));
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(flow.HermesT3Sidebar, { ctx, controller }))); });
  await tick(); await tick();
}
afterEach(async () => { if (root) { await act(async () => root.unmount()); root = null; } controller?.dispose(); controller = null; mock.reset(); });

function desktopBoundaryViolations(source) {
  const global = (path, names) => path.isIdentifier() && names.includes(path.node.name) && !path.scope.getBinding(path.node.name);
  const member = path => path.isMemberExpression() || path.isOptionalMemberExpression();
  const name = path => {
    const { property, computed } = path.node;
    return !computed && property.type === 'Identifier' ? property.name : property.type === 'StringLiteral' ? property.value : '';
  };
  const hostWindow = path => global(path, ['window', 'self', 'globalThis']) ||
    member(path) && ['window', 'self'].includes(name(path)) && global(path.get('object'), ['window', 'self', 'globalThis']);
  const storageNames = ['localStorage', 'sessionStorage'];
  const browserStorage = (path, visited = new Set()) => {
    if (global(path, storageNames) || member(path) && storageNames.includes(name(path)) && hostWindow(path.get('object'))) return true;
    const binding = path.isIdentifier() && path.scope.getBinding(path.node.name);
    if (!binding?.constant || visited.has(binding)) return false;
    visited.add(binding);
    if (binding.path.isAssignmentPattern()) return browserStorage(binding.path.get('right'), visited);
    if (binding.path.isVariableDeclarator() && binding.path.get('init').node) return browserStorage(binding.path.get('init'), visited);
    return false;
  };
  const violations = [];
  const add = (path, reason) => violations.push(`plugin.js:${path.node.loc.start.line}: ${reason}: ${path.toString()}`);
  const call = path => path.isCallExpression() || path.isOptionalCallExpression();
  babel.traverse(babel.babelParse(source, 'plugin.js', false), {
    'MemberExpression|OptionalMemberExpression'(path) {
      const object = path.get('object'), property = name(path), parent = path.parentPath;
      if (global(object, ['document']) || property === 'document' && hostWindow(object) ||
          hostWindow(object) && !global(object, ['globalThis']) && !storageNames.includes(property)) add(path, 'direct renderer access');
      if (property.startsWith('__reactFiber')) add(path, 'private React renderer hook');
      const called = path.key === 'callee' && call(parent);
      if (called && property === 'restartGateway') add(path, 'gateway restart');
      const assigned = path.key === 'left' && parent.isAssignmentExpression() || parent.isUpdateExpression() || parent.isUnaryExpression({ operator: 'delete' });
      if ((assigned || called && ['setItem', 'removeItem', 'clear'].includes(property)) && browserStorage(object)) add(path, 'browser storage write');
    },
    'CallExpression|OptionalCallExpression'(path) {
      if (path.get('callee').isIdentifier({ name: 'restartGateway' })) add(path, 'gateway restart');
    }
  });
  return violations;
}

test('only supported import specifiers; opt-in left-pane registration and disposal', async () => {
  const source = await readFile(new URL('../desktop/plugin.js', import.meta.url), 'utf8');
  const { metafile } = await build({ stdin: { contents: source, sourcefile: 'plugin.js' }, bundle: true, external: ['*'], write: false, metafile: true });
  for (const { path } of metafile.inputs['plugin.js'].imports) assert.ok(['@hermes/plugin-sdk', 'react'].includes(path), `Unsupported Desktop import: ${path}`);
  const companion = JSON.parse(await readFile(new URL('../dashboard/manifest.json', import.meta.url), 'utf8'));
  assert.equal(plugin.id, companion.name, 'Desktop contributions and companion routes share a loader identity');
  assert.equal(plugin.defaultEnabled, true);
  assert.deepEqual(desktopBoundaryViolations(source), []);
  plugin.register(mock.ctx);
  assert.equal(mock.control.contributions[0].area, 'panes');
  assert.equal(mock.control.contributions[0].data.placement, 'left');
  assert.equal(mock.control.contributions[0].title, 't3sidebar'); assert.equal(mock.control.settings.title, 'T3 sidebar');
  assert.equal(mock.control.settings.icon, 'layout-sidebar-left');
  assert.equal(mock.control.contributions[0].id, 'sidebar'); assert.equal(typeof mock.control.settings.render, 'function');
  mock.control.disposers.forEach(fn => fn()); assert.equal(mock.control.listener, null);
});

test('the palette can reveal the registered pane when Chats hides the strip, never on load', t => {
  const revealed = [];
  mock.host.revealPane = id => revealed.push(id);
  t.after(() => { delete mock.host.revealPane; });
  plugin.register(mock.ctx);
  const pane = mock.control.contributions.find(c => c.area === 'panes');
  const command = mock.control.contributions.find(c => c.area === 'palette' && c.data.label === 'Show T3 sidebar');
  assert.ok(command);
  assert.deepEqual(revealed, []);
  command.data.run();
  assert.deepEqual(revealed, [`${plugin.id}:${pane.id}`]);
  mock.control.disposers.forEach(fn => fn());
});

test('waiting outranks native archives, pin, legacy completion, snoozed and working across compression aliases', () => {
  for (const state of ['active', 'settled', 'snoozed']) {
    const result = flow.buildSections([{ id: 'tip', archived: true, _lineage_root_id: 'root', _lineage_ids: ['old'] }], { sessions: { root: { state, pinned: true, wake_at: 9999 } } }, [
      { id: 'worker', session_key: 'tip', status: 'working' }, { id: 'approval', session_key: 'old', status: 'waiting' }
    ], { now: 100 });
    assert.equal(result.active[0].key, 'root'); assert.equal(result.active[0].status, 'waiting');
    assert.equal(Object.values(result).flat().length, 1);
  }
});

test('working and starting dim shelf; idle pins; snooze wake; native archives by activity', () => {
  const rows = ['work', 'start', 'pin', 'due', 'later', 's1', 's2', 'opened'].map(id => ({ id, archived: id.startsWith('s') && id !== 'start', last_active: id === 's2' ? 40 : id === 's1' ? 30 : 0 }));
  const result = flow.buildSections(rows, { sessions: {
    pin: { state: 'active', pinned: true }, due: { state: 'snoozed', wake_at: 100 }, later: { state: 'snoozed', wake_at: 101 },
    s1: { state: 'settled', settled_at: 30 }, s2: { state: 'settled', settled_at: 40 }
  } }, [{ session_key: 'work', status: 'working' }, { session_key: 'start', status: 'starting', turn_started_at: 50 }, { session_key: 'opened', status: 'starting' }], { now: 100 });
  assert.deepEqual(result.working.map(r => r.id), ['start', 'work']); assert.equal(result.pinned[0].id, 'pin');
  // Desktop can report starting while it rebuilds an agent without an in-flight turn.
  const opened = result.active.find(r => r.id === 'opened');
  assert.equal(opened?.status, 'starting'); assert.equal(flow.cardStatus(opened, false), null);
  assert.equal(result.active[0].id, 'due'); assert.equal(result.active[0].woke, true); assert.equal(result.snoozed[0].id, 'later');
  assert.deepEqual(result.archived.map(r => r.id), ['s2', 's1']);
});

test('pins outrank working and starting, including running children, but not snoozes or archive/input safety', () => {
  const rows = [{ id: 'tip', _lineage_root_id: 'root', _lineage_ids: ['old'] }];
  for (const status of ['idle', 'working', 'starting']) for (const running_subagents of [0, 2]) {
    const live = [{ id: 'runtime', session_key: 'old', status, running_subagents }];
    for (const [state, wake_at, expected] of [['active', null, 'pinned'], ['settled', null, 'pinned'], ['snoozed', 101, 'snoozed'], ['snoozed', 100, 'pinned']]) {
      const metadata = { sessions: { root: { state, pinned: true, wake_at } } };
      const sections = flow.buildSections(rows, metadata, live, { now: 100 });
      const card = sections[expected][0];
      assert.equal(card?.key, 'root', `${status}/${running_subagents}/${state}/${wake_at}`);
      const busy = status === 'working' || running_subagents > 0;
      assert.equal(card.status, busy ? 'working' : status);
      assert.equal(Object.values(sections).flat().length, 1);
      assert.equal(flow.buildSections([{ ...rows[0], archived: true }], metadata, live, { now: 100 })[busy ? 'working' : 'archived'][0]?.key, 'root');
      assert.equal(flow.buildSections(rows, metadata, [{ ...live[0], status: 'waiting' }], { now: 100 }).active[0]?.status, 'waiting');
      assert.equal(flow.buildSections(rows, metadata, live, { now: 100, runtimeKnown: false }).active[0]?.status, 'unknown');
    }
  }
  for (const runtime of [{ status: 'starting', turn_started_at: 90 }, { status: 'idle', running_subagents: 1 }]) {
    const live = [{ ...runtime, session_key: 'old' }];
    for (const [section, state, wake_at] of [['snoozed', 'snoozed', 101], ['working', 'active', null]]) {
      const result = flow.buildSections(rows, { sessions: { root: { state, wake_at } } }, live, { now: 100 });
      assert.deepEqual(result[section].map(card => [card.key, card.status]), [['root', 'working']], `${runtime.status} ${state}`);
    }
  }
});

test('unknown runtime never silently classifies idle or hides in settled', () => {
  const result = flow.buildSections([{ id: 's' }], { sessions: { s: { state: 'settled' } } }, [], { runtimeKnown: false });
  assert.equal(result.active[0].status, 'unknown'); assert.equal(result.archived.length, 0);
});

test('running subagents keep an idle parent Working across compression aliases and clear with the snapshot', () => {
  const rows = [{ id: 'tip', _lineage_root_id: 'root', _lineage_ids: ['root', 'old', 'tip'], last_active: 100 }];
  const metadata = { sessions: { root: { state: 'active', pinned: true } } };
  const live = [{ id: 'runtime-parent', session_key: 'old', status: 'idle', running_subagents: 2, last_active: 9999 }];
  let sections = flow.buildSections(rows, metadata, live);
  assert.equal(sections.pinned[0]?.key, 'root');
  assert.equal(sections.pinned[0]?.status, 'working');
  assert.equal(sections.pinned[0]?.activity, 100);
  metadata.sessions.root.pinned = false;
  assert.equal(flow.buildSections(rows, metadata, live).working[0]?.key, 'root');
  metadata.sessions.root.pinned = true;
  live[0].running_subagents = 1;
  assert.equal(flow.buildSections(rows, metadata, live).pinned[0]?.status, 'working');
  for (const count of [0, null, undefined, -1, '1', Infinity, 1.5]) {
    live[0].running_subagents = count;
    sections = flow.buildSections(rows, metadata, live);
    assert.equal(sections.working.length, 0, String(count));
    assert.equal(sections.pinned[0]?.key, 'root');
    assert.equal(sections.pinned[0]?.status, 'idle', `running_subagents: ${String(count)}`);
  }
  live[0].running_subagents = 1;
  assert.equal(flow.buildSections(rows, metadata, live, { runtimeKnown: false }).active[0]?.status, 'unknown');
});

test('waiting retains priority over running children and unrelated sessions cannot lend Working status', () => {
  const rows = [{ id: 'parent' }, { id: 'other' }], meta = { sessions: {} };
  const live = [{ session_key: 'parent', status: 'waiting', running_subagents: 3 }];
  const sections = flow.buildSections(rows, meta, live);
  assert.equal(sections.active.find(row => row.id === 'parent').status, 'waiting');
  assert.equal(sections.active.find(row => row.id === 'other').status, 'idle');
  assert.equal(sections.working.length, 0);
});

test('React reconstructs parent Working from child snapshots on remount and keeps it through a failed poll', async () => {
  mock.storageData.set('working-details', 'true');
  mock.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'idle', running_subagents: 1 });
  await mount();
  const section = () => row('design').closest('section').getAttribute('aria-label');
  const badge = () => {
    const status = row('design').querySelector('.sf-status');
    return status && { agent: status.dataset.agent, count: status.querySelector('.sf-subagents')?.textContent ?? null, label: status.querySelector('.sf-sr').textContent };
  };
  assert.equal(section(), 'Working');
  assert.deepEqual(badge(), { agent: 'false', count: '+1', label: 'Working: 1 subagent running' });
  await remount();
  assert.equal(section(), 'Working');
  mock.control.runtimeError = true; await refresh();
  assert.equal(section(), 'Working');
  assert.deepEqual(badge(), { agent: 'false', count: '+1', label: 'Working: 1 subagent running' });
  assert.match(row('design').querySelector('.sf-open').getAttribute('aria-label'), /status unknown/);
  mock.control.runtimeError = false; mock.control.live.at(-1).running_subagents = 0; await refresh();
  assert.equal(section(), 'Ready');
  assert.equal(badge(), null, 'the former Working badge is absent after the last child exits');
  mock.control.live.at(-1).running_subagents = 2; await refresh();
  assert.equal(section(), 'Working');
  mock.control.live.at(-1).status = 'waiting'; await refresh();
  assert.equal(section(), 'Ready');
  assert.equal(row('design').querySelector('.sf-status').textContent, 'Input');
});

test('opening or resuming a stored session does not reset its activity or ordering', () => {
  const rows = [{ id: 'older', last_active: 100 }, { id: 'newer', last_active: 200 }];
  for (const status of ['idle', 'working', 'waiting']) {
    const sections = flow.buildSections(rows, { sessions: {} }, [{ id: 'runtime-older', session_key: 'older', status, last_active: 9999 }]);
    const older = Object.values(sections).flat().find(row => row.id === 'older');
    assert.equal(older.activity, 100);
    if (status === 'idle') assert.deepEqual(sections.active.map(row => row.id), ['newer', 'older']);
  }
  const next = flow.buildSections([{ id: 'older', last_active: 300 }, rows[1]], { sessions: {} }, []);
  assert.deepEqual(next.active.map(row => row.id), ['older', 'newer']);
});

test('waiting sorts first; ties stable; project filtering independent from grouping', () => {
  const result = flow.buildSections([{ id: 'z', cwd: '/a', title: 'Widget', last_active: 1000 }, { id: 'a', cwd: '/a', title: 'Widget', last_active: 1000 }, { id: 'wait', cwd: '/a', title: 'Widget', last_active: 1 }, { id: 'other', cwd: '/b' }], { sessions: {} }, [{ session_key: 'wait', status: 'waiting' }], { query: 'widget', project: '/a' });
  assert.deepEqual(result.active.map(r => r.id), ['wait', 'a', 'z']);
});

test('rich rows win RPC fallback; durable roots dedupe; orphan live sessions retained', () => {
  const rows = flow.mergeRows([{ id: 'tip', title: 'Rich', cwd: '/a', _lineage_root_id: 'root', _lineage_ids: ['old'] }], [{ id: 'tip', _lineage_root_id: 'root', title: 'Poor' }, { id: 'older' }], [{ session_key: 'old' }, { session_key: 'orphan', title: 'Live only' }]);
  assert.equal(rows.length, 3); assert.equal(rows[0].title, 'Rich'); assert.equal(rows[0]._limited, false); assert.equal(rows[1]._limited, true);
  assert.ok(flow.aliases(rows[0]).includes('old')); assert.equal(rows[2]._liveOnly, true);
});

test('an open session stored beyond the loaded pages keeps a stored card in its native shelf; only stored === false is unsaved', () => {
  // An archived compression tip open in a tab, its root past the loaded archive page; and a genuine unsent draft.
  const live = [
    { session_key: 'tip', title: 'Old archived chat', source: 'desktop', status: 'idle', message_count: 270, stored: true, archived: true, root_id: 'root' },
    { session_key: 'draft', source: 'desktop', status: 'idle', message_count: 0, stored: false, archived: false, root_id: null },
  ];
  const listed = flow.mergeStored([{ id: 'recent', title: 'Recent' }]);
  assert.deepEqual(flow.unlistedRoots(listed, live), ['root']);
  const rows = flow.overlayLive(listed, live);
  const archived = rows.find(row => row.id === 'tip'), draft = rows.find(row => row.id === 'draft');
  assert.equal(archived._liveOnly, undefined); assert.equal(flow.durableId(archived), 'root');
  const sections = flow.buildSections(rows, { sessions: {} }, live);
  assert.deepEqual(sections.archived.map(row => [row.key, row.archived]), [['root', true]]);
  assert.equal(draft._liveOnly, true); assert.ok(sections.active.some(row => row.id === 'draft'));
  // Once a page or exact card lists the root, its stored row replaces the runtime-built card instead of duplicating it.
  for (const card of [{ id: 'root', archived: true, _lineage_ids: ['tip'] }, { id: 'root', archived: true }]) {
    const loaded = flow.mergeStored([{ id: 'recent' }], [], true, [card]);
    assert.deepEqual(flow.unlistedRoots(loaded, live), []);
    assert.deepEqual(flow.overlayLive(loaded, live).map(flow.durableId).sort(), ['draft', 'recent', 'root']);
  }
  // A tip newer than the listed lineage (a stale cached page after compression) lends its Working status to that card.
  const newer = [{ session_key: 'newer-tip', source: 'desktop', status: 'working', stored: true, archived: false, root_id: 'root' }];
  const stale = flow.overlayLive(flow.mergeStored([{ id: 'tip', _lineage_root_id: 'root', _lineage_ids: ['root', 'tip'] }]), newer);
  assert.deepEqual(stale.map(flow.durableId), ['root']);
  assert.deepEqual(flow.buildSections(stale, { sessions: {} }, newer).working.map(row => row.key), ['root']);
  // Two unlisted tips of one root build a single card carrying both.
  const twins = [{ session_key: 'tip-a', source: 'desktop', status: 'idle', stored: true, archived: true, root_id: 'root' },
    { session_key: 'tip-b', source: 'desktop', status: 'waiting', stored: true, archived: true, root_id: 'root' }];
  const one = flow.overlayLive(flow.mergeStored([]), twins);
  assert.equal(one.length, 1); assert.ok(flow.aliases(one[0]).includes('tip-b'));
  assert.deepEqual(flow.buildSections(one, { sessions: {} }, twins).active.map(row => [row.key, row.status]), [['root', 'waiting']]);
});

test('an open archived session beyond the first archive page shows its full stored card in Archived', async () => {
  mock.control.rows = [{ id: 'recent', archived: false, title: 'Recent' }];
  mock.control.extra = [
    ...Array.from({ length: 100 }, (_, i) => ({ id: `archive-${i}`, archived: true, title: `Archive ${i}` })),
    // The shelf renders a window of cards, so sort this one first; the fixture's pages still list it after the first 100.
    { id: 'old-open', archived: true, last_active: 9e9, title: 'Old open archive', provider: 'anthropic', total_tokens: 4321, cwd: '/old', project: { name: 'Old project' } },
  ];
  mock.control.live = [{ id: 'runtime-old', session_key: 'old-open', source: 'desktop', status: 'idle', title: 'Old open archive', stored: true, archived: true, root_id: 'old-open' }];
  await mount(); await tick();
  assert.deepEqual(mock.control.cardRequests, [['old-open']]);
  const card = row('old-open');
  assert.equal(card?.closest('section')?.getAttribute('aria-label'), 'Archived');
  assert.match(card.textContent, /4K/); assert.equal(card.querySelector('.sf-project-name').textContent, 'Old project');
  assert.equal(all('[data-session-id="old-open"]').length, 1);
});

test('relative timestamps and local future snooze validation', () => {
  assert.equal(flow.relative(940, 1000), '1m'); assert.equal(flow.relative(4600, 1000), 'in 1h'); assert.equal(flow.relative(null), '—');
  assert.equal(flow.seconds('2026-01-01T00:00:00Z'), 1767225600);
  const valid = flow.parseLocalWake('2030-01-01T12:00', new Date('2029-01-01').getTime()); assert.ok(valid > 0);
  assert.throws(() => flow.parseLocalWake('2029-02-30T12:00', 0), /does not exist/);
  assert.throws(() => flow.parseLocalWake('2020-01-01T12:00'), /future/);
  assert.throws(() => flow.parseLocalWake('invalid'), /Choose/);
});

test('scope keys separate same-profile sources and epochs; exact route required', () => {
  const a = { connectionId: 'a', profile: 'default', epoch: 1 }, b = { ...a, connectionId: 'b' };
  assert.deepEqual(flow.scopeKey(a), [plugin.id, 'a', 'default', 1]);
  assert.notDeepEqual(flow.scopeKey(a), flow.scopeKey(b)); assert.equal(flow.sameScope(a, b), false);
  assert.equal(flow.sameScope(a, { ...a, epoch: 2 }), false);
  assert.throws(() => flow.currentRoute(a, [{ ...b, targetProfile: 'default' }]), /unavailable/);
  assert.equal(flow.currentRoute({ ...a, connectionId: null }, []), null);
});

test('list uses only current source route and backend target profile', async () => {
  const scope = { connectionId: 'a', profile: 'alias', epoch: 1 }; let call;
  controller = flow.createController({ rest: async () => { throw new Error('companion unavailable'); } }, mock.queryClient, { capture: () => scope, routes: async () => [{ connectionId: 'a', profile: 'alias', targetProfile: 'actual' }, { connectionId: 'b', profile: 'default', targetProfile: 'default' }], host: { listPersistedSessions: async (...args) => { call = args; return { sessions: [] }; } } });
  await controller.list(scope); assert.deepEqual(call[1], { profile: 'actual', limit: 500 }); assert.equal(call[0].connectionId, 'a');
});

test('stale asynchronous reads rejected on source switch including ABA epoch', async () => {
  let current = { connectionId: 'a', profile: 'default', epoch: 1 }, finish;
  controller = flow.createController({ rest: () => new Promise(resolve => { finish = resolve; }) }, mock.queryClient, { capture: () => current });
  const promise = controller.metadata(current); current = { ...current, epoch: 3 }; finish({ version: 1, sessions: {} });
  await assert.rejects(promise, /Source\/profile changed/);
});

test('mutation confirms exact target readback; no optimistic or unconfirmed success', async () => {
  controller = flow.createController(mock.ctx); const scope = flow.captureScope();
  await controller.mutate(scope, 'weird/id', { action: 'settle' });
  assert.equal(mock.control.metadata.sessions['weird/id'].state, 'settled');
  const calls = mock.calls.filter(c => c[0] === 'rest'); assert.equal(calls[0][1], '/sessions/weird%2Fid'); assert.equal(calls[1][1], '/state');
  assert.equal(mock.queryClient.getQueryData([...flow.scopeKey(scope), 'metadata']).sessions['weird/id'].state, 'settled');
  mock.control.dropWrite = true; await assert.rejects(controller.mutate(scope, 'new-id', { action: 'settle' }), /did not confirm/);
});

const deletePosts = () => mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/delete') && call[2]?.method === 'POST');

test('Delete confirms before mutation, cancel is inert and errors remain retryable', async () => {
  await mount();
  const openDelete = async () => { await click(row('design').querySelector('[aria-label="Actions for Sidebar layout"]')); await click(button('Delete session')); };
  await openDelete();
  assert.equal($('[role=dialog]').getAttribute('aria-label'), 'Delete session?');
  assert.match($('[role=dialog]').textContent, /Sidebar layout.*cannot be undone/i);
  assert.equal(button('Delete').dataset.destructive, 'true');
  assert.deepEqual(deletePosts(), [], 'opening confirmation never POSTs a deletion');
  await click(button('Cancel')); assert.ok(row('design'));
  assert.deepEqual(deletePosts(), [], 'cancel never POSTs a deletion');
  await openDelete(); mock.control.deleteError = true; await click(button('Delete'));
  assert.equal($('[role=dialog]').getAttribute('aria-label'), 'Delete session?');
  assert.match($('[role=alert]').textContent, /fixture delete unavailable/); assert.ok(row('design'));
  mock.control.deleteError = false; await click(button('Delete'));
  assert.equal(row('design') === null, true); assert.equal($('[role=dialog]') === null, true);
  assert.equal(mock.host.state.focusedStoredSessionId.get(), null);
  const writes = mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/delete'));
  assert.equal(writes.length, 2); assert.deepEqual(writes[0], writes[1]);
  assert.deepEqual({ ...writes[0][2].body, request_id: 'retained' }, { request_id: 'retained', expected_revision: 0, expected_generation: 0 });
  assert.ok(!mock.calls.some(call => call[2] === 'session.mutate'));
  assert.ok(mock.calls.some(call => call[0] === 'new' && call[1].connectionId === 'source-a'));
});

test('Delete verifies every lineage ID and retries lost replies under the same identity', async () => {
  controller = flow.createController(mock.ctx); const scope = flow.captureScope();
  mock.control.live = [];
  const item = { ...mock.control.rows.find(row => row.id === 'tip'), status: 'idle' };
  mock.control.deleteLostReply = true;
  await assert.rejects(controller.delete(scope, item), /reply lost/);
  assert.equal(mock.control.rows.some(row => row.id === 'tip'), false);
  await controller.delete(scope, item);
  const calls = mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/delete'));
  assert.deepEqual(calls[0], calls[1]); assert.equal(calls[0][1], '/sessions/root/delete');
  for (const id of ['root', 'old', 'tip']) assert.ok(mock.calls.some(call => call[0] === 'rest' && call[1] === `/sessions/${id}/snapshot`));
});

test('Delete refuses busy or unsaved cards and catches work starting before confirmation', async () => {
  controller = flow.createController(mock.ctx); const scope = flow.captureScope();
  for (const item of [{ id: 'design', status: 'working' }, { id: 'design', status: 'unknown' }, { id: 'design', status: 'idle', _liveOnly: true }]) await assert.rejects(controller.delete(scope, item), /idle|unsaved/i);
  assert.equal(mock.calls.length, 0);
  mock.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'idle', running_subagents: 1 });
  await assert.rejects(controller.delete(scope, { id: 'design', status: 'idle' }), /session_busy/);
  assert.ok(mock.control.rows.some(row => row.id === 'design'));
  assert.equal(mock.calls.some(call => call[2] === 'session.interrupt' || call[2] === 'session.close'), false);
});

test('Delete rejects dropped writes and wrong receipts instead of claiming success', async () => {
  for (const mode of ['drop', 'receipt']) {
    mock.reset(); controller = flow.createController(mock.ctx); const scope = flow.captureScope();
    if (mode === 'drop') mock.control.dropDelete = true;
    else mock.control.deleteResult = { session_id: 'foreign', operation: 'delete', revision: 1, execution_generation: 0, deleted_ids: ['foreign'] };
    await assert.rejects(controller.delete(scope, { id: 'design', status: 'idle' }), /still exists|exact session deletion/);
    assert.equal(mock.calls.some(call => call[0] === 'new'), false); controller.dispose();
  }
});

test('Delete validates snapshot owner, exact target and fences before mutation', async () => {
  for (const override of [{ profile: 'foreign' }, { session_id: 'foreign' }, { exists: null }, { runtime_revision: -1 }, { runtime_generation: null }]) {
    mock.reset(); controller = flow.createController(mock.ctx); mock.control.snapshotOverride = override;
    await assert.rejects(controller.delete(flow.captureScope(), { id: 'design', status: 'idle' }), /exact session deletion snapshot/);
    assert.deepEqual(deletePosts(), [], 'an invalid snapshot never authorizes a deletion'); controller.dispose();
  }
});

test('Delete fences delayed snapshots and committed replies across source changes', async () => {
  for (const boundary of ['snapshot', 'reply']) {
    mock.reset(); const scope = flow.captureScope();
    const rest = async (...args) => { const result = await mock.ctx.rest(...args); if (boundary === 'snapshot' && args[0].endsWith('/snapshot')) mock.switchScope(); return result; };
    controller = flow.createController({ ...mock.ctx, rest });
    if (boundary === 'reply') mock.control.afterDelete = () => mock.switchScope();
    await assert.rejects(controller.delete(scope, { id: 'design', status: 'idle' }), /Source\/profile changed/);
    assert.equal(deletePosts().length, boundary === 'snapshot' ? 0 : 1, `${boundary}: only the already-committed deletion may POST`);
    assert.equal(mock.calls.some(call => call[0] === 'new'), false); controller.dispose();
  }
});

test('stale action never POSTs or opens another scope', async () => {
  controller = flow.createController(mock.ctx); const scope = flow.captureScope(); mock.switchScope();
  await assert.rejects(controller.mutate(scope, 'design', { action: 'settle' }), /Source\/profile changed/);
  await assert.rejects(controller.open(scope, { id: 'design' }), /Source\/profile changed/);
  assert.equal(mock.calls.length, 0);
});

test('old in-flight metadata cannot overwrite mutation; concurrent writers rejected', async () => {
  let finish; const rest = async (path, options) => path === '/state' && !options ? new Promise(resolve => { finish = resolve; }) : mock.ctx.rest(path, options);
  controller = flow.createController({ rest }); const scope = flow.captureScope(); const old = controller.metadata(scope); const oldFinish = finish;
  const write = controller.mutate(scope, 'design', { action: 'settle' }); await tick();
  await assert.rejects(controller.mutate(scope, 'readme', { action: 'settle' }), /still saving/);
  oldFinish({ version: 1, sessions: {} }); await assert.rejects(old, /Superseded/);
  finish(cloneState()); await write;
  assert.equal(mock.queryClient.getQueryData([...flow.scopeKey(scope), 'metadata']).sessions.design.state, 'settled');
});
function cloneState() { return JSON.parse(JSON.stringify(mock.control.metadata)); }

test('React mounts headerless Ready and Pinned, waiting stays Ready, dim working and native open', async () => {
  await mount(); assert.ok(row('approval')); assert.equal(row('approval').closest('section'), shelf('Ready'));
  assert.equal($('aside').getAttribute('aria-label'), plugin.name); assert.equal($('.sf-title') === null, true); assert.equal(shelf('Ready').querySelector('.sf-section-toggle') === null, true); assert.equal(shelf('Pinned').querySelector('.sf-section-toggle') === null, true);
  assert.equal($('.sf-scroll').firstElementChild, shelf('Pinned'));
  assert.equal(row('root').dataset.working, 'true'); assert.equal(row('pinned').closest('section'), shelf('Pinned'));
  assert.equal(row('snoozed').closest('section'), shelf('Snoozed')); assert.equal(row('archived').closest('section'), shelf('Archived'));
  await click(row('design').querySelector('.sf-open')); assert.ok(mock.calls.some(c => c[0] === 'open' && c[1] === 'design'));
  await click(button('New session')); assert.ok(button('New session in Synthetic Sidebar')); assert.equal(button('New session in Home'), undefined);
  assert.equal(mock.calls.some(c => c[0] === 'new'), false); assert.doesNotMatch(document.body.textContent, /native workspace selection/);
});

test('React search and exact project filter stay flat with keyboard navigation', async () => {
  await mount(); await input($('input[type=search]'), 'Sidebar'); assert.ok(row('design')); assert.equal(row('readme') === null, true);
  await input($('input[type=search]'), '');
  await click(button('Filter sessions')); await click(button('Filter by docs'));
  assert.ok(row('readme')); assert.equal(row('design') === null, true);
  assert.equal(button('Group by project'), undefined); assert.equal(button('Use flat list'), undefined); assert.equal($('.sf-group') === null, true);
  assert.equal(button('Show project details'), undefined); assert.equal($('.sf-row-detail') === null, true);
  const first = row('readme').querySelector('.sf-open'); first.focus();
  await act(async () => first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  assert.equal(document.activeElement?.closest('[data-session-id]')?.dataset.sessionId, 'legacy');
});

test('session menu: title line with Rename and AutoTitler, ID line with Copy, then a toolbar with destructive Delete', async () => {
  await mount(); await click(button('Actions for Sidebar layout'));
  const menu = $('.sf-session-menu');
  const lines = [...menu.querySelectorAll(':scope > .sf-menu-line')];
  assert.equal(lines[0].querySelector('.sf-menu-heading').textContent, 'Sidebar layout');
  assert.deepEqual([...lines[0].querySelectorAll('button')].map(node => [node.getAttribute('aria-label'), node.querySelector('svg')?.dataset.icon]), [['Rename', 'Pencil'], ['Rename with AutoTitler', 'PencilAi']]);
  assert.equal(lines[1].querySelector('.sf-menu-id').textContent, 'design');
  assert.deepEqual([...lines[1].querySelectorAll('button')].map(node => node.getAttribute('aria-label')), ['Copy session ID']);
  const toolbar = menu.querySelector('[role=toolbar]');
  assert.deepEqual([...toolbar.children].map(node => node.classList.contains('sf-menu-toolbar-divider') ? '|' : node.querySelector('button').getAttribute('aria-label')), ['Pin', 'Delete session', 'Move to project', '|', 'Project']);
  assert.deepEqual([...toolbar.querySelectorAll('button')].map(node => node.querySelector('svg')?.dataset.icon), ['Pin', 'Trash2', 'FolderSymlink', 'FolderCog']);
  for (const node of menu.querySelectorAll('.sf-menu-tool')) {
    assert.equal(node.textContent, '', 'icon-only: the label lives in aria-label and the tooltip');
    const wrap = node.closest('.sf-menu-tool-wrap');
    assert.equal((wrap.dataset.sfTip ?? wrap.title).split('\n')[0], node.getAttribute('aria-label'));
    if (node.disabled && node.getAttribute('aria-description')) assert.equal((wrap.dataset.sfTip ?? wrap.title).split('\n')[1], node.getAttribute('aria-description'));
  }
  assert.equal(button('Delete session').dataset.destructive, 'true');
  assert.equal(button('Pin').hasAttribute('data-destructive'), false);
});

test('session menu figures: a skeleton while they load, then the token split and the activity line, with explanatory tooltips only', async () => {
  let release; mock.control.statsGate = new Promise(resolve => { release = resolve; });
  await mount(); await click(button('Actions for Sidebar layout'));
  const menu = $('.sf-session-menu');
  const id = menu.querySelector('.sf-menu-id-mark');
  assert.equal(id.querySelector('svg').dataset.icon, 'Hash'); assert.equal(id.getAttribute('aria-hidden'), 'true'); assert.equal(id.closest('button'), null);
  const loading = menu.querySelector('.sf-stats');
  assert.equal(loading.getAttribute('aria-busy'), 'true'); assert.equal(loading.querySelectorAll('.sf-stats-bone').length, 2);
  assert.ok(mock.calls.some(call => call[0] === 'rest' && call[1] === '/sessions/design/stats'));
  await act(async () => release()); await tick();
  const stats = menu.querySelector('.sf-stats');
  assert.equal(stats.hasAttribute('aria-busy'), false);
  assert.equal(stats.nextElementSibling.classList.contains('sf-menu-separator'), true);
  const [tokens, activity] = stats.querySelectorAll('.sf-stats-line');
  assert.equal(tokens.firstElementChild.querySelector('svg').dataset.icon, 'Coins');
  assert.deepEqual([...tokens.querySelector('.sf-stats-bar').children].map(part => [part.dataset.part, part.style.flexGrow]), [['main', '182000'], ['subagents', '64000'], ['hermes', '9000']]);
  assert.deepEqual([...tokens.querySelectorAll('.sf-stat:not(.sf-stat-mark)')].map(node => node.textContent), ['main 182K', 'subagents 64K(×3, at most 2 at once)', 'Hermes 9K']);
  assert.equal(tokens.querySelector('.sf-stat-aside svg').dataset.icon, 'ArrowsRight');
  assert.equal(activity.dataset.spread, 'true');
  assert.deepEqual([...activity.children].map(node => [node.querySelector('svg').dataset.icon ?? node.querySelector('svg').dataset.codicon, node.textContent]),
    [['Stopwatch', '43m'], ['Message', '12 messages'], ['Sparkles', '148 model calls'], ['Tool', '211 tool calls'], ['layers', '1 compression']]);
  const tips = [...stats.querySelectorAll('.sf-stat')].map(node => node.dataset.sfTip ?? node.title);
  assert.equal(tips.length, 9); assert.ok(tips.every(tip => tip && !/\d/.test(tip)), tips.join(' | '));
  const reads = () => mock.calls.filter(call => call[1] === '/sessions/design/stats').length, before = reads();
  await dismiss(); await click(button('Actions for Sidebar layout'));
  assert.equal($('.sf-session-menu .sf-stats').hasAttribute('aria-busy'), false); assert.equal(reads(), before + 1);
});

test('session menu figures drop what does not apply, use the durable id, and leave the menu intact when the read fails', async () => {
  mock.control.stats = id => {
    if (id === 'design') throw new Error('fixture stats unavailable');
    return id === 'root' ? { tokens: { main: 1500000, subagents: 0, hermes: null }, subagents: { count: 0, simultaneous: 0 }, working_seconds: 3720, messages: 1, model_calls: 1, tool_calls: 0, compressions: 0 }
      : { tokens: { main: null, subagents: 0, hermes: 0 }, subagents: { count: 0, simultaneous: 0 }, working_seconds: 5, messages: 0, model_calls: 0, tool_calls: 0, compressions: 0 };
  };
  await mount(); await click(button('Actions for Runtime classification'));
  assert.ok(mock.calls.some(call => call[1] === '/sessions/root/stats'));
  let stats = $('.sf-session-menu .sf-stats');
  assert.deepEqual([...stats.querySelectorAll('.sf-stats-line')[0].querySelectorAll('.sf-stat:not(.sf-stat-mark)')].map(node => node.textContent), ['main 1.5M']);
  assert.equal(stats.querySelector('.sf-stats-bar'), null);
  assert.deepEqual([...stats.querySelectorAll('.sf-stats-line')[1].children].map(node => node.textContent), ['1h 2m', '1 message', '1 model call', '0 tool calls']);
  await dismiss(); await click(button('Actions for Release notes'));
  stats = $('.sf-session-menu .sf-stats');
  assert.deepEqual([...stats.querySelectorAll('.sf-stats-line')[0].querySelectorAll('.sf-stat:not(.sf-stat-mark)')].map(node => node.textContent), ['Hermes 0']);
  await dismiss(); await click(button('Actions for Sidebar layout'));
  assert.equal($('.sf-session-menu .sf-stats'), null);
  assert.ok(button('Copy session ID')); assert.equal($('.sf-session-menu [role=alert]'), null);
});

test('session menu shows the start of a draft on its own line, read when it opens, and discards it from there', async () => {
  mock.control.drafts.design = 'Check that a Friday snooze\n  lands on Monday,   not Saturday';
  await mount();
  assert.ok(row('design').querySelector('.sf-draft-mark'));
  await click(button('Actions for Sidebar layout'));
  const line = $('.sf-session-menu .sf-menu-draft');
  assert.equal(line.querySelector('.sf-menu-draft-text').textContent, 'Check that a Friday snooze lands on Monday, not Saturday', 'whitespace collapses to one line');
  assert.equal(line.querySelector('.sf-menu-draft-mark').getAttribute('aria-label'), 'Unsent draft');
  assert.equal(line.querySelector('button').getAttribute('aria-label'), 'Discard draft');
  assert.equal(line.querySelector('button').dataset.destructive, 'true');
  assert.equal(mock.queryClient.getQueryCache().getAll().some(query => JSON.stringify(query.state.data ?? null).includes('Friday snooze')), false, 'the text never enters the query cache');
  await click(button('Discard draft'));
  assert.equal(!!$('.sf-session-menu'), true, 'the menu stays open');
  assert.equal(!!$('.sf-session-menu .sf-menu-draft'), false, 'its draft line leaves with the draft');
});

test('session menu toolbar explains why Delete and Move wait for an idle session', async () => {
  await mount(); await click(button('Actions for Runtime classification'));
  for (const label of ['Delete session', 'Move to project']) {
    assert.equal(button(label).disabled, true, label);
    assert.equal(button(label).getAttribute('aria-description'), 'Available once the session is idle.');
    assert.equal(button(label).closest('.sf-menu-tool-wrap').dataset.sfTip, `${label}\nAvailable once the session is idle.`);
  }
  assert.equal($('.sf-session-menu .sf-menu-draft'), null, 'no draft, no draft line');
});

test('a pinned working card keeps its Working status, stays undimmed and follows pin/snooze transitions', async () => {
  mock.control.metadata.sessions.root = { state: 'active', pinned: true };
  await mount();
  assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Pinned');
  assert.equal(row('root').dataset.working, 'true');
  assert.equal(row('root').dataset.dimmed, 'false');
  assert.equal(row('root').querySelector('[data-status=working]')?.textContent, 'Working');
  mock.control.metadata.sessions.root = { state: 'snoozed', pinned: true, wake_at: Math.floor(Date.now() / 1000) + 3600 };
  await refresh(); assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Snoozed');
  const meta = [...row('root').querySelector('.sf-card-meta').children].map(child => child.className);
  assert.deepEqual(meta.slice(-3), ['sf-token', 'sf-time sf-snooze-working', 'sf-time sf-snooze-time']);
  assert.equal(row('root').querySelector('.sf-snooze-working [data-status=working]')?.textContent, 'Working');
  assert.equal(row('root').querySelector('.sf-snooze-time [data-status=working]') === null, true);
  assert.equal(row('root').querySelector('.sf-snooze-time')?.textContent, '1h');
  mock.control.metadata.sessions.root = { state: 'active', pinned: true };
  await refresh(); assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Pinned');
  await click(button('Actions for Runtime classification')); await click(button('Unpin'));
  assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Working');
  await click(button('Pin'));
  assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Pinned');
  await dismiss();
  mock.control.live.find(item => item.id === 'runtime-worker').status = 'waiting';
  await refresh(); assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Ready');
  assert.equal(row('root').querySelector('[data-status=input]')?.textContent, 'Input');
});

test('search keeps focus after its second character filters out the previously focused card', async () => {
  await mount();
  await act(async () => row('readme').querySelector('.sf-open').focus());
  const search = $('input[type=search]');
  await act(async () => search.focus());
  await input(search, 's');
  assert.ok(row('readme')); assert.equal(document.activeElement === search, true);
  await input(search, 'si');
  assert.equal(row('readme') === null, true);
  assert.equal($('input[type=search]') === search, true, 'search was not remounted');
  assert.equal(document.activeElement === search, true, 'filtering must not move focus to a card or composer');
  await input(search, 'sidebar'); assert.equal(document.activeElement === search, true);
  await input(search, 'no such session'); assert.equal(document.activeElement === search, true);
  await input(search, ''); assert.equal(document.activeElement === search, true);
});

test('a background refresh cannot steal composer focus when an earlier sidebar card disappears', async () => {
  await mount();
  const composer = document.createElement('textarea'); document.body.append(composer);
  try {
    await act(async () => row('readme').querySelector('.sf-open').focus());
    await act(async () => composer.focus());
    mock.control.rows = mock.control.rows.filter(item => item.id !== 'readme');
    await refresh();
    assert.equal(row('readme') === null, true);
    assert.equal(document.activeElement === composer, true);
  } finally { composer.remove(); }
});

test('card Snooze opens time choices and confirms organization without opening the session', async () => {
  await mount();
  await click(row('design').querySelector('[aria-label="Snooze session"]'));
  assert.equal($('[role=dialog]').getAttribute('aria-label'), 'Snooze session');
  assert.equal($('[role=dialog]').textContent.includes('Settle'), false);
  await click(button('In 1 hour'));
  assert.equal(row('design').closest('section'), shelf('Snoozed'));
  assert.equal($('[role=dialog]')?.getAttribute('aria-label'), 'Snooze session', 'the menu stays open on the moved card');
  assert.equal(mock.calls.some(call => call[0] === 'open'), false);
  assert.equal(button('Undo'), undefined); assert.equal($('.sf-undo') === null, true);
  await click(button('Unsnooze'));
  assert.equal(row('design').closest('section'), shelf('Ready'));
  assert.equal(row('approval').querySelector('[aria-label="Snooze session"]').disabled, false);
});

test('a moving card menu glides to its new place instead of jumping, including when its card changes shelf', async t => {
  const frames = new Map(); let handle = 0, clock = 0;
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, observer: globalThis.MutationObserver, rect: window.HTMLElement.prototype.getBoundingClientRect };
  Object.assign(globalThis, { requestAnimationFrame: callback => { frames.set(++handle, callback); return handle; }, cancelAnimationFrame: id => frames.delete(id), MutationObserver: window.MutationObserver });
  // A remounted menu follows its card only within a short real-time window; the frames' clock must be the only one moving, or a slow commit misses it.
  t.mock.method(performance, 'now', () => clock);
  const boxes = new Map();
  // Browser bounding boxes include CSS translate; the stub must do the same.
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const [x = 0, y = 0] = (this.style.translate || '').split(' ').map(part => Number.parseFloat(part) || 0), top = (boxes.get(this) ?? 0) + y;
    return { left: x, top, right: x + 300, bottom: top + 200, width: 300, height: 200, x, y: top };
  };
  t.after(() => { Object.assign(globalThis, { requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf, MutationObserver: saved.observer }); window.HTMLElement.prototype.getBoundingClientRect = saved.rect; });
  const run = async count => { for (let i = 0; i < count; i++) { clock += 16; const due = [...frames]; frames.clear(); for (const [, callback] of due) callback(clock); } await tick(); };
  await mount();
  await click(row('design').querySelector('[aria-label="Snooze session"]'));
  const first = $('[role=dialog]');
  boxes.set(first, 120);
  await act(async () => { first.style.left = '1px'; }); await tick();
  assert.equal(first.style.translate, '0px -120px');
  await run(3);
  const midway = Number(first.style.translate.split(' ')[1].replace('px', ''));
  assert.ok(midway > -120 && midway < 0, first.style.translate);
  await run(40);
  assert.equal(first.style.translate, '', 'the glide ends on the new place');
  const created = window.document.createElement.bind(window.document);
  window.document.createElement = (...args) => { const node = created(...args); boxes.set(node, 300); return node; };
  t.after(() => { window.document.createElement = created; });
  await click(button('In 1 hour'));
  window.document.createElement = created;
  const second = $('[role=dialog]');
  assert.equal(second !== first, true, 'the menu remounted with its card');
  assert.equal(row('design').closest('section'), shelf('Snoozed'));
  assert.equal(second.style.translate, '0px -180px');
  assert.equal(second.hasAttribute('data-sf-following'), true, 'it skips the enter animation');
  assert.equal(first.hasAttribute('data-sf-following'), false, 'an ordinary opening plays it');
  assert.equal(second.style.animation, '', 'and keeps the fade out for when it closes');
  await run(40);
  assert.equal(second.style.translate, '');
  const media = globalThis.matchMedia; globalThis.matchMedia = () => ({ matches: true });
  t.after(() => { globalThis.matchMedia = media; });
  boxes.set(second, 500);
  await act(async () => { second.style.left = '2px'; }); await tick();
  assert.equal(second.style.translate, '');
  globalThis.matchMedia = media;
  await dismiss();
});

test('a menu whose card moves into a folded shelf closes, fading out in place since its anchor is hidden', async t => {
  const frames = new Map(); let handle = 0;
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, observer: globalThis.MutationObserver, animate: window.HTMLElement.prototype.animate };
  const fades = [];
  Object.assign(globalThis, { requestAnimationFrame: callback => { frames.set(++handle, callback); return handle; }, cancelAnimationFrame: id => frames.delete(id), MutationObserver: window.MutationObserver });
  window.HTMLElement.prototype.animate = function (keyframes, options) { let end; const finished = new Promise(resolve => { end = resolve; }); fades.push({ node: this, keyframes, options, end }); return { finished }; };
  t.after(() => { Object.assign(globalThis, { requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf, MutationObserver: saved.observer }); window.HTMLElement.prototype.animate = saved.animate; });
  await mount();
  await click(button('Snoozed (1)'));
  assert.equal(shelf('Snoozed').dataset.closed, 'true');
  await click(row('design').querySelector('[aria-label="Snooze session"]'));
  await click(button('In 1 hour'));
  assert.equal(mock.control.metadata.sessions.design.state, 'snoozed');
  assert.equal(button('Snoozed (2)').getAttribute('aria-expanded'), 'false');
  assert.equal($('[role=dialog]') === null, true);
  assert.equal(row('design')?.dataset.menuOpen ?? 'false', 'false');
  const ghost = $('.sf-menu-ghost');
  assert.ok(ghost, 'a fading copy of the menu');
  assert.equal(ghost.getAttribute('aria-hidden'), 'true');
  assert.equal(ghost.inert, true);
  assert.equal(ghost.querySelector('[role=dialog], [id]') === null, true);
  assert.ok(ghost.querySelector('.sf-snooze-menu'));
  const fade = fades.find(item => item.node === ghost);
  assert.deepEqual(fade.keyframes, [{ opacity: 1 }, { opacity: 0 }]);
  assert.equal(fade.options.duration, 150);
  await act(async () => { fade.end(); }); await tick();
  assert.equal($('.sf-menu-ghost') === null, true, 'removed once faded');
  await click(button('Snoozed (2)'));
  await click(row('readme').querySelector('[aria-label="Snooze session"]'));
  await click(button('In 1 hour'));
  assert.equal(row('readme').closest('section'), shelf('Snoozed'));
  assert.ok($('[role=dialog]'));
  assert.equal($('.sf-menu-ghost') === null, true);
  await dismiss();
  // Draining the fades also covers the ghost left by the mock's unmount on dismissal.
  await act(async () => { for (const item of fades) item.end(); }); await tick();
  assert.equal($('.sf-menu-ghost') === null, true);
});

test('snooze countdown rounds to one whole unit with no left suffix or past durations', () => {
  for (const [seconds, expected] of [[-1, '0m'], [0, '0m'], [1, '1m'], [60, '1m'], [61, '1m'], [89, '1m'], [90, '2m'],
    [3599, '1h'], [3600, '1h'], [5399, '1h'], [5400, '2h'], [86399, '1d'], [86400, '1d'], [93600, '1d'], [129600, '2d'], [2 * 86400 + 16 * 3600, '3d']]) {
    assert.equal(flow.snoozeRemaining(100 + seconds, 100), expected);
  }
});

for (const status of ['working', 'waiting', 'unknown']) test(`snooze and Unsnooze allow ${status} without native execution changes; Archive remains guarded`, async () => {
  const worker = mock.control.live.find(item => item.id === 'runtime-worker');
  worker.status = status === 'unknown' ? 'working' : status;
  if (status === 'unknown') mock.control.runtimeError = true;
  const before = structuredClone(mock.control.live);
  await mount();
  assert.equal(row('root').querySelector('[aria-label="Snooze session"]').disabled, false);
  assert.equal(row('root').querySelector('[aria-label="Archive session"]').disabled, true);
  await click(row('root').querySelector('[aria-label="Snooze session"]'));
  assert.equal(button('In 1 hour').disabled, false);
  assert.equal($('[aria-label="Custom snooze date and time"]').disabled, false);
  assert.equal(button('Unsnooze'), undefined);
  await click(button('In 1 hour'));
  assert.equal(mock.control.metadata.sessions.root.state, 'snoozed');
  if (!['waiting', 'unknown'].includes(status)) {
    assert.equal(row('root').closest('section'), shelf('Snoozed'));
    const countdown = row('root').querySelector('.sf-snooze-time');
    assert.equal(countdown.textContent, '1h');
    assert.equal(countdown.firstElementChild.tagName.toLowerCase(), 'svg');
    assert.equal(countdown.firstElementChild.getAttribute('aria-hidden'), 'true');
    assert.equal(countdown.lastElementChild.className, 'sf-snooze-duration');
    assert.equal(Boolean(countdown.querySelector('.sf-status')), false, 'the countdown replaces the age, never carries a badge');
    assert.match(row('root').querySelector('.sf-snooze-working [data-status=working]')?.textContent ?? '', /^Working(\d+[smh].*)?$/);
  } else {
    assert.equal(row('root').closest('section'), shelf('Ready'), 'input/unknown safety remains visible');
    assert.equal(row('root').querySelector('.sf-snooze-time') === null, true);
  }
  const information = all('form > .sf-snooze-info');
  assert.equal(information.length, 1);
  assert.equal($('form button:not(:disabled)'), button('Unsnooze'));
  assert.equal(information[0].contains(button('Unsnooze')), true);
  assert.match(information[0].querySelector('.sf-snooze-remaining').textContent, /^(\d+d \d+h |\d+h )?\d+min left$/);
  const wake = new Date(mock.control.metadata.sessions.root.wake_at * 1000);
  assert.equal(information[0].querySelector('.sf-snooze-date').textContent, `${new Intl.DateTimeFormat(undefined, { dateStyle: 'short' }).format(wake)} ${new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(wake)}`);
  assert.equal(button('Unsnooze').className.includes('sf-unsnooze'), true);
  await click(button('Unsnooze'));
  assert.equal(mock.control.metadata.sessions.root.state, 'active');
  assert.equal(mock.control.metadata.sessions.root.wake_at, null);
  assert.equal($('[role=dialog]')?.getAttribute('aria-label'), 'Snooze session');
  assert.equal(all('form > .sf-snooze-info').length, 0, 'the open menu drops the wake line');
  assert.equal(row('root').querySelector('.sf-snooze-time') === null, true);
  assert.equal(row('root').closest('section'), shelf(['waiting', 'unknown'].includes(status) ? 'Ready' : 'Working'));
  assert.deepEqual(mock.control.live, before);
  assert.equal(mock.calls.some(call => call[0] === 'requestProfile' || call[0] === 'open' || call[0] === 'new'), false);
});

test('Unsnooze only dismisses and removes the countdown after exact backend confirmation', async () => {
  await mount();
  await click(row('snoozed').querySelector('[aria-label="Snooze session"]'));
  mock.control.dropWrite = true;
  await click(button('Unsnooze'));
  assert.match($('[role=alert]').textContent, /did not confirm/);
  assert.ok($('[role=dialog]'));
  assert.ok(row('snoozed').querySelector('.sf-snooze-time'));
  mock.control.dropWrite = false;
  await click(button('Unsnooze'));
  assert.equal(button('Unsnooze'), undefined, 'the open menu drops the wake line');
  assert.equal(row('snoozed').closest('section'), shelf('Ready'));
  assert.equal(row('snoozed').querySelector('.sf-snooze-time') === null, true);
});

test('snooze rows lead with their icon outside the buttons, the preset time under the calendar, and an existing snooze on one line', async () => {
  await mount();
  await click(row('snoozed').querySelector('[aria-label="Snooze session"]'));
  const dialog = $('[role=dialog]');
  const leads = [...dialog.querySelectorAll('.sf-snooze-lead')];
  assert.deepEqual(leads.map(node => node.querySelector('svg')?.dataset.icon), ['Clock', 'Calendar', 'CalendarCog', 'SquareParking']);
  assert.equal(leads[1].querySelector('small').textContent, '9:00');
  for (const node of leads) assert.equal(node.closest('button'), null, 'row icons sit outside the buttons');
  const choices = [...dialog.querySelectorAll('.sf-snooze-choice')];
  assert.ok(choices.length >= 5, `the hour and day choices are shown (${choices.length})`);
  assert.equal(choices.filter(node => node.querySelector('svg') !== null).length, 0, 'choices carry no icon of their own');
  const info = dialog.querySelector('.sf-snooze-info');
  assert.equal(info.querySelector('.sf-snooze-info-mark svg')?.dataset.icon, 'AlarmSnooze');
  assert.equal(info.querySelector('.sf-unsnooze svg')?.dataset.icon, 'AlarmOff');
});

test('snooze choices: +1h/+2h/+4h, then +1 day, Monday and +1 week, each over its wake time or date; Monday persists next Monday at 09:00 without a toast or opening a session', async () => {
  // Use Friday so none of the day presets coincide.
  const realNow = Date.now, now = new Date('2026-11-13T14:32:00').getTime(); Date.now = () => now;
  try {
    await mount();
    const presets = flow.snoozePresets(now), wake = presets.days[1].wake_at;
    await click(row('design').querySelector('[aria-label="Snooze session"]'));
    const choices = [...$('[role=dialog]').querySelectorAll('.sf-snooze-grid .sf-snooze-choice')];
    assert.deepEqual(choices.map(node => node.getAttribute('aria-label')), ['In 1 hour', 'In 2 hours', 'In 4 hours', 'Tomorrow at 9:00', 'Monday at 9:00', 'In 1 week at 9:00']);
    const wakeAt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' }), day = date => `${weekday.format(date)} ${date.getDate()}`;
    assert.deepEqual(choices.map(node => [node.querySelector('.sf-snooze-label').textContent, node.querySelector('.sf-snooze-detail').textContent]), [
      ...presets.relative.map(preset => [preset.label, wakeAt.format(new Date(preset.wake_at * 1000))]),
      ['+1 day', day(new Date('2026-11-14T09:00:00'))], ['Monday', day(new Date('2026-11-16T09:00:00'))], ['+1 week', day(new Date('2026-11-20T09:00:00'))]]);
    assert.ok(choices.every(node => node.querySelector('.sf-snooze-detail').getAttribute('aria-hidden') === null), 'the second line is plain visible text');
    assert.ok(choices.every(node => /^Wakes /.test(node.getAttribute('aria-description'))));
    assert.ok(choices.every(node => !node.dataset.sfTip && !node.title && !node.closest('[data-sf-tip]')), 'snooze choices carry no tooltip');
    assert.ok(choices.every(node => !node.classList.contains('sf-snooze-span')), 'no merged button on a Friday');
    assert.equal($('[role=dialog] .sf-snooze-head .sf-menu-heading').textContent, row('design').querySelector('.sf-row-title').textContent, 'the title uses the session menu heading');
    assert.equal(!!$('[role=dialog] .sf-menu-title'), false);
    await click(button('Monday at 9:00'));
    assert.equal(mock.control.metadata.sessions.design.wake_at, wake);
    assert.equal(row('design').closest('section'), shelf('Snoozed'));
    assert.ok(button('Unsnooze'), 'the menu stays open with the new snooze'); assert.equal($('.sf-undo') === null, true);
    assert.equal(button('Undo'), undefined); assert.equal(button('Dismiss undo'), undefined);
    assert.equal(mock.calls.some(call => call[0] === 'open'), false);
  } finally { Date.now = realNow; }
});

for (const [when, labels, names, merged] of [
  ['2026-11-15T14:32:00', ['+1 day = Monday', '+1 week'], ['Tomorrow, Monday at 9:00', 'In 1 week at 9:00'], 0],
  ['2026-11-16T14:32:00', ['+1 day', 'Monday = +1 week'], ['Tomorrow at 9:00', 'Monday, in 1 week at 9:00'], 1]
]) test(`snooze day choices merge Monday with the choice it equals on ${when.slice(0, 10)}, into one button over two columns showing the date once`, async () => {
  const realNow = Date.now, now = new Date(when).getTime(); Date.now = () => now;
  try {
    await mount();
    const presets = flow.snoozePresets(now);
    await click(row('design').querySelector('[aria-label="Snooze session"]'));
    const days = [...$('[role=dialog]').querySelectorAll('.sf-snooze-day')];
    assert.deepEqual(days.map(node => node.querySelector('.sf-snooze-label').textContent), labels);
    assert.deepEqual(days.map(node => node.getAttribute('aria-label')), names);
    assert.deepEqual(days.map(node => node.classList.contains('sf-snooze-span')), labels.map((_, index) => index === merged));
    assert.equal(days[merged].querySelectorAll('.sf-snooze-detail').length, 1, 'the merged button shows its date once');
    assert.ok(/^Mon /.test(days[merged].querySelector('.sf-snooze-detail').textContent) || !/^en/.test(Intl.DateTimeFormat().resolvedOptions().locale));
    await click(days[merged]);
    assert.equal(mock.control.metadata.sessions.design.wake_at, presets.days[merged].wake_at);
    assert.equal(new Date(presets.days[merged].wake_at * 1000).getDay(), 1);
  } finally { Date.now = realNow; }
});

const parkedMeta = extra => ({ state: 'active', pinned: false, settled_at: null, wake_at: null, parked_at: 50, updated_at: 50, ...extra });

test('a park outranks pins like a snooze, yields to input, archive and unknown runtime, keeps working cards and sorts by last activity', () => {
  const rows = ['old', 'new', 'pin', 'busy', 'arch', 'wait'].map((id, index) => ({ id, archived: id === 'arch', last_active: index }));
  const metadata = { sessions: Object.fromEntries(rows.map(({ id }) => [id, parkedMeta({ pinned: id === 'pin' })])) };
  const live = [{ session_key: 'wait', status: 'waiting' }, { session_key: 'busy', status: 'working' }];
  const result = flow.buildSections(rows, metadata, live, { now: 100 });
  assert.deepEqual(result.parked.map(row => row.id), ['busy', 'pin', 'new', 'old']);
  assert.equal(result.parked[0].status, 'working');
  assert.deepEqual([result.archived.map(row => row.id), result.active.map(row => row.id)], [['arch'], ['wait']]);
  assert.deepEqual(result.pinned, []);
  assert.deepEqual(flow.buildSections(rows, metadata, live, { now: 100, runtimeKnown: false }).parked, []);
  assert.deepEqual(flow.SECTIONS.slice(-3), ['snoozed', 'parked', 'archived']);
});

test('metadata accepts a park only on an active row with a positive time, and each action is confirmed by its own readback', () => {
  const state = item => ({ version: 1, sessions: { s: { pinned: false, settled_at: null, wake_at: null, ...item } } });
  assert.ok(flow.validState(state({ state: 'active', parked_at: 5 })));
  assert.ok(flow.validState(state({ state: 'active', parked_at: null })));
  for (const item of [{ state: 'snoozed', wake_at: 9, parked_at: 5 }, { state: 'settled', settled_at: 1, parked_at: 5 }, { state: 'active', parked_at: 0 }, { state: 'active', parked_at: '5' }])
    assert.throws(() => flow.validState(state(item)), /Invalid/, JSON.stringify(item));
  const parkedState = state({ state: 'active', parked_at: 5 }), activeState = state({ state: 'active', parked_at: null });
  assert.equal(flow.verifyAction(parkedState, 's', { action: 'park' }), parkedState);
  assert.throws(() => flow.verifyAction(activeState, 's', { action: 'park' }), /did not confirm/);
  assert.throws(() => flow.verifyAction(parkedState, 's', { action: 'restore' }), /did not confirm/, 'an unpark is not confirmed while the park remains');
  assert.equal(flow.verifyAction(activeState, 's', { action: 'restore' }), activeState);
});

test('Indefinitely, after a rule at the end of the snooze menu, parks at once; the Parked card shows its last activity and Unpark returns it to Ready without a menu', async () => {
  await mount();
  assert.equal(shelf('Parked'), null, 'Parked appears only once it holds a session');
  await click(row('design').querySelector('[aria-label="Snooze session"]'));
  const park = $('[role=dialog] .sf-snooze-park');
  assert.equal(park.previousElementSibling.getAttribute('role'), 'separator');
  assert.equal(park.nextElementSibling, null, 'nothing follows it but an error');
  assert.deepEqual([button('Indefinitely').querySelector('.sf-snooze-label').textContent, button('Indefinitely').querySelector('.sf-snooze-detail').textContent], ['Indefinitely', '→ Parked']);
  await click(button('Indefinitely'));
  assert.ok(Number.isFinite(mock.control.metadata.sessions.design.parked_at));
  assert.equal(mock.control.metadata.sessions.design.wake_at, null);
  assert.equal($('[role=dialog]'), null, 'the snooze menu closes with its trigger');
  const card = row('design');
  assert.equal(card.closest('section'), shelf('Parked'));
  assert.equal(card.dataset.dimmed, 'true');
  assert.equal(card.querySelector('.sf-snooze-time'), null);
  assert.equal(card.querySelector('.sf-age').textContent, flow.relative(mock.control.rows.find(item => item.id === 'design').last_active, Date.now() / 1000));
  assert.equal(card.querySelector('[aria-label="Snooze session"]'), null);
  const unpark = card.querySelector('[aria-label="Unpark session"]');
  assert.equal(unpark.getAttribute('aria-haspopup'), null);
  assert.equal(unpark.querySelector('svg').dataset.icon, 'SquareParkingOff');
  await click(unpark);
  assert.equal(mock.control.metadata.sessions.design.parked_at, null);
  assert.equal(row('design').closest('section'), shelf('Ready'));
  assert.equal(shelf('Parked'), null);
  assert.equal($('[role=dialog]'), null);
  assert.equal(row('design').dataset.unread, 'false', 'no Woke marker');
  assert.equal(mock.calls.some(call => call[0] === 'open' || call[0] === 'new'), false);
});

test('archiving a parked session ends the park, so any unarchive restores it to Ready', async () => {
  mock.control.metadata.sessions.design = parkedMeta();
  await mount();
  await click(row('design').querySelector('[aria-label="Archive session"]'));
  assert.equal(row('design').closest('section'), shelf('Archived'));
  assert.equal(mock.control.metadata.sessions.design.parked_at, null, 'an unarchive from Desktop\'s own Archived Chats bypasses the sidebar');
  await click(row('design').querySelector('[aria-label="Unarchive session"]'));
  assert.equal(mock.control.metadata.sessions.design.parked_at, null);
  assert.equal(row('design').closest('section'), shelf('Ready'));
});

test('a parked session waiting for an answer shows in Ready and still offers Unpark', async () => {
  mock.control.metadata.sessions.design = parkedMeta();
  mock.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'waiting' });
  await mount();
  assert.equal(row('design').closest('section'), shelf('Ready'));
  assert.equal(shelf('Parked'), null, 'an empty Parked shelf takes no space');
  assert.equal(row('design').querySelector('[aria-label="Snooze session"]'), null);
  await click(row('design').querySelector('[aria-label="Unpark session"]'));
  assert.equal(mock.control.metadata.sessions.design.parked_at, null);
});

test('the Parked fold is the user\'s and is remembered like the other shelves', async () => {
  mock.control.metadata.sessions.design = parkedMeta();
  await mount();
  assert.equal(row('design').closest('section'), shelf('Parked'));
  await click(button('Parked (1)'));
  assert.equal(row('design'), null);
  const [, raw] = [...mock.storageData].find(([key]) => key.startsWith('["folds"'));
  assert.equal(JSON.parse(raw).parked, true);
  await remount();
  assert.equal(row('design'), null);
  await click(button('Parked (1)'));
  assert.ok(row('design'));
});

test('only the card that last opened a menu mounts a popover', async () => {
  await mount();
  const holders = () => all('.sf-row').filter(card => card.querySelector('[data-state]')).map(card => card.dataset.sessionId);
  assert.deepEqual(holders(), [], 'closed cards render bare buttons');
  await click(row('design').querySelector('[aria-label="Snooze session"]'));
  assert.deepEqual(holders(), ['design']);
  assert.equal(row('design').querySelector('[aria-label="Snooze session"]').dataset.state, 'open');
  await dismiss();
  // Keep the closed popover mounted so Radix can restore focus to its trigger.
  assert.deepEqual(holders(), ['design']);
  assert.equal(row('design').querySelector('[aria-label="Snooze session"]').dataset.state, 'closed');
  await click(button('Actions for Release notes'));
  assert.deepEqual(holders(), ['readme']);
  assert.equal($('[role=dialog]').getAttribute('aria-label'), 'Session actions');
  await dismiss();
});

test('menu triggers and their owning card retain open state until dismissal or successful action', async () => {
  await mount();
  for (const label of ['Filter sessions', 'New session']) {
    const trigger = button(label);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    await click(trigger); assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    await act(async () => $('[role=dialog]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  }
  const trigger = () => row('design').querySelector('[aria-label="Snooze session"]');
  await click(trigger());
  assert.equal(trigger().getAttribute('aria-expanded'), 'true'); assert.equal(row('design').dataset.menuOpen, 'true');
  mock.control.dropWrite = true;
  await click(button('In 1 hour'));
  assert.match($('[role=alert]').textContent, /did not confirm/);
  assert.equal(trigger().getAttribute('aria-expanded'), 'true'); assert.equal(row('design').dataset.menuOpen, 'true');
  mock.control.dropWrite = false;
  await dismiss();
  assert.equal(trigger().getAttribute('aria-expanded'), 'false'); assert.equal(row('design').dataset.menuOpen, 'false');
  await click(button('Actions for Sidebar layout'));
  assert.equal(row('design').dataset.menuOpen, 'true');
  assert.equal(button('Pin').querySelector('svg').dataset.icon, 'Pin');
  await click(button('Pin'));
  assert.equal(row('design').closest('section'), shelf('Pinned'));
  assert.equal(row('design').dataset.menuOpen, 'true'); assert.ok(button('Unpin'));
  assert.equal(button('Unpin').querySelector('svg[aria-hidden=true]').dataset.icon, 'PinOff');
  await click(button('Unpin'));
  assert.equal(row('design').closest('section'), shelf('Ready'));
  assert.equal(row('design').dataset.menuOpen, 'true'); assert.ok(button('Pin'));
  assert.equal(button('Pin').querySelector('svg').dataset.icon, 'Pin');
  await dismiss();
  assert.equal(row('design').dataset.menuOpen, 'false');
});

test('React archives and unarchives without Undo; archive-and-advance opens next', async () => {
  await mount(); await click(row('design').querySelector('[aria-label="Archive session"]'));
  assert.equal(row('design').closest('section'), shelf('Archived')); assert.equal(button('Undo'), undefined);
  await click(row('design').querySelector('[aria-label="Unarchive session"]')); assert.equal(row('design').closest('section'), shelf('Ready'));
  assert.equal(button('Undo'), undefined);
  await act(async () => row('design').querySelector('.sf-open').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))); await tick();
  assert.equal(row('design').closest('section'), shelf('Archived'));
  assert.ok(mock.calls.some(c => c[0] === 'open' && c[1] === 'approval'));
  mock.control.archiveReadError = true;
  await click(row('design').querySelector('[aria-label="Unarchive session"]'));
  assert.equal(row('design').closest('section'), shelf('Archived'));
  assert.equal(button('Undo'), undefined);
  assert.match($('[role=alert]').textContent, /fixture archive readback unavailable/);
});

test('React hover snooze preset and custom validation, no redundant context Restore', async t => {
  const now = new Date('2026-10-23T12:00:00').getTime();
  t.mock.method(Date, 'now', () => now);
  mock.reset();
  await mount(); await act(async () => row('design').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))); await tick();
  assert.ok($('[role=dialog]')); assert.equal(button('In 1 hour'), undefined);
  await dismiss(); await click(row('design').querySelector('[aria-label="Snooze session"]')); await click(button('In 1 hour'));
  assert.equal(row('design').closest('section'), shelf('Snoozed'));
  await click(button('Actions for Sidebar layout'));
  assert.equal(button('Restore to Ready'), undefined);
  assert.equal(button('Return to ready'), undefined);
  assert.equal(button('Unsnooze'), undefined);
  await dismiss();
  await click(row('design').querySelector('[aria-label="Snooze session"]')); await click(button('Unsnooze')); assert.equal(row('design').closest('section'), shelf('Ready'));
  assert.equal(row('design').dataset.menuOpen, 'true'); assert.equal(button('Unsnooze'), undefined);
  await input($('input[type=datetime-local]'), '2026-10-22T12:00');
  assert.equal(button('Snooze until chosen time'), undefined);
  assert.equal(button('Apply custom snooze').dataset.valid, 'false', 'a past time is not marked valid');
  const submitCustom = async () => {
    await act(async () => $('input[type=datetime-local]').closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await tick();
  };
  const beforeSubmit = mock.calls.length;
  await submitCustom();
  assert.deepEqual(mock.calls.slice(beforeSubmit).filter(call => call[0] === 'rest' && call[2]?.method === 'POST'), [], 'invalid direct submit must not send a mutation');
  assert.match($('[role=alert]')?.textContent ?? '', /future/);
  assert.equal(row('design').closest('section'), shelf('Ready'));
  await input($('input[type=datetime-local]'), '2026-10-24T12:00');
  assert.equal(button('Apply custom snooze').dataset.valid, 'true', 'a valid future time turns the checkmark green');
  await submitCustom();
  assert.equal(row('design').closest('section'), shelf('Snoozed'));
});

test('React waiting stays in headerless Ready and cannot be settled; secondary sections collapse', async () => {
  await mount(); assert.equal(button('Active (3)'), undefined); assert.ok(row('approval'));
  assert.equal(row('approval').querySelector('[aria-label="Archive session"]').disabled, true);
  await click(button('Actions for Approval request'));
  assert.equal([...$('[role=dialog]').querySelectorAll('button')].some(node => /^(?:Archive|Snooze)/.test(node.textContent)), false);
  await dismiss(); await click(button('Archived (1)')); assert.equal(row('archived') === null, true);
});

test('React runtime failure shows unknown without flooding Ready with native archives', async () => {
  mock.control.runtimeError = true; await mount();
  assert.match(document.body.textContent, /Runtime status unavailable/); assert.equal(row('archived').closest('section'), shelf('Archived'));
  assert.match(row('archived').querySelector('.sf-open').getAttribute('aria-label'), /status unknown/);
});

test('React failed runtime and archive polls keep last-known shelves while refusing idle-gated actions', async () => {
  await mount();
  const section = id => row(id).closest('section').getAttribute('aria-label');
  const before = Object.fromEntries(['root', 'snoozed', 'archived', 'design'].map(id => [id, section(id)]));
  assert.deepEqual(before, { root: 'Working', snoozed: 'Snoozed', archived: 'Archived', design: 'Ready' });
  assert.equal(row('design').querySelector('[aria-label="Archive session"]').disabled, false);
  mock.control.runtimeError = true; mock.control.archivesMissing = true; await refresh();
  assert.deepEqual(Object.fromEntries(Object.keys(before).map(id => [id, section(id)])), before);
  assert.match(document.body.textContent, /Runtime status unavailable.*fixture runtime disconnected\. Showing last known shelves/);
  assert.match(document.body.textContent, /Archives unavailable: fixture listing unavailable/);
  assert.match(row('design').querySelector('.sf-open').getAttribute('aria-label'), /status unknown/);
  assert.equal(row('design').querySelector('[aria-label="Archive session"]').disabled, true);
  assert.equal(row('archived').querySelector('[aria-label="Unarchive session"]').disabled, true, 'archive listing failure also makes native archive actions read-only');
  mock.control.archivesMissing = false; await refresh();
  const unarchive = row('archived').querySelector('[aria-label="Unarchive session"]');
  assert.equal(unarchive.disabled, false, 'a runtime-only outage still allows native Unarchive');
  assert.equal(row('archived').querySelector('[aria-label="Snooze session"]'), null);
  await click(unarchive);
  assert.equal(section('archived'), 'Ready');
  assert.equal(button('Undo'), undefined);
  mock.control.runtimeError = false; await refresh();
  await click(row('archived').querySelector('[aria-label="Archive session"]'));
  assert.deepEqual(Object.fromEntries(Object.keys(before).map(id => [id, section(id)])), before);
  assert.doesNotMatch(document.body.textContent, /Runtime status unavailable|Archives unavailable/);
  assert.equal(row('design').querySelector('[aria-label="Archive session"]').disabled, false);
});

test('React polls overlapping a plugin write retry instead of reporting Superseded', { timeout: 30_000 }, async t => {
  let release, reached; const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { reached = resolve; });
  const ctx = { ...mock.ctx, async rest(path, options) { if (options?.method === 'POST') { reached(); await gate; } return mock.ctx.rest(path, options); } };
  controller = flow.createController(ctx);
  root = createRoot($('#app'));
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(flow.HermesT3Sidebar, { ctx, controller }))); });
  await tick(); await tick();
  const scope = flow.captureScope(), queryKey = flow.scopeKey(scope), key = [...queryKey, 'sessions'];
  const state = () => mock.queryClient.getQueryState(key);
  assert.equal(state().fetchStatus, 'idle');
  assert.equal(row('design').querySelector('.sf-row-title').textContent, 'Sidebar layout');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const saving = controller.mutate(scope, 'design', { action: 'pin' });
  await started;
  let polling;
  const errors = /Superseded|Session list failed|saving a change|backend unavailable|Archives unavailable/;
  try {
    await act(async () => { polling = mock.queryClient.invalidateQueries({ queryKey }); });
    await act(async () => { t.mock.timers.tick(0); });
    assert.equal(state().fetchFailureCount, 1, 'the poll crossed the held writer and is waiting to retry');
    assert.equal(state().fetchStatus, 'fetching');
    assert.doesNotMatch(document.body.textContent, errors);
    assert.equal(row('root').closest('section').getAttribute('aria-label'), 'Working');
    mock.control.rows.find(item => item.id === 'design').title = 'Sidebar layout after retry';
  } finally {
    await act(async () => { release(); await saving; });
  }
  // Advance beyond retry backoff without making its length part of this test.
  await act(async () => { t.mock.timers.tick(60_000); await polling; });
  await act(async () => { t.mock.timers.tick(0); });
  assert.equal(state().fetchStatus, 'idle');
  assert.equal(state().status, 'success');
  assert.equal(row('design').querySelector('.sf-row-title').textContent, 'Sidebar layout after retry');
  assert.doesNotMatch(document.body.textContent, errors);
});

test('React missing backend is read-only without local fallback; list errors visible', async () => {
  mock.control.backendMissing = true; await mount(); assert.match(document.body.textContent, /Backend unavailable, read-only browsing/);
  assert.equal(row('design').querySelector('[aria-label="Archive session"]').disabled, true);
  await click(row('design').querySelector('.sf-open')); assert.ok(mock.calls.some(c => c[0] === 'open'));
  mock.control.listError = true; await refresh(); assert.match(document.body.textContent, /Session list failed/);
});

test('React older browsing uses bounded rich companion pages, never legacy RPC', async () => {
  mock.control.rows = [{ id: 'recent', title: 'Recent session', cwd: '/recent', message_count: 2 }];
  const page = '/sessions?offset=500&limit=500';
  const reads = [];
  await mount({ ...mock.ctx, async rest(path, options) {
    if (path === '/sessions?offset=0&limit=500') return { ...await mock.ctx.rest(path, options), has_more: true };
    if (path === page) {
      reads.push(path);
      if (reads.length === 1) throw new Error('fixture older page unavailable');
      return { profile: mock.host.state.profile.get(), sessions: [{ id: 'older', title: 'Older session', message_count: 2, project: { name: 'Older project' } }], offset: 500, limit: 500, has_more: false };
    }
    return mock.ctx.rest(path, options);
  } });
  const browse = () => button('Browse older sessions');
  assert.equal(row('older'), null); assert.deepEqual(reads, []);
  await click(browse());
  assert.match(document.body.textContent, /Older sessions could not load.*fixture older page unavailable/);
  assert.equal(row('older'), null); assert.deepEqual(reads, [page]);
  assert.equal(browse()?.disabled, false, 'the older-sessions button stays usable after the first page fails');
  await click(browse());
  assert.deepEqual(reads, [page, page]);
  assert.equal(row('older')?.querySelector('.sf-project-name')?.textContent, 'Older project');
  assert.equal(browse(), undefined, 'no older page remains');
  assert.ok(!mock.calls.some(call => call[0] === 'session.list'), 'never asks the legacy session.list RPC');
});

test('unknown project data is not mislabeled as detached by the project filter', () => {
  const result = flow.buildSections([{ id: 'unknown', _limited: true }, { id: 'detached', cwd: '' }], { sessions: {} }, [], { project: '' });
  assert.deepEqual(result.active.map(row => row.id), ['detached']);
});

test('empty-session labels require affirmative zero messages and never infer empty lineage history', () => {
  for (const title of [undefined, null, '', '  ', 'Untitled Session', '  untitled session  ', 'UNTITLED SESSION']) {
    assert.equal(flow.isEmptySession({ id: 'empty', title, preview: '  ', message_count: 0 }), true);
  }
  for (const row of [
    { message_count: undefined }, { message_count: null }, { message_count: '0' }, { message_count: -1 }, { message_count: 1 }, { message_count: Infinity },
    { message_count: 0, title: 'Actual project notes' }, { message_count: 0, preview: 'A user message' },
    { message_count: 0, _lineage_root_id: 'ancestor' }, { message_count: 0, _lineage_ids: ['ancestor', 'empty'] }, { message_count: 0, resolved_id: 'next-tip' }
  ]) assert.equal(flow.isEmptySession({ id: 'empty', ...row }), false, JSON.stringify(row));
  assert.equal(flow.isEmptySession({ id: 'empty', message_count: 0, _lineage_ids: ['empty'] }), true);
  assert.equal(flow.isEmptySession({ id: 'empty' }, [{ message_count: 0 }]), true);
  assert.equal(flow.isEmptySession({ id: 'empty', message_count: 5 }, [{ message_count: 0 }]), false, 'stored history overrides runtime zero');
  assert.equal(flow.isEmptySession({ id: 'empty', message_count: 0 }, [{ message_count: 1 }]), false, 'runtime content overrides stale zero');
  assert.equal(flow.isEmptySession({ id: 'empty' }, [{ message_count: 0, title: 'Real live title' }]), false);
});

test('empty-session runtime evidence must match the qualified row and be available', () => {
  const rows = [{ id: 'fresh', title: 'Untitled Session' }, { id: 'unknown' }, { id: 'history', message_count: 3 }];
  const live = [{ session_key: 'fresh', status: 'idle', message_count: 0 }, { session_key: 'history', status: 'idle', message_count: 0 }];
  const sections = flow.buildSections(rows, { sessions: {} }, live);
  assert.deepEqual(sections.active.map(row => [row.id, row.newSession]).sort(), [['fresh', true], ['history', false], ['unknown', false]]);
  assert.ok(flow.buildSections(rows, { sessions: {} }, live, { runtimeKnown: false }).active.every(row => !row.newSession));
  assert.equal(flow.buildSections(rows, { sessions: {} }, live, { query: 'New session' }).active[0].id, 'fresh');
});

test('draft-bearing empty cards use New session consistently and retain genuine projects and later history', async () => {
  mock.control.rows = [
    { id: 'empty', title: 'Untitled Session', message_count: 0 },
    { id: 'project-empty', message_count: 0, cwd: '/docs', project: { name: 'Docs', icon: 'tools' } },
    { id: 'unknown', title: 'Untitled Session' },
    { id: 'content', message_count: 0, preview: 'Existing conversation' },
    { id: 'named', message_count: 0, title: 'Important notes' },
    { id: 'compressed', message_count: 0, _lineage_root_id: 'ancestor', _lineage_ids: ['ancestor', 'compressed'] }
  ];
  mock.control.live = []; mock.control.metadata = { version: 1, sessions: {} };
  mock.control.drafts.empty = 'Unsent task'; mock.control.drafts['project-empty'] = 'Unsent project task';
  await mount();
  const fresh = row('empty');
  assert.equal(fresh.querySelector('.sf-row-title').textContent, 'New session');
  assert.equal(fresh.querySelector('.sf-open').getAttribute('aria-label'), 'New session');
  assert.match(fresh.querySelector('.sf-open').dataset.sfTip, /^New session\n/);
  assert.equal(fresh.querySelector('.sf-project-name') === null, true);
  assert.ok(fresh.querySelector('[aria-label="Actions for New session"]'));
  assert.equal(row('project-empty').querySelector('.sf-project-name').textContent, 'Docs');
  for (const id of ['unknown', 'content', 'named', 'ancestor']) {
    assert.notEqual(row(id).querySelector('.sf-row-title').textContent, 'New session', id);
    assert.equal(row(id).querySelector('.sf-project-name').textContent, 'Project unavailable', id);
  }
  await click(fresh.querySelector('[aria-label="Actions for New session"]'));
  assert.equal($('[role=dialog] .sf-menu-heading').textContent, 'New session');
  await click(button('Pin')); assert.equal(row('empty').closest('section'), shelf('Pinned'));
  assert.equal($('.sf-undo') === null, true); assert.equal(button('Undo'), undefined);
  Object.assign(mock.control.rows[0], { message_count: 1, title: 'First task', preview: 'A real message' }); await refresh();
  assert.equal(row('empty').querySelector('.sf-row-title').textContent, 'First task');
});

test('project filter opens direct native-icon choices, marks selection and restores the default icon', async () => {
  for (const row of mock.control.rows.filter(item => item.cwd === '/projects/docs')) row.project = { name: 'Docs', icon: 'tools', color: '#123456' };
  mock.control.rows.push({ id: 'fallback', cwd: '/unregistered/folder' }, { id: 'unknown' });
  Object.assign(mock.control.projects.find(project => project.path === '/projects/docs'), { label: 'Docs', icon: 'tools', color: '#123456' });
  mock.control.projects.push({ id: '/unregistered/folder', label: '/unregistered/folder', path: '/unregistered/folder' });
  await mount();
  const trigger = button('Filter sessions');
  assert.equal(trigger.dataset.filtered, 'false'); assert.equal(trigger.querySelector('.sf-project-icon') === null, true);
  const defaultIcon = trigger.querySelector('path').getAttribute('d');
  await click(trigger);
  assert.equal($('[role=dialog]').getAttribute('aria-label'), 'Session filters');
  assert.equal($('select') === null, true); assert.equal(button('Refresh sessions'), undefined);
  assert.equal(button('All projects').getAttribute('aria-pressed'), 'true');
  assert.equal(button('Filter by Docs').querySelector('.sf-project-name').textContent, 'Docs');
  assert.equal(button('Filter by /unregistered/folder').querySelector('.sf-project-name').textContent, '/unregistered/folder');
  assert.equal(button('Filter by No project'), undefined, 'unknown workspace is not a detached project');
  assert.ok(button('Filter by Docs').querySelector('[data-codicon="tools"]'));
  assert.equal(all('[role=dialog] [aria-label="Filter by Docs"]').length, 1);
  await click(button('Filter by Docs')); assert.equal($('[role=dialog]') === null, true);
  assert.equal(trigger.dataset.filtered, 'true'); assert.equal(trigger.title, 'Filter sessions: Docs');
  assert.ok(trigger.querySelector('.sf-project-icon [data-codicon="tools"]'));
  assert.equal(trigger.querySelector('.sf-project-icon').style.color, 'rgb(18, 52, 86)');
  assert.ok(row('readme')); assert.equal(row('design') === null, true);
  await click(trigger); assert.equal(button('Filter by Docs').getAttribute('aria-pressed'), 'true');
  assert.equal(button('All projects').getAttribute('aria-pressed'), 'false');
  await click(button('All projects')); assert.equal($('[role=dialog]') === null, true);
  assert.equal(trigger.dataset.filtered, 'false'); assert.equal(trigger.title, 'Filter sessions');
  assert.equal(trigger.querySelector('path').getAttribute('d'), defaultIcon); assert.ok(row('design'));
});

test('project filter uses emoji glyphs and cwd fallbacks and resets on source changes', async () => {
  mock.control.rows = [{ id: 'emoji', cwd: '/emoji', project: { name: 'Emoji project', icon: '🌿' } }, { id: 'fallback', cwd: '/only/path' }];
  mock.control.projects = [{ id: '/emoji', label: 'Emoji project', path: '/emoji', icon: '🌿' }, { id: '/only/path', label: '/only/path', path: '/only/path' }];
  mock.control.live = []; await mount();
  await click(button('Filter sessions')); await click(button('Filter by Emoji project'));
  assert.equal(button('Filter sessions').querySelector('.sf-project-icon').textContent, '🌿');
  await click(button('Filter sessions')); await click(button('Filter by /only/path'));
  assert.equal(button('Filter sessions').title, 'Filter sessions: /only/path');
  assert.ok(button('Filter sessions').querySelector('[data-codicon="folder"]'));
  assert.ok(row('fallback')); assert.equal(row('emoji') === null, true);
  await act(async () => mock.switchScope('source-b')); await tick(); await tick();
  assert.equal(button('Filter sessions').dataset.filtered, 'false'); assert.ok(row('emoji'));
});

test('scope change after POST prevents wrong-source readback or cache publication', async () => {
  let scope = { connectionId: 'a', profile: 'default', epoch: 1 }; const original = { ...scope }; const paths = [];
  controller = flow.createController({ rest: async (path, options) => { paths.push(path); scope = { ...scope, connectionId: 'b', epoch: 2 }; return { version: 1, sessions: {} }; } }, mock.queryClient, { capture: () => scope });
  await assert.rejects(controller.mutate(original, 'design', { action: 'settle' }), /Source\/profile changed/);
  assert.deepEqual(paths, ['/sessions/design']); assert.equal(mock.queryClient.getQueryData([...flow.scopeKey(original), 'metadata']), undefined);
});

test('React route switch resets scoped metadata without Undo or cross-source cache collision', async () => {
  await mount(); await click(row('design').querySelector('[aria-label="Snooze session"]')); await click(button('In 1 hour')); assert.equal(button('Undo'), undefined);
  await act(async () => { mock.control.metadata = { version: 1, sessions: {} }; mock.switchScope('source-b', 'default'); }); await tick(); await tick();
  assert.equal(button('Undo'), undefined); assert.equal(row('design').closest('section'), shelf('Ready'));
  const keys = mock.queryClient.getQueryCache().getAll().map(q => q.queryKey); assert.ok(keys.some(key => key[1] === 'source-b'));
});

function focusedHost(t) {
  const { host } = mock, { state } = host;
  state.gatewayProfile = mock.atom('default');
  const routes = ['source-a', 'source-b'].flatMap(connectionId => ['default', 'work'].map(profile => ({ connectionId, profile, targetProfile: profile, mode: 'remote' })));
  const discover = t.mock.method(host, 'profileRoutes', async id => routes.filter(route => !id || route.connectionId === id));
  plugin.register(mock.ctx);
  const disposers = mock.control.disposers;
  t.after(() => { for (const dispose of disposers) dispose(); delete state.gatewayProfile; });
  return { state, discover, routes };
}

test('same-owner reactivation without a gateway event refreshes the mounted pane', async t => {
  focusedHost(t);
  await mount();
  assert.match(row('design').textContent, /Sidebar layout/);
  await act(async () => {
    mock.control.rows.find(item => item.id === 'design').title = 'Reactivated';
    mock.switchScope('source-a', 'default');
  });
  await tick(); await tick();
  assert.match(row('design').textContent, /Reactivated/);
});

test('focused REST follows a tile across same-profile connections without moving the gateway', async t => {
  const { state, discover } = focusedHost(t);
  await mount();
  const initial = flow.captureScope();
  assert.match(row('design').textContent, /Sidebar layout/);
  discover.mock.resetCalls();
  await act(async () => {
    mock.control.rows.find(item => item.id === 'design').title = 'Second connection';
    state.focusedSessionOwner.set({ connectionId: 'source-b', profile: 'default' });
  });
  await tick(); await tick();
  assert.match(row('design').textContent, /Second connection/);
  assert.equal(row('design').dataset.current, 'true');
  assert.ok(discover.mock.calls.length && discover.mock.calls.every(call => call.arguments[0] === 'source-b'));
  await assert.rejects(controller.mutate(initial, 'design', { action: 'pin' }), /Source\/profile changed/);
  assert.equal(mock.calls.some(call => call[1] === '/sessions/design'), false);
  await act(async () => { state.focusedSessionOwner.set(null); state.profile.set('remembered-but-ambiguous'); });
  await tick();
  assert.equal(flow.captureScope().connectionId, 'source-a');
  assert.equal(flow.captureScope().profile, 'default');
  assert.throws(() => controller.check(initial), /Source\/profile changed/, 'focus left and returned without a socket activation');
});

test('off-gateway opens, project reads and project creation all use the focused route', async t => {
  const { state, routes, discover } = focusedHost(t);
  controller = flow.createController(mock.ctx);
  for (const route of routes.filter(r => r.connectionId !== 'source-a' || r.profile !== 'default')) {
    state.focusedSessionOwner.set({ connectionId: route.connectionId, profile: route.profile });
    state.profile.set(route.profile);
    const scope = flow.captureScope();
    mock.calls.length = 0;
    await controller.open(scope, { id: 'design' });
    await controller.projects(scope);
    await controller.projectCreationTimes(scope);
    discover.mock.resetCalls();
    await controller.newChat(scope, { id: 'p', path: '/p' }, 'key');
    assert.equal(discover.mock.calls.length, 1, 'one route for the entire workspace handoff');
    assert.deepEqual(mock.calls.filter(c => c[0] === 'open').map(c => c[2].route), [route, route]);
    assert.deepEqual(mock.calls.filter(c => c[0].startsWith('request')).map(c => c.slice(0, 3)),
      ['projects.tree', 'projects.list', 'session.create', 'session.cwd.set'].map(method => ['requestProfile', route, method]));
  }
});

test('a remote alias pins project writes, moves and title commands to the served profile, not the socket default', async t => {
  const { state, routes } = focusedHost(t);
  const route = routes.find(r => r.connectionId === 'source-b' && r.profile === 'work');
  route.targetProfile = 'served';
  state.focusedSessionOwner.set({ connectionId: 'source-b', profile: 'work' });
  mock.control.runtimeProfile = 'served'; mock.control.workspaceOverride = { profile: 'served' };
  mock.control.autotitler = true; mock.control.live = [];
  controller = flow.createController(mock.ctx);
  const scope = flow.captureScope(), project = { id: '/inferred', cwd: '/inferred', name: 'Inferred' };
  await controller.updateProject(scope, project, { name: 'Registered' });
  await controller.updateProject(scope, project, { icon: 'rocket' });
  const row = { ...mock.control.rows.find(item => item.id === 'design'), status: 'idle' };
  mock.control.projects.push({ id: 'target', name: 'Target', path: '/target' });
  await controller.moveProject(scope, row, { id: 'target:/target', path: '/target' });
  assert.equal(await controller.autotitlerAvailable(scope), true);
  await controller.autotitlerRename(scope, row);
  const calls = mock.calls.filter(c => c[0] === 'requestProfile');
  for (const method of ['projects.list', 'projects.create', 'projects.update', 'projects.get', 'session.workspace.move', 'commands.catalog', 'command.dispatch']) {
    const sent = calls.filter(c => c[2] === method);
    assert.ok(sent.length && sent.every(c => c[1] === route && c[3].profile === 'served'), method);
  }
});

test('a shared gateway receives the explicit profile through discovery, canonical creation and workspace confirmation', async t => {
  const { state, discover } = focusedHost(t);
  state.gatewayProfile.set('work'); state.profile.set('work');
  state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'work' });
  controller = flow.createController(mock.ctx);
  const scope = flow.captureScope(), rpc = mock.host._rpc;
  t.mock.method(mock.host, '_rpc', (method, params) => {
    if (method === 'session.create' && params.close_on_disconnect === false) throw new Error('Canonical gateway does not support explicit session options');
    return rpc(method, params);
  });
  await controller.projects(scope);
  await controller.projectCreationTimes(scope);
  await controller.newChat(scope, { id: 'p', path: '/p' }, 'key');
  assert.deepEqual(mock.calls.filter(c => c[0] === 'request').map(c => [c[2], c[3].profile]),
    ['projects.tree', 'projects.list', 'session.create', 'session.create', 'session.cwd.set'].map(method => [method, 'work']));
  assert.equal(discover.mock.calls.length, 0);
});

test('Webapp relay requires an exact reachable roster entry when profileRoutes lists only local agents', async t => {
  const { state, discover } = focusedHost(t);
  const local = { connectionId: 'local', profile: 'default', targetProfile: 'default', mode: 'local' };
  const relay = { connectionId: 'relay', profile: 'default', targetProfile: 'default', connectionKind: 'remote' };
  state.focusedSessionOwner.set(relay);
  discover.mock.mockImplementation(async () => [local]);
  const source = { connectionId: 'relay', reachable: true };
  mock.host.agents = async () => ({ agents: [local, relay], sources: [source] });
  t.after(() => { delete mock.host.agents; });
  controller = flow.createController(mock.ctx);
  const scope = flow.captureScope();
  await controller.open(scope, { id: 'design' });
  assert.deepEqual(mock.calls.find(c => c[0] === 'open')[2].route, { ...local, connectionId: 'relay', mode: 'remote' });
  source.reachable = false;
  await assert.rejects(controller.projects(scope), /route is unavailable/);
  source.reachable = true; relay.reachable = false;
  await assert.rejects(controller.projects(scope), /route is unavailable/);
});

test('a project handoff cannot follow a moving socket while the original tile stays focused', async t => {
  const { state } = focusedHost(t);
  controller = flow.createController(mock.ctx);
  mock.control.afterOpen = () => state.gatewayProfile.set('other');
  await assert.rejects(controller.newChat(flow.captureScope(), { id: 'p', path: '/p' }, 'key'), /Source\/profile changed/);
  assert.equal(mock.calls.some(call => call[2] === 'session.cwd.set'), false);
});

test('a cold Webapp refreshes missing local profile names, never substituting a same-name remote', async t => {
  const { state, discover } = focusedHost(t);
  const local = { connectionId: 'local', profile: 'work', targetProfile: 'work', mode: 'local' };
  state.focusedSessionOwner.set(local);
  state.profile.set('work');
  controller = flow.createController(mock.ctx);
  const scope = flow.captureScope();
  await assert.rejects(controller.open(scope, { id: 'design' }), /route is unavailable/);
  assert.equal(mock.calls.some(call => call[0] === 'open'), false);
  discover.mock.mockImplementation(async id => id ? [] : [local]);
  await controller.open(scope, { id: 'design' });
  assert.deepEqual(mock.calls.find(call => call[0] === 'open')[2].route, local);
});

test('async route discovery fences list/new across switches and ABA', async () => {
  for (const method of ['list', 'newChat']) {
    for (const aba of [false, true]) {
      const original = { connectionId: 'a', profile: 'default', epoch: 1 }; let current = original, finish; const effects = [];
      const c = flow.createController({ rest: async () => { effects.push('rest'); } }, mock.queryClient, {
        capture: () => current, routes: () => new Promise(resolve => { finish = resolve; }),
        host: { listPersistedSessions: () => effects.push('list'), openSession: () => effects.push('open'), newChat: () => effects.push('new') }
      });
      const pending = method === 'list' ? c.list(original) : c.newChat(original);
      current = aba ? { ...original, epoch: 3 } : { ...original, connectionId: 'b', epoch: 2 };
      finish([{ connectionId: 'a', profile: 'default' }]);
      await assert.rejects(pending, /Source\/profile changed/); assert.deepEqual(effects, method === 'list' ? ['rest'] : []); c.dispose();
    }
  }
});

test('open and project creation refuse a captured scope that a switch or ABA has replaced, before any native action', async () => {
  for (const aba of [false, true]) {
    const original = { connectionId: 'a', profile: 'default', epoch: 1 }; const effects = [];
    const current = aba ? { ...original, epoch: 3 } : { ...original, connectionId: 'b', epoch: 2 };
    const c = flow.createController({}, mock.queryClient, { capture: () => current, routes: () => { effects.push('routes'); return new Promise(() => {}); },
      host: { openSession: () => effects.push('open'), request: async method => effects.push(method) } });
    await assert.rejects(c.open(original, { id: 'same-id' }), /Source\/profile changed/);
    await assert.rejects(c.newChat(original, { id: 'p', path: '/p' }, 'key'), /Source\/profile changed/);
    assert.deepEqual(effects, []); c.dispose();
  }
});

test('open targets the active backend without a route; new preserves exact source route despite same profile collisions', async () => {
  const scope = { connectionId: 'a', profile: 'alias', epoch: 1 };
  const route = { connectionId: 'a', profile: 'alias', targetProfile: 'actual', mode: 'remote' }, calls = [];
  const c = flow.createController({}, mock.queryClient, { capture: () => scope,
    routes: async () => [{ ...route, connectionId: 'b' }, route],
    host: { openSession: async (...args) => calls.push(args), newChat: (...args) => calls.push(args) } });
  await c.open(scope, { id: 'root', resolved_id: 'tip' }); await c.newChat(scope);
  assert.deepEqual(calls, [['tip', { profile: 'alias', intent: 'in-place' }], [route]]); c.dispose();
});

test('foreign runtime profile cannot inject rows or contaminate matching stored id', async () => {
  mock.control.runtimeProfile = 'other';
  mock.control.live = [{ session_key: 'design', status: 'waiting' }, { session_key: 'foreign', status: 'working' }];
  await mount(); assert.equal(row('foreign') === null, true);
  assert.match(row('design').textContent, /\?/); assert.doesNotMatch(row('design').textContent, /Waiting/);
  assert.ok(!mock.calls.some(c => c[0] === 'session.active_list'));
});

test('a local scope (no connection id) owns the focus Desktop attributes to the local connection, and only that one', async () => {
  const scope = { connectionId: null, profile: 'default', epoch: 1 }, atom = value => ({ get: () => value });
  for (const [owner, expected] of [[{ connectionId: 'local', profile: 'default' }, true], [{ connectionId: null, profile: 'default' }, false], [{ connectionId: 'local', profile: 'other' }, false]]) {
    const c = flow.createController({ storage: mock.ctx.storage }, mock.queryClient, { capture: () => scope, routes: async () => [],
      host: { composer: { getDraft: async () => 'typed text' }, state: { focusedStoredSessionId: atom('design'), focusedSessionOwner: atom(owner) } } });
    assert.equal(await c.hasDraft(scope, { id: 'design' }), expected, JSON.stringify(owner)); c.dispose();
  }
});

test('a route whose target profile is empty serves the scope\'s own profile: /runtime naming it is accepted, one naming the empty profile refused', async () => {
  // Desktop uses an empty targetProfile for the current profile, so nullish coalescing is not equivalent to a truthiness check.
  const scope = { connectionId: 'source-a', profile: 'own', epoch: 3 };
  for (const [profile, accepted] of [['own', true], ['', false]]) {
    const c = flow.createController({ rest: async () => ({ profile, sessions: [] }) }, mock.queryClient, { capture: () => scope, routes: async () => [{ ...scope, targetProfile: '' }], host: {} });
    try {
      if (accepted) assert.deepEqual(await c.runtime(scope), { profile: 'own', sessions: [] });
      else await assert.rejects(c.runtime(scope), /Invalid current-profile listing response/);
    } finally { c.dispose(); }
  }
});

test('focused stored tile identity, not runtime id, selects row only for matching owner', async () => {
  await mount(); assert.equal(row('design').dataset.current, 'true');
  await act(async () => { mock.host.state.focusedSessionOwner.set({ connectionId: 'foreign', profile: 'default' }); });
  assert.equal(row('design').dataset.current, 'false');
  await act(async () => {
    mock.host.state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'default' });
    mock.host.state.focusedStoredSessionId.set('old');
  });
  assert.equal(row('root').dataset.current, 'true'); assert.equal(row('design').dataset.current, 'false');
});

test('search reveals collapsed shelf hits and preserves collapsed preference on clearing', async () => {
  await mount(); await click(button('Working (1)')); assert.equal(row('root') === null, true);
  await input($('input[type=search]'), 'Runtime classification'); assert.ok(row('root'));
  assert.doesNotMatch(document.body.textContent, /No matching sessions/);
  await input($('input[type=search]'), ''); assert.equal(row('root') === null, true);
});

test('501st organized session survives remount and keeps rich project filtering after due wake', async () => {
  mock.control.rows = Array.from({ length: 500 }, (_, i) => ({ id: `recent${i}`, title: `Recent ${i}` }));
  mock.control.extra = [{ id: 'old-tip', _lineage_root_id: 'old-root', _lineage_ids: ['old-root', 'old-tip'], title: 'Old project session', cwd: '/old-project', git_branch: 'retained' }];
  mock.control.projects.push({ id: '/old-project', label: '/old-project', path: '/old-project' });
  await mount(); await click(button('Browse older sessions'));
  await click(row('old-root').querySelector('[aria-label="Archive session"]'));
  await act(async () => root.unmount()); root = null; controller.dispose(); mock.queryClient.clear();
  await mount(); assert.equal(row('old-root').closest('section'), shelf('Archived'));
  await click(row('old-root').querySelector('[aria-label="Unarchive session"]'));
  mock.control.metadata.sessions['old-root'] = { state: 'snoozed', pinned: false, wake_at: 1, settled_at: null, updated_at: 1 };
  await refresh(); assert.equal(row('old-root').closest('section'), shelf('Ready'));
  await click(button('Filter sessions')); await click(button('Filter by /old-project'));
  assert.ok(row('old-root')); assert.equal(all('.sf-row').length, 1);
});

test('SDK fallback below the limit reports loaded and available counts, not a cap', async () => {
  mock.control.sessionsMissing = true; mock.control.total = 270; await mount();
  assert.ok(row('design'));
  assert.match(document.body.textContent, /Read-only SDK browsing: \d+ loaded of 270 available/);
  assert.doesNotMatch(document.body.textContent, /capped at/);
  assert.equal(button('Browse older sessions'), undefined);
});

test('SDK fallback keeps 500 rich rows and discloses unavailable older organized recovery', async () => {
  mock.control.rows.find(item => item.id === 'design').project.name = 'Fallback project';
  mock.control.sessionsMissing = true; mock.control.total = 900; await mount();
  assert.equal(row('design')?.querySelector('.sf-project-name')?.textContent, 'Fallback project');
  assert.match(document.body.textContent, /capped at 500 of 900/);
  assert.equal(button('Browse older sessions'), undefined);
});


test('card metadata uses native project, provider and token totals without model inference', async () => {
  mock.control.rows[1].project.icon = '⚙';
  await mount();
  const card = row('design');
  assert.equal(card.querySelector('.sf-project-icon').textContent, '⚙');
  assert.equal(card.querySelector('.sf-project-name').textContent, 'hermes-t3sidebar');
  assert.equal(card.querySelector('.sf-token').textContent, '2K');
  assert.ok(card.querySelector('[data-provider-mark="openai-codex"]'));
  assert.deepEqual([...row('pinned').querySelector('.sf-project').children].map(el => el.className), ['sf-project-icon', 'sf-project-name']);
  assert.equal(shelf('Pinned').querySelectorAll(':scope > .sf-pinned-mark').length, 1);
  assert.equal(flow.compactTokens({ input_tokens: 1000, output_tokens: 250 }), '1K');
  assert.equal(flow.compactTokens({ total_tokens: null, input_tokens: null, output_tokens: null }), '—');
});

test('native project icon identifiers render as Codicons while emoji and pin order survive', async () => {
  mock.control.rows[1].project.icon = 'tools';
  mock.control.rows[1].project.color = '#123456';
  mock.control.rows[2].project = { name: 'Home', is_home: true, icon: null };
  mock.control.metadata.sessions.snoozed.pinned = true;
  await mount();
  assert.ok(row('design').querySelector('.sf-project-icon [data-codicon="tools"]'));
  assert.equal(row('design').querySelector('.sf-project-icon').textContent, '');
  assert.ok(row('readme').querySelector('.sf-project-icon [data-codicon="home"]'));
  assert.equal(row('snoozed').closest('section').getAttribute('aria-label'), 'Snoozed');
  assert.deepEqual([...row('snoozed').querySelector('.sf-project').children].map(el => el.className), ['sf-project-icon', 'sf-pin', 'sf-project-name']);
});

test('Working, Snoozed and Archived share dimming but Ready attention does not', async () => {
  await mount();
  for (const id of ['root', 'snoozed', 'archived']) assert.equal(row(id).dataset.dimmed, 'true', id);
  for (const id of ['approval', 'design', 'pinned']) assert.equal(row(id).dataset.dimmed, 'false', id);
});

test('missing project/provider/tokens remain neutral even when model resembles a provider', async () => {
  Object.assign(mock.control.rows[1], { project: null, provider: null, model: 'openai/gpt-fixture', total_tokens: null, input_tokens: null, output_tokens: null });
  await mount(); const card = row('design');
  assert.equal(card.querySelector('.sf-project-name').textContent, 'Project unavailable');
  assert.equal(card.querySelector('.sf-provider') === null, true);
  assert.equal(card.querySelector('.sf-token').textContent, '—');
  assert.equal(card.querySelector('[data-provider-mark]') === null, true);
});

test('provider icons stay absent until a supported concrete provider arrives and clear when it is lost', async () => {
  mock.control.rows[1].provider = null;
  await mount();
  const supported = ['openai-codex', 'anthropic', 'gemini', 'openai-api', 'vertex', 'nous', 'deepseek', 'fw', 'solar', 'openrouter', 'xai-oauth', 'dashscope-cn', 'muse'];
  for (const provider of [null, '', 'auto', 'unknown', 'unsupported-provider', 'constructor', '__proto__', 'hasOwnProperty', 'router', ...supported, null]) {
    mock.control.rows[1].provider = provider;
    await refresh();
    const mark = row('design').querySelector('.sf-provider');
    if (supported.includes(provider)) {
      assert.equal(mark.getAttribute('aria-label'), `Provider: ${provider}`);
      assert.ok(mark.querySelector(`[data-provider-mark="${provider}"] path`));
    } else assert.equal(mark === null, true, `no placeholder or spacer for ${provider}`);
    assert.equal(row('design').querySelector('.sf-token').textContent, '2K');
  }
});

test('cron excluded from recent, extra, organized, runtime and SDK fallback rows', async () => {
  const cron = { id: 'cron-fixture', title: 'Do not display', source: 'cron' };
  assert.deepEqual(flow.mergeRows([cron], [{ ...cron, id: 'extra' }], [{ ...cron, session_key: 'live' }]), []);
  assert.deepEqual(Object.values(flow.buildSections([cron], { sessions: { 'cron-fixture': { state: 'settled', pinned: true } } }, [])).flat(), []);
  mock.control.rows.push(cron); mock.control.sessionsMissing = true; await mount(); assert.equal(row('cron-fixture') === null, true);
});

test('empty Pinned has no cards or heading while Ready and all secondary categories remain', async () => {
  mock.control.metadata.sessions.pinned.pinned = false; await mount();
  // Compare scalars; formatting a jsdom element in a failed assertion can exhaust the heap.
  assert.equal(shelf('Pinned').dataset.populated, 'false');
  assert.equal(shelf('Pinned').querySelectorAll('.sf-row, .sf-section-toggle, .sf-empty').length, 0);
  for (const name of ['Ready', 'Working', 'Snoozed', 'Archived']) assert.ok(shelf(name));
});

test('public native tree always includes synthetic Home and expands multiple folder paths', async () => {
  mock.control.projects = [{ id: 'p_multi', label: 'Multi', path: null, icon: 'tools', color: '#123456', repos: [{ path: '/fixture/one' }, { path: '/fixture/two' }] }];
  controller = flow.createController(mock.ctx); const result = await controller.projects(flow.captureScope());
  assert.deepEqual(result.projects[0], { id: '__no_project__', name: 'Home', path: null, isNoProject: true });
  assert.deepEqual(result.projects.slice(1).map(p => p.path), ['/fixture/one', '/fixture/two']);
  assert.ok(result.projects.slice(1).every(p => p.icon === 'tools' && p.color === '#123456'));
  assert.deepEqual(mock.calls.find(c => c[2] === 'projects.tree').slice(0, 2), ['request', null], 'the tree comes from the active backend without a route');
});

test('new-session picker renders native project icons without Home or its warning', async () => {
  mock.control.projects = [{ id: 'p_infra', label: 'Infra', path: '/fixture/infra', icon: 'tools', color: '#123456' }];
  await mount(); await click(button('New session'));
  const infra = button('New session in Infra');
  assert.ok(infra.querySelector('.sf-project-icon [data-codicon="tools"]'));
  assert.equal(infra.querySelector('.sf-project-name').textContent, 'Infra');
  assert.equal(infra.querySelector('.sf-project-path').textContent, '/fixture/infra');
  assert.equal(button('New session in Home'), undefined);
  assert.doesNotMatch($('[role=dialog]').textContent, /Home|detached|unavailable/);
  assert.equal(mock.calls.some(c => c[2] === 'session.create'), false);
});

test('unsupported Add project is absent while the existing-project picker remains available', async () => {
  await mount();
  assert.equal(Boolean(button('Add project')), false);
  await click(button('New session')); assert.ok(button('New session in Synthetic Sidebar'));
  assert.equal(button('New session in Home'), undefined);
  assert.equal(mock.calls.some(c => c[2] === 'session.create'), false);
  assert.equal(button('Cancel'), undefined);
  await dismiss();
});

test('Home-only native project trees show no usable projects and retain the creation guard', async () => {
  mock.control.projects = [{ id: '__no_project__', label: 'Home', isNoProject: true }];
  await mount(); await click(button('New session'));
  assert.match($('[role=dialog]').textContent, /No projects available/);
  assert.doesNotMatch($('[role=dialog]').textContent, /Home|Home remains/);
  assert.equal(button('New session in Home'), undefined);
  const { projects } = await controller.projects(flow.captureScope());
  await assert.rejects(controller.newChat(flow.captureScope(), projects[0], 'guard-test'), /Home creation is unavailable/);
  assert.equal(mock.calls.some(call => call[2] === 'session.create'), false);
});

test('named project uses the active backend create/open/cwd contract and stable key, not native newChat or a prompt', async () => {
  await mount(); await click(button('New session')); await click(button('New session in Synthetic Sidebar'));
  const create = mock.calls.find(c => c[2] === 'session.create');
  assert.deepEqual(create.slice(0, 2), ['request', null]);
  assert.deepEqual({ ...create[3], idempotency_key: 'stable' }, { source: 'desktop', profile: 'default', cwd: '/projects/hermes-t3sidebar', cwd_explicit: true, close_on_disconnect: false, idempotency_key: 'stable' });
  const open = mock.calls.find(c => c[0] === 'open'); assert.equal(open[1], 'fixture-created');
  assert.equal(open[2].awaitHydration, true); assert.equal(open[2].expectHistory, false);
  assert.equal(mock.control.composerCwd, '/projects/hermes-t3sidebar');
  assert.equal(mock.calls.some(c => c[0] === 'new' || /prompt/.test(c[2] || '')), false);
});

test('project creation never sends final cwd setter after selection or source drift', async () => {
  for (const drift of ['stored', 'owner', 'scope']) {
    mock.reset(); controller = flow.createController(mock.ctx); const scope = flow.captureScope();
    mock.control.afterOpen = () => {
      if (drift === 'stored') mock.host.state.focusedStoredSessionId.set('user-navigated-away');
      if (drift === 'owner') mock.host.state.focusedSessionOwner.set({ connectionId: 'foreign', profile: 'default' });
      if (drift === 'scope') mock.switchScope();
    };
    await assert.rejects(controller.newChat(scope, { id: 'fixture', path: '/fixture/project' }, 'stable-key'), /cancelled|Source\/profile changed/);
    assert.equal(mock.calls.some(c => c[2] === 'session.cwd.set'), false);
    controller.dispose();
  }
});

test('legacy completion metadata never classifies native archives or migrates history', async () => {
  const rows = ['ready', 'pin', 'work', 'native'].map(id => ({ id, archived: id === 'native' }));
  const metadata = { sessions: Object.fromEntries(rows.map(r => [r.id, { state: 'settled', pinned: r.id === 'pin' }])) };
  const sections = flow.buildSections(rows, metadata, [{ session_key: 'work', status: 'working' }]);
  assert.deepEqual(sections.active.map(r => r.id), ['ready']);
  assert.deepEqual(sections.pinned.map(r => r.id), ['pin']);
  assert.deepEqual(sections.working.map(r => r.id), ['work']);
  assert.deepEqual(sections.archived.map(r => r.id), ['native']);
  await mount();
  assert.equal(row('legacy').closest('section')?.getAttribute('aria-label'), 'Ready');
  assert.equal(mock.calls.some(c => c[0] === 'requestProfile' && c[2] === 'session.archive' || c[0] === 'rest' && c[2]?.method === 'POST' && c[1] !== '/drafts/sync'), false);
  assert.doesNotMatch(document.body.textContent, /\bsettle(?:d)?\b/i);
  await click(button('Actions for Sidebar layout')); assert.doesNotMatch($('[role=dialog]').textContent, /\bsettle(?:d)?\b/i);
});

test('archives created elsewhere appear without plugin metadata and retain rich cards', async () => {
  await mount();
  mock.control.rows.push({ id: 'external', archived: true, title: 'Archived in another client', cwd: '/external', git_branch: 'retained', provider: 'anthropic', total_tokens: 1234, project: { name: 'External project', icon: '◇' } });
  await refresh();
  assert.equal(row('external').closest('section')?.getAttribute('aria-label'), 'Archived');
  assert.equal(row('external').querySelector('.sf-project-name').textContent, 'External project');
  assert.equal(mock.control.metadata.sessions.external, undefined);
  assert.equal(row('external').querySelector('[aria-label="Snooze session"]') === null, true);
  await click(row('external').querySelector('[aria-label="Unarchive session"]'));
  assert.equal(row('external').closest('section')?.getAttribute('aria-label'), 'Ready');
  assert.equal(mock.control.metadata.sessions.external.state, 'active');
  assert.equal(button('Undo'), undefined);
  await click(row('external').querySelector('[aria-label="Archive session"]'));
  assert.equal(row('external').closest('section')?.getAttribute('aria-label'), 'Archived');
});

test('native archive edits the durable root through the companion with explicit true/false, after reading the stored flag', async () => {
  // Desktop refuses session.archive and session.title for sessions the window has not opened, even if a runtime is live.
  controller = flow.createController(mock.ctx); const scope = flow.captureScope();
  const archived = await controller.mutate(scope, 'root', { action: 'archive' });
  assert.deepEqual(archived, { archived: true, before: false });
  const restored = await controller.mutate(scope, 'root', { action: 'unarchive' });
  assert.deepEqual(restored, { archived: false, before: true });
  assert.equal(mock.calls.some(c => c[0] === 'requestProfile' && c[2] === 'session.archive'), false);
  assert.equal(mock.calls.filter(c => c[0] === 'rest' && c[1] === '/sessions/root/archive' && c[2]?.method !== 'POST').length, 2);
  assert.deepEqual(mock.calls.filter(c => c[0] === 'rest' && c[2]?.method === 'POST').map(c => [c[1], c[2].body]), [
    ['/sessions/root/archive', { archived: true }], ['/sessions/root/archive', { archived: false }], ['/sessions/root', { action: 'restore' }]]);
});

test('exact native reader rejects wrong profile/id/missing flag/unsupported or missing ID BEFORE mutation', async () => {
  for (const flag of ['archiveReadProfile', 'archiveReadId', 'archiveReadMissingFlag', 'archiveReadError', 'missingId']) {
    mock.reset(); const c = flow.createController(mock.ctx);
    if (flag !== 'missingId') mock.control[flag] = flag === 'archiveReadProfile' || flag === 'archiveReadId' ? 'foreign' : true;
    await assert.rejects(c.mutate(flow.captureScope(), flag === 'missingId' ? 'absent' : 'design', { action: 'archive' }), /exact native archive state|unavailable|missing/);
    assert.equal(mock.calls.some(c => c[0] === 'rest' && c[2]?.method === 'POST'), false, flag);
    c.dispose();
  }
});

test('native archive rejects malformed replies and unverified writes without metadata mutation', async () => {
  for (const [flag, value] of [['archiveProfile', 'foreign'], ['archiveWrongId', 'foreign'], ['archiveWrongFlag', true], ['archiveError', true], ['dropArchiveWrite', true]]) {
    mock.reset(); const c = flow.createController(mock.ctx);
    mock.control[flag] = value;
    await assert.rejects(c.mutate(flow.captureScope(), 'design', { action: 'archive' }), /did not confirm|unavailable|verification_failed/);
    assert.equal(mock.calls.filter(c => c[0] === 'rest' && c[1] === '/sessions/design/archive' && c[2]?.method === 'POST').length, 1, flag);
    assert.equal(mock.calls.some(c => c[0] === 'rest' && c[1] === '/state'), false, flag);
    assert.equal(mock.queryClient.getQueryData([...flow.scopeKey(flow.captureScope()), 'metadata']), undefined);
    c.dispose();
  }
});

test('source switch across native RPC cancels wrong-source readback and cache publication including ABA', async () => {
  for (const aba of [false, true]) {
    mock.reset(); controller = flow.createController(mock.ctx); const scope = flow.captureScope();
    mock.control.afterArchive = () => { mock.switchScope(); if (aba) mock.switchScope('source-a'); };
    await assert.rejects(controller.mutate(scope, 'design', { action: 'archive' }), /Source\/profile changed/);
    assert.equal(mock.calls.filter(c => c[0] === 'rest' && c[1].endsWith('/archive')).length, 2);
    assert.equal(mock.calls.some(c => c[0] === 'rest' && c[1] === '/state'), false);
    assert.equal(mock.queryClient.getQueryData([...flow.scopeKey(scope), 'metadata']), undefined);
    controller.dispose();
  }
});

test('archive confirmation validates backend target profile instead of display alias', async () => {
  const scope = { connectionId: 'a', profile: 'alias', epoch: 1 };
  const route = { ...scope, targetProfile: 'actual' }; const effects = [];
  controller = flow.createController({ rest: async (path, options) => {
    effects.push([path, options?.body]);
    if (path === '/state') return { version: 1, sessions: {} };
    return options?.method === 'POST' ? { ok: true, profile: 'actual', session_id: 'root', archived: options.body.archived } : { profile: 'actual', id: 'root', archived: false };
  } }, mock.queryClient, { capture: () => scope, routes: async () => [route], host: {} });
  assert.deepEqual(await controller.mutate(scope, 'root', { action: 'archive' }), { archived: true, before: false });
  assert.deepEqual(effects[1], ['/sessions/root/archive', { archived: true }]);
});

test('Unarchive restores Ready/pin; rearchive uses controls without Undo or reviving old snooze', async () => {
  const wake_at = Math.floor(Date.now() / 1000) + 7200;
  mock.control.metadata.sessions.archived = { state: 'snoozed', pinned: true, wake_at };
  await mount();
  await click(row('archived').querySelector('[aria-label="Unarchive session"]'));
  assert.equal(row('archived').closest('section')?.getAttribute('aria-label'), 'Pinned');
  assert.equal(mock.control.metadata.sessions.archived.state, 'active');
  assert.equal(button('Undo'), undefined);
  await click(row('archived').querySelector('[aria-label="Archive session"]'));
  assert.equal(row('archived').closest('section')?.getAttribute('aria-label'), 'Archived');
  assert.equal(mock.control.metadata.sessions.archived.state, 'active');
  assert.equal(mock.control.metadata.sessions.archived.wake_at, null);
  assert.equal(mock.control.metadata.sessions.archived.pinned, true);
  assert.equal(row('archived').querySelector('[aria-label="Snooze session"]') === null, true);
});

test('native confirmed unarchive with metadata restore failure reports partial state, not success or false Undo', async () => {
  mock.control.metadata.sessions.archived = { state: 'snoozed', pinned: true, wake_at: Math.floor(Date.now() / 1000) + 7200 };
  mock.control.metadataWriteError = true; await mount();
  await click(row('archived').querySelector('[aria-label="Unarchive session"]'));
  assert.match(document.body.textContent, /Native unarchive confirmed, but organization restore failed/);
  assert.equal(mock.control.rows.find(r => r.id === 'archived').archived, false);
  assert.equal(button('Undo'), undefined);
  assert.equal(row('archived').closest('section')?.getAttribute('aria-label'), 'Snoozed');
});

test('archive pagination is independent from active expansion and invalidates cached pages beyond 500', async () => {
  mock.control.rows = Array.from({ length: 1001 }, (_, i) => ({ id: `active-${i}`, archived: false, title: `Active ${i}` }));
  mock.control.extra = Array.from({ length: 501 }, (_, i) => ({ id: `archive-${i}`, archived: true, cwd: '/archives', git_branch: 'retained' }));
  controller = flow.createController(mock.ctx); const scope = flow.captureScope(), key = flow.scopeKey(scope);
  const archives = await controller.archives(scope, 1);
  assert.equal(archives.sessions.length, 501); assert.equal(archives.has_more, false);
  assert.ok(archives.sessions.every(r => r.archived && r.git_branch === 'retained'));
  assert.equal(mock.calls.some(c => c[0] === 'rest' && c[1].startsWith('/sessions?')), false);
  const expanded = await controller.expanded(scope, 2); assert.equal(expanded.sessions.length, 501);
  assert.equal(mock.queryClient.getQueryData([...key, 'page', 1000]).sessions[0].id, 'active-1000');
  for (const suffix of [['sessions'], ['expanded'], ['archives']]) mock.queryClient.setQueryData([...key, ...suffix], { fixture: true });
  const foreign = ['hermes-t3sidebar', 'foreign', scope.profile, scope.epoch, 'page', 500]; mock.queryClient.setQueryData(foreign, { retain: true });
  await controller.mutate(scope, 'active-1000', { action: 'archive' });
  assert.equal(mock.queryClient.getQueryData([...key, 'page', 500]), undefined);
  assert.equal(mock.queryClient.getQueryData([...key, 'page', 1000]), undefined);
  assert.deepEqual(mock.queryClient.getQueryData(foreign), { retain: true });
  for (const suffix of [['sessions'], ['expanded'], ['archives']]) assert.equal(mock.queryClient.getQueryState([...key, ...suffix]).isInvalidated, true);
  assert.equal((await controller.expanded(scope, 2)).sessions.some(r => r.id === 'active-1000'), false);
  assert.equal((await controller.archives(scope, 1)).sessions.some(r => r.id === 'active-1000'), true);
  await controller.mutate(scope, 'active-1000', { action: 'unarchive' });
  assert.equal((await controller.expanded(scope, 2)).sessions.some(r => r.id === 'active-1000'), true);
});

test('old external Unarchive remains rich and Ready after remount beyond the first 500 active rows', async () => {
  mock.control.rows = Array.from({ length: 500 }, (_, i) => ({ id: `recent-${i}`, archived: false, title: `Recent ${i}` }));
  mock.control.extra = [{ id: 'external-old', archived: true, title: 'Old external archive', cwd: '/old-external', git_branch: 'retained', project: { name: 'External old project' } }];
  await mount(); await click(row('external-old').querySelector('[aria-label="Unarchive session"]'));
  assert.equal(row('external-old').closest('section')?.getAttribute('aria-label'), 'Ready');
  await act(async () => root.unmount()); root = null; controller.dispose(); mock.queryClient.clear();
  await mount();
  assert.equal(row('external-old').closest('section')?.getAttribute('aria-label'), 'Ready');
  assert.equal(row('external-old').querySelector('.sf-project-name').textContent, 'External old project');
  assert.equal(mock.control.metadata.sessions['external-old'].state, 'active');
});

test('late archive listing cannot publish across a native mutation generation', async () => {
  let finish; const scope = flow.captureScope();
  controller = flow.createController({ rest: (path, options) => path.startsWith('/archives?') ? new Promise(resolve => { finish = resolve; }) : mock.ctx.rest(path, options) });
  const pending = controller.archives(scope); await tick();
  await controller.mutate(scope, 'design', { action: 'archive' });
  const rejected = assert.rejects(pending, /Superseded/);
  finish({ profile: 'default', sessions: [], has_more: false }); await rejected;
});

test('picker retry keeps the same idempotency key after failed create', async () => {
  mock.control.createError = true; await mount(); await click(button('New session'));
  await click(button('New session in Synthetic Sidebar')); mock.control.createError = false;
  await click(button('New session in Synthetic Sidebar'));
  const creates = mock.calls.filter(c => c[2] === 'session.create');
  assert.equal(creates.length, 2); assert.equal(creates[0][3].idempotency_key, creates[1][3].idempotency_key);
});

test('server-owned completion shows Done with unread=false and clears only after successful open', async () => {
  mock.control.rows.find(item => item.id === 'readme').unread = false;
  const completion = { done_token: 'backend-turn-1', done_at: Date.now() / 1000 };
  mock.control.metadata.completions = { readme: completion };
  await mount();
  assert.equal(row('readme').querySelector('.sf-status')?.dataset.status, 'done');
  assert.equal(row('readme').dataset.unread, 'true');
  await remount();
  assert.equal(row('readme').querySelector('.sf-status')?.dataset.status, 'done');
  assert.equal([...mock.storageData.values()].some(value => value.includes('backend-turn-1')), false, 'the client does not persist completion flags');
  mock.control.openError = true;
  await click(row('readme').querySelector('.sf-open'));
  assert.equal(mock.control.metadata.completions.readme.done_token, completion.done_token);
  assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_done'), false);
  mock.control.openError = false;
  await click(row('readme').querySelector('.sf-open'));
  assert.deepEqual(mock.control.metadata.completions, {});
  assert.equal(row('readme').querySelector('.sf-status') === null, true);
  const acknowledgments = mock.calls.filter(call => call[2]?.body?.action === 'ack_done');
  assert.equal(acknowledgments.length, 1);
  assert.deepEqual(acknowledgments[0][2].body, { action: 'ack_done', done_token: 'backend-turn-1' });
});

test('provisional selection, reconnect and a background window cannot consume shared markers', async t => {
  const wake = Math.floor(Date.now() / 1000) - 1;
  mock.control.metadata.sessions.readme = { state: 'active', pinned: false, woke_at: wake, updated_at: wake };
  mock.control.metadata.completions = { readme: { done_token: 'not-yet-read', done_at: wake } };
  const acks = () => mock.calls.filter(call => call[2]?.body?.action?.startsWith('ack_')).map(call => call[2].body.action);
  const state = mock.host.state;
  mock.control.afterOpen = () => state.focusedSessionId.set(null);
  await mount();
  await click(row('readme').querySelector('.sf-open'));
  assert.deepEqual(acks(), [], 'a selected history preview is not a resumed session');
  await act(async () => { state.gateway.set('connecting'); state.focusedSessionId.set('runtime-readme'); }); await tick();
  assert.deepEqual(acks(), []);
  const original = document.hasFocus;
  t.after(() => { document.hasFocus = original; });
  document.hasFocus = () => false;
  await act(async () => { window.dispatchEvent(new Event('blur')); state.gateway.set('open'); }); await tick();
  assert.deepEqual(acks(), []);
  document.hasFocus = original;
  await act(async () => window.dispatchEvent(new Event('focus'))); await tick(); await tick();
  assert.deepEqual(acks(), ['ack_wake', 'ack_done']);
});

test('a warm runtime with a stale transcript keeps Done until folded rows cover the fresh display count', async () => {
  const calls = [];
  let painted = 2;
  mock.control.rows.find(row => row.id === 'design').message_count = painted;
  mock.control.displayCount = 5;
  mock.control.waitForReply = (owner, count, focused) => { calls.push(owner); return painted >= count && focused(); };
  mock.control.metadata.completions = { design: { done_token: 'new reply', done_at: 123 } };
  await mount();
  assert.equal(mock.control.metadata.completions.design?.done_token, 'new reply');
  assert.deepEqual(calls[0], { connectionId: 'source-a', profile: 'default', id: 'design' });
  for (let poll = 0; poll < 4; poll++) await refresh();
  assert.ok(calls.length <= 2, 'an unchanged stale transcript must not generate a request on every poll');
  assert.equal(mock.control.metadata.completions.design?.done_token, 'new reply');
  painted = 5;
  await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick();
  await act(async () => mock.host.state.focusedStoredSessionId.set('design')); await tick();
  await refresh(); await tick();
  assert.deepEqual(mock.control.metadata.completions, {});
});

test('a stale ancestor transcript cannot acknowledge Done on a compressed tip until its new reply appears', async () => {
  mock.host.state.focusedStoredSessionId.set('root');
  mock.host.state.focusedSessionId.set('root');
  mock.control.metadata.completions = { root: { done_token: 'after-compression', done_at: 123 } };
  mock.control.displayCount = 1;
  let latest = false;
  mock.control.waitForReply = (owner, count, focused) => focused() && (2 >= count || latest && owner.id === 'tip');
  await mount();
  assert.equal(mock.control.metadata.completions.root?.done_token, 'after-compression');
  latest = true;
  await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick();
  await act(async () => mock.host.state.focusedStoredSessionId.set('root')); await tick();
  assert.deepEqual(mock.control.metadata.completions, {});
});

test('a reply finishing live in the focused chat clears Done even when the SDK cannot prove the paint', async () => {
  // A long transcript paints only its latest page and the streamed bubble keeps its first tool row ID, so the SDK check never succeeds.
  let waits = 0;
  mock.control.waitForReply = () => { waits++; return false; };
  const done = token => { mock.control.metadata.completions = { design: { done_token: token, done_at: 123 } }; };
  const complete = (session_id = 'runtime-design', extra = {}) => mock.control.listener({ type: 'message.complete', session_id, connectionId: 'source-a', profile: 'default', ...extra });
  const marker = () => mock.control.metadata.completions?.design?.done_token ?? null;
  plugin.register(mock.ctx);
  root = createRoot($('#app'));
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, mock.control.contributions[0].render())); });
  await tick(); await tick();
  try {
    done('opened after a background finish'); await refresh(); await tick();
    assert.equal(marker(), 'opened after a background finish', 'without a live finish the SDK paint check still decides');
    assert.ok(waits > 0);

    for (const [label, before] of [
      ['another session', () => complete('runtime-readme')],
      ['a replayed frame', () => complete('runtime-design', { replayed: true })],
      ['another source', () => complete('runtime-design', { connectionId: 'foreign-source' })],
      ['a turn started after it', () => { complete(); mock.control.listener({ type: 'message.start', session_id: 'runtime-design' }); }],
      ['a reconnect after it', () => { complete(); mock.control.listener({ type: 'gateway.reconnected' }); }],
      ['a focus round trip after it', () => { complete(); mock.host.state.focusedStoredSessionId.set('readme'); mock.host.state.focusedStoredSessionId.set('design'); }]
    ]) {
      await act(async () => before()); await tick();
      done(`after ${label}`); await refresh(); await tick();
      assert.equal(marker(), `after ${label}`, `${label} is no evidence that the focused chat painted the reply`);
    }

    await act(async () => complete()); await tick();
    done('watched live'); await refresh(); await tick();
    assert.equal(marker(), null);
  } finally { mock.control.disposers.forEach(fn => fn()); }
});

test('qualified focus serializes shared Woke and Done acknowledgments without creating Undo', async () => {
  const wake = Math.floor(Date.now() / 1000) - 1;
  mock.control.metadata.sessions.design = { state: 'active', pinned: false, woke_at: wake, updated_at: wake };
  mock.control.metadata.completions = { design: { done_token: 'viewed-turn', done_at: wake } };
  const acknowledgments = () => mock.calls.filter(call => call[0] === 'rest' && call[2]?.method === 'POST' && ['ack_wake', 'ack_done'].includes(call[2]?.body?.action)).map(call => [call[1], call[2].body]);
  const exact = [['/sessions/design', { action: 'ack_wake', woke_at: wake }], ['/sessions/design', { action: 'ack_done', done_token: 'viewed-turn' }]];
  const refetchMetadata = async () => {
    await act(async () => mock.queryClient.refetchQueries({ queryKey: [...flow.scopeKey(flow.captureScope()), 'metadata'], exact: true })); await tick();
  };
  await mount(); await tick();
  assert.equal(mock.control.metadata.sessions.design.woke_at, null);
  assert.deepEqual(mock.control.metadata.completions, {});
  assert.deepEqual(acknowledgments(), exact);
  assert.equal(button('Undo'), undefined);
  await refetchMetadata();
  assert.deepEqual(acknowledgments(), exact, 'absent markers must not start another write');
  mock.control.metadata.sessions.design.woke_at = wake;
  mock.control.metadata.completions = { design: { done_token: 'viewed-turn', done_at: wake } };
  await refetchMetadata(); await tick();
  assert.deepEqual(acknowledgments(), [...exact, ...exact]);
  assert.equal(mock.control.metadata.sessions.design.woke_at, null);
  assert.deepEqual(mock.control.metadata.completions, {});
  assert.equal(button('Undo'), undefined);
});

test('a shown Usage or Limits page unselects the focused card, keeps its Done and marks its footer button current', async () => {
  mock.control.metadata.completions = { design: { done_token: 'unseen-turn', done_at: Math.floor(Date.now() / 1000) - 1 } };
  const pages = createRoot(document.body.appendChild(document.createElement('div')));
  const show = async view => { await act(async () => { pages.render(view ? React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(flow.UsagePage, { ctx: mock.ctx, view })) : null); }); await tick(); await tick(); };
  const current = () => all('.sf-row[data-current=true]').map(node => node.dataset.sessionId);
  const footerCurrent = () => all('.sf-footer [aria-current=page]').map(node => node.dataset.route);
  try {
    await show('limits'); await mount();
    assert.deepEqual(current(), [], 'no card stays selected behind the Limits page');
    assert.equal(row('design').dataset.current, 'false'); assert.equal(row('design').querySelector('.sf-open').hasAttribute('aria-current'), false);
    assert.equal(row('design').querySelector('.sf-status')?.dataset.status, 'done', 'the unseen result stays flagged');
    assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_done'), false, 'the page does not acknowledge the previous chat');
    assert.deepEqual(footerCurrent(), ['/t3sidebar-limits']);
    await show('usage');
    assert.deepEqual([current(), footerCurrent()], [[], ['/t3sidebar-usage']]);
    assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_done'), false);
    await show(null);
    assert.deepEqual([current(), footerCurrent()], [['design'], []], 'leaving the page reselects the chat');
    assert.deepEqual(mock.control.metadata.completions, {}, 'the chat shown again acknowledges its result');
    // Desktop treats a focused session tile beside a plugin page as the foreground chat.
    await show('limits');
    assert.deepEqual([current(), footerCurrent()], [[], ['/t3sidebar-limits']]);
    await act(async () => mock.host.state.focusedSessionId.set('runtime-tile')); await tick();
    assert.deepEqual([current(), footerCurrent()], [['design'], []]);
  } finally { await act(async () => pages.unmount()); }
});

test('an older delayed open cannot acknowledge a newer backend completion generation', async () => {
  mock.control.rows.find(item => item.id === 'readme').unread = false;
  const previous = { done_token: 'old-result', done_at: Date.now() / 1000 };
  mock.control.metadata.completions = { readme: previous }; await mount();
  const original = mock.host.openSession; let finish;
  mock.host.openSession = () => new Promise(resolve => { finish = resolve; });
  try {
    const opening = controller.open(flow.captureScope(), { id: 'readme', completion: { ...previous } }); await tick();
    mock.control.metadata.completions.readme = { done_token: 'new-result', done_at: previous.done_at + 1 };
    await refresh();
    await act(async () => { finish(); await opening; }); await tick();
    assert.equal(mock.control.metadata.completions.readme.done_token, 'new-result');
    assert.equal(row('readme').querySelector('.sf-status')?.dataset.status, 'done');
    assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_done'), false, 'the completed open did not move focus');
  } finally { mock.host.openSession = original; }
});

test('an open resolving on another owner or session leaves both markers intact until focus is confirmed', async () => {
  controller = flow.createController(mock.ctx);
  const target = { id: 'design', resolved_id: 'tip', meta: { woke_at: 21 }, completion: { done_token: 'result' } };
  mock.control.metadata.sessions.design = { state: 'active', pinned: false, woke_at: 21 };
  mock.control.metadata.completions = { design: { ...target.completion, done_at: 22 } };
  const acks = () => mock.calls.filter(c => c[2]?.body?.action?.startsWith('ack_')).map(c => c[2].body.action);
  mock.control.afterOpen = () => mock.host.state.focusedSessionOwner.set({ connectionId: 'other', profile: 'default' });
  await controller.open(flow.captureScope(), target);
  mock.control.afterOpen = () => mock.host.state.focusedStoredSessionId.set('other');
  await controller.open(flow.captureScope(), target);
  assert.deepEqual(acks(), []);
  mock.control.afterOpen = () => mock.host.state.focusedStoredSessionId.set('design');
  await controller.open(flow.captureScope(), target);
  assert.deepEqual(acks(), ['ack_wake', 'ack_done']);
});

test('unresolved focused gateway marks a candidate and explains it without acknowledging Done', async () => {
  mock.control.rows.find(item => item.id === 'readme').unread = false;
  mock.control.metadata.completions = { readme: { done_token: 'unseen-result', done_at: Date.now() / 1000 } };
  mock.host.state.focusedStoredSessionId.set('readme');
  mock.host.state.focusedSessionOwner.set(null);
  await mount();
  assert.match($('.sf-strip[role=alert]')?.textContent ?? '', /Session gateway unresolved/);
  assert.deepEqual(all('.sf-row[data-focus-unresolved=true]').map(node => node.dataset.sessionId), ['readme']);
  assert.equal(row('readme').dataset.current, 'false');
  const trigger = row('readme').querySelector('.sf-open');
  assert.equal(trigger.hasAttribute('aria-current'), false);
  assert.equal(trigger.dataset.sfTip.split('\n')[Number(trigger.dataset.sfTipCard)], '/projects/docs', 'only the tooltip folder path is dimmed');
  assert.equal(row('readme').querySelector('.sf-status')?.dataset.status, 'done');
  assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_done'), false);

  await act(async () => mock.host.state.focusedStoredSessionId.set('not-in-this-list')); await tick();
  assert.equal($('.sf-strip[role=alert]'), null);
  assert.equal($('.sf-row[data-focus-unresolved=true]'), null);

  await act(async () => {
    mock.host.state.focusedStoredSessionId.set('readme');
    mock.host.state.focusedSessionOwner.set({ connectionId: 'foreign', profile: 'default' });
  }); await tick();
  assert.equal($('.sf-strip[role=alert]'), null);
  assert.equal($('.sf-row[data-focus-unresolved=true]'), null);
  assert.equal(row('readme').dataset.current, 'false');
  assert.equal(mock.control.metadata.completions.readme.done_token, 'unseen-result');

  await act(async () => mock.host.state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'default' })); await tick();
  assert.equal(row('readme').querySelector('.sf-open').getAttribute('aria-current'), 'page');
  assert.deepEqual(mock.control.metadata.completions, {});
});

test('Done acknowledgments require confirmed readback and a matching focused owner', async () => {
  mock.control.rows.find(item => item.id === 'readme').unread = false;
  mock.control.metadata.completions = { readme: { done_token: 'read-me', done_at: Date.now() / 1000 } };
  mock.host.state.focusedStoredSessionId.set('readme');
  mock.host.state.focusedSessionOwner.set({ connectionId: 'foreign', profile: 'default' });
  await mount();
  assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_done'), false);
  mock.control.dropWrite = true;
  await assert.rejects(controller.ackDone(flow.captureScope(), { id: 'readme', completion: mock.control.metadata.completions.readme }), /did not confirm/);
  assert.equal(mock.control.metadata.completions.readme.done_token, 'read-me');
  mock.control.dropWrite = false;
  await act(async () => mock.host.state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'default' })); await tick();
  assert.deepEqual(mock.control.metadata.completions, {});
});

test('a Done acknowledgment that meets another save retries silently instead of reporting it', async () => {
  mock.control.rows.find(item => item.id === 'readme').unread = false;
  mock.control.metadata.completions = { readme: { done_token: 'read-me', done_at: Date.now() / 1000 } };
  await mount();
  const original = mock.ctx.rest; let release;
  mock.ctx.rest = (path, options) => options?.body?.action === 'settle' ? new Promise(resolve => { release = () => resolve(original(path, options)); }) : original(path, options);
  try {
    const saving = controller.mutate(flow.captureScope(), 'design', { action: 'settle' }); await tick();
    await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick();
    assert.equal($('.sf-strip[role=alert]') === null, true, 'a busy writer is not an error');
    assert.equal(mock.control.metadata.completions.readme?.done_token, 'read-me');
    await act(async () => { release(); await saving; }); await tick(); await tick();
    assert.deepEqual(mock.control.metadata.completions, {}, 'the acknowledgment retries once the other save finishes');
    assert.equal($('.sf-strip[role=alert]') === null, true);
  } finally { mock.ctx.rest = original; }
});

test('a failed marker acknowledgment notice clears once a later acknowledgment succeeds', async () => {
  mock.control.rows.find(item => item.id === 'readme').unread = false;
  mock.control.metadata.completions = { readme: { done_token: 'read-me', done_at: Date.now() / 1000 } };
  await mount();
  const original = mock.ctx.rest, notices = []; let failed = false;
  mock.ctx.rest = (path, options) => {
    if (options?.body?.action === 'ack_done' && !failed) { failed = true; return Promise.reject(new Error('fixture write failed')); }
    return original(path, options);
  };
  const observer = new window.MutationObserver(() => { for (const note of document.querySelectorAll('.sf-strip li[data-error=true]')) if (notices.at(-1) !== note.textContent) notices.push(note.textContent); });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  try {
    await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick(); await tick();
    assert.ok(notices.some(text => /Done marker could not be acknowledged: fixture write failed/.test(text)));
    assert.deepEqual(mock.control.metadata.completions, {});
    assert.equal($('.sf-strip[role=alert]') === null, true);
  } finally { observer.disconnect(); mock.ctx.rest = original; }
});

test('backend completion metadata validates without synthesizing flags on older companions', () => {
  assert.equal(flow.validState({ version: 1, sessions: {} }).completions, undefined);
  assert.throws(() => flow.verifyAction({ version: 1, sessions: {} }, 'id', { action: 'ack_done', done_token: 'exact-token' }), /did not confirm/);
  for (const completions of [null, [], { id: {} }, { id: { done_token: false, done_at: 1 } }, { id: { done_token: '', done_at: 1 } }, { id: { done_token: 'valid', done_at: 0 } }]) {
    assert.throws(() => flow.validState({ version: 1, sessions: {}, completions }), /completion/);
  }
  const completion = { done_token: 'exact-token', done_at: 1 };
  for (const [fields, expected] of [[{ status: 'idle' }, 'done'], [{ status: 'working' }, 'working'], [{ status: 'waiting' }, 'input'], [{ status: 'idle', woke: true }, 'woke']]) {
    assert.equal(flow.cardStatus({ ...fields, completion, unread: false }), expected);
  }
  assert.equal(flow.cardStatus({ status: 'idle', completion, unread: false }, true), null);
});

test('backend unread shows Done and clears on successful native open; Input and Working outrank it', async () => {
  await mount();
  assert.equal(row('readme').querySelector('.sf-status').dataset.status, 'done');
  assert.equal(row('readme').dataset.unread, 'true');
  assert.equal(row('approval').querySelector('.sf-status').dataset.status, 'input');
  assert.equal(row('root').querySelector('.sf-status').dataset.status, 'working');
  // The Desktop SDK does not export CircleCheck, AlarmClock, or CircleDashed.
  for (const id of ['readme', 'approval', 'root']) {
    const status = row(id).querySelector('.sf-status'), glyph = status.firstElementChild;
    assert.equal(glyph.tagName.toLowerCase(), 'svg', id);
    assert.equal(glyph.dataset.statusIcon, status.dataset.status, id);
    assert.ok(glyph.querySelectorAll('path').length >= 1, id);
  }
  assert.equal(flow.cardStatus({ unread: 'true', status: 'idle' }), null);
  assert.equal(flow.cardStatus({ unread: true, woke: true, status: 'waiting' }), 'input');
  assert.equal(flow.cardStatus({ unread: true, woke: true, status: 'working' }), 'working');
  await click(row('readme').querySelector('.sf-open'));
  assert.equal(row('readme').querySelector('.sf-status') === null, true);
  assert.equal(row('readme').dataset.unread, 'false');
});

test('Woke survives remount until read; pin and acknowledgment create no Undo', async () => {
  const wake = Math.floor(Date.now() / 1000) - 60;
  mock.control.metadata.sessions.readme = { state: 'active', pinned: false, woke_at: wake, updated_at: wake };
  await mount(); assert.equal(row('readme').querySelector('.sf-status').dataset.status, 'woke');
  await remount(); assert.equal(row('readme').querySelector('.sf-status').dataset.status, 'woke');
  await click(button('Actions for Sidebar layout')); await click(button('Pin')); assert.equal(button('Undo'), undefined);
  await click(row('readme').querySelector('.sf-open'));
  assert.equal(mock.control.metadata.sessions.readme.woke_at, null);
  assert.equal(row('readme').querySelector('.sf-status') === null, true);
  assert.equal(button('Undo'), undefined); assert.equal($('.sf-undo') === null, true);
  assert.equal(mock.calls.filter(call => call[0] === 'rest' && call[2]?.body?.action === 'ack_wake').length, 1);
});

test('failed open never acknowledges Woke; a foreign focused owner never acknowledges it', async () => {
  const wake = Math.floor(Date.now() / 1000) - 60;
  mock.control.metadata.sessions.readme = { state: 'active', pinned: false, woke_at: wake };
  mock.control.openError = true;
  await mount(); await click(row('readme').querySelector('.sf-open'));
  assert.equal(mock.control.metadata.sessions.readme.woke_at, wake);
  assert.equal(mock.calls.some(call => call[2]?.body?.action === 'ack_wake'), false);
  await act(async () => {
    mock.host.state.focusedStoredSessionId.set('readme');
    mock.host.state.focusedSessionOwner.set({ connectionId: 'foreign', profile: 'default' });
  }); await tick();
  assert.equal(mock.control.metadata.sessions.readme.woke_at, wake);
  await act(async () => mock.host.state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'default' })); await tick(); await tick();
  assert.equal(mock.control.metadata.sessions.readme.woke_at, null);
});

test('wake acknowledgments compare exact generations and do not clear newer markers', async () => {
  const wake = Math.floor(Date.now() / 1000) - 60;
  mock.control.metadata.sessions.readme = { state: 'active', pinned: true, woke_at: wake + 1, updated_at: wake + 1 };
  controller = flow.createController(mock.ctx);
  await controller.ackWake(flow.captureScope(), { id: 'readme', meta: { woke_at: wake } });
  assert.equal(mock.control.metadata.sessions.readme.woke_at, wake + 1);
  assert.equal(mock.control.metadata.sessions.readme.pinned, true);
  const stale = flow.captureScope(); mock.switchScope();
  await assert.rejects(controller.ackWake(stale, { id: 'readme', meta: { woke_at: wake + 1 } }), /Source\/profile changed/);
});

test('context menu copies durable ID and filters by exact session project without archive or snooze options', async () => {
  await mount(); await click(button('Actions for Runtime classification'));
  const text = $('[role=dialog]').textContent;
  assert.doesNotMatch(text, /Archive|Snooze ·|Custom snooze/);
  await click(button('Copy session ID')); assert.ok(mock.calls.some(call => call[0] === 'clipboard' && call[1] === 'root'));
  assert.ok(button('Copied')); assert.equal(button('Copied').classList.contains('sf-copied'), true); assert.ok($('[role=dialog]'));
  await click(button('Actions for Release notes')); await click(button('Project')); await click(button('Filter for /projects/docs'));
  assert.ok(row('readme')); assert.equal(row('design') === null, true);
  assert.equal(mock.calls.some(call => call[0] === 'new' || call[2] === 'session.cwd.set'), false);
});

test('clipboard failure stays visible without falsely closing context; stale copy never writes', async () => {
  mock.control.clipboardError = true;
  await mount(); await click(button('Actions for Sidebar layout')); await click(button('Copy session ID'));
  assert.match($('[role=alert]').textContent, /not copied/);
  const scope = flow.captureScope(); mock.switchScope();
  const count = mock.calls.filter(call => call[0] === 'clipboard').length;
  await assert.rejects(controller.copyId(scope, { id: 'design' }), /Source\/profile changed/);
  assert.equal(mock.calls.filter(call => call[0] === 'clipboard').length, count);
});

test('an unsaved card only requests AutoTitler availability once it becomes stored', async () => {
  mock.control.autotitler = true;
  mock.control.live = [{ id: 'run', session_key: 'writing', title: 'Writing', status: 'idle', stored: false, source: 'desktop' }];
  const checks = () => mock.calls.filter(call => call[2] === 'commands.catalog').length;
  await mount(); await click(button('Actions for Writing'));
  assert.equal(button('Rename with AutoTitler').disabled, true);
  assert.equal(checks(), 0);
  mock.control.rows.push({ id: 'writing', title: 'Writing', source: 'desktop', message_count: 1 });
  await refresh(); await tick();
  assert.equal(checks(), 1);
  assert.equal(button('Rename with AutoTitler').disabled, false);
});

test('Rename with AutoTitler stays visible but disabled unless the backend registers the autotitler command', async () => {
  await mount(); await click(button('Actions for Sidebar layout'));
  const action = button('Rename with AutoTitler');
  assert.equal(action.disabled, true);
  // The tooltip belongs on a wrapper because the disabled button takes no pointer events.
  assert.match(action.closest('.sf-tip-wrap').dataset.sfTip || '', /not available/); assert.match(action.getAttribute('aria-description') || '', /not available/);
  await dismiss();
  mock.control.autotitler = true; mock.control.pluginDiscoveryError = 'fixture discovery failed';
  await act(async () => mock.queryClient.removeQueries({ queryKey: [...flow.scopeKey(flow.captureScope()), 'autotitler'] }));
  await click(button('Actions for Sidebar layout'));
  assert.equal(button('Rename with AutoTitler').disabled, true);
  assert.equal(mock.calls.some(call => call[2] === 'command.dispatch'), false);
});

test('Rename with AutoTitler dispatches rename-now for the surfaced tip and refreshes the title', async () => {
  mock.control.autotitler = true;
  await mount(); await click(button('Actions for Runtime classification'));
  const action = button('Rename with AutoTitler');
  assert.equal(action.disabled, false);
  await click(action); await tick();
  const dispatch = mock.calls.filter(call => call[0] === 'requestProfile' && call[2] === 'command.dispatch');
  assert.deepEqual(dispatch.map(call => call[3]), [{ name: 'autotitler', arg: 'rename-now tip', session_id: 'root', profile: 'default' }], 'the command titles the tip and runs in the lineage owner\'s session');
  assert.equal(dispatch[0][1].connectionId, 'source-a');
  assert.equal(row('root').querySelector('.sf-row-title').textContent, 'Regenerated title');
  assert.equal($('.sf-session-menu .sf-menu-heading').textContent, 'Regenerated title', 'the menu stays open and shows the new title');
});

test('Rename with AutoTitler reports skipped, foreign and switched-source results', async () => {
  mock.control.autotitler = true;
  controller = flow.createController(mock.ctx);
  const item = mock.control.rows.find(row => row.id === 'tip');
  mock.control.autotitlerOutput = '  tip skipped user title is authoritative';
  await assert.rejects(controller.autotitlerRename(flow.captureScope(), item), /AutoTitler skipped: user title is authoritative/);
  mock.control.autotitlerOutput = '  other12 renamed Wrong session';
  await assert.rejects(controller.autotitlerRename(flow.captureScope(), item), /AutoTitler:/);
  mock.control.autotitlerOutput = '  tip keep Runtime classification';
  assert.deepEqual(await controller.autotitlerRename(flow.captureScope(), item), { outcome: 'keep', title: 'Runtime classification' });
  mock.control.dispatchBackend = 'dashboard';
  assert.deepEqual(await controller.autotitlerRename(flow.captureScope(), item), { outcome: 'keep', title: 'Runtime classification' }, 'the dashboard backend answers plugin');
  delete mock.control.dispatchBackend;
  delete mock.control.autotitlerOutput;
  mock.control.afterAutotitle = () => mock.switchScope();
  await assert.rejects(controller.autotitlerRename(flow.captureScope(), item), /Source\/profile changed/);
});

test('Rename of a live session writes its stored row through the companion, never the session.title RPC', async () => {
  await mount(); await click(button('Actions for Runtime classification')); assert.equal(button('Rename').disabled, false);
  await click(button('Rename')); await input($('input[aria-label="Session title"]'), 'Renamed runtime'); await click(button('Save rename'));
  assert.equal(row('root').querySelector('.sf-row-title').textContent, 'Renamed runtime');
  const writes = mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/title'));
  assert.deepEqual(writes.map(call => [call[1], call[2]]), [['/sessions/tip/title', { method: 'POST', body: { title: 'Renamed runtime' } }]]);
  assert.equal(mock.calls.some(call => call[2] === 'session.title'), false);
});

test('session rename starts from the title current when Rename is chosen and keeps the typed text across polls', async () => {
  await mount();
  await act(async () => row('design').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))); await tick();
  const dialog = () => $('[role=dialog][aria-label="Session actions"]');
  assert.ok(dialog());
  const key = [...flow.scopeKey(flow.captureScope()), 'sessions'];
  const poll = async title => {
    await act(async () => mock.queryClient.setQueryData(key, previous => ({ ...previous, sessions: previous.sessions.map(item => item.id === 'design' ? { ...item, title } : item) }))); await tick();
  };
  await poll('Renamed elsewhere');
  await click(button('Rename'));
  const field = () => dialog().querySelector('input[aria-label="Session title"]');
  assert.equal(field().value, 'Renamed elsewhere');
  await input(field(), 'My own title');
  await poll('Renamed again');
  assert.equal(row('design').querySelector('.sf-row-title').textContent, 'Renamed again');
  assert.equal(field().value, 'My own title');
  assert.equal(dialog().querySelector('.sf-menu-heading'), null);
  assert.equal(button('Rename'), undefined, 'the field replaces the title and its Rename button while editing');
});

test('Rename without a live runtime, including archived history, writes the stored row through the companion', async () => {
  await mount();
  await click(button('Actions for SDK inventory')); assert.equal(button('Rename').disabled, false);
  await click(button('Rename')); await input($('input[aria-label="Session title"]'), '  Renamed   archive '); await click(button('Save rename'));
  assert.equal(row('archived').querySelector('.sf-row-title').textContent, 'Renamed archive');
  const writes = mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/title'));
  assert.deepEqual(writes.map(call => [call[1], call[2]]), [['/sessions/archived/title', { method: 'POST', body: { title: 'Renamed   archive' } }]]);
  assert.equal(mock.calls.some(call => call[2] === 'session.title'), false);
});

test('Rename refuses unverified, foreign, wrong-profile and switched-source confirmations', async () => {
  controller = flow.createController(mock.ctx);
  for (const item of [mock.control.rows.find(row => row.id === 'design'), { ...mock.control.rows.find(row => row.id === 'tip'), runtimeId: 'runtime-worker' }]) {
    for (const [flag, value, message] of [['dropRename', true, /native_rename_verification_failed/], ['renameWrongId', 'readme', /did not confirm/], ['renameProfile', 'other-profile', /did not confirm/]]) {
      mock.control[flag] = value;
      await assert.rejects(controller.rename(flow.captureScope(), item, 'New title'), message);
      delete mock.control[flag];
    }
    mock.control.afterRename = () => mock.switchScope();
    await assert.rejects(controller.rename(flow.captureScope(), item, 'Other title'), /Source\/profile changed/);
    delete mock.control.afterRename;
  }
});

test('Collapsed shelf bodies are inert for animation', async () => {
  await mount(); await click(button('Archived (1)'));
  const body = shelf('Archived').querySelector('.sf-section-body');
  assert.equal(body.hasAttribute('inert'), true); assert.equal(body.getAttribute('aria-hidden'), 'true');
});

const draftQueries = () => mock.queryClient.getQueryCache().findAll({ queryKey: ['hermes-t3sidebar-drafts'] });
async function refreshDrafts() {
  await act(async () => mock.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-drafts'] }));
  await tick();
}

test('compressed sessions read, sync and discard the durable composer rather than a stale tip stash', async () => {
  const scope = flow.captureScope(), item = mock.control.rows.find(row => row.id === 'tip');
  mock.host.state.focusedStoredSessionId.set('tip');
  mock.host.state.focusedSessionId.set('root');
  mock.control.mountedDrafts.root = 'current words';
  mock.control.drafts.tip = 'stale words';
  await mount(); await tick();
  assert.equal(await controller.draftPreview(scope, item), 'current words');
  await act(async () => controller.syncDrafts(scope));
  assert.deepEqual(mock.control.serverDrafts.filter(draft => draft.text).map(draft => draft.text), ['current words']);
  await act(async () => controller.discardDraft(scope, item)); await tick();
  assert.equal(mock.control.mountedDrafts.root, '');
  assert.equal(await controller.hasDraft(scope, item), false);
  delete mock.control.mountedDrafts.root;
  await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick();
  await act(async () => controller.syncDrafts(scope));
  assert.equal(await controller.hasDraft(scope, item), false, 'the obsolete tip stash is not an edit after leaving');
  mock.control.mountedDrafts.root = '';
  await act(async () => mock.host.state.focusedStoredSessionId.set('tip')); await tick();
  await act(async () => controller.syncDrafts(scope));
  assert.equal(mock.control.mountedDrafts.root, '');
  assert.deepEqual(mock.control.serverDrafts.filter(draft => draft.text), []);
});

test('composer presence falls back to the tip when no durable composer answers', async () => {
  controller = flow.createController(mock.ctx); const scope = flow.captureScope();
  const item = { id: 'old', resolved_id: 'tip', _lineage_root_id: 'root', _lineage_ids: ['root', 'old', 'tip'] };
  mock.control.drafts.tip = 'SYNTHETIC private draft';
  assert.equal(await controller.hasDraft(scope, item), true);
  assert.deepEqual(mock.calls, [['getDraft', 'root'], ['getDraft', 'tip']]);
  mock.control.mountedDrafts.tip = ' \n\t ';
  assert.equal(await controller.hasDraft(scope, item), false, 'mounted whitespace overrides nonempty stash');
  mock.control.mountedDrafts.tip = '';
  assert.equal(await controller.hasDraft(scope, item), false, 'mounted empty overrides stash');
  delete mock.control.mountedDrafts.tip;
  mock.control.drafts.tip = '';
  assert.equal(await controller.hasDraft(scope, item), false, 'attachments alone are not exposed as text');
  assert.equal(await controller.hasDraft(scope, { id: 'missing' }), false);
  mock.control.draftError = true;
  assert.equal(await controller.hasDraft(scope, item), false);
  delete mock.host.composer;
  assert.equal(await controller.hasDraft(scope, item), false, 'older SDK without composer');
  mock.host.composer = {};
  assert.equal(await controller.hasDraft(scope, item), false, 'older SDK without getter');
  assert.ok(mock.calls.every(call => call[0] === 'getDraft'));
  assert.equal(mock.queryClient.getQueryCache().getAll().length, 0);
  assert.equal(mock.storageData.size, 0);
});

test('composer reads fence source, profile, ABA, disposal and stale failures before publishing', async () => {
  for (const drift of ['source', 'profile', 'aba', 'dispose', 'error']) {
    mock.reset(); controller = flow.createController(mock.ctx); const scope = flow.captureScope(); let finish, fail;
    mock.control.readDraft = () => new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    const pending = controller.hasDraft(scope, { id: 'design' });
    const rejected = assert.rejects(pending, /Source\/profile changed/);
    if (drift === 'dispose') controller.dispose();
    else if (drift === 'profile') mock.switchScope('source-a', 'other');
    else { mock.switchScope(); if (drift === 'aba') mock.switchScope('source-a'); }
    if (drift === 'error') fail(new Error('SYNTHETIC private error')); else finish('SYNTHETIC private draft');
    await rejected;
    const count = mock.calls.length;
    await assert.rejects(controller.hasDraft(scope, { id: 'design' }), /Source\/profile changed/);
    assert.equal(mock.calls.length, count, 'stale invocation never calls SDK');
    controller.dispose();
  }
});

test('composer focused owner mismatch stays neutral before and after asynchronous read', async () => {
  controller = flow.createController(mock.ctx); const scope = flow.captureScope();
  mock.control.mountedDrafts.design = 'SYNTHETIC foreign composer';
  mock.host.state.focusedSessionOwner.set({ connectionId: 'foreign', profile: 'default' });
  assert.equal(await controller.hasDraft(scope, { id: 'design' }), false);
  assert.equal(mock.calls.length, 0);
  mock.host.state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'default' });
  let finish; mock.control.readDraft = () => new Promise(resolve => { finish = resolve; });
  const pending = controller.hasDraft(scope, { id: 'design' });
  mock.host.state.focusedSessionOwner.set({ connectionId: 'source-a', profile: 'other' });
  finish('SYNTHETIC foreign composer'); assert.equal(await pending, false);
});

test('React draft tint follows typing and clearing with boolean-only independent cache and no writes', async () => {
  await mount(); assert.equal(row('design').dataset.hasDraft, 'false');
  const stored = [...mock.storageData]; const calls = mock.calls.length;
  mock.control.mountedDrafts.design = 'SYNTHETIC private composer text';
  await refreshDrafts();
  assert.equal(row('design').dataset.hasDraft, 'true'); assert.equal(row('design').dataset.current, 'true');
  assert.equal(row('readme').dataset.hasDraft, 'false');
  assert.ok(mock.calls.slice(calls).every(call => call[0] === 'getDraft'));
  assert.ok(draftQueries().length > 0);
  assert.ok(draftQueries().every(query => typeof query.state.data === 'boolean'));
  assert.ok(draftQueries().every(query => query.queryKey[1] === 'source-a' && query.queryKey[2] === 'default' && query.queryKey[3] === 1));
  assert.doesNotMatch(JSON.stringify(mock.queryClient.getQueryCache().getAll().map(query => query.state)), /SYNTHETIC private/);
  assert.doesNotMatch(document.body.textContent, /SYNTHETIC private/);
  assert.deepEqual([...mock.storageData], stored);
  mock.control.mountedDrafts.design = ' \t\n'; await refreshDrafts();
  assert.equal(row('design').dataset.hasDraft, 'false');
  mock.control.mountedDrafts.design = 'SYNTHETIC draft again'; await refreshDrafts();
  mock.control.draftError = true; await refreshDrafts();
  assert.equal(row('design').dataset.hasDraft, 'false', 'getter error removes previous tint');
});

test('React draft reads are mount/open-shelf bounded and independent from gateway token invalidation', async () => {
  mock.ctx.storage.set(JSON.stringify(['folds', 'source-a', 'default']), { working: true, snoozed: true, archived: true });
  mock.control.drafts.tip = 'SYNTHETIC stashed tip';
  await mount();
  assert.ok(!mock.calls.some(call => call[0] === 'getDraft' && ['tip', 'snoozed', 'archived'].includes(call[1])));
  const before = mock.calls.filter(call => call[0] === 'getDraft').length;
  await refresh();
  assert.equal(mock.calls.filter(call => call[0] === 'getDraft').length, before, 'session token/list refresh does not fan out draft reads');
  await click(button('Working (1)')); assert.equal(row('root').dataset.hasDraft, 'true');
  assert.equal(mock.calls.filter(call => call[0] === 'getDraft' && call[1] === 'tip').length, 1);
  const tipQuery = draftQueries().find(query => query.queryKey[4] === 'root');
  assert.ok(tipQuery); assert.equal(tipQuery.state.data, true);
  await click(button('Working (1)')); mock.control.drafts.tip = '';
  await refreshDrafts();
  assert.equal(mock.calls.filter(call => call[0] === 'getDraft' && call[1] === 'tip').length, 1, 'folded cached query disabled');
  await click(button('Working (1)')); assert.equal(row('root').dataset.hasDraft, 'false');
  assert.equal(mock.calls.filter(call => call[0] === 'getDraft' && call[1] === 'tip').length, 2);
});

test('React draft focus entering/leaving refetches only affected cards and configures focused polling', async () => {
  await mount();
  const counts = () => Object.fromEntries(['design', 'readme', 'approval'].map(id => [id, mock.calls.filter(call => call[0] === 'getDraft' && call[1] === id).length]));
  const before = counts();
  mock.control.mountedDrafts.design = 'SYNTHETIC unsaved before switch';
  mock.control.drafts.readme = 'SYNTHETIC stashed new selection';
  await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick();
  assert.equal(row('design').dataset.hasDraft, 'true'); assert.equal(row('readme').dataset.hasDraft, 'true');
  assert.equal(row('design').dataset.current, 'false'); assert.equal(row('readme').dataset.current, 'true');
  const after = counts();
  // The extra read on departure captures the draft before Desktop can prune it.
  assert.equal(after.design, before.design + 2); assert.equal(after.readme, before.readme + 3); assert.equal(after.approval, before.approval);
  for (const query of draftQueries()) {
    const observer = query.getObserversCount() ? query.observers[0] : null;
    assert.equal(observer?.options.refetchInterval, query.queryKey[4] === 'readme' ? 2000 : false);
    assert.equal(observer?.options.refetchOnMount, 'always');
    assert.equal(observer?.options.refetchOnWindowFocus, false);
  }
});

test('React stale draft result cannot tint new scope with colliding ID or populate its cache', async () => {
  let finish; mock.control.readDraft = id => id === 'design' ? new Promise(resolve => { finish = resolve; }) : null;
  await mount(); const oldScope = flow.captureScope();
  const staleFinish = finish;
  await act(async () => { delete mock.control.readDraft; mock.switchScope('source-b', 'other'); }); await tick(); await tick();
  await act(async () => staleFinish('SYNTHETIC old-scope draft')); await tick();
  assert.equal(row('design').dataset.hasDraft, 'false');
  const queries = draftQueries().filter(query => query.queryKey[1] === 'source-b');
  assert.ok(queries.length > 0); assert.ok(queries.every(query => query.state.data === false));
  assert.ok(draftQueries().filter(query => query.queryKey[1] === oldScope.connectionId).every(query => query.state.data !== true));
});

test('plugin disposal cancels and removes only its listing and separate draft cache roots', async () => {
  plugin.register(mock.ctx);
  const scope = flow.captureScope(); let finish;
  const pending = mock.queryClient.fetchQuery({ queryKey: ['hermes-t3sidebar-drafts', scope.connectionId, scope.profile, scope.epoch, 'design'], queryFn: () => new Promise(resolve => { finish = resolve; }) });
  const rejected = assert.rejects(pending);
  mock.queryClient.setQueryData(['hermes-t3sidebar-drafts', 'other', 'default', 1, 'design'], true);
  mock.queryClient.setQueryData(['unrelated-fixture'], true);
  mock.control.disposers.forEach(fn => fn()); finish(true); await rejected;
  assert.equal(draftQueries().length, 0);
  assert.equal(mock.queryClient.getQueryData(['unrelated-fixture']), true);
});

async function remount() {
  await act(async () => root.unmount()); root = null; controller.dispose(); mock.queryClient.clear();
  await mount();
}

test('fold preferences survive remount/reconnect but remain source and profile scoped', async () => {
  await mount();
  for (const label of ['Working', 'Snoozed', 'Archived']) await click(button(`${label} (1)`));
  const folds = () => [...mock.storageData].filter(([key]) => key.startsWith('["folds"'));
  assert.equal(folds().length, 1);
  const [key, raw] = folds()[0];
  assert.deepEqual(JSON.parse(raw), { working: true, snoozed: true, archived: true });
  await remount();
  for (const id of ['root', 'snoozed', 'archived']) assert.equal(row(id) === null, true);
  await act(async () => mock.switchScope('source-a')); await tick(); await tick();
  assert.equal(row('root') === null, true); assert.equal(mock.storageData.get(key), raw);
  await act(async () => mock.switchScope('source-b')); await tick(); await tick();
  assert.ok(row('root'));
  await click(button('Snoozed (1)'));
  await act(async () => mock.switchScope('source-b', 'other')); await tick(); await tick();
  assert.ok(row('snoozed'));
  await act(async () => mock.switchScope('source-a')); await tick(); await tick();
  assert.equal(row('root') === null, true); assert.equal(row('snoozed') === null, true); assert.equal(row('archived') === null, true);
  await click(button('Working (1)')); await remount(); assert.ok(row('root'));
  assert.equal(row('snoozed') === null, true); assert.equal(row('archived') === null, true);
});

test('fold storage accepts only secondary-shelf booleans and tolerates read/write failures', async () => {
  await mount(); const key = [...mock.storageData.keys()].find(item => item.startsWith('["folds"'));
  for (const value of [null, [], 'bad', { working: 'true', snoozed: 1, archived: true, active: true, pinned: true }]) {
    mock.ctx.storage.set(key, value); await remount();
    assert.ok(row('root')); assert.ok(row('snoozed')); assert.ok(row('pinned')); assert.ok(row('design'));
    assert.equal(!!row('archived'), value?.archived !== true);
  }
  mock.control.storageReadError = true; mock.control.storageWriteError = true;
  await remount(); assert.ok(row('archived'));
  await click(button('Working (1)')); assert.equal(row('root') === null, true);
  assert.equal($('[role=alert]') === null, true);
});

test('search keeps Archived folded while retaining matching counts and explicit expansion', async () => {
  await mount(); await click(button('Archived (1)'));
  const before = [...mock.storageData];
  await input($('input[type=search]'), 'SDK inventory'); assert.equal(Boolean(row('archived')), false);
  assert.equal(button('Archived (1)').getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(document.body.textContent, /All caught up|No matching sessions/);
  assert.deepEqual([...mock.storageData], before);
  await input($('input[type=search]'), 'no such session');
  assert.match(document.body.textContent, /No matching sessions/);
  assert.doesNotMatch(document.body.textContent, /All caught up/);
  await input($('input[type=search]'), ''); assert.equal(row('archived') === null, true);
  await input($('input[type=search]'), 'SDK inventory'); await click(button('Archived (1)')); assert.ok(row('archived'));
});

test('search never unfolds Snoozed; counts, manual opening and durable fold preferences remain usable', async () => {
  await mount(); await click(button('Snoozed (1)')); const before = [...mock.storageData];
  await input($('input[type=search]'), 'Review tomorrow');
  assert.equal(row('snoozed') === null, true);
  assert.equal(button('Snoozed (1)').getAttribute('aria-expanded'), 'false');
  assert.equal(shelf('Snoozed').querySelector('.sf-section-body').hasAttribute('inert'), true);
  assert.equal(shelf('Snoozed').querySelector('.sf-section-body').getAttribute('aria-hidden'), 'true');
  assert.doesNotMatch(document.body.textContent, /All caught up|No matching sessions/);
  assert.deepEqual([...mock.storageData], before);
  await input($('input[type=search]'), 'nothing matches'); assert.match(document.body.textContent, /No matching sessions/);
  await input($('input[type=search]'), ''); assert.equal(row('snoozed') === null, true);
  await input($('input[type=search]'), 'Review tomorrow'); await click(button('Snoozed (1)'));
  assert.ok(row('snoozed')); assert.equal(button('Snoozed (1)').getAttribute('aria-expanded'), 'true');
  await input($('input[type=search]'), ''); await remount(); assert.ok(row('snoozed'));
  await click(button('Snoozed (1)')); await remount(); assert.equal(row('snoozed') === null, true);
});

test('search clear control is present for any text and rename uses an adjacent icon-only submit', async () => {
  await mount(); assert.equal(button('Clear search'), undefined); assert.equal($('.sf-search').dataset.active, 'false');
  await input($('input[type=search]'), '  '); assert.ok(button('Clear search')); assert.equal($('.sf-search').dataset.active, 'true');
  await click(button('Clear search')); assert.equal($('input[type=search]').value, ''); assert.equal($('.sf-search').dataset.active, 'false');
  assert.equal(document.activeElement, $('input[type=search]'));
  await click(button('Actions for Runtime classification')); await click(button('Rename'));
  const field = $('input[aria-label="Session title"]'), save = button('Save rename');
  assert.equal(save.parentElement, field.parentElement);
  assert.equal(save.textContent, ''); assert.ok(save.querySelector('svg'));
});

test('project filtering counts folded matches rather than claiming none or Ready caught up', async () => {
  Object.assign(mock.control.rows.find(r => r.id === 'archived'), { cwd: '/only-archive', project: { name: 'Archive only' } });
  mock.control.projects.push({ id: '/only-archive', label: 'Archive only', path: '/only-archive' });
  await mount(); await click(button('Archived (1)')); await click(button('Filter sessions'));
  await click(button('Filter by Archive only'));
  assert.equal(all('.sf-row').filter(node => !node.closest('[data-closed=true]')).length, 0);
  assert.equal(shelf('Archived').querySelector('.sf-section-body').hasAttribute('inert'), true);
  assert.equal(button('Archived (1)').getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(document.body.textContent, /No matching sessions|All caught up/);
  await click(button('Archived (1)')); assert.ok(row('archived'));
});

test('secondary headers disclose their shelves and show the filtered session counts', async () => {
  await mount();
  const names = ['Working', 'Snoozed', 'Archived'];
  const header = name => shelf(name).querySelector('button[aria-expanded]');
  const counts = () => names.map(name => [name, header(name).querySelector('.sf-count')?.textContent]);
  assert.deepEqual(counts(), [['Working', '1'], ['Snoozed', '1'], ['Archived', '1']]);
  assert.equal(header('Working').getAttribute('aria-expanded'), 'true');
  await click(header('Working'));
  assert.equal(header('Working').getAttribute('aria-expanded'), 'false');
  await click(header('Working'));
  assert.equal(header('Working').getAttribute('aria-expanded'), 'true');
  await input($('input[type=search]'), 'SDK inventory');
  assert.deepEqual(counts(), [['Working', '0'], ['Snoozed', '0'], ['Archived', '1']]);
});

test('shared actions omit obsolete footer; picker omits Cancel', async () => {
  await mount();
  for (const label of ['Snooze session', 'Actions for Sidebar layout']) {
    await click(row('design').querySelector(`[aria-label="${label}"]`));
    assert.doesNotMatch($('[role=dialog]').textContent, /History kept · never stops the agent\./);
    await dismiss();
  }
  await click(button('New session')); assert.equal(button('Cancel'), undefined);
});

test('pin, snooze and restore are reversed through ordinary actions without any Undo UI', async () => {
  await mount();
  const noUndo = () => { assert.equal(button('Undo'), undefined); assert.equal(button('Dismiss undo'), undefined); assert.equal($('.sf-undo') === null, true); };
  await click(button('Actions for Sidebar layout')); await click(button('Pin'));
  assert.equal(row('design').closest('section'), shelf('Pinned')); noUndo();
  await click(button('Unpin'));
  assert.equal(row('design').closest('section'), shelf('Ready')); noUndo();
  await dismiss();
  await click(row('design').querySelector('[aria-label="Snooze session"]')); await click(button('In 1 hour'));
  assert.equal(row('design').closest('section'), shelf('Snoozed')); noUndo();
  await click(button('Unsnooze'));
  assert.equal(row('design').closest('section'), shelf('Ready')); noUndo();
  await click(row('readme').querySelector('[aria-label="Snooze session"]')); await click(button('In 1 hour'));
  assert.equal(row('readme').closest('section'), shelf('Snoozed')); noUndo();
  await click(row('readme').querySelector('[aria-label="Archive session"]'));
  assert.equal(row('readme').closest('section'), shelf('Archived')); noUndo();
});

test('empty categories omit placeholders on first load and after their last card leaves', async () => {
  mock.control.rows = []; mock.control.live = [];
  await mount();
  const assertEmptyCategories = () => {
    for (const name of ['Pinned', 'Ready', 'Working', 'Snoozed', 'Archived']) {
      assert.equal(shelf(name).querySelectorAll('.sf-row, .sf-empty').length, 0, name);
    }
    for (const name of ['Working', 'Snoozed', 'Archived']) assert.ok(button(`${name} (0)`));
    assert.doesNotMatch(document.body.textContent, /All caught up|No sessions|No matching sessions/);
  };
  assertEmptyCategories();
  mock.control.rows = [{ id: 'ready', title: 'Existing conversation', message_count: 2 }];
  await refresh(); assert.ok(row('ready'));
  mock.control.rows = []; await refresh();
  assertEmptyCategories();
});

test('empty Ready has no catch-up message while a no-match project filter retains feedback', async () => {
  mock.control.rows = mock.control.rows.filter(r => r.id === 'archived'); mock.control.live = [];
  await mount(); assert.doesNotMatch(shelf('Ready').textContent, /All caught up|No sessions/);
  await click(button('Filter sessions'));
  await click(button('Filter by Synthetic Sidebar'));
  mock.control.rows = []; await refresh();
  assert.match(document.body.textContent, /No matching sessions/);
  assert.doesNotMatch(document.body.textContent, /All caught up/);
});

test('alarm icons mark snooze controls and snoozed cards; Working shows the backend turn start as elapsed time', async () => {
  mock.control.metadata.runs = { root: { started_at: Date.now() / 1000 - 3725, ended_at: null } };
  await mount();
  assert.ok(row('design').querySelector('[aria-label="Snooze session"] [data-icon="Alarm"]'));
  assert.ok(row('snoozed').querySelector('.sf-snooze-time [data-icon="AlarmSnooze"]'));
  const working = row('root').querySelector('.sf-status');
  assert.equal(working.dataset.status, 'working');
  assert.equal(working.querySelector('.sf-working-duration').textContent, '1h 2m');
  assert.equal(working.querySelector('.sf-working-duration').getAttribute('aria-hidden'), 'true');
  delete mock.control.metadata.runs.root; await refresh();
  assert.equal(row('root').querySelector('.sf-status').textContent, 'Working');
  assert.equal(row('root').querySelector('.sf-sr').textContent, 'Working');
  assert.deepEqual([0, 999, 59_999, 60_000, 3_599_999, 3_600_000, 3_725_000, -5_000, NaN].map(flow.formatWorkingDuration),
    ['0s', '0s', '59s', '1m', '59m', '1h 0m', '1h 2m', '0s', '0s']);
  for (const runs of [[], { root: null }, { root: { started_at: 0 } }, { root: { started_at: 'soon' } }, { root: { started_at: 5, ended_at: 0 } }]) {
    assert.throws(() => flow.validState({ version: 1, sessions: {}, runs }), /turn/);
  }
});

test('Working sorts by elapsed time, shortest first, not by activity; unknown starts use their activity', () => {
  const rows = [{ id: 'recent', last_active: 90 }, { id: 'long', last_active: 10 }, { id: 'mid', last_active: 50 }, { id: 'unknown-old', last_active: 5 }, { id: 'unknown-new', last_active: 95 }];
  const live = [{ session_key: 'recent', status: 'working', turn_started_at: 80 }, { session_key: 'long', status: 'working', turn_started_at: 20 },
    { session_key: 'mid', status: 'working', turn_started_at: 40 }, { session_key: 'unknown-old', status: 'working' }, { session_key: 'unknown-new', status: 'working' }];
  assert.deepEqual(flow.buildSections(rows, { sessions: {} }, live, { now: 100 }).working.map(row => row.id), ['unknown-new', 'recent', 'mid', 'long', 'unknown-old']);
});
test('Working time prefers the native in-flight turn, keeps a subagent parent on its last turn and never shows a finished turn as current', () => {
  const run = { started_at: 100, ended_at: 160 }, open = { started_at: 260, ended_at: null };
  assert.equal(flow.workingSince('idle', [{ status: 'working', turn_started_at: 300 }], open), null);
  assert.equal(flow.workingSince('working', [{ status: 'working', turn_started_at: 300 }, { status: 'starting', turn_started_at: 250 }], open), 250);
  // Authority runtimes can omit the native start, leaving only the turn recorded by the hook.
  assert.equal(flow.workingSince('working', [{ status: 'working', turn_started_at: null }], open), 260);
  assert.equal(flow.workingSince('working', [{ status: 'working' }], run), null);
  assert.equal(flow.workingSince('working', [{ status: 'idle', running_subagents: 2 }], run), 100);
  assert.equal(flow.workingSince('working', [{ status: 'idle', running_subagents: 2 }], undefined), null);
  assert.equal(flow.workingSince('working', [{ status: 'idle', awaiting_processes: true }], run), 100);
});
test('Working time keeps the user work start across automatic wake-ups', () => {
  const pending = { started_at: 100, ended_at: 160, pending: true }, continued = { started_at: 100, ended_at: null, pending: false };
  assert.equal(flow.workingSince('working', [{ status: 'working', turn_started_at: 300 }], pending), 100);
  assert.equal(flow.workingSince('working', [{ status: 'working', turn_started_at: 300 }], continued), 100);
  assert.equal(flow.workingSince('working', [{ status: 'working' }], pending), 100);
  assert.equal(flow.workingSince('working', [{ status: 'working', turn_started_at: 300 }], { started_at: 301, ended_at: null, pending: false }), 300);
  assert.equal(flow.validState({ version: 1, sessions: {}, runs: { a: pending } }).runs.a.pending, true);
  assert.throws(() => flow.validState({ version: 1, sessions: {}, runs: { a: { ...pending, pending: 1 } } }), /Invalid turn start/);
});

test('awaited background processes count as Working; unknown or false do not', () => {
  const rows = [{ id: 'root', last_active: 10 }];
  for (const [awaiting_processes, section] of [[true, 'working'], [false, 'active'], [null, 'active']]) {
    const sections = flow.buildSections(rows, { sessions: {} }, [{ id: 'runtime', session_key: 'root', status: 'idle', running_subagents: 0, awaiting_processes }], { now: 100 });
    assert.equal(sections[section][0]?.key, 'root', String(awaiting_processes));
    assert.equal(sections[section][0].status, awaiting_processes ? 'working' : 'idle');
  }
  assert.equal(flow.buildSections(rows, { sessions: {} }, [{ session_key: 'root', status: 'waiting', awaiting_processes: true }], { now: 100 }).active[0].status, 'waiting');
});

test('Working badge: solid ring for the conversation turn, dashed otherwise, a +N subagent count, time only when the count is unknown', async () => {
  const rows = [{ id: 'root', last_active: 10 }];
  const card = runtime => flow.buildSections(rows, { sessions: {} }, [{ id: 'runtime', session_key: 'root', ...runtime }], { now: 100 }).working[0];
  const pick = row => ({ working: row.working, main: row.workingMain, subagents: row.workingSubagents, detail: flow.workingDetail(row) });
  assert.deepEqual(pick(card({ status: 'working', running_subagents: 0 })), { working: true, main: true, subagents: 0, detail: 'Agent working' });
  assert.deepEqual(pick(card({ status: 'starting', turn_started_at: 50, running_subagents: 3 })), { working: true, main: true, subagents: 3, detail: 'Agent working · 3 subagents running' });
  assert.deepEqual(pick(card({ status: 'idle', running_subagents: 1 })), { working: true, main: false, subagents: 1, detail: '1 subagent running' });
  assert.deepEqual(pick(card({ status: 'idle', running_subagents: 0, awaiting_processes: true })), { working: true, main: false, subagents: 0, detail: 'Waiting on a background command' });
  assert.deepEqual(pick(card({ status: 'working', running_subagents: null })), { working: true, main: true, subagents: null, detail: null });
  const lineage = [{ id: 'root', _lineage_ids: ['tip'], last_active: 10 }];
  const live = [{ id: 'a', session_key: 'root', status: 'idle', running_subagents: 2 }, { id: 'a', session_key: 'root', status: 'idle', running_subagents: 2 },
    { id: 'b', session_key: 'tip', status: 'working', running_subagents: 1 }, { id: 'c', session_key: 'tip', status: 'idle', running_subagents: null }];
  assert.equal(flow.buildSections(lineage, { sessions: {} }, live, { now: 100 }).working[0].workingSubagents, 3);
  assert.deepEqual(pick(flow.buildSections(rows, { sessions: {} }, [{ session_key: 'root', status: 'idle', running_subagents: 0 }], { now: 100 }).active[0]),
    { working: false, main: false, subagents: null, detail: null });

  mock.storageData.set('working-details', 'true');
  mock.control.live.find(item => item.id === 'runtime-worker').running_subagents = 2;
  mock.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'idle', running_subagents: 0, awaiting_processes: true });
  await mount();
  const badge = id => {
    const status = row(id).querySelector('.sf-status');
    return { agent: status.dataset.agent ?? null, glyph: status.querySelector('svg')?.querySelectorAll('path').length ?? 0, count: status.querySelector('.sf-subagents')?.textContent ?? null,
      label: status.querySelector('.sf-sr').textContent, title: row(id).querySelector('.sf-open').dataset.sfTip.split('\n').at(-1) };
  };
  assert.deepEqual(badge('root'), { agent: 'true', glyph: 1, count: '+2', label: 'Working: Agent working · 2 subagents running', title: 'Agent working · 2 subagents running' });
  assert.deepEqual(badge('design'), { agent: 'false', glyph: 8, count: null, label: 'Working: Waiting on a background command', title: 'Waiting on a background command' });
  mock.control.live.find(item => item.id === 'runtime-worker').running_subagents = null; await refresh();
  assert.deepEqual(badge('root'), { agent: 'true', glyph: 1, count: '+2', label: 'Working: Agent working · 2 subagents running', title: 'Agent working · 2 subagents running' });
  mock.control.live = mock.control.live.filter(item => item.id !== 'runtime-design');
  mock.control.live.push({ id: 'runtime-design-rebuilt', session_key: 'design', status: 'idle', running_subagents: null, awaiting_processes: true }); await refresh();
  assert.deepEqual(badge('design'), { agent: null, glyph: 0, count: null, label: 'Working', title: 'working' });
});

test('remembered subagent counts are per runtime, forgotten when it leaves and reset on scope change', () => {
  const memory = { scope: null, counts: new Map() };
  const first = [{ id: 'r1', session_key: 's1', running_subagents: 4 }, { id: 'r2', session_key: 's2', running_subagents: null }];
  assert.equal(flow.rememberSubagents(first, memory, 'scope-a'), first, 'nothing to fill keeps the same array');
  const second = [{ id: 'r1', session_key: 's1', running_subagents: null }, { id: 'r2', session_key: 's2', running_subagents: null }];
  const filled = flow.rememberSubagents(second, memory, 'scope-a');
  assert.deepEqual(filled.map(item => item.remembered_subagents ?? null), [4, null]);
  assert.equal(filled[0].running_subagents, null, 'classification still sees the fresh unknown value');
  assert.equal(flow.rememberSubagents([], memory, 'scope-a').length, 0);
  assert.equal(flow.rememberSubagents(second, memory, 'scope-a'), second, 'a runtime that left the snapshot is forgotten');
  flow.rememberSubagents(first, memory, 'scope-a');
  assert.equal(flow.rememberSubagents(second, memory, 'scope-b'), second, 'another scope starts empty');
});

test('pause bars join the unchanged ring only when the backend says no work can progress, and the tooltip names who waits to retry', async () => {
  const rows = [{ id: 'root', last_active: 10 }];
  const card = runtime => flow.buildSections(rows, { sessions: {} }, [{ id: 'runtime', session_key: 'root', ...runtime }], { now: 100 }).working[0];
  const pick = row => ({ paused: row.workingPaused, detail: flow.workingDetail(row) });
  assert.deepEqual(pick(card({ status: 'working', running_subagents: 0, retrying_main: true, retrying_subagents: 0, retry_paused: true })), { paused: true, detail: 'Agent waiting to retry' });
  assert.deepEqual(pick(card({ status: 'working', running_subagents: 2, retrying_main: false, retrying_subagents: 1, retry_paused: false })), { paused: false, detail: 'Agent working · 1 of 2 subagents waiting to retry' });
  assert.deepEqual(pick(card({ status: 'idle', running_subagents: 2, retrying_main: false, retrying_subagents: 1, retry_paused: false })), { paused: false, detail: '1 of 2 subagents waiting to retry' });
  assert.deepEqual(pick(card({ status: 'idle', running_subagents: 1, retrying_main: false, retrying_subagents: 1, retry_paused: true })), { paused: true, detail: '1 of 1 subagent waiting to retry' });
  for (const retry_paused of [false, null, undefined]) assert.equal(card({ status: 'working', running_subagents: 0, retrying_main: true, retry_paused }).workingPaused, false, String(retry_paused));
  assert.equal(flow.buildSections(rows, { sessions: {} }, [{ session_key: 'root', status: 'idle', running_subagents: 0, retry_paused: true }], { now: 100 }).active[0].workingPaused, false);
  const lineage = [{ id: 'root', _lineage_ids: ['tip'], last_active: 10 }];
  const paused = { id: 'a', session_key: 'root', status: 'working', running_subagents: 0, retrying_main: true, retry_paused: true };
  assert.equal(flow.buildSections(lineage, { sessions: {} }, [paused, { id: 'b', session_key: 'tip', status: 'idle', running_subagents: 1, retry_paused: false }], { now: 100 }).working[0].workingPaused, false, 'another runtime still works');
  assert.equal(flow.buildSections(lineage, { sessions: {} }, [paused, { id: 'b', session_key: 'tip', status: 'idle', running_subagents: 0, awaiting_processes: false, retry_paused: false }], { now: 100 }).working[0].workingPaused, true, 'a runtime known to be idle has no work to vouch for');
  for (const other of [{ status: 'starting' }, { status: 'idle', running_subagents: null, awaiting_processes: false }, { status: 'idle', running_subagents: 0, awaiting_processes: null }])
    assert.equal(flow.buildSections(lineage, { sessions: {} }, [paused, { id: 'b', session_key: 'tip', ...other }], { now: 100 }).working[0].workingPaused, false, `unknown work is not a pause: ${JSON.stringify(other)}`);
  const stale = flow.buildSections(rows, { sessions: {} }, [{ id: 'runtime', session_key: 'root', status: 'working', running_subagents: 0, retrying_main: true, retry_paused: true }], { now: 100, runtimeStale: true });
  assert.deepEqual([stale.working[0].status, stale.working[0].workingPaused, flow.workingDetail(stale.working[0])], ['unknown', false, 'Agent working'], 'a failed poll drops the retry claim');

  const worker = mock.control.live.find(item => item.id === 'runtime-worker');
  Object.assign(worker, { running_subagents: 1, retrying_main: false, retrying_subagents: 1, retry_paused: true });
  await mount();
  const badge = () => {
    const status = row('root').querySelector('.sf-status'), paths = [...status.querySelectorAll('svg path')].map(path => path.getAttribute('d'));
    return { paused: status.dataset.paused ?? null, ring: paths[0], paths: paths.length, count: status.querySelector('.sf-subagents')?.textContent ?? null, label: status.querySelector('.sf-sr').textContent };
  };
  const plain = badge();
  assert.deepEqual({ ...plain, ring: undefined }, { paused: null, ring: undefined, paths: 8, count: null, label: 'Working' }, 'the normal indicator keeps its plain ring');
  mock.storageData.set('working-details', 'true'); await remount();
  const solid = 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0', detail = 'Working: Agent working · 1 of 1 subagent waiting to retry';
  assert.deepEqual(badge(), { paused: 'true', ring: solid, paths: 3, count: '+1', label: detail });
  worker.retry_paused = false; await refresh();
  assert.deepEqual(badge(), { paused: null, ring: solid, paths: 1, count: '+1', label: detail });
  Object.assign(worker, { status: 'idle', retry_paused: true }); await refresh();
  assert.deepEqual(badge(), { paused: 'true', ring: plain.ring, paths: 10, count: '+1', label: 'Working: 1 of 1 subagent waiting to retry' });
  worker.compacting = true; await refresh();
  assert.equal(badge().paused, null, 'compaction is work, so its ring wins');
});

test('compaction draws the pinched ring in detailed mode only, keeps +N and the time, and shows even without a subagent count', async t => {
  const rows = [{ id: 'root', last_active: 10 }];
  const card = runtime => flow.buildSections(rows, { sessions: {} }, [{ id: 'runtime', session_key: 'root', status: 'working', ...runtime }], { now: 100 }).working[0];
  assert.equal(card({ compacting: true, running_subagents: 2 }).workingCompacting, true);
  assert.equal(flow.workingDetail(card({ compacting: true, running_subagents: 2 })), 'Compacting context · 2 subagents running');
  assert.equal(flow.workingDetail(card({ compacting: true, running_subagents: null })), 'Compacting context');
  for (const compacting of [false, null, undefined]) assert.equal(card({ compacting, running_subagents: 0 }).workingCompacting, false, String(compacting));
  assert.equal(flow.buildSections(rows, { sessions: {} }, [{ session_key: 'root', status: 'idle', compacting: true }], { now: 100 }).active[0].workingCompacting, false);

  const worker = mock.control.live.find(item => item.id === 'runtime-worker');
  const now = new Date('2026-10-23T12:00:00').getTime();
  t.mock.method(Date, 'now', () => now);
  worker.turn_started_at = now / 1000 - 125;
  worker.running_subagents = 2; worker.compacting = true;
  await mount();
  const badge = () => {
    const status = row('root').querySelector('.sf-status');
    return { compacting: status.dataset.compacting ?? null, paths: [...status.querySelectorAll('svg path')].map(path => path.getAttribute('d')).length, count: status.querySelector('.sf-subagents')?.textContent ?? null,
      label: status.querySelector('.sf-sr').textContent, title: row('root').querySelector('.sf-open').dataset.sfTip.split('\n').at(-1) };
  };
  assert.deepEqual(badge(), { compacting: null, paths: 8, count: null, label: 'Working', title: 'working' });
  mock.storageData.set('working-details', 'true'); await remount();
  assert.deepEqual(badge(), { compacting: 'true', paths: 6, count: '+2', label: 'Working: Compacting context · 2 subagents running', title: 'Compacting context · 2 subagents running' });
  const elapsed = () => row('root').querySelector('.sf-status .sf-working-duration')?.textContent;
  assert.equal(elapsed(), '2m');
  worker.running_subagents = null; mock.queryClient.clear(); await remount();
  assert.deepEqual(badge(), { compacting: 'true', paths: 6, count: null, label: 'Working: Compacting context', title: 'Compacting context' });
  assert.equal(elapsed(), '2m');
  worker.compacting = false; worker.running_subagents = 0; await refresh();
  assert.deepEqual(badge(), { compacting: null, paths: 1, count: null, label: 'Working: Agent working', title: 'Agent working' });
});
