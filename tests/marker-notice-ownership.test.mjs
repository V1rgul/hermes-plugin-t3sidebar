import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { captureScope, createController, HermesT3Sidebar } from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
dom.window.document.hasFocus = () => true;
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const rest = mock.ctx.rest;
let root, controller;
const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const notes = () => [...document.querySelectorAll('.sf-strip li[data-error=true]')].map(node => node.textContent);
async function mountWithHeldAck(wrapMutate) {
	const wokeAt = Math.floor(Date.now() / 1000) - 60;
	mock.control.metadata.sessions.design = { state: 'active', pinned: false, settled_at: null, wake_at: null, woke_at: wokeAt, updated_at: wokeAt };
	let attempts = 0;
	const { promise: held, resolve: finish, reject: fail } = Promise.withResolvers();
	mock.ctx.rest = (path, options) => options?.body?.action !== 'ack_wake' ? rest.call(mock.ctx, path, options) : attempts++ ? new Promise(() => {}) : held;
	controller = createController(mock.ctx);
	if (wrapMutate) controller.mutate = wrapMutate(controller.mutate.bind(controller));
	root = createRoot(document.querySelector('#app'));
	await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
	await tick(); await tick();
	assert.equal(attempts, 1, 'the Woke acknowledgment is in flight, holding the writer');
	return Object.assign((error = new Error('fixture acknowledgment failed')) => fail(error), { succeed: () => finish(rest.call(mock.ctx, '/sessions/design', { method: 'POST', body: { action: 'ack_wake', woke_at: wokeAt } })) });
}
afterEach(async () => {
	if (root) { await act(async () => root.unmount()); root = null; }
	controller?.dispose(); controller = null; mock.ctx.rest = rest;
	mock.reset();
});

test('a late failure for a thread no longer shown publishes no notice', async () => {
	const fail = await mountWithHeldAck();
	await act(async () => mock.host.state.focusedStoredSessionId.set('readme')); await tick();
	await act(async () => fail()); await tick();
	assert.deepEqual(notes().filter(text => /marker could not be acknowledged/.test(text)), []);
});

const archiveReadme = () => act(async () => document.querySelector('[data-session-id="readme"] [aria-label="Archive session"]').click());
const archivePosts = () => mock.calls.filter(call => call[0] === 'rest' && call[1] === '/sessions/readme/archive' && call[2]?.method === 'POST').length;

test('an action during an acknowledgment waits for it, then runs whether the acknowledgment succeeds or fails', async () => {
	for (const outcome of ['succeed', 'fail']) {
		const fail = await mountWithHeldAck();
		await archiveReadme(); await tick();
		assert.deepEqual([archivePosts(), notes()], [0, []], 'the archive neither overlaps the acknowledgment nor reports an error');
		await act(async () => outcome === 'fail' ? fail() : fail.succeed()); await tick(); await tick();
		assert.equal(archivePosts(), 1, outcome);
		assert.equal(mock.control.rows.find(row => row.id === 'readme').archived, true, outcome);
		await act(async () => root.unmount()); root = null; controller.dispose(); mock.ctx.rest = rest; mock.reset();
	}
});

// Opens a card carrying both markers and holds its Woke acknowledgement, the first of the two.
async function openWithHeldWake() {
	const wokeAt = Math.floor(Date.now() / 1000) - 60, { promise: held, resolve: release } = Promise.withResolvers();
	mock.control.metadata.sessions.design = { state: 'active', pinned: false, settled_at: null, wake_at: null, woke_at: wokeAt, updated_at: wokeAt };
	mock.ctx.rest = async (path, options) => { if (options?.body?.action === 'ack_wake') await held; return rest.call(mock.ctx, path, options); };
	controller = createController(mock.ctx);
	const scope = captureScope();
	const opened = controller.open(scope, { id: 'design', status: 'idle', meta: { woke_at: wokeAt }, completion: { done_token: 'turn-1' } });
	await new Promise(resolve => setTimeout(resolve, 0));
	return { scope, opened, release };
}

test('opening a card with two markers reports no error when an action takes the writer between them', async () => {
	const { scope, opened, release } = await openWithHeldWake();
	const archived = controller.mutate(scope, 'readme', { action: 'archive' });
	release();
	await Promise.all([opened, archived]);
	assert.equal(mock.control.rows.find(row => row.id === 'readme').archived, true);
});

test('a delete waiting for an acknowledgment is refused if its session changes meanwhile', async () => {
	const { scope, opened, release } = await openWithHeldWake();
	const deleted = assert.rejects(controller.delete(scope, { id: 'readme', status: 'idle' }), /session changed, so it was not deleted/);
	await new Promise(resolve => setTimeout(resolve, 0));
	mock.control.rows.find(row => row.id === 'readme').runtime_generation = 1;
	release();
	await Promise.all([opened, deleted]);
	assert.ok(mock.control.rows.some(row => row.id === 'readme'));
});

test('the error of an action that waited replaces the acknowledgment notice', async () => {
	const fail = await mountWithHeldAck(), held = mock.ctx.rest;
	mock.ctx.rest = (path, options) => path === '/sessions/readme/archive' && options?.method === 'POST' ? Promise.reject(new Error('fixture archive failed')) : held(path, options);
	await archiveReadme(); await tick();
	await act(async () => fail()); await tick(); await tick();
	assert.deepEqual(notes(), ['fixture archive failed']);
});

test('a marker failure does not replace a foreground error queued in the same render batch', { timeout: 30_000 }, async () => {
	const { promise: queued, resolve: foregroundQueued } = Promise.withResolvers();
	const { promise: reported, resolve: markerReporting } = Promise.withResolvers();
	const fail = await mountWithHeldAck(mutate => async (...args) => {
		// Stands for any action refused before it needs the writer.
		try { if (args[2]?.action === 'archive') throw new Error('fixture refusal'); return await mutate(...args); }
		catch (error) {
			const signal = { archive: foregroundQueued, ack_wake: markerReporting }[args[2]?.action];
			if (signal) {
				const message = error.message;
				Object.defineProperty(error, 'message', { get() { signal(); return message; } });
			}
			throw error;
		}
	});
	await act(async () => {
		document.querySelector('[data-session-id="readme"] [aria-label="Archive session"]').click();
		await queued;
		assert.deepEqual(notes(), [], 'the foreground error has not committed when the marker rejects');
		fail();
		await reported;
	});
	await tick();
	assert.deepEqual(notes(), ['fixture refusal']);
});

test('a failure for the thread still shown is reported', async () => {
	const fail = await mountWithHeldAck();
	await act(async () => fail()); await tick();
	assert.deepEqual(notes(), ['Thread opened, but its Woke marker could not be acknowledged: fixture acknowledgment failed']);
});
