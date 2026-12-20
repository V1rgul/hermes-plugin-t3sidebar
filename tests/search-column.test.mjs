import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import plugin from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div><div id="column"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const h = React.createElement;
const roots = [];
const tick = async (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const field = () => $('aside.sf input[type=search]');
async function type(value) {
	await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field(), value); field().dispatchEvent(new Event('input', { bubbles: true })); });
	await tick();
}
// Returns whether the plugin claimed the key: Desktop stops a running turn on an Escape nobody claimed.
async function key(node, name) {
	const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
	await act(async () => { node.dispatchEvent(event); });
	await tick();
	return event.defaultPrevented;
}

// Records registrations and disposals the way Desktop's registry sees them: the column is on screen while registered.
function registry() {
	const live = new Map();
	const register = mock.ctx.register;
	mock.ctx.register = contribution => { register(contribution); live.set(contribution.id, contribution); return () => live.delete(contribution.id); };
	return { live, restore: () => { mock.ctx.register = register; } };
}
async function mountPane(id, contribution, container) {
	const root = createRoot($(container));
	roots.push(root);
	await act(async () => root.render(h(QueryClientProvider, { client: mock.queryClient }, h(contribution.render))));
	await tick();
}
async function setup() {
	const panes = registry();
	plugin.register(mock.ctx);
	await mountPane('sidebar', panes.live.get('sidebar'), '#app');
	return panes;
}

afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	mock.control.disposers?.forEach(fn => fn());
	mock.reset();
});

test('the column opens at the third letter, closes below it, and docks right of the sidebar', async () => {
	const panes = await setup();
	try {
		await type('ch');
		assert.equal(panes.live.has('search-column'), false, 'two letters search nothing');
		await type('che');
		const column = panes.live.get('search-column');
		assert.ok(column, 'the third letter opens it');
		assert.deepEqual(column.data.dock, { pane: 'hermes-t3sidebar:sidebar', pos: 'right' });
		assert.equal(column.data.placement, 'left');
		await type('ch');
		assert.equal(panes.live.has('search-column'), false, 'deleting the third letter closes it');
		await type('a b');
		assert.equal(panes.live.has('search-column'), false, 'three characters without a three-letter word search nothing');
	} finally { panes.restore(); }
});

test('a first Escape closes the column and keeps the query, the second clears it; the field × clears and closes', async () => {
	const panes = await setup();
	try {
		field().focus();
		await type('checkout');
		assert.equal(await key(field(), 'Escape'), true);
		assert.equal(panes.live.has('search-column'), false);
		assert.equal(field().value, 'checkout', 'the first Escape keeps the query and its filtered list');
		assert.equal(await key(field(), 'Escape'), true, 'the second one leaves the field, so it must not reach the chat either');
		assert.equal(field().value, '', 'the second Escape clears as before');
		assert.notEqual(document.activeElement, field());
		await type('checkout');
		assert.ok(panes.live.has('search-column'));
		await act(async () => { all('button').find(node => node.getAttribute('aria-label') === 'Clear search').click(); });
		await tick();
		assert.equal(field().value, '');
		assert.equal(document.activeElement, field(), 'the field × keeps focus in the field');
		assert.equal(panes.live.has('search-column'), false, 'the field × clears and closes without reopening on its own focus');
	} finally { panes.restore(); }
});

test('the column × keeps the query; focus or the next keystroke reopens it', async () => {
	const panes = await setup();
	try {
		await type('checkout');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await act(async () => { all('button').find(node => node.getAttribute('aria-label') === 'Close message search').click(); });
		await tick();
		assert.equal(panes.live.has('search-column'), false);
		assert.equal(field().value, 'checkout');
		field().blur();
		await act(async () => { field().focus(); });
		await tick();
		assert.ok(panes.live.has('search-column'), 'focusing a searchable query reopens it');
		await key(field(), 'Escape');
		await type('checkouts');
		assert.ok(panes.live.has('search-column'), 'so does the next keystroke');
	} finally { panes.restore(); }
});

test('a typed word alone, inside a longer word or a path, and a near spelling are highlighted apart', async () => {
	mock.control.search = query => query === 'tokn rotate' ? {
		expansions: { tokn: ['token'] },
		results: [{ id: 'design', root: 'design', role: 'user', snippet: 'Rotate the token, rotated in /rotate/keys.rotate', title: 'Sidebar layout', archived: false, cwd: '/projects/hermes-t3sidebar', timestamp: Date.now() / 1000, quality: 0.5, hits: 1 }]
	} : {};
	const panes = await setup();
	try {
		await type('tokn rotate');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		assert.deepEqual(all('.sf-col-snippet mark').map(mark => [mark.textContent, mark.dataset.match]), [['Rotate', 'word'], ['token', 'near'], ['rotate', 'part'], ['rotate', 'part'], ['rotate', 'part']]);
	} finally { panes.restore(); }
});

test('results list active sessions, then archived ones under their heading, highlight typo corrections and open on click', async () => {
	mock.control.search = query => query === 'elastik' ? {
		expansions: { elastik: ['elastic'] },
		results: [
			{ id: 'design', root: 'design', role: 'user', snippet: 'Rotate the elastic token', title: 'Sidebar layout', archived: false, cwd: '/projects/hermes-t3sidebar', timestamp: Date.now() / 1000 - 60, quality: 0.5, hits: 1 },
			{ id: 'archived', root: 'archived', role: 'assistant', snippet: 'The elastic template', title: 'SDK inventory', archived: true, cwd: '/projects/docs', timestamp: Date.now() / 1000 - 7200, quality: 0.5, hits: 2 }
		]
	} : {};
	const panes = await setup();
	try {
		await type('elastik');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		const items = all('.sf-col-item');
		assert.deepEqual(items.map(item => item.querySelector('.sf-col-item-title').textContent), ['Sidebar layout', 'SDK inventory']);
		assert.equal($('.sf-col-group').textContent, 'Archived 1');
		assert.ok($('.sf-col-group').compareDocumentPosition(items[1]) & window.Node.DOCUMENT_POSITION_FOLLOWING, 'the archived result sits under its heading');
		assert.deepEqual(all('.sf-col-snippet mark').map(mark => [mark.textContent, mark.dataset.match]), [['elastic', 'near'], ['elastic', 'near']], 'the corrected word is highlighted as a near spelling');
		assert.equal(all('.sf-col-snippet mark')[0].title, 'Near spelling of “elastik”');
		assert.equal(items[0].dataset.current, 'true', 'the open session is marked');
		items[0].focus();
		await key(items[0], 'ArrowDown');
		assert.equal(document.activeElement, items[1], '↓ moves to the next result');
		await key(items[1], 'Home');
		assert.equal(document.activeElement, items[0]);
		await act(async () => { items[1].click(); });
		await tick(50);
		assert.ok(mock.calls.some(call => call[0] === 'open' && call[1] === 'archived'), 'a click opens that session');
		assert.ok(panes.live.has('search-column'), 'and leaves the column open');
		assert.equal(await key(items[1], 'Escape'), true);
		assert.equal(panes.live.has('search-column'), false, 'Escape inside the column closes it');
	} finally { panes.restore(); }
});
