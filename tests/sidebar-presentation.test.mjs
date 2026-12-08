import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { buildDrift, buildHash, captureScope, createController, HermesT3Sidebar, UsagePage, USAGE_ROUTE, LIMITS_ROUTE } from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const h = React.createElement;
let root, controller;
const page = mock.atom(null);
// Desktop UI hash the mounted sidebar believes it runs; unset means the plugin's own, which a working tree reads as unknown.
let ownBuild;
const tick = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const row = id => $(`[data-session-id="${id}"]`);
const button = label => all('button').find(node => node.getAttribute('aria-label') === label || node.textContent === label);
async function click(node) { assert.ok(node, 'button exists'); await act(async () => { node.click(); }); await tick(); }
async function input(node, value) {
	await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); await tick();
}
async function refresh() { await act(async () => mock.queryClient.invalidateQueries()); await tick(); }
function Workspace() {
	const route = mock.useValue(page);
	return h(React.Fragment, null, h(HermesT3Sidebar, { ctx: mock.ctx, controller, ...(ownBuild === undefined ? {} : { build: ownBuild }) }), route ? h(UsagePage, { ctx: mock.ctx, view: route === LIMITS_ROUTE ? 'limits' : 'usage' }) : null);
}
async function mount() {
	controller = createController(mock.ctx);
	root = createRoot($('#app'));
	await act(async () => root.render(h(QueryClientProvider, { client: mock.queryClient }, h(Workspace))));
	await tick(); await tick();
}
async function show(route) { await act(async () => page.set(route)); await tick(); }
afterEach(async () => {
	if (root) { await act(async () => root.unmount()); root = null; }
	controller?.dispose(); controller = null; page.set(null); mock.control.listGate = null; ownBuild = undefined;
	mock.reset();
});

test('several problems fold into one line with a count badge and unfold together, each with its own action and details', async () => {
	mock.control.runtimeError = true; mock.control.backendMissing = true;
	await mount();
	const strips = all('.sf-strip');
	assert.equal(strips.length, 1, 'one strip, not a box per problem');
	assert.equal(all('.sf-note[role=alert]').length, 0);
	const [strip] = strips, fold = strip.querySelector('.sf-strip-fold'), items = all('.sf-strip-item');
	assert.equal(strip.getAttribute('role'), 'alert');
	assert.ok(items.length >= 2);
	const visible = () => all('.sf-strip-item').filter(item => !item.hasAttribute('inert'));
	assert.equal(visible().length, 1, 'folded, only the leading problem shows');
	assert.equal(fold.getAttribute('aria-expanded'), 'false');
	assert.equal(fold.getAttribute('aria-label'), `Show all ${items.length} problems`);
	assert.equal(strip.querySelector('.sf-strip-more').textContent, `+${items.length - 1}`);
	assert.equal(fold.lastElementChild.className, 'sf-strip-chevron', 'the badge sits inside the fold button, before the chevron');
	assert.ok(all('.sf-strip-detail').every(detail => detail.hasAttribute('inert')), 'folded details stay laid out for the animation but out of reach');
	const retries = () => visible().flatMap(item => [...item.querySelectorAll('button')]).filter(node => node.textContent === 'Retry').length;
	assert.equal(retries(), 1, 'folded, only the leading problem shows its action');
	const texts = items.map(item => item.textContent);
	assert.ok(texts.some(text => /^Backend unavailable, read-only browsing.*hermes-t3sidebar backend: 404 backend not enabled\. No local metadata fallback\./.test(text)));
	assert.ok(texts.some(text => /^Runtime status unavailable.*404 backend not enabled\. /.test(text)), 'each problem keeps its complete message in its details');
	await click(fold);
	assert.equal(fold.getAttribute('aria-expanded'), 'true'); assert.equal(strip.dataset.open, 'true');
	assert.equal(fold.getAttribute('aria-controls'), strip.querySelector('.sf-strip-items').id);
	assert.equal(visible().length, items.length, 'unfolding shows every problem');
	assert.equal(strip.querySelector('.sf-strip-more'), null, 'the count leaves once everything shows');
	assert.ok(all('.sf-strip-detail').every(detail => !detail.hasAttribute('inert')));
	assert.equal(retries(), 2, 'each retryable problem keeps its own Retry');
	assert.equal(all('.sf-strip-fold').length, 1, 'one fold control for the whole strip');
	assert.equal(all('.sf-strip-fold-slot').length, items.length - 1, 'later lines reserve the fold column so actions line up');
	await click($('.sf-strip-label[data-toggle=true]'));
	assert.equal(fold.getAttribute('aria-expanded'), 'false', 'clicking the leading title folds too');
	const before = mock.calls.length;
	mock.control.runtimeError = false; mock.control.backendMissing = false;
	await click(button('Retry')); await tick(); await tick();
	assert.ok(mock.calls.length > before);
	assert.equal(all('.sf-strip').length, 0, 'the strip disappears once nothing is wrong');
});

test('a Desktop UI built from another revision than the server leads the strip; its Plugins button copies the repository and opens Plugins', async t => {
	ownBuild = 'a'.repeat(40); mock.control.build = 'b'.repeat(40); mock.control.runtimeError = true;
	await mount();
	const [lead] = all('.sf-strip-item');
	assert.equal(lead.querySelector('.sf-strip-summary').textContent, 'Plugin versions differ');
	assert.equal(lead.dataset.error, 'true');
	assert.equal(lead.querySelector('.sf-strip-icon svg').dataset.icon, 'Versions');
	assert.match(lead.querySelector('.sf-strip-detail').textContent, /This Desktop UI: aaaaaaaa · server: bbbbbbbb/);
	assert.equal($('.sf-strip-more').textContent, '+1', 'the version problem leads; the runtime failure is behind the badge');
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const before = mock.calls.length;
	await act(async () => button('Plugins').click());
	const made = mock.calls.slice(before);
	assert.deepEqual(made.find(call => call[0] === 'clipboard'), ['clipboard', 'https://github.com/V1rgul/hermes-plugin-t3sidebar']);
	assert.deepEqual(made.find(call => call[0] === 'navigate'), ['navigate', '/capabilities?tab=plugins'], 'the list, whose header holds Install from Git, not the detail view');
	assert.ok(button('Copied'), 'the button confirms the copy');
	assert.equal(button('Copied').dataset.done, 'true', 'a confirmed copy is marked done, which turns it green');
	assert.equal(button('Copied').querySelector('svg')?.dataset.icon ?? button('Copied').querySelector('[data-icon]')?.dataset.icon ?? 'none', 'Check');
	mock.control.clipboardError = true;
	await act(async () => { t.mock.timers.runAll(); });
	const refused = mock.calls.length;
	await act(async () => button('Plugins').click());
	assert.deepEqual(mock.calls.slice(refused).find(call => call[0] === 'navigate'), ['navigate', '/capabilities?tab=plugins']);
	assert.ok(button('Plugins') && !button('Copied'), 'a refused copy still opens Plugins without claiming a copy');
});

test('an older companion without the build field reads as an older server; matching or unknown builds stay silent', async () => {
	ownBuild = 'a'.repeat(40); mock.control.build = undefined;
	await mount();
	assert.equal($('.sf-strip-summary').textContent, 'Plugin versions differ');
	assert.match($('.sf-strip-detail').textContent, /^The server plugin predates version checks, so it is older than this Desktop UI\.$/);
	for (const build of ['a'.repeat(40), null, 'not-a-hash']) {
		mock.control.build = build; await refresh();
		assert.equal(all('.sf-strip').length, 0, `server build ${build} raises nothing`);
	}
});

test('a Desktop UI copied outside Git compares nothing, even against an older companion', async () => {
	ownBuild = null; mock.control.build = undefined;
	await mount();
	assert.equal(all('.sf-strip').length, 0);
});

test('build hashes come only from an expanded ident keyword; the comparison never invents a difference', () => {
	const sha1 = '0123456789abcdef0123456789abcdef01234567', sha256 = sha1 + '0123456789abcdef01234567';
	const keyword = hash => ['\x24Id: ', hash, ' \x24'].join('');
	assert.equal(buildHash(keyword(sha1)), sha1);
	assert.equal(buildHash(keyword(sha256)), sha256);
	for (const value of ['\x24Id\x24', keyword(sha1.toUpperCase()), keyword('abc'), undefined, null, 42]) assert.equal(buildHash(value), null);
	assert.deepEqual(buildDrift(sha1, { build: sha256 }), { own: sha1, server: sha256 });
	assert.deepEqual(buildDrift(sha1, {}), { own: sha1, server: undefined });
	for (const state of [{ build: sha1 }, { build: null }, { build: 'garbage' }, null, undefined]) assert.equal(buildDrift(sha1, state), null);
	assert.equal(buildDrift(null, {}), null);
});

test('a list-wide runtime outage hides the per-card "?" through the list, while each card still says status unknown', async () => {
	await mount();
	assert.equal($('.sf-scroll').dataset.runtimeUnknown, 'false');
	mock.control.runtimeError = true; await refresh();
	assert.equal($('.sf-scroll').dataset.runtimeUnknown, 'true');
	mock.control.runtimeError = false; await refresh();
	assert.equal($('.sf-scroll').dataset.runtimeUnknown, 'false');
});

test('a backend failure leads the strip without dropping the unresolved gateway warning', async () => {
	mock.host.state.focusedSessionOwner.set(null);
	await mount();
	assert.match($('.sf-strip-summary').textContent, /Session gateway unresolved/);
	mock.control.backendMissing = true;
	await refresh();
	assert.equal($('.sf-strip-summary').textContent, 'Backend unavailable, read-only browsing');
	await click($('.sf-strip-fold'));
	assert.match(all('.sf-strip-detail').filter(node => !node.hasAttribute('inert')).map(node => node.textContent).join(' '), /Desktop could not identify the gateway for the focused session/);
	mock.control.backendMissing = false;
	await click(button('Retry'));
	assert.equal($('.sf-strip-summary').textContent, 'Session gateway unresolved');
});

test('a search without loaded matches says so under the search field and offers only older history, with its scope', async () => {
	mock.control.rows = Array.from({ length: 500 }, (_, index) => ({ id: `s${index}`, title: `Recent ${index}` }));
	mock.control.extra = [{ id: 'older', title: 'Forgotten experiment', cwd: '/older' }];
	await mount();
	await input($('input[type=search]'), 'Forgotten experiment');
	const empty = $('.sf-no-match');
	assert.ok(empty);
	assert.equal(empty.parentElement.classList.contains('sf-scroll'), true);
	assert.ok(empty.compareDocumentPosition($('.sf-section')) & window.Node.DOCUMENT_POSITION_FOLLOWING, 'above every shelf');
	assert.match(empty.textContent, /^No matching sessions/);
	assert.doesNotMatch(document.body.textContent, /All caught up/);
	assert.equal(empty.querySelector('.sf-no-match-hint').textContent, 'Search covers loaded sessions only.');
	assert.deepEqual([...empty.querySelectorAll('button')].map(node => node.textContent), ['Browse older sessions']);
	assert.equal(all('button').filter(node => node.textContent === 'Browse older sessions').length, 1, 'the list foot does not repeat it');
	await click(empty.querySelector('button')); await tick();
	assert.ok(row('older'), 'the older match is found once its page loads');
	assert.equal(all('.sf-no-match').length, 0);
});

test('a search without matches and no more history shows neither the hint nor the browse action', async () => {
	await mount();
	await input($('input[type=search]'), 'no-such-session-4711');
	assert.match($('.sf-no-match').textContent, /^No matching sessions$/);
	assert.equal(all('.sf-no-match-hint').length, 0);
	assert.equal(all('.sf-no-match button').length, 0);
});

test('the first load shows busy skeleton cards that announce loading, replaced by the real cards', async () => {
	let release;
	mock.control.listGate = new Promise(resolve => { release = resolve; });
	await mount();
	const skeleton = $('.sf-skeleton');
	assert.ok(skeleton);
	assert.equal(skeleton.getAttribute('role'), 'status'); assert.equal(skeleton.getAttribute('aria-busy'), 'true');
	assert.equal(skeleton.textContent, 'Loading sessions…');
	const placeholders = [...skeleton.querySelectorAll('.sf-skeleton-card')];
	assert.ok(placeholders.length > 0);
	assert.ok(placeholders.every(card => card.getAttribute('aria-hidden') === 'true'));
	assert.equal(all('.sf-note').filter(node => /Loading sessions/.test(node.textContent)).length, 0, 'no boxed loading note');
	await act(async () => release()); await tick(); await tick();
	assert.equal(all('.sf-skeleton').length, 0);
	assert.ok(row('design'));
});

test('the draft pencil marks every card with a draft, the viewed one included, following its focused composer', async () => {
	mock.control.drafts.readme = 'unsent text';
	await mount();
	const mark = id => row(id).querySelector('.sf-draft-mark');
	assert.equal(row('readme').dataset.current, 'false');
	assert.equal(row('readme').dataset.hasDraft, 'true');
	assert.equal(mark('readme').getAttribute('aria-label'), 'Unsent draft');
	assert.equal(mark('readme').getAttribute('role'), 'img');
	assert.equal(mark('readme') === row('readme').querySelector('.sf-card-meta').lastElementChild, true);
	assert.equal(mark('readme').previousElementSibling.classList.contains('sf-time'), true);
	const readme = row('readme').querySelector('.sf-open');
	assert.match(readme.dataset.sfTip, /\nUnsent draft$/);
	assert.match(readme.getAttribute('aria-description'), /, Unsent draft$/);
	assert.doesNotMatch(row('design').querySelector('.sf-open').dataset.sfTip, /Unsent draft/);
	assert.equal(!!mark('design'), false);
	// React Query loaded before the DOM and does not schedule intervals here, so trigger the focused read directly.
	const readComposers = async () => { await act(async () => mock.queryClient.refetchQueries({ queryKey: ['hermes-t3sidebar-drafts'], type: 'active' })); await tick(); };
	assert.equal(row('design').dataset.current, 'true');
	mock.control.mountedDrafts.design = 'typing';
	await readComposers();
	assert.ok(mark('design'), 'typed text marks the viewed card');
	assert.equal(row('design').dataset.current, 'true');
	mock.control.mountedDrafts.design = '';
	await readComposers();
	assert.equal(!!mark('design'), false, 'an emptied or sent composer drops the pencil');
});

test('sending from the viewed composer drops its pencil and pending change at once, not at the next two-second read', async () => {
	await mount();
	const mark = id => row(id).querySelector('.sf-draft-mark');
	mock.control.mountedDrafts.design = 'the prompt';
	await act(async () => mock.queryClient.refetchQueries({ queryKey: ['hermes-t3sidebar-drafts'], type: 'active' })); await tick();
	await controller.noteDraft(captureScope(), { key: 'design', ids: ['design'], address: 'design', cwd: null });
	assert.ok(mark('design'));
	assert.deepEqual(controller.localDrafts(captureScope()).map(draft => draft.session_id), ['design']);
	// Desktop empties the composer before setting awaitingResponse.
	mock.control.mountedDrafts.design = '';
	await act(async () => mock.host.state.awaitingResponse.set(true)); await tick();
	assert.equal(!!mark('design'), false);
	assert.deepEqual(controller.localDrafts(captureScope()), []);
});

function hoverClock(t) {
	const start = Date.now();
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
	t.mock.method(performance, 'now', () => Date.now() - start);
	return ms => act(async () => { t.mock.timers.tick(ms); });
}
const over = target => act(async () => { target.dispatchEvent(new window.MouseEvent('pointerover', { bubbles: true })); });
const out = target => act(async () => { target.dispatchEvent(new window.MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })); });

test('card details open one shared tooltip on hover instead of a native title', async t => {
	await mount();
	const advance = hoverClock(t);
	const open = row('design').querySelector('.sf-open');
	assert.equal(open.getAttribute('title'), null, 'never both a native title and the SDK tooltip');
	assert.equal(open.dataset.sfTip, 'Sidebar layout\n/projects/hermes-t3sidebar\nfeature/sidebar\nidle');
	assert.match(open.getAttribute('aria-description'), /\/projects\/hermes-t3sidebar, feature\/sidebar/);
	const archive = row('design').querySelector('.sf-archive');
	await over(archive);
	await advance(300);
	assert.equal($('[role=tooltip]')?.textContent, 'Archive session');
	await out(archive); await advance(300);
	await over(open.querySelector('.sf-row-title'));
	await advance(300);
	assert.equal(all('[role=tooltip]').length, 0, 'a card waits longer than a control before its tip');
	await advance(400);
	const tip = $('[role=tooltip]');
	assert.ok(tip);
	const lines = [...tip.querySelectorAll('span > span')];
	assert.deepEqual(lines.map(node => node.textContent), ['Sidebar layout', '/projects/hermes-t3sidebar', 'feature/sidebar', 'idle']);
	assert.deepEqual(lines.map(node => [node.style.fontWeight, node.style.opacity]), [['700', ''], ['', '0.6'], ['', ''], ['', '']]);
	assert.equal(tip.dataset.side, 'right', 'out of the pane rather than over the neighbouring cards');
	await over(archive);
	assert.equal($('[role=tooltip]').textContent, 'Archive session');
	await out(archive);
	assert.equal(all('[role=tooltip]').length, 0);
});

test('a trigger whose menu is open shows no tip, even when the pointer armed it before the click', async t => {
	await mount();
	const advance = hoverClock(t);
	const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
	Object.assign(globalThis, { requestAnimationFrame: callback => setTimeout(() => callback(performance.now()), 16), cancelAnimationFrame: clearTimeout });
	t.after(() => Object.assign(globalThis, { requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf }));
	const snooze = () => row('design').querySelector('[aria-label="Snooze session"]');
	await over(snooze());
	await act(async () => snooze().click());
	await over(snooze());
	assert.equal(snooze().getAttribute('aria-expanded'), 'true');
	await advance(300);
	assert.equal(all('[role=tooltip]').length, 0, 'the tip would cover the menu and take its first Escape');
	await act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
	assert.equal(snooze().getAttribute('aria-expanded'), 'false');
	await out(snooze());
	await over(snooze());
	await advance(300);
	assert.equal($('[role=tooltip]')?.textContent, 'Snooze session');
});

test('re-clicking the shown page\'s footer button returns to the session it covered, also after switching pages', async () => {
	await mount();
	await click(button('Usage'));
	assert.deepEqual(mock.calls.filter(call => call[0] === 'navigate').at(-1), ['navigate', USAGE_ROUTE]);
	await show(USAGE_ROUTE);
	const usage = $(`.sf-footer [data-route="${USAGE_ROUTE}"]`);
	assert.equal(usage.getAttribute('aria-current'), 'page'); assert.equal(usage.getAttribute('aria-label'), 'Close Usage');
	await act(async () => mock.host.state.focusedStoredSessionId.set(null));
	await click($(`.sf-footer [data-route="${LIMITS_ROUTE}"]`));
	assert.deepEqual(mock.calls.filter(call => call[0] === 'navigate').at(-1), ['navigate', LIMITS_ROUTE]);
	await show(LIMITS_ROUTE);
	const limits = $(`.sf-footer [data-route="${LIMITS_ROUTE}"]`);
	assert.match(limits.getAttribute('aria-label'), /^Close Limits/);
	const navigations = mock.calls.filter(call => call[0] === 'navigate').length;
	await click(limits); await tick();
	assert.deepEqual(mock.calls.filter(call => call[0] === 'open').map(call => call[1]), ['design']);
	assert.equal(mock.calls.filter(call => call[0] === 'navigate').length, navigations, 'not back to Usage');
});

test('closing a page whose covered session is gone starts a new chat; closing over a new draft returns to the chat route', async () => {
	await mount();
	await show(USAGE_ROUTE);
	mock.control.rows = mock.control.rows.filter(item => item.id !== 'design'); await refresh();
	await click($(`.sf-footer [data-route="${USAGE_ROUTE}"]`)); await tick();
	assert.equal(mock.calls.some(call => call[0] === 'open'), false);
	assert.equal(mock.calls.filter(call => call[0] === 'new').length, 1);
	await show(null);
	await act(async () => mock.host.state.focusedStoredSessionId.set(null)); await tick();
	await show(USAGE_ROUTE);
	await click($(`.sf-footer [data-route="${USAGE_ROUTE}"]`));
	assert.deepEqual(mock.calls.filter(call => call[0] === 'navigate').at(-1), ['navigate', '/']);
	assert.equal(mock.calls.filter(call => call[0] === 'new').length, 1, 'the draft that was shown is kept');
});
