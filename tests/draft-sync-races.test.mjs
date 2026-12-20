import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as mock from './sdk.mock.mjs';
import { captureScope, createController } from '../desktop/plugin.js';

const STORAGE_KEY = 'drafts:source-a:default';
const stored = () => JSON.parse(mock.storageData.get(STORAGE_KEY) ?? 'null');
const target = id => ({ key: id, ids: [id], address: id, cwd: null });
const controllers = [];
function make(host = mock.host, ctx = mock.ctx) {
  const controller = createController(ctx, mock.queryClient, { capture: captureScope, routes: () => mock.host.profileRoutes(), host });
  controllers.push(controller);
  return controller;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
afterEach(() => { for (const controller of controllers.splice(0)) controller.dispose(); mock.reset(); });

test('first entry keeps a native recovery the sidebar has never seen and syncs the edit', async () => {
  const scope = captureScope(), controller = make();
  mock.control.serverDrafts = [{ session_id: 'design', text: 'older copy', cwd: null, seq: 1, edited_at: 100 }];
  await controller.syncDrafts(scope);
  mock.control.mountedDrafts.design = 'recovered with a reply';
  await controller.enterDraft(scope, target('design'));
  await controller.syncDrafts(scope, () => target('design'));
  assert.equal(mock.control.mountedDrafts.design, 'recovered with a reply');
  assert.equal(serverText('design'), 'recovered with a reply');
  assert.equal(mock.calls.some(call => call[0] === 'setDraft'), false);
});

for (const cwd of [null, '/robot']) test(`reopening in ${cwd ?? 'Home'} waits for the editor and rechecks it after a refused write`, async () => {
  const scope = captureScope(), address = cwd ? 'fixture-created' : 'new';
  const writes = [], reads = [null, '', 'newer text'];
  const controller = make({ ...mock.host, composer: {
    async getDraft(id) { assert.equal(id, address); return reads.length ? reads.shift() : 'newer text'; },
    async setDraft(id, text) { writes.push([id, text, reads.length]); return writes.length > 1; }
  } });
  mock.control.serverDrafts = [{ session_id: 'gone', text: 'saved', cwd, seq: 1, edited_at: 100 }];
  await controller.syncDrafts(scope);
  await assert.rejects(controller.openDraft(scope, { id: 'gone', _draftOnly: true }), /occupied/);
  assert.deepEqual(writes, [[address, 'saved', 1]]);
  await controller.syncDrafts(scope);
  assert.equal(serverText('gone'), 'saved');
});

test('a folder handoff stops if focus left the still-mounted destination during its read', async () => {
  const scope = captureScope(), controller = make();
  mock.control.serverDrafts = [{ session_id: 'gone', text: 'saved', cwd: '/robot', seq: 1, edited_at: 100 }];
  await controller.syncDrafts(scope);
  mock.control.readDraft = () => { mock.host.state.focusedStoredSessionId.set('design'); return ''; };
  await assert.rejects(controller.openDraft(scope, { id: 'gone', _draftOnly: true }), /selection changed/);
  assert.equal(mock.calls.some(call => call[0] === 'setDraft'), false);
  assert.deepEqual(controller.localDrafts(scope).map(draft => draft.session_id), ['gone']);
});

test('a composer read from an earlier entry of the focused session cannot overwrite what its later entry observed', async () => {
  const scope = captureScope(), controller = make(), arrived = deferred(), release = deferred();
  mock.control.mountedDrafts.design = 'first text';
  await controller.enterDraft(scope, target('design'));
  let held = false;
  mock.control.readDraft = id => {
    if (id === 'design' && !held) { held = true; arrived.resolve(); return release.promise; }
    return mock.control.mountedDrafts[id] ?? null;
  };
  const old = controller.noteDraft(scope, target('design'));
  await arrived.promise;
  mock.host.state.focusedStoredSessionId.set('readme');
  mock.control.mountedDrafts.readme = '';
  await controller.enterDraft(scope, target('readme'));
  mock.host.state.focusedStoredSessionId.set('design');
  mock.control.mountedDrafts.design = 'latest text';
  await controller.enterDraft(scope, target('design'));
  release.resolve('first text');
  await old;
  assert.equal(stored().pending.design.text, 'latest text');
  assert.equal(mock.control.mountedDrafts.design, 'latest text');
});

test('opening a draft absent from loaded pages resolves stored history before creating a replacement', async () => {
  const controller = make(), scope = captureScope(), row = { id: 'outside', _draftOnly: true };
  mock.control.serverDrafts = [{ session_id: row.id, text: 'follow-up', cwd: null, seq: 1, edited_at: 100 }];
  mock.control.extra = [{ id: 'new-tip', _lineage_ids: ['outside', 'new-tip'], archived: true }];
  await controller.syncDrafts(scope);
  mock.control.cardsError = true;
  await assert.rejects(controller.open(scope, row), /cards unavailable/);
  mock.control.cardsError = false;
  await controller.open(scope, row);
  assert.equal(mock.calls.find(call => call[0] === 'open')?.[1], 'new-tip');
  assert.equal(mock.calls.some(call => call[0] === 'new' || call[2] === 'session.create'), false);
  assert.deepEqual(controller.localDrafts(scope).map(draft => draft.session_id), ['outside']);
});

test('reopening cannot retire a remote edit not yet received by the opening client', async () => {
  const controller = make(), scope = captureScope();
  mock.control.serverDrafts = [{ session_id: 'gone', text: 'original', cwd: null, seq: 1, edited_at: 100 }];
  await controller.syncDrafts(scope);
  Object.assign(mock.control.serverDrafts[0], { text: 'edited elsewhere', seq: 2, edited_at: 101 });
  await controller.openDraft(scope, { id: 'gone', _draftOnly: true });
  await controller.syncDrafts(scope);
  assert.equal(mock.control.mountedDrafts.new, 'original');
  assert.equal(serverText('gone'), 'edited elsewhere');
  assert.equal(await controller.draftPreview(scope, { id: 'gone', _draftOnly: true }), 'edited elsewhere');
});

function withDraftDeletion(rest) {
  return async (path, options) => {
    const value = await rest(path, options);
    if (/^\/sessions\/[^/]+\/delete$/.test(path)) {
      for (const draft of mock.control.serverDrafts) if (value.deleted_ids.includes(draft.session_id) && draft.text !== null) Object.assign(draft, { text: null, seq: ++mock.control.draftSeq });
    }
    return value;
  };
}

test('a sync answered before a session\'s verified deletion cannot bring its draft back afterwards', async () => {
  const scope = captureScope(), controller = make(), rest = mock.ctx.rest, ready = deferred(), release = deferred();
  mock.control.serverDrafts = [{ session_id: 'readme', text: 'saved draft', cwd: '/projects/docs', project: null, seq: 1, edited_at: 100 }];
  let hold = false;
  const deleting = withDraftDeletion(rest);
  mock.ctx.rest = async (path, options) => {
    const value = await deleting(path, options);
    if (path === '/drafts/sync' && hold) { hold = false; ready.resolve(); await release.promise; }
    return value;
  };
  try {
    await controller.syncDrafts(scope);
    mock.host.state.focusedStoredSessionId.set('readme');
    mock.control.mountedDrafts.readme = 'saved draft';
    await controller.enterDraft(scope, target('readme'));
    mock.control.mountedDrafts.readme = 'pending edit';
    await controller.noteDraft(scope, target('readme'));
    mock.host.state.focusedStoredSessionId.set('design');
    hold = true;
    const sync = controller.syncDrafts(scope);
    await ready.promise;
    await controller.delete(scope, { id: 'readme', status: 'idle' });
    assert.deepEqual(controller.localDrafts(scope).map(draft => draft.session_id), []);
    release.resolve();
    await sync;
    assert.deepEqual(controller.localDrafts(scope).map(draft => draft.session_id), []);
    assert.deepEqual(Object.keys(stored().pending), []);
    assert.equal(stored().known.readme?.text ?? null, null);
  } finally { release.resolve(); mock.ctx.rest = rest; }
});

test('reopening keeps the source draft when only its folder changed during the handoff', async () => {
  const scope = captureScope(), arrived = deferred(), release = deferred();
  const host = Object.create(mock.host, { request: { value: async (method, params) => {
    if (method === 'session.cwd.set') { arrived.resolve(); await release.promise; }
    return mock.host.request(method, params);
  } } });
  const controller = make(host);
  mock.control.serverDrafts = [{ session_id: 'gone', text: 'same text', cwd: '/robot', project: null, seq: 1, edited_at: 100 }];
  await controller.syncDrafts(scope);
  const opening = controller.openDraft(scope, { id: 'gone', _draftOnly: true, _liveOnly: true, cwd: '/robot' });
  await arrived.promise;
  Object.assign(mock.control.serverDrafts[0], { cwd: '/another-project', seq: 2, edited_at: Date.now() / 1000 });
  await controller.syncDrafts(scope);
  release.resolve();
  await opening;
  assert.equal(mock.control.mountedDrafts['fixture-created'], 'same text');
  assert.equal(controller.localDrafts(scope).find(draft => draft.session_id === 'gone')?.cwd, '/another-project');
  await controller.syncDrafts(scope);
  assert.equal(mock.control.serverDrafts.find(draft => draft.session_id === 'gone')?.text, 'same text');
});

function client(texts, focused) {
  const composer = {
    async getDraft(id) { return Object.hasOwn(texts, id) ? texts[id] : null; },
    async setDraft(id, text) { if (!Object.hasOwn(texts, id)) return false; texts[id] = text; return true; }
  };
  const host = Object.create(mock.host, { composer: { value: composer }, state: { value: { ...mock.host.state, focusedStoredSessionId: mock.atom(focused) } } });
  const data = new Map(), storage = { get: (key, fallback) => data.has(key) ? JSON.parse(data.get(key)) : fallback, set: (key, value) => { data.set(key, JSON.stringify(value)); } };
  return make(host, { ...mock.ctx, storage });
}
const serverText = id => mock.control.serverDrafts.find(draft => draft.session_id === id)?.text;

test('a draft from another client reaches a focused, untouched empty composer instead of being deleted by it', async () => {
  const scope = captureScope(), x = target('x'), textsA = { x: '' }, textsB = { x: '' };
  const a = client(textsA, 'x'), b = client(textsB, 'x');
  await b.enterDraft(scope, x);
  await b.syncDrafts(scope, () => x);
  await a.enterDraft(scope, x);
  textsA.x = 'written on A';
  await a.noteDraft(scope, x);
  await a.syncDrafts(scope, () => x);
  for (let round = 0; round < 2; round++) {
    await b.syncDrafts(scope, () => x);
    await b.noteDraft(scope, x);
    await a.syncDrafts(scope, () => x);
    await a.noteDraft(scope, x);
  }
  assert.equal(serverText('x'), 'written on A');
  assert.equal(textsA.x, 'written on A');
  assert.equal(textsB.x, 'written on A');
  textsB.x = '';
  await b.noteDraft(scope, x);
  await b.syncDrafts(scope, () => x);
  await a.syncDrafts(scope, () => x);
  assert.equal(serverText('x'), null);
  assert.equal(textsA.x, '');
});

test('text typed on a focused client before another client\'s draft arrives stays its own edit, and the most recent one wins', async () => {
  const scope = captureScope(), x = target('x'), textsA = { x: '' }, textsB = { x: '' };
  const a = client(textsA, 'x'), b = client(textsB, 'x');
  await b.enterDraft(scope, x);
  await a.enterDraft(scope, x);
  textsA.x = 'written on A';
  await a.noteDraft(scope, x);
  await a.syncDrafts(scope, () => x);
  textsB.x = 'typed on B';
  await b.syncDrafts(scope, () => x);
  await b.syncDrafts(scope, () => x);
  await a.syncDrafts(scope, () => x);
  assert.equal(textsB.x, 'typed on B');
  assert.equal(serverText('x'), 'typed on B');
  assert.equal(textsA.x, 'typed on B');
});
