import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import * as mock from './sdk.mock.mjs';
import { createController, captureScope, scopeKey, HermesT3Sidebar, PROJECT_ICON_GROUPS, PROJECT_PALETTE } from '../desktop/plugin.js';

const approved = JSON.parse(readFileSync(new URL('./fixtures/project-appearance.json', import.meta.url), 'utf8'));
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, KeyboardEvent: dom.window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
let controller, root, client;
const tick = async () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const dialog = () => document.querySelector('[aria-label="Project actions"]');
const button = (label, parent = document) => [...parent.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === label || node.textContent === label);
const click = async node => { assert.ok(node); await act(async () => node.click()); await tick(); };
const rpcCalls = () => mock.calls.filter(call => call[0] === 'requestProfile');
function fixture() {
  client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  controller = createController(mock.ctx, client);
  const scope = captureScope(), project = structuredClone(mock.control.rows.find(row => row.id === 'design').project);
  const key = [...scopeKey(scope), 'sessions'];
  client.setQueryData(key, { sessions: structuredClone(mock.control.rows) });
  return { scope, project, key };
}
afterEach(async () => {
  if (root) { await act(async () => root.unmount()); root = null; }
  controller?.dispose(); controller = null; client?.clear(); client = null; mock.reset();
});

test('native project edits are routed and read back before publishing to every matching card', async () => {
  const { scope, project, key } = fixture();
  for (const patch of [{ name: '  Renamed workspace  ' }, { color: mock.PROFILE_SWATCHES[2] }, { icon: 'rocket' }, { color: null }, { icon: null }]) {
    const start = mock.calls.length;
    const saved = await controller.updateProject(scope, project, patch);
    const calls = mock.calls.slice(start).filter(call => call[0] === 'requestProfile');
    assert.deepEqual(calls.map(call => call[2]), ['projects.list', 'projects.update', 'projects.get']);
    assert.ok(calls.every(call => call[1].connectionId === scope.connectionId && call[1].profile === scope.profile));
    const [field] = Object.keys(patch), expected = field === 'name' ? patch.name.trim() : patch[field];
    assert.equal(saved[field], expected);
    assert.equal(calls[1][3][field], expected ?? '');
    for (const row of client.getQueryData(key).sessions) assert.equal(row.project[field], row.project.id === project.id ? expected : mock.control.rows.find(item => item.id === row.id).project[field]);
  }
});

test('dropped writes and wrong identity/folder readbacks never publish unverified project data', async () => {
  const { scope, project, key } = fixture();
  const before = client.getQueryData(key);
  mock.control.dropProjectWrite = true;
  await assert.rejects(controller.updateProject(scope, project, { icon: 'rocket' }), /did not confirm/);
  assert.equal(client.getQueryData(key), before);
  mock.control.dropProjectWrite = false;
  for (const override of [{ id: 'wrong' }, { folders: [{ path: '/other' }] }]) {
    mock.control.projectReadback = { ...mock.control.projectCatalog.find(item => item.id === project.id), ...override, icon: 'rocket' };
    await assert.rejects(controller.updateProject(scope, project, { icon: 'rocket' }), /did not confirm/);
    assert.equal(client.getQueryData(key), before);
  }
});

test('verified existing-project appearance updates patch all scoped caches without evicting or invalidating history', async () => {
  const { scope, project } = fixture(), prefix = scopeKey(scope);
  const target = structuredClone(mock.control.rows.find(row => row.id === 'design'));
  const unrelated = structuredClone(mock.control.rows.find(row => row.id === 'readme'));
  const keys = [['expanded'], ['page', 500], ['archives'], ['archive-page', 100], ['runtime']];
  for (const suffix of keys) client.setQueryData([...prefix, ...suffix], { sessions: [target, unrelated], has_more: false });
  const metadataKey = [...prefix, 'metadata']; client.setQueryData(metadataKey, { version: 1, sessions: {} });
  const choicesKey = [...prefix, 'projects']; client.setQueryData(choicesKey, { projects: [{ id: `${project.id}:${project.cwd}`, projectId: project.id, path: project.cwd, name: project.name }] });
  const foreignKey = ['hermes-t3sidebar', 'foreign', scope.profile, scope.epoch, 'page', 500];
  client.setQueryData(foreignKey, { sessions: [target] }); const foreign = client.getQueryData(foreignKey);
  const originalOthers = keys.map(suffix => client.getQueryData([...prefix, ...suffix]).sessions[1]);
  await controller.updateProject(scope, project, { icon: 'rocket' });
  for (const [index, suffix] of keys.entries()) {
    const key = [...prefix, ...suffix], data = client.getQueryData(key);
    assert.ok(data, `${suffix} must not be evicted`);
    assert.equal(data.sessions[0].project.icon, 'rocket');
    assert.equal(data.sessions[1], originalOthers[index]);
    assert.equal(client.getQueryState(key).isInvalidated, false, `${suffix} does not need a full refresh`);
  }
  assert.equal(client.getQueryState(metadataKey).isInvalidated, false);
  assert.equal(client.getQueryData(choicesKey).projects[0].icon, 'rocket');
  assert.equal(client.getQueryState(choicesKey).isInvalidated, true, 'only the project catalog needs reconciliation');
  assert.equal(client.getQueryData(foreignKey), foreign);
  assert.equal(mock.calls.some(call => call[0] === 'rest'), false);
});

test('project validation failures leave history fresh while adoption and ambiguous writes retain broad reconciliation', async () => {
  const { scope, project } = fixture(), pageKey = [...scopeKey(scope), 'page', 500], runtimeKey = [...scopeKey(scope), 'runtime'];
  client.setQueryData(pageKey, { sessions: [] }); client.setQueryData(runtimeKey, { sessions: [] });
  mock.control.projectCatalog = [];
  await assert.rejects(controller.updateProject(scope, project, { icon: 'rocket' }), /changed or was removed/);
  assert.ok(client.getQueryData(pageKey)); assert.equal(client.getQueryState(runtimeKey).isInvalidated, false);
  await controller.updateProject(scope, { id: '/new-automatic', cwd: '/new-automatic', name: 'Automatic' }, { icon: 'rocket' });
  assert.equal(client.getQueryData(pageKey), undefined); assert.equal(client.getQueryState(runtimeKey).isInvalidated, true);
  client.setQueryData(pageKey, { sessions: [] }); client.setQueryData(runtimeKey, { sessions: [] });
  const adopted = mock.control.projectCatalog.at(-1);
  mock.control.projectLostReply = true;
  await assert.rejects(controller.updateProject(scope, { ...adopted, cwd: '/new-automatic' }, { color: '#123456' }), /reply lost/);
  assert.equal(client.getQueryData(pageKey), undefined); assert.equal(client.getQueryState(runtimeKey).isInvalidated, true);
});

for (const outcome of ['confirmed', 'validation failure', 'scope change']) {
  test(`project ${outcome} does not strand an interrupted first history expansion`, { timeout: 60000 }, async () => {
    const { scope, project, key } = fixture(), before = client.getQueryData(key);
    controller.dispose();
    let release, reached, reads = 0;
    const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { reached = resolve; });
    controller = createController({ ...mock.ctx, rest: async (path, options) => {
      if (!path.startsWith('/sessions?offset=500')) return mock.ctx.rest(path, options);
      const current = mock.control.rows.find(row => row.id === 'design').project;
      const value = { profile: scope.profile, sessions: [{ id: 'older', project: { ...current } }], has_more: false };
      if (++reads === 1) { reached(); await gate; }
      return value;
    } }, client);
    const expandedKey = [...scopeKey(scope), 'expanded'];
    const observer = new QueryObserver(client, { queryKey: expandedKey, retry: false, staleTime: Infinity,
      queryFn: () => controller.expanded(scope, 1) });
    let settled;
    const refreshed = new Promise(resolve => { settled = resolve; });
    const unsubscribe = observer.subscribe(result => { if (result.data) settled(result.data); });
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Expansion did not make progress')), 30000); });
    try {
      await Promise.race([started, deadline]);
      if (outcome === 'validation failure') mock.control.projectCatalog = [];
      if (outcome === 'scope change') mock.control.afterProjectWrite = () => mock.switchScope();
      const saving = controller.updateProject(scope, project, { icon: 'rocket' });
      if (outcome === 'confirmed') await saving;
      else await assert.rejects(saving, /changed or was removed|Source\/profile changed/);
      release();
      if (outcome === 'scope change') {
        await tick(); assert.equal(reads, 1); assert.equal(client.getQueryData(expandedKey), undefined);
      } else {
        const data = await Promise.race([refreshed, deadline]);
        assert.equal(reads, 2); assert.ok(data.sessions.length > 0); assert.equal(data.has_more, false);
        assert.equal(data.sessions[0].project.icon, outcome === 'confirmed' ? 'rocket' : project.icon);
        assert.equal(client.getQueryState(key).isInvalidated, false, 'settled history stays fresh');
        if (outcome === 'validation failure') assert.equal(client.getQueryData(key), before);
      }
    } finally { clearTimeout(timer); release(); unsubscribe(); }
  });
}

test('removed, archived and moved native projects are rejected before writing', async () => {
  const { scope, project } = fixture();
  const record = mock.control.projectCatalog.find(item => item.id === project.id);
  for (const change of [() => { record.archived = true; }, () => { record.archived = false; record.folders = [{ path: '/moved' }]; }, () => { mock.control.projectCatalog = []; }]) {
    change();
    await assert.rejects(controller.updateProject(scope, project, { name: 'Wrong target' }), /changed or was removed/);
  }
  assert.ok(!rpcCalls().some(call => ['projects.update', 'projects.create'].includes(call[2])));
});

test('auto projects adopt once without selecting a workspace and retry lost replies without duplicates', async () => {
  const { scope } = fixture();
  const project = { id: '/automatic', cwd: '/automatic', name: 'Auto', icon: 'tools', color: mock.PROFILE_SWATCHES[1] };
  mock.control.projectLostReply = true;
  await assert.rejects(controller.updateProject(scope, project, { name: 'Adopted' }), /reply lost/);
  const saved = await controller.updateProject(scope, project, { icon: 'rocket' });
  assert.equal(saved.name, 'Adopted'); assert.equal(saved.color, project.color); assert.equal(saved.icon, 'rocket');
  const creates = rpcCalls().filter(call => call[2] === 'projects.create');
  assert.equal(creates.length, 1); assert.equal(creates[0][3].use, false);
  assert.deepEqual(creates[0][3].folders, ['/automatic']);
  assert.equal(mock.control.projectCatalog.filter(item => item.folders.some(folder => folder.path === '/automatic')).length, 1);
});

test('source switch after a project write prevents foreign readback and cache publication', async () => {
  const { scope, project, key } = fixture(), before = client.getQueryData(key);
  mock.control.afterProjectWrite = () => mock.switchScope();
  await assert.rejects(controller.updateProject(scope, project, { color: mock.PROFILE_SWATCHES[4] }), /Source\/profile changed/);
  assert.ok(!rpcCalls().some(call => call[2] === 'projects.get'));
  assert.equal(client.getQueryData(key), before);
});

test('auto-project first clears store native nulls rather than update-only empty-string sentinels', async () => {
  const { scope } = fixture();
  for (const field of ['color', 'icon']) {
    const path = `/auto-clear-${field}`, project = { id: path, cwd: path, name: 'Auto', icon: 'tools', color: mock.PROFILE_SWATCHES[1] };
    const saved = await controller.updateProject(scope, project, { [field]: null });
    assert.equal(saved[field], null);
    const created = rpcCalls().filter(call => call[2] === 'projects.create').at(-1)[3];
    assert.equal(created[field], null);
    assert.equal(saved[field === 'icon' ? 'color' : 'icon'], project[field === 'icon' ? 'color' : 'icon']);
  }
});

test('rich history reads cannot start mid-save and publish stale first-load results after readback', async () => {
  const { scope, project } = fixture();
  controller.dispose();
  let release, reached;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { reached = resolve; });
  controller = createController(mock.ctx, client, { capture: captureScope, routes: () => mock.host.profileRoutes(), host: { ...mock.host,
    async requestProfile(route, method, params) {
      if (method === 'projects.update') { reached(); await gate; }
      return mock.host.requestProfile(route, method, params);
    }
  } });
  const saving = controller.updateProject(scope, project, { name: 'After save' });
  await started;
  const before = mock.calls.length;
  for (const method of ['list', 'archives', 'expanded']) {
    const key = [...scopeKey(scope), 'first-load', method];
    await assert.rejects(client.fetchQuery({ queryKey: key, retry: false, queryFn: () => controller[method](scope, 1) }), /Superseded session listing/);
    assert.equal(client.getQueryData(key), undefined);
  }
  assert.equal(mock.calls.length, before, 'no history snapshot is read while saving');
  release(); await saving;
  const saved = await controller.list(scope);
  assert.equal(saved.sessions.find(row => row.id === 'design').project.name, 'After save');
});

test('project rename validates blank names and Home is not materialized', async () => {
  const { scope, project } = fixture();
  await assert.rejects(controller.updateProject(scope, project, { name: '  ' }), /non-empty/);
  await assert.rejects(controller.updateProject(scope, { ...project, is_home: true }, { color: null }), /named project/);
  assert.equal(rpcCalls().length, 0);
});

test('Copy path copies the project root, checks clipboard failure and fences stale scope', async () => {
  const { scope, project } = fixture();
  await controller.copyProjectPath(scope, project);
  assert.deepEqual(mock.calls.at(-1), ['clipboard', project.cwd]);
  mock.control.clipboardError = true;
  await assert.rejects(controller.copyProjectPath(scope, project), /not copied/);
  mock.switchScope(); const count = mock.calls.length;
  await assert.rejects(controller.copyProjectPath(scope, project), /Source\/profile changed/);
  assert.equal(mock.calls.length, count);
});

test('Project menu shows its name and folder actions; resets and selectors persist native changes', async () => {
  await mountSidebar();
  const open = async () => { await click(button('Actions for Sidebar layout')); await click(button('Project')); assert.ok(dialog()); };
  await open();
  assert.equal(dialog().querySelector('.sf-menu-heading').textContent, 'hermes-t3sidebar');
  assert.equal(dialog().querySelector('.sf-menu-path').textContent, '/projects/hermes-t3sidebar');
  for (const [group, labels] of [
    ['Project icon', ['Default icon', ...PROJECT_ICON_GROUPS.flatMap(group => group.icons.map(icon => `Project icon: ${icon}`))]],
    ['Project color', ['No color', ...PROJECT_PALETTE.map(color => `Project color: ${color.name}`)]]
  ]) {
    const names = [...dialog().querySelectorAll(`[aria-label="${group}"] button`)].map(node => node.getAttribute('aria-label'));
    assert.deepEqual(names.sort(), labels.sort(), `${group} offers exactly one named button per choice`);
  }
  await click(button('Rename project', dialog()));
  const nameInput = dialog().querySelector('[aria-label="Project name"]');
  await act(async () => nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
  assert.ok(dialog()); assert.equal(dialog().querySelector('[aria-label="Project name"]'), nameInput);
  await click(button('Project icon: rocket', dialog()));
  assert.ok(dialog());
  assert.ok(document.querySelector('[data-session-id="design"] [data-codicon="rocket"]'));
  assert.equal(button('Project icon: rocket', dialog()).getAttribute('aria-pressed'), 'true');
  await click(button('Project color: Amber', dialog()));
  assert.equal(mock.control.rows.find(row => row.id === 'design').project.color, approved.colors[3].value);
  assert.equal(button('Project color: Amber', dialog()).getAttribute('aria-pressed'), 'true');
  await click(button('Project color: Amber', dialog()));
  assert.equal(mock.control.rows.find(row => row.id === 'design').project.color, null, 'the current color resets');
  await click(button('Project color: Amber', dialog())); await click(button('No color', dialog()));
  assert.equal(mock.control.rows.find(row => row.id === 'design').project.color, null);
  await click(button('Default icon', dialog()));
  assert.equal(mock.control.rows.find(row => row.id === 'design').project.icon, null);
  await click(button('Copy path', dialog()));
  assert.deepEqual(mock.calls.find(call => call[0] === 'clipboard'), ['clipboard', '/projects/hermes-t3sidebar']);
  assert.ok(button('Copied', dialog()), 'Copy answers with a check mark and keeps the menu open');
  await click(button('Filter for /projects/hermes-t3sidebar', dialog()));
  assert.ok(dialog());
  assert.equal(document.querySelector('[data-session-id="readme"]'), null);
  assert.equal(button('Filter for /projects/hermes-t3sidebar', dialog()), undefined);
  assert.equal(button('Clear filter', dialog()).getAttribute('aria-pressed'), 'true');
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))); await tick();
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))); await tick();
  assert.equal(dialog(), null);
  await open();
  await click(button('Clear filter', dialog()));
  assert.ok(document.querySelector('[data-session-id="readme"]'));
  assert.equal(button('Filter for /projects/hermes-t3sidebar', dialog()).getAttribute('aria-pressed'), 'false');
});

test('project rename starts from the project name current when Rename is chosen and keeps the typed text across polls', async () => {
  await mountSidebar();
  await context(document.querySelector('[data-session-id="design"]'));
  await click(button('Project'));
  assert.ok(dialog());
  const key = [...scopeKey(captureScope()), 'sessions'];
  const poll = async name => {
    await act(async () => mock.queryClient.setQueryData(key, previous => ({ ...previous,
      sessions: previous.sessions.map(row => row.id === 'design' ? { ...row, project: { ...row.project, name } } : row) })));
    await tick();
  };
  await poll('Renamed project');
  await click(button('Rename project', dialog()));
  const field = () => dialog().querySelector('input[aria-label="Project name"]');
  assert.equal(field().value, 'Renamed project');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field(), 'My project');
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(field().value, 'My project');
  await poll('Renamed again');
  assert.equal(document.querySelector('[data-session-id="design"] .sf-project-name').textContent, 'Renamed again');
  assert.equal(field().value, 'My project');
});

test('project write errors stay visible in submenu and do not close or fabricate success', async () => {
  controller = createController(mock.ctx);
  root = createRoot(document.getElementById('app'));
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
  await tick(); await tick();
  await click(button('Actions for Sidebar layout')); await click(button('Project'));
  mock.control.projectWriteError = true;
  await click(button('Project icon: rocket', dialog()));
  assert.match(dialog().querySelector('[role="alert"]').textContent, /project write unavailable/);
  assert.ok(!document.querySelector('[data-session-id="design"] [data-codicon="rocket"]'));
});

test('appearance catalog matches the approved 64 categorized Codicons and exact 48-color preview', () => {
  assert.deepEqual(PROJECT_ICON_GROUPS, approved.iconGroups);
  assert.deepEqual(PROJECT_PALETTE, approved.colors);
  assert.equal(new Set(PROJECT_ICON_GROUPS.flatMap(group => group.icons)).size, 64);
  assert.equal(new Set(PROJECT_PALETTE.map(color => color.value)).size, 48);
});

async function mountSidebar() {
  controller = createController(mock.ctx);
  root = createRoot(document.getElementById('app'));
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: mock.queryClient }, React.createElement(HermesT3Sidebar, { ctx: mock.ctx, controller }))));
  await tick(); await tick();
}
const context = async node => {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  await act(async () => node.dispatchEvent(event)); await tick();
  assert.equal(event.defaultPrevented, true);
};

test('active filter keeps native project name and icon when that project has no loaded sessions', async () => {
  mock.control.projects.push({ id: 'p_unused', label: 'Unused workspace', path: '/unused', icon: 'rocket', color: '#78c318' });
  await mountSidebar();
  await click(button('Filter sessions')); await click(button('Filter by Unused workspace'));
  assert.equal(button('Filter sessions').title, 'Filter sessions: Unused workspace');
  assert.ok(button('Filter sessions').querySelector('[data-codicon="rocket"]'));
  assert.match(document.body.textContent, /No matching sessions/);
  assert.ok(!mock.calls.some(call => call[2] === 'session.create' || call[0] === 'open'));
});

test('a multi-folder project lists each folder with its own Filter and Copy', async () => {
  mock.control.projects.push({ id: 'p_multi', label: 'Multi', path: '/multi/first', repos: [{ path: '/multi/first' }, { path: '/multi/second' }] });
  await mountSidebar();
  await click(button('Filter sessions')); await context(button('Project Multi'));
  assert.deepEqual([...dialog().querySelectorAll('.sf-menu-path')].map(node => node.textContent), ['/multi/first', '/multi/second']);
  await click(button('Copy path', dialog().querySelectorAll('.sf-project-head > .sf-menu-tool-wrap')[4]));
  assert.ok(mock.calls.some(call => call[0] === 'clipboard' && call[1] === '/multi/second'));
  await click(button('Filter for /multi/second', dialog()));
  assert.ok(dialog(), 'the project menu and its picker stay open');
  assert.ok(button('Filter for /multi/first', dialog()));
  assert.equal(button('Clear filter', dialog()).closest('.sf-tip-wrap').nextElementSibling.textContent, '/multi/second');
  assert.equal(button('Filter sessions').getAttribute('data-filtered'), 'true');
  assert.ok(!mock.calls.some(call => ['open', 'newChat'].includes(call[0]) || call[2] === 'session.create'));
});

test('shared native project names leave multi-folder move targets distinguishable', async () => {
  mock.control.projects.push({ id: 'p_multi', label: 'Multi', path: '/multi/first', repos: [{ path: '/multi/first' }, { path: '/multi/second' }] });
  await mountSidebar();
  await click(button('Actions for Sidebar layout')); await click(button('Move to project'));
  // Shared picker grouping: the name is a non-selectable heading over each selectable folder.
  assert.ok(button('Project Multi'));
  assert.ok(button('Move to Multi: /multi/first'));
  assert.ok(button('Move to Multi: /multi/second'));
  assert.equal(mock.calls.some(call => call[2] === 'session.workspace.move'), false);
});

test('filter project right-click opens the same appearance menu without selecting a filter or workspace', async () => {
  await mountSidebar();
  await click(button('Filter sessions')); await context(button('Filter by docs'));
  assert.ok(dialog());
  assert.equal(dialog().querySelector('.sf-menu-heading').textContent, 'docs');
  assert.equal(dialog().querySelectorAll('.sf-project-colors button').length, PROJECT_PALETTE.length);
  assert.deepEqual([...dialog().querySelectorAll('.sf-project-icon-category legend')].map(node => node.textContent), PROJECT_ICON_GROUPS.map(group => group.label));
  assert.equal(document.querySelector('[aria-label="All projects"]').getAttribute('aria-pressed'), 'true');
  assert.ok(document.querySelector('[data-session-id="design"]'));
  assert.ok(document.querySelector('[data-session-id="readme"]'));
  assert.ok(!mock.calls.some(call => ['open', 'newChat'].includes(call[0]) || call[2] === 'session.create'));
  await click(button('Project icon: law', dialog()));
  assert.ok(dialog());
  assert.ok(mock.control.rows.filter(row => row.project.name === 'docs').every(row => row.project.icon === 'law'));
  assert.ok(mock.control.rows.filter(row => row.project.name !== 'docs').every(row => row.project.icon !== 'law'));
  assert.deepEqual(rpcCalls().filter(call => call[2] !== 'projects.tree').slice(-3).map(call => call[2]), ['projects.list', 'projects.update', 'projects.get']);
  assert.equal(button('Project icon: law', dialog()).getAttribute('aria-pressed'), 'true');
  await click(button('Project color: Brown', dialog()));
  const brown = approved.colors.find(color => color.name === 'Brown').value;
  assert.ok(mock.control.rows.filter(row => row.project.name === 'docs').every(row => row.project.color === brown));
  assert.equal(button('Project color: Brown', dialog()).getAttribute('aria-pressed'), 'true');
  await click(button('No color', dialog()));
  assert.ok(mock.control.rows.filter(row => row.project.name === 'docs').every(row => row.project.color === null));
});

test('filter project normal click still selects directly; keyboard context menu can copy without changing the filter', async () => {
  await mountSidebar();
  await click(button('Filter sessions')); await click(button('Filter by docs'));
  assert.equal(document.querySelector('[data-session-id="design"]'), null);
  assert.equal(dialog(), null);
  await click(button('Filter sessions'));
  const choice = button('Filter by docs');
  await act(async () => choice.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })));
  await tick(); assert.ok(dialog());
  await click(button('Copy path', dialog()));
  assert.ok(mock.calls.some(call => call[0] === 'clipboard' && call[1] === '/projects/docs'));
  assert.equal(document.querySelector('[data-session-id="design"]'), null);
});

test('filter project edit failure remains visible and scope changes discard its menu', async () => {
  await mountSidebar();
  await click(button('Filter sessions')); await context(button('Filter by docs'));
  mock.control.dropProjectWrite = true;
  await click(button('Project color: Blue', dialog()));
  assert.match(dialog().querySelector('[role="alert"]').textContent, /did not confirm/);
  assert.equal(mock.control.rows.find(row => row.id === 'readme').project.color, null);
  mock.control.dropProjectWrite = false;
  await act(async () => mock.switchScope()); await tick();
  assert.equal(dialog(), null);
  assert.equal(document.querySelector('[aria-label="Session filters"]'), null);
});

test('filter project context menu owns its gesture before the native window capture coordinator', async () => {
  await mountSidebar();
  await click(button('Filter sessions'));
  let fallbackMenus = 0;
  // Desktop claims context-menu gestures in window capture before React handlers run.
  const coordinator = event => {
    const trigger = event.target.closest('[data-hermes-context-menu-trigger], [data-slot="context-menu-trigger"]');
    if (trigger && !trigger.hasAttribute('data-zone-body')) return;
    event.stopPropagation(); fallbackMenus++;
  };
  window.addEventListener('contextmenu', coordinator, true);
  try {
    const choice = button('Filter by docs');
    choice.setAttribute('data-slot', 'button');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => choice.querySelector('.sf-project-name').dispatchEvent(event)); await tick();
    assert.equal(fallbackMenus, 0, 'the native coordinator must not claim the gesture after the button overwrites data-slot');
    assert.equal(event.defaultPrevented, true);
    assert.ok(dialog());
    assert.equal(dialog().querySelector('.sf-menu-heading').textContent, 'docs');
    assert.equal(button('All projects').getAttribute('aria-pressed'), 'true');
  } finally { window.removeEventListener('contextmenu', coordinator, true); }
});
