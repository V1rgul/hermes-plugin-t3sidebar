import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import plugin, { createController, buildSections } from '../desktop/plugin.js';
import { startFixture } from './child-fixture.mjs';

// These deadlines only catch a hung fixture: a loaded machine can be many times slower than an idle one, and no assertion may depend on that.
const READY_MS = 60000, WATCHDOG_MS = 100000, TEST_MS = 110000;

test('frontend controller interoperates with real FastAPI and persistent SQLite metadata', { timeout: TEST_MS }, async () => {
	const fixture = startFixture(process.env.PYTHON || 'python', [new URL('./backend_fixture.py', import.meta.url).pathname], { readyMs: READY_MS });
	// Node's test timeout can leave the child alive without running finally, so use a separate watchdog.
	const timeout = setTimeout(() => fixture.stop(), WATCHDOG_MS);
	try {
		const line = await fixture.ready;
		const base = `http://127.0.0.1:${Number(line)}/api/plugins/${plugin.id}`;
		const rest = async (path, options = {}) => {
			const url = new URL(base + path);
			// Desktop's profileScoped adds the profile query parameter even when a plugin supplies only a bare path.
			url.searchParams.set('profile', 'default');
			const response = await fetch(url, { method: options.method || 'GET', headers: { 'content-type': 'application/json' }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
			const body = await response.json();
			if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(body)}`);
			return body;
		};
		const scope = { connectionId: 'fixture', profile: 'default', epoch: 1 };
		let cached;
		const pageCache = new QueryClient();
		const client = {
			fetchQuery: options => pageCache.fetchQuery(options), cancelQueries: async () => {},
			setQueryData: (key, data) => { if (key.at(-1) === 'metadata') cached = data; pageCache.setQueryData(key, data); },
			removeQueries: options => pageCache.removeQueries(options), invalidateQueries: async () => {}
		};
		const route = { connectionId: 'fixture', profile: 'default', targetProfile: 'default' };
		const env = { capture: () => scope, routes: async () => [route], host: {} };
		const controller = createController({ rest }, client, env);
		const offline = await controller.metadata(scope);
		assert.deepEqual(offline.sessions, {});
		assert.equal(offline.completions.durable.done_token, 'fixture-offline-turn');
		assert.ok(offline.completions.durable.done_at > 0);
		assert.equal((await controller.list(scope)).sessions.some(row => row.id === 'durable'), true, 'completion-only old history is recovered before any organization action');
		const secondCache = new QueryClient();
		const secondClient = createController({ rest }, secondCache, env);
		try {
			assert.deepEqual((await secondClient.metadata(scope)).completions, offline.completions);
			await secondClient.ackDone(scope, { id: 'durable', completion: offline.completions.durable });
			assert.deepEqual((await controller.metadata(scope)).completions, {}, 'one client acknowledgment clears the shared backend flag');
			const produce = async turn_id => {
				const response = await fetch(`http://127.0.0.1:${Number(line)}/fixture/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 'durable', turn_id }) });
				assert.equal(response.status, 200);
			};
			await produce('fixture-offline-turn');
			assert.deepEqual((await controller.metadata(scope)).completions, {}, 'a duplicate backend receipt cannot recreate a read flag');
			await produce('fixture-newer-turn');
			await secondClient.ackDone(scope, { id: 'durable', completion: offline.completions.durable });
			const current = (await controller.metadata(scope)).completions.durable;
			assert.equal(current.done_token, 'fixture-newer-turn', 'a stale acknowledgment preserves the newer completion');
			await secondClient.ackDone(scope, { id: 'durable', completion: current });
			assert.deepEqual((await controller.metadata(scope)).completions, {});
		} finally { secondClient.dispose(); secondCache.clear(); }
		const first = await controller.list(scope);
		assert.equal(first.sessions.length, 500); assert.equal(first.has_more, true);
		const live = await controller.runtime(scope);
		assert.equal(live.profile, 'default'); assert.equal(live.sessions[0].status, 'waiting');
		const older = await controller.expanded(scope, 1);
		assert.equal(older.sessions[0].id, 'durable'); assert.equal(older.sessions[0].cwd, '/old-project');
		await controller.mutate(scope, 'durable', { action: 'pin' });
		assert.equal(cached.sessions.durable.pinned, true);
		const existingArchives = await controller.archives(scope);
		assert.deepEqual(existingArchives.sessions.map(row => row.id), ['external-archived']);
		assert.equal(existingArchives.sessions[0].archived, true);
		await controller.mutate(scope, 'durable', { action: 'archive' });
		assert.equal((await rest('/sessions/durable/archive')).archived, true);
		assert.equal(cached.sessions.durable.pinned, true);
		assert.equal((await controller.list(scope)).sessions.some(row => row.id === 'durable'), false);
		const reopened = createController({ rest }, client, env);
		const recovered = await reopened.archives(scope);
		assert.equal(recovered.sessions.length, 2);
		assert.equal(buildSections(recovered.sessions, await reopened.metadata(scope), live.sessions, { project: '/old-project' }).archived[0].id, 'durable');
		await reopened.mutate(scope, 'durable', { action: 'unarchive' });
		assert.equal((await rest('/sessions/durable/archive')).archived, false);
		assert.equal((await reopened.archives(scope)).sessions.some(row => row.id === 'durable'), false);
		assert.equal((await reopened.list(scope)).sessions.some(row => row.id === 'durable'), true);
		const edits = await (await fetch(`http://127.0.0.1:${Number(line)}/fixture/edits`)).json();
		assert.deepEqual(edits, [{ session_id: 'durable', archived: true, pinned: false }, { session_id: 'durable', archived: false }]);
		reopened.dispose();
		const wake_at = Date.now() / 1000 + 3600;
		await controller.mutate(scope, 'durable', { action: 'snooze', wake_at });
		assert.equal(cached.sessions.durable.wake_at, wake_at);
		await fetch(`http://127.0.0.1:${Number(line)}/fixture/advance`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seconds: 3601 }) });
		const woke = await controller.metadata(scope);
		assert.equal(woke.sessions.durable.state, 'active');
		assert.equal(woke.sessions.durable.updated_at, wake_at);
		assert.equal(woke.sessions.durable.woke_at, wake_at);
		await controller.mutate(scope, 'durable', { action: 'ack_wake', woke_at: wake_at - 1 });
		assert.equal((await controller.metadata(scope)).sessions.durable.woke_at, wake_at);
		await controller.mutate(scope, 'durable', { action: 'ack_wake', woke_at: wake_at });
		const acknowledged = (await controller.metadata(scope)).sessions.durable;
		assert.equal(acknowledged.woke_at, null);
		assert.equal(acknowledged.updated_at, wake_at);
		assert.equal(acknowledged.pinned, true);
		const awakeSections = buildSections((await controller.list(scope)).sessions, woke, live.sessions, { project: '/old-project' });
		assert.equal([...awakeSections.active, ...awakeSections.pinned][0].id, 'durable');
		await controller.mutate(scope, 'durable', { action: 'restore' });
		await controller.mutate(scope, 'durable', { action: 'unpin' });
		assert.equal(cached.sessions.durable.pinned, false);
		await assert.rejects(() => controller.mutate(scope, 'durable', { action: 'snooze', wake_at: 1 }), /422/);
		assert.equal((await controller.metadata(scope)).sessions.durable.state, 'active');
		controller.dispose();
		pageCache.clear();
	} finally {
		clearTimeout(timeout);
		await fixture.stop();
	}
});

test('two clients sync one draft through the real HTTP companion: it appears, the newer edit wins and a deletion propagates', { timeout: TEST_MS }, async t => {
	const fixture = startFixture(process.env.PYTHON || 'python', [new URL('./backend_fixture.py', import.meta.url).pathname, 'drafts'], { readyMs: READY_MS });
	const timeout = setTimeout(() => fixture.stop(), WATCHDOG_MS);
	const clients = [];
	try {
		const port = await fixture.ready;
		const origin = `http://127.0.0.1:${port}`;
		const base = `${origin}/api/plugins/${plugin.id}`;
		const posted = [];
		let now = 1_800_000_000_000;
		t.mock.method(Date, 'now', () => now);
		const advance = async () => {
			const response = await fetch(`${origin}/fixture/advance`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seconds: 1 }) });
			assert.equal(response.status, 200);
			await response.json();
			now += 1000;
		};
		const rest = async (path, options = {}) => {
			const url = new URL(base + path);
			url.searchParams.set('profile', 'default');
			if (options.method === 'POST') posted.push({ path, body: options.body });
			const response = await fetch(url, { method: options.method || 'GET', headers: { 'content-type': 'application/json' }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
			const body = await response.json();
			if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(body)}`);
			return body;
		};
		const scope = { connectionId: 'fixture', profile: 'default', epoch: 1 };
		const route = { connectionId: 'fixture', profile: 'default', targetProfile: 'default' };
		const desktop = initialFocus => {
			const storage = new Map(), composers = {}, cache = new QueryClient();
			let focused = initialFocus;
			const host = {
				state: { focusedSessionOwner: { get: () => ({ connectionId: 'fixture', profile: 'default' }) }, focusedStoredSessionId: { get: () => focused } },
				composer: {
					getDraft: async id => composers[id] ?? null,
					setDraft: async (id, text) => { if (!(id in composers)) return false; composers[id] = text; return true; }
				}
			};
			const ctx = { rest, storage: { get: (key, fallback) => storage.has(key) ? structuredClone(storage.get(key)) : fallback, set: (key, value) => storage.set(key, structuredClone(value)) } };
			const controller = createController(ctx, cache, { capture: () => scope, routes: async () => [route], host });
			clients.push({ controller, cache });
			return { controller, cache, composers, focus: id => { focused = id; } };
		};
		const a = desktop('recent-1'), b = desktop('recent-2');
		const target = { key: 'recent-1', ids: ['recent-1'], address: 'recent-1', cwd: '/recent' };
		const elsewhere = { key: 'recent-2', ids: ['recent-2'], address: 'recent-2', cwd: '/recent' };
		const listed = view => view.map(draft => draft.session_id);

		a.composers['recent-1'] = 'typed in A';
		assert.deepEqual(listed(await a.controller.syncDrafts(scope, () => target)), ['recent-1']);
		b.composers['recent-2'] = '';
		const seen = await b.controller.syncDrafts(scope, () => elsewhere);
		assert.deepEqual(listed(seen), ['recent-1']);
		assert.equal(JSON.stringify(seen).includes('typed in A'), false, 'the card view carries presence, not text');
		b.focus('recent-1');
		b.composers['recent-1'] = '';
		await b.controller.enterDraft(scope, target);
		assert.equal(b.composers['recent-1'], 'typed in A');

		a.composers['recent-1'] = 'older edit in A';
		await a.controller.noteDraft(scope, target);
		await advance();
		b.composers['recent-1'] = 'newer edit in B';
		await b.controller.noteDraft(scope, target);
		await b.controller.syncDrafts(scope, () => target);
		// A's older edit reaches the server after B's, so the winner must be decided by edit age, not request order.
		await advance();
		await a.controller.syncDrafts(scope, () => target);
		assert.deepEqual(posted.flatMap(({ body }) => body.changes ?? []).map(change => change.text), ['typed in A', 'newer edit in B', 'older edit in A']);
		assert.equal(a.composers['recent-1'], 'newer edit in B', 'the losing composer takes the winning text');
		await b.controller.syncDrafts(scope, () => target);
		assert.equal(b.composers['recent-1'], 'newer edit in B');

		await advance();
		b.composers['recent-1'] = '';
		assert.deepEqual(listed(await b.controller.syncDrafts(scope, () => target)), []);
		assert.deepEqual(listed(await a.controller.syncDrafts(scope, () => target)), []);
		assert.equal(a.composers['recent-1'], '');
		assert.deepEqual(listed(await a.controller.syncDrafts(scope, () => target)), [], 'a cleared composer does not bring the draft back');

		assert.deepEqual([...new Set(posted.map(({ path }) => path))], ['/drafts/sync'], 'syncing drafts writes nothing else');
		for (const { cache } of clients) {
			const cached = JSON.stringify(cache.getQueryCache().getAll().map(query => query.state.data));
			assert.equal(/typed in A|edit in [AB]/.test(cached), false, 'no query cache holds draft text');
		}
	} finally {
		for (const { controller, cache } of clients) { controller.dispose(); cache.clear(); }
		clearTimeout(timeout);
		await fixture.stop();
	}
});
