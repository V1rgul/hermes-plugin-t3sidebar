import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { COUNT_ROUNDS, measurementFailures, mergeBudgets, missingBudgets, parseBudgets, selectSuites } from './browser-gates.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const work = join(process.env.TMPDIR || join(homedir(), '.hermes/cache/scratch'), 't3sidebar-perf');
const { values: args } = parseArgs({ options: {
  baseline: { type: 'string' }, rounds: { type: 'string', default: '15' }, warmup: { type: 'string', default: '3' },
  only: { type: 'string' }, cpu: { type: 'string', default: '1' }, 'update-budgets': { type: 'boolean', default: false }, budgets: { type: 'string' }
} });
const rounds = Number(args.rounds), warmup = Number(args.warmup), cpu = Number(args.cpu);
assert.ok(rounds >= 3 && warmup >= 0 && cpu >= 1, 'rounds >= 3, warmup >= 0 and cpu >= 1');
const budgetsPath = args.budgets ? resolve(args.budgets) : join(repo, 'tests/perf/browser-budgets.json');

const SIDEBAR = ['search-all:type', 'search-all:clear', 'search-narrow:type', 'search-narrow:clear', 'fold:archived', 'fold:archived', 'fold:working', 'fold:working', 'fold:snoozed', 'fold:snoozed',
  'filter:open', 'filter:close', 'project:side', 'project:all', 'focus', 'focus', 'poll', 'scroll:down', 'scroll:up'];
const ALL_SUITES = [
  { name: 'sidebar', motion: 'reduce', large: true, ops: SIDEBAR },
  // Transition frame timing changes render counts, so only the reduced-motion run gates that work.
  { name: 'sidebar-motion', motion: 'no-preference', large: true, ops: ['fold:archived', 'fold:archived', 'fold:working', 'fold:working'], observeMs: 450, countsGated: false },
  { name: 'usage', motion: 'reduce', ops: ['usage:open', 'usage:period-right', 'usage:period-left', 'usage:mode', 'usage:mode', 'usage:split', 'usage:split', 'usage:hover', 'usage:hover', 'page:close'] },
  { name: 'limits', motion: 'reduce', ops: ['limits:open', 'limits:hover', 'limits:hover', 'limits:lookback', 'limits:lookback', 'page:close'] },
  { name: 'column', motion: 'reduce', query: '?column', ops: ['column:results', 'column:hover', 'column:hover', 'column:unfold', 'column:unfold', 'column:clear'] }
];
let SUITES, budgets;
try {
  SUITES = selectSuites(ALL_SUITES, args.only);
  budgets = parseBudgets(await readFile(budgetsPath, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw new Error(`unreadable budget file ${budgetsPath}: ${error.message}`); }), { path: budgetsPath, recording: args['update-budgets'] });
} catch (error) { console.log(`FAIL ${error.message}`); process.exit(1); }

const git = (...argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8' }).trim();
function defaultBaseline() {
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch !== 'main') { try { return git('merge-base', 'HEAD', 'main'); } catch (_) { return null; } }
  return git('status', '--porcelain', '--', 'desktop', 'harness', 'tests/sdk.mock.mjs') ? 'HEAD' : null;
}
const baselineRef = args.baseline === 'none' ? null : args.baseline || defaultBaseline();
const baselineSha = baselineRef ? git('rev-parse', '--verify', `${baselineRef}^{commit}`) : null;

// React development checks distort script timings by several times.
async function bundle(source, out) {
  await mkdir(out, { recursive: true });
  await build({ absWorkingDir: source, entryPoints: [join(source, 'harness/app.mjs')], outfile: join(out, 'app.bundle.js'), bundle: true, format: 'esm', platform: 'browser',
    nodePaths: [join(repo, 'node_modules')], alias: { '@hermes/plugin-sdk': join(source, 'tests/sdk.mock.mjs') }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning' });
  await copyFile(join(source, 'harness/index.html'), join(out, 'index.html'));
}
await mkdir(work, { recursive: true });
const run = await mkdtemp(join(work, 'browser-run-'));
process.once('exit', () => rmSync(run, { recursive: true, force: true }));
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => process.exit(code));
const variants = { candidate: join(run, 'variants/candidate') };
await bundle(repo, variants.candidate);
if (baselineSha) {
  const source = join(run, `src-${baselineSha.slice(0, 12)}`);
  await mkdir(source, { recursive: true });
  execFileSync('sh', ['-c', `git archive ${baselineSha} desktop harness tests | tar -x -C "${source}"`], { cwd: repo });
  variants.baseline = join(run, 'variants/baseline');
  await bundle(source, variants.baseline);
}

const server = createServer(async (request, response) => {
  const root = join(run, 'variants');
  try {
    const path = resolve(root, '.' + new URL(request.url, 'http://localhost').pathname);
    if (!path.startsWith(root + sep)) throw new Error('Invalid path');
    const body = await readFile(path);
    response.writeHead(200, { 'Content-Type': extname(path) === '.html' ? 'text/html' : 'text/javascript', 'Cache-Control': 'no-store' }); response.end(body);
  } catch (_) { response.writeHead(404); response.end('Not found'); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

async function executable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  try { await access(chromium.executablePath()); return chromium.executablePath(); } catch (_) {  }
  const cache = join(homedir(), '.cache', 'ms-playwright');
  try { for (const name of (await readdir(cache)).filter(name => name.startsWith('chromium-')).sort().reverse()) {
    for (const subdir of ['chrome-linux64', 'chrome-linux']) { const path = join(cache, name, subdir, 'chrome'); try { await access(path); return path; } catch (_) {} }
  } } catch (_) {}
  throw new Error('No Chromium executable. Install the pinned Playwright browser or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.');
}

// Browser-injected functions are serialized with Function#toString and must not capture module variables.

// React reuses the child pointer on a bailout; a cloned fiber carries PerformedWork only if its component ran.
function installProbe() {
  const P = window.__perf = { counting: false, renders: {}, componentRenders: 0, longTasks: [] };
  const walk = root => {
    const stack = [root];
    while (stack.length) {
      const fiber = stack.pop();
      if (typeof fiber.type === 'function' && (fiber.flags & 1)) {
        const name = fiber.type.displayName || fiber.type.name || 'anonymous';
        P.renders[name] = (P.renders[name] || 0) + 1; P.componentRenders++;
      }
      if (fiber.child && (!fiber.alternate || fiber.child !== fiber.alternate.child)) for (let child = fiber.child; child; child = child.sibling) stack.push(child);
    }
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, isDisabled: false, renderers: new Map(), inject() { return 1; }, checkDCE() {},
    onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onCommitFiberRoot(_id, root) { if (P.counting) walk(root.current); } };
  try { new PerformanceObserver(list => P.longTasks.push(...list.getEntries().map(entry => ({ start: entry.startTime, duration: entry.duration })))).observe({ type: 'longtask', buffered: true }); } catch (_) {}
}

function installOps() {
  const P = window.__perf;
  const $ = selector => document.querySelector(selector), $$ = selector => [...document.querySelectorAll(selector)];
  const frame = () => new Promise(done => requestAnimationFrame(() => done()));
  const channel = new MessageChannel(), queue = [];
  channel.port1.onmessage = () => queue.shift()?.();
  // MessageChannel yields a task without the nesting delay of setTimeout.
  const yieldTask = () => new Promise(done => { queue.push(done); channel.port2.postMessage(0); });
  const until = async (condition, what, ms = 5000) => { const end = performance.now() + ms; while (!condition()) { if (performance.now() > end) throw new Error(`timed out waiting for ${what}`); await yieldTask(); } };
  const setValue = (input, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); };
  const click = selector => { const element = $(selector); if (!element) throw new Error(`missing ${selector}`); element.click(); };
  const search = () => $('.sf-search input');
  const toggle = section => $(`[data-section="${section}"] .sf-section-toggle`);
  const firstMounted = () => $('[data-section="active"] .sf-section-body .sf-row')?.dataset.sessionId;
  const segment = text => $$('.mock-segmented button').find(button => button.textContent === text);
  const tokensLine = () => $('.su-chart[data-metric="tokens"] svg g[data-series] .su-line')?.getAttribute('d');
  const usageReady = () => !!$('.su[data-view="usage"]') && $$('.su-chart[data-metric="user_messages"] .su-day-grid').length > 0 && !$('.su-header [role=status]');
  const limitsReady = () => !!$('.su-pooled .su-line.su-projected');
  const hover = (plotSelector, state) => {
    const plot = $(plotSelector), box = plot.getBoundingClientRect();
    state.flip = !state.flip;
    plot.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: box.left + box.width * (state.flip ? 0.3 : 0.7), clientY: box.top + box.height / 2, pointerType: 'mouse' }));
  };
  const hoverState = {};
  const point = line => { const box = line.getBoundingClientRect(); line.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: box.left + 40, clientY: box.top + box.height / 2, pointerType: 'mouse' })); };
  const crossMoved = before => { const cross = $('.su-cross'); return !!cross && cross.getAttribute('style') !== before; };
  const openPicker = async () => { if (!$('[aria-label="Choose project filter"]')) { click('[aria-label="Filter sessions"]'); await until(() => $('[aria-label="Choose project filter"]'), 'project picker'); } };
  const fold = section => ({ before: () => toggle(section).getAttribute('aria-expanded'), act: () => toggle(section).click(), done: before => toggle(section).getAttribute('aria-expanded') !== before,
    label: () => toggle(section).getAttribute('aria-expanded') === 'true' ? 'open' : 'close' });
  const OPS = {
    'search-all:type': { act: () => setValue(search(), 'perf'), done: () => !!$('.sf-search .sf-clear') },
    'search-all:clear': { act: () => click('.sf-search .sf-clear'), done: () => !$('.sf-search .sf-clear') },
    'search-narrow:type': { act: () => setValue(search(), 'zz-no-such-session-zz'), done: () => !$('.sf-row') },
    'search-narrow:clear': { act: () => click('.sf-search .sf-clear'), done: () => !$('.sf-search .sf-clear') && !!$('[data-session-id="perf-active-1"]') },
    'fold:archived': fold('archived'), 'fold:working': fold('working'), 'fold:snoozed': fold('snoozed'),
    'filter:open': { act: () => click('[aria-label="Filter sessions"]'), done: () => !!$('[aria-label="Choose project filter"]') },
    'filter:close': { act: () => click('[aria-label="Filter sessions"]'), done: () => !$('[aria-label="Choose project filter"]') },
    'project:side': { setup: openPicker, act: () => click('[aria-label="Filter by Perf side"]'), done: () => !$('[data-session-id="perf-active-1"]') && !!$('[data-session-id="perf-active-0"]') },
    'project:all': { setup: openPicker, act: () => click('[aria-label="All projects"]'), done: () => !!$('[data-session-id="perf-active-1"]') },
    focus: { before: () => $('[data-session-id="perf-active-2"] .sf-open[aria-current=page]') ? 'perf-active-4' : 'perf-active-2',
      act: id => click(`[data-session-id="${id}"] .sf-open`), done: id => !!$(`[data-session-id="${id}"] .sf-open[aria-current=page]`) },
    // React Query posts notifications on a later task, so awaiting invalidation alone misses the rendered work.
    poll: { act: async () => { await window.hermesT3SidebarHarness.queryClient.invalidateQueries(); await new Promise(done => setTimeout(done)); await new Promise(done => setTimeout(done)); }, done: () => true },
    'scroll:down': { before: firstMounted, act: () => { $('[data-section="active"] .sf-section-body').scrollTop = 1500; }, done: before => firstMounted() !== before },
    'scroll:up': { before: firstMounted, act: () => { $('[data-section="active"] .sf-section-body').scrollTop = 0; }, done: before => firstMounted() !== before },
    'usage:open': { act: () => click('.sf-footer button[aria-label="Usage"]'), done: usageReady },
    'usage:period-right': { setup: () => until(usageReady, 'usage page'), before: tokensLine, act: () => $('.su-axis-range[data-side=past] [data-direction=right]').click(), done: before => tokensLine() !== before && usageReady() },
    'usage:period-left': { before: tokensLine, act: () => $('.su-axis-range[data-side=past] [data-direction=left]').click(), done: before => tokensLine() !== before && usageReady() },
    'usage:mode': { before: () => segment('Independent').getAttribute('aria-pressed') === 'true' ? 'Stacked' : 'Independent', act: text => segment(text).click(), done: text => segment(text).getAttribute('aria-pressed') === 'true', label: text => text.toLowerCase() },
    'usage:split': { before: () => segment('Model').getAttribute('aria-pressed') === 'true' ? 'Provider' : 'Model', act: text => segment(text).click(), done: text => segment(text).getAttribute('aria-pressed') === 'true', label: text => text.toLowerCase() },
    'usage:hover': { before: () => $('.su-cross')?.getAttribute('style') ?? null, act: () => hover('.su-chart[data-metric="tokens"] .su-plot', hoverState), done: crossMoved },
    'page:close': { act: () => click('.harness-back'), done: () => !$('.su') },
    // The request is held so the sample starts at its answer, not at the typing debounce.
    'column:results': { setup: async () => {
      const harness = window.hermesT3SidebarHarness, rest = harness.ctx.rest;
      harness.queryClient.removeQueries({ predicate: query => query.queryKey.includes('message-search') });
      harness.ctx.rest = async (path, options) => { if (path.startsWith('/search?')) { harness.ctx.rest = rest; await new Promise(done => { P.answer = done; }); } return rest(path, options); };
      P.answer = null; setValue(search(), 'module'); await until(() => P.answer, 'message search request');
    }, act: () => P.answer(), done: () => $$('.sf-col-card').length === 50 && !$('.sf-col-spin') },
    'column:hover': { setup: async () => { if (!$('.sf-col-tip')) { point($('.sf-col-line')); await until(() => $('.sf-col-tip'), 'passage'); } },
      before: () => { const [first, second] = $$('.sf-col-line'); return { line: first.hasAttribute('aria-describedby') ? second : first, passage: $('.sf-col-tip-body') }; }, act: ({ line }) => point(line), done: ({ passage }) => $('.sf-col-tip-body') !== passage },
    'column:unfold': { before: () => $('.sf-col-more').getAttribute('aria-expanded'), act: () => click('.sf-col-more'), done: before => $('.sf-col-more').getAttribute('aria-expanded') !== before, label: before => before === 'true' ? 'close' : 'open' },
    'column:clear': { act: () => click('.sf-search .sf-clear'), done: () => !$('.sf-col') },
    'limits:open': { act: () => click('.sf-footer .sf-limits'), done: limitsReady },
    'limits:hover': { setup: () => until(limitsReady, 'limits page'), before: () => $('.su-pooled .su-cross')?.getAttribute('style') ?? null, act: () => hover('.su-pooled .su-plot', hoverState), done: before => { const cross = $('.su-pooled .su-cross'); return !!cross && cross.getAttribute('style') !== before; } },
    'limits:lookback': {
      setup: async () => { await until(limitsReady, 'limits page'); if (!$('.su-lookback input[type=range]')) { click('.su-provider-limits[data-provider="openai-codex"] .su-measure[data-kind="average"] .su-lookback-edit'); await until(() => $('.su-lookback input[type=range]'), 'lookback slider'); } },
      before: () => ({ value: $('.su-lookback input[type=range]').value === '6' ? '5' : '6', text: $$('.su-measure[data-kind="average"] .su-measure-text').map(node => node.textContent).join('|') }),
      act: ({ value }) => setValue($('.su-lookback input[type=range]'), value),
      done: ({ value, text }) => $('.su-lookback input[type=range]').value === value && $$('.su-measure[data-kind="average"] .su-measure-text').map(node => node.textContent).join('|') !== text }
  };
  P.ops = Object.keys(OPS);
  P.run = async (name, { count = false, observeMs = 0 } = {}) => {
    const op = OPS[name];
    if (!op) throw new Error(`unknown op ${name}`);
    if (op.setup) await op.setup();
    // In a VM on a CPU with fast and slow cores, the host parks a mostly idle page on either kind for many rounds, 1.5x apart. Sustained load
    // moves it to a fast core before the sample; the frames below then drain what queued up meanwhile. Counts do not depend on speed.
    if (!count) for (const from = performance.now(); performance.now() - from < 100;);
    await frame(); await frame();
    const state = op.before?.();
    let mounted = 0, observer;
    if (count) {
      P.renders = {}; P.componentRenders = 0; P.counting = true;
      const note = records => { for (const record of records) for (const node of record.addedNodes) if (node.nodeType === 1) mounted += (node.matches('.sf-row') ? 1 : 0) + node.querySelectorAll('.sf-row').length; };
      observer = new MutationObserver(note); observer.observe(document.body, { childList: true, subtree: true }); observer.note = note;
    }
    const tasks = P.longTasks.length, start = performance.now();
    await op.act(state);
    await until(() => op.done(state), `${name} to complete`);
    // Force pending style and layout work into the timing sample rather than leaving it for the next frame.
    void document.body.offsetHeight;
    const ms = performance.now() - start;
    let last = performance.now(), maxGap = 0;
    const end = last + observeMs;
    for (let frames = 0; frames < 2 || performance.now() < end; frames++) { await frame(); const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }
    const result = { ms, maxGap, label: op.label?.(state) };
    if (count) { observer.note(observer.takeRecords()); observer.disconnect(); P.counting = false; Object.assign(result, { mounted, componentRenders: P.componentRenders, cardRenders: P.renders.SessionRow || 0, renders: P.renders }); }
    const long = P.longTasks.slice(tasks).filter(task => task.start + task.duration >= start);
    return Object.assign(result, { longTasks: long.length, longTaskMs: long.reduce((sum, task) => sum + task.duration, 0) });
  };
}

function seedLarge() {
  const harness = window.hermesT3SidebarHarness, control = harness.control, now = Date.now() / 1000;
  const projects = [{ id: 'perf-main', name: 'Perf main', cwd: '/synthetic/perf-main' }, { id: 'perf-side', name: 'Perf side', cwd: '/synthetic/perf-side' }];
  Object.assign(control, { rows: [], extra: [], live: [], metadata: { version: 1, sessions: {} }, runtimeError: false, backendMissing: false });
  for (const [section, count] of [['active', 500], ['pinned', 20], ['working', 20], ['snoozed', 20], ['archived', 500]]) for (let i = 0; i < count; i++) {
    const id = `perf-${section}-${i}`, project = projects[i % 25 === 0 ? 1 : 0];
    control.rows.push({ id, archived: section === 'archived', title: `PERF ${section} ${i}: synthetic session with a title long enough to ellipsize in the card`, source: 'desktop',
      last_active: now - i * 60 - (section === 'archived' ? 86400 : 0), cwd: project.cwd, project: { id: project.id, name: project.name, icon: '◇', color: null, cwd: project.cwd, is_home: false },
      provider: i % 2 ? 'anthropic' : 'openai-codex', input_tokens: 1000 + i, output_tokens: 250, total_tokens: 1250 + i });
    if (section === 'working') control.live.push({ id: `runtime-${id}`, session_key: id, status: 'working', source: 'desktop', running_subagents: 0, turn_started_at: now - 30 - i, last_active: now });
    if (section === 'pinned') control.metadata.sessions[id] = { state: 'active', pinned: true, settled_at: null, wake_at: null, updated_at: now };
    if (section === 'snoozed') control.metadata.sessions[id] = { state: 'snoozed', pinned: false, settled_at: null, wake_at: now + 3600 + i * 60, updated_at: now };
  }
  control.projectCatalog = projects.map(project => ({ ...project, icon: '◇', color: null, is_home: false, folders: [{ path: project.cwd }], archived: false }));
  control.projects = projects.map(project => ({ id: project.id, label: project.name, path: project.cwd, icon: '◇', color: null }));
  harness.queryClient.clear(); harness.switchScope('perf-large-source');
}

function seedColumn() {
  // 50 conversations of 20 distinct passages: the size common words reach on a large history.
  const now = Date.now() / 1000, words = ['relay', 'sensor', 'valve', 'charger', 'gateway', 'display', 'pump', 'router'];
  const passage = (session, index) => `Checked the ${words[index % 8]} on **board ${session}**, then \`reset ${index}\` before the module ${words[(session + index) % 8]} answered again; the log shows ${session * index} retries and no other fault on that side.`;
  window.hermesT3SidebarHarness.control.search = () => ({ results: Array.from({ length: 50 }, (_, session) => ({ id: `found-${session}`, root: `found-${session}`, _lineage_ids: [`found-${session}`], title: `Found conversation ${session}`,
    archived: session >= 40, cwd: '/synthetic/perf-main', source: 'desktop', last_active: now - session * 60, hits: 20,
    excerpts: Array.from({ length: 20 }, (_, index) => ({ message_id: session * 100 + index + 1, role: index % 2 ? 'assistant' : 'user', timestamp: now - index * 60, quality: 3, text: passage(session, index), lead: true, tail: true, open: {} })) })) });
}

const errors = [];
let browser;
try { browser = await chromium.launch({ executablePath: await executable(), headless: true, args: ['--no-sandbox'] }); } catch (error) { server.close(); throw error; }
async function openPage(variant, suite) {
  const context = await browser.newContext({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris', reducedMotion: suite.motion });
  await context.addInitScript(`(${installProbe})()`);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(`${variant}/${suite.name}: ${error.message}`));
  await page.goto(`http://127.0.0.1:${server.address().port}/${variant}/index.html${suite.query || ''}`);
  await page.locator('[data-session-id="approval"]').waitFor({ timeout: 15000 });
  if (suite.large) {
    await page.evaluate(`(${seedLarge})()`);
    await page.locator('[data-session-id="perf-active-0"]').waitFor({ timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('[data-session-id="perf-working-0"]')?.dataset.working === 'true', null, { timeout: 15000 });
  }
  if (suite.name === 'column') await page.evaluate(`(${seedColumn})()`);
  await page.waitForFunction(() => !window.hermesT3SidebarHarness.queryClient.isFetching());
  await page.waitForTimeout(300);
  await page.evaluate(`(${installOps})()`);
  if (cpu > 1) { const cdp = await context.newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu }); }
  const steady = await page.evaluate(() => document.querySelectorAll('.sf-row').length);
  return { context, page, steady };
}
const quantile = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]; };
const median = values => { const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; };

const results = Object.fromEntries(Object.keys(variants).map(variant => [variant, {}]));
const steady = Object.fromEntries(Object.keys(variants).map(variant => [variant, {}]));
const record = (variant, key) => results[variant][key] ||= { samples: [], gaps: [], longTasks: 0, longTaskMs: 0 };
try {
  for (const suite of SUITES) {
    const pages = {};
    for (const variant of Object.keys(variants)) { pages[variant] = await openPage(variant, suite); steady[variant][suite.name] = pages[variant].steady; }
    // Every sequence must restore the page state so warmups, counts, and timings measure the same transitions.
    const sequence = async (variant, mode) => {
      const { page } = pages[variant];
      await page.bringToFront();
      for (const name of suite.ops) {
        let key = `${suite.name}/${name}`;
        try {
          const result = await page.evaluate(([name, options]) => window.__perf.run(name, options), [name, { count: mode.startsWith('count'), observeMs: suite.observeMs || 0 }]);
          if (result.label) key += `:${result.label}`;
          if (mode === 'warmup') continue;
          const entry = record(variant, key);
          if (mode.startsWith('count')) {
            // Use the lowest round maximum to discount incidental work such as polling, without dropping costlier occurrences within a round.
            const round = entry.countRounds ||= {}, counts = round[mode] ||= { cardRenders: 0, mounted: 0, componentRenders: 0 };
            for (const metric of Object.keys(counts)) counts[metric] = Math.max(counts[metric], result[metric]);
            entry.counts = Object.fromEntries(Object.keys(counts).map(metric => [metric, Math.min(...Object.values(round).map(item => item[metric]))]));
            entry.renders = result.renders; continue;
          }
          entry.samples.push(result.ms); entry.gaps.push(result.maxGap); entry.longTasks += result.longTasks; entry.longTaskMs += result.longTaskMs;
        } catch (error) {
          record(variant, key).error = error.message.split('\n')[0];
          if (variant === 'candidate') throw error;
          return;
        }
      }
    };
    for (let round = 0; round < warmup; round++) for (const variant of Object.keys(variants)) await sequence(variant, 'warmup');
    for (let round = 0; round < COUNT_ROUNDS; round++) for (const variant of Object.keys(variants)) await sequence(variant, `count${round}`);
    for (let round = 0; round < rounds; round++) {
      // Alternating run order reduces bias from thermal drift and competing jobs.
      const order = Object.keys(variants); if (round % 2) order.reverse();
      for (const variant of order) await sequence(variant, 'time');
    }
    for (const { context } of Object.values(pages)) await context.close();
  }
} finally { await browser.close(); server.close(); }


const tolerance = { ratio: 1.25, floorMs: 3, renderRatio: 1.25, ...budgets.tolerance };
const failures = [], rows = [];
const summarize = entry => entry?.samples?.length && entry.gaps?.length ? { median: median(entry.samples), p95: quantile(entry.samples, 0.95), maxGap: quantile(entry.gaps, 0.95), longTasks: entry.longTasks / entry.samples.length } : null;
const countsGated = key => SUITES.find(suite => key.startsWith(`${suite.name}/`))?.countsGated !== false;
for (const key of Object.keys(results.candidate)) {
  const gated = countsGated(key), cand = results.candidate[key], base = results.baseline?.[key], c = summarize(cand), b = summarize(base), budget = budgets.ops?.[key];
  if (!c) continue;
  const status = [];
  if (budget) {
    if (budget.ms !== undefined && c.median > budget.ms) status.push(`median ${c.median.toFixed(1)} ms > budget ${budget.ms} ms`);
    if (budget.maxGap !== undefined && c.maxGap > budget.maxGap) status.push(`frame gap p95 ${c.maxGap.toFixed(1)} ms > budget ${budget.maxGap} ms`);
    for (const metric of ['cardRenders', 'mounted', 'componentRenders']) if (gated && budget[metric] !== undefined && cand.counts?.[metric] > budget[metric]) status.push(`${metric} ${cand.counts[metric]} > budget ${budget[metric]}`);
  }
  if (b && !base.error) {
    if (c.median > b.median * tolerance.ratio && c.median - b.median > tolerance.floorMs) status.push(`median ${c.median.toFixed(1)} ms vs baseline ${b.median.toFixed(1)} ms`);
    for (const metric of ['cardRenders', 'mounted']) if (gated && cand.counts?.[metric] > base.counts?.[metric]) status.push(`${metric} ${cand.counts[metric]} vs baseline ${base.counts[metric]}`);
    if (gated && cand.counts?.componentRenders > base.counts?.componentRenders * tolerance.renderRatio + 2) status.push(`componentRenders ${cand.counts.componentRenders} vs baseline ${base.counts.componentRenders}`);
  }
  if (status.length) failures.push(`${key}: ${status.join('; ')}`);
  rows.push({ key, ...c, base: b?.median, delta: b ? (c.median / b.median - 1) * 100 : null, counts: cand.counts || {}, baseCounts: base?.counts, ok: !status.length });
}
for (const [suite, count] of Object.entries(steady.candidate)) {
  const budget = budgets.steady?.[suite]?.mountedRows, base = steady.baseline?.[suite];
  if (budget !== undefined && count > budget) failures.push(`${suite}: ${count} cards mounted at rest > budget ${budget}`);
  if (base !== undefined && suite.startsWith('sidebar') && count > base) failures.push(`${suite}: ${count} cards mounted at rest vs baseline ${base}`);
}
const invalid = measurementFailures({ results, steady, suites: SUITES, rounds, compare: !!baselineSha, errors });
if (!rows.length) invalid.push('no operation was measured');
failures.push(...invalid);
if (!args['update-budgets']) failures.push(...missingBudgets(budgets, rows.map(row => row.key), Object.keys(steady.candidate)));

const fmt = (value, digits = 1) => value === undefined || value === null ? '—' : value.toFixed(digits);
const pad = (text, width, left = false) => left ? String(text).padEnd(width) : String(text).padStart(width);
console.log(`\nhermes-t3sidebar browser benchmark · production React · synthetic fixtures · ${rounds} rounds, ${warmup} warmup, CPU ×${cpu}`);
console.log(`candidate: working tree${baselineSha ? ` · baseline: ${baselineRef} (${baselineSha.slice(0, 12)})` : ' · no baseline'}\n`);
console.log(`${pad('operation', 36, true)} ${pad('median', 8)} ${pad('p95', 8)} ${pad('base', 8)} ${pad('Δ%', 7)} ${pad('gap95', 7)} ${pad('cards', 6)} ${pad('mounts', 6)} ${pad('comps', 6)}`);
for (const row of rows) console.log(`${pad(row.key, 36, true)} ${pad(fmt(row.median), 8)} ${pad(fmt(row.p95), 8)} ${pad(fmt(row.base), 8)} ${pad(row.delta === null ? '—' : `${row.delta >= 0 ? '+' : ''}${row.delta.toFixed(0)}`, 7)} ${pad(fmt(row.maxGap, 0), 7)} ${pad(row.counts.cardRenders ?? '—', 6)} ${pad(row.counts.mounted ?? '—', 6)} ${pad(row.counts.componentRenders ?? '—', 6)}${row.ok ? '' : '  ✗'}`);
console.log(`\ncards mounted at rest: ${Object.entries(steady.candidate).map(([suite, count]) => `${suite} ${count}${steady.baseline ? ` (baseline ${steady.baseline[suite]})` : ''}`).join(', ')}`);

await mkdir(work, { recursive: true });
const output = join(work, `browser-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
await writeFile(output, JSON.stringify({ candidate: 'working tree', baseline: baselineSha && { ref: baselineRef, sha: baselineSha }, rounds, warmup, cpu, results, steady, failures, warnings: [] }, null, 2));
console.log(`raw results: ${output}`);

if (args['update-budgets'] && !invalid.length) {
  const measured = { tolerance, ops: {}, steady: {} };
  for (const row of rows) {
    const entry = { ms: Math.ceil(Math.max(row.median * 3, row.median + 15)) };
    if (/^sidebar-motion\//.test(row.key)) entry.maxGap = Math.ceil(Math.max(row.maxGap * 2, 60));
    for (const metric of ['cardRenders', 'mounted', 'componentRenders']) if (countsGated(row.key) && row.counts[metric] !== undefined) entry[metric] = row.counts[metric] + 2 + Math.ceil(row.counts[metric] * 0.1);
    measured.ops[row.key] = entry;
  }
  for (const [suite, count] of Object.entries(steady.candidate)) measured.steady[suite] = { mountedRows: count + 2 + Math.ceil(count * 0.1) };
  const next = mergeBudgets(budgets, measured, ALL_SUITES.map(suite => suite.name), SUITES.map(suite => suite.name));
  await writeFile(budgetsPath, JSON.stringify(next, null, 2) + '\n');
  console.log(`budgets written: ${budgetsPath}`);
}

if (failures.length) { for (const failure of failures) console.log(`FAIL ${failure}`); process.exitCode = 1; }
else console.log('PASS browser performance gates');
