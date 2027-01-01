#!/usr/bin/env node
/**
 * Opens every route at 1440 px and measures its controls, edges and menus against
 * docs/ui/design_guidelines.md ("Sizes and spacing"). A second look opens what stands behind
 * the "New" and "Add" buttons. Run it on a disposable database; see README.md.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { measurePage } from './measure-page.mjs';
import { areaOf, hrefFor, listRoutes, renderReport, routeMatcher } from './routes.mjs';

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
    'no-states': { type: 'boolean', default: false },
  },
});

if (!options['base-url']) throw new Error('Pass --base-url, the address of a server of your own.');
const baseUrl = new URL(options['base-url']);
if (baseUrl.port === '3000') throw new Error('Port 3000 is a personal development server. Start one on another port.');

async function signIn(browser, area) {
  const context = await browser.newContext({ viewport: { width: Number(options.width), height: 900 } });
  context.setDefaultNavigationTimeout(180_000);
  const page = await context.newPage();
  // A page that asks before it is left would hold up the sweep.
  page.on('dialog', (dialog) => dialog.accept().catch(() => {}));
  const login = LOGINS[area];
  if (login) {
    const email = process.env[`UI_SWEEP_${login.env}_EMAIL`];
    const password = process.env[`UI_SWEEP_${login.env}_PASSWORD`];
    if (!email || !password) throw new Error(`Set UI_SWEEP_${login.env}_EMAIL and UI_SWEEP_${login.env}_PASSWORD.`);
    await page.goto(new URL(login.path, baseUrl).href);
    await page.fill(login.email, email);
    await page.fill(login.password, password);
    await page.keyboard.press('Enter');
    await page.waitForURL((url) => !url.pathname.startsWith('/auth/'), { timeout: 180_000 });
  }
  return page;
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

/** Opens what stands behind each "New" and "Add" button: a dialog, a drawer or one more row of a form. */
async function measureStates(page, url) {
  const states = [];
  const ids = await page.evaluate(() =>
    [...document.querySelectorAll('button[id]:not(:disabled)')].filter((b) => b.querySelector('.lucide-plus') && b.checkVisibility()).map((b) => b.id),
  );
  for (const id of ids) {
    try {
      await page.locator(`[id="${id}"]`).first().click({ timeout: 5_000 });
      await settle(page);
      if (page.url() === url) states.push({ state: id, ...(await page.evaluate(measurePage)) });
    } catch (error) {
      states.push({ state: id, error: error.message.split('\n')[0] });
    }
    await page.goto(url);
    await settle(page);
  }
  return states;
}

const fixed = options.params ? JSON.parse(await readFile(options.params, 'utf8')) : {};
const routes = (await listRoutes(ROOT)).filter((route) => !options.only || new RegExp(options.only).test(route));
// Routes with a dynamic part come last: by then the lists have shown links to their records.
routes.sort((a, b) => Number(a.includes('[')) - Number(b.includes('[')) || a.localeCompare(b));
const matchers = routes.filter((route) => route.includes('[')).map((route) => ({ route, pattern: routeMatcher(route, routes) }));
const found = new Map(Object.entries(fixed));
const results = [];

const browser = await chromium.launch();
try {
  const pages = {};
  for (const route of routes) {
    const area = areaOf(route);
    const href = hrefFor(route, found);
    if (!href) {
      results.push({ route, skipped: 'no record: pass one with --params' });
      continue;
    }
    try {
      pages[area] ??= await signIn(browser, area);
      const page = pages[area];
      const response = await page.goto(new URL(href, baseUrl).href);
      await settle(page);
      const result = { route, landed: new URL(page.url()).pathname, status: response?.status(), ...(await page.evaluate(measurePage)) };
      const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((link) => link.href));
      for (const link of links.map((value) => new URL(value)).filter(({ origin }) => origin === baseUrl.origin)) {
        const match = matchers.find(({ route: target, pattern }) => !found.has(target) && pattern.test(link.pathname));
        if (match) found.set(match.route, link.pathname);
      }
      if (!options['no-states'] && area !== 'public') result.states = await measureStates(page, page.url());
      results.push(result);
    } catch (error) {
      results.push({ route, error: error.message.split('\n')[0] });
    }
    process.stderr.write(`${results.length}/${routes.length} ${route}\n`);
  }
} finally {
  await browser.close();
}

const { report, defects } = renderReport(results);
await writeFile(options.out, report);
process.stdout.write(`${defects} defects in ${results.length} routes. Report: ${options.out}\n`);
process.exitCode = defects > 0 ? 1 : 0;
