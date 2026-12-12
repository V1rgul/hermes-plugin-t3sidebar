import test, { beforeEach, afterEach } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { captureScope, scopeKey, createController, HermesT3Sidebar, mergeRows } from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
let root, controller, now;
notifyManager.setScheduler(queueMicrotask);
beforeEach(t => { now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now); });
// Inactive draft observers detect refreshes by TanStack Query's dataUpdatedAt timestamp.
const tick = async () => { now++; await act(turn); };
const row = id => document.querySelector(`[data-session-id="${id}"]`);
async function mount() {
	controller = createController(mock.ctx);
	root = createRoot(document.getElementById('app'));
	await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
	await tick(); await tick();
}
async function refresh() {
	await act(async () => mock.queryClient.invalidateQueries({ queryKey: scopeKey(captureScope()) }));
	await tick(); await tick();
}
function fixtures() {
	mock.control.rows = [{ id: 'stored-empty', message_count: 0 }, { id: 'history', title: 'Existing history', message_count: 2 }];
	mock.control.live = [{ id: 'runtime-empty', session_key: 'live-empty', status: 'idle', source: 'desktop', message_count: 0,
		cwd: '/robot', project: { id: 'robot', name: 'Robot', cwd: '/robot', icon: 'tools', color: '#ff6000' }, provider: 'anthropic' }];
	mock.control.metadata = { version: 1, sessions: {}, completions: {} };
	mock.host.state.focusedStoredSessionId.set('live-empty');
}
afterEach(async () => { if (root) await act(async () => root.unmount()); root = null; controller?.dispose(); controller = null; mock.reset(); });

test('both persisted and runtime-only empty sessions are absent without a prompt; real and unknown history stay visible', async () => {
	fixtures(); mock.control.rows.push({ id: 'unknown' });
	await mount();
	assert.equal(!!row('stored-empty'), false);
	assert.equal(!!row('live-empty'), false);
	assert.ok(row('history')); assert.ok(row('unknown'));
	assert.ok(mock.calls.some(call => call[0] === 'getDraft' && call[1] === 'live-empty'), 'hidden rows still inspect their own draft');
	assert.equal(Boolean(document.querySelector('[data-section="active"] .sf-empty')), false);
	mock.control.drafts['stored-empty'] = 'typed in its composer';
	await act(async () => mock.queryClient.invalidateQueries({ queryKey: [...scopeKey(captureScope()), 'runtime'], exact: true }));
	await tick(); await tick();
	assert.equal(row('stored-empty')?.dataset.hasDraft, 'true', 'the runtime refresh reveals a new draft in an unfocused hidden session');
});

async function sync() {
	await act(async () => mock.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-draft-sync'] })); await tick(); await tick();
}
const sent = () => (mock.control.draftSyncs || []).flatMap(body => body.changes.map(({ session_id, text, cwd }) => ({ session_id, text, ...(cwd ? { cwd } : {}) })));
const serverText = id => mock.control.serverDrafts?.find(draft => draft.session_id === id)?.text;
function remote(id, text) {
	const drafts = mock.control.serverDrafts, seq = Math.max(0, ...drafts.map(draft => draft.seq)) + 1, current = drafts.find(draft => draft.session_id === id);
	Object.assign(current, { text, seq, edited_at: Date.now() / 1000 });
}

test('draft-bearing empty session displays exact runtime project, glyph, color and provider, then disappears on clear', async () => {
	fixtures(); mock.control.mountedDrafts['live-empty'] = 'PRIVATE unsent prompt';
	await mount(); await sync();
	const draft = row('live-empty'); assert.ok(draft);
	assert.equal(draft.querySelector('.sf-project-name').textContent, 'Robot');
	assert.equal(draft.querySelector('[data-codicon]').dataset.codicon, 'tools');
	assert.equal(draft.querySelector('.sf-project-icon').style.color, 'rgb(255, 96, 0)');
	assert.ok(draft.querySelector('[data-provider-mark="anthropic"]'));
	assert.equal(draft.dataset.hasDraft, 'true');
	assert.deepEqual(sent(), [{ session_id: 'live-empty', text: 'PRIVATE unsent prompt', cwd: '/robot' }]);
	assert.equal(document.body.textContent.includes('PRIVATE'), false);
	assert.equal(JSON.stringify(mock.queryClient.getQueryCache().getAll().map(query => query.state.data)).includes('PRIVATE'), false);
	assert.equal(mock.calls.some(call => call[0] === 'rest' && call[2]?.method === 'POST' && call[1] !== '/drafts/sync'), false, 'no native row or plugin metadata is written');
	await sync();
	assert.equal(sent().length, 1);
	mock.control.mountedDrafts['live-empty'] = '';
	await sync(); await act(async () => mock.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-drafts'] })); await tick();
	assert.deepEqual(sent().at(-1), { session_id: 'live-empty', text: '', cwd: '/robot' });
	assert.equal(serverText('live-empty'), null);
	assert.equal(!!row('live-empty'), false);
	mock.control.mountedDrafts['live-empty'] = 'typed again';
	await act(async () => mock.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-drafts'] })); await tick();
	assert.ok(row('live-empty'), 'the hidden draft observer survives card removal');
});

// The sidebar's empty-draft presence Set has no DOM representation once history takes over.
function presence() {
	const container = document.getElementById('app');
	const reactRoot = Object.keys(container).find(key => key.startsWith('__reactContainer$'));
	const pending = [container[reactRoot].stateNode.current];
	for (let fiber; (fiber = pending.pop());) {
		if (fiber.type?.name === 'ScopedSidebar') {
			for (let hook = fiber.memoizedState; hook; hook = hook.next) if (hook.memoizedState instanceof Set) return [...hook.memoizedState];
			break;
		}
		if (fiber.sibling) pending.push(fiber.sibling);
		if (fiber.child) pending.push(fiber.child);
	}
	throw new Error('Empty-draft presence state not found in ScopedSidebar');
}

test('inactive stored draft survives filtering, and the first real message keeps its card after draft clears', async () => {
	fixtures(); mock.control.drafts['stored-empty'] = 'stashed prompt';
	await mount();
	assert.equal(row('stored-empty')?.dataset.hasDraft, 'true');
	assert.deepEqual(presence(), [JSON.stringify(['stored-empty', 'stored-empty'])]);
	Object.assign(mock.control.rows[0], { title: 'First reply', message_count: 2 });
	await refresh();
	assert.equal(row('stored-empty')?.querySelector('.sf-row-title').textContent, 'First reply');
	assert.deepEqual(presence(), [], 'history retires empty-only presence before the draft is cleared');
	mock.control.drafts['stored-empty'] = '';
	const queryKey = ['hermes-t3sidebar-drafts'];
	await act(async () => mock.queryClient.refetchQueries({ queryKey, type: 'active' })); await tick();
	assert.equal(row('stored-empty')?.dataset.hasDraft, 'false');
	assert.equal(row('stored-empty').querySelector('.sf-row-title').textContent, 'First reply');
});

test('a draft typed into an unsaved session survives Desktop erasing its local copy, and is put back on return', async () => {
	fixtures(); mock.control.mountedDrafts['live-empty'] = 'unsent';
	await mount(); await sync();
	const syncs = mock.control.draftSyncs.length;
	await act(async () => mock.host.state.focusedStoredSessionId.set('history')); await tick();
	assert.equal(mock.control.draftSyncs.length, syncs);
	delete mock.control.mountedDrafts['live-empty'];
	await sync();
	const card = row('live-empty'); assert.ok(card, 'the saved draft keeps the card');
	assert.equal(card.dataset.current, 'false'); assert.equal(card.dataset.hasDraft, 'true');
	mock.control.mountedDrafts['live-empty'] = '';
	await act(async () => mock.host.state.focusedStoredSessionId.set('live-empty')); await tick(); await sync();
	assert.equal(mock.control.mountedDrafts['live-empty'], 'unsent');
	assert.equal(sent().some(change => change.text === ''), false);
	assert.equal(serverText('live-empty'), 'unsent');
});

test('discarding a draft from its card unmarks it at once, though Desktop keeps the unfocused local copy until next focused', async () => {
	fixtures(); mock.control.mountedDrafts.history = 'synced copy';
	mock.host.state.focusedStoredSessionId.set('history');
	await mount(); await sync();
	assert.equal(serverText('history'), 'synced copy');
	await act(async () => mock.host.state.focusedStoredSessionId.set('live-empty')); await tick();
	delete mock.control.mountedDrafts.history; mock.control.drafts.history = 'synced copy';
	mock.control.drafts['stored-empty'] = 'local only';
	await refresh();
	assert.equal(row('history').dataset.hasDraft, 'true'); assert.equal(row('stored-empty').dataset.hasDraft, 'true');
	for (const id of ['history', 'stored-empty']) await act(async () => controller.discardDraft(captureScope(), { id }));
	await refresh();
	// Desktop only accepts writes to mounted composers.
	assert.equal(mock.control.drafts.history, 'synced copy'); assert.equal(mock.control.drafts['stored-empty'], 'local only');
	assert.equal(row('history').dataset.hasDraft, 'false'); assert.equal(!!row('stored-empty'), false);
	await sync(); await refresh();
	assert.equal(serverText('history'), null);
	assert.equal(row('history').dataset.hasDraft, 'false'); assert.equal(!!row('stored-empty'), false);
	mock.control.drafts.history = 'synced copy, edited';
	await act(async () => mock.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-drafts'] })); await tick();
	assert.equal(row('history').dataset.hasDraft, 'true');
});

test('a composer that mounts late on entering is restored, and a sync meanwhile deletes nothing', async t => {
	fixtures(); mock.control.mountedDrafts['live-empty'] = 'unsent';
	await mount(); await sync();
	await act(async () => mock.host.state.focusedStoredSessionId.set('history')); await tick();
	delete mock.control.mountedDrafts['live-empty'];
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let mounted = false;
	mock.control.readDraft = id => id === 'live-empty' && !mounted ? null : mock.control.mountedDrafts[id] ?? mock.control.drafts[id] ?? null;
	mock.control.composerUnmounted = true;
	await act(async () => mock.host.state.focusedStoredSessionId.set('live-empty')); await tick();
	await sync();
	assert.equal(serverText('live-empty'), 'unsent');
	mounted = true; mock.control.composerUnmounted = false; mock.control.mountedDrafts['live-empty'] = '';
	await act(async () => { now += 250; t.mock.timers.tick(250); });
	assert.equal(mock.control.mountedDrafts['live-empty'], 'unsent', 'the entry retry restores the composer without a sync');
	await sync();
	assert.equal(serverText('live-empty'), 'unsent');
	assert.equal(sent().some(change => change.text === ''), false);
});

test('only the current focus visit retries a missing composer, and none retry after unmount', async t => {
	fixtures(); mock.host.state.focusedStoredSessionId.set(null);
	await mount();
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const id of ['live-empty', 'history', 'live-empty']) await act(async () => mock.host.state.focusedStoredSessionId.set(id));
	const retries = async () => {
		const start = mock.calls.length;
		await act(async () => { now += 250; t.mock.timers.tick(250); });
		return mock.calls.slice(start).filter(([method]) => method === 'getDraft').map(([, id]) => id);
	};
	const focused = await retries();
	await act(async () => root.unmount()); root = null;
	assert.deepEqual([focused, await retries()], [['live-empty'], []]);
});

test('text typed and left between two syncs goes up with the next one', async () => {
	fixtures(); mock.host.state.focusedStoredSessionId.set('history');
	await mount(); await sync();
	assert.deepEqual(sent(), []);
	mock.control.mountedDrafts['live-empty'] = 'quick note';
	await act(async () => mock.host.state.focusedStoredSessionId.set('live-empty')); await tick();
	await act(async () => mock.host.state.focusedStoredSessionId.set('history')); await tick();
	delete mock.control.mountedDrafts['live-empty'];
	await sync();
	assert.deepEqual(sent(), [{ session_id: 'live-empty', text: 'quick note', cwd: '/robot' }]);
});

test('the most recent edit wins between clients, and a draft sent elsewhere clears this composer', async () => {
	fixtures(); mock.host.state.focusedStoredSessionId.set('history'); mock.control.mountedDrafts.history = 'mine';
	await mount(); await sync();
	assert.deepEqual(sent().map(change => change.text), ['mine']);
	assert.equal(row('history').dataset.hasDraft, 'true', 'a draft of a conversation with history is synced too');
	remote('history', 'theirs');
	await sync();
	assert.equal(mock.control.mountedDrafts.history, 'theirs');
	await sync();
	assert.deepEqual(sent().map(change => change.text), ['mine']);
	mock.control.mountedDrafts.history = 'mine again';
	await sync();
	assert.deepEqual(sent().map(change => change.text), ['mine', 'mine again']);
	remote('history', null);
	await sync(); await sync();
	assert.equal(mock.control.mountedDrafts.history, '');
	assert.equal(sent().length, 2);
});

test('a saved draft whose session is gone reopens in a new session in its folder, and can be discarded', async () => {
	fixtures(); mock.host.state.focusedStoredSessionId.set('history');
	mock.control.serverDrafts = [{ session_id: 'gone', text: 'Reopen me', cwd: '/robot', seq: 7, edited_at: Date.now() / 1000,
		project: { id: 'robot', name: 'Robot', cwd: '/robot', icon: 'tools', color: '#ff6000' } }];
	await mount(); await sync();
	const card = row('gone'); assert.ok(card);
	assert.equal(card.querySelector('.sf-row-title').textContent, 'New session');
	assert.equal(card.querySelector('.sf-project-name').textContent, 'Robot');
	assert.equal(card.dataset.hasDraft, 'true');
	await act(async () => card.querySelector('.sf-open').click()); await tick(); await tick(); await tick();
	const create = mock.calls.find(call => call[2] === 'session.create');
	assert.equal(create[3].cwd, '/robot');
	assert.equal(mock.control.composerCwd, '/robot');
	assert.equal(mock.control.mountedDrafts['fixture-created'], 'Reopen me');
	assert.equal(serverText('fixture-created'), 'Reopen me');
	assert.equal(serverText('gone'), null);
	assert.equal(!!row('gone'), false);
	mock.control.rows.push({ id: 'fixture-created', source: 'desktop', message_count: 0, cwd: '/robot' });
	await refresh();
	await act(async () => controller.discardDraft(captureScope(), { id: 'fixture-created' })); await tick(); await tick();
	assert.equal(mock.control.mountedDrafts['fixture-created'], '');
	assert.equal(serverText('fixture-created'), null);
});

test('empty visibility remains fail-closed on failed composer reads', async () => {
	fixtures(); mock.control.drafts['stored-empty'] = '  \n '; mock.control.draftError = true;
	await mount(); assert.equal(!!row('stored-empty'), false); assert.equal(!!row('live-empty'), false); assert.ok(row('history'));
});

test('whitespace and an unavailable composer do not reveal empty cards', async () => {
	fixtures(); mock.control.drafts['stored-empty'] = ' \n	 ';
	const composer = mock.host.composer;
	try {
		delete mock.host.composer;
		await mount(); assert.equal(!!row('stored-empty'), false); assert.equal(!!row('live-empty'), false);
		mock.host.composer = composer;
		await act(async () => mock.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-drafts'] })); await tick();
		assert.equal(!!row('stored-empty'), false); assert.equal(!!row('live-empty'), false);
	} finally { mock.host.composer = composer; }
});

test('hidden empty candidates keep focused polling and running/input sessions remain visible', async () => {
	fixtures(); await mount();
	const query = mock.queryClient.getQueryCache().find({ queryKey: ['hermes-t3sidebar-drafts', 'source-a', 'default', mock.epoch, 'live-empty', 'live-empty'] });
	assert.ok(query); assert.ok(query.observers.some(observer => observer.options.refetchInterval === 2000));
	assert.equal(!!row('live-empty'), false);
	for (const status of ['working', 'waiting']) {
		mock.control.live[0].status = status; await refresh();
		assert.ok(row('live-empty'), `${status} cannot be hidden by a draft filter`);
	}
});

test('missing metadata on a persisted empty row is enriched from its exact runtime but stored content is never overwritten', () => {
	const live = [{ id: 'rt', session_key: 'empty', message_count: 0, cwd: '/robot', project: { id: 'p', name: 'Robot', icon: 'tools' }, provider: 'anthropic' }];
	const [empty] = mergeRows([{ id: 'empty', message_count: 0 }], [], live);
	assert.equal(empty.cwd, '/robot'); assert.equal(empty.project.name, 'Robot'); assert.equal(empty.provider, 'anthropic');
	const stored = { id: 'empty', message_count: 2, cwd: '/stored', project: { name: 'Stored' }, provider: 'openai-codex' };
	const [history] = mergeRows([stored], [], live);
	assert.equal(history.cwd, '/stored'); assert.equal(history.provider, 'openai-codex'); assert.equal(history.project.name, 'Stored');
});

test('provider icon survives the first prompt becoming persisted while tokens remain zero', async () => {
	fixtures(); mock.control.mountedDrafts['live-empty'] = 'Unsent fixture prompt';
	await mount();
	const provider = () => row('live-empty').querySelector('.sf-provider')?.getAttribute('aria-label');
	assert.equal(provider(), 'Provider: anthropic');
	mock.control.mountedDrafts['live-empty'] = '';
	mock.control.rows.push({ id: 'live-empty', source: 'desktop', message_count: 1, provider: null, total_tokens: 0,
		cwd: '/stored', project: { name: 'Stored workspace' } });
	Object.assign(mock.control.live[0], { status: 'working', message_count: 1, turn_started_at: Date.now() / 1000 });
	await refresh();
	assert.equal(provider(), 'Provider: anthropic');
	assert.equal(row('live-empty').querySelector('.sf-token').textContent, '0');
	assert.equal(row('live-empty').querySelector('.sf-project-name').textContent, 'Stored workspace');
	assert.equal(row('live-empty').dataset.working, 'true');
	Object.assign(mock.control.rows.at(-1), { title: 'First response', message_count: 2, provider: 'anthropic', total_tokens: 2000 });
	Object.assign(mock.control.live[0], { status: 'idle', message_count: 2, provider: null });
	await refresh();
	assert.equal(provider(), 'Provider: anthropic');
	assert.equal(row('live-empty').querySelector('.sf-token').textContent, '2K');
});

test('runtime provider fallback is independent of message count and preserves concrete stored providers', () => {
	const runtime = { id: 'rt', session_key: 'new', source: 'desktop', provider: 'anthropic' };
	for (const message_count of [0, 1, 2, undefined]) {
		for (const provider of [null, undefined, '', 'auto', ' Unknown ', 'default', 'none', 42]) {
			const [merged] = mergeRows([{ id: 'new', message_count, provider, total_tokens: 0 }], [], [runtime]);
			assert.equal(merged.provider, 'anthropic');
			assert.equal(merged.total_tokens, 0);
		}
		for (const provider of ['openai-codex', 'unsupported-explicit-provider']) {
			const [merged] = mergeRows([{ id: 'new', message_count, provider }], [], [runtime]);
			assert.equal(merged.provider, provider);
		}
		for (const provider of [null, undefined, '', 'auto', ' Unknown ', 'default', 'none', 42]) {
			const [merged] = mergeRows([{ id: 'new', message_count, provider: null }], [], [{ ...runtime, provider }]);
			assert.equal(merged.provider, null);
		}
	}
});

test('provider fallback uses only an unambiguous surfaced-tip runtime, not ancestors or internal runs', () => {
	for (const stored of [
		{ id: 'tip', _lineage_root_id: 'root', _lineage_ids: ['root', 'tip'] },
		{ id: 'root', resolved_id: 'tip', _lineage_ids: ['root', 'tip'] }
	]) {
		const row = { ...stored, message_count: 1, provider: null };
		const root = { id: 'rt-root', session_key: 'root', source: 'desktop', provider: 'openai-codex' };
		const tip = { id: 'rt-tip', session_key: 'tip', source: 'desktop', provider: 'anthropic' };
		assert.equal(mergeRows([row], [], [root, tip])[0].provider, 'anthropic');
		for (const live of [[root], [tip, { ...tip, id: 'duplicate-tip' }], ...['cron', 'tool', 'oneshot', 'kanban', 'subagent'].map(source => [{ ...tip, source }])]) {
			assert.equal(mergeRows([row], [], live)[0].provider, null);
		}
	}
});

test('unknown runtime metadata preserves stored draft project/provider while explicit Home replaces workspace', async () => {
	fixtures();
	Object.assign(mock.control.rows[0], { cwd: '/chosen', project: { name: 'Chosen', icon: 'tools', color: '#ff6000' }, provider: 'openai-codex' });
	mock.control.drafts['stored-empty'] = 'Unsent chosen task';
	await mount();
	const project = () => row('stored-empty').querySelector('.sf-project-name').textContent;
	assert.equal(project(), 'Chosen');
	mock.control.live.push({ id: 'rt-chosen', session_key: 'stored-empty', source: 'desktop', status: 'idle', message_count: 0, cwd: null, project: null, provider: null });
	await refresh();
	assert.equal(project(), 'Chosen'); assert.ok(row('stored-empty').querySelector('[data-provider-mark="openai-codex"]'));
	assert.equal(row('stored-empty').querySelector('[data-codicon]').dataset.codicon, 'tools');
	Object.assign(mock.control.live.at(-1), { project: { id: '__no_project__', name: 'Home', icon: null, is_home: true, cwd: null } });
	await refresh();
	assert.equal(project(), 'Home'); assert.equal(row('stored-empty').querySelector('[data-codicon]').dataset.codicon, 'home');
	assert.ok(row('stored-empty').querySelector('[data-provider-mark="openai-codex"]'), 'unknown provider does not erase independent stored evidence');
	const [merged] = mergeRows([mock.control.rows[0]], [], [mock.control.live.at(-1)]);
	assert.equal(merged.cwd, null);
});

test('ambiguous or internal runtimes cannot supply another empty card metadata', () => {
	const row = { id: 'empty', message_count: 0 };
	const runtime = { id: 'rt', session_key: 'empty', source: 'desktop', message_count: 0, cwd: '/robot', project: { name: 'Robot' }, provider: 'anthropic' };
	for (const live of [[runtime, { ...runtime, id: 'rt2', cwd: '/other' }], [{ ...runtime, source: 'cron' }]]) {
		const [merged] = mergeRows([row], [], live);
		assert.equal(merged.cwd, undefined); assert.equal(merged.project, undefined); assert.equal(merged.provider, undefined);
	}
});

test('a late draft response from a previous owner cannot reveal a same-ID empty session in the new scope', async () => {
	fixtures(); let finish;
	mock.control.readDraft = id => id === 'live-empty' ? new Promise(resolve => { finish = resolve; }) : null;
	await mount(); assert.equal(!!row('live-empty'), false); assert.equal(typeof finish, 'function');
	const finishOldOwner = finish;
	mock.control.readDraft = () => null;
	await act(async () => mock.switchScope('source-b'));
	await act(async () => finishOldOwner('old-owner private prompt')); await tick();
	assert.equal(!!row('live-empty'), false);
});
