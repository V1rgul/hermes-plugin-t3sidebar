import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { createController, captureScope, scopeKey, aliases } from '../desktop/plugin.js';
import * as mock from './sdk.mock.mjs';

function gate() {
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  return { started, release, async wait() { entered(); await waiting; } };
}
function fixture(t, action, { verify = true } = {}) {
  mock.reset();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const scope = captureScope(), prefix = scopeKey(scope), verification = gate(), refresh = gate();
  const native = ['archive', 'unarchive', 'rename', 'delete'].includes(action);
  const suffix = native || action === 'open' ? 'sessions' : 'metadata';
  const target = action === 'unarchive' ? 'archived' : 'design';
  const row = { ...mock.control.rows.find(item => item.id === target), status: 'idle', runtimeId: 'runtime-design' };
  mock.control.live.push({ id: 'runtime-design', session_key: target, status: 'idle' });
  if (action === 'open-wake') {
    row.meta = { state: 'active', pinned: false, woke_at: 123 };
    mock.control.metadata.sessions[target] = { ...row.meta };
  }
  const active = { sessions: structuredClone(mock.control.rows.filter(item => !item.archived)), has_more: false };
  const archived = { sessions: structuredClone(mock.control.rows.filter(item => item.archived)), has_more: false };
  client.setQueryData([...prefix, 'sessions'], active);
  client.setQueryData([...prefix, 'archives'], archived);
  client.setQueryData([...prefix, 'metadata'], structuredClone(mock.control.metadata));
  const initialData = client.getQueryData([...prefix, suffix]);
  let refreshFinished = false, refreshStarted = false, snapshots = 0;
  const observer = new QueryObserver(client, { queryKey: [...prefix, suffix], initialData, staleTime: Infinity,
    queryFn: async () => { refreshStarted = true; await refresh.wait(); refreshFinished = true; return initialData; } });
  const unsubscribe = observer.subscribe(() => {});
  // The companion reads stored state back before answering archive and title edits.
  const rest = async (path, options) => {
    const value = await mock.ctx.rest(path, options);
    const isVerification = path === '/state' && !native || /\/(archive|title)$/.test(path) && options?.method === 'POST' || path.endsWith('/snapshot') && ++snapshots === 2;
    if (verify && isVerification) await verification.wait();
    return value;
  };
  const envHost = { ...mock.host,
    async openSession(...args) {
      const result = await mock.host.openSession(...args);
      if (verify && action === 'open') await verification.wait();
      return result;
    }
  };
  const controller = createController({ ...mock.ctx, rest }, client, { capture: captureScope, routes: mock.host.profileRoutes, host: envHost });
  t.after(() => { verification.release(); refresh.release(); controller.dispose(); unsubscribe(); client.clear(); });
  function run() {
    if (action === 'rename') return controller.rename(scope, row, 'Verified new title');
    if (action === 'delete') return controller.delete(scope, row);
    if (action === 'open' || action === 'open-wake') return controller.open(scope, row);
    const payload = action === 'snooze' ? { action, wake_at: Math.floor(Date.now() / 1000) + 3600 } : { action };
    return controller.mutate(scope, target, payload);
  }
  return { client, controller, scope, prefix, row, verification, refresh, run,
    get refreshFinished() { return refreshFinished; }, get refreshStarted() { return refreshStarted; } };
}
function track(promise) {
  const status = { settled: false };
  status.done = promise.then(value => { Object.assign(status, { settled: true, value }); }, error => { Object.assign(status, { settled: true, error }); });
  return status;
}

for (const action of ['pin', 'snooze', 'restore', 'archive', 'unarchive', 'rename', 'delete', 'open', 'open-wake']) {
  test(`${action} waits for exact verification and reconciles only resources without verified publication`, { timeout: 30000 }, async t => {
    const f = fixture(t, action), before = f.client.getQueriesData({ queryKey: f.prefix }), operation = track(f.run());
    await f.verification.started;
    assert.equal(operation.settled, false, 'unverified work must remain pending');
    assert.equal(f.refreshStarted, false, 'refresh is not verification');
    assert.deepEqual(f.client.getQueriesData({ queryKey: f.prefix }), before, 'no optimistic cache publication');
    f.verification.release();
    await turn();
    assert.equal(operation.settled, true, 'verified work must settle while refresh is gated');
    assert.equal(operation.error, undefined);
    assert.equal(f.refreshStarted, !['pin', 'snooze', 'restore', 'open-wake'].includes(action), 'verified metadata stays fresh; native/history refresh still runs');
    assert.equal(f.refreshFinished, false);
    await operation.done;
  });
}

for (const action of ['pin', 'archive', 'unarchive', 'rename', 'delete', 'open', 'open-wake']) {
  test(`${action} cannot publish after an epoch/source ABA during verification`, { timeout: 30000 }, async t => {
    const f = fixture(t, action), before = f.client.getQueriesData({ queryKey: f.prefix });
    const invalidate = t.mock.method(f.client, 'invalidateQueries');
    const operation = track(f.run());
    await f.verification.started;
    mock.switchScope(); mock.switchScope('source-a');
    f.verification.release(); await turn();
    assert.equal(operation.settled, true);
    assert.match(operation.error?.message || '', /Source\/profile changed/);
    assert.equal(f.refreshStarted, false, 'obsolete actions must not trigger refresh');
    assert.equal(invalidate.mock.calls.length, 0, 'obsolete actions must not invalidate queries');
    assert.deepEqual(f.client.getQueriesData({ queryKey: f.prefix }), before, 'no stale confirmed cache publication');
  });
}

for (const [action, flag] of [['pin', 'dropWrite'], ['archive', 'dropArchiveWrite'], ['rename', 'dropRename'], ['delete', 'dropDelete']]) {
  test(`${action} verification failure rejects before an unrelated refresh finishes`, { timeout: 30000 }, async t => {
    const f = fixture(t, action, { verify: false });
    mock.control[flag] = true;
    const before = f.client.getQueryData([...f.prefix, 'sessions']);
    const operation = track(f.run()); await turn();
    assert.equal(operation.settled, true, 'refresh must not delay errors either');
    assert.match(operation.error?.message || '', /did not confirm|still exists|verification_failed/);
    assert.equal(f.refreshStarted, true);
    assert.equal(f.refreshFinished, false);
    assert.deepEqual(f.client.getQueryData([...f.prefix, 'sessions']), before);
  });
}

for (const action of ['archive', 'unarchive']) {
  test(`${action} immediately moves the existing rich row across cached native shelves only in its scope`, async t => {
    const f = fixture(t, action, { verify: false });
    const foreignKey = ['hermes-t3sidebar', 'foreign', f.scope.profile, f.scope.epoch, 'sessions'];
    const foreign = { sessions: [{ ...f.row }] }; f.client.setQueryData(foreignKey, foreign);
    await f.run();
    const active = f.client.getQueryData([...f.prefix, 'sessions']).sessions;
    const archived = f.client.getQueryData([...f.prefix, 'archives']).sessions;
    const destination = action === 'archive' ? archived : active, source = action === 'archive' ? active : archived;
    assert.equal(source.some(row => aliases(row).includes(f.row.id)), false);
    const moved = destination.find(row => aliases(row).includes(f.row.id));
    assert.ok(moved, 'verified row must remain visible during slow native refresh');
    assert.equal(moved.archived, action === 'archive');
    for (const field of ['title', 'project', 'cwd', 'git_branch', 'provider', 'total_tokens']) assert.deepEqual(moved[field], f.row[field], field);
    assert.deepEqual(f.client.getQueryData(foreignKey), foreign);
  });
}

test('rename and delete update only verified rows without waiting for the list', async t => {
  for (const action of ['rename', 'delete']) await t.test(action, async t => {
    const f = fixture(t, action, { verify: false });
    await f.run();
    const row = f.client.getQueryData([...f.prefix, 'sessions']).sessions.find(row => row.id === f.row.id);
    if (action === 'rename') assert.equal(row.title, 'Verified new title');
    else assert.equal(row, undefined);
    assert.equal(f.refreshFinished, false);
  });
});

test('native archive never fabricates a rich card from runtime-only evidence', async t => {
  const f = fixture(t, 'archive', { verify: false });
  f.client.setQueryData([...f.prefix, 'sessions'], { sessions: [] });
  const runtime = { id: 'runtime-design', session_key: 'design', status: 'idle' };
  f.client.setQueryData([...f.prefix, 'runtime'], { sessions: [runtime] });
  await f.run();
  assert.equal(f.client.getQueryData([...f.prefix, 'archives']).sessions.some(row => aliases(row).includes('design')), false);
});

test('ambiguous delete rejects promptly and retries exact request identity before publishing absence', async t => {
  const f = fixture(t, 'delete', { verify: false });
  mock.control.deleteLostReply = true;
  const operation = track(f.run()); await turn();
  assert.equal(operation.settled, true);
  assert.match(operation.error?.message || '', /reply lost/);
  assert.equal(f.refreshFinished, false);
  assert.ok(f.client.getQueryData([...f.prefix, 'sessions']).sessions.find(row => row.id === 'design'));
  await f.run();
  const writes = mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/delete'));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0][2].body, writes[1][2].body);
  assert.equal(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), false);
});

test('a rejected background invalidation cannot replace a confirmed result or escape unhandled', async t => {
  const f = fixture(t, 'archive', { verify: false });
  f.client.invalidateQueries = () => Promise.reject(new Error('background refresh failed'));
  await f.run(); await turn();
  assert.equal(f.client.getQueryData([...f.prefix, 'archives']).sessions.some(row => row.id === 'design'), true);
});

function routedFixture(t, routes, host = mock.host) {
  mock.reset();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const controller = createController(mock.ctx, client, { capture: captureScope, routes, host });
  t.after(() => { controller.dispose(); client.clear(); });
  return { client, controller, scope: captureScope() };
}

test('concurrent scoped reads share only in-flight route discovery, not a settled route cache', async t => {
  const discovery = gate(); let calls = 0;
  t.after(discovery.release);
  const f = routedFixture(t, async () => { calls++; await discovery.wait(); return mock.host.profileRoutes(); });
  const work = Promise.all([f.controller.list(f.scope), f.controller.runtime(f.scope), f.controller.archives(f.scope)]);
  await discovery.started;
  assert.equal(calls, 1);
  discovery.release(); await work;
  await f.controller.newChat(f.scope);
  assert.equal(calls, 2, 'a subsequent action must revalidate routes');
  await f.controller.mutate(f.scope, 'design', { action: 'archive' });
  assert.equal(calls, 3, 'native writes must not reuse settled route authority');
});

test('opening a session and reading projects never wait for route discovery', async t => {
  // Desktop route discovery waits for the slowest registry source.
  let calls = 0;
  const f = routedFixture(t, () => { calls++; return new Promise(() => {}); });
  await f.controller.open(f.scope, { id: 'design' });
  assert.ok((await f.controller.projects(f.scope)).projects.length > 1);
  assert.equal(calls, 0);
  assert.deepEqual(mock.calls.find(call => call[0] === 'open'), ['open', 'design', { profile: 'default', intent: 'in-place' }]);
  assert.deepEqual(mock.calls.find(call => call[2] === 'projects.tree').slice(0, 2), ['request', null]);
});

test('pin and snooze never wait for route discovery', async t => {
  let calls = 0;
  const f = routedFixture(t, () => { calls++; return new Promise(() => {}); });
  for (const payload of [{ action: 'pin' }, { action: 'snooze', wake_at: Math.floor(Date.now() / 1000) + 3600 }]) {
    const operation = track(f.controller.mutate(f.scope, 'design', payload));
    for (let step = 0; step < 50 && !operation.settled; step++) await turn();
    assert.equal(operation.settled, true, `${payload.action} must not wait for the route inventory`);
    assert.equal(operation.error, undefined);
  }
  assert.equal(calls, 0);
  const saved = f.client.getQueryData([...scopeKey(f.scope), 'metadata']).sessions.design;
  assert.equal(saved.pinned, true); assert.equal(saved.state, 'snoozed');
});

test('failed route discovery is shared and removed so a subsequent action can retry', async t => {
  const discovery = gate(); let calls = 0;
  t.after(discovery.release);
  const f = routedFixture(t, async () => { calls++; if (calls === 1) { await discovery.wait(); throw new Error('route discovery failed'); } return mock.host.profileRoutes(); });
  const work = Promise.allSettled([f.controller.list(f.scope), f.controller.runtime(f.scope), f.controller.archives(f.scope)]);
  await discovery.started; assert.equal(calls, 1); discovery.release();
  for (const result of await work) { assert.equal(result.status, 'rejected'); assert.match(result.reason.message, /route discovery failed/); }
  await f.controller.newChat(f.scope);
  assert.equal(calls, 2);
});

test('in-flight route sharing is epoch-qualified and old completion cannot clear newer discovery', async t => {
  const oldGate = gate(), newGate = gate(); let calls = 0;
  t.after(() => { oldGate.release(); newGate.release(); });
  const f = routedFixture(t, async () => {
    const call = ++calls, routes = await mock.host.profileRoutes();
    await (call === 1 ? oldGate : newGate).wait(); return routes;
  });
  const old = track(f.controller.newChat(f.scope));
  await oldGate.started;
  mock.switchScope(); mock.switchScope('source-a');
  const nextScope = captureScope(), next = f.controller.newChat(nextScope);
  await newGate.started; assert.equal(calls, 2);
  oldGate.release(); await old.done;
  assert.match(old.error?.message || '', /Source\/profile changed/);
  const shared = f.controller.runtime(nextScope);
  assert.equal(calls, 2, 'old cleanup must not clear the current in-flight discovery');
  newGate.release(); await Promise.all([next, shared]);
  assert.equal(mock.calls.filter(call => call[0] === 'new').length, 1);
});

test('disposal rejects shared route waiters before any native action', async t => {
  const discovery = gate(); let calls = 0;
  t.after(discovery.release);
  const f = routedFixture(t, async () => { calls++; await discovery.wait(); return mock.host.profileRoutes(); });
  const work = Promise.allSettled([f.controller.mutate(f.scope, 'design', { action: 'archive' }), f.controller.newChat(f.scope)]);
  await discovery.started; f.controller.dispose(); discovery.release();
  for (const result of await work) { assert.equal(result.status, 'rejected'); assert.match(result.reason.message, /Source\/profile changed/); }
  assert.equal(calls, 1);
  assert.equal(mock.calls.some(call => ['open', 'new'].includes(call[0])), false);
});

for (const [boundary, leave] of [['a source switch', () => mock.switchScope()], ['disposal', f => f.controller.dispose()]]) {
  test(`a default new chat that resolves after ${boundary} is rejected`, { timeout: 30000 }, async t => {
    const dispatch = gate();
    t.after(dispatch.release);
    const f = routedFixture(t, mock.host.profileRoutes, { ...mock.host, async newChat(route) {
      const result = mock.host.newChat(route);
      await dispatch.wait();
      return result;
    } });
    const pending = f.controller.newChat(f.scope);
    await dispatch.started;
    leave(f);
    dispatch.release();
    await assert.rejects(pending, /Source\/profile changed/);
    assert.equal(mock.calls.filter(call => call[0] === 'new').length, 1);
  });
}

// Only reads with a ticket can start before route discovery and still reject replies overtaken by a write.
const ROUTED_READS = {
  list: (c, scope) => c.list(scope),
  archives: (c, scope) => c.archives(scope)
};
const SEQUENTIAL_READS = {
  runtime: (c, scope) => c.runtime(scope),
  stats: (c, scope) => c.stats(scope, { id: 'design' }),
  projectHome: (c, scope) => c.projectHome(scope)
};
function readFixture(t, { routes, rest = mock.ctx.rest } = {}) {
  mock.reset();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const controller = createController({ ...mock.ctx, rest }, client, { capture: captureScope, routes, host: mock.host });
  t.after(() => { controller.dispose(); client.clear(); });
  return { client, controller, scope: captureScope() };
}

test('a polled read sends its GET during route discovery and finishes after the slower of the two, not their sum', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delay = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));
  for (const [name, read] of Object.entries(ROUTED_READS)) {
    let now = 0, resolvedAt = null, sentAt = null;
    const f = readFixture(t, {
      routes: async () => { const routes = await delay(100, mock.host.profileRoutes()); resolvedAt = now; return routes; },
      rest: async (path, options) => { sentAt ??= now; await delay(100); return mock.ctx.rest(path, options); }
    });
    const operation = track(read(f.controller, f.scope));
    while (!operation.settled && now < 1000) { for (let step = 0; step < 20; step++) await turn(); if (operation.settled) break; t.mock.timers.tick(10); now += 10; }
    assert.equal(operation.error, undefined, name);
    assert.equal(sentAt, 0, `${name} sends its GET before discovery resolves (at ${resolvedAt} ms)`);
    assert.equal(now, 100, `${name} settles after max(discovery, GET) = 100 ms of fake time, not their sum`);
  }
});

test('an early GET is never accepted, cached or published before its route confirms the profile', async t => {
  for (const [name, read] of Object.entries(ROUTED_READS)) await t.test(name, async t => {
    const discovery = gate();
    t.after(discovery.release);
    let answered = 0;
    const f = readFixture(t, {
      routes: async () => { await discovery.wait(); return [{ ...(await mock.host.profileRoutes())[0], targetProfile: 'other' }]; },
      rest: async (path, options) => { const value = await mock.ctx.rest(path, options); answered++; return value; }
    });
    const before = f.client.getQueryCache().getAll().length;
    const operation = track(read(f.controller, f.scope));
    await discovery.started;
    for (let step = 0; step < 20; step++) await turn();
    assert.equal(answered, 1, 'the GET was answered while discovery is still pending');
    assert.equal(operation.settled, false, 'nothing is returned before the route is known');
    assert.equal(f.client.getQueryCache().getAll().filter(query => query.state.data !== undefined).length, before, 'nothing is cached before the route is known');
    discovery.release(); await operation.done;
    if (name === 'list') {
      assert.equal(operation.error, undefined);
      assert.equal(operation.value.capped, true);
      const fallback = mock.calls.find(call => call[0] === 'list');
      assert.equal(fallback[1].targetProfile, 'other'); assert.equal(fallback[2].profile, 'other');
    } else {
      assert.ok(operation.error, `${name} must reject an answer for another profile`);
      assert.equal(f.client.getQueryCache().getAll().filter(query => query.state.data !== undefined).length, before, 'nothing is cached after the refusal');
    }
  });
});

test('a failed discovery wins over the early GET, whether it succeeded or failed, and the GET cannot escape unhandled', async t => {
  const unhandled = [], listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  for (const getFails of [false, true]) for (const [name, read] of Object.entries(ROUTED_READS)) {
    const discovery = gate();
    t.after(discovery.release);
    let answered = 0;
    const f = readFixture(t, {
      routes: async () => { await discovery.wait(); throw new Error('route discovery failed'); },
      rest: async (path, options) => { answered++; if (getFails) throw new Error('fixture GET failed'); return mock.ctx.rest(path, options); }
    });
    const operation = track(read(f.controller, f.scope));
    await discovery.started;
    for (let step = 0; step < 20; step++) await turn();
    assert.equal(answered, 1, name);
    discovery.release(); await operation.done;
    assert.match(operation.error?.message || '', /route discovery failed/, `${name} with a ${getFails ? 'failed' : 'successful'} GET`);
    assert.equal(mock.calls.some(call => call[0] === 'list'), false, 'no fallback listing without a route');
    assert.equal(f.client.getQueryCache().getAll().some(query => query.state.data !== undefined), false, 'nothing cached');
  }
  await turn(); await turn();
  assert.deepEqual(unhandled, []);
});

test('a runtime, stats or Home read whose scope is switched or disposed just after its route is known is refused, and never reaches the query cache', async t => {
  for (const name of ['runtime', 'stats', 'projectHome']) for (const cut of ['dispose', 'ABA']) await t.test(`${name} ${cut}`, async t => {
    let release;
    const f = readFixture(t, { routes: () => new Promise(resolve => { release = resolve; }) });
    const queryKey = [...scopeKey(f.scope), name];
    const operation = track(f.client.fetchQuery({ queryKey, queryFn: () => SEQUENTIAL_READS[name](f.controller, f.scope) }));
    await turn();
    release([{ ...f.scope }]);
    await Promise.resolve(); await Promise.resolve();
    if (cut === 'dispose') f.controller.dispose(); else { mock.switchScope(); mock.switchScope('source-a'); }
    await operation.done;
    assert.match(operation.error?.message || '', /Source\/profile changed/);
    assert.equal(f.client.getQueryData(queryKey), undefined, 'no old-scope answer is cached');
  });
});

test('runtime, stats and Home send their GET only once their route is known, so a write made during discovery is in their answer', async t => {
  const answer = { runtime: version => ({ profile: 'default', sessions: [{ status: version }] }), stats: version => ({ profile: 'default', id: 'design', messages: version === 'old' ? 1 : 2 }),
    projectHome: version => ({ profile: 'default', home: version }) };
  const outcome = { runtime: value => value.sessions[0].status, stats: value => value.messages === 1 ? 'old' : 'new', projectHome: value => value };
  const path = { runtime: '/runtime', stats: '/sessions/design/stats', projectHome: '/environment' };
  for (const name of ['runtime', 'stats', 'projectHome']) for (const discovery of ['succeeds', 'fails']) await t.test(`${name}, discovery ${discovery}`, async t => {
    let settle, version = 'old', gets = 0;
    const f = readFixture(t, { routes: () => new Promise((resolve, reject) => { settle = discovery === 'succeeds' ? resolve : reject; }), rest: async (requested, options) => {
      if (requested !== path[name]) return mock.ctx.rest(requested, options);
      gets++; return answer[name](version);
    } });
    const operation = track(SEQUENTIAL_READS[name](f.controller, f.scope));
    for (let step = 0; step < 20; step++) await turn();
    assert.equal(gets, 0, 'no GET while discovery is pending');
    await f.controller.mutate(f.scope, 'design', { action: 'unpin' });
    version = 'new';
    settle(discovery === 'succeeds' ? [{ ...f.scope }] : new Error('route discovery failed')); await operation.done;
    if (discovery === 'fails') {
      assert.equal(operation.error?.message, 'route discovery failed');
      assert.equal(gets, 0, 'no GET without a route');
      return;
    }
    assert.equal(operation.error, undefined);
    assert.equal(outcome[name](operation.value), 'new', 'the answer includes the write');
    assert.equal(gets, 1, 'exactly one GET, sent once the route is known');
  });
});

const POLLED_READS = { ...ROUTED_READS, runtime: SEQUENTIAL_READS.runtime, cards: (c, scope) => c.cards(scope, ['design']), expanded: (c, scope) => c.expanded(scope, 1) };

test('polled reads reuse a route for 30 s, while every action still discovers its own', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let discoveries = 0;
  const f = routedFixture(t, () => { discoveries++; return mock.host.profileRoutes(); });
  for (const read of Object.values(POLLED_READS)) await read(f.controller, f.scope);
  assert.equal(discoveries, 1, 'one discovery serves every feed');
  t.mock.timers.tick(29_999);
  await f.controller.runtime(f.scope);
  assert.equal(discoveries, 1, 'still the same route just before it expires');
  t.mock.timers.tick(1);
  await f.controller.runtime(f.scope);
  assert.equal(discoveries, 2, 'using a route does not extend it');
  const actions = {
    newChat: () => f.controller.newChat(f.scope),
    archive: () => f.controller.mutate(f.scope, 'design', { action: 'archive' }),
    rename: () => f.controller.rename(f.scope, { id: 'design' }, 'New title'),
    move: () => f.controller.moveProject(f.scope, { id: 'pinned', status: 'idle' }, { id: 'synthetic:/projects/hermes-t3sidebar:/projects/hermes-t3sidebar', path: '/projects/hermes-t3sidebar' }),
    'project edit': () => f.controller.updateProject(f.scope, { id: 'synthetic:/projects/hermes-t3sidebar', cwd: '/projects/hermes-t3sidebar' }, { name: 'New name' }),
    delete: () => f.controller.delete(f.scope, { id: 'readme', status: 'idle' }),
    'open draft': () => f.controller.open(f.scope, { id: 'design', _draftOnly: true })
  };
  for (const [name, act] of Object.entries(actions)) {
    await f.controller.runtime(f.scope);
    const before = discoveries;
    await act();
    assert.equal(discoveries, before + 1, `${name} must not use the route remembered for reads`);
  }
});

test('a remembered route is dropped by a new activation of the same source', async t => {
  let discoveries = 0;
  const f = routedFixture(t, () => { discoveries++; return mock.host.profileRoutes(); });
  await f.controller.runtime(f.scope);
  mock.switchScope(); mock.switchScope('source-a');
  await f.controller.runtime(captureScope());
  assert.equal(discoveries, 2);
});

test('a polled read that fails, or is answered for another profile, makes the next poll discover its route again', async t => {
  for (const [name, read] of Object.entries(POLLED_READS)) for (const fault of ['failure', 'foreign answer']) await t.test(`${name}, ${fault}`, async t => {
    let discoveries = 0, broken = false;
    const f = readFixture(t, { routes: () => { discoveries++; return mock.host.profileRoutes(); }, rest: async (path, options) => {
      if (broken && fault === 'failure') throw new Error('fixture GET failed');
      const value = await mock.ctx.rest(path, options);
      return broken ? { ...value, profile: 'other' } : value;
    } });
    await f.controller.runtime(f.scope);
    broken = true;
    const failed = track(read(f.controller, f.scope)); await failed.done;
    if (name === 'list') assert.equal(failed.value.capped, true, 'the native listing stands in');
    else assert.ok(failed.error);
    const during = name === 'list' ? 2 : 1;
    assert.equal(discoveries, during, 'only the native listing needs a new route at once');
    broken = false;
    await f.controller.runtime(f.scope);
    assert.equal(discoveries, during + 1);
  });
});

test('a listing whose source now serves another profile shows that profile in the same poll', async t => {
  let target = 'default';
  const f = readFixture(t, {
    routes: async () => [{ ...(await mock.host.profileRoutes())[0], targetProfile: target }],
    rest: async (path, options) => ({ ...await mock.ctx.rest(path, options), profile: target })
  });
  // The previous profile still answers.
  t.mock.method(mock.host, 'listPersistedSessions', async (route, { profile }) => ({ sessions: [{ id: `${route.targetProfile} via ${profile}` }] }));
  await f.controller.list(f.scope);
  target = 'moved';
  assert.deepEqual((await f.controller.list(f.scope)).sessions.map(row => row.id), ['moved via moved']);
});

test('a read superseded by a write keeps the remembered route', async t => {
  const answer = gate(); let discoveries = 0, held = false;
  t.after(answer.release);
  const f = readFixture(t, { routes: () => { discoveries++; return mock.host.profileRoutes(); }, rest: async (path, options) => {
    const value = await mock.ctx.rest(path, options);
    if (held && path.startsWith('/cards?')) await answer.wait();
    return value;
  } });
  await f.controller.runtime(f.scope);
  held = true;
  const overtaken = track(f.controller.cards(f.scope, ['design']));
  await answer.started;
  await f.controller.mutate(f.scope, 'design', { action: 'unpin' });
  answer.release(); await overtaken.done;
  assert.match(overtaken.error?.message || '', /Superseded/, 'cards refuse an answer overtaken by a write');
  await f.controller.runtime(f.scope);
  assert.equal(discoveries, 1);
});

test('a held Done acknowledgment does not stop runtime polls from publishing a new status', async t => {
  const write = gate();
  t.after(write.release);
  const f = readFixture(t, { routes: mock.host.profileRoutes, rest: async (path, options) => {
    if (options?.body?.action === 'ack_done') await write.wait();
    return mock.ctx.rest(path, options);
  } });
  mock.control.metadata.completions = { design: { done_token: 'turn-1' } };
  const queryKey = [...scopeKey(f.scope), 'runtime'];
  const poll = () => f.client.fetchQuery({ queryKey, queryFn: () => f.controller.runtime(f.scope) });
  mock.control.live = [{ id: 'runtime-design', session_key: 'design', status: 'idle' }];
  await poll();
  const saving = track(f.controller.ackDone(f.scope, { id: 'design', completion: { done_token: 'turn-1' } }));
  await write.started;
  mock.control.live[0].status = 'waiting';
  await poll();
  assert.equal(f.client.getQueryData(queryKey).sessions[0].status, 'waiting');
  assert.equal(saving.settled, false, 'the write is still held');
  write.release(); await saving.done;
  assert.equal(saving.error, undefined);
});

test('a discovery that finds no route for the source is not remembered', async t => {
  let discoveries = 0;
  const f = routedFixture(t, async () => { discoveries++; return []; });
  await assert.rejects(f.controller.runtime(f.scope), /route is unavailable/);
  await assert.rejects(f.controller.runtime(f.scope), /route is unavailable/);
  mock.switchScope(null);
  const unowned = captureScope();
  await f.controller.runtime(unowned); await f.controller.runtime(unowned);
  assert.equal(discoveries, 4);
});

test('stats waits for its route and refuses an answer naming the scope\'s own profile when the route targets another profile', async t => {
  const discovery = gate();
  t.after(discovery.release);
  let gets = 0;
  const f = readFixture(t, {
    routes: async () => { await discovery.wait(); return [{ ...(await mock.host.profileRoutes())[0], targetProfile: 'other' }]; },
    rest: async (path, options) => { if (path === '/sessions/design/stats') gets++; return mock.ctx.rest(path, options); }
  });
  const queryKey = [...scopeKey(f.scope), 'stats'];
  const operation = track(f.client.fetchQuery({ queryKey, queryFn: () => SEQUENTIAL_READS.stats(f.controller, f.scope) }));
  await discovery.started;
  for (let step = 0; step < 20; step++) await turn();
  assert.equal(gets, 0, 'no GET while discovery is pending');
  discovery.release(); await operation.done;
  assert.equal(gets, 1, 'one GET once the route is known');
  assert.match(operation.error?.message || '', /did not confirm this session's statistics/, 'stats must reject an answer for another profile');
  assert.equal(f.client.getQueryData(queryKey), undefined, 'the refused answer is not cached');
});

const page = (sessions, has_more = false) => ({ profile: 'default', sessions, has_more });

function conditionalFixture(t, respond) {
  const heads = [], tags = { '/sessions': 'a'.repeat(64), '/archives': 'b'.repeat(64) };
  const f = readFixture(t, { routes: mock.host.profileRoutes, rest: async (path, options) => {
    const value = await mock.ctx.rest(path, options);
    if (value?.offset !== 0) return value;
    const [feed, query] = path.split('?'), { poll, if_page } = Object.fromEntries(new URLSearchParams(query));
    heads.push({ path, poll, if_page });
    const page_tag = tags[feed];
    const answer = !poll ? value : if_page === page_tag ? { profile: value.profile, unchanged: page_tag } : { ...value, page_tag };
    return respond ? respond(answer, heads.length) : answer;
  } });
  mock.control.metadata.listing_tags = true;
  f.client.setQueryData([...scopeKey(f.scope), 'metadata'], structuredClone(mock.control.metadata));
  return { ...f, heads, tags };
}

test('conditional polls keep separate heads, rotate valid tags and never share an SDK URL', async t => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const { client, controller, scope, heads, tags } = conditionalFixture(t);
  const read = () => client.fetchQuery({ queryKey: [...scopeKey(scope), 'sessions'], queryFn: () => controller.list(scope) });
  const first = await read(), old = tags['/sessions'];
  await controller.archives(scope);
  const older = track(controller.list(scope));
  assert.deepEqual((await controller.list(scope)).sessions, first.sessions);
  await older.done;
  if (older.error) assert.match(older.error.message, /Superseded/);
  else assert.deepEqual(older.value.sessions, first.sessions);
  mock.control.rows[0].title = 'Changed outside Desktop'; tags['/sessions'] = 'c'.repeat(64);
  assert.equal((await read()).sessions[0].title, 'Changed outside Desktop');
  assert.equal((await read()).sessions[0].title, 'Changed outside Desktop');
  const changed = tags['/sessions'];
  tags['/sessions'] = 'A'.repeat(64); await read(); await read();
  assert.deepEqual(heads.map(h => h.if_page), [undefined, undefined, old, old, old, changed, changed, undefined]);
  assert.equal(new Set(heads.map(h => h.poll).filter(Boolean)).size, heads.length);
  client.setQueryData([...scopeKey(scope), 'metadata'], { ...mock.control.metadata, listing_tags: 'true' });
  await read();
  assert.equal(heads.at(-1).path, '/sessions?offset=0&limit=500');
});

test('conditional archive polls still refresh a stale tail behind an unchanged head and shift it behind a new head', async t => {
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const { client, controller, scope, heads, tags } = conditionalFixture(t);
  mock.control.rows = Array.from({ length: 101 }, (_, index) => ({ id: `archive-${index}`, archived: true }));
  const read = () => client.fetchQuery({ queryKey: [...scopeKey(scope), 'archives'], queryFn: () => controller.archives(scope, 1) });
  const old = tags['/archives']; await read(); await read();
  now += 31_000; mock.control.rows[100].title = 'Changed tail';
  assert.equal((await read()).sessions[100].title, 'Changed tail');
  mock.control.rows.unshift({ id: 'new', archived: true }); tags['/archives'] = 'd'.repeat(64);
  assert.deepEqual((await read()).sessions.map(row => row.id), mock.control.rows.map(row => row.id));
  assert.deepEqual(heads.map(h => h.if_page), [undefined, old, old, old]);
  const tails = mock.calls.filter(([kind, path]) => kind === 'rest' && path.startsWith('/archives?offset=100'));
  assert.deepEqual(tails.map(([, path]) => path), Array(3).fill('/archives?offset=100&limit=500'));
});

function taggedStateFixture(t, respond = answer => answer) {
  const paths = [];
  const f = readFixture(t, { routes: mock.host.profileRoutes, rest: async (path, options) => {
    if (!path.startsWith('/state')) return mock.ctx.rest(path, options);
    paths.push(path);
    // Like the companion: the tag is the hash of the whole state.
    const value = await mock.ctx.rest('/state'), page_tag = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    return respond(path === `/state?if_page=${page_tag}` ? { profile: 'default', unchanged: page_tag } : { ...value, page_tag }, path);
  } });
  const key = [...scopeKey(f.scope), 'metadata'];
  return { ...f, paths, held: () => f.client.getQueryData(key), key, poll: () => f.client.fetchQuery({ queryKey: key, queryFn: () => f.controller.metadata(f.scope) }) };
}

test('an unchanged state poll keeps the held state; a write is verified by a full read and the next poll carries its tag', async t => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const { controller, scope, client, key, paths, held, poll } = taggedStateFixture(t);
  await poll();
  const first = held(), at = client.getQueryState(key).dataUpdateCount;
  await poll();
  assert.equal(held() === first, true);
  assert.equal(client.getQueryState(key).dataUpdateCount, at + 1, 'an unchanged reply still counts as a successful poll');
  await controller.mutate(scope, 'design', { action: 'pin' });
  const written = held();
  await poll();
  assert.equal(held() === written && written.sessions.design.pinned, true);
  mock.control.metadata.sessions.design.pinned = false;
  await poll();
  assert.equal(held().sessions.design.pinned, false);
  assert.deepEqual(paths, ['/state', `/state?if_page=${first.page_tag}`, '/state', ...Array(2).fill(`/state?if_page=${written.page_tag}`)]);
  assert.notEqual(first.page_tag, written.page_tag);
  client.removeQueries({ queryKey: key });
  assert.equal((await poll()).version, 1);
  assert.equal(paths.at(-1), '/state', 'a cleared cache asks for the full state');
});

test('an unchanged reply overtaken by a write cannot bring the older state back', async t => {
  const pending = gate(); t.after(pending.release);
  const { controller, scope, held, poll } = taggedStateFixture(t, async (answer, path) => { if (path !== '/state') await pending.wait(); return answer; });
  await poll();
  const stale = track(controller.metadata(scope)); await pending.started;
  await controller.mutate(scope, 'design', { action: 'pin' });
  pending.release(); await stale.done;
  assert.match(stale.error?.message || '', /Superseded/);
  assert.equal(held().sessions.design.pinned, true);
});

test('a companion downgraded behind a tagged state gets one plain read, and no tag afterwards', async t => {
  let downgraded = false;
  const { paths, held, poll } = taggedStateFixture(t, (answer, path) => {
    if (!downgraded) return answer;
    if (path !== '/state') throw new Error('422: {"detail":"Only current-profile listing parameters are accepted"}');
    const { page_tag: _tag, ...plain } = answer;
    return plain;
  });
  await poll();
  const tag = held().page_tag;
  downgraded = true;
  await poll(); await poll();
  assert.equal(held().version, 1);
  assert.deepEqual(paths, ['/state', `/state?if_page=${tag}`, '/state', '/state']);
});

test('a tagged state read that fails for another reason is not sent again without its tag', async t => {
  const { paths, held, poll } = taggedStateFixture(t, (answer, path) => {
    if (path !== '/state') throw new Error('503: {"detail":"unavailable"}');
    return answer;
  });
  await poll();
  const first = held();
  await assert.rejects(poll(), /503/);
  assert.equal(held() === first, true);
  assert.deepEqual(paths, ['/state', `/state?if_page=${first.page_tag}`]);
});

for (const cut of ['rename', 'ABA', 'dispose']) test(`conditional reads cannot reuse a head across ${cut}`, async t => {
  const pending = gate(); t.after(pending.release);
  const { client, controller, scope, heads, tags } = conditionalFixture(t, async (answer, call) => {
    if (call === 2) await pending.wait();
    return answer;
  });
  const first = await controller.list(scope);
  client.setQueryData([...scopeKey(scope), 'sessions'], first);
  const stale = controller.list(scope); await pending.started;
  if (cut === 'rename') await controller.rename(scope, first.sessions[0], 'Verified edit');
  if (cut === 'ABA') { mock.switchScope(); mock.switchScope('source-a'); }
  if (cut === 'dispose') controller.dispose();
  pending.release();
  await assert.rejects(stale, cut === 'rename' ? /Superseded/ : /Source\/profile changed/);
  assert.equal(heads[1].if_page, tags['/sessions']);
  if (cut === 'dispose') return;
  const current = captureScope();
  if (cut === 'ABA') client.setQueryData([...scopeKey(current), 'metadata'], structuredClone(mock.control.metadata));
  mock.control.rows[0].title = 'Fresh read'; tags['/sessions'] = 'e'.repeat(64);
  assert.equal((await controller.list(current)).sessions[0].title, 'Fresh read');
  assert.ok(heads[2].poll); assert.equal(heads[2].if_page, undefined);
});

for (const fault of ['422', 'no base', 'wrong tag', 'extra field']) test(`conditional listing requests a full page once on ${fault}`, async t => {
  const warm = fault !== 'no base';
  const { client, controller, scope, heads, tags } = conditionalFixture(t, (answer, call) => {
    if (call !== (warm ? 2 : 1)) return answer;
    if (fault === '422') throw new Error('422: {"detail":"Only current-profile listing parameters are accepted"}');
    if (fault === 'extra field') return { profile: 'default', unchanged: tags['/sessions'], extra: true };
    return { profile: 'default', unchanged: 'f'.repeat(64) };
  });
  if (warm) client.setQueryData([...scopeKey(scope), 'sessions'], await controller.list(scope));
  mock.control.rows[0].title = 'Full response';
  const result = await controller.list(scope);
  assert.equal(heads.length, warm ? 3 : 2);
  assert.ok(heads.at(-2).poll); assert.equal(heads.at(-2).if_page, warm ? tags['/sessions'] : undefined);
  assert.equal(heads.at(-1).if_page, undefined);
  if (fault === '422') assert.equal(heads.at(-1).path, '/sessions?offset=0&limit=500');
  else assert.ok(heads.at(-1).poll && heads.at(-1).poll !== heads.at(-2).poll);
  assert.notEqual(result.capped, true); assert.equal(result.sessions[0].title, 'Full response');
});

for (const reload of [false, true]) test(`a downgrade cannot join the legacy GET still in flight before a verified rename${reload ? ' across a plugin reload' : ''}`, async t => {
  const held = gate(), rejected = gate(), inFlight = new Map();
  t.after(() => { held.release(); rejected.release(); });
  let reads = 0;
  const rest = (path, options) => {
    if (!path.startsWith('/sessions?')) return mock.ctx.rest(path, options);
    // Desktop shares the wire promise by URL even after Query cancellation.
    if (inFlight.has(path)) return inFlight.get(path);
    const request = (async () => {
      if (path.includes('&poll=')) { await rejected.wait(); throw new Error('422: unsupported poll'); }
      const value = await mock.ctx.rest(path);
      if (++reads === 1) await held.wait();
      return value;
    })().finally(() => inFlight.delete(path));
    inFlight.set(path, request);
    return request;
  };
  const f = readFixture(t, { routes: mock.host.profileRoutes, rest });
  const before = track(f.controller.list(f.scope)); await held.started;
  await f.controller.rename(f.scope, { id: 'design' }, 'Verified edit');
  let current = f.controller;
  if (reload) {
    const replacement = await import('../desktop/plugin.js?reload-with-pending-get');
    f.controller.dispose();
    current = replacement.createController({ ...mock.ctx, rest }, f.client, { capture: captureScope, routes: mock.host.profileRoutes, host: mock.host });
    t.after(() => current.dispose());
  }
  f.client.setQueryData([...scopeKey(f.scope), 'metadata'], { listing_tags: true });
  const after = current.list(f.scope); await rejected.started;
  rejected.release(); await turn(); held.release(); await before.done;
  assert.match(before.error.message, reload ? /Source\/profile changed/ : /Superseded/);
  assert.equal((await after).sessions.find(row => row.id === 'design').title, 'Verified edit');
  assert.equal(reads, 2);
});

test('a failed archive recovery after a write reports supersession, not an obsolete transport error', async t => {
  const pending = gate(); t.after(pending.release);
  const f = conditionalFixture(t, async (answer, call) => {
    if (call === 1) throw new Error('422: unsupported poll');
    await pending.wait(); throw new Error('old network failure');
  });
  const result = track(f.controller.archives(f.scope)); await pending.started;
  await f.controller.rename(f.scope, { id: 'design' }, 'Verified edit');
  pending.release(); await result.done;
  assert.match(result.error.message, /Superseded/);
});

for (const fault of ['matching', 'different', 'mixed']) test(`conditional archive downgrade must stop if the full retry returns a ${fault} marker`, async t => {
  const { client, controller, scope, heads, tags } = conditionalFixture(t, (answer, call) => {
    if (call === 1) return answer;
    if (call === 2) throw new Error('422: {"detail":"Only current-profile listing parameters are accepted"}');
    return { profile: 'default', unchanged: fault === 'different' ? 'f'.repeat(64) : tags['/archives'], ...(fault === 'mixed' ? { sessions: [], has_more: false } : {}) };
  });
  client.setQueryData([...scopeKey(scope), 'archives'], await controller.archives(scope));
  await assert.rejects(controller.archives(scope), /listing|marker|page/i);
  assert.equal(heads[1].if_page, tags['/archives']);
  assert.deepEqual(heads.slice(2).map(h => h.path), ['/archives?offset=0&limit=100']);
});

test('conditional reads never substitute cached rows for a denial or a foreign marker', async t => {
  const { client, controller, scope, heads, tags } = conditionalFixture(t, (answer, call) => {
    if (call <= 2) return answer;
    if (call === 3) throw new Error('403: {"detail":"Forbidden"}');
    return { profile: 'other', unchanged: tags['/archives'] };
  });
  client.setQueryData([...scopeKey(scope), 'sessions'], await controller.list(scope));
  client.setQueryData([...scopeKey(scope), 'archives'], await controller.archives(scope));
  mock.control.rows = [{ id: 'sdk-only' }];
  const fallback = await controller.list(scope);
  assert.equal(fallback.capped, true); assert.deepEqual(fallback.sessions, [{ id: 'sdk-only' }]);
  await assert.rejects(controller.archives(scope), /profile/i);
  assert.deepEqual(heads.slice(2, 4).map(h => h.if_page), [tags['/sessions'], tags['/archives']]);
});

test('an expanded page is read only once its route is known, so a failed discovery leaves no page and no cached error', async t => {
  let fail, gets = 0;
  const f = readFixture(t, { routes: () => new Promise((_, reject) => { fail = reject; }), rest: async () => { gets++; throw new Error('fixture GET failed'); } });
  const operation = track(f.controller.expanded(f.scope, 1));
  for (let step = 0; step < 20; step++) await turn();
  assert.equal(gets, 0, 'no page request before the route is known');
  assert.deepEqual(f.client.getQueryCache().getAll().map(query => query.queryKey), [], 'no page query, so no cached error');
  fail(new Error('wrong route')); await operation.done;
  assert.equal(operation.error?.message, 'wrong route');
  assert.deepEqual(f.client.getQueryCache().getAll().map(query => query.queryKey), []);
});

test('expanding again after a failed discovery reads its page afresh, never joining a request of the failed attempt', async t => {
  let routes = 0, gets = 0, failFirst, releaseHeld;
  const held = new Promise(resolve => { releaseHeld = resolve; });
  const f = readFixture(t, {
    routes: () => ++routes === 1 ? new Promise((_, reject) => { failFirst = reject; }) : mock.host.profileRoutes(),
    rest: async () => { gets++; if (routes === 1) await held; return page([{ id: 'retry-ok' }]); }
  });
  t.after(releaseHeld);
  const first = track(f.controller.expanded(f.scope, 1));
  await turn(); failFirst(new Error('inventory A failed')); await first.done;
  assert.equal(first.error?.message, 'inventory A failed');
  const second = track(f.controller.expanded(f.scope, 1));
  for (let step = 0; step < 50 && !second.settled; step++) await turn();
  releaseHeld(); await second.done;
  assert.equal(second.error, undefined);
  assert.equal(second.value.sessions[0].id, 'retry-ok');
  assert.deepEqual({ routes, gets }, { routes: 2, gets: 1 });
});

test('a history invalidation while an expansion discovers its route makes that expansion read the page again', async t => {
  let release, calls = 0;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = readFixture(t, { routes: () => new Promise(resolve => { release = resolve; }), rest: async () => page([{ id: `page-${++calls}` }]) });
  const warm = f.controller.expanded(f.scope, 1); await turn(); release([{ ...f.scope }]); await warm;
  t.mock.timers.tick(30_000);
  const operation = track(f.controller.expanded(f.scope, 1));
  await turn();
  await f.client.invalidateQueries({ queryKey: [...scopeKey(f.scope), 'page'], refetchType: 'none' });
  release([{ ...f.scope }]); await operation.done;
  assert.equal(operation.error, undefined);
  assert.deepEqual({ calls, result: operation.value.sessions[0].id }, { calls: 2, result: 'page-2' });
});

test('a write during route discovery prevents the obsolete history request', async t => {
  let release;
  const f = readFixture(t, { routes: () => new Promise(resolve => { release = resolve; }) });
  const operation = track(f.controller.expanded(f.scope, 1));
  await turn();
  await f.controller.mutate(f.scope, 'design', { action: 'unpin' });
  release([{ ...f.scope }]); await operation.done;
  assert.equal(operation.error?.message, 'Superseded session listing.');
  assert.deepEqual(mock.calls.filter(call => call[0] === 'rest' && call[1].startsWith('/sessions?')), []);
  const pages = f.client.getQueryCache().getAll().filter(query => query.queryKey[4] === 'page');
  assert.equal(pages.some(query => query.state.data !== undefined), false, 'no superseded page cached');
});

test('a write after the history GET starts still prevents caching its reply', async t => {
  const request = gate();
  t.after(request.release);
  const f = readFixture(t, { routes: mock.host.profileRoutes, rest: async (path, options) => {
    if (!path.startsWith('/sessions?')) return mock.ctx.rest(path, options);
    await request.wait();
    return page([{ id: 'old' }]);
  } });
  const operation = track(f.controller.expanded(f.scope, 1));
  await request.started;
  await f.controller.mutate(f.scope, 'design', { action: 'unpin' });
  request.release(); await operation.done;
  assert.equal(operation.error?.message, 'Superseded session listing.');
  assert.equal(f.client.getQueryData([...scopeKey(f.scope), 'page', 500]), undefined);
});

// The delete response includes every removed compression segment and delegated child.
function deleteFixture(t, { stillThere = null, failing = [], stalled = null, count = 20 } = {}) {
  const f = fixture(t, 'delete', { verify: false });
  const children = Array.from({ length: count - 1 }, (_, index) => `child-${index}`);
  const counts = { posts: 0, snapshots: 0, inFlight: 0, maxInFlight: 0, posted: false }, requested = [];
  const stall = gate();
  t.after(stall.release);
  let lingering = stillThere;
  f.controller.dispose();
  const rest = async (path, options) => {
    if (path.endsWith('/delete') && options?.method === 'POST') {
      counts.posts++; counts.posted = true; counts.snapshots = 0;
      const value = await mock.ctx.rest(path, options);
      return { ...value, deleted_ids: [...value.deleted_ids, ...children] };
    }
    if (!path.endsWith('/snapshot') || !counts.posted) return mock.ctx.rest(path, options);
    const id = path.split('/')[2];
    counts.snapshots++; counts.inFlight++; counts.maxInFlight = Math.max(counts.maxInFlight, counts.inFlight); requested.push(id);
    try {
      if ([failing].flat().includes(id)) throw new Error(`fixture snapshot read failed: ${id}`);
      if (id === stalled) await stall.wait();
      for (let step = 0; step < 3; step++) await turn();
      const value = await mock.ctx.rest(path, options);
      return path === `/sessions/${lingering}/snapshot` ? { ...value, exists: true, runtime_revision: 0, runtime_generation: 0 } : value;
    } finally { counts.inFlight--; }
  };
  const controller = createController({ ...mock.ctx, rest }, f.client, { capture: captureScope, routes: mock.host.profileRoutes, host: mock.host });
  t.after(() => controller.dispose());
  return { ...f, controller, counts, children, requested, stall, settle() { lingering = null; } };
}

function assertReadbackChunks(requested, ids) {
  assert.equal(requested.length, ids.length, `reads: ${requested.join(', ')}`);
  for (let start = 0; start < ids.length; start += 8) {
    assert.deepEqual(requested.slice(start, start + 8).sort(), ids.slice(start, start + 8).sort(), `reads for chunk starting at ${start}`);
  }
}

test('delete verifies its deleted ids concurrently, at most eight at a time', async t => {
  const f = deleteFixture(t);
  await f.controller.delete(f.scope, f.row);
  assert.equal(f.counts.snapshots, 20, 'every deleted id is read back once');
  assertReadbackChunks(f.requested, ['design', ...f.children]);
  assert.ok(f.counts.maxInFlight > 1, `snapshots overlap (max ${f.counts.maxInFlight} in flight)`);
  assert.ok(f.counts.maxInFlight <= 8, `at most eight snapshots in flight (max ${f.counts.maxInFlight})`);
  assert.equal(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), false);
});

test('one deleted id still present in the middle of a chunk fails the delete and keeps the exact retry identity', async t => {
  const f = deleteFixture(t, { stillThere: 'child-10' });
  await assert.rejects(f.controller.delete(f.scope, f.row), /stored history still exists/);
  assert.ok(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), 'nothing published as deleted');
  f.settle();
  await f.controller.delete(f.scope, f.row);
  const writes = mock.calls.filter(call => call[0] === 'rest' && call[1].endsWith('/delete'));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1][2].body, writes[0][2].body, 'the retry repeats the same request identity');
  assert.equal(f.counts.snapshots, 20);
  assert.equal(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), false);
});

test('a failed read-back settles the delete and frees the writer at once, without waiting for a stalled read of the same chunk', async t => {
  const unhandled = [], listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const f = deleteFixture(t, { failing: ['design', 'child-3'], stalled: 'child-6' });
  const operation = track(f.controller.delete(f.scope, f.row));
  for (let step = 0; step < 50 && !operation.settled; step++) await turn();
  assert.equal(operation.settled, true, 'the delete does not wait for the stalled read');
  assert.equal(operation.error?.message, 'fixture snapshot read failed: design', 'the first id in order decides the error');
  await f.controller.mutate(f.scope, 'pinned', { action: 'unpin' });
  assertReadbackChunks(f.requested, ['design', ...f.children.slice(0, 7)]);
  assert.ok(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), 'nothing published as deleted');
  f.stall.release();
  for (let step = 0; step < 10; step++) await turn();
  assert.deepEqual(unhandled, []);
});

test('a failed read-back in a later chunk settles the delete at once too, without waiting for a stalled read of that chunk', async t => {
  const unhandled = [], listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const f = deleteFixture(t, { count: 18, failing: 'child-7', stalled: 'child-14' });
  const operation = track(f.controller.delete(f.scope, f.row));
  for (let step = 0; step < 50 && !operation.settled; step++) await turn();
  assert.equal(operation.settled, true, 'the delete does not wait for the stalled read');
  assert.equal(operation.error?.message, 'fixture snapshot read failed: child-7', 'id 8 decides the error');
  await f.controller.mutate(f.scope, 'pinned', { action: 'unpin' });
  assertReadbackChunks(f.requested, ['design', ...f.children.slice(0, 15)]);
  assert.ok(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), 'nothing published as deleted');
  f.stall.release();
  for (let step = 0; step < 10; step++) await turn();
  assert.deepEqual(unhandled, []);
});

test('when verification finds two problems, the first deleted id in order decides the error, as when they were read one by one', async t => {
  const f = deleteFixture(t, { stillThere: 'child-3', failing: 'child-5' });
  await assert.rejects(f.controller.delete(f.scope, f.row), /stored history still exists/);
  const g = deleteFixture(t, { stillThere: 'child-5', failing: 'child-3' });
  await assert.rejects(g.controller.delete(g.scope, g.row), /fixture snapshot read failed/);
});
