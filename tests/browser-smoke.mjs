import assert from 'node:assert/strict';
import { mkdir, readdir, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
// Screenshots outlive the in-memory scratch directory the test runs in.
const screenshotDir = join(process.env.T3SIDEBAR_OUTER_TMPDIR || process.env.TMPDIR || '/home/hermes/.hermes/cache/scratch', 't3-sidebar-ui-verification');
const usageDir = process.env.USAGE_SCREENSHOT_DIR || '/home/hermes/.hermes/cache/scratch/usage-viz';
// Documentation screenshots are opt-in because no assertion reads them and they slow every run.
const screenshots = process.env.T3SIDEBAR_SCREENSHOTS === '1';
const shoot = (target, options) => screenshots ? target.screenshot(options) : undefined;
import { chromium } from 'playwright';
import { serveHarness } from '../harness/serve.mjs';
await import('../harness/build.mjs');
const server = await serveHarness();
let browser;
async function executable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  try { await access(chromium.executablePath()); return chromium.executablePath(); } catch (_) {  }
  const cache = join(homedir(), '.cache', 'ms-playwright');
  try { for (const name of (await readdir(cache)).filter(name => name.startsWith('chromium-')).sort().reverse()) {
    for (const subdir of ['chrome-linux64', 'chrome-linux']) { const path = join(cache, name, subdir, 'chrome'); try { await access(path); return path; } catch (_) {} }
  } } catch (_) {}
  throw new Error('No Chromium executable. Install the pinned Playwright browser or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.');
}
const errors = [];
const checks = [];
const check = (label, condition) => { assert.ok(condition, label); checks.push(label); console.log(`PASS ${label}`); };
const FADE_SITES = ['.sf-row-title', '.sf-project-name', '.sf-strip-summary', '.sf-menu-title', '.sf-menu-heading', '.sf-menu-id', '.sf-menu-path', '.sf-menu-draft-text', '.sf-project-path', '.sf-limit-name', '.su-tip-row>span:nth-child(2)', '.su-disclosure-names', '.su-measure-text', '.su-window-label'];
// `--sf-cut` comes from a scroll-driven animation that updates on a frame after layout, so each state is polled until it holds rather than sampled once.
const checkFades = async (label, target, expected) => {
  const result = await target.evaluate(async ([sites, expected]) => {
    const isCut = el => el.scrollWidth > el.clientWidth;
    const wrong = el => { const style = getComputedStyle(el); return style.textOverflow !== 'clip' || style.maskImage === 'none' || style.getPropertyValue('--sf-cut') !== (isCut(el) ? '1' : '0'); };
    const read = () => sites.map(selector => { const els = [...document.querySelectorAll(selector)]; return { selector, count: els.length, cut: els.filter(isCut).length, bad: els.filter(wrong).map(el => el.textContent.slice(0, 40)) }; });
    const settled = async () => {
      const deadline = performance.now() + 20000;
      for (;;) { const state = read(); if (state.every(site => !site.bad.length) || performance.now() > deadline) return state; await new Promise(requestAnimationFrame); }
    };
    const natural = await settled();
    // Clip one fitting example per claimed site, so each fade is seen switching on and back off whatever the fixture's text lengths; a re-rendered example is replaced by a fresh one.
    const cycle = async selector => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const el = [...document.querySelectorAll(selector)].find(el => !isCut(el) && el.clientWidth > 8);
        if (!el) return { selector, found: false };
        el.style.setProperty('max-width', '4px', 'important');
        const clipped = await settled(), cut = el.isConnected && isCut(el) && !wrong(el);
        el.style.removeProperty('max-width');
        const restored = await settled();
        if (el.isConnected) return { selector, found: true, cut, fit: !isCut(el) && !wrong(el), clean: [clipped, restored].every(sites => sites.every(site => !site.bad.length)) };
      }
      return { selector, found: true, replaced: true };
    };
    const forced = [];
    for (const selector of expected) forced.push(await cycle(selector));
    return { natural, forced };
  }, [FADE_SITES, expected]);
  console.log(`FADES ${label}: ${JSON.stringify({ natural: result.natural.filter(site => site.count), forced: result.forced })}`);
  const claimed = result.natural.filter(site => expected.includes(site.selector));
  check(`${label}: cut text fades instead of an ellipsis, only while cut`, claimed.length === expected.length && claimed.every(site => site.count > 0)
    && result.natural.every(site => !site.bad.length) && result.forced.every(site => site.cut && site.fit && site.clean));
};
// Wait for a page predicate; the long deadline only reports a hang, so a slow renderer cannot fail the check.
const eventually = (target, predicate, arg) => target.waitForFunction(predicate, arg, { timeout: 20000 }).then(() => true, () => false);
// Pause every card slot animation and shelf size transition at its midpoint from the commit that starts it until released, so no frame timing decides which phase is read, even when a change lands over several commits.
function installSlotHolder() {
  window.__holdSlots = () => {
    const held = new Set();
    const observer = new MutationObserver(() => {
      const target = animation => animation.effect?.target;
      for (const animation of document.getAnimations()) if ((target(animation)?.classList?.contains('sf-slot') || animation instanceof CSSTransition && target(animation)?.matches?.('.sf-shelves, .sf-section')) && !held.has(animation)) {
        held.add(animation); animation.pause(); animation.currentTime = animation.effect.getComputedTiming().endTime / 2;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    window.__releaseSlots = () => { observer.disconnect(); held.forEach(animation => animation.play()); return Promise.all([...held].map(animation => animation.finished.catch(() => {}))); };
  };
}
// Resolve once the CSS transitions now running on the matched elements finish, so computed styles read their end values.
const transitionsSettled = (target, selector) => target.evaluate(selector => Promise.all([...document.querySelectorAll(selector)].flatMap(el => {
  getComputedStyle(el).opacity;
  return el.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished.catch(() => {}));
})), selector);
try {
  browser = await chromium.launch({ executablePath: await executable(), headless: true, args: ['--no-sandbox'] });
  // Each section opens its own browser context on the static harness, so they share no state and run side by side.
  const outcomes = await Promise.allSettled([sidebarSection(), metadataSection(), pagesSection()]);
  const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
  for (const failure of failures.slice(1)) console.error(failure);
  if (failures.length) throw failures[0];
  check('no browser page errors', errors.length === 0);
  console.log(`Browser smoke: ${checks.length} checks passed${screenshots ? `; screenshots in ${screenshotDir} and ${usageDir}` : ''}`);
} finally { await browser?.close(); server.close(); }

async function sidebarSection() {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
  const noUndo = async () => !await page.getByRole('button', { name: /^(?:Undo|Dismiss undo)$/, includeHidden: true }).count() && !await page.locator('.sf-undo').count();
  const deleteIsRed = locator => locator.evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--ui-red)'; el.append(probe);
    const red = getComputedStyle(probe).color; probe.remove();
    const icon = el.querySelector('svg');
    return !!icon && el.getAttribute('data-destructive') === 'true' && getComputedStyle(el).color === red && getComputedStyle(icon).color === red && getComputedStyle(icon).stroke === red;
  });
  const buttonStyle = locator => locator.evaluate(el => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, color: style.color };
  });
  const checkPersistentTrigger = async (label, dialogLabel) => {
    const trigger = page.getByRole('button', { name: label, exact: true });
    await page.mouse.move(1100, 850);
    const normal = await buttonStyle(trigger);
    await trigger.hover();
    const hovered = await buttonStyle(trigger);
    check(`${label} hover uses a visible background and primary text`, hovered.background !== normal.background && await trigger.evaluate(el => {
      const probe = document.createElement('span'); probe.style.color = 'var(--ui-text-primary)'; el.append(probe);
      const primary = getComputedStyle(probe).color; probe.remove();
      return getComputedStyle(el).color === primary;
    }));
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: dialogLabel, exact: true });
    await dialog.waitFor();
    await page.mouse.move(1100, 850);
    check(`${label} retains hover background and primary text while its popover is open`, await trigger.getAttribute('aria-expanded') === 'true' && JSON.stringify(await buttonStyle(trigger)) === JSON.stringify(hovered));
    await page.keyboard.press('Escape');
    await page.mouse.move(1100, 850);
    check(`${label} returns to normal after closing its popover`, await trigger.getAttribute('aria-expanded') === 'false' && JSON.stringify(await buttonStyle(trigger)) === JSON.stringify(normal));
  };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(30000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-session-id="approval"]').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-session-id="root"]')?.dataset.working === 'true');
  {
    const design = page.locator('[data-session-id="design"]');
    const idle = page.locator('[data-session-id="readme"]');
    const normal = await design.evaluate(row => getComputedStyle(row).boxShadow);
    const owner = await page.evaluate(() => {
      const state = window.hermesT3SidebarHarness.host.state, previous = state.focusedSessionOwner.get();
      state.focusedSessionOwner.set(null);
      return previous;
    });
    await page.getByRole('alert').filter({ hasText: 'Session gateway unresolved' }).waitFor();
    check('unresolved focus paints a distinct row without marking it as confirmed current',
      await design.getAttribute('data-current') === 'false' &&
      await design.locator('.sf-open').getAttribute('aria-current') === null &&
      (await buttonStyle(design)).background !== (await buttonStyle(idle)).background &&
      await design.evaluate(row => getComputedStyle(row).boxShadow) !== normal);
    await page.evaluate(previous => window.hermesT3SidebarHarness.host.state.focusedSessionOwner.set(previous), owner);
    await page.getByRole('alert').filter({ hasText: 'Session gateway unresolved' }).waitFor({ state: 'detached' });
    check('resolving the gateway restores the normal selection', await design.locator('.sf-open').getAttribute('aria-current') === 'page' &&
      await design.evaluate(row => getComputedStyle(row).boxShadow) === normal);
  }
  {
    const visibility = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    visibility.on('pageerror', error => errors.push(error.message));
    await visibility.emulateMedia({ reducedMotion: 'reduce' });
    await visibility.goto(`http://127.0.0.1:${server.address().port}`);
    await visibility.locator('[data-session-id="root"][data-working=true]').waitFor();
    await visibility.getByRole('button', { name: 'Plugin settings', exact: true }).click();
    const toggle = visibility.getByRole('switch', { name: 'Show token counts', exact: true });
    const heights = () => visibility.locator('.sf-row').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
    const fit = () => visibility.locator('.sf-card-meta').evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1));
    await visibility.waitForFunction(() => document.querySelectorAll('.sf-token').length === document.querySelectorAll('.sf-row').length);
    const before = await heights();
    await toggle.click();
    await visibility.waitForFunction(() => !document.querySelector('.sf-token'));
    check('disabling token counts keeps every card height unchanged', JSON.stringify(await heights()) === JSON.stringify(before));
    await visibility.locator('.harness-sidebar').evaluate(el => { el.style.width = '240px'; });
    check('hidden token counts leave no horizontal overflow on narrow cards', await fit());
    await toggle.click();
    await visibility.waitForFunction(() => document.querySelectorAll('.sf-token').length === document.querySelectorAll('.sf-row').length);
    check('token counts fit narrow cards without horizontal overflow', await fit());
    await visibility.close();
  }
  check('a single Snoozed card reserves no blank space below it', await page.locator('[data-section="snoozed"]').evaluate(el => {
    const body = el.querySelector('.sf-section-body'), cards = body.querySelectorAll('.sf-row');
    return cards.length === 1 && Math.abs(body.getBoundingClientRect().bottom - cards[0].getBoundingClientRect().bottom) <= 1 && body.scrollHeight <= body.clientHeight;
  }));
  const removedIndex = await page.evaluate(() => window.hermesT3SidebarHarness.control.rows.findIndex(row => row.id === 'readme'));
  const removedCard = await page.evaluate(index => window.hermesT3SidebarHarness.control.rows[index], removedIndex);
  await page.locator('[data-session-id="readme"] .sf-open').focus();
  await page.waitForFunction(() => document.activeElement?.closest('[data-session-id]')?.dataset.sessionId === 'readme');
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.rows = fixture.control.rows.filter(row => row.id !== 'readme');
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.locator('[data-session-id="readme"]').waitFor({ state: 'detached' });
  // Focus moves in an effect after the card detaches, so wait for it rather than reading the next frame.
  check('removal of the actually focused card still recovers keyboard focus to another visible card', await eventually(page, () => !!document.activeElement?.closest('.sf-row') && !document.activeElement.closest('[data-closed=true]')));
  await page.evaluate(async ([row, index]) => {
    const fixture = window.hermesT3SidebarHarness; fixture.control.rows.splice(index, 0, row);
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  }, [removedCard, removedIndex]);
  await page.locator('[data-session-id="readme"]').waitFor();
  await page.getByRole('searchbox').fill('Runtime classification');
  await page.locator('[data-session-id="readme"]').waitFor({ state: 'detached' });
  await page.locator('.sf-search input').evaluate(el => el.blur());
  await page.mouse.move(1100, 850);
  await transitionsSettled(page, '.sf-search button');
  check('search clear cross stays visible without hover or focus', await page.getByRole('button', { name: 'Clear search', exact: true }).isVisible() && await page.getByRole('button', { name: 'Clear search', exact: true }).evaluate(el => getComputedStyle(el).opacity === '1'));
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await page.locator('[data-session-id="readme"]').waitFor();
  check('all five shelves rendered, Parked only once it holds a session', await page.locator('.sf-section').count() === 5 && !await page.locator('[data-section="parked"]').count());
  check('Working with one card has no spare vertical space', await page.locator('[data-section="working"]').evaluate(el => el.getBoundingClientRect().height <= 30 + el.querySelectorAll('.sf-row').length * 54 + 1));
  check('waiting approval remains Ready despite archival and pin metadata', await page.locator('section[aria-label="Ready"] [data-session-id="approval"]').count() === 1);
  const tokenColor = (locator, token) => locator.evaluate((el, token) => {
    const probe = document.createElement('span'); probe.style.color = `var(${token})`; el.append(probe);
    const color = getComputedStyle(probe).color; probe.remove(); return color;
  }, token);
  const fitting = (await page.locator('.sf-row-title').evaluateAll(els => els.map(el => { const style = getComputedStyle(el); return { start: style.getPropertyValue('--sf-fade-start'), cut: style.getPropertyValue('--sf-cut'), max: el.scrollWidth - el.clientWidth }; }))).filter(f => f.max === 0);
  check('session titles that fit have no fade', fitting.length > 0 && fitting.every(f => f.start === '0px' && f.cut === '0'));
  await checkFades('sidebar cards', page, ['.sf-row-title', '.sf-project-name']);
  const titleColor = id => page.locator(`[data-session-id="${id}"] .sf-row-title`).evaluate(el => getComputedStyle(el).color);
  check('Working, Input and Done status icons and labels share the metadata line centre', await page.locator('.sf-status').evaluateAll(labels => labels.length >= 2 && labels.every(label => {
    const tokens = label.closest('.sf-card-meta').querySelector('.sf-token').getBoundingClientRect(), icon = label.querySelector('[data-status-icon]')?.getBoundingClientRect(), text = label.getBoundingClientRect();
    const centre = rect => rect.top + rect.height / 2;
    return icon && Math.abs(centre(icon) - centre(tokens)) <= 1 && Math.abs(centre(text) - centre(tokens)) <= 1 && icon.right <= text.right;
  })));
  check('Working shows a still, unfilled dashed circle and the native turn elapsed time instead of a visible label', await page.locator('[data-session-id="root"] .sf-status').evaluate(el => {
    const duration = el.querySelector('.sf-working-duration'), label = el.querySelector('.sf-sr'), disc = el.querySelector('svg[data-status-icon=working]');
    return !!duration && /^2m$/.test(duration.textContent) && duration.getAttribute('aria-hidden') === 'true' && label?.textContent === 'Working' && el.dataset.agent === undefined
      && label.getBoundingClientRect().width <= 1 && getComputedStyle(disc).animationName === 'none' && disc.querySelectorAll('path').length === 8 && getComputedStyle(disc.querySelector('path')).fill === 'none'
      && duration.getBoundingClientRect().left > disc.getBoundingClientRect().right && getComputedStyle(duration).fontVariantNumeric.includes('tabular-nums');
  }));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  check('Working dashed circle stays still even without reduced motion', await page.locator('[data-session-id="root"] svg[data-status-icon=working]').evaluate(el => getComputedStyle(el).animationName === 'none'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('Working recedes its title, not the whole card', await page.locator('[data-session-id="root"]').evaluate(el => getComputedStyle(el).opacity) === '1' && await titleColor('root') === await tokenColor(page.locator('[data-session-id="root"]'), '--ui-text-secondary'));
  check('Working blue mixes Desktop blue with the base text color so it stays readable in dark themes', await page.locator('[data-session-id="root"] .sf-time').evaluate(el => {
    const color = value => { const probe = document.createElement('span'); probe.style.color = value; el.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; };
    return getComputedStyle(el).color === color('oklch(from color-mix(in oklab,var(--ui-blue) 62%,var(--ui-base,var(--ui-text-primary))) l calc(c * 1.6) h)') && getComputedStyle(el).color !== color('var(--ui-blue)');
  }));
  check('snooze status alarm draws in a 16px box with a 1px line, as large as the Working circle', await page.locator('.sf-snooze-time svg').first().evaluate(el => el.getBoundingClientRect().width === 16 && getComputedStyle(el).strokeWidth === '1.6px'));
  check('Working card text uses the native blue theme token', await page.locator('[data-session-id="root"] .sf-time').evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--sf-blue)'; el.append(probe);
    const expected = getComputedStyle(probe).color, actual = getComputedStyle(el).color; probe.remove();
    return actual === expected && actual !== getComputedStyle(el.parentElement).color;
  }));
  check('category headings place plain counts and divider before right-aligned chevron', await page.locator('.sf-section-toggle').evaluateAll(headers => headers.every(header => {
    const count = header.querySelector('.sf-count'), line = header.querySelector('.sf-section-line'), chevron = header.querySelector('.sf-section-chevron');
    if (!count || !line || !chevron || !/^\d+$/.test(count.textContent)) return false;
    const c = count.getBoundingClientRect(), l = line.getBoundingClientRect(), a = chevron.getBoundingClientRect(), h = header.getBoundingClientRect();
    return c.right <= l.left && l.width > 30 && l.right <= a.left && a.right >= h.right - 8 && h.height === 30;
  })));
  check('sidebar project icons have no filled background', await page.locator('.sf-row .sf-project-icon').evaluateAll(icons => icons.every(icon => getComputedStyle(icon).backgroundColor === 'rgba(0, 0, 0, 0)')));
  for (const [id, status, label, token] of [['readme', 'done', 'Done', '--ui-green'], ['approval', 'input', 'Input', '--ui-orange']]) {
    const card = page.locator(`[data-session-id="${id}"]`), badge = card.locator(`.sf-status[data-status="${status}"]`);
    check(`${label} has a leading icon and the requested semantic color`, await badge.evaluate((el, token) => {
      const probe = document.createElement('span'); probe.style.color = `var(${token})`; el.append(probe);
      const color = getComputedStyle(probe).color; probe.remove();
      return el.querySelector('svg') !== null && getComputedStyle(el).color === color;
    }, token));
    check(`${label} is right-aligned after provider/tokens and title is bold`, await card.evaluate(el => {
      const status = el.querySelector('.sf-status').getBoundingClientRect(), tokens = el.querySelector('.sf-token').getBoundingClientRect();
      return status.left >= tokens.right && Number(getComputedStyle(el.querySelector('.sf-row-title')).fontWeight) >= 600;
    }));
  }
  check('provider logo and token count share a quieter color, with the denser logo at 0.7 opacity', await page.locator('[data-session-id="design"]').evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'color-mix(in srgb,var(--ui-base,var(--ui-text-primary)) 30%,transparent)'; el.append(probe);
    const quiet = getComputedStyle(probe).color; probe.remove();
    const provider = el.querySelector('.sf-provider'), token = el.querySelector('.sf-token');
    return getComputedStyle(provider).color === quiet && getComputedStyle(token).color === quiet && getComputedStyle(provider).opacity === '0.7' && getComputedStyle(token).opacity === '1';
  }));
  check('project and age contrast increased without brightening provider/tokens', await page.locator('[data-session-id="design"]').evaluate(el => {
    const project = getComputedStyle(el.querySelector('.sf-project-name')).color, time = getComputedStyle(el.querySelector('.sf-time')).color;
    const provider = getComputedStyle(el.querySelector('.sf-provider')).color, tokens = getComputedStyle(el.querySelector('.sf-token')).color;
    return project === time && provider === tokens && project !== tokens;
  }));
  await page.mouse.move(1100, 850);
  check('Input, Working and Done labels are bold', await page.locator('.sf-status').evaluateAll(labels => ['input', 'working', 'done'].every(status => labels.some(el => el.dataset.status === status && Number(getComputedStyle(el).fontWeight) >= 600))));
  const recededTitle = await titleColor('root'), primaryTitle = await tokenColor(page.locator('[data-session-id="root"]'), '--ui-text-primary');
  for (const id of ['snoozed', 'archived']) {
    const card = page.locator(`[data-session-id="${id}"]`);
    check(`${id} recedes its title exactly like Working while staying fully opaque`, await titleColor(id) === recededTitle && await card.evaluate(el => getComputedStyle(el).opacity) === '1');
    await card.hover();
    check(`${id} title returns to primary text instantly on hover`, await titleColor(id) === primaryTitle);
    check(`${id} card backgrounds keep a 2px gap from adjacent cards without changing the 54px stride`, await card.evaluate(el => {
      const style = getComputedStyle(el), next = el.parentElement.nextElementSibling?.querySelector('.sf-row') || el.nextElementSibling;
      return el.getBoundingClientRect().height === 54 && style.backgroundClip === 'padding-box' && style.borderTopWidth === '1px' && style.borderBottomWidth === '1px'
        && style.borderTopColor === 'rgba(0, 0, 0, 0)' && (!next || Math.abs(next.getBoundingClientRect().top - el.getBoundingClientRect().bottom) < .5);
    }));
    check(`${id} hover actions sit equally far from the card's top and right edges`, await card.evaluate(el => {
      const card = el.getBoundingClientRect(), hover = el.querySelector('.sf-hover').getBoundingClientRect(), border = parseFloat(getComputedStyle(el).borderTopWidth);
      return Math.abs((hover.top - card.top - border) - (card.right - hover.right)) < .5;
    }));
    if (await card.locator('[aria-label="Snooze session"]').count()) check(`${id} hover alarm draws in a 15px box with a 1px line so it reads as large as Archive`, await card.locator('[aria-label="Snooze session"] svg').evaluate(el => {
      const box = el.getBoundingClientRect(), style = getComputedStyle(el);
      return box.width === 15 && box.height === 15 && style.strokeWidth === '1.6px' && style.flexShrink === '0';
    }));
    check(`${id} hover action icons and labels use the primary text color, with a 1px Archive line`, await card.locator('.sf-hover').evaluate(strip => {
      const probe = document.createElement('span'); probe.style.color = 'var(--ui-text-primary)'; strip.append(probe); const primary = getComputedStyle(probe).color; probe.remove();
      const archive = strip.querySelector('.sf-archive svg');
      return [...strip.querySelectorAll('.sf-icon')].every(button => getComputedStyle(button).color === primary) && getComputedStyle(archive).strokeWidth === '2px';
    }));
    check(`${id} hover actions appear without an opacity fade`, await card.locator('.sf-hover').evaluate(el => getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity === '1' && !/opacity/.test(getComputedStyle(el).transitionProperty)));
    // Desktop SDK buttons transition all properties, including inherited visibility.
    const desktopButton = await page.addStyleTag({ content: ':where(.sf-row button){transition:all 100ms}' });
    await card.hover(); await page.mouse.move(1100, 850);
    const linger = await card.evaluate(async el => {
      await new Promise(requestAnimationFrame);
      const bad = [...el.querySelectorAll('.sf-hover, .sf-hover button')].filter(node => !(getComputedStyle(node).visibility === 'hidden' && getComputedStyle(node).transitionDuration.split(',').every(value => parseFloat(value) === 0)));
      return bad.length ? bad.map(node => `${node.className}|${getComputedStyle(node).visibility}|${getComputedStyle(node).transitionDuration}|${node.matches(':hover')}`).join(' ; ') : true;
    });
    await desktopButton.evaluate(el => el.remove());
    if (linger !== true) console.log('LINGER', linger);
    check(`${id} hover actions and their buttons hide in the same frame the pointer leaves`, linger === true);
    check(`${id} recedes again when pointer leaves`, await titleColor(id) === recededTitle);
  }
  const searchField = page.locator('.sf-search');
  await searchField.locator('input').focus();
  check('search focus highlights the whole field instead of outlining the text box', await searchField.evaluate(el => getComputedStyle(el).boxShadow.includes('inset') && getComputedStyle(el.querySelector('input')).outlineStyle === 'none'));
  await searchField.locator('input').blur();
  check('search field has no focus ring at rest', await searchField.evaluate(el => getComputedStyle(el).boxShadow === 'none'));
  check('external native archive has no plugin metadata; legacy completion remains Ready', await page.evaluate(() => !window.hermesT3SidebarHarness.control.metadata.sessions.archived) && await page.locator('section[aria-label="Archived"] [data-session-id="archived"]').count() === 1 && await page.locator('section[aria-label="Ready"] [data-session-id="legacy"]').count() === 1);
  if (screenshots) await mkdir(screenshotDir, { recursive: true });
  const design = page.locator('[data-session-id="design"]');
  const snooze = design.getByRole('button', { name: 'Snooze session', exact: true });
  const archive = design.getByRole('button', { name: 'Archive session', exact: true });
  await page.mouse.move(1100, 850);
  check('Snooze and Archive hidden without hover', !await snooze.isVisible() && !await archive.isVisible());
  await design.locator('.sf-open').focus();
  check('card focus alone does not reveal hover buttons', !await snooze.isVisible() && !await archive.isVisible());
  await design.hover();
  check('hover reveals clock Snooze and labeled Archive', await snooze.isVisible() && await archive.isVisible() && await archive.textContent() === 'Archive');
  await shoot(page, { path: join(screenshotDir, 'hovered.png'), fullPage: true });
  await snooze.hover();
  const snoozeHoverStyle = await buttonStyle(snooze);
  const rowHoverBackground = await design.evaluate(el => getComputedStyle(el).backgroundColor);
  await snooze.click();
  await page.getByRole('dialog', { name: 'Snooze session', exact: true }).waitFor();
  const snoozeDialog = page.getByRole('dialog', { name: 'Snooze session', exact: true });
  const customTimeAligned = () => snoozeDialog.locator('form').evaluate(form => {
    const leads = [...form.querySelectorAll('.sf-snooze-lead svg')].map(el => el.getBoundingClientRect()), centre = r => r.left + r.width / 2;
    const custom = form.querySelector('.sf-snooze-custom'), input = custom.querySelector('input').getBoundingClientRect();
    const firsts = [...form.querySelectorAll('.sf-snooze-grid > .sf-snooze-choice')].filter((_, index) => index % 3 === 0).map(el => el.getBoundingClientRect());
    return !/Custom|local time/.test(custom.textContent) && custom.querySelector('[data-icon=CalendarCog]') && leads.length === 3 && leads.every(r => r.width === 16 && Math.abs(centre(r) - centre(leads[0])) < .5)
      && firsts.length === 2 && firsts.every(r => Math.abs(r.left - input.left) < .5) && leads.every(r => r.right < input.left);
  });
  check('custom time has a calendar with a gear in the row icon column and its field starts where the buttons do, without a text label', await customTimeAligned());
  check('snooze rows: three equal hour buttons, the day buttons on the same columns (a merged one spanning two), 9:00 under the calendar', await snoozeDialog.locator('.sf-snooze-grid').evaluate(grid => {
    const hours = [...grid.querySelectorAll('.sf-snooze-hour')].map(el => el.getBoundingClientRect()), days = [...grid.querySelectorAll('.sf-snooze-day')];
    const edges = new Set(hours.flatMap(r => [Math.round(r.left), Math.round(r.right)]));
    const spans = days.map(el => el.classList.contains('sf-snooze-span') ? 2 : 1), merged = days.length === 2;
    const day = grid.querySelector('.sf-snooze-lead-day'), icon = day.querySelector('svg').getBoundingClientRect(), time = day.querySelector('small').getBoundingClientRect();
    return hours.length === 3 && hours.every(r => Math.abs(r.width - hours[0].width) < .5) && spans.reduce((a, b) => a + b, 0) === 3 && (merged || days.length === 3)
      && days.every(el => { const r = el.getBoundingClientRect(); return edges.has(Math.round(r.left)) && edges.has(Math.round(r.right)); })
      && day.querySelector('small').textContent === '9:00' && time.top >= icon.bottom - .5 && Math.abs(time.left + time.width / 2 - icon.left - icon.width / 2) < 1;
  }));
  check('snooze title uses the session menu heading: 13px, medium, primary text, on a 24px line', await snoozeDialog.locator('.sf-snooze-head').evaluate(line => {
    const heading = line.querySelector('.sf-menu-heading'), style = getComputedStyle(heading), probe = document.createElement('span');
    probe.style.color = 'var(--ui-text-primary)'; line.append(probe); const primary = getComputedStyle(probe).color; probe.remove();
    return style.fontSize === '13px' && style.fontWeight === '500' && style.color === primary && line.getBoundingClientRect().height >= 24 && !line.closest('form');
  }));
  const twoLines = () => snoozeDialog.locator('.sf-snooze-grid .sf-snooze-choice').evaluateAll(nodes => {
    const probe = document.createElement('span'); nodes[0].append(probe);
    probe.style.color = 'var(--ui-text-primary)'; const primary = getComputedStyle(probe).color;
    probe.style.color = 'var(--ui-text-tertiary)'; const tertiary = getComputedStyle(probe).color; probe.remove();
    return nodes.every(node => {
      const label = node.querySelector('.sf-snooze-label'), detail = node.querySelector('.sf-snooze-detail'), l = getComputedStyle(label), d = getComputedStyle(detail), lr = label.getBoundingClientRect(), dr = detail.getBoundingClientRect(), r = node.getBoundingClientRect();
      return l.color === primary && d.color === tertiary && l.fontSize === '12px' && d.fontSize === '11px' && +d.fontWeight < +l.fontWeight && dr.top >= lr.bottom - .5
        && lr.left >= r.left && lr.right <= r.right && dr.left >= r.left && dr.right <= r.right && Math.abs(lr.left + lr.width / 2 - r.left - r.width / 2) < 1 && d.opacity === '1';
    });
  });
  check('each snooze preset shows its choice in primary text over its wake time or date in smaller tertiary text, inside the button', await twoLines());
  const hour = snoozeDialog.locator('.sf-snooze-hour').first();
  await hour.hover();
  check('hovering an hour button keeps both of its lines in place', await twoLines());
  await page.mouse.move(0, 0);
  // Check the SDK Button's 2.5px radius directly because the harness button has a different radius.
  check('custom field has the buttons\' fill and corners without a border, and Desktop\'s chevron-down over its picker button', await snoozeDialog.locator('form').evaluate(form => {
    const input = form.querySelector('.sf-snooze-field input'), button = form.querySelector('.sf-snooze-day'), i = getComputedStyle(input), b = getComputedStyle(button);
    const chevron = form.querySelector('.sf-snooze-chevron'), glyph = chevron.querySelector('.codicon-chevron-down, [data-codicon=chevron-down]') ?? chevron.firstElementChild, c = chevron.getBoundingClientRect(), r = input.getBoundingClientRect();
    const hit = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
    return i.backgroundColor === b.backgroundColor && i.borderTopWidth === '0px' && i.borderTopLeftRadius === '2.5px' && r.height === 28 && !!glyph
      && Math.abs(c.width - 16) < .5 && c.right <= r.right - 6 && Math.abs(c.top + c.height / 2 - r.top - r.height / 2) < 1 && getComputedStyle(chevron).pointerEvents === 'none' && hit === input;
  }));
  const check_ = snoozeDialog.getByRole('button', { name: 'Apply custom snooze', exact: true });
  const green = await check_.evaluate(el => { const probe = document.createElement('span'); probe.style.color = 'var(--ui-green)'; el.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; });
  await snoozeDialog.locator('input[type=datetime-local]').fill('2020-01-01T12:00');
  const pastColor = await check_.evaluate(el => getComputedStyle(el).color);
  await snoozeDialog.locator('input[type=datetime-local]').fill(`${new Date().getFullYear() + 2}-01-01T12:00`);
  check('custom checkmark turns green only for a valid future time', pastColor !== green && await check_.evaluate(el => getComputedStyle(el).color) === green);
  check('custom checkmark is a bold, filled 28px button', await check_.evaluate(el => getComputedStyle(el.querySelector('svg')).strokeWidth === '3.5px' && el.getBoundingClientRect().width === 28 && getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)'));
  check('custom checkmark is centred in its button', await check_.evaluate(el => {
    const b = el.getBoundingClientRect(), s = el.querySelector('svg').getBoundingClientRect();
    return Math.abs((s.left + s.right) / 2 - (b.left + b.right) / 2) < .5 && Math.abs((s.top + s.bottom) / 2 - (b.top + b.bottom) / 2) < .5;
  }));
  await snoozeDialog.locator('input[type=datetime-local]').fill('');
  const snoozeAnchor = design.locator('[aria-label="Snooze session"]');
  const anchorBefore = await snoozeAnchor.evaluate(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
  const menuBefore = await snoozeDialog.boundingBox();
  await page.mouse.move(1100, 850);
  const anchorAfter = await snoozeAnchor.evaluate(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
  check('open Snooze retains its measurable anchor after pointer leaves sidebar', JSON.stringify(anchorAfter) === JSON.stringify(anchorBefore) && anchorAfter.width > 0 && anchorAfter.height > 0);
  check('open Snooze stays positioned after pointer leaves sidebar', JSON.stringify(await snoozeDialog.boundingBox()) === JSON.stringify(menuBefore));
  check('open Snooze keeps card actions visible and trigger highlighted after pointer leaves', await snooze.isVisible() && await archive.isVisible() && await snooze.getAttribute('aria-expanded') === 'true' && JSON.stringify(await buttonStyle(snooze)) === JSON.stringify(snoozeHoverStyle) && await design.locator('.sf-hover').evaluate(el => getComputedStyle(el).opacity === '1'));
  check('open Snooze retains row highlight and hides metadata after pointer leaves', await design.getAttribute('data-menu-open') === 'true' && await design.evaluate(el => getComputedStyle(el).backgroundColor) === rowHoverBackground && await design.locator('.sf-provider,.sf-token,.sf-time').evaluateAll(els => els.every(el => getComputedStyle(el).visibility === 'hidden')));
  await design.hover();
  check('Snooze does not jump when pointer re-enters sidebar', JSON.stringify(await snoozeDialog.boundingBox()) === JSON.stringify(menuBefore));
  await page.keyboard.press('Escape');
  await page.mouse.move(1100, 850);
  check('closing Snooze clears row and trigger open state and hides actions', await design.getAttribute('data-menu-open') === 'false' && await snoozeAnchor.getAttribute('aria-expanded') === 'false' && !await snooze.isVisible() && !await archive.isVisible() && await design.locator('.sf-provider,.sf-token,.sf-time').evaluateAll(els => els.every(el => getComputedStyle(el).visibility === 'visible')));
  const worker = page.locator('[data-session-id="root"]');
  await worker.click({ button: 'right' });
  const disabledDelete = page.getByRole('button', { name: 'Delete session', exact: true });
  check('working session Delete remains disabled, icon-only, and its tooltip says why', await disabledDelete.isDisabled() && await disabledDelete.locator('svg').count() === 1 && await disabledDelete.textContent() === '' && await disabledDelete.evaluate(el => el.closest('.sf-menu-tool-wrap').dataset.sfTip === 'Delete session\nAvailable once the session is idle.'));
  check('disabled Delete icon and text retain the red theme color and dimming', await deleteIsRed(disabledDelete) && await disabledDelete.evaluate(el => Number(getComputedStyle(el).opacity) < 1));
  // Desktop's sidebar scrolls, so an overflowing tooltip anchor can trigger a scrollbar and shift the footer.
  {
    const pin = page.getByRole('button', { name: 'Pin', exact: true }), box = await pin.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
    await page.locator('.mock-tip').waitFor();
    const tipped = await page.evaluate(() => {
      const aside = document.querySelector('aside.sf'), anchor = document.querySelector('.sf-tip-anchor').getBoundingClientRect(), pin = document.querySelector('[aria-label="Pin"]').getBoundingClientRect();
      return { overflow: aside.scrollWidth > aside.clientWidth || aside.scrollHeight > aside.clientHeight, onPin: Math.abs(anchor.left - pin.left) < 1 && Math.abs(anchor.top - pin.top) < 1, outside: anchor.left > aside.getBoundingClientRect().right };
    });
    check('a menu button tooltip anchors on the button outside the sidebar without making the sidebar overflow', tipped.onPin && tipped.outside && !tipped.overflow);
    await page.mouse.move(5, 5);
  }
  await page.getByRole('button', { name: 'Pin', exact: true }).click();
  await page.locator('section[aria-label="Pinned"] [data-session-id="root"]').waitFor();
  await page.mouse.move(1100, 850);
  check('pinning a running session keeps it Pinned with undimmed blue Working status', await worker.evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--sf-blue)'; el.append(probe);
    const blue = getComputedStyle(probe).color; probe.remove();
    return el.dataset.working === 'true' && el.dataset.dimmed === 'false' && getComputedStyle(el).opacity === '1' && /^Working\d+m$/.test(el.querySelector('[data-status=working]')?.textContent) && getComputedStyle(el.querySelector('.sf-time')).color === blue;
  }));
  await worker.click({ button: 'right' });
  check('Unpin is an icon button with a decorative icon', await page.getByRole('button', { name: 'Unpin', exact: true }).locator('svg[aria-hidden=true]').count() === 1);
  await page.getByRole('button', { name: 'Unpin', exact: true }).click();
  await page.locator('section[aria-label="Working"] [data-session-id="root"]').waitFor();
  check('unpinning a running session restores the Working shelf', await worker.getAttribute('data-dimmed') === 'true');
  await worker.hover();
  check('working session can Snooze while Archive stays disabled', await worker.getByRole('button', { name: 'Snooze session', exact: true }).isEnabled() && await worker.getByRole('button', { name: 'Archive session', exact: true }).isDisabled());
  await worker.getByRole('button', { name: 'Snooze session', exact: true }).click();
  check('working Snooze presets and custom time are enabled', await snoozeDialog.getByRole('button', { name: 'In 1 hour', exact: true }).isEnabled() && await snoozeDialog.locator('input[type=datetime-local]').isEnabled());
  const workerSnoozeCalls = await page.evaluate(() => window.hermesT3SidebarHarness.calls.length);
  await snoozeDialog.getByRole('button', { name: 'In 1 hour', exact: true }).click();
  await page.locator('section[aria-label="Snoozed"] [data-session-id="root"]').waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.move(1100, 850);
  check('snoozed worker shows remaining time in non-bold theme purple instead of age', await worker.locator('.sf-snooze-time').evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--sf-purple)'; el.append(probe);
    const purple = getComputedStyle(probe).color; probe.remove();
    return el.textContent === '1h' && !el.querySelector('.sf-status') && getComputedStyle(el).color === purple && getComputedStyle(el).fontWeight === '400' && getComputedStyle(el).visibility === 'visible';
  }));
  check('a running snoozed card shows the blue Working icon and time between tokens and the countdown', await worker.evaluate(row => {
    const token = row.querySelector('.sf-token').getBoundingClientRect(), working = row.querySelector('.sf-snooze-working'), countdown = row.querySelector('.sf-snooze-time').getBoundingClientRect();
    const probe = document.createElement('span'); probe.style.color = 'var(--sf-blue)'; row.append(probe); const blue = getComputedStyle(probe).color; probe.remove();
    const box = working.getBoundingClientRect(), status = working.querySelector('[data-status=working]');
    return /^Working\d+m$/.test(status.textContent) && getComputedStyle(status).color === blue && token.right < box.left && box.right < countdown.left;
  }));
  await worker.hover();
  check('snoozed Working badge hides on hover like the other metadata', await worker.locator('.sf-snooze-working').evaluate(el => getComputedStyle(el).visibility === 'hidden'));
  await page.mouse.move(1100, 850);
  check('snooze purple mixes Desktop purple with the base text color for contrast', await worker.locator('.sf-snooze-time').evaluate(el => {
    const color = value => { const probe = document.createElement('span'); probe.style.color = value; el.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; };
    return getComputedStyle(el).color === color('oklch(from color-mix(in oklab,var(--ui-purple) 65%,var(--ui-base,var(--ui-text-primary))) l calc(c * 2) h)') && getComputedStyle(el).color !== color('var(--ui-purple)');
  }));
  check('purple alarm-snooze icon is left of the rounded duration, with no left suffix', await worker.locator('.sf-snooze-time').evaluate(el => {
    const icon = el.querySelector('svg'), duration = el.querySelector('.sf-snooze-duration');
    const i = icon.getBoundingClientRect(), d = duration.getBoundingClientRect(), style = getComputedStyle(el);
    return el.firstElementChild === icon && icon.getAttribute('aria-hidden') === 'true' && getComputedStyle(icon).color === style.color && getComputedStyle(icon).stroke === style.color && getComputedStyle(duration).color === style.color && i.width === 16 && i.right < d.left && Math.abs(i.top + i.height / 2 - d.top - d.height / 2) < 1 && /^\d+[mhd]$/.test(duration.textContent);
  }));
  check('card project glyphs start at the title left edge, while pickers keep their centred icon column', await page.locator('.sf-row').evaluateAll(rows => rows.slice(0, 6).every(row => {
    const range = document.createRange(); range.selectNodeContents(row.querySelector('.sf-row-title'));
    const box = row.querySelector('.sf-project-icon'), style = getComputedStyle(box);
    return Math.abs(box.getBoundingClientRect().left - range.getBoundingClientRect().left) < .5 && style.justifyContent === 'flex-start';
  })));
  check('session-card project icon/name gap is compact at 4px', await worker.locator('.sf-project').evaluate(el => getComputedStyle(el).columnGap === '4px'));
  check('snooze does not stop or alter the live worker', await page.evaluate(start => {
    const fixture = window.hermesT3SidebarHarness, calls = fixture.calls.slice(start);
    return calls.some(call => call[0] === 'rest' && call[1] === '/sessions/root' && call[2]?.body?.action === 'snooze') && !calls.some(call => /interrupt|stop|close|cancel|kill|abort/i.test(JSON.stringify(call)))
      && fixture.control.live.find(item => item.id === 'runtime-worker').status === 'working';
  }, workerSnoozeCalls));
  await worker.hover(); await worker.getByRole('button', { name: 'Snooze session', exact: true }).click();
  const unsnooze = snoozeDialog.getByRole('button', { name: 'Unsnooze', exact: true });
  check('Unsnooze is the first enabled Snooze menu action and uses theme green', await snoozeDialog.locator('form button:not(:disabled)').first().getAttribute('aria-label') === 'Unsnooze' && await unsnooze.evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--ui-green)'; el.append(probe);
    const green = getComputedStyle(probe).color; probe.remove();
    return getComputedStyle(el).color === green;
  }));
  check('snoozed menu starts with one purple line ending with Unsnooze', await snoozeDialog.locator('form').evaluate(form => {
    const info = form.firstElementChild, unsnooze = info.querySelector('button');
    const probe = document.createElement('span'); probe.style.color = 'var(--sf-purple)'; form.append(probe);
    const purple = getComputedStyle(probe).color; probe.remove();
    return info.classList.contains('sf-snooze-info') && /^(\d+d \d+h |\d+h )?\d+min left$/.test(info.querySelector('.sf-snooze-remaining').textContent) && unsnooze.getAttribute('aria-label') === 'Unsnooze' && info.lastElementChild.contains(unsnooze)
      && getComputedStyle(info).color === purple && getComputedStyle(info.querySelector('.sf-snooze-info-mark svg')).color === purple && getComputedStyle(info).opacity === '1';
  }));
  check('wake date uses local short date and time separated by a space, without a comma', await snoozeDialog.locator('.sf-snooze-date').textContent() === await page.evaluate(() => {
    const date = new Date(window.hermesT3SidebarHarness.control.metadata.sessions.root.wake_at * 1000);
    return `${new Intl.DateTimeFormat(undefined, { dateStyle: 'short' }).format(date)} ${new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(date)}`;
  }));
  check('date/time, remaining time and Unsnooze share a line, with Unsnooze at the right content edge', await snoozeDialog.locator('.sf-snooze-info').evaluate(el => {
    const date = el.querySelector('.sf-snooze-date').getBoundingClientRect(), remaining = el.querySelector('.sf-snooze-remaining').getBoundingClientRect(), button = el.querySelector('button').getBoundingClientRect();
    const r = el.getBoundingClientRect(), middle = box => box.top + box.height / 2;
    return Math.abs(middle(date) - middle(remaining)) < 1 && Math.abs(middle(remaining) - middle(button)) < 1 && date.right < remaining.left && remaining.right < button.left && Math.abs(button.right - r.right) < 1 && el.scrollWidth <= el.clientWidth;
  }));
  check('custom calendar and field also align with the presets in an existing snooze menu', await customTimeAligned());
  await shoot(snoozeDialog, { path: join(screenshotDir, 'snoozed-menu.png') });
  check('snooze rows lead with Clock, Calendar and CalendarCog, each centred on its row', await snoozeDialog.locator('form').evaluate(form => {
    const leads = [...form.querySelectorAll('.sf-snooze-lead')], names = leads.map(el => el.querySelector('svg')?.dataset.icon), middle = box => box.top + box.height / 2;
    const rows = [form.querySelector('.sf-snooze-grid > .sf-snooze-choice'), form.querySelectorAll('.sf-snooze-grid > .sf-snooze-choice')[3], form.querySelector('.sf-snooze-custom input')];
    return JSON.stringify(names) === JSON.stringify(['Clock', 'Calendar', 'CalendarCog']) && leads.every((lead, i) => !lead.closest('button') && Math.abs(middle(lead.getBoundingClientRect()) - middle(rows[i].getBoundingClientRect())) < 1);
  }));
  check('Unsnooze alarm-off icon inherits the green action color', await unsnooze.evaluate(el => getComputedStyle(el.querySelector('[data-icon=AlarmOff]')).color === getComputedStyle(el).color));
  await unsnooze.hover();
  check('Unsnooze stays green on hover', await unsnooze.evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--ui-green)'; el.append(probe);
    const green = getComputedStyle(probe).color; probe.remove(); return getComputedStyle(el).color === green;
  }));
  await unsnooze.click();
  await page.locator('section[aria-label="Working"] [data-session-id="root"]').waitFor();
  check('Unsnooze returns the running card to Working and removes its countdown', /^Working\d+m$/.test(await worker.locator('[data-status=working]').textContent()) && !await worker.locator('.sf-snooze-time').count());
  await design.click({ button: 'right' });
  await page.getByRole('button', { name: 'Pin', exact: true }).click();
  await page.locator('section[aria-label="Pinned"] [data-session-id="design"]').waitFor();
  await design.hover(); await snooze.click();
  await page.getByRole('button', { name: 'In 1 hour', exact: true }).click();
  await page.locator('section[aria-label="Snoozed"] [data-session-id="design"]').waitFor();
  check('snoozing a pinned session wins without clearing its pin', await design.locator('.sf-pin').count() === 1);
  await snoozeDialog.getByRole('button', { name: 'Unsnooze', exact: true }).click();
  await page.locator('section[aria-label="Pinned"] [data-session-id="design"]').waitFor();
  check('restoring a pinned snooze returns to Pinned, marked by the group pin instead of its own', !await design.locator('.sf-pin').count() && await page.locator('section[aria-label="Pinned"] > .sf-pinned-mark').count() === 1);
  await design.click({ button: 'right' });
  await page.getByRole('button', { name: 'Unpin', exact: true }).click();
  await page.locator('section[aria-label="Ready"] [data-session-id="design"]').waitFor();
  await design.hover(); await snooze.click();
  await shoot(snoozeDialog, { path: join(screenshotDir, 'snooze-park.png') });
  const parkRow = await snoozeDialog.locator('.sf-snooze-park').evaluate(el => {
    const rule = el.previousElementSibling, choice = el.querySelector('.sf-snooze-choice'), presets = [...el.parentElement.querySelectorAll('.sf-snooze-grid .sf-snooze-choice')].map(node => node.getBoundingClientRect());
    const box = choice.getBoundingClientRect(), label = choice.querySelector('.sf-snooze-label').getBoundingClientRect(), detail = choice.querySelector('.sf-snooze-detail').getBoundingClientRect();
    return { rule: rule.getAttribute('role') === 'separator' && rule.getBoundingClientRect().bottom <= box.top, last: !el.nextElementSibling,
      left: Math.abs(box.left - Math.min(...presets.map(r => r.left))) <= 1, right: Math.abs(box.right - Math.max(...presets.map(r => r.right))) <= 1,
      oneLine: Math.abs(label.top + label.height / 2 - (detail.top + detail.height / 2)) <= 2 && detail.left > label.right, text: choice.textContent === 'Indefinitely→ Parked' };
  });
  console.log(`park row ${JSON.stringify(parkRow)}`);
  check('Indefinitely sits under a rule at the bottom of the snooze menu, on one line aligned with the preset buttons', Object.values(parkRow).every(Boolean));
  await snoozeDialog.getByRole('button', { name: 'Indefinitely', exact: true }).click();
  await page.locator('section[aria-label="Parked"] [data-session-id="design"]').waitFor();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await design.hover();
  const unpark = design.getByRole('button', { name: 'Unpark session', exact: true });
  check('a parked card offers Unpark instead of Snooze, with its last activity and no countdown', await unpark.isVisible() && !await snooze.count() && !await design.locator('.sf-snooze-time').count() && /\d/.test(await design.locator('.sf-age').textContent()));
  await unpark.click();
  await page.locator('section[aria-label="Ready"] [data-session-id="design"]').waitFor();
  check('Unpark returns the session to Ready at once, without a menu or Undo toast', !await page.getByRole('dialog').count() && await noUndo());
  await page.mouse.move(1100, 850);
  check('buttons hide again after pointer leaves', !await snooze.isVisible() && !await archive.isVisible());
  await shoot(page, { path: join(screenshotDir, 'frontend.png'), fullPage: true });
  await design.click({ button: 'right' });
  await page.getByRole('dialog').waitFor();
  check('actions popover is visible outside sidebar scroll clipping', await page.getByRole('dialog').evaluate(el => { const rect = el.getBoundingClientRect(); return rect.width > 180 && rect.right <= innerWidth && rect.bottom <= innerHeight && el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + 30)); }));
  await shoot(page, { path: join(screenshotDir, 'actions.png'), fullPage: true });
  const context = page.getByRole('dialog', { name: 'Session actions', exact: true });
  await page.mouse.move(1100, 850);
  check('open row context menu retains row highlight, actions and hidden metadata off hover', await design.getAttribute('data-menu-open') === 'true' && await design.evaluate(el => getComputedStyle(el).backgroundColor) === rowHoverBackground && await snooze.isVisible() && await archive.isVisible() && await design.locator('.sf-provider,.sf-token,.sf-time').evaluateAll(els => els.every(el => getComputedStyle(el).visibility === 'hidden')));
  check('context menu omits archive and snooze actions', !await context.getByRole('button', { name: /^(?:Unarchive|Archive|Snooze)/ }).count());
  check('context menu offers Rename, Copy session ID and Project last instead of the old filter action', await context.getByRole('button', { name: 'Rename', exact: true }).count() === 1 && await context.getByRole('button', { name: 'Copy session ID', exact: true }).count() === 1 && !await context.getByRole('button', { name: /^Filter by / }).count() && await context.locator('[role=toolbar] button').last().getAttribute('aria-label') === 'Project');
  // Desktop's default `w-72` popover is narrower than the menu, so its background needs the width override.
  check('session menu popover sizes itself to the menu, overriding Desktop w-72', await context.evaluate(el => el.style.width === 'max-content' && el.getBoundingClientRect().width >= el.querySelector('.sf-session-menu').getBoundingClientRect().width));
  check('session menu is 520px wide: title with Rename and AutoTitler at its end, ID with Copy, then Pin, Delete, Move | Project sharing the width', await context.locator('.sf-session-menu').evaluate(menu => {
    const lines = [...menu.querySelectorAll(':scope > .sf-menu-line')], r = menu.getBoundingClientRect();
    const tools = [...menu.querySelectorAll('[role=toolbar] .sf-menu-tool')], boxes = tools.map(el => el.getBoundingClientRect());
    const divider = menu.querySelector('.sf-menu-toolbar-divider').getBoundingClientRect(), ends = lines.map(line => line.lastElementChild.getBoundingClientRect());
    const icons = [...menu.querySelectorAll('.sf-menu-tool svg')].map(el => el.getBoundingClientRect()), head = [...lines[0].querySelectorAll('button')].map(el => el.getAttribute('aria-label'));
    const oneRow = line => { const boxes = [...line.children].map(el => el.getBoundingClientRect()), middle = box => box.top + box.height / 2; return boxes.every(box => Math.abs(middle(box) - middle(boxes[0])) < 1.5) && boxes.every((box, i) => !i || box.left >= boxes[i - 1].right - .5); };
    return Math.round(r.width) === 520 && lines.length === 2 && lines.every(oneRow) && JSON.stringify(head) === JSON.stringify(['Rename', 'Rename with AutoTitler']) && Math.abs(ends[0].right - ends[1].right) < .5
      && JSON.stringify(tools.map(el => el.getAttribute('aria-label'))) === JSON.stringify(['Pin', 'Delete session', 'Move to project', 'Project'])
      && boxes.every(box => Math.abs(box.width - boxes[0].width) < 1 && box.height === 24 && box.width > 100) && boxes[2].right <= divider.left && divider.right <= boxes[3].left
      && icons.every(icon => icon.width === 14 && icon.height === 14) && tools.every(el => el.textContent === '');
  }));
  const menuDelete = context.getByRole('button', { name: 'Delete session', exact: true });
  // Desktop's Tailwind reset makes SVGs block-level; the harness must apply it explicitly.
  await context.locator('.sf-stats:not([aria-busy])').waitFor();
  const preflight = await page.addStyleTag({ content: 'img,svg,video,canvas{display:block;vertical-align:middle}' });
  check('session figures keep every item on one line under Desktop\'s svg reset, inside the menu', await context.locator('.sf-session-menu').evaluate(menu => {
    const stats = menu.querySelector('.sf-stats'), r = menu.getBoundingClientRect(), items = [...stats.querySelectorAll('.sf-stat')];
    return !!stats.querySelector('.sf-stat-aside') && items.length >= 8 && items.every(item => item.getBoundingClientRect().height <= 16)
      && [...stats.querySelectorAll('.sf-stats-line')].every(line => line.getBoundingClientRect().height === 16 && line.getBoundingClientRect().right <= r.right - 7);
  }));
  await preflight.evaluate(node => node.remove());
  check('Delete icon and text use the red theme color', await deleteIsRed(menuDelete));
  await menuDelete.hover();
  check('Delete icon and text remain red on hover', await deleteIsRed(menuDelete));
  await menuDelete.focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
  check('Delete retains red text/icon and focus indication under keyboard focus', await menuDelete.evaluate(el => el === document.activeElement && el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none') && await deleteIsRed(menuDelete));
  await context.locator('.sf-menu').evaluate(el => el.style.setProperty('--ui-red', '#d72b46'));
  check('Delete icon and text follow changes to the red theme token', await deleteIsRed(menuDelete));
  await context.locator('.sf-menu').evaluate(el => el.style.removeProperty('--ui-red'));
  await page.mouse.move(1100, 850);
  check('stored-only Rename is enabled without an inline disclaimer', !await context.getByRole('button', { name: 'Rename', exact: true }).isDisabled() && !/live runtime/i.test(await context.innerText()));
  await context.getByRole('button', { name: 'Copy session ID', exact: true }).click();
  check('Copy session ID answers with a green check mark and keeps the menu open', await context.isVisible() && await context.getByRole('button', { name: 'Copied', exact: true }).evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = 'var(--ui-green)'; el.append(probe); const green = getComputedStyle(probe).color; probe.remove();
    return el.querySelector('svg')?.dataset.icon === 'Check' && getComputedStyle(el).color === green;
  }));
  if (!await context.count()) await design.click({ button: 'right' });
  await context.getByRole('button', { name: 'Project', exact: true }).click();
  const projectMenu = page.getByRole('dialog', { name: 'Project actions', exact: true });
  await projectMenu.waitFor();
  check('Project menu: the glyph column holds the project mark then each folder Filter; Rename and Copy end their lines', await projectMenu.locator('.sf-project-head').evaluate(head => {
    const mark = head.querySelector('.sf-project-head-mark').getBoundingClientRect(), centre = r => r.left + r.width / 2;
    const tools = [...head.querySelectorAll(':scope > .sf-menu-tool-wrap')].map(el => [el.querySelector('button').getAttribute('aria-label'), el.getBoundingClientRect()]);
    const [rename, filter, copy] = tools;
    return tools.map(tool => tool[0]).join('|') === 'Rename project|Filter for /projects/hermes-t3sidebar|Copy path' && Math.abs(centre(filter[1]) - centre(mark)) < 1 && Math.abs(rename[1].right - copy[1].right) < .5
      && head.querySelector('.sf-menu-path').textContent === '/projects/hermes-t3sidebar' && Math.round(head.closest('.sf-project-submenu').getBoundingClientRect().width) === 520;
  }));
  check('No color and Default icon are tall buttons left of the palette and of the icon grid, exactly as tall', await projectMenu.locator('.sf-project-choices').evaluateAll(sets => sets.length === 2 && sets.map(set => set.firstElementChild.getAttribute('aria-label')).join('|') === 'No color|Default icon' && sets.every(set => {
    const reset = set.firstElementChild.getBoundingClientRect(), grid = set.lastElementChild.getBoundingClientRect();
    const style = getComputedStyle(set.firstElementChild);
    return reset.right < grid.left && Math.abs(reset.top - grid.top) < 1 && Math.abs(reset.bottom - grid.bottom) < 1 && reset.width === 30 && style.borderTopWidth === '1px' && /dashed|solid/.test(style.borderTopStyle);
  })));
  check('icon categories sit in four columns of 4×2 icons, two category rows', await projectMenu.locator('.sf-project-icon-categories').evaluate(grid => {
    const categories = [...grid.querySelectorAll('.sf-project-icon-category')].map(el => el.getBoundingClientRect());
    const icons = [...grid.querySelector('.sf-project-icons').children].map(el => el.getBoundingClientRect());
    return categories.length === 8 && new Set(categories.map(r => Math.round(r.top))).size === 2 && new Set(categories.map(r => Math.round(r.left))).size === 4 && new Set(icons.map(r => Math.round(r.top))).size === 2 && new Set(icons.map(r => Math.round(r.left))).size === 4;
  }));
  check('Project submenu is visible and fits the viewport', await projectMenu.evaluate(el => { const rect = el.getBoundingClientRect(); return rect.right <= innerWidth && rect.bottom <= innerHeight && rect.top >= 0 && rect.height > 250; }));
  await projectMenu.getByRole('button', { name: 'Filter for /projects/hermes-t3sidebar', exact: true }).click();
  await page.locator('[data-session-id="readme"]').waitFor({ state: 'detached' });
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  if (screenshots) {
    await design.click({ button: 'right' }); await context.getByRole('button', { name: 'Project', exact: true }).click(); await projectMenu.waitFor();
    await shoot(projectMenu, { path: join(screenshotDir, 'project-clear-filter.png') });
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  }
  const activeSearch = page.locator('.sf-search');
  await activeSearch.locator('input').fill('a'); await activeSearch.locator('input').blur(); await page.mouse.move(1100, 850);
  await page.waitForFunction(() => document.querySelector('.sf-search')?.dataset.active === 'true' && !document.querySelector('.sf-search').contains(document.activeElement));
  await transitionsSettled(page, '.sf-search, .sf-header .sf-icon[data-filtered=true]');
  const activeFills = await page.evaluate(() => { const search = document.querySelector('.sf-search'), filter = document.querySelector('.sf-header .sf-icon[data-filtered=true]'), bg = el => el && getComputedStyle(el).backgroundColor; return { search: bg(search), filter: bg(filter), ring: getComputedStyle(search).boxShadow, active: search.dataset.active }; });
  check('an unfocused query and an active project filter share one visible fill', activeFills.active === 'true' && activeFills.search === activeFills.filter && activeFills.search !== 'rgba(0, 0, 0, 0)' && activeFills.ring === 'none');
  await activeSearch.locator('input').fill(''); await activeSearch.locator('input').blur();
  await page.waitForFunction(() => document.querySelector('.sf-search')?.dataset.active === 'false');
  await transitionsSettled(page, '.sf-search');
  check('an empty unfocused search field has no fill', await activeSearch.evaluate(el => el.dataset.active === 'false' && getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)'));
  await checkPersistentTrigger('Filter sessions', 'Session filters');
  await page.getByRole('button', { name: 'Filter sessions', exact: true }).click();
  const filters = page.getByRole('dialog', { name: 'Session filters', exact: true });
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).waitFor();
  check('selected project uses a row background instead of a trailing check', await filters.locator('.sf-project-choice').evaluateAll(choices => {
    const selected = choices.filter(el => el.getAttribute('aria-pressed') === 'true'), other = choices.find(el => el.getAttribute('aria-pressed') === 'false');
    const background = el => getComputedStyle(el).backgroundColor, rest = 'rgba(0, 0, 0, 0)';
    return selected.length === 1 && background(selected[0]) !== rest && background(selected[0]) !== background(other)
      && choices.every(el => el.querySelectorAll(':scope > svg').length === 0 && el.querySelector('.sf-project-path, .sf-project-name').parentElement.nextElementSibling === null);
  }));
  check('the selected project row uses the same fill as the active filter button', await filters.locator('.sf-project-choice[aria-pressed=true]').evaluate(el => getComputedStyle(el).backgroundColor) === activeFills.filter);
  await filters.getByRole('button', { name: 'All projects', exact: true }).click();
  await filters.waitFor({ state: 'detached' });
  const openProject = async () => { if (await projectMenu.count()) return; await design.click({ button: 'right' }); await context.getByRole('button', { name: 'Project', exact: true }).click(); await projectMenu.waitFor(); };
  await openProject();
  await projectMenu.getByRole('button', { name: 'Rename project', exact: true }).click();
  await projectMenu.getByRole('textbox', { name: 'Project name', exact: true }).fill('Renamed test project');
  await projectMenu.getByRole('textbox', { name: 'Project name', exact: true }).press('ArrowLeft');
  check('Left Arrow moves the rename caret without closing the Project submenu or losing its draft', await projectMenu.getByRole('textbox', { name: 'Project name', exact: true }).inputValue() === 'Renamed test project' && await projectMenu.getByRole('textbox', { name: 'Project name', exact: true }).evaluate(el => el.selectionStart === el.value.length - 1));
  await projectMenu.getByRole('textbox', { name: 'Project name', exact: true }).press('Enter');
  await design.locator('.sf-project-name').filter({ hasText: 'Renamed test project' }).waitFor();
  check('Project rename saves through native RPC and exact readback updates sibling cards', await page.evaluate(() => {
    const f = window.hermesT3SidebarHarness;
    return f.calls.some(call => call[0] === 'requestProfile' && call[2] === 'projects.update' && call[3].name === 'Renamed test project') && f.calls.some(call => call[0] === 'requestProfile' && call[2] === 'projects.get');
  }) && await page.locator('[data-session-id="approval"] .sf-project-name').innerText() === 'Renamed test project');
  await openProject();
  await projectMenu.getByRole('button', { name: 'Rename project', exact: true }).click();
  await projectMenu.getByRole('textbox', { name: 'Project name', exact: true }).fill('hermes-t3sidebar');
  await projectMenu.getByRole('button', { name: 'Save project rename', exact: true }).click();
  await design.locator('.sf-project-name').filter({ hasText: 'hermes-t3sidebar' }).waitFor();
  await openProject();
  await projectMenu.getByRole('button', { name: 'Project color: Lime', exact: true }).click();
  await page.waitForFunction(() => window.hermesT3SidebarHarness.control.rows.find(row => row.id === 'design').project.color === '#78c318');
  check('Project color selector tints the actual card icon after verified save', await design.locator('.sf-project-icon').evaluate(el => el.style.color !== '' && getComputedStyle(el).color !== getComputedStyle(el.parentElement).color));
  await openProject();
  check('all selectable icons follow project color without tinting the action icons', await projectMenu.locator('.sf-project-submenu').evaluate(el => {
    const probe = document.createElement('span'); probe.style.color = el.style.getPropertyValue('--sf-project-color'); el.append(probe);
    const color = getComputedStyle(probe).color; probe.remove();
    const glyphs = [...el.querySelectorAll('.sf-project-icons [data-codicon]')];
    return glyphs.length > 0 && glyphs.every(icon => getComputedStyle(icon).color === color) && [...el.querySelectorAll('.sf-menu-tool svg')].every(icon => getComputedStyle(icon).color !== color);
  }));
  await projectMenu.getByRole('button', { name: 'Project icon: chip', exact: true }).hover();
  check('project glyph hover retains the chosen color', await projectMenu.getByRole('button', { name: 'Project icon: chip', exact: true }).evaluate(el => getComputedStyle(el).color === 'rgb(120, 195, 24)'));
  check('palette has two aligned hue rows of golden-ratio portrait rectangles and no visible labels', await projectMenu.locator('.sf-project-colors').evaluate(el => {
    const buttons = [...el.querySelectorAll('button')], half = buttons.length / 2, bright = buttons.slice(0, half), dark = buttons.slice(half), rect = node => node.getBoundingClientRect();
    return buttons.length > 0 && Number.isInteger(half) && !el.innerText.trim() && buttons.every(button => Math.abs(rect(button).height / rect(button).width - (1 + Math.sqrt(5)) / 2) < .01) && dark.every((button, i) => Math.abs(rect(button).x - rect(bright[i]).x) < .1 && rect(button).y > rect(bright[i]).y);
  }));
  await shoot(projectMenu, { path: join(screenshotDir, 'project-appearance.png') });
  await page.setViewportSize({ width: 480, height: 400 });
  // Popover placement follows the resize asynchronously, so poll the measured bounds instead of reading them after a fixed number of frames.
  check('appearance menu remains inside a narrow short viewport with no horizontal clipping', await eventually(page, el => {
    const r = el.getBoundingClientRect(), body = el.querySelector('.sf-project-submenu');
    return innerWidth === 480 && innerHeight === 400 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && body.scrollWidth <= body.clientWidth;
  }, await projectMenu.elementHandle()));
  await projectMenu.getByRole('button', { name: 'Default icon', exact: true }).scrollIntoViewIfNeeded();
  check('categorized icon picker stays scrollable through its final row on a short viewport', await projectMenu.getByRole('button', { name: 'Project icon: music', exact: true }).isVisible() && await projectMenu.getByRole('button', { name: 'Default icon', exact: true }).isVisible());
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Filter sessions', exact: true }).click();
  await page.evaluate(() => {
    window.fixtureFallbackMenus = 0;
    window.fixtureContextCoordinator = event => {
      const trigger = event.target.closest('[data-hermes-context-menu-trigger], [data-slot="context-menu-trigger"]');
      if (trigger && !trigger.hasAttribute('data-zone-body')) return;
      event.stopPropagation(); window.fixtureFallbackMenus++;
    };
    window.addEventListener('contextmenu', window.fixtureContextCoordinator, true);
  });
  // Native Button overwrites `data-slot`, so project actions need the independent SDK marker.
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).evaluate(el => el.setAttribute('data-slot', 'button'));
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).click({ button: 'right' });
  await projectMenu.waitFor();
  check('filter right-click claims ownership before the native capture-phase fallback', await page.evaluate(() => window.fixtureFallbackMenus === 0));
  await checkFades('project menu', page, ['.sf-menu-heading', '.sf-menu-path']);
  await projectMenu.getByRole('button', { name: 'Project icon: law', exact: true }).click();
  await page.locator('[data-session-id="readme"] [data-codicon="law"]').waitFor();
  await page.keyboard.press('Escape');
  const docsChoice = filters.getByRole('button', { name: 'Filter by docs', exact: true });
  await docsChoice.focus(); await page.keyboard.press('Shift+F10'); await projectMenu.waitFor();
  await projectMenu.getByRole('button', { name: 'Rename project', exact: true }).click();
  const projectName = projectMenu.getByRole('textbox', { name: 'Project name', exact: true });
  await projectName.fill('Docs renamed'); await projectName.press('ArrowLeft');
  check('filter project rename preserves text caret navigation', await projectName.evaluate(el => el.selectionStart === el.value.length - 1));
  await projectName.press('Enter');
  await page.locator('[data-session-id="readme"] .sf-project-name').filter({ hasText: 'Docs renamed' }).waitFor();
  await page.keyboard.press('Escape');
  await filters.getByRole('button', { name: 'Filter by Docs renamed', exact: true }).click({ button: 'right' }); await projectMenu.waitFor();
  await projectMenu.getByRole('button', { name: 'Rename project', exact: true }).click();
  await projectName.fill('docs'); await projectName.press('Enter');
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).click({ button: 'right' }); await projectMenu.waitFor();
  await projectMenu.getByRole('button', { name: 'Project color: Brown', exact: true }).click();
  await page.waitForFunction(() => window.hermesT3SidebarHarness.control.rows.find(row => row.id === 'readme').project.color === '#864e08');
  // The card re-renders after the saved project refetches, so wait for its colour rather than sampling it once.
  check('filter project color edit persists the exact approved brown', await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-session-id="readme"] .sf-project-icon')).color === 'rgb(134, 78, 8)', null, { timeout: 30000 }).then(() => true, () => false));
  await page.keyboard.press('Escape');
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).click({ button: 'right' }); await projectMenu.waitFor();
  await projectMenu.getByRole('button', { name: 'No color', exact: true }).click();
  await page.keyboard.press('Escape');
  await filters.getByRole('button', { name: 'Filter by docs', exact: true }).click({ button: 'right' }); await projectMenu.waitFor();
  await projectMenu.getByRole('button', { name: 'Default icon', exact: true }).click();
  await page.evaluate(() => window.removeEventListener('contextmenu', window.fixtureContextCoordinator, true));
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await openProject(); await projectMenu.getByRole('button', { name: 'No color', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-session-id="design"] .sf-project-icon').style.color);
  await openProject(); await projectMenu.getByRole('button', { name: 'Project icon: rocket', exact: true }).click();
  await design.locator('[data-codicon="rocket"]').waitFor();
  await openProject();
  await projectMenu.getByRole('button', { name: 'Project icon: rocket', exact: true }).click();
  await design.locator('[data-codicon="folder"]').waitFor();
  check('reselecting the chosen icon clears to the default glyph', !await design.locator('[data-codicon="rocket"]').count());
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await design.click({ button: 'right' }); await context.getByRole('button', { name: 'Project', exact: true }).focus(); await page.keyboard.press('ArrowRight');
  await projectMenu.waitFor(); await projectMenu.getByRole('button', { name: 'Rename project', exact: true }).focus(); await page.keyboard.press('ArrowLeft');
  check('Project submenu opens with Right and closes with Left without dismissing session actions', !await projectMenu.count() && await context.count() === 1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Simulate missing backend' }).click();
  await page.locator('.sf-strip-summary', { hasText: 'Backend unavailable, read-only browsing' }).waitFor();
  await checkFades('status strip', page, ['.sf-strip-summary']);
  await page.getByRole('button', { name: 'Restore mock backend' }).click();
  await page.locator('[data-session-id="design"] [aria-label="Archive session"]').waitFor({ state: 'attached' });

  await page.evaluate(() => { window.hermesT3SidebarHarness.control.dropArchiveWrite = true; });
  await design.hover(); await archive.click();
  await page.getByRole('alert').filter({ hasText: 'native_archive_verification_failed' }).waitFor();
  check('dropped native write stays Ready, reports failed readback, and creates no Undo', await page.locator('section[aria-label="Ready"] [data-session-id="design"]').count() === 1 && await noUndo());
  await page.evaluate(() => { window.hermesT3SidebarHarness.control.dropArchiveWrite = false; });
  await page.getByRole('button', { name: 'Simulate runtime failure' }).click();
  await page.locator('.sf-strip li', { hasText: 'Runtime status unavailable' }).waitFor({ state: 'attached' });
  await page.locator('[data-session-id="archived"]').hover();
  check('native archived Unarchive remains enabled during runtime outage; Snooze absent', !await page.locator('[data-session-id="archived"] [aria-label="Unarchive session"]').isDisabled() && !await page.locator('[data-session-id="archived"] [aria-label="Snooze session"]').count());
  await page.locator('[data-session-id="archived"] [aria-label="Unarchive session"]').click();
  await page.locator('section[aria-label="Ready"] [data-session-id="archived"]').waitFor();
  check('Unarchive during runtime outage has no Undo banner', await noUndo());
  await page.getByRole('button', { name: 'Restore runtime status', exact: true }).click();
  await page.locator('[data-session-id="archived"] [aria-label="Archive session"]').waitFor({ state: 'attached' });
  await page.waitForFunction(() => !document.querySelector('[data-session-id="archived"] [aria-label="Archive session"]').disabled);
  await page.locator('[data-session-id="archived"]').hover();
  await page.locator('[data-session-id="archived"] [aria-label="Archive session"]').click();
  await page.locator('section[aria-label="Archived"] [data-session-id="archived"]').waitFor();
  check('native archival remains available after runtime recovers without an Undo toast', await noUndo());
  check('no user-visible legacy settlement words', !await page.locator('body').innerText().then(text => /\bsettle(?:d)?\b/i.test(text)));
  await checkPersistentTrigger('New session', 'New session project');
  await page.getByRole('button', { name: 'New session', exact: true }).click();
  await page.getByRole('button', { name: 'New session in hermes-t3sidebar', exact: true }).waitFor();
  check('project picker icons have no filled background', await page.locator('.sf-project-choice .sf-project-icon').evaluateAll(icons => icons.length > 0 && icons.every(icon => getComputedStyle(icon).backgroundColor === 'rgba(0, 0, 0, 0)')));
  const projectChoice = page.getByRole('button', { name: 'New session in hermes-t3sidebar', exact: true });
  check('project picker aligns icon before project name', await projectChoice.evaluate(el => {
    const icon = el.querySelector('.sf-project-icon').getBoundingClientRect(), name = el.querySelector('.sf-project-details').getBoundingClientRect();
    return icon.right <= name.left && Math.abs(icon.top + icon.height / 2 - name.top - name.height / 2) < 2;
  }));
  await page.getByRole('button', { name: 'New session in hermes-t3sidebar', exact: true }).click();
  await page.waitForFunction(() => window.hermesT3SidebarHarness.control.composerCwd === '/projects/hermes-t3sidebar');
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.metadata.sessions.design = { state: 'active', pinned: false, woke_at: Date.now() / 1000 - 60, updated_at: Date.now() / 1000 - 60 };
    fixture.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'idle', last_active: Date.now() / 1000 });
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await design.locator('.sf-status[data-status="woke"]').waitFor();
  check('durable wake marker shows purple Woke with icon and bold title', await design.evaluate(el => {
    const badge = el.querySelector('.sf-status'), probe = document.createElement('span'); probe.style.color = 'var(--sf-purple)'; badge.append(probe);
    const expected = getComputedStyle(probe).color; probe.remove();
    return badge.textContent === 'Woke' && badge.querySelector('svg') !== null && getComputedStyle(badge).color === expected && Number(getComputedStyle(el.querySelector('.sf-row-title')).fontWeight) >= 600;
  }));
  await design.locator('.sf-open').click();
  await design.locator('.sf-status[data-status="woke"]').waitFor({ state: 'detached' });
  check('reading acknowledges exact wake marker without a new Undo banner', await page.evaluate(() => window.hermesT3SidebarHarness.control.metadata.sessions.design.woke_at === null) && await noUndo());
  await design.click({ button: 'right' });
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByRole('textbox', { name: 'Session title', exact: true }).fill('Renamed sidebar thread');
  check('rename submit is a checkmark beside the field, without Save rename text', await page.getByRole('button', { name: 'Save rename', exact: true }).evaluate(el => {
    const field = el.parentElement.querySelector('input'), button = el.getBoundingClientRect(), input = field.getBoundingClientRect();
    return el.textContent === '' && el.querySelector('svg') !== null && button.left >= input.right && Math.abs(button.top + button.height / 2 - input.top - input.height / 2) < 2;
  }));
  await page.getByRole('button', { name: 'Save rename', exact: true }).click();
  await design.locator('.sf-row-title').filter({ hasText: 'Renamed sidebar thread' }).waitFor();
  check('live-thread Rename saves through the companion and the confirmed title renders', await page.evaluate(() => { const calls = window.hermesT3SidebarHarness.calls; return calls.filter(call => call[0] === 'rest' && call[1] === '/sessions/design/title' && call[2]?.method === 'POST').length === 1 && !calls.some(call => call[2] === 'session.title'); }));
  await page.mouse.move(1100, 850);
  const focusedBackground = await design.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.drafts = { design: 'SYNTHETIC unsent composer text' };
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar-drafts'] });
  });
  await page.waitForFunction(() => document.querySelector('[data-session-id="design"]')?.dataset.hasDraft === 'true');
  check('focused session with composer text keeps its ordinary selected background', await design.evaluate(el => getComputedStyle(el).backgroundColor) === focusedBackground);
  await page.locator('[data-session-id="readme"] .sf-open').click();
  await page.waitForFunction(() => document.querySelector('[data-session-id="design"]')?.dataset.current === 'false');
  await page.mouse.move(1100, 850);
  check('unfocused unsent composer text gives the card a dim yellow background off hover', await design.evaluate(el => {
    const probe = document.createElement('span'); probe.style.backgroundColor = 'color-mix(in srgb,var(--ui-yellow) 10%,transparent)'; el.append(probe);
    const expected = getComputedStyle(probe).backgroundColor, actual = getComputedStyle(el).backgroundColor; probe.remove();
    return actual === expected;
  }));
  await design.locator('.sf-open').click();
  await page.mouse.move(1100, 850);
  check('returning to a drafted session immediately removes its draft tint while retaining draft presence', await design.getAttribute('data-has-draft') === 'true' && await design.evaluate(el => getComputedStyle(el).backgroundColor) === focusedBackground);
  const clearedReads = await page.evaluate(() => window.hermesT3SidebarHarness.calls.length);
  await page.evaluate(() => { window.hermesT3SidebarHarness.control.drafts.design = ''; });
  // The focused composer is read every two seconds; wait for a read of this card after the edit, however late, and for its result.
  check('focused composer polling still tracks draft clearing', await eventually(page, start => document.querySelector('[data-session-id="design"]')?.dataset.hasDraft === 'false'
    && window.hermesT3SidebarHarness.calls.slice(start).some(call => call[0] === 'getDraft' && call[1] === 'design'), clearedReads));
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.live.push({ id: 'runtime-synthetic-draft', session_key: 'synthetic-runtime-draft', source: 'desktop', status: 'idle', message_count: 0,
      cwd: '/synthetic/robot', project: { id: 'robot', name: 'Draft robot', icon: 'tools', color: '#ff6000', cwd: '/synthetic/robot' }, provider: 'anthropic' });
    fixture.host.state.focusedStoredSessionId.set('synthetic-runtime-draft');
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  const runtimeDraft = page.locator('[data-session-id="synthetic-runtime-draft"]');
  check('new runtime-only empty session stays hidden with no draft prompt', !await runtimeDraft.count());
  const typedReads = await page.evaluate(() => window.hermesT3SidebarHarness.calls.length);
  await page.evaluate(() => { window.hermesT3SidebarHarness.control.mountedDrafts['synthetic-runtime-draft'] = 'PRIVATE unsent robot prompt'; });
  check('typing in a hidden empty session reveals its card through ordinary focused composer polling', await eventually(page, start => document.querySelector('[data-session-id="synthetic-runtime-draft"]')?.dataset.hasDraft === 'true'
    && window.hermesT3SidebarHarness.calls.slice(start).some(call => call[0] === 'getDraft' && call[1] === 'synthetic-runtime-draft'), typedReads) && await runtimeDraft.locator('.sf-row-title').textContent() === 'New session');
  check('zero-message draft card paints its native project color', await runtimeDraft.locator('.sf-project-icon').evaluate(el => getComputedStyle(el).color === 'rgb(255, 96, 0)'));
  await page.evaluate(() => { window.hermesT3SidebarHarness.control.mountedDrafts['synthetic-runtime-draft'] = ''; });
  await runtimeDraft.waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.rows = fixture.control.rows.filter(row => row.id !== 'synthetic-runtime-draft');
    fixture.control.live = fixture.control.live.filter(row => row.session_key !== 'synthetic-runtime-draft');
    fixture.host.state.focusedStoredSessionId.set('design');
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.rows.push({ id: 'synthetic-new-empty', title: 'Untitled session', message_count: 0, preview: '', project: null, source: 'desktop' });
    fixture.control.drafts['synthetic-new-empty'] = 'Unsent fixture task';
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  const empty = page.locator('[data-session-id="synthetic-new-empty"]');
  await empty.waitFor();
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    localStorage.setItem('hermes.plugin.hermes-t3sidebar.working-details', 'true');
    fixture.queryClient.setQueryData(['hermes-t3sidebar-preferences', 'working-details'], true);
    fixture.control.live.find(row => row.session_key === 'design').running_subagents = 2;
    fixture.control.metadata.runs = { design: { started_at: Date.now() / 1000 - 300, ended_at: Date.now() / 1000 - 240 } };
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.locator('[data-section="working"] [data-session-id="design"]').waitFor();
  check('idle parent with running subagents shows blue Working counted from its last turn start and stays dimmed', await design.getAttribute('data-working') === 'true' && await design.locator('.sf-status').textContent() === '+2Working: 2 subagents running5m');
  check('idle parent draws the dashed ring, then a regular-weight +2 touching it and before the bold elapsed time', await design.locator('.sf-status').evaluate(el => {
    const ring = el.querySelector('svg[data-status-icon=working]').getBoundingClientRect(), count = el.querySelector('.sf-subagents').getBoundingClientRect(), time = el.querySelector('.sf-working-duration').getBoundingClientRect();
    const centre = rect => rect.top + rect.height / 2;
    return el.dataset.agent === 'false' && el.querySelectorAll('svg path').length === 8 && Math.abs(count.left - ring.right) <= 0.5
      && time.left - count.right >= 3 && Math.abs(centre(count) - centre(time)) <= 1
      && getComputedStyle(el.querySelector('.sf-subagents')).fontWeight === '400' && getComputedStyle(el.querySelector('.sf-working-duration')).fontWeight === '600';
  }));
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.live.find(row => row.session_key === 'design').compacting = true;
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.waitForFunction(() => document.querySelector('[data-session-id="design"] .sf-status')?.dataset.compacting === 'true');
  check('a compacting card draws the pinched ring, centred, with +2 touching it and its own hover detail', await design.locator('.sf-status').evaluate(el => {
    const ring = el.querySelector('svg[data-status-icon=working]').getBoundingClientRect(), count = el.querySelector('.sf-subagents').getBoundingClientRect(), tokens = el.closest('.sf-card-meta').querySelector('.sf-token').getBoundingClientRect();
    const centre = rect => rect.top + rect.height / 2;
    return el.querySelectorAll('svg path').length === 6 && ring.width === 13 && Math.abs(centre(ring) - centre(tokens)) <= 1 && Math.abs(count.left - ring.right) <= 0.5
      && el.querySelector('.sf-sr').textContent === 'Working: Compacting context · 2 subagents running' && el.closest('.sf-open').dataset.sfTip.endsWith('\nCompacting context · 2 subagents running');
  }));
  await shoot(design, { path: join(screenshotDir, 'compacting-card.png') });
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.live.find(row => row.session_key === 'design').compacting = false;
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.waitForFunction(() => document.querySelector('[data-session-id="design"] .sf-status')?.dataset.compacting === undefined);
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.live.find(row => row.session_key === 'design').running_subagents = 0;
    delete fixture.control.metadata.runs;
    localStorage.removeItem('hermes.plugin.hermes-t3sidebar.working-details');
    fixture.queryClient.setQueryData(['hermes-t3sidebar-preferences', 'working-details'], false);
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.locator('[data-section="active"] [data-session-id="design"]').waitFor();
  check('last child completion returns idle parent to Ready without completion-event bookkeeping', await design.getAttribute('data-working') === 'false' && !await design.locator('.sf-status').count());
  const deleteCalls = await page.evaluate(() => window.hermesT3SidebarHarness.calls.length);
  await empty.click({ button: 'right' });
  await page.getByRole('button', { name: 'Delete session', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Delete session?', exact: true });
  check('right-click Delete opens a destructive modal naming the empty session before any write', await deleteDialog.isVisible() && /New session.*cannot be undone/i.test(await deleteDialog.innerText()) && await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).getAttribute('data-destructive') === 'true'
    && !await page.evaluate(start => window.hermesT3SidebarHarness.calls.slice(start).some(call => call[0] === 'rest' && /\/delete$/.test(call[1])), deleteCalls));
  await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  check('cancelling Delete preserves the empty session', await empty.isVisible() && !await deleteDialog.count());
  await empty.click({ button: 'right' }); await page.getByRole('button', { name: 'Delete session', exact: true }).click();
  await page.evaluate(() => { window.hermesT3SidebarHarness.control.dropDelete = true; });
  await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await deleteDialog.getByRole('alert').waitFor();
  check('a dropped Delete leaves the modal open with its verification error', await empty.isVisible() && /still exists/i.test(await deleteDialog.innerText()));
  await page.evaluate(() => { window.hermesT3SidebarHarness.control.dropDelete = false; });
  const retryCalls = await page.evaluate(() => window.hermesT3SidebarHarness.calls.length);
  await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await empty.waitFor({ state: 'detached' }); await deleteDialog.waitFor({ state: 'detached' });
  check('confirmed Delete removes the card only after exact absent readback', await page.evaluate(start => {
    const fixture = window.hermesT3SidebarHarness, calls = fixture.calls.slice(start), path = '/sessions/synthetic-new-empty';
    const posted = calls.findIndex(call => call[0] === 'rest' && call[1] === `${path}/delete` && call[2]?.method === 'POST');
    return !fixture.control.rows.some(row => row.id === 'synthetic-new-empty') && posted >= 0 && calls.slice(posted + 1).some(call => call[0] === 'rest' && call[1] === `${path}/snapshot`);
  }, retryCalls));
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.rows.find(row => row.id === 'readme').unread = false;
    fixture.control.metadata.completions = { readme: { done_token: 'synthetic-server-turn', done_at: Date.now() / 1000 } };
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  const backendDone = page.locator('[data-session-id="readme"]');
  await backendDone.locator('.sf-status[data-status="done"]').waitFor();
  await page.mouse.move(1100, 850);
  check('backend-owned marker displays green Done and bold title without native unread or a client completion event', await backendDone.evaluate(el => {
    const badge = el.querySelector('.sf-status'), probe = document.createElement('span'); probe.style.color = 'var(--ui-green)'; el.append(probe);
    const green = getComputedStyle(probe).color; probe.remove();
    return badge.textContent === 'Done' && getComputedStyle(badge).color === green && Number(getComputedStyle(el.querySelector('.sf-row-title')).fontWeight) >= 600;
  }) && await page.evaluate(() => window.hermesT3SidebarHarness.control.rows.find(row => row.id === 'readme').unread === false));
  await shoot(page, { path: join(screenshotDir, 'done-backend-marker.png'), fullPage: true });
  await backendDone.locator('.sf-open').click();
  await backendDone.locator('.sf-status').waitFor({ state: 'detached' });
  await page.evaluate(() => window.hermesT3SidebarHarness.loadArchivePaginationFixtures());
  await page.locator('[data-session-id="synthetic-page-active-0"]').waitFor();
  await page.getByRole('button', { name: 'Archived (100)', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Browse older archives', exact: true }).click();
  await page.getByRole('button', { name: 'Archived (600)', exact: true }).waitFor();
  check('600 loaded archives retain their logical count without mounting 600 cards', await page.locator('[data-section="archived"] .sf-row').count() > 0 && await page.locator('[data-section="archived"] .sf-row').count() < 30);
  for (const motion of ['reduce', 'no-preference']) {
    await page.emulateMedia({ reducedMotion: motion });
    await page.getByRole('button', { name: 'Archived (600)', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-section="archived"]')?.dataset.closed === 'true');
    check(`600-archive ${motion} fold keeps body inert and mounted rows bounded`, await page.locator('[data-section="archived"] .sf-section-body').evaluate(el => el.inert) && await page.locator('[data-section="archived"] .sf-row').count() < 30);
    await page.getByRole('button', { name: 'Archived (600)', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-section="archived"]')?.dataset.closed === 'false');
    await page.waitForFunction(() => document.querySelector('[data-section="archived"] .sf-section-body')?.clientHeight > 100);
    check(`600-archive ${motion} reopen preserves bounded rows and restores its body`, !await page.locator('[data-section="archived"] .sf-section-body').evaluate(el => el.inert) && await page.locator('[data-section="archived"] .sf-row').count() < 30);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const lastLoadedArchive = await page.evaluate(() => window.hermesT3SidebarHarness.control.extra.slice(0, 600).map(row => row.id).sort((a, b) => a.localeCompare(b)).at(-1));
  await page.locator('[data-session-id="synthetic-page-active-0"] .sf-open').focus();
  await page.keyboard.press('End');
  await page.waitForFunction(id => document.activeElement?.closest('[data-session-id]')?.dataset.sessionId === id, lastLoadedArchive);
  check('End reaches an unmounted archive through full logical ordering', await page.locator('[data-section="archived"] .sf-row').count() < 30 && await page.locator('[data-section="archived"] .sf-section-body').evaluate(el => el.scrollTop > 0));
  await page.keyboard.press('Home');
  await page.waitForFunction(() => document.activeElement?.closest('[data-session-id]')?.dataset.sessionId === 'synthetic-page-active-0');
  check('Home returns from a virtual archive to the first Ready card', await page.locator('[data-section="active"] .sf-section-body').evaluate(el => el.scrollTop === 0));
  await page.getByRole('button', { name: 'Browse older archives', exact: true }).click();
  await page.getByRole('button', { name: 'Archived (601)', exact: true }).waitFor();
  await page.getByRole('searchbox').fill('archive page 600');
  await page.locator('[data-session-id="synthetic-page-archive-600"]').waitFor({ state: 'attached' });
  check('601st archive loads rich metadata independently of older active history', !await page.locator('[data-session-id="synthetic-page-active-500"]').count() && await page.locator('[data-session-id="synthetic-page-archive-600"] .sf-project-name').textContent() === 'Archive pagination');
  await page.getByRole('searchbox').fill('archive page 600');
  const oldArchive = page.locator('[data-session-id="synthetic-page-archive-600"]');
  await oldArchive.hover(); await oldArchive.getByRole('button', { name: 'Unarchive session', exact: true }).click();
  await page.locator('section[aria-label="Ready"] [data-session-id="synthetic-page-archive-600"]').waitFor();
  await oldArchive.hover(); await oldArchive.getByRole('button', { name: 'Archive session', exact: true }).click();
  await page.locator('section[aria-label="Archived"] [data-session-id="synthetic-page-archive-600"]').waitFor();
  check('601st archive Unarchive and rearchive re-read both shelves without banners', await noUndo());
  await page.evaluate(() => window.hermesT3SidebarHarness.loadDenseFixtures());
  await page.locator('[data-session-id="synthetic-active-000"]').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-session-id="synthetic-working-000"]')?.dataset.working === 'true');
  const fade = () => page.evaluate(() => Object.fromEntries(['active', 'working'].map(name => {
    const body = document.querySelector(`[data-section="${name}"] .sf-section-body`);
    return [name, { more: body.dataset.moreBelow, mask: getComputedStyle(body).maskImage }];
  })));
  const fadeTop = await fade();
  check('a scrollable list fades its bottom edge toward the next heading', fadeTop.active.more === 'true' && fadeTop.active.mask.includes('linear-gradient') && (fadeTop.working.more !== 'true' || fadeTop.working.mask.includes('linear-gradient')));
  await page.locator('[data-section="active"] .sf-section-body').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForFunction(() => document.querySelector('[data-section="active"] .sf-section-body').dataset.moreBelow === 'false');
  check('the fade disappears at the end of the list', (await fade()).active.mask === 'none');
  await page.locator('[data-section="active"] .sf-section-body').evaluate(el => { el.scrollTop = 0; });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const shelf of ['archived', 'working']) {
    const fold = await page.evaluate(async shelf => {
      const section = document.querySelector(`[data-section="${shelf}"]`), toggle = section.querySelector('.sf-section-toggle'), body = section.querySelector('.sf-section-body');
      const transitions = () => [section.parentElement, ...section.parentElement.children].flatMap(el => el.getAnimations())
        .filter(animation => animation instanceof CSSTransition && ['flex-grow', 'min-height', 'max-height'].includes(animation.transitionProperty));
      // Resolve from the fold's commit itself, before any frame can advance or finish the transitions it starts.
      const toggled = () => new Promise(resolve => {
        const observer = new MutationObserver(() => { observer.disconnect(); resolve(transitions()); });
        observer.observe(section, { attributes: true, attributeFilter: ['data-closed'] });
        toggle.click();
      });
      const sample = () => ({ height: section.getBoundingClientRect().height, body: body.getBoundingClientRect().height, masked: getComputedStyle(section).maskImage !== 'none',
        pinned: section.dataset.pinned === 'true', closed: section.dataset.closed, inert: body.inert, hidden: body.getAttribute('aria-hidden') });
      const halfway = async () => {
        const held = await toggled();
        held.forEach(animation => { animation.pause(); animation.currentTime = animation.effect.getComputedTiming().endTime / 2; });
        return { held, state: { ...sample(), transitions: held.length } };
      };
      const settle = async held => {
        held.filter(animation => animation.playState === 'paused').forEach(animation => animation.play());
        await Promise.all(held.map(animation => animation.finished.catch(() => {})));
        const deadline = performance.now() + 20000;
        while ((section.dataset.pinned || getComputedStyle(section).maskImage !== 'none') && performance.now() < deadline) await new Promise(requestAnimationFrame);
        return sample();
      };
      const open = sample(), closing = await halfway(), closed = await settle(closing.held), opening = await halfway(), reopened = await settle(opening.held);
      // Reverse each direction while its transitions are held halfway.
      const reversingClose = await halfway(), afterClose = await settle([...reversingClose.held, ...await toggled()]);
      await settle(await toggled());
      const reversingOpen = await halfway(), afterOpen = await settle([...reversingOpen.held, ...await toggled()]);
      const final = await settle(await toggled());
      return { open, closing: closing.state, closed, opening: opening.state, reopened, reversingClose: reversingClose.state, afterClose, reversingOpen: reversingOpen.state, afterOpen, final };
    }, shelf);
    console.log(`FOLD ${shelf}: ${JSON.stringify(fold)}`);
    const between = state => state.height > 31 && state.height < fold.open.height - 1;
    check(`${shelf} fold and unfold move only the section edge: the list keeps its height under a fading edge, then releases`,
      [fold.closing, fold.opening].every(state => between(state) && Math.abs(state.body - fold.open.body) < 1 && state.masked)
      && [fold.closed, fold.reopened].every(state => !state.pinned && !state.masked) && Math.abs(fold.reopened.body - fold.open.body) < 1);
    check(`${shelf} fold and unfold animate real category height, not just the chevron`, between(fold.closing) && between(fold.opening) && Math.abs(fold.closed.height - 30) < 1 && fold.closed.inert && fold.closed.hidden === 'true'
      && Math.abs(fold.reopened.height - fold.open.height) < 1 && !fold.reopened.inert && fold.reopened.hidden === null);
    check(`${shelf} rapid folding reversal settles expanded without inert or stuck content`, between(fold.reversingClose) && between(fold.reversingOpen)
      && fold.afterClose.closed === 'false' && !fold.afterClose.inert && Math.abs(fold.afterClose.height - fold.open.height) < 1
      && fold.afterOpen.closed === 'true' && fold.afterOpen.inert && Math.abs(fold.afterOpen.height - 30) < 1
      && fold.final.closed === 'false' && !fold.final.inert && Math.abs(fold.final.height - fold.open.height) < 1);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('reduced-motion disables category height transitions on their actual owners', await page.locator('.sf-shelves,[data-section="working"]').evaluateAll(els => els.every(el => getComputedStyle(el).transitionDuration === '0s')));
  for (const height of [400, 650]) {
    await page.locator('.harness-sidebar').evaluate((el, height) => { el.style.height = `${height}px`; }, height);
    await page.mouse.move(1100, 850);
    const layout = await page.locator('.sf').evaluate(el => {
      const rect = e => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      const scroll = el.querySelector('.sf-scroll');
      return { root: rect(el), list: rect(scroll), overflow: getComputedStyle(scroll).overflowY, listScrollHeight: scroll.scrollHeight, listHeight: scroll.clientHeight,
        toolbar: [...el.querySelector('.sf-header').children].map(rect), sections: [...el.querySelectorAll('.sf-section')].map(s => ({ name: s.dataset.section, rect: rect(s), header: s.querySelector('.sf-section-toggle') ? rect(s.querySelector('.sf-section-toggle')) : null, body: rect(s.querySelector('.sf-section-body')), scrollHeight: s.querySelector('.sf-section-body').scrollHeight, count: s.querySelectorAll('.sf-row').length })) };
    });
    check(`${height}px: logical Ready rows use a bounded viewport while small priority shelves retain all 20 rows`, layout.sections.find(s => s.name === 'active').count > 0 && layout.sections.find(s => s.name === 'active').count < 30 && layout.sections.filter(s => s.name !== 'active').every(s => s.count === 20));
    const crowded = height === 400;
    check(`${height}px: Pinned before headerless Ready, secondary headings fixed${crowded ? '' : ' and visible'}`, layout.sections.map(s => s.name).join(',') === 'pinned,active,working,snoozed,parked,archived' && layout.sections.slice(0, 2).every(s => !s.header) && layout.sections.slice(2).every(s => s.header.height === 30 && s.header.top >= layout.list.top && (crowded || s.header.bottom <= layout.root.bottom) && s.body.top >= s.header.bottom));
    if (crowded) {
      const floors = await page.locator('.sf-shelves').evaluate(el => ({ scrolls: el.scrollHeight > el.clientHeight + 1, overflow: getComputedStyle(el).overflowY, bodies: [...el.children].map(section => section.querySelector('.sf-section-body').getBoundingClientRect().height) }));
      check(`${height}px: the one-card floors exceed the pane, so the shelves scroll as a whole and every body still shows a whole card`, layout.overflow === 'hidden' && floors.scrolls && floors.overflow === 'auto' && floors.bodies.every(body => body >= 53.5));
    } else {
      check(`${height}px: no whole-list scrolling; all six bodies constrained`, layout.overflow === 'hidden' && layout.listScrollHeight <= layout.listHeight + 1 && layout.sections.every(s => s.body.height > 0 && s.body.bottom <= layout.list.bottom + 1 && s.scrollHeight > s.body.height));
      const shares = await page.locator('.sf-shelves').evaluate(el => ({ height: el.getBoundingClientRect().height, ...Object.fromEntries([...el.children].map(s => [s.dataset.section, s.getBoundingClientRect().height])) }));
      check(`${height}px: dense Ready takes its 40%, less what four headings and one card per shelf need, and constrained Working, Snoozed, Parked and Archived share the rest equally`, Math.abs(shares.active - Math.min(shares.height * .4, shares.height - 4 * 31 - 4 * 54)) <= 1.5
        && Math.max(shares.working, shares.snoozed, shares.parked, shares.archived) - Math.min(shares.working, shares.snoozed, shares.parked, shares.archived) <= 1 && layout.sections.every(s => s.body.height > 0));
    }
    // Wait for the filtered list itself, then for the shelf sizes it produces.
    await page.getByRole('searchbox').fill('SYNTHETIC snoozed');
    await page.waitForFunction(() => !document.querySelector('[data-section=active] .sf-row') && document.querySelector('[data-section=snoozed] .sf-row'));
    check(`${height}px: Snoozed grows past 40% into space nobody else needs`, await eventually(page, () => { const el = document.querySelector('.sf-shelves'); return el.querySelector('[data-section=snoozed]').getBoundingClientRect().height > el.getBoundingClientRect().height * .6; }));
    await page.getByRole('searchbox').fill('SYNTHETIC archived');
    await page.waitForFunction(() => !document.querySelector('[data-section=active] .sf-row') && !document.querySelector('[data-section=snoozed] .sf-row') && document.querySelector('[data-section=archived] .sf-row'));
    check(`${height}px: Archived stops at 40%, leaving blank space under Ready with headings at the bottom`, await eventually(page, () => {
      const el = document.querySelector('.sf-shelves'), shelves = el.getBoundingClientRect(), archived = el.querySelector('[data-section=archived]').getBoundingClientRect();
      return Math.abs(archived.height - shelves.height * .4) <= 1 && Math.abs(archived.bottom - shelves.bottom) <= 1 && el.querySelector('[data-section=archived]').querySelectorAll('.sf-row').length === 20;
    }));
    await page.getByRole('searchbox').fill('');
    await page.waitForFunction(() => document.querySelector('[data-section=active] .sf-row') && document.querySelectorAll('[data-section=snoozed] .sf-row').length === 20);
    check(`${height}px: dense Snoozed gets the same two-card minimum before Archived`, await page.locator('[data-section="snoozed"]').evaluate(el => {
      const grid = el.parentElement.getBoundingClientRect().height;
      // Chromium quantizes flex sizes to 1/64px; round the expected minimum down to that precision.
      return el.getBoundingClientRect().height >= Math.floor(Math.min(30 + 2 * 54, grid * .15 - 1) * 64) / 64;
    }));
    check(`${height}px: dense Parked gets the same two-card minimum`, await page.locator('[data-section="parked"]').evaluate(el => {
      const grid = el.parentElement.getBoundingClientRect().height;
      return el.getBoundingClientRect().height >= Math.floor(Math.min(30 + 2 * 54, grid * .15 - 1) * 64) / 64;
    }));
    check(`${height}px: toolbar single line and Search left of Filter and New session`, layout.toolbar.length === 3 && layout.toolbar.every(r => Math.abs((r.top + r.bottom) / 2 - (layout.toolbar[0].top + layout.toolbar[0].bottom) / 2) < 2) && layout.toolbar.every((r, i, arr) => !i || arr[i-1].right <= r.left));
    for (const section of ['pinned', 'active', 'working', 'snoozed', 'parked', 'archived']) {
      await page.locator('.sf-section-body').evaluateAll(els => els.forEach(el => { el.scrollTop = 0; }));
      const body = page.locator(`[data-section="${section}"] .sf-section-body`);
      // Playwright hover can scroll the outer pane, contaminating inner-scroll measurements.
      await body.scrollIntoViewIfNeeded();
      const before = await page.locator('.sf-section-body').evaluateAll(els => els.map(el => ({ top: el.getBoundingClientRect().top, scroll: el.scrollTop })));
      await body.hover(); await page.mouse.wheel(0, 280);
      await page.waitForFunction(section => document.querySelector(`[data-section="${section}"] .sf-section-body`).scrollTop > 0, section);
      const after = await page.locator('.sf-section-body').evaluateAll(els => els.map(el => ({ top: el.getBoundingClientRect().top, scroll: el.scrollTop })));
      const index = ['pinned', 'active', 'working', 'snoozed', 'parked', 'archived'].indexOf(section);
      check(`${height}px: ${section} wheel scroll isolated`, after[index].scroll > 0 && after.every((r, i) => Math.abs(r.top - before[i].top) < 1 && (i === index || r.scroll === before[i].scroll)));
    }
    await page.locator('.sf-section-body').evaluateAll(els => els.forEach(el => { el.scrollTop = 0; }));
    const first = page.locator('[data-session-id="synthetic-active-000"] .sf-open');
    await first.focus();
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowDown');
    check(`${height}px: keyboard navigation scrolls only owning Ready body`, await page.locator('.sf-section-body').evaluateAll(els => els.every(el => el.closest('[data-section]').dataset.section === 'active' ? el.scrollTop > 0 : el.scrollTop === 0)));
    const readyScroll = await page.locator('[data-section="active"] .sf-section-body').evaluate(el => el.scrollTop);
    await page.keyboard.press('End');
    check(`${height}px: keyboard cross-category End scrolls only destination Archived`, await page.locator('.sf-section-body').evaluateAll((els, readyScroll) => els.every(el => {
      const section = el.closest('[data-section]').dataset.section;
      return section === 'archived' ? el.scrollTop > 0 : section === 'active' ? el.scrollTop === readyScroll : el.scrollTop === 0;
    }), readyScroll));
    await page.locator('.sf-section-body, .sf-shelves').evaluateAll(els => els.forEach(el => { el.scrollTop = 0; }));
    const card = page.locator('[data-session-id="synthetic-active-000"]');
    const metadata = await card.locator('.sf-card-meta').boundingBox(), title = await card.locator('.sf-row-title').boundingBox();
    // Registered CSS lengths compute to pixels, so the 1.5em fade is 21px at a 14px font size.
    const fadeState = el => { const style = getComputedStyle(el); return { cut: style.getPropertyValue('--sf-cut'), start: style.getPropertyValue('--sf-fade-start'), end: style.getPropertyValue('--sf-fade-end'), left: el.scrollLeft, max: el.scrollWidth - el.clientWidth, overflow: style.textOverflow, mask: style.maskImage, transition: style.transitionProperty }; };
    const cardTitle = card.locator('.sf-row-title');
    // Scrolling the windowed list back remounts this card, and its scroll-driven `--sf-cut` updates a frame later.
    await page.waitForFunction(el => getComputedStyle(el).getPropertyValue('--sf-cut') === (el.scrollWidth > el.clientWidth ? '1' : '0'), await cardTitle.elementHandle(), { timeout: 20000 });
    const rest = await cardTitle.evaluate(fadeState);
    check(`${height}px: 54px two-line card; cut title fades only at its right edge, below metadata`, (await card.boundingBox()).height === 54 && metadata.y + metadata.height <= title.y && rest.overflow === 'clip' && rest.mask !== 'none' && rest.max > 0 && rest.left === 0 && rest.cut === '1' && rest.start === '0px' && rest.end === '21px');
    check(`${height}px: card text lines use a centered 1px gap without changing line heights`, await card.locator('.sf-open').evaluate(el => {
      const meta = el.querySelector('.sf-card-meta').getBoundingClientRect(), title = el.querySelector('.sf-row-title').getBoundingClientRect(), bounds = el.getBoundingClientRect();
      return getComputedStyle(el).rowGap === '1px' && meta.height === 19 && title.height === 19 && title.top - meta.bottom === 1 && Math.abs((meta.top + title.bottom) / 2 - (bounds.top + bounds.bottom) / 2) < 1;
    }));
    await card.hover(); const action = await card.locator('.sf-hover').boundingBox(), titleHovered = await card.locator('.sf-row-title').boundingBox();
    check(`${height}px: hover actions cover exactly the metadata line, clear of the title, title unaffected`, Math.abs(action.y - metadata.y) < .5 && action.height === metadata.height && action.y + action.height <= titleHovered.y && JSON.stringify(titleHovered) === JSON.stringify(title));
    await page.mouse.move(1100, 850);
    await shoot(page.locator('.harness-sidebar'), { path: join(screenshotDir, `dense-${height}.png`) });
    console.log(`LAYOUT ${height}: ${JSON.stringify(layout)}`);
  }
  await page.locator('.harness-sidebar').evaluate(el => { el.style.height = '850px'; });
  // Pinned keeps everything above the 450px it leaves the shelves, so a taller pane only gives them room without pins.
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness; fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-pinned-'));
    fixture.switchScope('roomy-shelves'); await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  await page.waitForFunction(() => document.querySelector('[data-section="pinned"]')?.dataset.populated === 'false' && document.querySelectorAll('[data-section="parked"] .sf-row').length > 0);
  await page.mouse.move(1100, 850);
  const roomy = await page.locator('.sf-shelves').evaluate(el => ({ height: el.getBoundingClientRect().height, ...Object.fromEntries([...el.children].map(s => [s.dataset.section, s.getBoundingClientRect().height])) }));
  const roomyShelves = [roomy.working, roomy.snoozed, roomy.parked, roomy.archived];
  check('850px: with room for every one-card floor, dense Ready takes its full 40% and the four shelves share the rest equally', roomy.height - 4 * 31 - 4 * 54 > roomy.height * .4
    && Math.abs(roomy.active - roomy.height * .4) <= 1.5 && Math.max(...roomyShelves) - Math.min(...roomyShelves) <= 1);

  for (const count of [0, 1, 2]) {
    await page.locator('.harness-sidebar').evaluate(el => { el.style.height = '1800px'; });
    await page.evaluate(async count => {
      const fixture = window.hermesT3SidebarHarness; fixture.loadDenseFixtures();
      fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-pinned-') || Number(row.id.slice(-3)) < count);
      fixture.switchScope(`sparse-pinned-${count}`);
      await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
    }, count);
    await page.waitForFunction(count => (document.querySelector('[data-section="pinned"]')?.querySelectorAll('.sf-row').length || 0) === count, count);
    if (count === 1) check('Pinned uses natural flex sizing rather than a calculated grid track', await page.locator('[data-section="pinned"]').evaluate(el => getComputedStyle(el.parentElement).display === 'flex' && getComputedStyle(el).flexGrow === '0' && !el.parentElement.style.gridTemplateRows));
    if (!count) check('empty Pinned reserves no space and Ready starts at the top', await page.locator('[data-section="pinned"]').evaluate(el => el.getBoundingClientRect().height === 0 && !el.querySelector('.sf-row')) && await page.locator('.sf-scroll').evaluate(list => Math.abs(list.getBoundingClientRect().top - list.querySelector('[data-section="active"]').getBoundingClientRect().top) <= 1));
    else check(`Pinned with ${count} cards shrinks to content without blank space and touches Ready`, await page.locator('[data-section="pinned"]').evaluate((el, count) => Math.abs(el.getBoundingClientRect().height - 6 - count * 54) <= 1 && Math.abs(el.nextElementSibling.getBoundingClientRect().top - el.getBoundingClientRect().bottom) <= .5, count));
  }

  for (const count of [0, 1, 2]) {
    await page.locator('.harness-sidebar').evaluate(el => { el.style.height = '1000px'; });
    await page.evaluate(async count => {
      const fixture = window.hermesT3SidebarHarness; fixture.loadDenseFixtures();
      // An oversized Pinned group would dominate the available height and hide other shelves' intrinsic sizing.
      fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-pinned-') || Number(row.id.slice(-3)) < 2);
      // A fourth full shelf takes the share Working needs for its two cards; this check is about Working shrinking to its own content.
      fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-parked-'));
      fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-working-') || Number(row.id.slice(-3)) < count);
      const ids = new Set(fixture.control.rows.map(row => row.id));
      fixture.control.live = fixture.control.live.filter(row => ids.has(row.session_key));
      fixture.switchScope(`sparse-working-${count}`);
      await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
    }, count);
    await page.waitForFunction(count => document.querySelector('[data-section="working"]')?.querySelectorAll('.sf-row').length === count, count);
    check(`Working with ${count} cards shrinks to content without blank space`, await page.locator('[data-section="working"]').evaluate((el, count) => Math.abs(el.getBoundingClientRect().height - (30 + count * 54)) <= 1, count));
    check(`Working ${count}: CSS flex sizes it from its content, with no inline size`, await page.locator('[data-section="working"]').evaluate(el => getComputedStyle(el.parentElement).display === 'flex' && !el.style.height && !el.style.maxHeight && !el.parentElement.style.gridTemplateRows));
    if (!count) check('empty Working retains only its 30px header and no scroll-body footprint', await page.locator('[data-section="working"]').evaluate(el => el.querySelector('.sf-section-toggle').getBoundingClientRect().height === 30 && el.querySelector('.sf-section-body').getBoundingClientRect().height === 0));
    if (count === 2) {
      await page.locator('.harness-sidebar').evaluate(el => { el.style.height = '1800px'; });
      const css = await page.addStyleTag({ content: '[data-section="working"] .sf-row{height:70px}' });
      check('Working follows actual CSS content height without recalculating JavaScript row geometry', await page.locator('[data-section="working"]').evaluate(el => Math.abs(el.getBoundingClientRect().height - 170) <= 1));
      await css.evaluate(el => el.remove());
    }
  }
  await page.evaluate(() => window.hermesT3SidebarHarness.loadDenseFixtures());
  await page.waitForFunction(() => document.querySelector('[data-section="working"]')?.querySelectorAll('.sf-row').length === 20);
  for (const banner of ['none', 'error']) {
    if (banner === 'error') {
      await page.evaluate(() => { window.hermesT3SidebarHarness.control.archiveError = true; });
      const card = page.locator('[data-session-id="synthetic-active-001"]');
      await card.hover();
      await card.getByRole('button', { name: 'Archive session', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'fixture archive unavailable' }).waitFor();
      await page.evaluate(() => { window.hermesT3SidebarHarness.control.archiveError = false; });
    }

    // A 300px list probes the shelf minimums at the fit boundary with an error note.
    const footerHeight = await page.locator('.sf-footer').evaluate(el => el.getBoundingClientRect().height);
    for (const base of [300, 350, 400]) {
      const height = base + footerHeight;
      await page.locator('.harness-sidebar').evaluate((el, height) => { el.style.height = `${height}px`; }, height);
      const geometry = await page.locator('.sf-scroll').evaluate(list => {
        const bounds = list.getBoundingClientRect(), shelves = list.querySelector('.sf-shelves');
        const inside = el => { const r = el.getBoundingClientRect(); return r.top >= bounds.top && r.bottom <= bounds.bottom + 1; };
        const scrolls = shelves.scrollHeight > shelves.clientHeight + 1;
        const headers = [...list.querySelectorAll('.sf-section-toggle')], bodies = [...shelves.querySelectorAll('.sf-section-body')], pinned = list.querySelector('[data-section=pinned] .sf-section-body');
        const visible = () => headers.every(el => el.getBoundingClientRect().height === 30 && (scrolls || inside(el))) && bodies.every(el => el.getBoundingClientRect().height >= 53.5 && el.scrollHeight > el.clientHeight && (scrolls || inside(el)))
          && (!pinned || pinned.getBoundingClientRect().height > 0 && inside(pinned));
        const top = visible();
        shelves.scrollTop = shelves.scrollHeight;
        const last = [...shelves.children].at(-1), reachable = !scrolls || inside(last.querySelector('.sf-section-toggle')) && inside(last.querySelector('.sf-section-body'));
        shelves.scrollTop = 0;
        return {
          fits: list.scrollHeight <= list.clientHeight + 1, scrolls,
          tightCards: [...list.querySelectorAll('.sf-open')].every(el => {
            const meta = el.querySelector('.sf-card-meta').getBoundingClientRect(), title = el.querySelector('.sf-row-title').getBoundingClientRect();
            return el.closest('.sf-row').getBoundingClientRect().height === 54 && getComputedStyle(el).rowGap === '1px' && meta.height === 19 && title.height === 19 && title.top - meta.bottom === 1;
          }),
          shelves: top && reachable
        };
      });
      console.log(`SHORT ${base}px ${banner}: ${JSON.stringify(geometry)}`);
      check(`${base}px list pane (+${footerHeight}px footer)${banner === 'error' ? ' with error' : ''}: whole-card shelves fit, or scroll as a whole with every heading and body reachable, without outer clipping`, geometry.fits && geometry.shelves);
      check(`${base}px list pane ${banner}: tight card text preserves 54px rows and 19px lines`, geometry.tightCards);
      check(`${base}px list pane ${banner}: no Undo or dismiss-Undo controls`, await noUndo());
      if (base === 300 && banner === 'error') await shoot(page.locator('.harness-sidebar'), { path: join(screenshotDir, 'short-300-error.png') });
    }
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.reload();
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.home = '/home/fixture';
    fixture.control.projects = [
      { id: 'p_multi', label: 'Multi workspace', path: '/home/fixture/main', icon: 'tools', repos: [{ path: '/home/fixture/main' }, { path: '/home/fixture/second' }] },
      { id: 'p_single', label: 'Single workspace', path: '/srv/shared', icon: 'repo' }
    ];
    fixture.control.projectCatalog = [{ id: 'p_multi', name: 'Multi workspace', icon: 'tools', color: null, archived: false, folders: [{ path: '/home/fixture/main' }, { path: '/home/fixture/second' }] }];
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  for (const [trigger, dialogName, prefix] of [['Filter sessions', 'Session filters', 'Filter by'], ['New session', 'New session project', 'New session in']]) {
    await page.getByRole('button', { name: trigger, exact: true }).click();
    const picker = page.getByRole('dialog', { name: dialogName, exact: true });
    await picker.getByRole('button', { name: `${prefix} Multi workspace: ~/second`, exact: true }).waitFor();
    await checkFades(`${trigger} picker`, page, ['.sf-project-path']);
    check(`${trigger} uses context-menu-density rows and compact folder spacing`, await picker.locator('.sf-project-choice').evaluateAll(rows => rows.every(row => Math.abs(row.getBoundingClientRect().height - 24) < .1) && [...document.querySelectorAll('.sf-project-group')].every(group => {
      const choices = [...group.querySelectorAll('.sf-project-choice')];
      return choices.slice(1).every((row, index) => Math.abs(row.getBoundingClientRect().top - choices[index].getBoundingClientRect().bottom) < .1);
    })));
    check(`${trigger} single-folder path is on the right of its name on the same line`, await picker.getByRole('button', { name: `${prefix} Single workspace`, exact: true }).evaluate(row => {
      const name = row.querySelector('.sf-project-name').getBoundingClientRect(), path = row.querySelector('.sf-project-path').getBoundingClientRect();
      return name.right < path.left && Math.abs(name.top - path.top) < .1 && getComputedStyle(row.querySelector('.sf-project-path')).textAlign === 'right';
    }));
    if (prefix === 'Filter by') check('All projects icon and label align exactly with project icons and labels', await picker.evaluate(el => {
      const all = el.querySelector('[aria-label="All projects"]'), project = el.querySelector('.sf-project-heading');
      return ['.sf-project-icon', '.sf-project-name'].every(selector => Math.abs(all.querySelector(selector).getBoundingClientRect().left - project.querySelector(selector).getBoundingClientRect().left) < .1);
    }));
    check(`${trigger} paths use the dimmed theme color`, await picker.locator('.sf-project-path').evaluateAll(nodes => nodes.every(node => {
      const probe = document.createElement('span'); probe.style.color = 'var(--ui-text-tertiary)'; node.append(probe);
      const expected = getComputedStyle(probe).color; probe.remove();
      return getComputedStyle(node).color === expected && getComputedStyle(node).fontWeight === '400';
    })));
    const heading = picker.getByRole('button', { name: 'Project Multi workspace', exact: true });
    const beforeCreate = await page.evaluate(() => window.hermesT3SidebarHarness.calls.filter(call => call[2] === 'session.create').length);
    const box = await heading.boundingBox(); await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await heading.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('Space');
    check(`${trigger} multi-path heading cannot select by mouse or keyboard`, await picker.isVisible() && await heading.getAttribute('aria-disabled') === 'true' && await page.getByRole('button', { name: 'Filter sessions', exact: true }).getAttribute('data-filtered') === 'false' && await page.evaluate(() => window.hermesT3SidebarHarness.calls.filter(call => call[2] === 'session.create').length) === beforeCreate);
    await heading.locator('.sf-project-name').click({ button: 'right', force: true });
    await projectMenu.waitFor();
    check(`${trigger} non-selectable heading still opens its project menu, with Filter and Copy on each folder`, await projectMenu.locator('.sf-menu-heading').textContent() === 'Multi workspace' && await projectMenu.getByRole('button', { name: 'Rename project', exact: true }).isEnabled()
      && await projectMenu.locator('.sf-project-head').evaluate(head => { const paths = [...head.querySelectorAll('.sf-menu-path')]; return paths.length > 1 && paths.every(path => !path.previousElementSibling.querySelector('button').disabled && !path.nextElementSibling.querySelector('button').disabled); }));
    await page.keyboard.press('Escape');
    await shoot(picker, { path: join(screenshotDir, `${prefix === 'Filter by' ? 'filter' : 'new-session'}-project-picker.png`) });
    await page.keyboard.press('Escape');
  }
  await page.evaluate(async () => {
    const fixture = window.hermesT3SidebarHarness;
    fixture.control.projects = [
      { id: 'p_many', label: 'Many folders', icon: 'tools', repos: Array.from({ length: 6 }, (_, i) => ({ path: `/home/fixture/worktrees/folder-${i}` })) },
      ...Array.from({ length: 48 }, (_, i) => ({ id: `p_dense_${i}`, label: `Workspace ${String(i).padStart(2, '0')}`, path: `/home/fixture/Documents/a-deliberately-long-project-folder-name-${i}`, icon: 'repo' }))
    ];
    await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
  });
  // Desktop inputs may lack the harness's global `border-box` reset.
  const contentBox = await page.addStyleTag({ content: 'input{box-sizing:content-box}' });
  for (const [trigger, dialogName] of [['Filter sessions', 'Session filters'], ['New session', 'New session project']]) {
    for (const [width, height] of [[1200, 900], [360, 320]]) {
      await page.setViewportSize({ width, height });
      await page.getByRole('button', { name: trigger, exact: true }).click();
      const picker = page.getByRole('dialog', { name: dialogName, exact: true });
      await picker.getByRole('button', { name: 'Project Many folders', exact: true }).waitFor();
      // Popover placement follows the resize asynchronously, so poll the measured bounds instead of reading them after a fixed number of frames.
      check(`${trigger} at ${width}x${height}: search and popup stay inside their bounds without a global box-sizing reset`, await eventually(page, ([el, width, height]) => {
        const box = el.getBoundingClientRect(), body = el.querySelector('.sf-project-picker'), input = body.querySelector('input'), r = input.getBoundingClientRect(), b = body.getBoundingClientRect(), style = getComputedStyle(body);
        return innerWidth === width && innerHeight === height && box.left >= 0 && box.right <= innerWidth + .5 && box.top >= 0 && box.bottom <= innerHeight + .5 && body.scrollWidth <= body.clientWidth && getComputedStyle(input).boxSizing === 'border-box' && r.left >= b.left + parseFloat(style.paddingLeft) - .5 && r.right <= b.right - parseFloat(style.paddingRight) + .5;
      }, [await picker.elementHandle(), width, height]));
      check(`${trigger} at ${width}x${height}: six-folder group keeps all rows compact`, await picker.locator('.sf-project-group').evaluate(el => el.querySelectorAll('.sf-project-folder').length === 6 && Math.abs(el.getBoundingClientRect().height - 7 * 24) < .5));
      if (height === 900) check(`${trigger} uses a taller list instead of the former 360px cap`, await picker.locator('.sf-project-options').evaluate(el => el.clientHeight > 560 && el.scrollHeight > el.clientHeight));
      const before = await picker.getByRole('searchbox', { name: 'Search projects' }).boundingBox();
      await picker.locator('.sf-project-options').hover(); await page.mouse.wheel(0, 700);
      await page.waitForFunction(() => document.querySelector('.sf-project-options')?.scrollTop > 0);
      const after = await picker.getByRole('searchbox', { name: 'Search projects' }).boundingBox();
      check(`${trigger} at ${width}x${height}: only choices scroll while search stays fixed`, Math.abs(before.y - after.y) < .1 && await picker.evaluate(el => el.scrollTop === 0 && el.querySelector('.sf-project-picker').scrollTop === 0));
      await picker.locator('.sf-project-options').evaluate(el => { el.scrollTop = 0; });
      await shoot(picker, { path: join(screenshotDir, `${trigger === 'Filter sessions' ? 'filter' : 'new-session'}-project-dense-${height}.png`) });
      if (height === 900) {
        await picker.evaluate(el => el.style.setProperty('--radix-popover-content-available-height', '280px'));
        check(`${trigger} honors the native popover available-height limit`, await picker.locator('.sf-project-picker').evaluate(el => el.getBoundingClientRect().height <= 280 && el.querySelector('.sf-project-options').clientHeight > 0));
      }
      await page.keyboard.press('Escape');
    }
  }
  await contentBox.evaluate(el => el.remove());
}

async function metadataSection() {
  {
    const meta = await browser.newPage({ viewport: { width: 900, height: 760 } });
    meta.on('pageerror', error => errors.push(error));
    // Metadata motion is caught in the commit that starts it and held, so each phase is read at a chosen animation time instead of by frame timing.
    await meta.addInitScript(() => {
      window.__metaScripted = node => node ? node.getAnimations({ subtree: true }).filter(animation => !(animation instanceof CSSAnimation || animation instanceof CSSTransition)) : [];
      window.__until = (find, what) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error(`${what} not seen within 20s`)); }, 20000);
        const observer = new MutationObserver(() => { const found = find(); if (!found) return; clearTimeout(timer); observer.disconnect(); resolve(found); });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      });
      window.__hold = (root, when = () => true) => window.__until(() => {
        const found = window.__metaScripted(document.querySelector(root));
        if (!found.length || !when()) return null;
        found.forEach(animation => animation.pause());
        return found;
      }, `animation under ${root}`);
    });
    await meta.addInitScript(installSlotHolder);
    await meta.emulateMedia({ reducedMotion: 'no-preference' });
    await meta.goto(`http://127.0.0.1:${server.address().port}`);
    await meta.waitForSelector('[data-session-id="root"][data-working=true]');
    const held = (root, act, probe, times, when = '() => true') => meta.evaluate(async ({ root, act, probe, times, when }) => {
      const hold = window.__hold(root, new Function(`return (${when})()`)), read = new Function(`return (${probe})()`);
      await new Function(`return (${act})()`)();
      const animations = await hold;
      const samples = times.map(time => { animations.forEach(animation => { animation.currentTime = time; }); return read(); });
      animations.forEach(animation => animation.finish());
      return samples;
    }, { root, act, probe, times, when });
    const calls = () => meta.evaluate(() => window.hermesT3SidebarHarness.calls.length);
    const open = await meta.evaluate(() => document.querySelector('[data-section=active] .sf-row').dataset.sessionId);
    const card = `[data-session-id="${open}"]`;
    const quiet = selector => meta.waitForFunction(selector => !window.__metaScripted(document.querySelector(selector)).length, selector, { timeout: 20000 });
    const opened = await calls();
    await meta.locator(`${card} .sf-open`).click();
    await meta.waitForSelector(`${card}[data-current=true]`);
    // Start from a completed composer read of the opened card, so the edits below are seen by later reads.
    await meta.waitForFunction(([id, start]) => window.hermesT3SidebarHarness.calls.slice(start).some(call => call[0] === 'getDraft' && call[1] === id), [open, opened], { timeout: 20000 });
    await quiet(`${card} .sf-card-meta`);
    const pencil = `() => { const row = document.querySelector('${card}'), marks = row.querySelectorAll('.sf-draft-mark'), mark = marks[marks.length - 1];
      return { time: row.querySelector('.sf-time').getBoundingClientRect().left, marks: marks.length, labelled: row.querySelectorAll('.sf-draft-mark[aria-label]').length, opacity: mark ? Number(getComputedStyle(mark).opacity) : null, width: mark ? mark.getBoundingClientRect().width : null }; }`;
    const rest = await meta.evaluate(`(${pencil})()`);
    // The pencil's room opens over 200ms, then the pencil fades in over 160ms.
    const [sliding, fading] = await held(`${card} .sf-card-meta`, `() => { window.hermesT3SidebarHarness.control.mountedDrafts['${open}'] = 'typing'; }`, pencil, [100, 280], `() => !!document.querySelector('${card} .sf-draft-mark')`);
    const typed = await meta.evaluate(`(${pencil})()`);
    check('typing on the open card first slides the time aside, with the pencil invisible, then fades the pencil in', sliding.marks === 1 && sliding.width > 1 && sliding.width < 12 && sliding.opacity === 0 && sliding.time < rest.time - 1 && sliding.time > typed.time + 1
      && fading.width > 12.5 && fading.opacity > 0.1 && fading.opacity < 0.9 && typed.opacity === 1 && Math.abs(typed.width - 13) < 0.5);
    // The leaving pencil fades over 120ms, then its room closes over 200ms.
    const [fadingOut, closing] = await held(`${card} .sf-card-meta`, `() => { window.hermesT3SidebarHarness.control.mountedDrafts['${open}'] = ''; }`, pencil, [60, 220], `() => !!document.querySelector('${card} .sf-meta-leaving')`);
    check('emptying the composer fades the pencil out first, then closes its room, and removes the unlabelled copy', fadingOut.marks === 1 && !fadingOut.labelled && fadingOut.width > 12.5 && fadingOut.opacity > 0.1 && fadingOut.opacity < 0.9
      && closing.marks === 1 && closing.opacity === 0 && closing.width > 1 && closing.width < 12
      && await eventually(meta, ([card, time]) => { const row = document.querySelector(card); return !row.querySelector('.sf-draft-mark') && Math.abs(row.querySelector('.sf-time').getBoundingClientRect().left - time) < 0.5; }, [card, rest.time]));
    // Several second ticks remain before the minute, so a slow start cannot skip the same-width case.
    await meta.evaluate(() => { const fixture = window.hermesT3SidebarHarness; fixture.control.live.find(item => item.id === 'runtime-worker').turn_started_at = Date.now() / 1000 - 56; return fixture.queryClient.invalidateQueries(); });
    const label = '[data-session-id="root"] .sf-working-duration';
    const roll = `() => { const label = document.querySelector('${label}'), fx = label.querySelector('.sf-roll-fx'), fall = fx?.querySelector('.sf-roll-in');
      return { text: label.firstChild.nodeValue, width: label.getBoundingClientRect().width, hidden: getComputedStyle(label).webkitTextFillColor === 'rgba(0, 0, 0, 0)', fx: !!fx, fallLeft: fall?.getBoundingClientRect().left, fallTop: fall?.getBoundingClientRect().top }; }`;
    const rolled = () => meta.waitForFunction(label => !document.querySelector(label).querySelector('.sf-roll-fx'), label, { timeout: 20000 }).then(() => meta.evaluate(`(${roll})()`));
    // A tick drops its new characters over 200ms; a narrower value first slides its slot over 200ms and drops them 100ms later.
    const tick = await held(label, '() => {}', roll, [0, 100, 190], `() => /^\\d\\ds$/.test(document.querySelector('${label}').firstChild.nodeValue)`);
    const ticked = await rolled();
    check('a same-width tick drops its new digit straight down over the transparent label, without resizing it', tick.every(sample => sample.fx && sample.hidden && Math.abs(sample.width - ticked.width) < 0.1 && sample.fallLeft === tick[0].fallLeft) && tick.at(-1).fallTop > tick[0].fallTop);
    const minute = await held(label, '() => {}', roll, [0, 100, 250], `() => document.querySelector('${label}').firstChild.nodeValue === '1m'`);
    const minuted = await rolled();
    check('a narrower value slides its slot while the new characters only fall, and the overlay leaves once done', minute.every(sample => sample.fx && sample.fallLeft === minute[0].fallLeft) && minute[1].width < minute[0].width - 0.5 && minute[1].width > minuted.width + 0.5
      && !minuted.fx && !minuted.hidden && minuted.text === '1m');
    await meta.evaluate(() => { const fixture = window.hermesT3SidebarHarness; fixture.control.live.push({ id: 'runtime-pinned', session_key: 'pinned', status: 'working', turn_started_at: Date.now() / 1000 - 30 }); return fixture.queryClient.invalidateQueries(); });
    await meta.waitForSelector('[data-section=pinned] [data-session-id="pinned"] [data-status=working]');
    const pinnedTime = '[data-section=pinned] [data-session-id="pinned"] .sf-time';
    await quiet(pinnedTime);
    const badge = `() => { const time = document.querySelector('${pinnedTime}'), ghost = time.querySelector('.sf-meta-ghost'), fresh = [...time.children].find(child => !child.classList.contains('sf-meta-ghost'));
      return { ghost: ghost ? Number(getComputedStyle(ghost).opacity) : null, fresh: Number(getComputedStyle(fresh).opacity), age: fresh.classList.contains('sf-age'), width: time.getBoundingClientRect().width }; }`;
    const working = await meta.evaluate(`(${badge})()`);
    // The old badge fades over 120ms, then the slot slides over 200ms, then the new badge fades in.
    const [swapFade, swapSlide] = await held(pinnedTime, `() => { const fixture = window.hermesT3SidebarHarness; fixture.control.live.find(item => item.id === 'runtime-pinned').status = 'idle'; return fixture.queryClient.invalidateQueries(); }`, badge, [60, 220], `() => !!document.querySelector('${pinnedTime} .sf-meta-ghost')`);
    await meta.waitForFunction(selector => !document.querySelector(selector).querySelector('.sf-meta-ghost'), pinnedTime, { timeout: 20000 });
    const swapped = await meta.evaluate(`(${badge})()`);
    check('a Pinned card changing status fades the old badge out, slides its slot, then fades the new one in', swapFade.age && swapFade.ghost > 0.1 && swapFade.ghost < 0.9 && swapFade.fresh === 0 && Math.abs(swapFade.width - working.width) < 0.1
      && !swapSlide.ghost && swapSlide.fresh === 0 && swapSlide.width < working.width - 1 && swapSlide.width > swapped.width + 1 && swapped.fresh === 1 && swapped.ghost === null);
    // Desktop empties the composer before setting `awaitingResponse`.
    const draftShown = async () => {
      await meta.evaluate(id => { window.hermesT3SidebarHarness.control.mountedDrafts[id] = 'a prompt'; window.hermesT3SidebarHarness.host.state.awaitingResponse.set(false); }, open);
      // The pointer is still over the card, so hover actions can hide the draft marker.
      await meta.waitForSelector(`${card} .sf-draft-mark[aria-label]`, { state: 'attached', timeout: 20000 });
      await quiet(`${card} .sf-card-meta`);
    };
    const send = `() => { const fixture = window.hermesT3SidebarHarness; fixture.control.mountedDrafts['${open}'] = ''; fixture.host.state.awaitingResponse.set(true); }`;
    await draftShown();
    const hold = await meta.evaluate(async ({ card, send }) => {
      const sent = performance.now(), heldGhost = window.__until(() => document.querySelector(`${card} .sf-meta-leaving[data-held]`), 'held pencil');
      new Function(`return (${send})()`)();
      const ghost = await heldGhost, whole = { opacity: Number(getComputedStyle(ghost).opacity), labelled: ghost.hasAttribute('aria-label'), motion: window.__metaScripted(ghost).length };
      const leaving = await window.__until(() => !('held' in ghost.dataset) && window.__metaScripted(ghost).length ? window.__metaScripted(ghost) : null, 'released pencil');
      const heldFor = performance.now() - sent;
      leaving.forEach(animation => { animation.pause(); animation.currentTime = 60; });
      const fading = Number(getComputedStyle(ghost).opacity);
      leaving.forEach(animation => animation.finish());
      return { whole, heldFor, fading };
    }, { card, send });
    console.log(`META SEND HOLD: ${JSON.stringify(hold)}`);
    // The hold timer starts after the send, so it cannot release the pencil earlier than its two seconds, however busy the page is.
    check('a sent pencil without a new status stays whole for most of two seconds, then leaves', hold.whole.opacity === 1 && !hold.whole.labelled && !hold.whole.motion && hold.heldFor >= 1900 && hold.fading > 0.1 && hold.fading < 0.9
      && await eventually(meta, card => !document.querySelector(`${card} .sf-draft-mark`), card));
    const restore = await meta.evaluate(id => { const live = window.hermesT3SidebarHarness.control.live.find(item => item.session_key === id); return live && { status: live.status, turn_started_at: live.turn_started_at }; }, open);
    await draftShown();
    const moved = await meta.evaluate(async ({ card, open, send }) => {
      const pencils = root => root ? [...root.querySelectorAll('.sf-draft-mark')].map(mark => Number(getComputedStyle(mark).opacity)) : [];
      const state = () => {
        const row = document.querySelector(card), ghost = document.querySelector('[data-section=active] [data-exiting=true]');
        return { section: row.closest('.sf-section').dataset.section, slot: row.closest('.sf-slot').getBoundingClientRect().height, pencils: pencils(row), motion: window.__metaScripted(row.querySelector('.sf-card-meta')).length,
          ghost: ghost && { pencils: pencils(ghost), overlays: ghost.querySelectorAll('.sf-roll-fx,.sf-meta-ghost,[data-rolling]').length } };
      };
      const heldGhost = window.__until(() => document.querySelector(`${card} .sf-meta-leaving[data-held]`), 'held pencil');
      new Function(`return (${send})()`)();
      await heldGhost;
      const before = state();
      // Hold the card's move out of Ready halfway.
      window.__holdSlots();
      const slots = window.__until(() => document.querySelector(card)?.closest('.sf-section').dataset.section !== 'active' && document.querySelector('[data-section=active] [data-exiting=true]') ? true : null, 'card move');
      const fixture = window.hermesT3SidebarHarness, live = fixture.control.live.find(item => item.session_key === open);
      if (live) Object.assign(live, { status: 'working', turn_started_at: Date.now() / 1000 }); else fixture.control.live.push({ id: `runtime-${open}`, session_key: open, status: 'working', turn_started_at: Date.now() / 1000 });
      fixture.host.state.awaitingResponse.set(false);
      void fixture.queryClient.invalidateQueries();
      await slots;
      const growing = state();
      // Typing again while the card grows: a send-time read brings the pencil back mid-growth.
      const returning = window.__until(() => document.querySelector(`${card} .sf-draft-mark`), 'returning pencil');
      fixture.control.mountedDrafts[open] = 'more'; fixture.host.state.awaitingResponse.set(true);
      await returning;
      const returned = state();
      await window.__releaseSlots();
      return { before, growing, returned };
    }, { card, open, send });
    console.log(`META SEND MOVE: ${JSON.stringify(moved)}`);
    check('a sent pencil stays whole on its Ready card until the card moves', moved.before.section === 'active' && moved.before.pencils.join() === '1' && !moved.before.motion);
    check('the card folds out of Ready with its pencil whole and no number roll or status overlay', !!moved.growing.ghost && moved.growing.ghost.pencils.join() === '1' && !moved.growing.ghost.overlays);
    check('the card grows into its new category without metadata motion, even when its pencil returns meanwhile', [moved.growing, moved.returned].every(sample => sample.section !== 'active' && sample.slot > 0 && sample.slot < 53.5 && !sample.motion)
      && !moved.growing.pencils.length && moved.returned.pencils.length === 1);
    await meta.evaluate(([id, restore]) => { const fixture = window.hermesT3SidebarHarness, index = fixture.control.live.findIndex(item => item.session_key === id);
      if (restore) Object.assign(fixture.control.live[index], restore); else fixture.control.live.splice(index, 1);
      fixture.host.state.awaitingResponse.set(false); return fixture.queryClient.invalidateQueries(); }, [open, restore]);
    await meta.waitForSelector(`[data-section=active] ${card}`);
    // Reset to the seconds range; after one minute the timer only ticks once a minute.
    await meta.evaluate(() => { const fixture = window.hermesT3SidebarHarness; fixture.control.live.find(item => item.id === 'runtime-worker').turn_started_at = Date.now() / 1000 - 5; return fixture.queryClient.invalidateQueries(); });
    await meta.waitForFunction(label => /^\d+s$/.test(document.querySelector(label)?.firstChild.nodeValue), label);
    const caught = await meta.evaluate(async label => {
      const rolling = await window.__hold(label);
      rolling.forEach(animation => { animation.currentTime = 100; });
      const text = document.querySelector(label).firstChild.nodeValue, search = document.querySelector('input[aria-label="Search sessions"]');
      const leaving = window.__until(() => [...document.querySelectorAll('[data-exiting=true]')].find(ghost => ghost.querySelector('.sf-working-duration')), 'leaving card');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'zzzz-no-match');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      const ghost = await leaving;
      rolling.forEach(animation => animation.finish());
      return { text, shown: ghost.querySelector('.sf-working-duration').textContent, overlays: ghost.querySelectorAll('.sf-roll-fx,[data-rolling]').length };
    }, label);
    check('a card leaving mid-roll folds out with its new value and no roll overlay', caught.shown === caught.text && !caught.overlays);
    await meta.getByRole('searchbox').fill('');
    await meta.waitForSelector(label);
    await meta.emulateMedia({ reducedMotion: 'reduce' });
    // A roll already in flight can finish after reduced motion is enabled.
    await meta.waitForFunction(() => !document.getAnimations().some(animation => !(animation instanceof CSSAnimation || animation instanceof CSSTransition) && animation.effect?.target?.closest?.('.sf-card-meta')), null, { timeout: 20000 });
    // Every commit is inspected until both the pencil and a timer tick appear; an animation cannot end before the next frame, so none can go unseen.
    const still = await meta.evaluate(async ({ card, open, label }) => {
      const seen = { animations: 0, overlays: 0 }, from = document.querySelector(label).firstChild.nodeValue;
      const scripted = () => document.getAnimations().filter(animation => !(animation instanceof CSSAnimation || animation instanceof CSSTransition) && animation.effect?.target?.closest?.('.sf-card-meta')).length;
      const done = window.__until(() => {
        seen.animations += scripted(); seen.overlays += document.querySelectorAll('.sf-roll-fx, .sf-meta-ghost').length;
        return document.querySelector(label)?.firstChild.nodeValue !== from && document.querySelector(`${card} .sf-draft-mark`) ? true : null;
      }, 'reduced-motion pencil and tick');
      window.hermesT3SidebarHarness.control.mountedDrafts[open] = 'again';
      await done;
      return seen;
    }, { card, open, label });
    console.log(`META REDUCED: ${JSON.stringify(still)}`);
    check('reduced motion shows the pencil and ticks the timer without any metadata animation', !still.animations && !still.overlays);
    await meta.close();
  }
}

async function pagesSection() {
  {
    const motion = await browser.newPage({ viewport: { width: 900, height: 760 } });
    motion.on('pageerror', error => errors.push(error));
    await motion.addInitScript(installSlotHolder);
    await motion.emulateMedia({ reducedMotion: 'no-preference' });
    await motion.goto(`http://127.0.0.1:${server.address().port}`);
    await motion.waitForSelector('[data-session-id="root"][data-working=true]');
    await motion.waitForFunction(() => !document.getAnimations().some(animation => animation.effect?.target?.classList?.contains('sf-slot')));
    const sample = () => motion.evaluate(() => ({
      ghosts: [...document.querySelectorAll('[data-exiting=true]')].map(ghost => ({ height: ghost.getBoundingClientRect().height, inert: ghost.inert, hidden: ghost.getAttribute('aria-hidden'), ids: ghost.querySelectorAll('[data-session-id]').length })),
      entering: [...document.querySelectorAll('.sf-slot:not([data-exiting])')].map(slot => slot.getBoundingClientRect().height).filter(height => height > 0 && height < 53),
      rows: [...document.querySelectorAll('.sf-row')].every(row => Math.abs(row.getBoundingClientRect().height - 54) < .5),
      working: document.querySelector('[data-section=working]').getBoundingClientRect().height }));
    const rest = await sample();
    await motion.evaluate(() => window.__holdSlots());
    await motion.getByRole('searchbox').fill('zzzz-no-match');
    await motion.waitForFunction(() => document.querySelector('[data-section=working] [data-exiting=true]'), null, { timeout: 20000 });
    const leaving = await sample();
    check('search-removed cards collapse as inert, id-free ghosts while each card keeps its full height', leaving.ghosts.length > 0 && leaving.ghosts.every(ghost => ghost.height > 1 && ghost.height < 53 && ghost.inert && ghost.hidden === 'true' && !ghost.ids) && leaving.rows);
    check('content-sized Working shrinks with its leaving card instead of jumping', leaving.working > 31 && leaving.working < rest.working - 1);
    await motion.evaluate(() => window.__releaseSlots());
    check('exit ghosts are removed once collapsed', await eventually(motion, () => !document.querySelector('[data-exiting=true]')));
    await motion.evaluate(() => window.__holdSlots());
    await motion.getByRole('searchbox').fill('');
    await motion.waitForFunction(() => [...document.querySelectorAll('[data-section=working] .sf-slot:not([data-exiting])')].some(slot => { const height = slot.getBoundingClientRect().height; return height > 0 && height < 53; }), null, { timeout: 20000 });
    const returning = await sample();
    check('cards returning from search grow from a clipped slot and Working grows with them', returning.entering.length > 0 && returning.rows && returning.working > 31 && returning.working < rest.working - 1);
    await motion.evaluate(() => window.__releaseSlots());
    check('returned cards settle at their full stride', await eventually(motion, height => ![...document.querySelectorAll('.sf-slot:not([data-exiting])')].some(slot => { const box = slot.getBoundingClientRect().height; return box > 0 && box < 53; })
      && Math.abs(document.querySelector('[data-section=working]').getBoundingClientRect().height - height) < 1, rest.working));
    await motion.evaluate(() => window.__holdSlots());
    await motion.evaluate(async () => {
      const fixture = window.hermesT3SidebarHarness;
      const live = fixture.control.live.find(row => row.session_key === 'design');
      if (live) live.running_subagents = 2;
      else fixture.control.live.push({ id: 'runtime-design', session_key: 'design', status: 'idle', running_subagents: 2 });
      await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
    });
    await motion.waitForFunction(() => document.querySelector('[data-section=active] [data-exiting=true]') && document.querySelector('[data-section=working] [data-session-id="design"]'), null, { timeout: 20000 });
    const moving = await motion.evaluate(() => ({
      ghost: !!document.querySelector('[data-section=active] [data-exiting=true]'),
      slot: document.querySelector('[data-section=working] [data-session-id="design"]')?.closest('.sf-slot').getBoundingClientRect().height }));
    check('a card changing category collapses out of Ready and grows into Working', moving.ghost && moving.slot > 0 && moving.slot < 53);
    await motion.evaluate(() => window.__releaseSlots());
    await motion.close();
  }
  {
    // The hover dwell and the title glide run on page timers and animation frames, so a paused page clock steps them.
    const reveal = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    reveal.on('pageerror', error => errors.push(error.message));
    await reveal.clock.install();
    await reveal.emulateMedia({ reducedMotion: 'reduce' });
    await reveal.goto(`http://127.0.0.1:${server.address().port}`);
    await reveal.locator('[data-session-id="root"][data-working=true]').waitFor();
    await reveal.evaluate(() => window.hermesT3SidebarHarness.loadDenseFixtures());
    const card = reveal.locator('[data-session-id="synthetic-active-000"]'), cardTitle = card.locator('.sf-row-title');
    await card.waitFor();
    await reveal.waitForFunction(() => { const el = document.querySelector('[data-session-id="synthetic-active-000"] .sf-row-title'); return el.scrollWidth > el.clientWidth && getComputedStyle(el).getPropertyValue('--sf-cut') === '1'; });
    // Registered CSS lengths compute to pixels, so the 1.5em fade is 21px at a 14px font size; the fade lengths are CSS transitions, finished here to read their end values.
    const fadeState = () => cardTitle.evaluate(el => {
      for (const animation of el.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
      const style = getComputedStyle(el);
      return { reveal: el.dataset.reveal ?? null, start: style.getPropertyValue('--sf-fade-start'), end: style.getPropertyValue('--sf-fade-end'), left: el.scrollLeft, max: el.scrollWidth - el.clientWidth, transition: style.transitionProperty };
    });
    const box = await card.boundingBox();
    const over = () => reveal.mouse.move(box.x + box.width / 2, box.y + box.height / 2), away = () => reveal.mouse.move(1100, 850);
    await reveal.clock.pauseAt(await reveal.evaluate(() => Date.now()) + 1000);
    await over(); await reveal.clock.runFor(1000);
    check('reduced motion leaves a hovered cut title at its start', (await fadeState()).left === 0);
    await away();
    await reveal.emulateMedia({ reducedMotion: 'no-preference' });
    await over();
    const dwell = await fadeState();
    // The reveal starts 350ms after the pointer arrives and scrolls at 120px per second.
    await reveal.clock.runFor(300);
    const waiting = await fadeState(), glide = dwell.max * 1000 / 120;
    await reveal.clock.runFor(50 + Math.round(glide / 2));
    const moving = await fadeState();
    await reveal.clock.runFor(Math.round(glide / 2) + 100);
    const end = await fadeState();
    await away();
    const leaving = await fadeState();
    await reveal.clock.runFor(400);
    const back = await fadeState();
    console.log(`TITLE REVEAL: ${JSON.stringify({ dwell, waiting, moving, end, leaving, back })}`);
    check('hover reveal waits, then scrolls a cut title with its left edge fading in and the right fade kept until its end shows', dwell.transition.includes('--sf-fade-start') && dwell.transition.includes('--sf-fade-end') && dwell.max > 0
      && [dwell, waiting].every(state => state.reveal === null && state.left === 0 && state.start === '0px') && moving.reveal === 'moving' && moving.left > 8 && moving.left < moving.max - 8 && moving.start !== '0px' && moving.end === '21px'
      && end.reveal === 'end' && end.max - end.left < 1 && end.start === '21px' && end.end === '0px');
    check('leaving the card glides its title back with fades transitioning, ending with the right fade only', leaving.left > 0 && back.left === 0 && back.start === '0px' && back.end === '21px');
    await reveal.close();
  }
  {
    const focus = await browser.newPage({ viewport: { width: 900, height: 400 } });
    focus.on('pageerror', error => errors.push(error));
    await focus.emulateMedia({ reducedMotion: 'reduce' });
    await focus.goto(`http://127.0.0.1:${server.address().port}`);
    await focus.locator('[data-session-id="root"][data-working=true]').waitFor();
    await focus.evaluate(async () => {
      const fixture = window.hermesT3SidebarHarness;
      fixture.control.rows = Array.from({ length: 12 }, (_, index) => ({ id: `focus-${index}`, title: `Focus probe ${index}`, message_count: 2, last_active: 100 - index }));
      fixture.control.extra = []; fixture.control.live = []; fixture.control.metadata = { version: 1, sessions: {} };
      fixture.host.state.focusedStoredSessionId.set(null);
      const composer = document.createElement('textarea'); composer.setAttribute('aria-label', 'Composer probe');
      document.querySelector('.harness-main').append(composer);
      await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
    });
    await focus.waitForFunction(() => document.querySelectorAll('[data-section=active] [data-session-id]').length === 12);
    const body = focus.locator('[data-section=active] .sf-section-body');
    check('small-list focus fixture is scrollable without windowing', await body.evaluate(el => el.scrollHeight > el.clientHeight) && await focus.locator('[data-section=active] .sf-row').count() === 12);
    for (const [id, key, scrollToEnd, outside] of [
      ['focus-11', 'End', false, 'Search sessions'],
      ['focus-11', 'ArrowDown', false, 'Composer probe'],
      ['focus-0', 'Home', true, 'Search sessions'],
      ['focus-0', 'ArrowUp', true, 'Composer probe'],
      ['focus-0', 'Home', false, 'Search sessions']
    ]) {
      await focus.locator(`[data-session-id="${id}"] .sf-open`).focus();
      await body.evaluate(async (el, end) => { el.scrollTop = end ? el.scrollHeight : 0; await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); }, scrollToEnd);
      await focus.keyboard.press(key);
      check(`${key} reveals its already-focused small-list card`, await body.evaluate((el, last) => last ? el.scrollTop > 0 : el.scrollTop === 0, id === 'focus-11'));
      await focus.getByRole(outside === 'Search sessions' ? 'searchbox' : 'textbox', { name: outside, exact: true }).click();
      check(`${key} small-list reveal does not steal ${outside} focus on blur`, await focus.getByLabel(outside, { exact: true }).evaluate(el => document.activeElement === el));
    }
    await focus.close();
  }
  {
    const polish = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    polish.on('pageerror', error => errors.push(error.message));
    await polish.goto(`http://127.0.0.1:${server.address().port}/?hold=sessions`);
    await polish.locator('.sf-skeleton[role=status][aria-busy=true]').waitFor();
    const skeleton = await polish.evaluate(() => {
      const cards = [...document.querySelectorAll('.sf-skeleton-card')].map(el => el.getBoundingClientRect());
      return { heights: cards.map(box => box.height), top: cards[0].top, listTop: document.querySelector('.sf-scroll').getBoundingClientRect().top, shimmer: getComputedStyle(document.querySelector('.sf-skeleton-meta')).animationName, notes: document.querySelectorAll('.sf-note').length };
    });
    await polish.emulateMedia({ reducedMotion: 'reduce' });
    const stillShimmer = await polish.evaluate(() => getComputedStyle(document.querySelector('.sf-skeleton-meta')).animationName);
    await polish.evaluate(() => window.hermesT3SidebarRelease());
    await polish.locator('[data-section=active] .sf-row').first().waitFor();
    const stride = await polish.evaluate(() => document.querySelector('[data-section=active] .sf-row').getBoundingClientRect().height);
    console.log(`SKELETON: ${JSON.stringify({ skeleton, stillShimmer, stride })}`);
    check('first load shows skeleton cards with the real card stride at the top of the list, shimmering only without reduced motion', skeleton.heights.length === 3 && skeleton.heights.every(height => Math.abs(height - stride) < 0.5)
      && Math.abs(skeleton.top - skeleton.listTop) < 0.5 && skeleton.shimmer === 'sf-shimmer' && stillShimmer === 'none' && skeleton.notes === 0 && !await polish.locator('.sf-skeleton').count());

    const ring = id => polish.evaluate(key => { const row = document.querySelector(`[data-session-id="${key}"]`); return { shadow: getComputedStyle(row).boxShadow, outline: getComputedStyle(row.querySelector('.sf-open')).outlineStyle }; }, id);
    const ids = await polish.evaluate(() => [...document.querySelectorAll('[data-section=active] .sf-row')].map(row => row.dataset.sessionId));
    await polish.locator(`[data-session-id="${ids[0]}"] .sf-open`).click();
    const clicked = await ring(ids[0]);
    await polish.keyboard.press('ArrowDown');
    const keyed = await ring(ids[1]);
    await polish.locator(`[data-session-id="${ids[1]}"]`).hover();
    const hovered = await ring(ids[1]);
    await polish.keyboard.press('ArrowUp');
    const current = await ring(ids[0]);
    console.log(`FOCUS RING: ${JSON.stringify({ clicked, keyed, hovered, current })}`);
    const ringed = value => /0px 0px 0px 2px/.test(value.shadow) && value.outline === 'none';
    check('keyboard focus rings the whole card (also hovered and selected), without the inner rectangle, and a click shows no ring', !/0px 0px 0px 2px/.test(clicked.shadow) && ringed(keyed) && ringed(hovered) && ringed(current));
    await polish.keyboard.press('ArrowDown');
    await polish.locator('.mock-tip').waitFor();
    const focusTip = await polish.evaluate(key => ({ first: document.querySelector('.mock-tip span > span')?.textContent, left: document.querySelector('.mock-tip').getBoundingClientRect().left, right: document.querySelector(`[data-session-id="${key}"]`).getBoundingClientRect().right, titles: document.querySelectorAll('.sf .sf-row [title]').length }), ids[1]);
    check('a keyboard-focused card shows its details in the shared tooltip beside the pane, and cards carry no native titles', focusTip.left >= focusTip.right && !!focusTip.first && focusTip.titles === 0);
    await polish.getByRole('searchbox').click();
    check('leaving the card closes its tooltip', !await polish.locator('.mock-tip').count());

    const viewed = await polish.evaluate(() => document.querySelector('.sf-row[data-current=true]').dataset.sessionId);
    await polish.evaluate(key => { window.hermesT3SidebarHarness.control.mountedDrafts[key] = 'typing'; }, viewed);
    await polish.locator('.sf-row[data-current=true] .sf-draft-mark[aria-label="Unsent draft"]').waitFor({ timeout: 20000 });
    const tint = await polish.evaluate(() => { const row = document.querySelector('.sf-row[data-current=true]'), probe = document.createElement('span'); probe.style.background = 'var(--ui-bg-quaternary)'; row.append(probe); const selected = getComputedStyle(probe).backgroundColor; probe.remove(); return { background: getComputedStyle(row).backgroundColor, selected, height: row.getBoundingClientRect().height, mark: getComputedStyle(row.querySelector('.sf-draft-mark')).color }; });
    check('typing in the viewed session shows its pencil within one read, without the tint or a height change', tint.background === tint.selected && Math.abs(tint.height - stride) < 0.5);
    await polish.evaluate(key => { window.hermesT3SidebarHarness.control.mountedDrafts[key] = ''; }, viewed);
    check('emptying the viewed composer drops its pencil', await eventually(polish, () => !document.querySelector('.sf-row[data-current=true] .sf-draft-mark')));

    await polish.setViewportSize({ width: 1200, height: 460 });
    await polish.waitForFunction(() => innerHeight === 460);
    const floors = await polish.evaluate(() => {
      const shelves = document.querySelector('.sf-shelves');
      return [...document.querySelectorAll('.sf-shelves > .sf-section')].filter(section => section.dataset.closed !== 'true' && Number(section.style.getPropertyValue('--sf-count')) > 0).map(section => {
        const body = section.querySelector('.sf-section-body'), title = section.querySelector('.sf-row-title');
        return { section: section.dataset.section, body: body.getBoundingClientRect().height, titleInside: title.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom + 0.5 };
      }).concat([{ scrolls: shelves.scrollHeight > shelves.clientHeight, overflowY: getComputedStyle(shelves).overflowY }]);
    });
    console.log(`SHORT PANE FLOORS: ${JSON.stringify(floors)}`);
    const shelfFloors = floors.slice(0, -1), scrolling = floors.at(-1);
    check('in a short pane every populated open shelf shows at least one whole card, titles included', shelfFloors.length >= 3 && shelfFloors.every(item => item.body >= stride - 0.5 && item.titleInside));
    await polish.locator('.sf-shelves').evaluate(el => { el.scrollTop = el.scrollHeight; });
    const lowest = await polish.evaluate(() => { const shelves = document.querySelector('.sf-shelves').getBoundingClientRect(), sections = [...document.querySelectorAll('.sf-shelves > .sf-section')], last = sections.at(-1).getBoundingClientRect(); return last.bottom <= shelves.bottom + 0.5 && last.top >= shelves.top - 0.5; });
    check('when the floors exceed the pane, the shelves scroll as a whole and the lowest shelf is reachable', scrolling.overflowY === 'auto' && lowest);
    await shoot(polish.locator('.harness-sidebar'), { path: join(screenshotDir, 'short-460-floors.png') });
    await polish.setViewportSize({ width: 1200, height: 900 });

    const labelColor = name => polish.evaluate(section => getComputedStyle(document.querySelector(`[data-section=${section}] .sf-section-label`)).color, name);
    const accent = await labelColor('archived');
    await polish.getByRole('searchbox').fill('no-such-synthetic-session-5150');
    await polish.getByText('No matching sessions', { exact: true }).waitFor();
    const noMatch = await polish.evaluate(() => ({ below: document.querySelector('.sf-no-match').getBoundingClientRect().top - document.querySelector('.sf-header').getBoundingClientRect().bottom, buttons: [...document.querySelectorAll('.sf-no-match button')].map(node => node.textContent) }));
    const muted = await labelColor('archived');
    check('a search without matches says so directly under the search field, with no clear actions of its own', noMatch.below >= 0 && noMatch.below < 12 && !noMatch.buttons.some(text => /^Clear/.test(text)));
    check('zero-count shelf headings use a quiet neutral label instead of the accent', muted !== accent);
    await polish.getByRole('searchbox').fill('');

    await polish.getByRole('button', { name: 'Simulate missing backend' }).click();
    await polish.getByRole('button', { name: 'Simulate runtime failure' }).click();
    await polish.locator('.sf-strip-more').waitFor();
    const strip = await polish.evaluate(() => ({ count: document.querySelectorAll('.sf-strip').length, height: document.querySelector('.sf-strip').getBoundingClientRect().height, role: document.querySelector('.sf-strip').getAttribute('role'), notes: document.querySelectorAll('.sf-note[role=alert]').length,
      wait: [...document.querySelectorAll('.sf-wait')].map(el => getComputedStyle(el).display), unknown: [...document.querySelectorAll('.sf-open')].filter(el => /status unknown/.test(el.getAttribute('aria-label'))).length }));
    console.log(`STATUS STRIP: ${JSON.stringify(strip)}`);
    check('several problems make one single-line alert strip and the per-card "?" gives way to it, labels unchanged', strip.count === 1 && strip.height <= 26 && strip.role === 'alert' && strip.notes === 0 && strip.wait.length > 0 && strip.wait.every(value => value === 'none') && strip.unknown > 0);
    const folded = await polish.evaluate(() => { const fold = document.querySelector('.sf-strip-fold'), badge = fold?.querySelector('.sf-strip-more'), line = document.querySelector('.sf-strip-line').getBoundingClientRect();
      return { badge: badge?.textContent, badgeInFold: !!badge, foldAtEnd: !!fold && Math.abs(fold.getBoundingClientRect().right - line.right) < 1, items: document.querySelectorAll('.sf-strip-item').length };
    });
    check('folded, the count is a badge inside the fold button at the far right of the line', folded.badgeInFold && folded.badge === `+${folded.items - 1}` && folded.foldAtEnd);
    await polish.locator('.sf-strip-fold').click();
    const unfolded = await polish.evaluate(() => {
      const items = [...document.querySelectorAll('.sf-strip-item')].filter(item => item.checkVisibility()), boxes = items.map(item => item.getBoundingClientRect());
      const actions = items.map(item => item.querySelector('.sf-strip-action')).filter(Boolean).map(node => Math.round(node.getBoundingClientRect().right));
      return { visible: items.length, details: items.filter(item => item.querySelector('.sf-strip-detail')?.checkVisibility()).length, gaps: boxes.slice(1).map((box, i) => Math.round(box.top - boxes[i].bottom)), actions,
        expanded: document.querySelector('.sf-strip-fold').getAttribute('aria-expanded'), badge: !!document.querySelector('.sf-strip-more') };
    });
    console.log(`STATUS STRIP UNFOLDED: ${JSON.stringify(unfolded)}`);
    check('the strip unfolds every problem with its details, separated by space, actions aligned, badge gone', unfolded.expanded === 'true' && unfolded.visible >= 2 && unfolded.details === unfolded.visible && unfolded.gaps.every(gap => gap >= 8) && new Set(unfolded.actions).size <= 1 && !unfolded.badge);
    await shoot(polish.locator('.harness-sidebar'), { path: join(screenshotDir, 'status-strip.png') });
    await polish.getByRole('button', { name: 'Restore mock backend' }).click();
    await polish.getByRole('button', { name: 'Restore runtime status' }).click();
    await polish.locator('.sf-strip').waitFor({ state: 'detached' });
    await polish.close();
  }
  {
    const lines = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    lines.on('pageerror', error => errors.push(error.message));
    await lines.emulateMedia({ reducedMotion: 'reduce' });
    await lines.goto(`http://127.0.0.1:${server.address().port}`);
    await lines.locator('[data-session-id="pinned"]').waitFor();
    const measure = () => lines.locator('.sf-scroll').evaluate(list => {
      const el = list.querySelector('[data-section=pinned]'), rect = el.getBoundingClientRect(), outline = getComputedStyle(el, '::before');
      const row = el.querySelector('.sf-row'), last = [...el.querySelectorAll('.sf-row')].at(-1).getBoundingClientRect(), ready = list.querySelector('[data-section=active] .sf-row').getBoundingClientRect();
      const margin = parseFloat(getComputedStyle(row).borderTopWidth);
      const mark = el.querySelector(':scope > .sf-pinned-mark')?.getBoundingClientRect();
      const part = selector => { const node = row.querySelector(selector), box = node.getBoundingClientRect(); return { visible: getComputedStyle(node).display !== 'none' && box.height > 0, middle: box.top + box.height / 2 }; };
      return {
        height: rect.height, space: el.nextElementSibling.getBoundingClientRect().top - rect.bottom, readyGap: ready.top + margin - (rect.bottom - parseFloat(outline.bottom)), margin, row: row.getBoundingClientRect().height, rows: el.querySelectorAll('.sf-row').length,
        outline: outline.content !== 'none' && outline.borderTopWidth === '1px' && outline.zIndex === '-1' && getComputedStyle(el).isolation === 'isolate' && rect.left === ready.left && rect.width === ready.width,
        underBackgrounds: rect.top + parseFloat(outline.top) === row.getBoundingClientRect().top + margin && rect.bottom - parseFloat(outline.bottom) === last.bottom - margin,
        markOnBorder: !!mark && Math.abs(mark.top + mark.height / 2 - (rect.top + 7.5)) <= 1,
        ownPins: el.querySelectorAll('.sf-pin').length, stride: parseFloat(getComputedStyle(el.querySelector('.sf-section-body')).getPropertyValue('--sf-card-content')),
        name: part('.sf-project-name').visible, provider: part('.sf-provider').visible, title: part('.sf-row-title').middle, time: part('.sf-time').middle, rowMiddle: row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2,
        lines: list.dataset.pinnedLines
      };
    });
    await lines.getByRole('button', { name: 'Plugin settings', exact: true }).click();
    const group = lines.getByRole('group', { name: 'Pinned sessions', exact: true });
    const mode = () => group.locator('button[aria-pressed=true]').textContent();
    const two = await measure();
    check('Pinned sessions defaults to 2 lines: ordinary cards, one group pin on an outline as wide as Ready cards', await mode() === '2 lines' && two.lines === '2' && two.row === 54 && two.height === 6 + two.rows * 54 && two.space === 0 && two.readyGap === 2 * two.margin && two.outline && two.underBackgrounds && two.markOnBorder && two.ownPins === 0 && two.name && two.provider);
    await group.getByRole('button', { name: '1 line', exact: true }).click();
    await lines.waitForFunction(() => document.querySelector('.sf-scroll')?.dataset.pinnedLines === '1');
    const one = await measure();
    check('1 line: 33px pinned cards without the project name or provider, title and status on one centred line', one.row === 33 && one.height === 6 + one.rows * 33 && one.space === 0 && one.outline && one.underBackgrounds && one.markOnBorder && !one.name && !one.provider && one.stride === 19 &&
      Math.abs(one.title - one.rowMiddle) <= 1 && Math.abs(one.time - one.rowMiddle) <= 1);
    await lines.locator('[data-session-id="pinned"]').hover();
    check('1 line: hover actions are centred in the row', await lines.locator('[data-session-id="pinned"]').evaluate(row => {
      const box = row.getBoundingClientRect(), strip = row.querySelector('.sf-hover').getBoundingClientRect();
      return getComputedStyle(row.querySelector('.sf-hover')).visibility === 'visible' && Math.abs((strip.top - box.top) - (box.bottom - strip.bottom)) <= 1;
    }));
    await lines.mouse.move(1100, 850);
    check('Ready cards keep two lines in 1-line mode', await lines.locator('[data-section=active] .sf-row').first().evaluate(el => el.getBoundingClientRect().height === 54));
    await lines.reload();
    await lines.locator('[data-session-id="pinned"]').waitFor();
    check('Pinned sessions line count persists through a real browser reload', (await measure()).row === 33);
    await lines.getByRole('button', { name: 'Plugin settings', exact: true }).click();
    check('Pinned sessions setting reads its persisted value', await mode() === '1 line');
    const custom = await lines.addStyleTag({ content: ':root{--sf-card-content:44px;--sf-card-padding:7px;--sf-card-margin:2px}' });
    const themed = await measure();
    check('1-line cards follow custom card padding and margin, the outline still under their backgrounds', themed.row === 19 + 2 * 7 + 2 * 2 && themed.underBackgrounds && themed.markOnBorder);
    await custom.evaluate(el => el.remove());
    await lines.getByRole('searchbox', { name: 'Search sessions', exact: true }).fill('Design review');
    await lines.waitForFunction(() => document.querySelector('[data-section=pinned]')?.dataset.populated === 'false');
    check('search hiding all pinned cards removes the outline, pin and reserved space', await lines.locator('.sf-scroll').evaluate(el => {
      const pinned = el.querySelector('[data-section=pinned]'), ready = el.querySelector('[data-section=active]');
      return pinned.getBoundingClientRect().height === 0 && getComputedStyle(pinned, '::before').content === 'none' && !pinned.querySelector('.sf-pinned-mark') && getComputedStyle(pinned).marginBottom === '-1px'
        && Math.abs(ready.getBoundingClientRect().top - (el.querySelector('.sf-no-match') ? el.querySelector('.sf-no-match').getBoundingClientRect().bottom + 1 : el.getBoundingClientRect().top)) < 0.5;
    }));
    await lines.getByRole('searchbox', { name: 'Search sessions', exact: true }).fill('');
    await lines.locator('[data-session-id="pinned"]').waitFor();
    await lines.evaluate(async () => {
      const fixture = window.hermesT3SidebarHarness; fixture.loadDenseFixtures();
      for (let i = 0; i < 90; i++) fixture.control.metadata.sessions[`synthetic-active-${String(i).padStart(3, '0')}`] = { state: 'active', pinned: true, wake_at: null, settled_at: null, updated_at: Date.now() / 1000 };
      fixture.switchScope('windowed-pinned');
      await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
    });
    await lines.waitForFunction(() => document.querySelectorAll('[data-section=pinned] .sf-slot').length > 0 && document.querySelector('[data-section=pinned] .sf-window').style.height === `${110 * 33}px`);
    const slots = () => lines.locator('[data-section=pinned] .sf-window').evaluate(el => ({ height: el.style.height, tops: [...el.querySelectorAll('.sf-slot')].slice(0, 3).map(slot => slot.style.top), row: el.querySelector('.sf-row').getBoundingClientRect().height }));
    check('windowed 1-line Pinned list stacks its cards at the 33px stride', JSON.stringify(await slots()) === JSON.stringify({ height: `${110 * 33}px`, tops: ['0px', '33px', '66px'], row: 33 }));
    await group.getByRole('button', { name: '2 lines', exact: true }).click();
    await lines.waitForFunction(() => document.querySelector('[data-section=pinned] .sf-window')?.style.height === `${110 * 54}px`);
    check('switching to 2 lines re-reads the stride of the mounted windowed list', JSON.stringify(await slots()) === JSON.stringify({ height: `${110 * 54}px`, tops: ['0px', '54px', '108px'], row: 54 }));
    for (const height of [300, 400, 650, 1300]) {
      await lines.locator('.harness-sidebar').evaluate((el, height) => { el.style.height = `${height}px`; }, height);
      check(`${height}px with an oversized pinned group: Pinned scrolls past its cap (60% of the list, leaving 450px, at least 18%), Ready keeps a body and the secondary headings fit, or the shelves scroll as a whole when their one-card floors exceed the pane`, await lines.locator('.sf-scroll').evaluate(el => {
        const pinned = el.querySelector('[data-section=pinned]'), body = pinned.querySelector('.sf-section-body'), h = el.clientHeight;
        const cap = Math.max(h * .18, Math.min(h * .6, h - 450));
        return el.scrollHeight <= el.clientHeight + 1 && Math.abs(pinned.getBoundingClientRect().height - cap) <= 2 && body.scrollHeight > body.clientHeight && el.querySelector('[data-section=active] .sf-section-body').getBoundingClientRect().height > 0 &&
          ([...el.querySelectorAll('.sf-section-toggle')].every(header => header.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1) || el.querySelector('.sf-shelves').scrollHeight > el.querySelector('.sf-shelves').clientHeight + 1);
      }));
    }
    await lines.setViewportSize({ width: 1200, height: 810 });
    await lines.locator('.harness-sidebar').evaluate(el => { el.style.height = ''; });
    for (const count of [1, 2, 3, 4]) {
      await lines.evaluate(async count => {
        const fixture = window.hermesT3SidebarHarness; fixture.loadDenseFixtures();
        fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-pinned-') || Number(row.id.slice(-3)) < count);
        fixture.switchScope(`few-pinned-${count}`);
        await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
      }, count);
      await lines.waitForFunction(count => document.querySelectorAll('[data-section=pinned] .sf-row').length === count, count);
      check(`810px window with ${count} pinned among many Ready: no pinned card is hidden behind a scroll; Ready scrolls instead`, await lines.locator('.sf-scroll').evaluate(el => {
        const pinned = el.querySelector('[data-section=pinned]'), body = pinned.querySelector('.sf-section-body'), ready = el.querySelector('[data-section=active] .sf-section-body'), bounds = pinned.getBoundingClientRect();
        return el.scrollHeight <= el.clientHeight + 1 && bounds.bottom <= el.getBoundingClientRect().bottom && body.scrollHeight <= body.clientHeight + 1 && [...pinned.querySelectorAll('.sf-row')].every(row => {
          const card = row.getBoundingClientRect();
          return card.height === 54 && card.top >= bounds.top && card.bottom <= bounds.bottom + 1;
        }) && ready.scrollHeight > ready.clientHeight;
      }));
    }
    await lines.close();
  }
  {
    const geometry = await browser.newPage({ viewport: { width: 1200, height: 936 }, deviceScaleFactor: 1 });
    geometry.on('pageerror', error => errors.push(error));
    await geometry.emulateMedia({ reducedMotion: 'reduce' });
    await geometry.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style'); style.textContent = ':root{--sf-card-content:44px;--sf-card-padding:7px;--sf-card-margin:2px}'; document.head.append(style);
    }));
    await geometry.goto(`http://127.0.0.1:${server.address().port}`);
    await geometry.waitForSelector('.sf-row');
    await geometry.evaluate(async () => {
      const fixture = window.hermesT3SidebarHarness; fixture.loadDenseFixtures();
      fixture.control.rows = fixture.control.rows.filter(row => !row.id.startsWith('synthetic-pinned-') || Number(row.id.slice(-3)) < 2);
      fixture.switchScope('themed-card-geometry');
      await fixture.queryClient.invalidateQueries({ queryKey: ['hermes-t3sidebar'] });
    });
    await geometry.locator('[data-session-id="synthetic-active-000"]').waitFor();
    await geometry.waitForFunction(() => document.querySelector('[data-session-id="synthetic-working-000"]')?.dataset.working === 'true');
    const layout = await geometry.evaluate(() => {
      const row = document.querySelector('[data-session-id="synthetic-active-001"]'), style = getComputedStyle(row), open = getComputedStyle(row.querySelector('.sf-open'));
      const ready = document.querySelector('[data-section="active"] .sf-window'), shelves = document.querySelector('.sf-shelves').getBoundingClientRect().height;
      const top = id => document.querySelector(`[data-session-id="${id}"]`).parentElement.getBoundingClientRect().top;
      return { height: row.getBoundingClientRect().height, margin: style.borderTopWidth, padding: open.paddingTop, spacer: ready.getBoundingClientRect().height,
        step: top('synthetic-active-001') - top('synthetic-active-000'), working: document.querySelector('[data-section="working"]').getBoundingClientRect().height, shelves };
    });
    check('custom card content, padding and margin drive the row height, gap and windowed stride', layout.height === 62 && layout.margin === '2px' && layout.padding === '7px' && layout.step === 62 && layout.spacer === 100 * 62);
    // The 1px deduction leaves room for the shelf gap.
    check('custom card geometry drives the shelf minimum: one card, up to two within 15%', Math.abs(layout.working - Math.max(30 + 62, Math.min(30 + 2 * 62, layout.shelves * .15 - 1))) <= 1);
    await geometry.close();
  }
  {
    if (screenshots) await mkdir(usageDir, { recursive: true });
    const usage = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
    usage.on('pageerror', error => errors.push(error.message));
    await usage.emulateMedia({ reducedMotion: 'reduce' });
    // Pin the clock during weekday office hours so the synthetic pool reliably empties before its next reset.
    await usage.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
    const monthsOnChange = labels => { let month = null; return labels.length > 0 && labels.every((label, index) => {
      const named = label.match(/^([A-Z][a-z]{2}) \d{1,2}$/);
      if (!named) return index > 0 && /^\d{1,2}$/.test(label);
      const changed = named[1] !== month; month = named[1]; return index === 0 || changed;
    }); };
    const pageMidnights = (start, end) => usage.evaluate(([from, to]) => {
      const format = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
      let count = 0;
      for (let t = Math.ceil(from / 900) * 900; t <= to; t += 900) { const parts = Object.fromEntries(format.formatToParts(new Date(t * 1000)).map(part => [part.type, part.value])); if (Number(parts.hour) === 0 && Number(parts.minute) === 0) count++; }
      return count;
    }, [start, end]);
    const axisState = metricSelector => usage.evaluate(selector => {
      const r = el => el.getBoundingClientRect(), spans = [...document.querySelectorAll(`${selector} .su-xaxis span`)];
      const boxes = spans.map(r);
      return { labels: spans.map(span => span.textContent), overlap: boxes.some((box, index) => index > 0 && box.left < boxes[index - 1].right + 2),
        dayLines: document.querySelectorAll(`${selector} .su-day-grid`).length, units: [...document.querySelectorAll('.su-yunit')].map(el => el.textContent) };
    }, metricSelector);
    await usage.goto(`http://127.0.0.1:${server.address().port}`);
    await usage.waitForSelector('.sf-row');
    const footer = await usage.evaluate(() => {
      const aside = document.querySelector('.sf'), footer = aside.querySelector('.sf-footer'), list = aside.querySelector('.sf-scroll'), buttons = [...(footer?.querySelectorAll('.sf-utility') || [])];
      if (!footer || buttons.length === 0) return null;
      const r = el => el.getBoundingClientRect(), mid = box => [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
      return { last: aside.lastElementChild === footer, height: r(footer).height, bottomGap: Math.abs(r(footer).bottom - r(aside).bottom), belowList: r(footer).top >= r(list).bottom - 0.5,
        controls: [...footer.querySelectorAll('button, [tabindex], a, input')].map(el => el.className),
        buttons: buttons.map(button => { const glyph = button.querySelector('svg'), [bx, by] = mid(r(button)), [gx, gy] = glyph ? mid(r(glyph)) : [NaN, NaN];
          return { label: button.getAttribute('aria-label'), text: button.textContent, title: button.title, icon: glyph?.getAttribute('data-icon'), width: r(button).width, height: r(button).height, glyph: glyph ? r(glyph).width : 0, centered: Math.hypot(bx - gx, by - gy) <= 0.5 }; }) };
    });
    console.log(`USAGE FOOTER: ${JSON.stringify(footer)}`);
    check('Footer is a fixed 36px row at the bottom of the pane, below the shelves', footer?.last && footer.height === 36 && footer.bottomGap < 1 && footer.belowList);
    check('The Usage button is a 28px icon control with its 16px glyph centred', footer?.buttons.length === 1 && footer.buttons[0].width === 28 && footer.buttons[0].height === 28 && footer.buttons[0].glyph === 16 && footer.buttons[0].centered);
    const usageButton = usage.locator('.sf-footer').getByRole('button', { name: 'Usage', exact: true });
    const limitsButton = usage.locator('.sf-footer .sf-limits');
    {
      const idle = await usageButton.evaluate(el => getComputedStyle(el).backgroundColor);
      await usageButton.hover();
      await usage.waitForSelector('.mock-tip');
      const footerTip = await usage.evaluate(() => {
        const r = el => el.getBoundingClientRect(), tips = [...document.querySelectorAll('.mock-tip')], button = r(document.querySelector('.sf-footer .sf-utility[aria-label="Usage"]'));
        const tip = tips[0] ? r(tips[0]) : null;
        return { count: tips.length, text: tips[0]?.textContent, above: !!tip && tip.bottom <= button.top, centered: !!tip && tip.left <= (button.left + button.right) / 2 && tip.right >= (button.left + button.right) / 2, inside: !!tip && tip.left >= 0 && tip.top >= 0 };
      });
      console.log(`USAGE FOOTER TIP: ${JSON.stringify(footerTip)}`);
      check('Usage icon hover shows its background and one tooltip above it', await usageButton.evaluate(el => getComputedStyle(el).backgroundColor) !== idle
        && footerTip.count === 1 && footerTip.text === 'Token usage' && footerTip.above && footerTip.centered && footerTip.inside);
      await usage.mouse.move(5, 5);
    }
    await usage.waitForSelector('.sf-footer .sf-limit');
    const footerStatus = () => usage.evaluate(() => {
      const r = el => el.getBoundingClientRect(), footer = document.querySelector('.sf-footer'), button = footer.querySelector('.sf-limits'), usageButton = footer.querySelector('.sf-utility');
      const items = [...footer.querySelectorAll('.sf-limit')], mid = box => (box.top + box.bottom) / 2, rgb = el => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const paint = canvas.getContext('2d'); paint.fillStyle = getComputedStyle(el).color; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data.slice(0, 3)]; };
      return { footerHeight: r(footer).height, overflow: footer.scrollWidth - footer.clientWidth, buttonHeight: r(button).height, leftAligned: Math.abs(r(button).left - r(footer).left - 6) < 0.5, rightAligned: Math.abs(r(footer).right - 6 - r(usageButton).right) < 0.5, beforeUsage: r(button).right <= r(usageButton).left, insideFooter: r(button).right <= r(footer).right + 0.5,
        focusables: button.querySelectorAll('button, [tabindex], a, input').length, oneRow: items.every(item => Math.abs(mid(r(item)) - mid(r(usageButton))) < 0.5) && Math.abs(mid(r(button)) - mid(r(usageButton))) < 0.5,
        label: button.getAttribute('aria-label'),
        items: items.map(item => { const value = item.querySelector('.sf-limit-value'), glyph = item.querySelector('[data-verdict-icon]');
          return { provider: item.dataset.provider, status: item.dataset.status, value: value.textContent, tabular: getComputedStyle(value).fontVariantNumeric.includes('tabular-nums'), mark: !!item.querySelector('svg[data-provider-mark]'),
            icon: glyph?.dataset.verdictIcon ?? null, severity: item.dataset.severity ?? null, iconName: glyph?.querySelector('svg')?.getAttribute('data-icon') ?? null, iconColor: glyph ? rgb(glyph) : null, valueColor: rgb(value), inside: r(item).right <= r(button).right + 0.5 && r(item).bottom <= r(button).bottom + 0.5 }; }) };
    });
    const ADVICE = /cut optional|background work|room for|optional work/i;
    const codexLine = /^OpenAI Codex: \d+(\.\d)? \/ 120 units · \d+(\.\d)? units will expire unused by \w{3}, then runs out \w{3} \d{1,2}:\d{2} (AM|PM), ((\d+d \d+h|\d+h \d+m) before the next reset|still empty at the end of the 7 days) · missing ~\d+ units$/;
    const anthropicLine = /^Anthropic: \d+(\.\d)? \/ 200 units · \d+(\.\d)? units will expire unused by \w{3}$/;
    const neutral = color => Math.max(...color) - Math.min(...color) < 24;
    // Harness theme's `--ui-yellow` in RGB.
    const yellow = color => [192, 133, 50].every((value, index) => Math.abs(color[index] - value) <= 2);
    {
      const status = await footerStatus();
      console.log(`USAGE FOOTER STATUS: ${JSON.stringify(status)}`);
      const [codex, anthropic] = status.items;
      check('Limits button is left-aligned and the Usage button right-aligned in the same 36px row, the Limits button one 28px control with one item per provider, without overflow', status.footerHeight === 36 && status.leftAligned && status.rightAligned && status.beforeUsage && status.oneRow && status.buttonHeight === 28 && status.insideFooter
        && status.focusables === 0 && status.items.length === 2 && codex.provider === 'openai-codex' && anthropic.provider === 'anthropic' && status.items.every(item => item.mark && item.inside) && status.overflow <= 0);
      check('Limits items show pooled units in tabular numerals: a yellow clock-x for Codex losing 15-30% of its capacity at a reset before it runs dry, and for Anthropic losing 15-30% of its own', status.items.every(item => /^\d+(\.\d)?$/.test(item.value) && item.tabular)
        && codex.status === 'waste' && codex.severity === 'caution' && codex.iconName === 'ClockX' && yellow(codex.iconColor)
        && anthropic.status === 'waste' && anthropic.severity === 'caution' && anthropic.iconName === 'ClockX' && yellow(anthropic.iconColor));
      const idle = await limitsButton.evaluate(el => getComputedStyle(el).backgroundColor);
      await limitsButton.hover();
      await usage.waitForSelector('.mock-tip');
      const tip = await usage.evaluate(() => { const tips = [...document.querySelectorAll('.mock-tip')], box = tips[0]?.getBoundingClientRect(), button = document.querySelector('.sf-footer .sf-limits').getBoundingClientRect();
        return { count: tips.length, lines: [...(tips[0]?.querySelectorAll('span > span') || [])].map(line => line.textContent), above: !!box && box.bottom <= button.top, inside: !!box && box.left >= 0 && box.right <= innerWidth }; });
      console.log(`USAGE FOOTER LIMITS TIP: ${JSON.stringify(tip)}`);
      check('Limits button tooltip lists one factual line per provider, matches its accessible name and stays inside the window', tip.count === 1 && tip.lines.length === 2 && codexLine.test(tip.lines[0]) && anthropicLine.test(tip.lines[1])
        && status.label === `Limits. ${tip.lines.join('. ')}.` && !ADVICE.test(status.label) && tip.above && tip.inside);
      check('Limits button hover shows the ghost background', await limitsButton.evaluate(el => getComputedStyle(el).backgroundColor) !== idle);
      await usage.mouse.move(5, 5);
      await transitionsSettled(usage, '.sf-header svg, .sf-footer svg, .sf-footer [data-verdict-icon]');
      const toolbarIcons = await usage.evaluate(() => [...document.querySelectorAll('.sf-header svg, .sf-footer svg')].map(svg => {
        const box = svg.getBoundingClientRect(), path = svg.querySelector('path'), mark = !!svg.dataset.providerMark, verdict = svg.closest('[data-verdict-icon]');
        return { icon: svg.dataset.icon || svg.dataset.providerMark, size: box.width, line: mark ? null : Math.round(parseFloat(getComputedStyle(path).strokeWidth) * box.width / 24 * 100) / 100,
          color: verdict?.dataset.severity && verdict.dataset.severity !== 'low' ? null : getComputedStyle(svg).color, opacity: verdict?.dataset.severity && verdict.dataset.severity !== 'low' ? getComputedStyle(verdict).opacity : getComputedStyle(svg).opacity, coloured: !!verdict?.dataset.severity && verdict.dataset.severity !== 'low', mark, verdict: !!verdict };
      }));
      console.log(`TOOLBAR AND FOOTER ICONS: ${JSON.stringify(toolbarIcons)}`);
      const neutralIconColors = new Set(toolbarIcons.filter(item => item.color).map(item => item.color));
      check('Toolbar and footer icons share one prominence: one neutral colour at full opacity, severity colours at 0.75 to offset their saturation, 16px controls and a 1.33px line', toolbarIcons.length >= 8 && neutralIconColors.size === 1 && toolbarIcons.every(item => item.opacity === (item.coloured ? '0.75' : '1')) && toolbarIcons.some(item => item.coloured)
        && toolbarIcons.filter(item => !item.mark).every(item => Math.abs(item.line - 1.33) <= 0.02) && toolbarIcons.filter(item => !item.mark && !item.verdict).every(item => item.size === 16));
    }
    {
      const closeUp = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: screenshots ? 3 : 1, timezoneId: 'Europe/Paris' });
      closeUp.on('pageerror', error => errors.push(error.message));
      await closeUp.emulateMedia({ reducedMotion: 'reduce' });
      await closeUp.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
      await closeUp.goto(`http://127.0.0.1:${server.address().port}`);
      await closeUp.waitForSelector('.sf-footer .sf-limit');
      await closeUp.locator('.sf-footer .sf-limits').hover();
      await closeUp.waitForSelector('.mock-tip');
      const pane = await closeUp.locator('.harness-sidebar').boundingBox(), tip = await closeUp.locator('.mock-tip').boundingBox();
      await shoot(closeUp, { path: join(usageDir, 'v6-footer.png'), clip: { x: pane.x, y: tip.y - 12, width: Math.max(pane.width, tip.x + tip.width + 12 - pane.x), height: pane.y + pane.height - tip.y + 12 } });
      await closeUp.mouse.move(600, 300);
      const footerAt = async width => {
        await closeUp.evaluate(px => { document.querySelector('.harness-sidebar').style.width = `${px}px`; }, width);
        await closeUp.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        return closeUp.evaluate(() => {
          const r = el => el.getBoundingClientRect(), footer = document.querySelector('.sf-footer'), button = footer.querySelector('.sf-limits'), strip = button.querySelector('.sf-limits-items'), items = [...footer.querySelectorAll('.sf-limit')];
          return { pane: r(document.querySelector('.harness-sidebar')).width, height: r(footer).height, overflow: footer.scrollWidth - footer.clientWidth, buttonInside: r(button).right <= r(footer.querySelector('.sf-utility')).left + 0.5,
            shown: items.filter(item => r(item).top < r(strip).bottom && r(item).right <= r(button).right + 0.5).length };
        });
      };
      const narrow = await footerAt(260);
      console.log(`USAGE FOOTER 260: ${JSON.stringify(narrow)}`);
      check('Footer fits a 260px pane: one 36px row, both provider items shown, no overflow', narrow.pane === 260 && narrow.height === 36 && narrow.overflow <= 0 && narrow.buttonInside && narrow.shown === 2);
      await closeUp.evaluate(() => {
        const mock = window.hermesT3SidebarHarness, data = mock.syntheticUsageLimits(168, 'mixed'), [codex, claude] = data.providers;
        // Use provider IDs with matching plan tables so each synthetic copy gets a capacity and a footer item.
        mock.control.usageLimits = { ...data, providers: [...data.providers, { ...codex, provider: 'codex', label: 'Codex' }, { ...claude, provider: 'claude-subscription-directsdk-experimental', label: 'Claude Code' },
          { ...codex, provider: 'xai-oauth', label: 'xAI Grok', accounts: codex.accounts.map(account => ({ ...account, plan: 'Premium' })) }] };
        return mock.queryClient.invalidateQueries();
      });
      await closeUp.waitForFunction(() => document.querySelectorAll('.sf-footer .sf-limit').length === 5);
      const crowded = await footerAt(260);
      const partial = await closeUp.evaluate(() => { const r = el => el.getBoundingClientRect(), button = r(document.querySelector('.sf-footer .sf-limits')), strip = r(document.querySelector('.sf-limits-items'));
        return [...document.querySelectorAll('.sf-footer .sf-limit')].filter(item => { const box = r(item); return box.top < strip.bottom && box.right > button.right + 0.5; }).length; });
      console.log(`USAGE FOOTER CROWDED 260: ${JSON.stringify({ crowded, partial })}`);
      check('Footer never overflows a pane too narrow for every provider: items that do not fit are clipped away whole', crowded.height === 36 && crowded.overflow <= 0 && crowded.buttonInside && crowded.shown >= 2 && crowded.shown < 5 && partial === 0);
      await closeUp.evaluate(() => { const mock = window.hermesT3SidebarHarness; delete mock.control.usageLimits; return mock.queryClient.invalidateQueries(); });
      await closeUp.waitForFunction(() => document.querySelectorAll('.sf-footer .sf-limit').length === 2);
      await footerAt(260);
      const narrowPane = await closeUp.locator('.harness-sidebar').boundingBox();
      await shoot(closeUp, { path: join(usageDir, 'v6-footer-260.png'), clip: { x: narrowPane.x, y: narrowPane.y + narrowPane.height - 60, width: narrowPane.width + 1, height: 60 } });
      await closeUp.close();
    }
    {
      const failing = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
      failing.on('pageerror', error => errors.push(error.message));
      await failing.emulateMedia({ reducedMotion: 'reduce' });
      await failing.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
      await failing.goto(`http://127.0.0.1:${server.address().port}/?limits=error`);
      await failing.waitForSelector('.sf-row');
      await failing.waitForFunction(() => window.hermesT3SidebarHarness.calls.some(call => call[0] === 'rest' && call[1].startsWith('/usage/limits')));
      await failing.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const gauge = await failing.evaluate(() => {
        const r = el => el.getBoundingClientRect(), button = document.querySelector('.sf-footer .sf-limits'), glyph = button?.querySelector('svg'), mid = box => [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
        const [bx, by] = mid(r(button)), [gx, gy] = mid(r(glyph));
        return { empty: button.dataset.empty, label: button.getAttribute('aria-label'), icon: glyph?.getAttribute('data-icon'), width: r(button).width, height: r(button).height, glyph: r(glyph).width, centered: Math.hypot(bx - gx, by - gy) <= 0.5, items: button.querySelectorAll('.sf-limit').length, text: button.textContent };
      });
      console.log(`USAGE FOOTER GAUGE: ${JSON.stringify(gauge)}`);
      check('Without limits data the Limits button is the 28px gauge icon alone, with no error text', gauge.empty === 'true' && gauge.label === 'Limits' && gauge.icon === 'Gauge' && gauge.width === 28 && gauge.height === 28 && gauge.glyph === 16 && gauge.centered && gauge.items === 0 && gauge.text === '');
      await failing.locator('.sf-footer .sf-limits').click();
      await failing.waitForSelector('.su-state[role=alert]');
      check('The gauge still opens the Limits page, which reports the failure', await failing.evaluate(() => document.querySelector('.harness-route')?.dataset.route === '/t3sidebar-limits' && /^Limits unavailable: /.test(document.querySelector('.su-state[role=alert]').textContent)));
      await failing.close();
    }
    await usageButton.click();
    await usage.waitForSelector('.su-chart[data-metric="user_messages"] svg g[data-series]');
    const usageLayout = () => usage.evaluate(() => {
      const root = document.querySelector('.su'), charts = [...root.querySelectorAll('.su-chart')], r = el => el.getBoundingClientRect();
      const plots = charts.map(chart => r(chart.querySelector('.su-plot')));
      const inside = [...root.querySelectorAll('.su-header *, .su-legend *, .su-xaxis span, .su-yaxis span, .su-footnote')].every(el => { const box = r(el), bounds = r(root); return box.width === 0 || box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5; });
      return { overflowX: Math.max(...[...document.querySelectorAll('.su-top, .su-scroll')].map(el => el.scrollWidth - el.clientWidth)), charts: charts.map(chart => chart.dataset.metric), aligned: plots.every(p => Math.abs(p.left - plots[0].left) < 1 && Math.abs(p.width - plots[0].width) < 1), plotWidth: plots[0].width,
        series: charts.map(chart => chart.querySelectorAll('svg g[data-series]').length), drawn: charts.every(chart => [...chart.querySelectorAll('svg .su-line')].every(path => path.getTotalLength() > 50 && r(path).width > 0.9 * plots[0].width)), inside };
    });
    let layout = await usageLayout();
    console.log(`USAGE LAYOUT: ${JSON.stringify(layout)}`);
    check('Usage page draws Tokens, Cost, User messages and Parallel agents charts on one shared, aligned time axis', layout.charts.join() === 'tokens,cost_usd,user_messages,agents' && layout.aligned && layout.plotWidth > 800 && layout.drawn);
    check('Usage page has no horizontal overflow and keeps labels inside the page', layout.overflowX <= 0 && layout.inside);
    {
      const axis7 = await axisState('.su-chart[data-metric="user_messages"]');
      const buckets = await usage.evaluate(() => window.hermesT3SidebarHarness.syntheticUsageHistory(7, 'Europe/Paris').buckets);
      const midnights = await usage.evaluate(times => {
        const format = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
        return times.filter(t => t % 900 === 0 && format.formatToParts(new Date(t * 1000)).every(part => !['hour', 'minute'].includes(part.type) || Number(part.value) === 0)).length;
      }, buckets);
      const points = await usage.evaluate(() => document.querySelector('.su-chart[data-metric="tokens"] svg g[data-series] .su-line')?.getAttribute('d').split(' C').length);
      const inside = await usage.evaluate(() => [...document.querySelectorAll('.su-chart[data-metric] svg .su-line')].every(path => { const box = path.getBBox(); return box.y >= -0.01 && box.y + box.height <= 100.01; }));
      console.log(`USAGE 7D AXIS: ${JSON.stringify({ ...axis7, midnights, points, buckets: buckets.length })}`);
      check('Usage 7d draws one curve point per hourly bucket and every curve stays between the zero line and the top of the plot', points === buckets.length && points > 6 * 24 && points <= 7 * 24 && inside);
      check('Usage 7d day gridlines match the local midnights and labels name the month only once', axis7.dayLines === midnights && midnights === 7 && axis7.labels.length === 7 && monthsOnChange(axis7.labels) && !axis7.overlap);
    }
    {
      const heads = await usage.evaluate(() => {
        const r = el => el.getBoundingClientRect(), charts = [...document.querySelectorAll('.su-chart[data-metric]')], mid = box => (box.top + box.bottom) / 2;
        return { sizes: charts.map(chart => `${getComputedStyle(chart.querySelector('h3')).fontSize}|${getComputedStyle(chart.querySelector('.su-total')).fontSize}`), gaps: charts.slice(1).map((chart, index) => Math.round(r(chart.querySelector('h3')).top - r(charts[index].querySelector('.su-xaxis')).bottom)),
          lines: charts.map(chart => { const unit = r(chart.querySelector('.su-chart-sub .su-yunit')), items = [...chart.querySelectorAll('.su-legend-item, .su-peak-toggle')].map(r), head = r(chart.querySelector('h3')), section = r(chart);
            return { below: unit.top >= head.bottom - 0.5, sameLine: items.every(item => Math.abs(mid(item) - mid(unit)) <= 3), left: Math.abs(unit.left - section.left) <= 0.5, right: Math.abs(Math.max(...items.map(item => item.right)) - section.right) <= 1 }; }),
          zeros: [...document.querySelectorAll('.su-yaxis span')].filter(span => /^\$?0(\.00)?$/.test(span.textContent)).length,
          controls: document.querySelectorAll('.su-axis-range').length, beside: charts.every(chart => { const control = r(chart.querySelector('.su-axis-range')), xaxis = r(chart.querySelector('.su-xaxis')), plot = r(chart.querySelector('.su-plot')); return control.right <= plot.left + 0.5 && Math.abs(mid(control) - mid(xaxis)) <= 3; }),
          totals: charts.map(chart => chart.querySelector('.su-total-label').textContent), periodButtons: [...document.querySelectorAll('.su-header button')].filter(button => /^(24h|7d|30d|90d)$/.test(button.textContent)).length };
      });
      console.log(`USAGE CHART HEADS: ${JSON.stringify(heads)}`);
      check('Usage chart titles and totals are 16px with at least 30px between a chart\'s x axis and the next title', heads.sizes.every(size => size === '16px|16px') && heads.gaps.every(gap => gap >= 30));
      check('Usage per-day units sit under each title with the legend right-aligned on the same line', heads.lines.every(line => line.below && line.sameLine && line.left && line.right));
      const peaks = await usage.evaluate(() => {
        const chart = document.querySelector('.su-chart[data-metric="agents"]'), line = chart.querySelector('.su-peak-line'), style = getComputedStyle(line), chip = chart.querySelector('.su-peak-toggle');
        const plot = chart.querySelector('.su-plot').getBoundingClientRect(), box = line.getBoundingClientRect(), legend = chart.querySelector('.su-legend');
        return { chips: document.querySelectorAll('.su-peak-toggle').length, lines: document.querySelectorAll('.su-peak-line').length, dash: style.strokeDasharray, cap: style.strokeLinecap, inside: box.top >= plot.top - 2 && box.bottom <= plot.bottom + 2,
          chip: chip.textContent, pressed: chip.getAttribute('aria-pressed'), last: legend.lastElementChild === chip.closest('.su-legend > *'), fill: getComputedStyle(chip).backgroundColor };
      });
      console.log(`USAGE PEAKS: ${JSON.stringify(peaks)}`);
      check('The agents chart draws one dotted peak line inside its plot, and a filled peak chip ends its legend', peaks.chips === 1 && peaks.lines === 1 && /^0(px)?,? 4(px)?$/.test(peaks.dash) && peaks.cap === 'round' && peaks.inside && /^peak\d+$/.test(peaks.chip) && peaks.pressed === 'true' && peaks.last && peaks.fill !== 'rgba(0, 0, 0, 0)');
      await shoot(usage.locator('.su-chart[data-metric="agents"]'), { path: join(screenshotDir, 'usage-agents-peaks.png') });
      check('Usage charts have no 0 tick label, and every chart has the unfold period control beside its x axis instead of a header selector', heads.zeros === 0 && heads.controls === 4 && heads.beside && heads.periodButtons === 0);
    }
    const tokensPlot = usage.locator('.su-chart[data-metric="tokens"] .su-plot');
    const plotBox = await tokensPlot.boundingBox();
    await usage.mouse.move(plotBox.x + plotBox.width * 0.72, plotBox.y + plotBox.height / 2);
    const hover = await usage.evaluate(() => {
      const crosses = [...document.querySelectorAll('.su-cross')].map(el => Math.round(el.getBoundingClientRect().left));
      const tips = [...document.querySelectorAll('.su-tip')], page = document.querySelector('.su').getBoundingClientRect();
      return { crosses, tips: tips.length, rows: tips.map(tip => tip.querySelectorAll('.su-tip-row').length), inside: tips.every(tip => { const box = tip.getBoundingClientRect(); return box.left >= page.left && box.right <= page.right; }), flipped: tips.every(tip => tip.dataset.side === 'left') };
    });
    check('hovering one chart moves a synchronized crosshair and tooltip on all four', hover.crosses.length === 4 && new Set(hover.crosses).size === 1 && hover.tips === 4 && hover.rows.join() === '3,3,3,3' && hover.inside && hover.flipped);
    await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'usage-stacked.png') });
    await usage.getByRole('button', { name: 'Independent', exact: true }).click();
    await usage.getByRole('button', { name: 'Model', exact: true }).click();
    await usage.waitForFunction(() => document.querySelectorAll('.su-chart[data-metric="tokens"] svg g[data-series]').length === 4);
    layout = await usageLayout();
    check('Model split with Independent mode redraws one line per model without overflow', layout.series.join() === '4,4,4,4' && layout.drawn && layout.overflowX <= 0 && layout.inside);
    await usage.mouse.move(plotBox.x + plotBox.width * 0.2, plotBox.y + plotBox.height / 2);
    await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'usage-independent.png') });
    await usage.mouse.move(5, 5);
    const period = direction => usage.locator(`.su-axis-range[data-side=past] [data-direction=${direction}]`).first().click();
    await period('right');
    await usage.waitForFunction(() => document.querySelector('.su-chart[data-metric="tokens"] svg g[data-series] .su-line')?.getAttribute('d').split(' C').length === 144);
    {
      const axis = await axisState('.su-chart[data-metric="user_messages"]');
      const buckets = await usage.evaluate(() => window.hermesT3SidebarHarness.syntheticUsageHistory(1, 'Europe/Paris').buckets);
      const midnights = await pageMidnights(buckets[0], buckets.at(-1));
      const hourLabels = axis.labels.slice(1).every(label => /^\d{1,2} (AM|PM)$/.test(label) || /^[A-Z][a-z]{2} \d{1,2}$/.test(label));
      const dated = axis.labels.filter(label => /[A-Z][a-z]{2}/.test(label));
      console.log(`USAGE 24H AXIS: ${JSON.stringify({ ...axis, midnights })}`);
      const midnightLabel = axis.labels.findIndex(label => /^[A-Z][a-z]{2} \d{1,2}$/.test(label));
      check('Usage 24h view draws one gridline per local midnight and dates only the first label and midnight', axis.dayLines === midnights && midnights === 1 && /^[A-Z][a-z]{2} \d{1,2}(, \d{1,2} (AM|PM))?$/.test(axis.labels[0]) && hourLabels && midnightLabel >= 0 && dated.length === new Set([0, midnightLabel]).size && !axis.overlap);
      const box = await usage.locator('.su-chart[data-metric="user_messages"] .su-plot').boundingBox();
      await usage.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
      const tip = await usage.locator('.su-chart[data-metric="user_messages"] .su-tip-total b').textContent();
      const units = await usage.evaluate(() => [...document.querySelectorAll('.su-yunit')].map(el => el.textContent).join());
      check('Usage 24h counts per 10 minutes: the unit says so and the tooltip total is a plain bucket amount', units === 'tokens / 10 min,$ / 10 min,messages / 10 min,agents, mean per 10 min' && /^[\d,]+$/.test(tip));
      await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v2-usage-24h.png') });
      await usage.mouse.move(5, 5);
    }
    await period('left');
    await usage.waitForFunction(() => document.querySelectorAll('.su-chart[data-metric="user_messages"] .su-day-grid').length === 7);
    await period('left');
    await usage.waitForFunction(() => document.querySelectorAll('.su-chart[data-metric="user_messages"] .su-day-grid').length === 30);
    {
      const axis = await axisState('.su-chart[data-metric="user_messages"]');
      console.log(`USAGE 30D AXIS: ${JSON.stringify(axis)}`);
      layout = await usageLayout();
      check('Usage 30d labels name each month once, do not overlap and keep one gridline per day', monthsOnChange(axis.labels) && !axis.overlap && axis.dayLines === 30 && layout.overflowX <= 0 && layout.inside);
      await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v2-usage-30d.png') });
    }
    await period('right');
    // The history request starts a tick after selection; let it finish before counting Limits requests.
    await usage.waitForFunction(() => document.querySelectorAll('.su-chart[data-metric="user_messages"] .su-day-grid').length === 7 && !document.querySelector('.su-header [role=status]'));
    await limitsButton.click();
    await usage.waitForSelector('.su-pooled .su-line.su-projected');
    const CODEX = '.su-provider-limits[data-provider="openai-codex"]', ANTHROPIC = '.su-provider-limits[data-provider="anthropic"]';
    const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    // The one-label-at-a-time reference checks that batching layout reads does not change label placement.
    const markPlacementMatchesOneAtATime = (page, selector) => page.evaluate(selector => {
      const layer = document.querySelector(`${selector} .su-marks`);
      if (!layer) return { labels: 0, same: true };
      const labels = [...layer.querySelectorAll('.su-waste-text'), ...layer.querySelectorAll('.su-reset-text')];
      const state = () => labels.map(label => `${label.dataset.side}:${label.dataset.hidden}`).join();
      const before = state(), bounds = layer.getBoundingClientRect(), placed = [];
      const overlap = (box, other, gap) => !(box.right + gap <= other.left || box.left >= other.right + gap || box.bottom <= other.top || box.top >= other.bottom);
      const obstacles = [...layer.querySelectorAll('.su-reset-dot, .su-flag')].map(node => node.getBoundingClientRect());
      for (const label of labels) {
        label.dataset.hidden = 'false';
        let fit = null;
        for (const side of ['right', 'left']) {
          label.dataset.side = side;
          const box = label.getBoundingClientRect();
          if (box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5 && placed.every(other => !overlap(box, other, 4)) && obstacles.every(other => !overlap(box, other, 0))) { fit = box; break; }
        }
        if (fit) placed.push(fit); else { label.dataset.side = 'right'; label.dataset.hidden = 'true'; }
      }
      return { labels: labels.length, hidden: labels.filter(label => label.dataset.hidden === 'true').length, before, same: state() === before };
    }, selector);
    await settle(usage);
    {
      const overview = await usage.evaluate(() => {
        const r = el => el.getBoundingClientRect(), bar = document.querySelector('.su-limits-controls'), sections = [...document.querySelectorAll('.su-provider-limits')], mid = box => (box.top + box.bottom) / 2;
        const parts = [bar.querySelector('[aria-label=Window]'), bar.querySelector('[aria-label=Refresh]')];
        return { tabs: document.querySelectorAll('.su-provider-tabs, button.su-provider').length, sections: sections.map(node => node.dataset.provider), headings: sections.map(node => node.querySelector('.su-provider-head')?.textContent),
          marks: sections.map(node => !!node.querySelector('.su-provider-head svg[data-provider-mark]')), charts: sections.map(node => node.querySelectorAll('.su-pooled').length),
          barFirst: bar.parentElement.classList.contains('su-top') && bar.parentElement.parentElement.classList.contains('su') && !bar.closest('.su-scroll') && r(bar).bottom <= r(sections[0]).top, parts: parts.map(Boolean), ordered: parts.every((node, index) => index === 0 || r(node).left >= r(parts[index - 1]).right),
          oneRow: parts.every(node => Math.abs(mid(r(node)) - mid(r(parts[0]))) <= 2), once: ['[aria-label=Window]', '[aria-label=Refresh]'].map(selector => document.querySelectorAll(`.su ${selector}`).length), barRanges: bar.querySelectorAll('.su-axis-range, .su-horizon').length,
          slidersShown: document.querySelectorAll('.su-lookback').length,
          edits: sections.map(node => { const label = node.querySelector('.su-measure[data-kind="average"] .su-measure-label'), text = label?.querySelector('.su-measure-text'), edit = label?.querySelector('.su-lookback-edit');
            const span = r(node.querySelector('.su-measure[data-kind="average"] .su-measure-span')), arrows = [...node.querySelectorAll('.su-measure[data-kind="average"] .su-arrow')].map(r), box = r(edit), glyph = r(edit.querySelector('svg')), style = getComputedStyle(edit);
            return { inLabel: label.lastElementChild === edit, afterText: r(text).right + 3 <= box.left, capCentred: Math.abs(mid(r(text)) - mid(box) - 1) <= 0.25, name: edit.getAttribute('aria-label'), size: `${box.width}x${box.height}`, glyph: `${glyph.width}x${glyph.height}`,
              centered: Math.abs(glyph.left + glyph.width / 2 - (box.left + box.width / 2)) <= 0.5 && Math.abs(mid(glyph) - mid(box)) <= 0.5, rightGap: box.right - span.right, clearOfArrows: arrows.every(arrow => box.bottom <= arrow.top),
              filled: style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.boxShadow.includes('inset') }; }),
          accounts: document.querySelectorAll('.su-account').length,
          disclosures: [...document.querySelectorAll('.su-disclosure')].map(node => `${node.getAttribute('aria-label')}|${node.getAttribute('aria-expanded')}`),
          cards: [...document.querySelectorAll('.su-accounts-group')].map(group => { const toggle = group.querySelector('.su-disclosure'), names = toggle.querySelector('.su-disclosure-names');
            return Math.abs(r(group).width - r(group.closest('.su-provider-limits')).width) <= 1 && Math.abs(r(toggle).width - group.clientWidth) <= 1 && getComputedStyle(group).borderTopStyle === 'solid' && !!names?.textContent && r(names).right <= r(toggle).right; }), footnotes: document.querySelectorAll('.su-footnote').length,
          footnoteLast: document.querySelector('.su-overview').lastElementChild.classList.contains('su-footnotes') };
      });
      console.log(`USAGE LIMITS OVERVIEW: ${JSON.stringify(overview)}`);
      check('The shared controls bar sits above the first section, Window then Refresh in one row', overview.barFirst && overview.parts.every(Boolean) && overview.ordered && overview.oneRow);
      check('Each chart\'s "Average over" label ends with its pencil button on the same line, after a gap', overview.edits.length === 2 && overview.edits.every(edit => edit.afterText));
      // Inter's capitals sit 1px above the line box centre.
      check('The pencil button is centred on the label\'s capitals, 1px above its line box centre', overview.edits.every(edit => edit.capCentred));
      check('The pencil button\'s right edge is on the averaging arrow\'s right end, above its arrowheads', overview.edits.every(edit => Math.abs(edit.rightGap) <= 1 && edit.clearOfArrows));
      check('The pencil reads as a button: a 16px filled box with a hairline ring and a centred 12px glyph', overview.edits.every(edit => edit.size === '16x16' && edit.glyph === '12x12' && edit.centered && edit.filled));
      check('Each folded Accounts disclosure is a full-width bordered card whose whole header row toggles it and previews the account names', overview.cards.length === 2 && overview.cards.every(Boolean));
    }
    const chartState = section => usage.evaluate(selector => {
      const chart = document.querySelector(selector), r = el => el.getBoundingClientRect(), plot = r(chart.querySelector('.su-pooled .su-plot'));
      const now = r(chart.querySelector('.su-now')), past = chart.querySelector('.su-line.su-past'), projected = chart.querySelector('.su-line.su-projected');
      return { nowInside: now.left > plot.left && now.left < plot.right, pastEndsAtNow: Math.abs(r(past).right - now.left) <= 2, projectedStartsAtNow: Math.abs(r(projected).left - now.left) <= 2,
        projectedReachesEnd: Math.abs(r(projected).right - plot.right) <= 2, dashed: getComputedStyle(projected).strokeDasharray !== 'none', overflowX: Math.max(...[...document.querySelectorAll('.su-top, .su-scroll')].map(el => el.scrollWidth - el.clientWidth)) };
    }, section);
    for (const [name, section] of [['Codex', CODEX], ['Anthropic', ANTHROPIC]]) {
      const state = await chartState(section);
      console.log(`USAGE LIMITS ${name}: ${JSON.stringify(state)}`);
      check(`Limits ${name} chart draws the past pool up to Now and a dashed projection to the horizon, without page overflow`, state.nowInside && state.pastEndsAtNow && state.projectedStartsAtNow && state.projectedReachesEnd && state.dashed && state.overflowX <= 0);
    }
    const measureIn = section => usage.evaluate(selector => {
      const chart = document.querySelector(selector), r = el => el.getBoundingClientRect(), plotNode = chart.querySelector('.su-pooled .su-plot'), plot = r(plotNode), nowX = r(chart.querySelector('.su-now')).left;
      const start = Number(plotNode.dataset.start), end = Number(plotNode.dataset.end), xAt = t => plot.left + (t - start) / (end - start) * plot.width;
      const part = kind => {
        const node = chart.querySelector(`.su-measure[data-kind="${kind}"]`);
        if (!node) return null;
        const span = node.querySelector('.su-measure-span'), box = r(span), text = node.querySelector('.su-measure-text'), label = r(node.querySelector('.su-measure-label'));
        const arrows = Object.fromEntries([...span.querySelectorAll('.su-arrow')].map(el => [el.dataset.end, r(el)])), ticks = Object.fromEntries([...span.querySelectorAll('.su-measure-tick')].map(el => [el.dataset.end, r(el)]));
        const tight = span.dataset.tight === 'true', tip = (end, arrow) => end === 'start' ? (tight ? arrow.right : arrow.left) : (tight ? arrow.left : arrow.right);
        return { left: box.left, right: box.right, top: box.top, tight, arrows: Object.keys(arrows).sort().join(), ticks: Object.keys(ticks).sort().join(),
          arrowsAtEnds: tight === box.width < 16 && Object.entries(arrows).every(([end, arrow]) => arrow.width >= 5 && arrow.height >= 7 && Math.abs(tip(end, arrow) - (end === 'start' ? box.left : box.right)) <= 0.5),
          ticksAtEnds: Object.entries(ticks).every(([end, tick]) => Math.abs((end === 'start' ? tick.left : tick.right) - (end === 'start' ? box.left : box.right)) <= 1),
          text: text.textContent, label: { left: label.left, right: label.right, top: label.top, bottom: label.bottom }, full: text.scrollWidth <= text.clientWidth + 0.5, aboveLine: label.bottom <= box.top + 1 };
      };
      const dot = chart.querySelector('.su-empty-dot'), mark = dot ? r(dot) : null, lookback = Number(chart.querySelector('.su-measure[data-kind="average"]')?.dataset.seconds);
      const nowT = start + (nowX - plot.left) / plot.width * (end - start);
      const footNode = chart.querySelector('.su-chart-foot'), foot = footNode ? r(footNode) : { top: Infinity }, row = r(chart.querySelector('.su-measures'));
      return { plotLeft: plot.left, plotRight: plot.right, plotBottom: plot.bottom, nowX, lookbackX: xAt(nowT - lookback), emptyX: mark ? mark.left + mark.width / 2 : null, emptyOnFloor: mark ? Math.abs(mark.top + mark.height / 2 - plot.bottom) <= 1 : null,
        trend: (() => { const node = chart.querySelector('.su-trend'); if (!node) return null; const box = r(node), style = getComputedStyle(node);
          return { left: box.left, right: box.right, atTop: Math.abs(box.top - plot.top) <= 1, dashed: style.strokeDasharray !== 'none' && style.strokeDasharray !== getComputedStyle(chart.querySelector('.su-line.su-projected')).strokeDasharray, inside: box.top >= plot.top - 1 && box.bottom <= plot.bottom + 1 }; })(),
        average: part('average'), empty: part('empty'), rowTop: row.top, rowBottom: row.bottom, footTop: foot.top };
    }, section);
    const measure = () => measureIn(CODEX);
    const averageOk = geometry => {
      const average = geometry?.average;
      if (!average) return false;
      const clipped = geometry.lookbackX < geometry.plotLeft;
      return Math.abs(average.right - geometry.nowX) <= 1 && Math.abs(average.left - (clipped ? geometry.plotLeft : geometry.lookbackX)) <= 1 && average.arrowsAtEnds && average.ticksAtEnds
        && average.arrows === (clipped ? 'end' : 'end,start') && average.ticks === (clipped ? 'end' : 'end,start') && average.top > geometry.plotBottom;
    };
    const labelsOk = (geometry, { full = true } = {}) => {
      const { average, empty } = geometry;
      const separate = !average || !empty || average.label.right + 4 <= empty.label.left;
      return separate && [average, empty].filter(Boolean).every(part => (part.full || !full) && part.aboveLine && part.label.left >= geometry.plotLeft - 0.5 && part.label.right <= geometry.plotRight + 0.5 && part.label.bottom <= geometry.footTop)
        && (!average || average.label.right <= geometry.nowX) && (!empty || empty.label.left >= geometry.nowX) && geometry.footTop >= geometry.rowBottom - 0.5;
    };
    const rates = () => usage.evaluate(() => [...document.querySelectorAll('.su-measure[data-kind="average"] .su-measure-text')].map(node => node.textContent.split(' · ')[1]));
    const openLookback = async () => {
      await usage.locator(`${CODEX} .su-measure[data-kind="average"] .su-lookback-edit`).click();
      await usage.waitForSelector('.su-lookback input[type=range]');
    };
    const lookbackPlacement = () => usage.evaluate(selector => {
      const r = el => el.getBoundingClientRect(), lookback = document.querySelector('.su-lookback'), dialog = lookback.closest('[role=dialog]'), measure = document.querySelector(`${selector} .su-measure[data-kind="average"]`);
      const span = r(measure.querySelector('.su-measure-span')), marks = [...measure.querySelectorAll('.su-arrow, .su-measure-tick')].map(r), label = r(measure.querySelector('.su-measure-label')), box = r(dialog), range = r(lookback.querySelector('input[type=range]'));
      return { inPopover: !lookback.closest('.su') && !!dialog, expanded: measure.querySelector('.su-lookback-edit').getAttribute('aria-expanded'), count: document.querySelectorAll('.su-lookback').length, text: dialog.textContent.trim(),
        belowArrow: marks.every(mark => mark.bottom <= box.top), labelClear: label.bottom <= box.top, rightGap: range.right - span.right, top: box.top, left: box.left,
        valueLeft: (() => { const value = lookback.querySelector('.su-lookback-value'); if (!value) return null; const v = r(value); return { text: value.textContent, left: v.right <= range.left, inside: v.left >= box.left, middle: Math.abs((v.top + v.bottom) / 2 - (range.top + range.bottom) / 2) <= 1.5 }; })() };
    }, CODEX);
    const closeLookback = async () => {
      await usage.keyboard.press('Escape');
      await usage.waitForFunction(() => !document.querySelector('.su-lookback'));
    };
    {
      const geometry = await measure(), other = await measureIn(ANTHROPIC);
      const plot = await usage.evaluate(selector => { const node = document.querySelector(`${selector} .su-pooled .su-plot`); return [Number(node.dataset.start), Number(node.dataset.end)]; }, CODEX);
      const axis = await axisState(`${CODEX} .su-pooled`), otherAxis = await axisState(`${ANTHROPIC} .su-pooled`);
      const midnights = await pageMidnights(...plot);
      console.log(`USAGE LIMITS MEASURE: ${JSON.stringify({ geometry, other, axis, otherAxis, midnights, rates: await rates() })}`);
      const empty = geometry.empty;
      check('Limits time-to-empty arrow spans Now to the first projected zero below the Codex plot (within 1px)', empty && Math.abs(empty.left - geometry.nowX) <= 1 && Math.abs(empty.right - geometry.emptyX) <= 1 && geometry.emptyOnFloor
        && empty.arrows === 'end,start' && empty.ticks === 'end,start' && empty.arrowsAtEnds && empty.ticksAtEnds && empty.top > geometry.plotBottom);
      check('Limits time-to-empty text is unclipped and dated', empty && /^Empty in (\d+d \d+h|\d+h \d+m) · \w{3} \d{1,2}:\d{2} (AM|PM)$/.test(empty.text));
      check('Limits 12h averaging measurement spans Now − 12h to Now on the same row, with arrowheads and ticks at both ends', averageOk(geometry) && geometry.lookbackX > geometry.plotLeft
        && Math.abs(geometry.average.top - empty.top) <= 0.5 && /^Average over 12h · ~\d+(\.\d)? units \/ h$/.test(geometry.average.text));
      check('Limits measurement labels stay on their side of Now, apart, inside the plot and above the notes', labelsOk(geometry));
      const trendOk = item => !!item.trend && item.trend.dashed && item.trend.inside && Math.abs(item.trend.right - item.nowX) <= 1 && Math.abs(item.trend.left - item.average.left) <= 1;
      check('A dashed trendline, unlike the projection\'s dash, runs back from the units left at Now over the averaging arrow\'s span on both charts', trendOk(geometry) && trendOk(other));
      check('The Anthropic chart measures its own averaging span and labels independently (it never empties)', averageOk(other) && other.empty === null && labelsOk(other) && /^Average over 12h · ~\d+(\.\d)? units \/ h$/.test(other.average.text));
      check('Limits draws one gridline per local midnight and names each month once on every chart', axis.dayLines === midnights && otherAxis.dayLines === midnights && midnights >= 9 && monthsOnChange(axis.labels) && !axis.overlap && monthsOnChange(otherAxis.labels) && !otherAxis.overlap);
    }
    // Normalize computed colors through the canvas because `color-mix(in oklab, …)` need not serialize as `rgb()`.
    const wasteGeometry = (page, section) => page.evaluate(selector => {
      const chart = document.querySelector(selector), r = el => el.getBoundingClientRect(), plotNode = chart.querySelector('.su-pooled .su-plot'), plot = r(plotNode);
      const start = Number(plotNode.dataset.start), end = Number(plotNode.dataset.end), cap = Number(plotNode.dataset.cap), paint = value => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const context = canvas.getContext('2d'); context.fillStyle = value; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)]; }, rgb = el => paint(getComputedStyle(el).color);
      const nowColor = paint(getComputedStyle(chart.querySelector('.su-now')).borderLeftColor);
      const marks = [...chart.querySelectorAll('.su-pooled .su-waste')].map(mark => {
        const box = r(mark), line = r(mark.querySelector('.su-waste-line')), t = Number(mark.dataset.t), before = Number(mark.dataset.before), lost = Number(mark.dataset.lost);
        const x = plot.left + (t - start) / (end - start) * plot.width, top = plot.top + (1 - before / cap) * plot.height, bottom = top + lost / cap * plot.height;
        const arrows = Object.fromEntries([...mark.querySelectorAll('.su-waste-arrow')].map(el => [el.dataset.end, r(el)])), ticks = Object.fromEntries([...mark.querySelectorAll('.su-waste-tick')].map(el => [el.dataset.end, r(el)]));
        const label = mark.querySelector('.su-waste-text'), labelBox = r(label), tight = mark.dataset.tight === 'true';
        return { x: Math.abs((line.left + line.right) / 2 - x), top: Math.abs(box.top - top), bottom: Math.abs(box.bottom - bottom), span: box.height, lost, cap, tight,
          arrowsAtEnds: tight || Math.abs(arrows.top.top - box.top) <= 0.5 && Math.abs(arrows.bottom.bottom - box.bottom) <= 0.5, ticks: Object.keys(ticks).sort().join(),
          ticksAtEnds: Math.abs(ticks.top.top - box.top) <= 1 && Math.abs(ticks.bottom.top - box.bottom) <= 1, text: label.textContent, hidden: label.dataset.hidden === 'true',
          label: { left: labelBox.left, right: labelBox.right, top: labelBox.top, bottom: labelBox.bottom }, labelInside: labelBox.left >= plot.left - 0.5 && labelBox.right <= plot.right + 0.5,
          color: rgb(mark), labelColor: rgb(label), nowColor, title: mark.getAttribute('data-sf-tip') ?? mark.getAttribute('title') };
      });
      const shown = marks.filter(mark => !mark.hidden);
      const apart = shown.every((a, i) => shown.every((b, j) => i >= j || a.label.right <= b.label.left || b.label.right <= a.label.left || a.label.bottom <= b.label.top || b.label.bottom <= a.label.top));
      const verdict = chart.querySelector('.su-verdict');
      const glyph = verdict?.querySelector('.su-verdict-icon');
      return { marks, apart, verdict: verdict ? { status: verdict.dataset.status, severity: verdict.dataset.severity ?? null, text: verdict.textContent, icon: verdict.querySelector('svg')?.getAttribute('data-icon') ?? null, color: rgb(verdict), iconColor: glyph ? rgb(glyph) : null } : null };
    }, section);
    const wasteOk = (mark, account) => mark.x <= 1 && mark.top <= 1 && mark.bottom <= 1 && mark.arrowsAtEnds && mark.ticks === 'bottom,top' && mark.ticksAtEnds && mark.labelInside
      && /^\d+(\.\d)? lost$/.test(mark.text) && mark.color.join() === mark.nowColor.join() && mark.labelColor.join() === mark.nowColor.join() && new RegExp(`^${account} · \\d+(\\.\\d)? units unused at reset \\w{3} \\d{1,2}:\\d{2} (AM|PM)$`).test(mark.title);
    {
      const waste = await wasteGeometry(usage, CODEX), claude = await wasteGeometry(usage, ANTHROPIC);
      console.log(`USAGE LIMITS WASTE (mixed): ${JSON.stringify({ waste, claude })}`);
      check('Limits draws a waste measurement at the Pro 100 reset: x within 1px, span = the expiring units within 1px, in the Now line colour, with arrowheads, ticks and a label',
        waste.marks.length === 1 && waste.marks.every(mark => wasteOk(mark, 'codex-pro · Pro 100')) && waste.marks[0].span > 16 && !waste.marks[0].hidden && waste.apart);
      check('Limits Codex verdict under its headline: neutral factual text (the units expiring first, then when it runs out, the gap, the missing units) after a yellow clock-x', waste.verdict?.status === 'waste' && waste.verdict.severity === 'caution' && waste.verdict.icon === 'ClockX'
        && /^\d+(\.\d)? units will expire unused by \w{3}, then runs out \w{3} \d{1,2}:\d{2} (AM|PM), ((\d+d \d+h|\d+h \d+m) before the next reset|still empty at the end of the 7 days) · missing ~\d+ units$/.test(waste.verdict.text) && neutral(waste.verdict.color) && yellow(waste.verdict.iconColor));
      check('Limits Anthropic chart has its own waste verdict (yellow clock-x: 15-30% of the capacity) and a waste measurement at the Max 20x reset', claude.verdict?.status === 'waste' && claude.verdict.severity === 'caution' && claude.verdict.icon === 'ClockX' && yellow(claude.verdict.iconColor)
        && /^\d+(\.\d)? units will expire unused by \w{3}$/.test(claude.verdict.text) && claude.marks.length === 1 && claude.marks.every(mark => wasteOk(mark, 'claude-max · Max 20x')) && claude.apart);
    }
    {
      const resets = await usage.evaluate(selector => {
        const chart = document.querySelector(selector), r = el => el.getBoundingClientRect(), plotNode = chart.querySelector('.su-pooled .su-plot'), plot = r(plotNode);
        const start = Number(plotNode.dataset.start), end = Number(plotNode.dataset.end), cap = Number(plotNode.dataset.cap), box = b => ({ left: b.left, right: b.right, top: b.top, bottom: b.bottom });
        const groups = [...chart.querySelectorAll('.su-reset[data-kind=projected]')].map(group => ({ t: Number(group.dataset.t), marks: [...group.querySelectorAll('.su-reset-mark')].map(mark => {
          const dot = r(mark.querySelector('.su-reset-dot')), label = mark.querySelector('.su-reset-text'), top = Number(mark.dataset.top);
          return { account: mark.dataset.account, top, base: Number(mark.dataset.base), dx: Math.abs((dot.left + dot.right) / 2 - (plot.left + (Number(group.dataset.t) - start) / (end - start) * plot.width)),
            dy: Math.abs((dot.top + dot.bottom) / 2 - (plot.top + (1 - top / cap) * plot.height)), text: label.textContent, hidden: label.dataset.hidden === 'true', dot: box(dot) };
        }) }));
        const waste = chart.querySelector('.su-waste'), overlap = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
        const labels = [...chart.querySelectorAll('.su-reset-text, .su-waste-text')].filter(node => node.dataset.hidden !== 'true').map(r), dots = [...chart.querySelectorAll('.su-reset-dot')].map(r);
        return { groups, wasteT: waste ? Number(waste.dataset.t) : null, labelsApart: labels.every((a, i) => labels.every((b, j) => i >= j || !overlap(a, b))), labelsClearOfDots: labels.every(a => dots.every(b => !overlap(a, b))) };
      }, CODEX);
      console.log(`USAGE LIMITS RESETS: ${JSON.stringify(resets)}`);
      const stacked = resets.groups.find(group => group.marks.length === 2);
      check('Both Codex accounts resetting together stack two markers on one vertical line in priority order, each dot within 1px of its cumulative level', !!stacked && stacked.marks.map(mark => mark.account).join() === 'acct-team,acct-prolite'
        && Math.abs(stacked.marks[1].base - stacked.marks[0].top) < 1e-6 && Math.abs(stacked.marks[1].top - 120) < 1e-6 && stacked.marks.every(mark => mark.dx <= 1 && mark.dy <= 1) && stacked.marks[0].dot.top - stacked.marks[1].dot.bottom > 8);
      check('Stacked reset labels read ⟳W +N and stay shown, apart from each other and from every dot; the waste arrow shares the reset x', !!stacked && stacked.marks.every(mark => /^⟳\d+(\.\d)? \+\d+(\.\d)?$/.test(mark.text) && !mark.hidden) && resets.labelsApart && resets.labelsClearOfDots && resets.wasteT === stacked.t);
      await usage.locator(`${CODEX} .su-reset[data-kind=projected] .su-reset-mark[data-account="acct-prolite"] .su-reset-dot`).hover();
      await usage.waitForSelector('.mock-tip');
      const tip = await usage.evaluate(selector => ({ count: document.querySelectorAll('.mock-tip').length, lines: [...document.querySelectorAll('.mock-tip span > span')].map(node => node.textContent),
        cross: document.querySelectorAll(`${selector} .su-cross`).length, inline: document.querySelectorAll(`${selector} .su-tip`).length }), CODEX);
      console.log(`USAGE LIMITS RESET TIP: ${JSON.stringify(tip)}`);
      check('Hovering a reset marker shows account and plan, reset time, units restored and units lost, without the crosshair', tip.count === 1 && tip.lines[0] === 'codex-pro · Pro 100' && /^Resets \w{3} \d{1,2}:\d{2} (AM|PM)$/.test(tip.lines[1])
        && /^\+\d+ units restored$/.test(tip.lines[2]) && /^\d+ units lost at this reset$/.test(tip.lines[3]) && tip.lines.length === 4 && tip.cross === 0 && tip.inline === 0);
      {
        const section = await usage.locator(CODEX).boundingBox(), bubble = await usage.locator('.mock-tip').boundingBox();
        const top = Math.max(0, Math.min(section.y, bubble.y) - 12), bottom = Math.max(section.y + section.height, bubble.y + bubble.height) + 12;
        await shoot(usage, { path: join(usageDir, 'v6-limits-stacked-tip.png'), clip: { x: section.x - 12, y: top, width: section.width + 24, height: bottom - top } });
      }
      await usage.mouse.move(5, 5);
      const flag = await usage.evaluate(selector => {
        const chart = document.querySelector(selector), r = el => el.getBoundingClientRect(), plotNode = chart.querySelector('.su-pooled .su-plot'), plot = r(plotNode), nodes = [...chart.querySelectorAll('.su-flag')];
        const start = Number(plotNode.dataset.start), end = Number(plotNode.dataset.end);
        const flags = nodes.map(node => { const box = r(node), svg = r(node.querySelector('svg'));
          return { account: node.dataset.account, row: node.dataset.row, box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }, pole: Math.abs(svg.left + svg.width * 5 / 24 - (plot.left + (Number(node.dataset.t) - start) / (end - start) * plot.width)) }; });
        const overlap = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
        return { flags, apart: flags.every((a, i) => flags.every((b, j) => i === j || !overlap(a.box, b.box))), above: flags.every(item => item.box.bottom <= plot.top + 0.5),
          counts: chart.querySelectorAll('.su-flag-count').length, other: document.querySelectorAll('.su-provider-limits[data-provider="anthropic"] .su-flag').length };
      }, CODEX);
      const flagTips = [];
      for (const index of [0, 1]) {
        await usage.locator(`${CODEX} .su-flag`).nth(index).hover();
        await usage.waitForSelector('.mock-tip');
        flagTips.push(await usage.evaluate(() => [...document.querySelectorAll('.mock-tip span > span')].map(node => node.textContent)));
        await usage.mouse.move(5, 5);
      }
      console.log(`USAGE LIMITS FLAG: ${JSON.stringify({ flag, flagTips })}`);
      check('Each banked credit gets its own flag above the Codex plot, pole on its expiry within 1px, the close second one lifted onto the next row without overlap, no count badge, one tooltip line each', flag.flags.length === 2 && flag.flags.every(item => item.pole <= 1)
        && flag.flags.map(item => item.row).join() === '0,1' && flag.apart && flag.above && flag.counts === 0 && flag.other === 0
        && flagTips.every(lines => lines.length === 1) && /^codex-team · banked reset expires \w{3} \d{1,2}:\d{2} (AM|PM)$/.test(flagTips[0][0]) && /^codex-pro · banked reset expires \w{3} \d{1,2}:\d{2} (AM|PM)$/.test(flagTips[1][0]));
      const resetsStyle = await usage.evaluate(selector => {
        const chart = document.querySelector(selector), curve = chart.querySelector('.su-line.su-projected');
        return { segments: chart.querySelectorAll('.su-reset-seg').length, marks: chart.querySelectorAll('.su-reset-mark').length, dash: getComputedStyle(curve).strokeDasharray,
          points: curve.getAttribute('d').match(/[ML][\d.]+,[\d.]+/g).map(point => point.slice(1).split(',').map(Number)) };
      }, CODEX);
      check('Reset discs have no segment overlay and the normal dashed curve still draws the vertical reset steps', resetsStyle.marks > 0 && resetsStyle.segments === 0 && resetsStyle.dash === '5px, 4px'
        && resetsStyle.points.some((point, index, points) => index > 0 && point[0] === points[index - 1][0] && point[1] < points[index - 1][1]));
      await usage.mouse.move(5, 5);
    }
    // The filled span runs back from Now, which is at the right end of the slider.
    const sliderFill = async () => {
      const slider = usage.locator('.su-lookback input[type=range]'), box = await slider.boundingBox();
      const png = (await slider.screenshot()).toString('base64');
      return usage.evaluate(async ([data, width, height, share]) => {
        const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        const scale = image.width / width, row = Math.round(height / 2 * scale), at = x => [...context.getImageData(Math.round(x * scale), row, 1, 1).data.slice(0, 3)];
        const thumb = 6 + (width - 12) * share, distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        const color = at(thumb), left = thumb > 14 ? at(thumb - 10) : null, right = thumb < width - 14 ? at(thumb + 10) : null;
        return { thumb, color, left, right, leftFilled: left ? distance(left, color) < 40 : null, rightFilled: right ? distance(right, color) < 40 : null };
      }, [png, box.width, box.height, Number(await slider.evaluate(el => el.style.getPropertyValue('--su-share')))]);
    };
    {
      await openLookback();
      const popover = await lookbackPlacement();
      console.log(`USAGE LOOKBACK POPOVER: ${JSON.stringify(popover)}`);
      check('The pencil opens one slider popover outside the page, showing the chosen period left of the track', popover.inPopover && popover.expanded === 'true' && popover.count === 1 && popover.text === '12h'
        && popover.valueLeft?.text === '12h' && popover.valueLeft.left && popover.valueLeft.inside && popover.valueLeft.middle);
      check('The lookback popover sits below the averaging arrow, leaving the arrow and its label visible, with the track\'s right end on the arrow\'s right end', popover.belowArrow && popover.labelClear && Math.abs(popover.rightGap) <= 1);
      await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v6-limits-lookback-popover.png') });
      const fill = await sliderFill();
      console.log(`USAGE SLIDER FILL: ${JSON.stringify(fill)}`);
      check('Limits lookback slider runs longest-first and fills the track to the right of the thumb', await usage.locator('.su-lookback input[type=range]').inputValue() === '6' && fill.rightFilled === true && fill.leftFilled === false);
      const range = usage.locator('.su-lookback input[type=range]');
      await range.focus(); await usage.keyboard.press('ArrowRight');
      await usage.waitForFunction(() => document.querySelector('.su-lookback input[type=range]')?.getAttribute('aria-valuetext') === '5h');
      const right = await range.getAttribute('aria-valuetext');
      await usage.keyboard.press('ArrowLeft'); await usage.keyboard.press('ArrowLeft');
      await usage.waitForFunction(() => document.querySelector('.su-lookback input[type=range]')?.getAttribute('aria-valuetext') === '1d');
      check('Limits lookback arrow keys follow the visual direction (Right = shorter) with the stop as aria-valuetext', right === '5h' && await range.getAttribute('aria-valuetext') === '1d' && await range.getAttribute('aria-label') === 'Averaging period');
      await usage.keyboard.press('ArrowRight');
      await usage.waitForFunction(() => document.querySelector('.su-lookback input[type=range]')?.getAttribute('aria-valuetext') === '12h');
      await closeLookback();
      check('Escape closes the lookback popover and the pencil reports it collapsed', await usage.locator(`${CODEX} .su-lookback-edit`).getAttribute('aria-expanded') === 'false');
    }
    const pooledPlot = await usage.locator(`${CODEX} .su-pooled .su-plot`).boundingBox();
    await usage.mouse.move(pooledPlot.x + pooledPlot.width * 0.55, pooledPlot.y + pooledPlot.height / 2);
    check('Limits hover reports a projected value in plan units with its local time, on the hovered chart only', /^\w{3} \d{1,2}:\d{2}.* · \d+(\.\d)? units left \(projected\)$/.test(await usage.locator(`${CODEX} .su-pooled .su-tip`).textContent())
      && await usage.locator(`${ANTHROPIC} .su-pooled .su-tip`).count() === 0);
    await usage.mouse.move(5, 5);
    await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v6-limits-top.png') });
    {
      await usage.evaluate(selector => { const page = document.querySelector('.su-scroll'), section = document.querySelector(selector); page.scrollTop += section.getBoundingClientRect().top - page.getBoundingClientRect().top - 12; }, ANTHROPIC);
      await settle(usage);
      const scrolled = await usage.evaluate(selector => { const node = document.querySelector('.su-scroll'), page = node.getBoundingClientRect(), section = document.querySelector(selector), chart = section.querySelector('.su-pooled').getBoundingClientRect();
        const root = document.querySelector('.su'), bar = document.querySelector('.su-limits-controls').getBoundingClientRect();
        return { scrollTop: node.scrollTop, bottom: node.scrollHeight - node.clientHeight - node.scrollTop, top: section.getBoundingClientRect().top - page.top, chartShown: chart.top >= page.top && chart.bottom <= page.bottom,
          rootScroll: root.scrollTop, barTop: bar.top - root.getBoundingClientRect().top, paneBelowBar: page.top >= bar.bottom - 0.5 }; }, ANTHROPIC);
      console.log(`USAGE LIMITS SCROLLED: ${JSON.stringify(scrolled)}`);
      check('The overview scrolls to the Anthropic section and shows its whole chart', scrolled.scrollTop > 0 && (Math.abs(scrolled.top - 12) <= 1 || scrolled.bottom <= 1) && scrolled.chartShown);
      check('The controls bar stays at the top outside the scrolling pane, which starts below it', scrolled.rootScroll === 0 && Math.abs(scrolled.barTop - 14) <= 1 && scrolled.paneBelowBar);
      await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v6-limits-second.png') });
      await usage.evaluate(() => { document.querySelector('.su-scroll').scrollTop = 0; });
    }
    {
      const before = { rates: await rates(), paths: await usage.evaluate(() => [...document.querySelectorAll('.su-line.su-projected')].map(path => path.getAttribute('d'))), empty: (await measure()).empty?.right };
      await openLookback();
      await usage.locator('.su-lookback input[type=range]').fill('5');
      await usage.waitForFunction(() => document.querySelector('.su-lookback input[type=range]')?.getAttribute('aria-valuetext') === '1d');
      await settle(usage);
      const after = { rates: await rates(), paths: await usage.evaluate(() => [...document.querySelectorAll('.su-line.su-projected')].map(path => path.getAttribute('d'))), geometry: await measure(), other: await measureIn(ANTHROPIC) };
      console.log(`USAGE LIMITS 1D: ${JSON.stringify({ before, after })}`);
      check('The shared lookback slider changes every provider\'s drain rate text and projection', after.rates.length === 2 && after.rates.every((text, index) => text !== before.rates[index] && /^~\d+(\.\d)? units \/ h$/.test(text))
        && after.paths.every((path, index) => path !== before.paths[index]) && after.geometry.empty && Math.abs(after.geometry.empty.right - before.empty) > 1);
      check('Limits arrows still span Now to the moved zero crossing and Now − 1d to Now after the slider change, on both charts', Math.abs(after.geometry.empty.left - after.geometry.nowX) <= 1 && Math.abs(after.geometry.empty.right - after.geometry.emptyX) <= 1
        && averageOk(after.geometry) && labelsOk(after.geometry) && averageOk(after.other) && labelsOk(after.other) && /^Average over 1d/.test(after.other.average.text));
      const moved = await lookbackPlacement();
      check('The lookback popover stays below the arrow and aligned with its Now end after the averaging period changes', moved.belowArrow && moved.labelClear && Math.abs(moved.rightGap) <= 1);
      check('Limits lookback persists in the usage preferences as hours, not the slider position', await usage.evaluate(() => JSON.parse(localStorage.getItem('hermes.plugin.hermes-t3sidebar.usage-preferences')).lookback) === 24);
      const fill1d = await sliderFill();
      check('Limits lookback fill still starts at the moved thumb and runs to the right end', fill1d.rightFilled === true && fill1d.leftFilled === false);
      await usage.locator('.su-lookback input[type=range]').fill('1');
      await usage.waitForFunction(() => document.querySelector('.su-lookback input[type=range]')?.getAttribute('aria-valuetext') === '15d');
      await settle(usage);
      const clipped = await measure(), otherClipped = await measureIn(ANTHROPIC);
      console.log(`USAGE LIMITS 15D: ${JSON.stringify({ clipped, otherClipped })}`);
      check('The 15d trendline starts at the plot edge like its clipped arrow, or where it reaches the top of the plot', [clipped, otherClipped].every(item => item.trend && (Math.abs(item.trend.left - item.plotLeft) <= 1 || item.trend.atTop) && Math.abs(item.trend.right - item.nowX) <= 1));
      check('Limits 15d averaging lines are clipped at the plot edge with no left arrowhead or tick, on both charts', [clipped, otherClipped].every(geometry => geometry.lookbackX < geometry.plotLeft && averageOk(geometry) && geometry.average.arrows === 'end'
        && /^Average over \d+d · ~\d+(\.\d)? units \/ h$/.test(geometry.average.text) && labelsOk(geometry)));
      await usage.locator('.su-lookback input[type=range]').blur();
      await usage.locator('.su-lookback input[type=range]').fill('6');
      await usage.waitForFunction(() => document.querySelector('.su-lookback input[type=range]')?.getAttribute('aria-valuetext') === '12h');
      await closeLookback();
    }
    {
      const step = (side, direction, selector = CODEX) => usage.locator(`${selector} .su-axis-range[data-side=${side}] [data-direction=${direction}]`);
      const rangeState = () => usage.evaluate(() => {
        const r = el => el.getBoundingClientRect(), mid = box => (box.top + box.bottom) / 2, charts = [...document.querySelectorAll('.su-pooled')];
        return { days: charts.map(chart => { const plot = chart.querySelector('.su-plot'); return Math.round((Number(plot.dataset.end) - Number(plot.dataset.start)) / 864) / 100; }),
          ranges: charts.map(chart => `${chart.dataset.past}/${chart.dataset.future}`).join(),
          reachEnd: charts.every(chart => Math.abs(chart.querySelector('.su-line.su-projected').getBoundingClientRect().right - chart.querySelector('.su-plot').getBoundingClientRect().right) <= 2),
          placed: charts.map(chart => { const plot = r(chart.querySelector('.su-plot')), xaxis = r(chart.querySelector('.su-xaxis')), section = r(chart.closest('.su-provider-limits')), past = r(chart.querySelector('.su-axis-range[data-side=past]')), future = r(chart.querySelector('.su-axis-range[data-side=future]'));
            return past.right <= plot.left + 1 && future.left >= plot.right - 1 && past.left >= section.left && future.right <= section.right + 1 && [past, future].every(box => Math.abs(mid(box) - mid(xaxis)) <= 3); }),
          buttons: [...document.querySelectorAll('.su-axis-step')].every(button => { const box = r(button), svg = r(button.querySelector('svg')), style = getComputedStyle(button); return box.width === 18 && box.height === 18 && svg.width === 16 && svg.height === 16 && style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.borderTopWidth === '0px'; }),
          creases: [...document.querySelectorAll('.su-axis-crease')].every(node => node.getAttribute('aria-hidden') === 'true' && node.querySelector('svg[data-icon=UnfoldCrease]')),
          disabled: [...document.querySelectorAll('.su-axis-step:disabled')].map(button => button.getAttribute('aria-label')).join('|') };
      });
      const initial = await rangeState();
      console.log(`USAGE AXIS RANGES DEFAULT: ${JSON.stringify(initial)}`);
      check('Every Limits chart has a past range control left of its x axis and a future one right of it, 18px buttons with 16px glyphs around a decorative crease', initial.placed.every(Boolean) && initial.placed.length === 2 && initial.buttons && initial.creases);
      check('Weekly defaults are seven days of past and seven ahead on every chart, every arrow enabled between the stops', initial.ranges === '168/168,168/168' && initial.days.join() === '14,14' && initial.disabled === '');
      await step('future', 'right').hover();
      await transitionsSettled(usage, `${CODEX} .su-axis-range[data-side=future] [data-direction]`);
      const hovered = await usage.evaluate(selector => { const button = document.querySelector(`${selector} .su-axis-range[data-side=future] [data-direction=right]`), other = document.querySelector(`${selector} .su-axis-range[data-side=future] [data-direction=left]`); return [getComputedStyle(button).color, getComputedStyle(other).color, getComputedStyle(button).backgroundColor]; }, CODEX);
      await shoot(usage.locator(`${CODEX} .su-limits-grid`), { path: join(usageDir, 'v6-limits-axis-range-hover.png') });
      check('Hovering a range arrow lifts its colour and tints its background, leaving its neighbour at rest', hovered[0] !== hovered[1] && hovered[2] !== 'rgba(0, 0, 0, 0)');
      await step('future', 'right').focus();
      await usage.keyboard.press('Space');
      await usage.waitForFunction(() => [...document.querySelectorAll('.su-pooled')].every(chart => chart.dataset.future === '720'));
      await step('past', 'left', ANTHROPIC).click();
      await usage.waitForFunction(() => [...document.querySelectorAll('.su-pooled')].every(chart => chart.dataset.past === '720'));
      await usage.waitForFunction(() => window.hermesT3SidebarHarness.calls.some(call => call[0] === 'rest' && call[1] === '/usage/limits?hours=720'));
      await usage.mouse.move(5, 5);
      await usage.locator(`${CODEX} .su-axis-range[data-side=future] [data-direction=right]`).blur();
      await settle(usage);
      const extended = await rangeState(), geometry = await measure(), other = await measureIn(ANTHROPIC), axis = await axisState(`${CODEX} .su-pooled`), otherAxis = await axisState(`${ANTHROPIC} .su-pooled`);
      const plot = await usage.evaluate(selector => { const node = document.querySelector(`${selector} .su-pooled .su-plot`); return [Number(node.dataset.start), Number(node.dataset.end)]; }, CODEX);
      const midnights = await pageMidnights(...plot);
      const saved = await usage.evaluate(() => JSON.parse(localStorage.getItem('hermes.plugin.hermes-t3sidebar.usage-preferences')).range);
      console.log(`USAGE AXIS RANGES 30D+30D: ${JSON.stringify({ extended, geometry, other, axis, otherAxis, midnights, saved })}`);
      check('The keyboard and either chart\'s arrows extend every chart to 30 days back and 30 ahead, persisted in client storage', extended.ranges === '720/720,720/720' && extended.days.join() === '60,60' && extended.reachEnd && extended.placed.every(Boolean)
        && extended.disabled === 'Longest past shown|Longest projection shown|Longest past shown|Longest projection shown' && saved.weekly.past === 720 && saved.weekly.future === 720 && saved.session.past === 5 && saved.session.future === 24);
      check('Limits 60-day charts keep one gridline per midnight, readable labels and their measurements', axis.dayLines === midnights && otherAxis.dayLines === midnights && midnights >= 59 && monthsOnChange(axis.labels) && !axis.overlap && !otherAxis.overlap
        && averageOk(geometry) && geometry.lookbackX > geometry.plotLeft && labelsOk(geometry) && averageOk(other) && labelsOk(other));
      check('Limits 60-day 12h averaging span is too short for inner arrowheads, so they point in from outside', geometry.average.tight && geometry.average.right - geometry.average.left < 16 && other.average.tight);
      await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v6-limits-30d.png') });
      const densePlacement = [await markPlacementMatchesOneAtATime(usage, CODEX), await markPlacementMatchesOneAtATime(usage, ANTHROPIC)];
      console.log(`USAGE LIMITS 30D MARK PLACEMENT: ${JSON.stringify(densePlacement)}`);
      check('30-day mark labels sit where one-label-at-a-time placement puts them', densePlacement.every(item => item.same) && densePlacement.some(item => item.labels > 0));
      await step('past', 'right').click(); await step('future', 'left').click();
      await usage.waitForFunction(() => [...document.querySelectorAll('.su-pooled')].every(chart => chart.dataset.past === '168' && chart.dataset.future === '168'));
      await usage.mouse.move(5, 5);
    }
    // Range glides and peak zooms run on animation frames, so these pages pause their clock and step it one 16ms frame at a time: every sample is taken at a known time.
    const stepFrames = async (page, read, done) => {
      const samples = [];
      for (let frame = 0; frame < 600; frame++) {
        await page.clock.runFor(16);
        const sample = await page.evaluate(read);
        if (sample) samples.push(sample); else if (samples.length && await page.evaluate(done)) break;
      }
      return samples;
    };
    {
      const glide = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
      glide.on('pageerror', error => errors.push(error.message));
      await glide.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
      await glide.goto(`http://127.0.0.1:${server.address().port}/?route=/t3sidebar-limits`);
      await glide.waitForSelector(`${CODEX} .su-axis-range[data-side=future]`);
      await glide.clock.pauseAt(await glide.evaluate(() => Date.now()) + 1000);
      await glide.locator(`${CODEX} .su-axis-range[data-side=future] [data-direction=right]`).dispatchEvent('click');
      const samples = await stepFrames(glide, `(() => {
        const grid = document.querySelector('${CODEX} .su-limits-grid');
        if (!grid.dataset.gliding) return null;
        const plot = grid.querySelector('.su-plot').getBoundingClientRect(), [x0, , width] = grid.querySelector('.su-plot > svg').getAttribute('viewBox').split(' ').map(Number);
        const now = grid.querySelector('.su-now'), share = parseFloat(now.style.left) / 100, drawn = plot.left + (share * 1000 - x0) / width * plot.width;
        const empty = grid.querySelector('.su-measure[data-kind=empty] .su-measure-span');
        return { width, offset: Math.abs(now.getBoundingClientRect().left - drawn), measure: empty ? Math.abs(empty.getBoundingClientRect().left - now.getBoundingClientRect().left) : null, clip: getComputedStyle(grid.querySelector('.su-plot')).overflowX };
      })()`, `document.querySelector('${CODEX} .su-pooled').dataset.future === '720'`);
      const result = await glide.evaluate(selector => {
        const grid = document.querySelector(`${selector} .su-limits-grid`), plot = grid.querySelector('.su-plot').getBoundingClientRect(), now = grid.querySelector('.su-now');
        return { gliding: !!grid.dataset.gliding, future: grid.closest('.su-pooled')?.dataset.future ?? document.querySelector(`${selector} .su-pooled`).dataset.future, viewBox: grid.querySelector('.su-plot > svg').getAttribute('viewBox'), translates: [...grid.querySelectorAll('.su-xaxis > span, .su-marks > *, .su-now, .su-empty-dot')].filter(node => node.style.translate).length,
          nowAt: Math.abs(now.getBoundingClientRect().left - (plot.left + parseFloat(now.style.left) / 100 * plot.width)), clip: getComputedStyle(grid.querySelector('.su-plot')).overflowX };
      }, CODEX);
      console.log(`USAGE RANGE GLIDE: ${JSON.stringify({ frames: samples.length, widths: samples.map(item => Math.round(item.width)), maxOffset: Math.max(...samples.map(item => item.offset)), maxMeasure: Math.max(...samples.map(item => item.measure ?? 0)), ...result })}`);
      check('A range change glides over several frames, widening the SVG window from the old range to the new one', samples.length >= 5 && samples.every((item, index, all) => index === 0 || item.width >= all[index - 1].width - 1e-6) && samples[0].width < 1000);
      check('During the glide the Now line stays on the SVG\'s time mapping within 1.5px, with the plot clipped at its sides', samples.length > 0 && samples.every(item => item.offset <= 1.5 && item.clip === 'clip'));
      check('During the glide the time-to-empty arrow keeps starting on the Now line within 1.5px', samples.some(item => item.measure !== null) && samples.every(item => item.measure === null || item.measure <= 1.5));
      check('After the glide the SVG viewBox, translates and clipping are back to the instant-change state', !result.gliding && result.future === '720' && result.viewBox === '0 0 1000 100' && result.translates === 0 && result.nowAt <= 0.5 && result.clip === 'visible');
      await glide.close();
    }
    {
      const glide = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
      glide.on('pageerror', error => errors.push(error.message));
      await glide.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
      await glide.goto(`http://127.0.0.1:${server.address().port}/?route=/t3sidebar-usage`);
      await glide.waitForSelector('.su-chart[data-metric="user_messages"] svg g[data-series]');
      await glide.clock.pauseAt(await glide.evaluate(() => Date.now()) + 1000);
      const period = `(() => {
        const charts = [...document.querySelectorAll('.su-chart[data-metric]')];
        if (!charts[0]?.dataset.gliding) return null;
        const bottom = charts.at(-1), plot = bottom.querySelector('.su-plot').getBoundingClientRect(), boxes = charts.map(chart => chart.querySelector('.su-plot > svg').getAttribute('viewBox'));
        const [x0, , width] = boxes[0].split(' ').map(Number);
        const offsets = [...bottom.querySelectorAll('.su-xaxis > span:not([data-edge])')].map(span => { const box = span.getBoundingClientRect(), share = parseFloat(span.style.left) / 100; return Math.abs((box.left + box.right) / 2 - (plot.left + (share * 1000 - x0) / width * plot.width)); });
        return { width, shared: new Set(boxes).size === 1, offset: Math.max(0, ...offsets), days: bottom.querySelectorAll('.su-day-grid').length, clip: getComputedStyle(bottom.querySelector('.su-plot')).overflowX };
      })()`;
      const days = count => `document.querySelectorAll('.su-chart[data-metric="user_messages"] .su-day-grid').length === ${count} && !document.querySelector('.su-chart[data-gliding]')`;
      const state = () => glide.evaluate(() => { const charts = [...document.querySelectorAll('.su-chart[data-metric]')];
        return { boxes: charts.map(chart => chart.querySelector('.su-plot > svg').getAttribute('viewBox')).join(), translates: document.querySelectorAll('.su-xaxis > span[style*="translate"]').length, days: charts.at(-1).querySelectorAll('.su-day-grid').length, gliding: charts.some(chart => chart.dataset.gliding) }; });
      const settled = Array(4).fill('0 0 1000 100').join();
      await glide.locator('.su-axis-range [data-direction=left]').first().dispatchEvent('click');
      const growing = await stepFrames(glide, period, days(30)), grow = await state();
      console.log(`USAGE PERIOD GLIDE 7D→30D: ${JSON.stringify({ frames: growing.length, widths: growing.map(item => Math.round(item.width)), maxOffset: Math.max(...growing.map(item => item.offset)), ...grow })}`);
      check('Usage 7d → 30d glides all four charts through one window, widening from the old seven days', growing.length >= 5 && growing.every(item => item.shared && item.days === 30 && item.clip === 'clip') && growing[0].width < 300 && growing.every((item, index, all) => index === 0 || item.width >= all[index - 1].width - 1e-6));
      check('During the usage glide the x-axis labels stay on the SVG\'s time mapping within 1.5px', growing.length > 0 && growing.every(item => item.offset <= 1.5));
      check('After the usage glide every viewBox and translate is back to the instant-change state', grow.boxes === settled && grow.translates === 0 && !grow.gliding && grow.days === 30);
      await glide.locator('.su-axis-range [data-direction=right]').last().dispatchEvent('click');
      const shrinking = await stepFrames(glide, period, days(7)), shrink = await state();
      console.log(`USAGE PERIOD GLIDE 30D→7D: ${JSON.stringify({ frames: shrinking.length, widths: shrinking.map(item => Math.round(item.width)), days: shrinking.map(item => item.days), ...shrink })}`);
      check('Usage 30d → 7d zooms in on the 30-day drawing, then draws the seven days once', shrinking.length >= 5 && shrinking.every(item => item.shared && item.days === 30) && shrinking.every((item, index, all) => index === 0 || item.width <= all[index - 1].width + 1e-6) && shrinking.at(-1).width < 300
        && shrink.boxes === settled && shrink.translates === 0 && shrink.days === 7);
      const zoom = `(() => {
        const chart = document.querySelector('.su-chart[data-metric="agents"]');
        if (!chart?.dataset.zooming) return null;
        const [, top, , height] = chart.querySelector('.su-plot > svg').getAttribute('viewBox').split(' ').map(Number);
        return { top, height, clip: getComputedStyle(chart.querySelector('.su-plot')).overflowY };
      })()`;
      // The dotted line's fade is a CSS transition on the document timeline, so it is caught as the zoom starts and read halfway.
      const armFade = () => glide.evaluate(() => {
        window.__fade = null;
        const chart = document.querySelector('.su-chart[data-metric="agents"]');
        const observer = new MutationObserver(() => {
          if (!chart.dataset.zooming) return;
          observer.disconnect();
          const line = chart.querySelector('.su-peak-line'), transition = line.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'opacity');
          if (!transition) { window.__fade = -1; return; }
          transition.pause(); transition.currentTime = transition.effect.getComputedTiming().endTime / 2;
          window.__fade = Number(getComputedStyle(line).opacity); transition.finish();
        });
        observer.observe(chart, { attributes: true, attributeFilter: ['data-zooming'] });
      });
      const zoomState = () => glide.evaluate(() => { const chart = document.querySelector('.su-chart[data-metric="agents"]');
        return { fade: window.__fade, box: chart.querySelector('.su-plot > svg').getAttribute('viewBox'), zooming: !!chart.dataset.zooming, moved: chart.querySelectorAll('.su-yaxis span[style*="translate"]').length,
          top: Math.max(...[...chart.querySelectorAll('.su-yaxis span')].map(node => Number(node.dataset.tick))), pressed: chart.querySelector('.su-peak-toggle').getAttribute('aria-pressed'), opacity: Number(getComputedStyle(chart.querySelector('.su-peak-line')).opacity) }; });
      const zoomed = `!document.querySelector('.su-chart[data-zooming]')`;
      const tall = await zoomState();
      await armFade();
      await glide.locator('.su-peak-toggle').dispatchEvent('click');
      const hiding = await stepFrames(glide, zoom, zoomed), hidden = await zoomState();
      console.log(`USAGE PEAK ZOOM HIDE: ${JSON.stringify({ frames: hiding.length, heights: hiding.map(item => Math.round(item.height)), top: [tall.top, hidden.top], ...hidden })}`);
      check('Hiding peaks zooms the agents y range in from the taller scale, clipped, while the dotted line fades, then settles on the means', hiding.length >= 5 && hiding.every(item => item.clip === 'clip') && hiding[0].height > 100
        && hiding.every((item, index, all) => index === 0 || item.height <= all[index - 1].height + 1e-6) && hidden.fade > 0 && hidden.fade < 1 && hidden.box === '0 0 1000 100' && hidden.moved === 0 && !hidden.zooming && hidden.top < tall.top && hidden.pressed === 'false' && hidden.opacity === 0);
      await armFade();
      await glide.locator('.su-peak-toggle').dispatchEvent('click');
      const showing = await stepFrames(glide, zoom, zoomed), shown = await zoomState();
      console.log(`USAGE PEAK ZOOM SHOW: ${JSON.stringify({ frames: showing.length, heights: showing.map(item => Math.round(item.height)), ...shown })}`);
      check('Showing peaks zooms the agents y range out from the means while the dotted line fades in, back to the first scale', showing.length >= 5 && showing[0].height < 100 && showing.every((item, index, all) => index === 0 || item.height >= all[index - 1].height - 1e-6)
        && shown.box === '0 0 1000 100' && shown.moved === 0 && shown.top === tall.top && shown.pressed === 'true' && shown.opacity === 1);
      await glide.close();
    }
    {
      await usage.locator(`${CODEX} .su-disclosure`).click();
      await usage.waitForSelector(`${CODEX} .su-account`);
      const accounts = await usage.evaluate(selector => {
        const r = el => el.getBoundingClientRect();
        const bars = [...document.querySelectorAll(`${selector} .su-window`)].map(row => { const bar = r(row.querySelector('.su-bar')), pace = row.querySelector('.su-pace'); return !pace || r(pace).left >= bar.left - 1 && r(pace).right <= bar.right + 1; });
        return { codex: document.querySelectorAll(`${selector} .su-account`).length, total: document.querySelectorAll('.su-account').length, paces: bars.length > 0 && bars.every(Boolean), overflowX: Math.max(...[...document.querySelectorAll('.su-top, .su-scroll')].map(el => el.scrollWidth - el.clientWidth)),
          inCard: [...document.querySelectorAll(`${selector} .su-account`)].every(account => account.parentElement.closest('.su-accounts-group')), names: [...document.querySelectorAll('.su-disclosure-names')].map(node => node.closest('.su-provider-limits').dataset.provider),
          stored: JSON.parse(localStorage.getItem('hermes.plugin.hermes-t3sidebar.usage-preferences')).accounts };
      }, CODEX);
      console.log(`USAGE LIMITS ACCOUNTS: ${JSON.stringify(accounts)}`);
      await checkFades('Limits accounts', usage, ['.su-disclosure-names', '.su-window-label']);
      check('Unfolding Codex accounts shows its two rows with pace ticks inside the bars, leaves Anthropic folded and stores the fold', accounts.codex === 2 && accounts.total === 2 && accounts.paces && accounts.overflowX <= 0 && accounts.inCard && accounts.names.join() === 'anthropic'
        && JSON.stringify(accounts.stored) === '{"openai-codex":true}');
      const thickness = await usage.evaluate(selector => [...document.querySelectorAll(`${selector} .su-window`)].map(row => { const track = row.querySelector('.su-bar-track').getBoundingClientRect(), bar = row.querySelector('.su-bar').getBoundingClientRect(), pace = row.querySelector('.su-pace')?.getBoundingClientRect();
        return { window: row.dataset.window, height: track.height, centred: Math.abs(track.top + track.height / 2 - (bar.top + bar.height / 2)) <= 0.5, pace: pace ? Math.round(pace.height) === track.height + 8 && Math.abs(pace.top + pace.height / 2 - (track.top + track.height / 2)) <= 0.5 : true }; }), CODEX);
      console.log(`USAGE LIMITS BAR THICKNESS: ${JSON.stringify(thickness)}`);
      check('Weekly limit bars are 10px and 5-hour bars 3px, each centred in its row with a pace tick overhanging 4px on both sides', thickness.map(row => row.window).join() === 'five_hour,weekly,weekly' && thickness.every(row => row.height === (row.window.startsWith('five_hour') ? 3 : 10) && row.centred && row.pace));
      const banked = await usage.evaluate(() => {
        const rgb = el => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const paint = canvas.getContext('2d'); paint.fillStyle = getComputedStyle(el).color; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data.slice(0, 3)]; };
        return Object.fromEntries(['acct-team', 'acct-prolite'].map(id => { const account = document.querySelector(`.su-account[data-account="${id}"]`), bars = account.querySelector('.su-windows').getBoundingClientRect();
          return [id, [...account.querySelectorAll('.su-banked-credit')].map(line => ({ text: line.textContent, soon: line.dataset.soon, color: rgb(line), countdown: rgb(line.querySelector('.su-banked-in')).join() === rgb(account.querySelector('.su-window-reset')).join(), below: line.getBoundingClientRect().top >= bars.bottom }))]; }));
      });
      console.log(`USAGE LIMITS BANKED: ${JSON.stringify(banked)}`);
      const [teamSoon, teamLater] = banked['acct-team'], [proSoon, proLater] = banked['acct-prolite'];
      // The countdown texts depend on the moving page clock, so their exact values are left to the fixed-clock JSDOM test.
      check('Each Codex account lists its banked resets under its bars, soonest first: the one expiring within a day in orange, its countdown in the bars\' reset grey', banked['acct-team'].length === 2 && banked['acct-prolite'].length === 2 && [...banked['acct-team'], ...banked['acct-prolite']].every(line => line.countdown)
        && [teamSoon, teamLater, proSoon, proLater].every(line => line.below) && [teamSoon, proSoon].every(line => line.soon === 'true') && [teamLater, proLater].every(line => line.soon === 'false')
        && teamSoon.color[0] > teamSoon.color[2] + 60 && teamLater.color.join() !== teamSoon.color.join());
      // Codex chooses the credit, so redemption is per account, not per credit.
      const redeemBoxes = await usage.evaluate(() => {
        const rgb = el => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const paint = canvas.getContext('2d'); paint.fillStyle = getComputedStyle(el).color; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data.slice(0, 3)]; };
        return Object.fromEntries(['acct-team', 'acct-prolite'].map(id => { const account = document.querySelector(`.su-account[data-account="${id}"]`), buttons = account.querySelectorAll('.su-redeem-use'), list = account.querySelector('.su-banked').getBoundingClientRect(), box = buttons[0].getBoundingClientRect(), bars = account.querySelector('.su-windows').getBoundingClientRect(), color = rgb(buttons[0]);
          return [id, { count: buttons.length, state: buttons[0].dataset.state, text: buttons[0].textContent, border: getComputedStyle(buttons[0]).borderTopStyle, spans: Math.abs(box.top - list.top) <= 0.5 && Math.abs(box.bottom - list.bottom) <= 0.5, right: box.left >= list.right, flush: Math.abs(box.right - bars.right) <= 1, green: color[1] > color[0] + 40 }]; }));
      });
      console.log(`USAGE LIMITS REDEEM BUTTONS: ${JSON.stringify(redeemBoxes)}`);
      check('Each Codex account has one solid green Use one button right of its banked resets, spanning the list\'s full height, flush with the bars\' right edge', Object.values(redeemBoxes).every(box => box.count === 1 && box.state === 'usable' && box.text === 'Use one' && box.border === 'solid' && box.spans && box.right && box.flush && box.green));
      await usage.locator('.su-account[data-account="acct-prolite"] .su-redeem-use').click();
      await usage.waitForSelector('[role=dialog] .su-redeem-bar');
      const redeemDialog = await usage.evaluate(() => { const dialog = document.querySelector('[role=dialog]'), bar = dialog.querySelector('.su-redeem-bar').getBoundingClientRect(), lose = dialog.querySelector('.su-redeem-lose').getBoundingClientRect();
        return { title: dialog.getAttribute('aria-label'), lost: dialog.querySelector('.su-redeem-lost').textContent, share: lose.width / bar.width, gain: dialog.querySelector('.su-redeem-gain')?.textContent ?? null }; });
      console.log(`USAGE LIMITS REDEEM DIALOG: ${JSON.stringify(redeemDialog)}`);
      const lostShare = Number(/^(\d+)%/.exec(redeemDialog.lost)?.[1]) / 100;
      check('Use one asks for confirmation with the weekly share lost, its units and a bar hatched over exactly that share', redeemDialog.title === 'Use one banked reset on codex-pro?' && /^\d+%of the weekly allowance lost · \d+ units$/.test(redeemDialog.lost)
        && Math.abs(redeemDialog.share - lostShare) < 0.01 && redeemDialog.gain === `+${Math.round((1 - lostShare) * 100)}%`);
      await shoot(usage.locator('[role=dialog]'), { path: join(usageDir, 'v7-limits-redeem-dialog.png') });
      await usage.locator('[role=dialog] button', { hasText: 'Cancel' }).click();
      await usage.waitForSelector('[role=dialog]', { state: 'detached' });
      check('Cancel closes the confirmation without posting', !(await usage.evaluate(() => window.hermesT3SidebarHarness.calls.some(call => call[0] === 'rest' && call[1] === '/usage/limits/redeem'))));
      await usage.evaluate(async () => { const harness = window.hermesT3SidebarHarness, data = harness.syntheticUsageLimits(168, 'mixed');
        for (const account of data.providers.find(item => item.provider === 'openai-codex').accounts) for (const win of account.windows) if (win.scope !== 'model') win.remaining_percent = Math.max(win.remaining_percent ?? 0, 85);
        harness.control.usageLimits = data; await harness.queryClient.refetchQueries(); });
      await usage.waitForSelector('.su-account[data-account="acct-prolite"] .su-redeem-use[data-state=locked]');
      const locked = await usage.evaluate(() => [...document.querySelectorAll('.su-redeem-use')].map(node => ({ state: node.dataset.state, disabled: node.getAttribute('aria-disabled'), border: getComputedStyle(node).borderTopStyle, icon: node.querySelector('svg')?.dataset.icon, note: node.querySelector('small')?.textContent })));
      console.log(`USAGE LIMITS REDEEM LOCKED: ${JSON.stringify(locked)}`);
      check('With every bar at 80% or more the button stays but reads as unavailable by shape: a dashed border', locked.length === 2 && locked.every(item => item.state === 'locked' && item.border === 'dashed'));
      await usage.evaluate(selector => { const page = document.querySelector('.su-scroll'), toggle = document.querySelector(`${selector} .su-disclosure`); page.scrollTop += toggle.getBoundingClientRect().top - page.getBoundingClientRect().top - 260; }, CODEX);
      await settle(usage);
      await shoot(usage.locator(`${CODEX} .su-accounts`), { path: join(usageDir, 'v7-limits-redeem-locked.png') });
      await usage.evaluate(async () => { const harness = window.hermesT3SidebarHarness; harness.control.usageLimits = null; await harness.queryClient.refetchQueries(); });
      await usage.waitForSelector('.su-account[data-account="acct-prolite"] .su-redeem-use[data-state=usable]');
      await usage.evaluate(selector => { const page = document.querySelector('.su-scroll'), toggle = document.querySelector(`${selector} .su-disclosure`); page.scrollTop += toggle.getBoundingClientRect().top - page.getBoundingClientRect().top - 260; }, CODEX);
      await settle(usage);
      await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'v6-limits-accounts.png') });
      await usage.locator(`${CODEX} .su-disclosure`).click();
      await usage.evaluate(() => { document.querySelector('.su-scroll').scrollTop = 0; });
    }
    {
      const loggedOut = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
      loggedOut.on('pageerror', error => errors.push(error.message));
      await loggedOut.emulateMedia({ reducedMotion: 'reduce' });
      await loggedOut.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
      await loggedOut.goto(`http://127.0.0.1:${server.address().port}/?limits=logged-out&route=/t3sidebar-limits`);
      await loggedOut.waitForSelector('.su-pooled .su-line.su-projected');
      await loggedOut.waitForSelector('.sf-footer .sf-limit');
      const state = await loggedOut.evaluate(() => {
        const row = document.querySelector('.su-provider-limits[data-auth="logged_out"]'), r = el => el.getBoundingClientRect();
        return { sections: [...document.querySelectorAll('.su-provider-limits')].map(node => node.dataset.provider), text: row?.querySelector('.su-logged-out-row')?.textContent, chart: !!row?.querySelector('.su-pooled'), disclosure: !!row?.querySelector('.su-disclosure'),
          height: row ? r(row).height : null, mark: !!row?.querySelector('svg[data-provider-mark]'), footer: [...document.querySelectorAll('.sf-footer .sf-limit')].map(item => item.dataset.provider).join() };
      });
      console.log(`USAGE LIMITS LOGGED OUT: ${JSON.stringify(state)}`);
      check('Logged-out Anthropic is a compact muted row after the Codex chart, without a chart or accounts, and is left out of the footer', state.sections.join() === 'openai-codex,anthropic'
        && state.text === 'Anthropic · logged out in Hermes — sign in to track limits' + 'No usable Anthropic credential in the Hermes pool' && !state.chart && !state.disclosure && state.mark && state.height < 60 && state.footer === 'openai-codex');
      await loggedOut.evaluate(() => { const page = document.querySelector('.su-scroll'); page.scrollTop = page.scrollHeight; });
      await shoot(loggedOut.locator('.harness-page'), { path: join(usageDir, 'v6-limits-logged-out.png') });
      await loggedOut.close();
    }
    {
      const light = await browser.newPage({ viewport: { width: 1300, height: 1000 }, deviceScaleFactor: 1, timezoneId: 'Europe/Paris' });
      light.on('pageerror', error => errors.push(error.message));
      await light.emulateMedia({ reducedMotion: 'reduce' });
      await light.clock.install({ time: new Date('2026-10-28T15:00:00+01:00') });
      // Legacy Limits tabs stored a `provider` field in usage preferences.
      await light.goto(`http://127.0.0.1:${server.address().port}/?limits=light`);
      await light.evaluate(() => localStorage.setItem('hermes.plugin.hermes-t3sidebar.usage-preferences', JSON.stringify({ provider: 'anthropic' })));
      await light.reload();
      await light.waitForSelector('.sf-footer .sf-limit');
      const footer = await light.evaluate(() => { const items = [...document.querySelectorAll('.sf-limit')]; return { items: items.map(item => `${item.dataset.provider}:${item.dataset.status}:${item.querySelector('[data-verdict-icon] svg')?.getAttribute('data-icon')}:${item.dataset.severity}`), label: document.querySelector('.sf-limits').getAttribute('aria-label') }; });
      check('Footer items show the clock-x for every pool whose quota will expire unused, coloured by severity (Codex 30-50% of its capacity: orange; Anthropic 15-30%: yellow)', footer.items.join() === 'openai-codex:waste:ClockX:medium,anthropic:waste:ClockX:caution' && /OpenAI Codex: \d+ \/ 120 units · \d+ units will expire unused by \w{3}\./.test(footer.label));
      const glyphOpacity = () => light.evaluate(() => getComputedStyle(document.querySelector('.sf-limit[data-severity=medium] .su-verdict-icon')).opacity);
      await transitionsSettled(light, '.sf-limit .su-verdict-icon');
      const restingGlyph = await glyphOpacity();
      await light.locator('.sf-footer .sf-limits').hover();
      await transitionsSettled(light, '.sf-limit .su-verdict-icon');
      check('Limits button hover lifts the coloured verdict glyph from 0.75 to full opacity with the neutral items', restingGlyph === '0.75' && await light.locator('.sf-footer .sf-limits').evaluate(el => el.matches(':hover')) && await glyphOpacity() === '1');
      await light.locator('.sf-footer .sf-limits').click();
      // The mark is zero-width and its children overflow, so waiting for visibility would time out.
      await light.waitForSelector(`${CODEX} .su-pooled .su-waste`, { state: 'attached' });
      const opened = await light.evaluate(() => ({ route: document.querySelector('.harness-route')?.dataset.route, sections: [...document.querySelectorAll('.su-provider-limits')].map(node => node.dataset.provider).join() }));
      check('Clicking the Limits button opens the overview of every provider, ignoring a stored provider choice', opened.route === '/t3sidebar-limits' && opened.sections === 'openai-codex,anthropic');
      await settle(light);
      const waste = await wasteGeometry(light, CODEX);
      const empty = await light.locator(`${CODEX} .su-measure[data-kind="empty"]`).count();
      console.log(`USAGE LIMITS WASTE (light): ${JSON.stringify({ waste, empty })}`);
      check('Limits light week: a factual waste verdict after an orange clock-x (30-50% of the capacity) and a waste measurement at the reset, no time-to-empty', waste.verdict?.status === 'waste' && waste.verdict.severity === 'medium' && waste.verdict.icon === 'ClockX'
        && waste.verdict.iconColor[0] > waste.verdict.iconColor[2] + 60 && /^\d+(\.\d)? units will expire unused by \w{3}$/.test(waste.verdict.text) && waste.marks.length >= 1 && waste.marks.every(mark => wasteOk(mark, 'codex-pro · Pro 100')) && waste.apart && empty === 0);
      await light.mouse.move(5, 5);
      await shoot(light.locator('.harness-page'), { path: join(usageDir, 'v6-limits-7d-waste.png') });
      await light.close();
    }
    await usage.setViewportSize({ width: 900, height: 1000 });
    await usage.waitForSelector('.su-pooled .su-measures');
    // A fixed frame count can race ResizeObserver delivery after a resize.
    await usage.waitForFunction(() => [...document.querySelectorAll('.su-measures')].every(row => {
      const width = row.getBoundingClientRect().width, gap = label => label.dataset.align !== 'end' && (label.dataset.side === 'left' || label.dataset.side === 'right') ? 1 : 0;
      return [...row.querySelectorAll('.su-measure-label')].every(label => Math.abs(parseFloat(label.style.maxWidth) - Math.max(0, (Number(label.dataset.high) - Number(label.dataset.low)) / 100 * width - gap(label) * 12)) < 1);
    }), null, { timeout: 30000 });
    await settle(usage);
    {
      const geometry = await measure(), other = await measureIn(ANTHROPIC), overflow = await usage.evaluate(() => Math.max(...[...document.querySelectorAll('.su-top, .su-scroll')].map(el => el.scrollWidth - el.clientWidth)));
      console.log(`USAGE LIMITS NARROW: ${JSON.stringify({ geometry, other, overflow })}`);
      await checkFades('narrow Limits', usage, ['.su-measure-text']);
      check('Limits page fits a narrow workspace: no overflow and every chart keeps its measurement labels on their side of Now', overflow <= 0 && averageOk(geometry) && labelsOk(geometry, { full: false }) && averageOk(other) && labelsOk(other, { full: false }));
      const narrowPlacement = [await markPlacementMatchesOneAtATime(usage, CODEX), await markPlacementMatchesOneAtATime(usage, ANTHROPIC)];
      console.log(`USAGE LIMITS NARROW MARK PLACEMENT: ${JSON.stringify(narrowPlacement)}`);
      check('Narrow-workspace mark labels sit where one-label-at-a-time placement puts them', narrowPlacement.every(item => item.same) && narrowPlacement.some(item => item.labels > 0));
    }
    await usageButton.click();
    await usage.waitForSelector('.su-chart[data-metric="tokens"]');
    layout = await usageLayout();
    check('Usage page fits a narrow workspace without horizontal overflow', layout.overflowX <= 0 && layout.inside && layout.aligned);
    await shoot(usage.locator('.harness-page'), { path: join(usageDir, 'usage-narrow.png') });
    await usage.close();
  }
}
