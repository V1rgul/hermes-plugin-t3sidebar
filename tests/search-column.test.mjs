import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import plugin from '../desktop/plugin.js';

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div><div id="column"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has no popovers.
HTMLElement.prototype.showPopover = () => {};
const { createRoot } = await import('react-dom/client');
const h = React.createElement;
const roots = [];
const tick = async (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const field = () => $('aside.sf input[type=search]');
async function type(value) {
	await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field(), value); field().dispatchEvent(new Event('input', { bubbles: true })); });
	await tick();
}
// Returns whether the plugin claimed the key: Desktop stops a running turn on an Escape nobody claimed.
async function key(node, name) {
	const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
	await act(async () => { node.dispatchEvent(event); });
	await tick();
	return event.defaultPrevented;
}

// Records registrations and disposals the way Desktop's registry sees them: the column is on screen while registered.
function registry() {
	const live = new Map();
	const register = mock.ctx.register;
	mock.ctx.register = contribution => { register(contribution); live.set(contribution.id, contribution); return () => live.delete(contribution.id); };
	return { live, restore: () => { mock.ctx.register = register; } };
}
async function mountPane(id, contribution, container) {
	const root = createRoot($(container));
	roots.push(root);
	await act(async () => root.render(h(QueryClientProvider, { client: mock.queryClient }, h(contribution.render))));
	await tick();
}
async function setup() {
	const panes = registry();
	plugin.register(mock.ctx);
	await mountPane('sidebar', panes.live.get('sidebar'), '#app');
	return panes;
}

const line = (text, extra = {}) => ({ message_id: extra.message_id ?? text, role: 'assistant', timestamp: Date.now() / 1000 - 60, quality: 3, text, lead: false, tail: false, open: {}, ...extra });
const result = (id, excerpts, extra = {}) => ({ id, root: id, title: id, cwd: '/projects/hermes-t3sidebar', archived: false, hits: excerpts.length, excerpts, ...extra });
// jsdom has no PointerEvent; React reads pointer events from any mouse event of that type.
async function pointer(type, node, init = {}) {
  await act(async () => { node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init })); });
}

afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	mock.control.disposers?.forEach(fn => fn());
	mock.reset();
});

test('the column opens at the third letter, closes below it, and docks right of the sidebar', async () => {
	const panes = await setup();
	try {
		await type('ch');
		assert.equal(panes.live.has('search-column'), false, 'two letters search nothing');
		await type('che');
		const column = panes.live.get('search-column');
		assert.ok(column, 'the third letter opens it');
		assert.deepEqual(column.data.dock, { pane: 'hermes-t3sidebar:sidebar', pos: 'right' });
		assert.equal(column.data.placement, 'left');
		await type('ch');
		assert.equal(panes.live.has('search-column'), false, 'deleting the third letter closes it');
		await type('a b');
		assert.equal(panes.live.has('search-column'), false, 'three characters without a three-letter word search nothing');
	} finally { panes.restore(); }
});

test('a first Escape closes the column and keeps the query, the second clears it; the field × clears and closes', async () => {
	const panes = await setup();
	try {
		field().focus();
		await type('checkout');
		assert.equal(await key(field(), 'Escape'), true);
		assert.equal(panes.live.has('search-column'), false);
		assert.equal(field().value, 'checkout', 'the first Escape keeps the query and its filtered list');
		assert.equal(await key(field(), 'Escape'), true, 'the second one leaves the field, so it must not reach the chat either');
		assert.equal(field().value, '', 'the second Escape clears as before');
		assert.equal(document.activeElement === field(), false);
		await type('checkout');
		assert.ok(panes.live.has('search-column'));
		await act(async () => { all('button').find(node => node.getAttribute('aria-label') === 'Clear search').click(); });
		await tick();
		assert.equal(field().value, '');
		assert.equal(document.activeElement === field(), true, 'the field × keeps focus in the field');
		assert.equal(panes.live.has('search-column'), false, 'the field × clears and closes without reopening on its own focus');
	} finally { panes.restore(); }
});

test('the column × keeps the query; focus or the next keystroke reopens it', async () => {
	const panes = await setup();
	try {
		await type('checkout');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await act(async () => { all('button').find(node => node.getAttribute('aria-label') === 'Close message search').click(); });
		await tick();
		assert.equal(panes.live.has('search-column'), false);
		assert.equal(field().value, 'checkout');
		field().blur();
		await act(async () => { field().focus(); });
		await tick();
		assert.ok(panes.live.has('search-column'), 'focusing a searchable query reopens it');
		await key(field(), 'Escape');
		await type('checkouts');
		assert.ok(panes.live.has('search-column'), 'so does the next keystroke');
	} finally { panes.restore(); }
});

test('a typed word alone, inside a longer word or a path, and a near spelling are highlighted apart', async () => {
	mock.control.search = query => query === 'tokn rotate' ? {
		expansions: { tokn: ['token'] },
		results: [result('design', [line('Rotate the token, rotated in /rotate/keys.rotate')], { title: 'Sidebar layout' })]
	} : {};
	const panes = await setup();
	try {
		await type('tokn rotate');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		assert.deepEqual(all('.sf-col-text mark').map(mark => [mark.textContent, mark.dataset.match]), [['Rotate', 'word'], ['token', 'near'], ['rotate', 'part'], ['rotate', 'part'], ['rotate', 'part']]);
	} finally { panes.restore(); }
});

test('an accented spelling of the typed word is highlighted as the word itself', async () => {
	mock.control.search = query => query === 'ecran' ? { expansions: { ecran: ['écran', 'écrin'] }, results: [result('design', [line('Écran, écrans, écrin')])] } : {};
	const panes = await setup();
	try {
		await type('ecran');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		assert.deepEqual(all('.sf-col-text mark').map(mark => [mark.textContent, mark.dataset.match]), [['Écran', 'word'], ['écran', 'part'], ['écrin', 'near']]);
	} finally { panes.restore(); }
});

test('an accented typed word stays exact whatever the word order, and a query with separate accents is sent composed', async () => {
	const asked = [];
	mock.control.search = query => { asked.push(query); return /cote/.test(query) ? { expansions: { cote: ['côté'], code: ['côté'] }, results: [result('design', [line('côté code')])] } : {}; };
	const panes = await setup();
	try {
		await type('cote code');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		assert.deepEqual(all('.sf-col-text mark').map(mark => [mark.textContent, mark.dataset.match]), [['côté', 'word'], ['code', 'word']]);
		await type('e\u0301te\u0301'); await tick(200);
		assert.equal(asked.at(-1), 'été');
	} finally { panes.restore(); }
});

test('a line is centred again when near spellings move its first highlight', async t => {
	// jsdom has no layout: ten pixels per character, as the marks and lines would be laid out.
	const before = node => { let count = 0; for (let at = node; at && !at.matches('.sf-col-text > span'); at = at.parentElement) for (let prev = at.previousSibling; prev; prev = prev.previousSibling) count += prev.textContent.length; return count; };
	const { getBoundingClientRect } = HTMLElement.prototype;
	HTMLElement.prototype.getBoundingClientRect = function () { return this.closest('.sf-col-text') ? { left: before(this) * 10, width: this.textContent.length * 10 } : getBoundingClientRect.call(this); };
	Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 200; } });
	t.after(() => { HTMLElement.prototype.getBoundingClientRect = getBoundingClientRect; delete HTMLElement.prototype.clientWidth; });
	let expansions = {}, extra = 0;
	mock.control.search = query => query === 'tokn' ? { expansions, results: [result('design', Array.from({ length: 1 + extra }, (_, i) => line('a token, once typed as tokn', { message_id: i })))] } : {};
	const panes = await setup();
	try {
		await type('tokn');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		const shift = () => $('.sf-col-text > span').style.transform;
		assert.equal(shift(), 'translateX(-150px)');
		expansions = { tokn: ['token'] }; extra = 5;
		await act(async () => { await mock.queryClient.invalidateQueries(); }); await tick();
		assert.equal($('.sf-col-text mark').textContent, 'token');
		assert.equal(shift(), 'translateX(55px)');
		await act(async () => $('.sf-col-more').click());
		assert.deepEqual(all('.sf-col-text > span').map(text => text.style.transform), Array(6).fill('translateX(55px)'), 'a line built by unfolding is centred too');
	} finally { panes.restore(); }
});

test('excerpt lines render Markdown on one line and highlight the rendered text', async () => {
	mock.control.search = () => ({ results: [result('design', [
		line('**bold needle** then `code` and [Kibana view](https://kibana.example/app?_g=(time:(from:now)))\n\n- item\n| cell | needle |\n|---|---|', { message_id: 1 }),
		line('Kibana dash](https://kibana.example/a) needle', { message_id: 2, lead: true }),
		line('see [docs](https://needle.example/guide) now', { message_id: 3 }),
		line('still bold** then needle', { message_id: 4, lead: true, open: { bold: true } }),
		line('**x** needle', { message_id: 5, lead: true, open: { bold: true } }),
		line('needle in (https://here.test/path). and *.js/*.ts globs', { message_id: 6 })
	])] });
	const panes = await setup();
	try {
		await type('needle');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick();
		await act(async () => $('.sf-col-more').click());
		const texts = all('.sf-col-text');
		const first = texts[0];
		assert.equal(first.querySelector('strong').textContent, 'bold needle');
		assert.equal(first.querySelector('strong mark').textContent, 'needle', 'a match inside bold is still highlighted');
		assert.equal(first.querySelector('code').textContent, 'code');
		assert.equal(first.querySelector('.sf-col-link').textContent, 'Kibana view', 'an address with balanced parentheses ends at its own closing one');
		assert.equal(first.querySelectorAll('.sf-col-br').length, 2, 'a blank line between paragraphs is one break, and the table rule disappears');
		assert.equal(first.querySelectorAll('.sf-col-sep').length, 1);
		assert.match(first.textContent, /^bold needle then code and Kibana view• itemcellneedle$/);
		assert.equal(texts.some(text => /\*\*|`|\]\(/.test(text.textContent)), false, 'no Markdown marker is left on a line');
		assert.equal(texts[1].querySelector('.sf-col-link').textContent, 'Kibana dash', 'a window starting inside link text still renders the link');
		assert.equal(texts[2].querySelector('.sf-col-link').textContent, 'https://needle.example/guide', 'a match only in the address shows the address');
		assert.equal(all('.sf-col-text a').length, 0, 'links on a card are not clickable: the card opens the session');
		assert.equal(texts[3].querySelector('strong').textContent, 'still bold', 'a bold span open before the window is carried in');
		assert.equal(texts[4].querySelector('strong').textContent, 'x', 'a carried span is ignored when the line does not close it');
		assert.equal(texts[5].querySelector('.sf-col-link').textContent, 'https://here.test/path', 'sentence punctuation and an unmatched parenthesis stay outside the address');
		assert.match(texts[5].textContent, /\*\.js\/\*\.ts globs$/, 'a star before punctuation stays literal');
		assert.equal(texts[5].querySelector('em'), null);
		assert.equal(all('.sf-col-when').length, 0, 'lines carry no age of their own');
	} finally { panes.restore(); }
});

test('message hits follow live lineage status and the shared token preference even outside the filtered shelves', async () => {
  const tip = mock.control.rows.find(row => row.id === 'tip');
  Object.assign(tip.project, { name: 'Runtime', icon: 'tools', color: '#123456' });
  mock.control.search = () => ({ results: [
    { ...result('old', [line('needle', { message_id: 1, role: 'user' }), line('a needle', { message_id: 2 })]), root: 'earlier', title: 'Stale title' },
    ...['approval', 'readme', 'snoozed'].map(id => result(id, [line('needle', { message_id: id })])),
    result('archived', [line('needle', { message_id: 'archived' })], { archived: true })
  ] });
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    const first = () => $('.sf-col-item');
    assert.equal(all('#app .sf-row[data-session-id]').length, 0);
    assert.equal(first().tagName, 'BUTTON');
    assert.equal(all('.sf-col-item button, .sf-col-item .sf-hover').length, 0, 'actions sit beside the result button, never inside it');
    assert.equal(first().querySelector('.sf-card-meta .sf-project-name').textContent, 'Runtime');
    assert.equal(first().querySelector('.sf-project-icon').style.color, 'rgb(18, 52, 86)');
    assert.equal(first().querySelector('.sf-project-icon [data-codicon]').dataset.codicon, 'tools');
    assert.equal(first().querySelector('.sf-provider svg').dataset.providerMark, 'openai-codex');
    assert.equal(first().querySelector('.sf-token').textContent, '2K');
    assert.equal(first().querySelector('.sf-row-title').textContent, 'Runtime classification');
    assert.deepEqual(all('.sf-col-item .sf-time').slice(0, 4).map(el => el.textContent), ['Working', 'Input', 'Done', '1h']);
    assert.equal(all('.sf-col-item .sf-pin').length, 1);
    assert.deepEqual([...first().querySelectorAll('.sf-col-text')].map(el => el.textContent), ['needle', 'a needle']);
    assert.equal(all('.sf-col-card').length, 5);
    assert.equal(all('.sf-col-card[data-dimmed], .sf-col-card[data-unread]').length, 0, 'a read, snoozed or archived session keeps the primary title in results');
    assert.equal(all('.sf-col-more').length, 0);
    await act(async () => {
      mock.control.live.find(row => row.session_key === 'old').status = 'waiting';
      await mock.queryClient.invalidateQueries({ predicate: query => query.queryKey[4] === 'runtime' });
      mock.queryClient.setQueryData(['hermes-t3sidebar-preferences', 'show-tokens'], false);
    });
    await tick();
    assert.equal(first().querySelector('.sf-status').dataset.status, 'input');
    assert.equal(all('.sf-col-item .sf-token').length, 0);
    assert.equal(all('.sf-col-item .sf-provider').length, 5);
  } finally { panes.restore(); }
});

test('unloaded results use the stored card and its activity, not the matching message time or a folder guess', async () => {
  const now = Date.now() / 1000;
  mock.control.search = () => ({ results: [
    { ...result('remote', [line('needle', { timestamp: now - 90000 })], { title: 'History', last_active: now - 3900, project: { name: 'Tools', icon: 'gear' }, provider: 'anthropic', input_tokens: 12000, output_tokens: 2000 }), root: 'earlier', cwd: undefined },
    { ...result('unknown', [line('needle', { role: 'user' })], { cwd: '/nonproject/path' }), title: undefined }
  ] });
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    assert.deepEqual(all('.sf-col-item .sf-project-name').map(el => el.textContent), ['Tools', 'Project unavailable']);
    assert.deepEqual(all('.sf-col-item .sf-provider').map(el => el.getAttribute('aria-label')), ['Provider: anthropic']);
    assert.deepEqual(all('.sf-col-item .sf-token').map(el => el.textContent), ['14K', '—']);
    assert.deepEqual(all('.sf-col-item .sf-age').map(el => el.textContent), ['1h', '—']);
    assert.deepEqual(all('.sf-col-item .sf-row-title').map(el => el.textContent), ['History', 'Untitled session']);
    assert.equal(all('.sf-col-more').length, 0);
  } finally { panes.restore(); }
});

test('five lines show folded; the toggle unfolds the whole list to fifteen rows, resets on a new query and never opens the session', async () => {
  mock.control.search = query => ({ results: [
    result('one', Array.from({ length: 18 }, (_, i) => line(`${query} ${i}`, { message_id: i, role: i ? 'assistant' : 'user' }))),
    result('two', Array.from({ length: 3 }, (_, i) => line(`${query} ${i}`, { message_id: 100 + i })))
  ] });
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    const toggle = () => $('.sf-col-more'), list = () => $('.sf-col-lines');
    const opened = () => mock.calls.filter(call => call[0] === 'open').map(call => call[1]);
    assert.equal(all('.sf-col-more').length, 1, 'three lines have nothing to unfold');
    assert.equal(list().style.getPropertyValue('--rows'), '5');
    const lines = () => list().querySelectorAll('.sf-col-line').length;
    assert.equal(lines(), 5, 'the thirteen others are not built until asked for');
    assert.equal(all('.sf-col-card button button').length, 0);
    assert.equal(toggle().getAttribute('aria-expanded'), 'false');
    assert.equal(toggle().getAttribute('aria-controls'), list().id);
    assert.match(toggle().textContent, /\+13 more$/);
    assert.deepEqual(all('.sf-col-who').slice(0, 2).map(el => [el.getAttribute('aria-label'), el.querySelector('svg').dataset.icon]), [['You', 'User'], ['Agent', 'Bot']]);
    await act(async () => toggle().click());
    assert.equal(list().style.getPropertyValue('--rows'), '15');
    assert.equal(lines(), 18);
    assert.equal(list().dataset.open, 'true');
    assert.match(toggle().textContent, /Show fewer$/);
    assert.deepEqual(opened(), [], 'the toggle is not the result button');
    await act(async () => toggle().click());
    assert.equal(list().style.getPropertyValue('--rows'), '5');
    assert.equal(lines(), 18, 'folding animates over lines that are still there');
    await act(async () => toggle().click());
    await type('other');
    await tick(200);
    await tick();
    assert.equal($('.sf-col-text mark').textContent, 'other');
    assert.equal(list().style.getPropertyValue('--rows'), '5', 'a new query folds every result again');
    await act(async () => all('.sf-col-text mark')[3].click());
    assert.deepEqual(opened(), ['one'], 'any line opens its session');
    assert.equal(await key(toggle(), 'Escape'), true);
    assert.equal(panes.live.has('search-column'), false);
  } finally { panes.restore(); }
});

test('a result offers the sidebar card actions on hover and its session menu on right-click', async () => {
  // The search reads archive state from the same store the archive action writes.
  const archivedNow = id => mock.control.rows.find(row => row.id === id)?.archived === true;
  mock.control.search = () => ({ results: [result('design', [line('needle')], { title: 'Sidebar layout', archived: archivedNow('design') }), result('archived', [line('needle again')], { archived: true })] });
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    const [live, archived] = all('.sf-col-card');
    assert.deepEqual([...live.querySelectorAll('.sf-hover [aria-label]')].map(el => el.getAttribute('aria-label')), ['Snooze session', 'Archive session']);
    assert.deepEqual([...archived.querySelectorAll('.sf-hover [aria-label]')].map(el => el.getAttribute('aria-label')), ['Unarchive session']);
    await act(async () => { live.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    await tick();
    assert.ok(all('[aria-label="Session actions"]').length, 'right-click opens the session menu');
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    const group = () => all('.sf-col-card').map(card => [card.querySelector('.sf-row-title').textContent, !!($('.sf-col-group') && $('.sf-col-group').compareDocumentPosition(card) & window.Node.DOCUMENT_POSITION_FOLLOWING)]);
    assert.deepEqual(group(), [['Sidebar layout', false], ['SDK inventory', true]]);
    await act(async () => live.querySelector('[aria-label="Archive session"]').click());
    await tick(50); await tick();
    assert.deepEqual(group(), [['Sidebar layout', true], ['SDK inventory', true]], 'an archived result moves under the heading');
    await act(async () => $('.sf-col-card [aria-label="Unarchive session"]').click());
    await tick(50); await tick();
    assert.deepEqual(group(), [['Sidebar layout', false], ['SDK inventory', true]], 'and back when unarchived');
  } finally { panes.restore(); }
});

test('a long hover shows the whole passage, follows the pointer from line to line and closes away from lines or outside', async t => {
  mock.control.search = () => ({ results: [result('design', [line('first needle', { message_id: 1 }), line('second needle', { message_id: 2 }), line('third needle', { message_id: 3 })])] });
  mock.control.excerpt = id => ({ text: `wide **needle** passage ${id}`, lead: false, tail: false, open: {} });
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const lines = all('.sf-col-line'), tip = () => $('[role=tooltip]');
    // Fetches resolve through promises and React Query's zero-delay timers, so each step lets both run.
    const advance = async ms => { await act(async () => { t.mock.timers.tick(ms); }); for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); t.mock.timers.tick(0); }); };
    await pointer('pointermove', lines[0]);
    await advance(599);
    assert.equal(tip(), null, 'a short pass shows nothing');
    await advance(1);
    assert.match(tip().textContent, /wide needle passage 1/, 'the wider passage replaces the line once fetched');
    assert.equal(tip().querySelector('strong mark').textContent, 'needle');
    assert.match(tip().textContent, /Agent · /);
    const fetched = () => mock.calls.filter(call => call[0] === 'rest' && call[1].startsWith('/search/excerpt?')).map(call => new URLSearchParams(call[1].split('?')[1]).get('message_id'));
    assert.deepEqual([...new Set(fetched())].sort(), ['1', '2'], 'the next line is fetched ahead');
    await pointer('pointermove', lines[1]);
    assert.match(tip().textContent, /passage 2|second needle/, 'once open, another line shows at once');
    await pointer('pointermove', $('.sf-col-card .sf-row-title'));
    await advance(499);
    assert.ok(tip() && !tip().hasAttribute('data-closing'), 'a short trip off the lines keeps it');
    await pointer('pointermove', lines[2]);
    await advance(600);
    assert.match(tip().textContent, /third needle|passage 3/, 'coming back to a line keeps it open on that line');
    await pointer('pointerout', $('.sf-col-body'), { relatedTarget: document.body });
    assert.ok(tip().hasAttribute('data-closing'), 'leaving the column closes at once');
    await advance(120);
    assert.equal(tip(), null);
    await pointer('pointermove', lines[0]);
    await advance(600);
    await pointer('pointermove', $('.sf-col-head'));
    await advance(499);
    assert.ok(tip() && !tip().hasAttribute('data-closing'), 'the header counts as away from the lines, not out of the column');
    await advance(1);
    assert.ok(tip().hasAttribute('data-closing'), 'half a second away from every line closes it');
    await advance(120);
    const counts = () => fetched().reduce((map, id) => ({ ...map, [id]: (map[id] ?? 0) + 1 }), {});
    assert.deepEqual(counts(), { 1: 1, 2: 1, 3: 1 }, 'each passage is fetched once and cached');
  } finally { t.mock.timers.reset(); panes.restore(); }
});

test('a passage answering after the query changed is neither fetched with the new words nor shown', async t => {
  mock.control.search = query => ({ results: [result('design', [line(`first ${query}`, { message_id: 1 }), line(`second ${query}`, { message_id: 2 })])] });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  mock.control.excerpt = async (id, q) => { if (q === 'needle') await gate; return { text: `wide ${q} ${id}`, lead: false, tail: false, open: {} }; };
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await pointer('pointermove', all('.sf-col-line')[0]);
    await act(async () => { t.mock.timers.tick(600); });
    assert.match($('[role=tooltip]').textContent, /first needle/, 'the line itself shows while its passage loads');
    assert.equal(all('.sf-col-line')[0].getAttribute('aria-describedby'), $('[role=tooltip]').id);
    t.mock.timers.reset();
    await type('other');
    await tick(200); await tick();
    assert.equal($('[role=tooltip]'), null, 'a new query hides the passage at once');
    await act(async () => { release(); });
    await tick();
    assert.equal($('[role=tooltip]'), null);
    const asked = mock.calls.filter(call => call[0] === 'rest' && call[1].startsWith('/search/excerpt?')).map(call => new URLSearchParams(call[1].split('?')[1]).get('q'));
    assert.deepEqual([...new Set(asked)], ['needle'], 'nothing is fetched with the new words before a line is hovered');
    assert.equal(all('[aria-describedby]').length, 0);
  } finally { t.mock.timers.reset(); panes.restore(); }
});

test('Escape handled inside a session menu leaves the column open', async () => {
  mock.control.search = () => ({ results: [result('design', [line('needle')])] });
  const panes = await setup();
  try {
    await type('needle');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    await act(async () => { $('.sf-col-card').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    await tick();
    const menuButton = $('[aria-label="Session actions"] button');
    assert.ok(menuButton && !$('.sf-col').contains(menuButton), 'the menu renders outside the column');
    await key(menuButton, 'Escape');
    assert.ok(panes.live.has('search-column'), 'an Escape from the menu is not the column\'s');
  } finally { panes.restore(); }
});

test('a column switching profile before the sidebar cannot borrow a matching ID from the previous profile', async () => {
  const profile = mock.host.state.profile;
  mock.control.search = () => ({ results: [result('approval', [line('needle', { role: 'user' })], { title: 'Other profile', project: { name: 'Other project' } })] });
  const panes = await setup();
  try {
    await type('needle');
    // Mount the second pane with the new profile while the first is still subscribed to the old one.
    mock.host.state.profile = mock.atom('other');
    await mountPane('search-column', panes.live.get('search-column'), '#column');
    await tick();
    assert.equal($('.sf-col-item .sf-row-title').textContent, 'Other profile');
    assert.equal($('.sf-col-item .sf-project-name').textContent, 'Other project');
    assert.equal(all('.sf-col-item .sf-status').length, 0);
    assert.equal(all('.sf-col-card .sf-hover').length, 0, 'nor act through the previous profile\'s sidebar');
  } finally { mock.host.state.profile = profile; panes.restore(); }
});

test('results list active sessions, then archived ones under their heading, highlight typo corrections and open on click', async () => {
	mock.control.search = query => query === 'elastik' ? {
		expansions: { elastik: ['elastic'] },
		results: [
			result('design', [line('Rotate the elastic token', { role: 'user', quality: 0.5 })], { title: 'Sidebar layout' }),
			result('archived', [line('The elastic template', { quality: 0.5 })], { title: 'SDK inventory', archived: true, cwd: '/projects/docs' })
		]
	} : {};
	const panes = await setup();
	try {
		await type('elastik');
		await mountPane('search-column', panes.live.get('search-column'), '#column');
		await tick(200);
		const items = all('.sf-col-item');
		assert.deepEqual(items.map(item => item.querySelector('.sf-row-title').textContent), ['Sidebar layout', 'SDK inventory']);
		assert.equal($('.sf-col-group').textContent, 'Archived 1');
		assert.ok($('.sf-col-group').compareDocumentPosition(items[1]) & window.Node.DOCUMENT_POSITION_FOLLOWING, 'the archived result sits under its heading');
		assert.deepEqual(all('.sf-col-text mark').map(mark => [mark.textContent, mark.dataset.match]), [['elastic', 'near'], ['elastic', 'near']], 'the corrected word is highlighted as a near spelling');
		assert.equal(all('.sf-col-text mark')[0].title, 'Near spelling of “elastik”');
		assert.equal(items[0].getAttribute('aria-current'), 'page', 'the open session is marked');
		items[0].focus();
		await key(items[0], 'ArrowDown');
		assert.equal(document.activeElement === items[1], true, '↓ moves to the next result');
		await key(items[1], 'Home');
		assert.equal(document.activeElement === items[0], true);
		await act(async () => { items[1].click(); });
		await tick(50);
		assert.ok(mock.calls.some(call => call[0] === 'open' && call[1] === 'archived'), 'a click opens that session');
		assert.ok(panes.live.has('search-column'), 'and leaves the column open');
		assert.equal(await key(items[1], 'Escape'), true);
		assert.equal(panes.live.has('search-column'), false, 'Escape inside the column closes it');
	} finally { panes.restore(); }
});
