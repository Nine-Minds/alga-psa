#!/usr/bin/env node
/**
 * Opens every route at 1440 px and measures its controls, edges and menus against
 * docs/ui/design_guidelines.md ("Sizes and spacing"). A second look opens the tabs and what stands
 * behind the "New" and "Add" buttons. Run it on a disposable database; see README.md.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { measurePage } from './measure-page.mjs';
import { areaOf, hrefFor, listRoutes, portalSlug, renderReport, routeMatcher } from './routes.mjs';

const TAB = 'main [role="tab"]:not([aria-selected="true"]):not([disabled])';
const ROOT = resolve(import.meta.dirname, '../..');
const LOGINS = {
  msp: { path: '/auth/msp/signin', email: '#msp-email-field', password: '#msp-password-field', env: 'MSP' },
  portal: { path: '/auth/client-portal/signin', email: '#client-email-field', password: '#client-password-field', env: 'PORTAL' },
};

const { values: options } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    params: { type: 'string' },
    only: { type: 'string' },
    out: { type: 'string', default: 'ui-sweep.md' },
    width: { type: 'string', default: '1440' },
    dark: { type: 'boolean', default: false },
    screenshots: { type: 'string' },
    'no-states': { type: 'boolean', default: false },
  },
});

if (!options['base-url']) throw new Error('Pass --base-url, the address of a server of your own.');
const baseUrl = new URL(options['base-url']);
if (baseUrl.port === '3000') throw new Error('Port 3000 is a personal development server. Start one on another port.');

/** A browser of its own for each route: one that has opened dozens of pages stops to draw and to click. */
async function openBrowser(storageState) {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: Number(options.width), height: 900 },
    colorScheme: options.dark ? 'dark' : 'light',
    storageState,
  });
  context.setDefaultNavigationTimeout(180_000);
  // On a phone the open menu of the MSP app leaves no room for the page. The portal closes its own.
  if (Number(options.width) < 768) await context.addCookies([{ name: 'sidebar_collapsed', value: 'true', url: baseUrl.origin }]);
  const page = await context.newPage();
  // A page that asks before it is left would hold up the sweep.
  page.on('dialog', (dialog) => dialog.accept().catch(() => {}));
  return page;
}

async function closeBrowser(page) {
  await page.context().browser().close().catch(() => {});
}

/** Signs in once and returns the session, which every route of the area goes on with. */
async function signIn(area) {
  const login = LOGINS[area];
  if (!login) return undefined;
  const page = await openBrowser();
  try {
    const email = process.env[`UI_SWEEP_${login.env}_EMAIL`];
    const password = process.env[`UI_SWEEP_${login.env}_PASSWORD`];
    if (!email || !password) throw new Error(`Set UI_SWEEP_${login.env}_EMAIL and UI_SWEEP_${login.env}_PASSWORD.`);
    const address = new URL(login.path, baseUrl);
    if (area === 'portal') {
      // Without it the page asks for the organization and has no sign-in form.
      const tenant = process.env.UI_SWEEP_PORTAL_TENANT;
      if (!tenant) throw new Error('Set UI_SWEEP_PORTAL_TENANT, the tenant id.');
      address.searchParams.set('tenant', portalSlug(tenant));
    }
    await page.goto(address.href);
    await page.fill(login.email, email);
    await page.fill(login.password, password);
    await page.keyboard.press('Enter');
    await page.waitForURL((url) => !url.pathname.startsWith('/auth/'), { timeout: 180_000 });
    return await page.context().storageState();
  } finally {
    await closeBrowser(page);
  }
}

/** A page with sixty tabs and buttons needs its time. */
const ROUTE_TIMEOUT = 20 * 60_000;

const neverIdle = new Set();
const neverStill = new Set();

async function settle(page) {
  // A list can say "nothing found" for ten seconds and show its records then, so the requests have to end.
  // Some pages never stop asking, or never lose their placeholders: waited for once.
  const { pathname } = new URL(page.url());
  await page
    .waitForLoadState('networkidle', { timeout: neverIdle.has(pathname) ? 6_000 : 30_000 })
    .catch(() => neverIdle.add(pathname));
  if (!neverStill.has(pathname)) {
    await page
      .waitForFunction(() => !document.querySelector('main .animate-pulse, main .animate-spin'), null, { timeout: 15_000 })
      .catch(() => neverStill.add(pathname));
  }
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

/**
 * Opens each view that a side menu picks by `?tab=`, each tab of a page, and behind all of them each
 * "New" and "Add" button: a dialog, a drawer or one more row of a form.
 */
async function measureStates(page, url) {
  const states = [];
  const menuViews = await page.evaluate(() => {
    const here = new URL(window.location.href);
    const tabs = [...document.querySelectorAll('aside a[href], nav a[href]')]
      .map(({ href }) => new URL(href))
      .filter(({ pathname, searchParams }) => pathname === here.pathname && searchParams.get('tab'))
      .map(({ searchParams }) => searchParams.get('tab'));
    return [...new Set(tabs)].filter((tab) => tab !== here.searchParams.get('tab'));
  });
  for (const view of [null, ...menuViews]) {
    const address = new URL(url);
    if (view) address.search = new URLSearchParams({ tab: view }).toString();
    await measureView(page, address.href, view && `?tab=${view}`, states);
  }
  return states;
}

async function measureView(page, url, view, states) {
  const open = async (tab) => {
    await page.goto(url);
    await settle(page);
    if (tab === undefined) return;
    await page.locator(TAB).nth(tab).click({ timeout: 30_000 });
    await settle(page);
  };
  /** Where a click leads to another page, that page is a route of its own. */
  const measureHere = async (names, act) => {
    const state = [view, ...names].filter(Boolean).join(', ');
    try {
      await act();
      if (new URL(page.url()).pathname !== new URL(url).pathname) return false;
      states.push({ state, ...(await page.evaluate(measurePage)) });
      return true;
    } catch (error) {
      states.push({ state, error: error.message.split('\n')[0] });
      return false;
    }
  };
  const measureButtons = async (tab, name) => {
    const ids = await page.evaluate(() => {
      // A page that opens with its dialog, such as "Create asset", has the dialog's buttons only.
      const root = [...document.querySelectorAll('[role="dialog"]')].at(-1) ?? document;
      return [...root.querySelectorAll('button[id]:not(:disabled)')]
        .filter((button) => button.querySelector('.lucide-plus') && button.checkVisibility() && !button.closest('header, aside'))
        .map((button) => button.id);
    });
    for (const id of new Set(ids)) {
      await measureHere([name, id], async () => {
        await open(tab);
        await page.locator(`[id="${id}"]`).first().click({ timeout: 30_000 });
        await settle(page);
      });
    }
  };
  if (view && !(await measureHere([], () => open()))) return;
  await measureButtons();
  await open();
  const tabs = await page.locator(TAB).allInnerTexts();
  for (const [tab, name] of tabs.entries()) {
    const title = `tab ${name.trim()}`;
    if (await measureHere([title], () => open(tab))) await measureButtons(tab, title);
  }
}

const fixed = options.params ? JSON.parse(await readFile(options.params, 'utf8')) : {};
const routes = (await listRoutes(ROOT)).filter((route) => !options.only || new RegExp(options.only).test(route));
// Routes with a dynamic part come last: by then the lists have shown links to their records.
routes.sort((a, b) => Number(a.includes('[')) - Number(b.includes('[')) || a.localeCompare(b));
const matchers = routes.filter((route) => route.includes('[')).map((route) => ({ route, pattern: routeMatcher(route, routes) }));
const found = new Map(Object.entries(fixed));
const results = [];

if (options.screenshots) await mkdir(options.screenshots, { recursive: true });
const sessions = new Map();

async function measureRoute(page, route, href) {
  const area = areaOf(route);
  const target = new URL(href, baseUrl);
  const response = await page.goto(target.href);
  await settle(page);
  const landed = new URL(page.url()).pathname;
  // Written as a streamed page, "not found" and a redirect to it answer with status 200.
  if (await page.locator('meta[name="next-error"]').count()) {
    if (route.includes('[')) throw new Error('not found: wrong record');
    return { route, skipped: 'answers "not found"' };
  }
  if (area !== 'public' && landed.startsWith('/auth/')) throw new Error('signed out: the page asks for a sign-in');
  if (options.screenshots) {
    // The picture is an extra: a browser that can't draw one can still measure.
    const path = join(options.screenshots, `${route.slice(1).replace(/[^\w-]+/g, '_') || 'root'}.png`);
    await page.screenshot({ path, timeout: 10_000 }).catch(() => process.stderr.write(`no picture of ${route}\n`));
  }
  const result = { route, landed, status: response?.status(), ...(await page.evaluate(measurePage)) };
  const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((link) => link.href));
  for (const link of links.map((value) => new URL(value)).filter(({ origin }) => origin === baseUrl.origin)) {
    const match = matchers.find(({ route: other, pattern }) => !found.has(other) && pattern.test(link.pathname));
    if (match) found.set(match.route, link.pathname);
  }
  // A route that leads elsewhere has its tabs and buttons measured there.
  if (!options['no-states'] && area !== 'public' && landed === target.pathname) result.states = await measureStates(page, page.url());
  return result;
}

for (const route of routes) {
  const area = areaOf(route);
  const href = hrefFor(route, found);
  let page;
  let timer;
  try {
    if (!href) {
      results.push({ route, skipped: 'no record: pass one with --params' });
      continue;
    }
    if (!sessions.has(area)) {
      const session = signIn(area).catch((error) => { throw new Error(`sign-in: ${error.message}`); });
      session.catch(() => {});
      sessions.set(area, session);
    }
    page = await openBrowser(await sessions.get(area));
    const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the page hangs')), ROUTE_TIMEOUT); });
    results.push(await Promise.race([measureRoute(page, route, href), tooLong]));
    if (area !== 'public') sessions.set(area, Promise.resolve(await page.context().storageState()));
  } catch (error) {
    results.push({ route, error: error.message.split('\n')[0] });
  } finally {
    clearTimeout(timer);
    if (page) await closeBrowser(page);
  }
  process.stderr.write(`${results.length}/${routes.length} ${route}\n`);
}

const { report, defects, failed, measured } = renderReport(results);
await writeFile(options.out, report);
process.stdout.write(`${defects} defects. ${measured} of ${results.length} routes measured, ${failed} failed. Report: ${options.out}\n`);
process.exitCode = defects > 0 || failed > 0 || measured === 0 ? 1 : 0;
