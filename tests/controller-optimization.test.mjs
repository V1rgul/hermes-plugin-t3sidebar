import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { QueryClient, QueryObserver, MutationObserver } from '@tanstack/react-query';
import { createController, captureScope, scopeKey } from '../desktop/plugin.js';
import * as mock from './sdk.mock.mjs';

function gate() {
	let release, enter;
	const started = new Promise(resolve => { enter = resolve; });
	const waiting = new Promise(resolve => { release = resolve; });
	return { started, release, async wait() { enter(); await waiting; } };
}

function fixture(t, action, { disabledWhileMutating = false, failure } = {}) {
	t.mock.method(Date, 'now', () => 1_800_000_000_000);
	mock.reset();
	const scope = captureScope(), key = [...scopeKey(scope), 'metadata'], verification = gate();
	const reconciliation = failure === 'wrong-wake' ? gate() : null;
	mock.control.metadata.sessions.design = { state: action === 'restore' ? 'settled' : 'active', pinned: false, wake_at: null, woke_at: 123 };
	mock.control.metadata.completions = { design: { done_token: 'done-123', done_at: 123 } };
	// Seed the cache with what a state read returns, the fixture's unknown build included.
	const initial = { ...structuredClone(mock.control.metadata), build: null };
	const payload = { action, ...(action === 'snooze' ? { wake_at: Math.floor(Date.now() / 1000) + 3600 } : action === 'ack_done' ? { done_token: 'done-123' } : action === 'ack_wake' ? { woke_at: 123 } : {}) };
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
	client.setQueryData(key, initial);
	let stateReads = 0, posts = 0, invalidations = 0, readback;
	const originalInvalidate = client.invalidateQueries.bind(client);
	client.invalidateQueries = (...args) => { invalidations++; return originalInvalidate(...args); };
	const controller = createController({ ...mock.ctx, rest: async (path, options) => {
		if (options?.method === 'POST') {
			posts++;
			if (failure === 'unconfirmed') mock.control.dropWrite = true;
			const write = failure === 'wrong-wake' ? { ...options, body: { ...options.body, wake_at: payload.wake_at + 60 } } : options;
			await mock.ctx.rest(path, write);
			if (failure === 'ambiguous') throw new Error('reply lost after commit');
			return { version: 999, sessions: {} }; // A POST reply is not independent verification.
		}
		if (path === '/state') {
			stateReads++;
			if (stateReads === 1) {
				await verification.wait();
				if (failure === 'readback') throw new Error('readback unavailable');
				const value = await mock.ctx.rest(path, options);
				readback = structuredClone(value);
				return value;
			}
			if (reconciliation) await reconciliation.wait();
		}
		return mock.ctx.rest(path, options);
	} }, client);
	const options = { queryKey: key, queryFn: () => controller.metadata(scope), staleTime: 2000, retry: false, enabled: true };
	const observer = new QueryObserver(client, options), observed = [];
	const unsubscribe = observer.subscribe(result => observed.push(result.data));
	const mutation = new MutationObserver(client, { mutationFn: () => controller.mutate(scope, 'design', payload) });
	const stopMutation = mutation.subscribe(result => {
		if (disabledWhileMutating) observer.setOptions({ ...options, enabled: !result.isPending });
	});
	t.after(() => { verification.release(); reconciliation?.release(); stopMutation(); unsubscribe(); controller.dispose(); client.clear(); });
	return { scope, key, client, controller, observer, mutation, verification, reconciliation, initial, observed,
		recovery: () => client.getQueryCache().find({ queryKey: key, exact: true })?.promise,
		get readback() { return readback; }, get stateReads() { return stateReads; }, get posts() { return posts; }, get invalidations() { return invalidations; } };
}

test('only an advertised minimal write skips the POST snapshot, never the independent readback', async t => {
	mock.reset();
	const scope = captureScope(), key = [...scopeKey(scope), 'metadata'];
	const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
	let supported = true;
	const posts = [];
	const controller = createController({ ...mock.ctx, rest: async (path, options) => {
		const result = await mock.ctx.rest(path, options);
		if (path === '/state') return supported ? { ...result, minimal_writes: true } : result;
		posts.push(options.body);
		return options.body.minimal ? null : result;
	} }, client);
	t.after(() => { controller.dispose(); client.clear(); });
	client.setQueryData(key, await controller.metadata(scope));
	await controller.mutate(scope, 'design', { action: 'pin' });
	assert.equal(client.getQueryData(key).sessions.design.pinned, true);
	supported = false;
	await controller.mutate(scope, 'design', { action: 'unpin' });
	assert.equal(client.getQueryData(key).sessions.design.pinned, false);
	await controller.mutate(scope, 'design', { action: 'pin' });
	assert.deepEqual(posts, [{ action: 'pin', minimal: true }, { action: 'unpin', minimal: true }, { action: 'pin' }]);
});

for (const action of ['pin', 'snooze', 'restore', 'ack_done', 'ack_wake']) {
	for (const disabledWhileMutating of [false, true]) {
		test(`${action} publishes independent readback without a duplicate metadata fetch (${disabledWhileMutating ? 'mutation-disabled/re-enabled' : 'active'} observer)`, { timeout: 30000 }, async t => {
			const f = fixture(t, action, { disabledWhileMutating });
			const work = f.mutation.mutate();
			await f.verification.started;
			assert.deepEqual(f.client.getQueryData(f.key), f.initial, 'no optimistic or POST-response publication');
			assert.equal(f.posts, 1); assert.equal(f.stateReads, 1);
			assert.equal(f.observer.options.enabled, !disabledWhileMutating);
			f.verification.release();
			const verified = await work;
			assert.equal(f.observer.options.enabled, true);
			assert.notDeepEqual(f.readback, f.initial, 'the independent read confirmed a change');
			assert.deepEqual(verified, f.readback, 'the mutation returns the independent readback');
			assert.deepEqual(f.client.getQueryData(f.key), f.readback, 'the cache publishes the independent readback');
			assert.deepEqual(f.observer.getCurrentResult().data, f.readback);
			assert.ok(f.observed.some(value => isDeepStrictEqual(value, f.readback)));
			assert.equal(f.client.getQueryState(f.key).isInvalidated, false);
			assert.equal(f.invalidations, 0, 'verified metadata must not be invalidated in finally');
			assert.equal(f.stateReads, 1, 'publication and observer re-enable must not reread metadata');
			await f.observer.refetch();
			assert.equal(f.stateReads, 2, 'ordinary recovery refetch remains available');
		});

		test(`${action} verification failure retains reconciliation (${disabledWhileMutating ? 'mutation-disabled/re-enabled' : 'active'} observer)`, { timeout: 30000 }, async t => {
			const failure = action === 'snooze' && !disabledWhileMutating ? 'wrong-wake' : 'unconfirmed';
			const f = fixture(t, action, { disabledWhileMutating, failure });
			const rejected = assert.rejects(f.mutation.mutate(), /did not confirm/);
			await f.verification.started;
			f.verification.release(); await rejected;
			if (f.reconciliation) {
				await f.reconciliation.started;
				assert.deepEqual(f.client.getQueryData(f.key), f.initial, 'mismatched readback must not be published as verified');
				assert.ok(f.observed.every(value => isDeepStrictEqual(value, f.initial)), `metadata shown before recovery: ${JSON.stringify(f.observed)}`);
				f.reconciliation.release();
			}
			await f.recovery();
			assert.equal(f.observer.options.enabled, true);
			assert.equal(f.invalidations, 1);
			assert.equal(f.stateReads, 2, 'failed verification must trigger independent recovery');
			assert.deepEqual(f.client.getQueryData(f.key), f.reconciliation ? f.readback : f.initial);
		});
	}
}

for (const failure of ['ambiguous', 'readback']) {
	test(`${failure} metadata failure still reconciles an observed query`, { timeout: 30000 }, async t => {
		const f = fixture(t, 'pin', { disabledWhileMutating: true, failure });
		const rejected = assert.rejects(f.mutation.mutate(), /reply lost|readback unavailable/);
		if (failure === 'readback') await f.verification.started;
		f.verification.release(); await rejected; await f.recovery();
		assert.equal(f.invalidations, 1);
		assert.equal(f.stateReads, failure === 'ambiguous' ? 1 : 2);
		assert.equal(f.client.getQueryData(f.key).sessions.design.pinned, true, 'recovery observes the committed metadata');
	});
}