import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { createController, captureScope, scopeKey, draftSyncKey, HermesT3Sidebar } from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, KeyboardEvent: dom.window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
let root, controller;
const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const row = id => document.querySelector(`[data-session-id="${id}"]`);
const button = label => [...document.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === label || node.textContent === label);
async function type(node, value) {
	await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); });
	await tick();
}
async function mount() {
	controller = createController(mock.ctx);
	root = createRoot(document.querySelector('#app'));
	await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
	await tick(); await tick();
}
async function counting(target, name, count, work) {
	const original = target[name];
	target[name] = function(...args) { count(this, args); return original.apply(this, args); };
	try { await work(); } finally { target[name] = original; }
}
afterEach(async () => {
	if (root) { await act(async () => root.unmount()); root = null; }
	controller?.dispose(); controller = null;
	mock.reset();
});

test('a draft-view change does not merge history, runtimes and archives again', async () => {
	await mount();
	let reads = 0;
	// A prototype getter counts stored-row visits without being inherited by merged copies.
	class CountedRow { constructor(fields) { Object.assign(this, fields); } get source() { reads++; return 'desktop'; } }
	const scope = captureScope();
	await act(async () => mock.queryClient.setQueryData([...scopeKey(scope), 'sessions'], previous => ({ ...previous,
		sessions: [...previous.sessions, new CountedRow({ id: 'counted', title: 'Counted history', cwd: '/projects/docs', message_count: 2, last_active: Date.now() / 1000 - 60 })] })));
	await tick();
	assert.equal(row('counted') !== null, true);
	assert.ok(reads > 0, 'the merge visits the row when history changes');
	reads = 0;
	await act(async () => mock.queryClient.setQueryData(draftSyncKey(scope), [{ session_id: 'remote-draft', cwd: '/projects/remote', project: null, edited_at: Date.now() / 1000 }]));
	await tick();
	assert.equal(row('remote-draft') !== null, true, 'the new draft card is shown');
	assert.equal(reads, 0, 'the draft change reuses the merged history');
});

test('a runtime-only change overlays the merged stored history without merging it again', async () => {
	await mount();
	let reads = 0;
	class CountedRow { constructor(fields) { Object.assign(this, fields); } get source() { reads++; return 'desktop'; } }
	const scope = captureScope();
	await act(async () => mock.queryClient.setQueryData([...scopeKey(scope), 'sessions'], previous => ({ ...previous,
		sessions: [...previous.sessions, new CountedRow({ id: 'counted', title: 'Counted history', cwd: '/projects/docs', message_count: 2, last_active: Date.now() / 1000 - 60 })] })));
	await tick();
	assert.equal(row('counted').closest('section').getAttribute('aria-label'), 'Ready');
	assert.ok(reads > 0, 'the stored merge visits the row when history changes');
	reads = 0;
	for (const status of ['working', 'waiting']) {
		await act(async () => mock.queryClient.setQueryData([...scopeKey(scope), 'runtime'], previous => ({ ...previous,
			sessions: [...previous.sessions.filter(item => item.session_key !== 'counted'), { id: 'runtime-counted', session_key: 'counted', status, last_active: Date.now() / 1000 }] })));
		await tick();
		assert.equal(row('counted').closest('section').getAttribute('aria-label'), status === 'working' ? 'Working' : 'Ready', `the card follows its ${status} runtime`);
		if (status === 'waiting') assert.match(row('counted').textContent, /Input/, 'the waiting badge');
	}
	assert.equal(reads, 0, 'a runtime-only change visits no stored row in the stored merge');
});

test('search keystrokes do not render the empty-session draft observers again', async () => {
	mock.control.rows.push({ id: 'fresh', source: 'desktop', message_count: 0, cwd: '/projects/docs', project: { id: 'synthetic:/projects/docs', name: 'docs', cwd: '/projects/docs', is_home: false }, last_active: Date.now() / 1000 - 30 });
	mock.control.serverDrafts = [{ session_id: 'fresh', text: 'synthetic draft', cwd: '/projects/docs', edited_at: Date.now() / 1000, seq: 1, project: null }];
	await mount(); await tick();
	assert.equal(row('fresh') !== null, true);
	let identities = 0;
	await counting(JSON, 'stringify', (_, [value]) => { if (Array.isArray(value) && value.length === 2 && value[0] === 'fresh') identities++; }, async () => {
		await type(document.querySelector('input[type=search]'), 'zz');
		await type(document.querySelector('input[type=search]'), 'zzz');
	});
	assert.equal(row('fresh') === null, true);
	assert.equal(identities, 0, 'the observer list is kept while its inputs are unchanged');
});

test('card keydown rejects other keys before scanning the visible cards, and navigation scans them once', async t => {
	mock.control.rows = Array.from({ length: 20 }, (_, index) => ({ id: `nav-${index}`, title: index ? 'Keep' : 'Remove', message_count: 2, last_active: 100 - index }));
	mock.control.extra = []; mock.control.live = []; mock.control.metadata = { version: 1, sessions: {} };
	mock.host.state.focusedStoredSessionId.set(null);
	const fromEntries = Object.fromEntries, counted = new WeakSet();
	let rows, visits = 0;
	// Count reads of logical keys, not which array method performs the scan.
	t.mock.method(Object, 'fromEntries', entries => {
		const result = fromEntries(entries);
		if (!Array.isArray(result.active) || !result.active[0]?.id.startsWith('nav-')) return result;
		rows = result.active;
		for (const item of rows) {
			if (counted.has(item)) continue;
			const key = item.key;
			Object.defineProperty(item, 'key', { get() { visits++; return key; } });
			counted.add(item);
		}
		return result;
	});
	await mount();
	assert.ok(row('nav-0'));
	await type(document.querySelector('input[type=search]'), 'keep');
	assert.equal(row('nav-0'), null);
	const order = [...document.querySelectorAll('.sf-row')].map(node => node.dataset.sessionId);
	visits = 0;
	assert.deepEqual(rows?.map(item => item.key), order, 'the probe follows the changed visible membership');
	assert.equal(visits, order.length, 'a deliberate traversal reads every probed key');
	const card = row('nav-18').querySelector('.sf-open');
	await act(async () => card.focus());
	const press = async key => {
		let keyVisits;
		await act(async () => {
			visits = 0;
			card.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
			keyVisits = visits;
		});
		return keyVisits;
	};
	const inertVisits = await press('a');
	assert.ok(inertVisits <= 1, `a non-navigation key reads ${inertVisits} keys; only the event's source is needed`);
	const arrowVisits = await press('ArrowDown');
	assert.ok(arrowVisits <= order.length + 2, `ArrowDown reads ${arrowVisits} keys for ${order.length} rows, exceeding one scan plus source and target`);
	assert.equal(document.activeElement.closest('[data-session-id]')?.dataset.sessionId, 'nav-19');
});

test('hidden token counts are not formatted when a card renders', async () => {
	mock.ctx.storage.set('show-tokens', false);
	await mount();
	const descriptor = Object.getOwnPropertyDescriptor(Intl.NumberFormat.prototype, 'format');
	let formatted = 0;
	Object.defineProperty(Intl.NumberFormat.prototype, 'format', { ...descriptor, get() { const format = descriptor.get.call(this); return value => { formatted++; return format(value); }; } });
	try {
		await act(async () => mock.queryClient.setQueryData([...scopeKey(captureScope()), 'sessions'], previous => ({ ...previous, sessions: previous.sessions.map(item => item.id === 'design' ? { ...item, title: 'Retitled' } : item) })));
		await tick();
	} finally { Object.defineProperty(Intl.NumberFormat.prototype, 'format', descriptor); }
	assert.equal(row('design').querySelector('.sf-row-title').textContent, 'Retitled');
	assert.equal(formatted, 0);
});

test('the custom snooze time is validated only in the snooze menu, for a value, and still on submit', async t => {
	t.mock.method(Date, 'now', () => new Date('2026-10-23T12:00:00').getTime());
	await mount();
	const custom = () => document.querySelector('[aria-label="Custom snooze date and time"]');
	await act(async () => row('design').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))); await tick();
	assert.ok(document.querySelector('[role=dialog][aria-label="Session actions"]'));
	assert.equal(custom(), null, 'the standard actions menu has no custom date to apply');
	await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))); await tick();
	await act(async () => row('design').querySelector('[aria-label="Snooze session"]').click()); await tick();
	const field = custom();
	assert.ok(field, 'Snooze offers a custom date and time');
	const apply = () => button('Apply custom snooze');
	const writes = () => mock.calls.filter(call => call[0] === 'rest' && call[1] === '/sessions/design' && call[2]?.method === 'POST').map(call => call[2].body);
	const submit = async () => {
		await act(async () => field.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await tick();
	};
	assert.equal(apply().disabled, true, 'an empty time cannot be applied');
	await type(field, '2026-10-22T12:00');
	await submit();
	assert.deepEqual(writes(), [], 'submitting a past time must not write');
	assert.match(document.querySelector('[role=alert]')?.textContent ?? '', /future/);
	const future = '2026-10-24T12:00';
	await type(field, future);
	await submit();
	assert.deepEqual(writes(), [{ action: 'snooze', wake_at: new Date(future).getTime() / 1000 }]);
});
