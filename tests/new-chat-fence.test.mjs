import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createController, captureScope } from '../desktop/plugin.js';
import * as mock from './sdk.mock.mjs';

afterEach(() => mock.reset());

test('a default new chat that resolves after a source switch is rejected', async () => {
	const scope = captureScope();
	const host = { ...mock.host, async newChat(route) { mock.host.newChat(route); mock.switchScope('source-b'); } };
	const controller = createController(mock.ctx, mock.queryClient, { capture: captureScope, routes: mock.host.profileRoutes, host });
	await assert.rejects(controller.newChat(scope), /Source\/profile changed/);
	assert.equal(mock.calls.filter(call => call[0] === 'new').length, 1);
	controller.dispose();
});

test('a default new chat that resolves after disposal is rejected', async () => {
	const scope = captureScope();
	let controller;
	const host = { ...mock.host, async newChat(route) { mock.host.newChat(route); controller.dispose(); } };
	controller = createController(mock.ctx, mock.queryClient, { capture: captureScope, routes: mock.host.profileRoutes, host });
	await assert.rejects(controller.newChat(scope), /Source\/profile changed/);
});
