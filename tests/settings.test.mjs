import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import plugin from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const storage = mock.ctx.storage;
let root;
const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const $ = selector => document.querySelector(selector);
const button = label => [...document.querySelectorAll('button')].find(node => node.textContent === label || node.getAttribute('aria-label') === label);
// Monday shares a preset with tomorrow on Sunday and with next week on Monday.
const dayChoice = pattern => [...document.querySelectorAll('button')].find(node => pattern.test(node.getAttribute('aria-label') || ''));
const tomorrowAt = time => dayChoice(new RegExp(`^Tomorrow(, Monday)? at ${time}$`)), weekAt = time => dayChoice(new RegExp(`^(In 1 week|Monday, in 1 week) at ${time}$`));
// A choice's visible name, without its decorative glyph.
const named = node => [...node.childNodes].filter(child => !(child.nodeType === 1 && child.getAttribute('aria-hidden'))).map(child => child.textContent).join('');
const pressed = group => { const node = $(`[role=group][aria-label="${group}"] button[aria-pressed=true]`); return node ? named(node) : null; };
const option = (group, label) => [...document.querySelectorAll(`[role=group][aria-label="${group}"] button`)].find(node => named(node) === label);
async function click(node) { assert.ok(node); await act(async () => node.click()); await tick(); }
async function input(node, value) {
	await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); });
	await tick();
}
async function render() {
	root = createRoot($('#app'));
	await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient },
		React.createElement(React.Fragment, null, mock.control.settings.render(), mock.control.contributions[0].render()))));
	await tick(); await tick();
}
afterEach(async () => {
	if (root) { await act(async () => root.unmount()); root = null; }
	mock.control.disposers.forEach(dispose => dispose());
	mock.ctx.storage = storage; mock.reset();
});

test('preset time defaults to 09:00 and a verified settings save updates both options in an already-open menu', async t => {
	const now = new Date('2026-10-23T23:59:59').getTime();
	t.mock.method(Date, 'now', () => now);
	mock.reset();
	plugin.register(mock.ctx); await render();
	assert.equal($('[aria-label="Snooze preset time"]').value, '09:00');
	const originalDeadline = mock.control.metadata.sessions.snoozed.wake_at;
	await click($('[data-session-id="design"] [aria-label="Snooze session"]'));
	assert.ok(tomorrowAt('9:00')); assert.ok(weekAt('9:00'));
	assert.equal(document.querySelectorAll('.sf-snooze-info').length, 0, 'unsnoozed sessions have no existing-wake information');
	await input($('[aria-label="Snooze preset time"]'), '14:35');
	assert.equal(storage.get('snooze-time'), '14:35');
	assert.ok(tomorrowAt('14:35')); assert.ok(weekAt('14:35'));
	assert.equal(tomorrowAt('9:00') === undefined, true);
	assert.equal(mock.control.metadata.sessions.snoozed.wake_at, originalDeadline, 'a preference change cannot reschedule existing snoozes');
	await click(tomorrowAt('14:35'));
	assert.equal(mock.control.metadata.sessions.design.wake_at, new Date('2026-10-24T14:35:00').getTime() / 1000);
	await click(weekAt('14:35'));
	assert.equal(mock.control.metadata.sessions.design.wake_at, new Date('2026-10-30T14:35:00').getTime() / 1000);
});

test('preset time persists through a fresh query cache/remount and is a Desktop preference across sources', async () => {
	plugin.register(mock.ctx); await render();
	await input($('[aria-label="Snooze preset time"]'), '07:15');
	await act(async () => root.unmount()); root = null;
	mock.queryClient.clear(); await render();
	assert.equal($('[aria-label="Snooze preset time"]').value, '07:15');
	await act(async () => mock.switchScope('source-b', 'other')); await tick(); await tick();
	await click($('[data-session-id="design"] [aria-label="Snooze session"]'));
	assert.ok(tomorrowAt('7:15')); assert.ok(weekAt('7:15'));
});

for (const [pinned, time, tokens] of [
	['1', '24:00', 'false'], [3, '9:00', 0], [0, null, null], [true, {}, {}], [null], [{}]
]) test(`invalid stored settings ${JSON.stringify([pinned, time, tokens])} safely use the defaults`, async () => {
	storage.set('pinned-lines', pinned);
	if (time !== undefined) storage.set('snooze-time', time);
	if (tokens !== undefined) storage.set('show-tokens', tokens);
	plugin.register(mock.ctx); await render();
	assert.equal(pressed('Pinned sessions'), '2 lines');
	assert.equal($('.sf-scroll').dataset.pinnedLines, '2');
	if (tokens !== undefined) {
		assert.equal($('[role=switch][aria-label="Show token counts"]').getAttribute('aria-checked'), 'true');
		assert.ok($('[data-session-id="design"] .sf-token'));
	}
	if (time !== undefined) {
		assert.equal($('[aria-label="Snooze preset time"]').value, '09:00');
		await click($('[data-session-id="design"] [aria-label="Snooze session"]'));
		assert.ok(tomorrowAt('9:00')); assert.ok(weekAt('9:00'));
	}
});

test('settings rejects empty input and failed storage writes without publishing a false saved value', async () => {
	plugin.register(mock.ctx); await render();
	await input($('[aria-label="Snooze preset time"]'), '');
	assert.match($('[role=alert]').textContent, /valid time/);
	assert.equal($('[aria-label="Snooze preset time"]').value, '09:00');
	mock.ctx.storage = { ...storage, set() { throw new Error('fixture storage unavailable'); } };
	await input($('[aria-label="Snooze preset time"]'), '12:45');
	assert.match($('[role=alert]').textContent, /storage unavailable/);
	assert.equal($('[aria-label="Snooze preset time"]').value, '09:00');
	mock.ctx.storage = { ...storage, set() {} };
	await input($('[aria-label="Snooze preset time"]'), '12:45');
	assert.match($('[role=alert]').textContent, /not saved/);
	assert.equal($('[aria-label="Snooze preset time"]').value, '09:00');
	await click($('[data-session-id="design"] [aria-label="Snooze session"]'));
	assert.ok(tomorrowAt('9:00')); assert.ok(weekAt('9:00'));
});

test('Pinned sessions defaults to two lines, switches the mounted sidebar immediately and persists across remounts and sources', async () => {
	plugin.register(mock.ctx); await render();
	assert.equal(pressed('Pinned sessions'), '2 lines');
	assert.equal($('.sf-scroll').dataset.pinnedLines, '2');
	await click(option('Pinned sessions', '1 line'));
	assert.equal(storage.get('pinned-lines'), 1);
	assert.equal(pressed('Pinned sessions'), '1 line');
	assert.equal($('.sf-scroll').dataset.pinnedLines, '1');
	await act(async () => root.unmount()); root = null;
	mock.queryClient.clear(); await render();
	assert.equal(pressed('Pinned sessions'), '1 line');
	assert.equal($('.sf-scroll').dataset.pinnedLines, '1');
	await act(async () => mock.switchScope('source-b', 'other')); await tick(); await tick();
	assert.equal($('.sf-scroll').dataset.pinnedLines, '1');
	await click(option('Pinned sessions', '2 lines'));
	assert.equal(storage.get('pinned-lines'), 2);
	assert.equal($('.sf-scroll').dataset.pinnedLines, '2');
});

test('Pinned sessions rejects failed and unverified saves without changing the mounted sidebar', async () => {
	plugin.register(mock.ctx); await render();
	mock.ctx.storage = { ...storage, set() { throw new Error('fixture storage unavailable'); } };
	await click(option('Pinned sessions', '1 line'));
	assert.match($('[role=alert]').textContent, /storage unavailable/);
	assert.equal(pressed('Pinned sessions'), '2 lines');
	assert.equal($('.sf-scroll').dataset.pinnedLines, '2');
	mock.ctx.storage = { ...storage, set() {} };
	await click(option('Pinned sessions', '1 line'));
	assert.match($('[role=alert]').textContent, /not saved/);
	assert.equal(pressed('Pinned sessions'), '2 lines');
	assert.equal($('.sf-scroll').dataset.pinnedLines, '2');
	mock.ctx.storage = storage;
	await click(option('Pinned sessions', '1 line'));
	assert.equal(document.querySelectorAll('[role=alert]').length, 0);
	assert.equal($('.sf-scroll').dataset.pinnedLines, '1');
});

test('unavailable storage reads leave settings and default presets usable', async () => {
	mock.ctx.storage = { ...storage, get() { throw new Error('fixture storage unavailable'); } };
	plugin.register(mock.ctx); await render();
	assert.equal($('[aria-label="Snooze preset time"]').value, '09:00');
	assert.equal($('[role=switch][aria-label="Show token counts"]').getAttribute('aria-checked'), 'true');
	assert.ok($('[data-session-id="design"] .sf-token'));
	await click($('[data-session-id="design"] [aria-label="Snooze session"]'));
	assert.ok(tomorrowAt('9:00')); assert.ok(weekAt('9:00'));
});

test('Show token counts defaults on, updates all shelves immediately and persists across remounts and sources', async () => {
	plugin.register(mock.ctx); await render();
	const toggle = () => $('[role=switch][aria-label="Show token counts"]');
	const cards = () => [...document.querySelectorAll('.sf-row')];
	const metadata = () => cards().map(row => ({ id: row.dataset.sessionId, provider: row.querySelector('.sf-provider')?.getAttribute('aria-label'), time: row.querySelector('.sf-time')?.textContent, title: row.querySelector('.sf-row-title').textContent }));
	assert.equal(toggle().getAttribute('aria-checked'), 'true');
	for (const section of ['pinned', 'active', 'working', 'snoozed', 'archived']) assert.ok($(`[data-section="${section}"] .sf-token`), section);
	assert.ok(cards().every(row => row.querySelector('.sf-token')));
	const before = metadata();
	await click(toggle());
	assert.equal(storage.get('show-tokens'), false);
	assert.equal(toggle().getAttribute('aria-checked'), 'false');
	assert.equal(document.querySelectorAll('.sf-token, [aria-label^="Total tokens:"]').length, 0);
	assert.deepEqual(metadata(), before, 'provider, status/time, title and row order remain unchanged');
	await act(async () => root.unmount()); root = null;
	mock.queryClient.clear(); await render();
	assert.equal(toggle().getAttribute('aria-checked'), 'false');
	assert.equal(document.querySelectorAll('.sf-token').length, 0);
	await act(async () => mock.switchScope('source-b', 'other')); await tick(); await tick();
	assert.equal(document.querySelectorAll('.sf-token').length, 0);
	await click(toggle());
	assert.equal(storage.get('show-tokens'), true);
	assert.equal(toggle().getAttribute('aria-checked'), 'true');
	assert.ok(cards().every(row => row.querySelector('.sf-token')));
});

test('Show token counts removes unavailable-value placeholders as well as zero and known counts', async () => {
	const design = mock.control.rows.find(row => row.id === 'design');
	delete design.total_tokens; delete design.input_tokens; delete design.output_tokens;
	Object.assign(mock.control.rows.find(row => row.id === 'pinned'), { total_tokens: 0 });
	plugin.register(mock.ctx); await render();
	assert.equal($('[data-session-id="design"] .sf-token').textContent, '—');
	assert.equal($('[data-session-id="pinned"] .sf-token').textContent, '0');
	await click($('[role=switch][aria-label="Show token counts"]'));
	assert.equal(document.querySelectorAll('.sf-token').length, 0);
});

test('Show token counts rejects failed and unverified saves without changing cards, then recovers', async () => {
	plugin.register(mock.ctx); await render();
	const toggle = () => $('[role=switch][aria-label="Show token counts"]');
	mock.ctx.storage = { ...storage, set() { throw new Error('fixture storage unavailable'); } };
	await click(toggle());
	assert.match($('[role=alert]').textContent, /storage unavailable/);
	assert.equal(toggle().getAttribute('aria-checked'), 'true');
	assert.ok($('[data-session-id="design"] .sf-token'));
	mock.ctx.storage = { ...storage, set() {} };
	await click(toggle());
	assert.match($('[role=alert]').textContent, /not saved/);
	assert.equal(toggle().getAttribute('aria-checked'), 'true');
	assert.ok($('[data-session-id="design"] .sf-token'));
	mock.ctx.storage = storage;
	await click(toggle());
	assert.equal(document.querySelectorAll('[role=alert], .sf-token').length, 0);
});

test('the Working indicator setting defaults to Normal, persists, switches every card without a reload and rejects failed saves', async () => {
	mock.control.live.find(item => item.id === 'runtime-worker').running_subagents = 2;
	mock.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'idle', running_subagents: null, awaiting_processes: true });
	plugin.register(mock.ctx); await render();
	const badge = id => {
		const status = $(`[data-session-id="${id}"] .sf-status`);
		return { agent: status.dataset.agent ?? null, glyph: status.querySelector('svg')?.querySelectorAll('path').length ?? 0, count: status.querySelector('.sf-subagents')?.textContent ?? null, label: status.querySelector('.sf-sr').textContent };
	};
	const plain = { agent: null, glyph: 8, count: null, label: 'Working' };
	assert.equal(pressed('Working indicator'), 'Normal');
	assert.deepEqual(badge('root'), plain);
	assert.deepEqual(badge('design'), plain);
	assert.equal($('[data-session-id="root"] .sf-open').dataset.sfTip.split('\n').at(-1), 'working');
	await click(option('Working indicator', 'Detailed'));
	assert.equal(storage.get('working-details'), true);
	assert.equal(pressed('Working indicator'), 'Detailed');
	assert.deepEqual(badge('root'), { agent: 'true', glyph: 1, count: '+2', label: 'Working: Agent working · 2 subagents running' });
	assert.deepEqual(badge('design'), { agent: null, glyph: 0, count: null, label: 'Working' });
	assert.equal($('[data-session-id="root"] .sf-open').dataset.sfTip.split('\n').at(-1), 'Agent working · 2 subagents running');
	await act(async () => root.unmount()); mock.queryClient.removeQueries({ queryKey: ['hermes-t3sidebar-preferences'] }); await render();
	assert.equal(pressed('Working indicator'), 'Detailed');
	assert.deepEqual(badge('root'), { agent: 'true', glyph: 1, count: '+2', label: 'Working: Agent working · 2 subagents running' });
	await click(option('Working indicator', 'Normal'));
	assert.equal(storage.get('working-details'), false);
	assert.deepEqual(badge('root'), plain);
	mock.ctx.storage = { ...storage, set() { throw new Error('fixture storage unavailable'); } };
	await click(option('Working indicator', 'Detailed'));
	assert.match($('[role=alert]').textContent, /storage unavailable/);
	assert.equal(pressed('Working indicator'), 'Normal');
	assert.deepEqual(badge('root'), plain);
});

test('the settings page has no Experimental section and asks the backend for no setting', async () => {
	plugin.register(mock.ctx); await render();
	assert.equal($('section.sf-experimental'), null);
	assert.doesNotMatch(document.body.textContent, /Experimental|Banked reset expiries/);
	assert.deepEqual(mock.calls.filter(call => String(call[1]).startsWith('/settings')), []);
});

test('settings sit in Session cards, Snooze and Sound groups whose headings and cards follow the Desktop shell', async () => {
	const page = () => [...document.querySelectorAll('section[aria-label]')].filter(section => section.querySelector('.sf-settings-heading')).map(section => ({
		title: section.querySelector('h3').textContent,
		icon: section.querySelector('h3 svg')?.dataset.pixelIcon ? 'pixel' : section.querySelector('h3 svg[data-icon]') ? 'tabler' : null,
		card: section.querySelector('.portal-card.global-settings-card') ? 'redesign' : section.querySelector('.sf-settings-card') ? 'classic' : null,
		settings: [...section.querySelectorAll('[role=group][aria-label], [role=switch], input[aria-label], [aria-label="Done/Input sound"]')].map(node => node.getAttribute('aria-label'))
	}));
	const groups = { 'Session cards': ['Working indicator', 'Pinned sessions', 'Show token counts'], Snooze: ['Snooze preset time'], Sound: ['Done/Input sound'] };
	plugin.register(mock.ctx); await render();
	assert.deepEqual(page(), Object.entries(groups).map(([title, settings]) => ({ title, icon: 'tabler', card: 'classic', settings })));
	assert.ok($('section[aria-label="Sound"] .sf-settings-card').contains(button('Go to setting')), "the Desktop-sound status stays in the Sound card");
	await act(async () => root.unmount());
	mock.control.portal = true; await render();
	assert.deepEqual(page(), Object.entries(groups).map(([title, settings]) => ({ title, icon: 'pixel', card: 'redesign', settings })));
	assert.equal($('section[aria-label="Sound"] .global-settings-card').children.length, 1, 'one card child: no divider between the sound row and its status line');
});

test('each Working indicator choice draws the glyph session cards show in that mode', async () => {
	mock.control.live.find(item => item.id === 'runtime-worker').running_subagents = 2;
	plugin.register(mock.ctx); await render();
	const paths = node => [...node.querySelectorAll('path')].map(path => path.getAttribute('d'));
	const glyph = label => paths(option('Working indicator', label).querySelector('svg'));
	const card = () => paths($('[data-session-id="root"] .sf-status svg'));
	assert.deepEqual(glyph('Normal'), card());
	await click(option('Working indicator', 'Detailed'));
	assert.deepEqual(glyph('Detailed'), card());
	assert.notDeepEqual(glyph('Normal'), glyph('Detailed'));
});
