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

test('archives poll every 30 s, every 5 s while failing; a session unarchived elsewhere never shows twice meanwhile', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const wait = async seconds => { for (let step = 0; step < seconds; step += 5) { await act(async () => t.mock.timers.tick(5000)); await tick(); } };
  const reads = feed => mock.calls.filter(([kind, path]) => kind === 'rest' && path.startsWith(feed)).length;
  const shelf = () => [...document.querySelectorAll('[data-session-id="archived"]')].map(card => card.closest('section').dataset.section);
  mock.control.archivesMissing = true;
  const controller = flow.createController(mock.ctx), root = createRoot(document.querySelector('#app'));
  t.after(async () => { await act(async () => root.unmount()); controller.dispose(); mock.reset(); });
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(flow.HermesT3Sidebar, { ctx: mock.ctx, controller }))));
  await tick(); await tick();
  await wait(5);
  assert.equal(reads('/archives'), 2, 'a failed first load retries at the short interval');
  mock.control.archivesMissing = false;
  await wait(5);
  assert.deepEqual(shelf(), ['archived']);
  mock.calls.length = 0;
  mock.control.rows.find(item => item.id === 'archived').archived = false;
  await wait(25);
  assert.deepEqual([reads('/archives'), reads('/runtime')], [0, 5]);
  assert.deepEqual(shelf(), ['archived'], 'the listed and the archived copy are one card');
  mock.control.archivesMissing = true;
  await wait(5);
  assert.equal(reads('/archives'), 1);
  mock.control.archivesMissing = false;
  await wait(5);
  assert.equal(reads('/archives'), 2, 'a failed refresh does not wait another 30 s');
  assert.deepEqual(shelf(), ['active']);
});
