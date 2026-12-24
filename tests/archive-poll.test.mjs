import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// TanStack Query decides at import whether it runs on a server, where it never polls, so the DOM has to exist first.
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });
const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClientProvider } = await import('@tanstack/react-query');
const mock = await import('./sdk.mock.mjs');
const flow = await import('../desktop/plugin.js');
const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const reads = feed => mock.calls.filter(([kind, path]) => kind === 'rest' && path.startsWith(feed)).length;
const shelf = id => [...document.querySelectorAll(`[data-session-id="${id}"]`)].map(card => card.closest('section').dataset.section);
function pollClock(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  return async seconds => { for (let step = 0; step < seconds; step += 5) { await act(async () => t.mock.timers.tick(5000)); await tick(); } };
}
async function mount(t, ctx = mock.ctx) {
  const controller = flow.createController(ctx), root = createRoot(document.querySelector('#app'));
  t.after(async () => { await act(async () => root.unmount()); controller.dispose(); mock.reset(); });
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(flow.HermesT3Sidebar, { ctx, controller }))));
  await tick(); await tick();
  return controller;
}

test('archives poll every 30 s, every 5 s while failing; a session unarchived elsewhere never shows twice meanwhile', async t => {
  const wait = pollClock(t);
  mock.control.archivesMissing = true;
  await mount(t);
  await wait(5);
  assert.equal(reads('/archives'), 2, 'a failed first load retries at the short interval');
  mock.control.archivesMissing = false;
  await wait(5);
  assert.deepEqual(shelf('archived'), ['archived']);
  mock.calls.length = 0;
  mock.control.rows.find(item => item.id === 'archived').archived = false;
  await wait(25);
  assert.deepEqual([reads('/archives'), reads('/runtime')], [0, 5]);
  assert.deepEqual(shelf('archived'), ['archived'], 'the listed and the archived copy are one card');
  mock.control.archivesMissing = true;
  await wait(5);
  assert.equal(reads('/archives'), 1);
  mock.control.archivesMissing = false;
  await wait(5);
  assert.equal(reads('/archives'), 2, 'a failed refresh does not wait another 30 s');
  assert.deepEqual(shelf('archived'), ['active']);
});

test('a session archived elsewhere moves to Archived with the poll that drops it, at the cost of one archives read', async t => {
  const wait = pollClock(t), controller = await mount(t);
  assert.equal(reads('/archives'), 1, 'the first load is not a disappearance');
  const change = (id, patch) => Object.assign(mock.control.rows.find(item => item.id === id), patch);
  change('tip', { id: 'tip-2', _lineage_ids: ['root', 'old', 'tip', 'tip-2'] });
  change('readme', { title: 'Renamed elsewhere' });
  await wait(5);
  assert.deepEqual([shelf('root'), reads('/archives')], [['working'], 1], 'a compressed or renamed session has not left the listing');
  change('design', { archived: true });
  await wait(5);
  assert.deepEqual([shelf('design'), reads('/archives')], [['archived'], 2]);
  mock.control.rows = mock.control.rows.filter(item => item.id !== 'legacy');
  await wait(5);
  change('readme', { title: 'Renamed again' });
  await wait(20);
  assert.equal(reads('/archives'), 3, 'a session deleted elsewhere is looked for once, not at every later change');
  mock.calls.length = 0;
  await act(async () => controller.mutate(flow.captureScope(), 'readme', { action: 'archive' })); await tick();
  assert.deepEqual([shelf('readme'), reads('/archives')], [['archived'], 1], 'the sidebar\'s own archive only makes its usual refresh');
});

for (const loaded of [true, false]) test(`a session leaving the listing during ${loaded ? 'an' : 'the first'} archives read is found by one read started afterwards`, async t => {
  let held = null;
  const wait = pollClock(t), rest = async (path, options) => {
    const value = await mock.ctx.rest(path, options);
    if (held && path.startsWith('/archives')) await new Promise(resolve => held.push(resolve));
    return value;
  };
  const release = async index => { held[index](); await tick(); };
  // A current companion answers each poll separately; an older one makes the new read wait for the one in flight.
  mock.control.metadata.listing_tags = true;
  if (!loaded) held = [];
  await mount(t, { ...mock.ctx, rest });
  if (loaded) { held = []; await wait(30); }
  assert.equal(held.length, 1);
  mock.calls.length = 0;
  mock.control.rows.find(item => item.id === 'design').archived = true;
  await wait(5);
  if (!loaded) await release(0);
  assert.deepEqual([held.length, shelf('design')], [2, []]);
  await release(1);
  if (loaded) await release(0);
  await wait(20);
  assert.deepEqual([reads('/archives'), shelf('design')], [1, ['archived']]);
});
