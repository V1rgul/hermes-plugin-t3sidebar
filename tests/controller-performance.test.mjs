// Deterministic latency checks against the real controller and React Query.
// All RPC/REST/session data here are synthetic SDK fixtures, never live history.
import test from 'node:test';
import assert from 'node:assert/strict';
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
  // The companion's archive and title edits read the stored value back before answering.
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
  test(`${action} waits for exact verification and reconciles only resources without verified publication`, { timeout: 3000 }, async t => {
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
  test(`${action} cannot publish after an epoch/source ABA during verification`, { timeout: 3000 }, async t => {
    const f = fixture(t, action), before = f.client.getQueriesData({ queryKey: f.prefix });
    const operation = track(f.run());
    await f.verification.started;
    mock.switchScope(); mock.switchScope('source-a');
    f.verification.release(); await turn();
    assert.equal(operation.settled, true);
    assert.match(operation.error?.message || '', /Source\/profile changed/);
    assert.equal(f.refreshStarted, false, 'obsolete actions must not trigger refresh');
    assert.deepEqual(f.client.getQueriesData({ queryKey: f.prefix }), before, 'no stale confirmed cache publication');
  });
}

for (const [action, flag] of [['pin', 'dropWrite'], ['archive', 'dropArchiveWrite'], ['rename', 'dropRename'], ['delete', 'dropDelete']]) {
  test(`${action} verification failure rejects before an unrelated refresh finishes`, { timeout: 3000 }, async t => {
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

function routedFixture(t, routes) {
  mock.reset();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const controller = createController(mock.ctx, client, { capture: captureScope, routes, host: mock.host });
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
  // Desktop's route inventory waits for the slowest registry source; a click on the active backend must not.
  let calls = 0;
  const f = routedFixture(t, () => { calls++; return new Promise(() => {}); });
  await f.controller.open(f.scope, { id: 'design' });
  assert.ok((await f.controller.projects(f.scope)).projects.length > 1);
  assert.equal(calls, 0);
  assert.deepEqual(mock.calls.find(call => call[0] === 'open'), ['open', 'design', { profile: 'default', intent: 'in-place' }]);
  assert.deepEqual(mock.calls.find(call => call[2] === 'projects.tree').slice(0, 2), ['request', null]);
});

test('pin and snooze never wait for route discovery', async t => {
  // Their POST and /state readback go to the active backend; the scope fence, not a route, refuses a switch.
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

// list and the head page of archives use their route only to validate the answer's profile, so their GET does not wait for discovery: their read
// ticket refuses an answer a write overtook. runtime, stats and projectHome have no read ticket, so they read once their route is known, as do
// expanded pages, which go through React Query, whose shared in-flight fetch and cached error the route fences of one call cannot guard (tests below).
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
      // As before, a refused companion listing falls back to the native one, through the discovered route and its target profile.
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
  // The switch lands in the microtasks after discovery; the read's own fences refuse it.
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
  // Without a read ticket, an answer sent before the write could not be told from a current one.
  const answer = { runtime: version => ({ profile: 'default', sessions: [{ status: version }] }), stats: version => ({ profile: 'default', id: 'design', messages: version === 'old' ? 1 : 2 }),
    projectHome: version => ({ profile: 'default', home: version }) };
  const outcome = { runtime: value => value.sessions[0].status, stats: value => value.messages === 1 ? 'old' : 'new', projectHome: value => value };
  const path = { runtime: '/runtime', stats: '/sessions/design/stats', projectHome: '/environment' };
  // The row without a write pins the GET count on its own: with nothing to catch up on, a second GET would only repeat the first.
  const rows = [['succeeds', true], ['fails', true], ['succeeds', false]];
  for (const name of ['runtime', 'stats', 'projectHome']) for (const [discovery, write] of rows) await t.test(write ? `${name}, discovery ${discovery}` : `${name} without a write sends exactly one GET, after discovery`, async t => {
    let settle, version = 'old', gets = 0;
    const f = readFixture(t, { routes: () => new Promise((resolve, reject) => { settle = discovery === 'succeeds' ? resolve : reject; }), rest: async (requested, options) => {
      if (requested !== path[name]) return mock.ctx.rest(requested, options);
      gets++; return answer[name](version);
    } });
    const operation = track(SEQUENTIAL_READS[name](f.controller, f.scope));
    for (let step = 0; step < 20; step++) await turn();
    assert.equal(gets, 0, 'no GET while discovery is pending');
    if (write) {
      await f.controller.mutate(f.scope, 'design', { action: 'unpin' });
      version = 'new';
    }
    settle(discovery === 'succeeds' ? [{ ...f.scope }] : new Error('route discovery failed')); await operation.done;
    if (discovery === 'fails') {
      assert.equal(operation.error?.message, 'route discovery failed');
      assert.equal(gets, 0, 'no GET without a route');
      return;
    }
    assert.equal(operation.error, undefined);
    assert.equal(outcome[name](operation.value), write ? 'new' : 'old', write ? 'the answer includes the write' : 'the current answer');
    assert.equal(gets, 1, 'exactly one GET, sent once the route is known');
  });
});

test('stats waits for its route and refuses an answer naming the scope\'s own profile when the route targets another profile', async t => {
  // The answer is otherwise valid (the right id), so only the route's target profile can refuse it.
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
    // A page request sent while the first inventory is pending would still be in flight when the second expansion starts.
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
  const f = readFixture(t, { routes: () => new Promise(resolve => { release = resolve; }), rest: async () => page([{ id: `page-${++calls}` }]) });
  const warm = f.controller.expanded(f.scope, 1); await turn(); release([{ ...f.scope }]); await warm;
  const operation = track(f.controller.expanded(f.scope, 1));
  await turn();
  await f.client.invalidateQueries({ queryKey: [...scopeKey(f.scope), 'page'], refetchType: 'none' });
  release([{ ...f.scope }]); await operation.done;
  assert.equal(operation.error, undefined);
  assert.deepEqual({ calls, result: operation.value.sessions[0].id }, { calls: 2, result: 'page-2' });
});

test('an expanded page read for a listing a write superseded never reaches the query cache', async t => {
  // The page's own query function checks the read ticket: the outer check alone would refuse the listing but leave the pre-write page cached.
  let release;
  const f = readFixture(t, { routes: () => new Promise(resolve => { release = resolve; }) });
  const operation = track(f.controller.expanded(f.scope, 1));
  await turn();
  await f.controller.mutate(f.scope, 'design', { action: 'unpin' });
  release([{ ...f.scope }]); await operation.done;
  assert.equal(operation.error?.message, 'Superseded session listing.');
  const pages = f.client.getQueryCache().getAll().filter(query => query.queryKey[4] === 'page');
  assert.equal(pages.some(query => query.state.data !== undefined), false, 'no superseded page cached');
});

// A delete reports every compression segment and delegated child it removed; each must be verified absent before the action succeeds.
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

test('delete verifies its deleted ids concurrently, at most eight at a time', async t => {
  const f = deleteFixture(t);
  await f.controller.delete(f.scope, f.row);
  assert.equal(f.counts.snapshots, 20, 'every deleted id is read back once');
  assert.deepEqual(f.requested, ['design', ...f.children], 'each deleted id, in order, and no other');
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
  // The first id's read fails; a later sibling's read also fails, and the last of the chunk never answers. Neither may escape unhandled.
  const unhandled = [], listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const f = deleteFixture(t, { failing: ['design', 'child-3'], stalled: 'child-6' });
  const operation = track(f.controller.delete(f.scope, f.row));
  for (let step = 0; step < 50 && !operation.settled; step++) await turn();
  assert.equal(operation.settled, true, 'the delete does not wait for the stalled read');
  assert.equal(operation.error?.message, 'fixture snapshot read failed: design', 'the first id in order decides the error');
  await f.controller.mutate(f.scope, 'pinned', { action: 'unpin' });
  assert.deepEqual(f.requested, ['design', ...f.children.slice(0, 7)], 'the whole first chunk was sent, and no later chunk');
  assert.ok(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), 'nothing published as deleted');
  f.stall.release();
  for (let step = 0; step < 10; step++) await turn();
  assert.deepEqual(unhandled, []);
});

test('a failed read-back in a later chunk settles the delete at once too, without waiting for a stalled read of that chunk', async t => {
  // 18 ids: the second chunk holds ids 8 to 15. Id 8 fails and id 15 never answers, so the delete must not wait for it, nor read ids 16 and 17.
  const unhandled = [], listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const f = deleteFixture(t, { count: 18, failing: 'child-7', stalled: 'child-14' });
  const operation = track(f.controller.delete(f.scope, f.row));
  for (let step = 0; step < 50 && !operation.settled; step++) await turn();
  assert.equal(operation.settled, true, 'the delete does not wait for the stalled read');
  assert.equal(operation.error?.message, 'fixture snapshot read failed: child-7', 'id 8 decides the error');
  await f.controller.mutate(f.scope, 'pinned', { action: 'unpin' });
  assert.deepEqual(f.requested, ['design', ...f.children.slice(0, 15)], 'both chunks were sent, and not ids 16 and 17');
  assert.ok(f.client.getQueryData([...f.prefix, 'sessions']).sessions.some(row => row.id === 'design'), 'nothing published as deleted');
  f.stall.release();
  for (let step = 0; step < 10; step++) await turn();
  assert.deepEqual(unhandled, []);
});

test('when verification finds two problems, the first deleted id in order decides the error, as when they were read one by one', async t => {
  // child-5's read fails at once, before the slower answer that child-3 still exists.
  const f = deleteFixture(t, { stillThere: 'child-3', failing: 'child-5' });
  await assert.rejects(f.controller.delete(f.scope, f.row), /stored history still exists/);
  const g = deleteFixture(t, { stillThere: 'child-5', failing: 'child-3' });
  await assert.rejects(g.controller.delete(g.scope, g.row), /fixture snapshot read failed/);
});
