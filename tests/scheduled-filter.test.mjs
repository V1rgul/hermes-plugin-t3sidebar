import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { scheduledRows, createController, HermesT3Sidebar } from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
let root, controller;
const tick = async () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const click = async node => { assert.ok(node); await act(async () => node.click()); await tick(); await tick(); };
const filter = () => document.querySelector('.sf-scheduled');
const count = () => document.querySelector('.sf-unread')?.textContent ?? null;
const cards = () => [...document.querySelectorAll('[data-session-id]')].map(node => node.dataset.sessionId);
const card = id => document.querySelector(`[data-session-id="${id}"]`);
const labelled = (label, parent) => parent.querySelector(`[aria-label="${label}"]`);
async function mount() {
	controller = createController(mock.ctx);
	root = createRoot(document.getElementById('app'));
	await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
	await tick(); await tick();
}
const now = () => Date.now() / 1000;
const run = (id, age, fields) => ({ id, source: 'cron', title: `${id} report`, cwd: '/projects/docs', project: { id: 'p_docs', name: 'Docs', cwd: '/projects/docs', icon: 'book', color: '#2f9a37' }, last_active: now() - age, message_count: 4, unread: false, running: false, ...fields });
beforeEach(() => { mock.control.scheduled = [run('older', 90_000, { unread: true }), run('newest', 60), run('middle', 4000, { unread: true })]; });
afterEach(async () => { if (root) await act(async () => root.unmount()); root = null; controller?.dispose(); controller = null; mock.reset(); });

test('the filter replaces the shelves with one list of scheduled results, and turning it off restores them', async () => {
	await mount();
	const usual = cards();
	assert.equal(count(), '2');
	assert.ok(!usual.includes('newest'));
	assert.ok(!mock.calls.some(call => call[1] === '/scheduled'), 'results are read only while the filter is on');
	await click(filter());
	assert.equal(filter().getAttribute('aria-pressed'), 'true');
	assert.deepEqual(cards(), ['newest', 'middle', 'older']);
	assert.deepEqual([...document.querySelectorAll('.sf-section-toggle')], [], 'no shelf headings, Archived included');
	assert.equal(card('newest').querySelector('.sf-project-name').textContent, 'Docs');
	assert.ok(card('newest').querySelector('.sf-project-icon [data-codicon="book"]'));
	await click(filter());
	assert.deepEqual(cards(), usual);
});

test('opening an unread result marks it read in Hermes and lowers the number', async () => {
	await mount(); await click(filter());
	assert.ok(card('middle').querySelector('[data-status="done"]'));
	await click(card('middle').querySelector('.sf-open'));
	assert.ok(mock.calls.some(call => call[0] === 'open' && call[1] === 'middle'));
	assert.deepEqual(mock.calls.filter(call => call[2] === 'inbox.read').map(call => call[3].session_id), ['middle']);
	assert.equal(count(), '1');
	assert.equal(card('middle').querySelector('[data-status="done"]'), null);
	await click(card('newest').querySelector('.sf-open'));
	assert.equal(mock.calls.filter(call => call[2] === 'inbox.read').length, 1, 'a read result needs no write');
});

test('archiving an unread result removes its card and its share of the number', async () => {
	await mount(); await click(filter());
	await click(labelled('Archive session', card('older')));
	assert.deepEqual(cards(), ['newest', 'middle']);
	assert.equal(mock.control.scheduled.find(row => row.id === 'older').archived, true);
	assert.equal(count(), '1');
});

test('results offer no snooze or pin, whose shelves would never show them', async () => {
	await mount(); await click(filter());
	assert.equal(labelled('Snooze session', card('newest')), null);
	await click(labelled('Actions for newest report', card('newest')));
	const menu = document.querySelector('[aria-label="Session actions"]');
	assert.equal(labelled('Pin', menu), null);
	assert.ok(labelled('Delete session', menu));
});

test('an unsent reply marks its result instead of adding a new-session draft to Ready', async () => {
	mock.control.serverDrafts = [{ session_id: 'newest', text: 'Unsent reply', cwd: '/projects/docs', edited_at: now(), seq: 1 }]; mock.control.draftSeq = 1;
	await mount(); await click(filter());
	assert.equal(card('newest').dataset.hasDraft, 'true');
	await click(filter());
	assert.ok(!cards().includes('newest'));
});

test('a failed read says so and does not claim that there are no results', async () => {
	mock.control.scheduledError = true;
	await mount(); await click(filter());
	for (let attempt = 0; attempt < 5; attempt++) await tick();
	assert.match(document.body.textContent, /Scheduled results could not load/);
	assert.doesNotMatch(document.body.textContent, /No scheduled results/);
});

test('a run in progress shows Working from the scheduler, which the runtime feed does not report', () => {
	const [row] = scheduledRows([run('busy', 5, { running: true, started_at: 1234 })], [], {});
	assert.deepEqual([row.status, row.working, row.runStartedAt, row.section], ['working', true, 1234, 'active']);
	const [replied] = scheduledRows([run('replied', 5)], [{ id: 'r', session_key: 'replied', status: 'waiting' }], {});
	assert.equal(replied.status, 'waiting');
});
