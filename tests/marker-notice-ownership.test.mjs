import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { createController, HermesT3Sidebar } from '../desktop/plugin.js';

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
	let fail, attempts = 0;
	const held = new Promise((_, reject) => { fail = reject; });
	mock.ctx.rest = (path, options) => options?.body?.action !== 'ack_wake' ? rest.call(mock.ctx, path, options) : attempts++ ? new Promise(() => {}) : held;
	controller = createController(mock.ctx);
	if (wrapMutate) controller.mutate = wrapMutate(controller.mutate.bind(controller));
	root = createRoot(document.querySelector('#app'));
	await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
	await tick(); await tick();
	assert.equal(attempts, 1, 'the Woke acknowledgment is in flight, holding the writer');
	return (error = new Error('fixture acknowledgment failed')) => fail(error);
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

test('a late failure does not replace a foreground action error', async () => {
	const fail = await mountWithHeldAck();
	await act(async () => document.querySelector('[data-session-id="readme"] [aria-label="Archive session"]').click()); await tick();
	assert.deepEqual(notes(), ['Another hermes-t3sidebar change is still saving.']);
	await act(async () => fail()); await tick();
	assert.deepEqual(notes(), ['Another hermes-t3sidebar change is still saving.']);
});

test('a marker failure does not replace a foreground error queued in the same render batch', { timeout: 30_000 }, async () => {
	const { promise: queued, resolve: foregroundQueued } = Promise.withResolvers();
	const { promise: reported, resolve: markerReporting } = Promise.withResolvers();
	const fail = await mountWithHeldAck(mutate => async (...args) => {
		try { return await mutate(...args); }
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
	assert.deepEqual(notes(), ['Another hermes-t3sidebar change is still saving.']);
});

test('a failure for the thread still shown is reported', async () => {
	const fail = await mountWithHeldAck();
	await act(async () => fail()); await tick();
	assert.deepEqual(notes(), ['Thread opened, but its Woke marker could not be acknowledged: fixture acknowledgment failed']);
});
