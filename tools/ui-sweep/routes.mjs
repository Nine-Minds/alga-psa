import { glob } from 'node:fs/promises';
import { dirname } from 'node:path';

const APPS = ['server/src/app', 'ee/server/src/app'];
/** `(group)` and `@slot` folders are not part of an address. A parallel slot has no address of its own. */
const isGroup = (part) => /^\(.*\)$/.test(part);

/** Every address with a `page.tsx`, both editions together. */
export async function listRoutes(root) {
  const routes = new Set();
  for (const app of APPS) {
    for await (const file of glob(`${app}/**/page.tsx`, { cwd: root })) {
      const parts = dirname(file).slice(app.length).split('/').filter(Boolean);
      if (!parts.some((part) => part.startsWith('@'))) routes.add(`/${parts.filter((part) => !isGroup(part)).join('/')}`);
    }
  }
  return [...routes];
}

export const areaOf = (route) =>
  /^\/msp(?:\/|$)/.test(route) ? 'msp' : /^\/client-portal(?:\/|$)/.test(route) ? 'portal' : 'public';

/** The name of a tenant in the address of its client portal: both ends of the tenant id. */
export function portalSlug(tenantId) {
  const hex = tenantId.replaceAll('-', '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? `${hex.slice(0, 6)}${hex.slice(-6)}` : tenantId;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches an address of this dynamic route, and not one that has a `page.tsx` of its own, such as `/msp/clients/new`. */
export function routeMatcher(route, routes) {
  const fixedRoutes = routes.filter((other) => !other.includes('['));
  const body = route.split('/').map((part) => (part.startsWith('[...') ? '.+' : part.startsWith('[') ? '[^/]+' : escape(part))).join('/');
  const pattern = new RegExp(`^${body}$`);
  return { test: (pathname) => pattern.test(pathname) && !fixedRoutes.includes(pathname) };
}

/** The address to open, or null for a dynamic route without a record. `found` maps a route to an address or to the value of its part. */
export function hrefFor(route, found) {
  if (!route.includes('[')) return route;
  const value = found.get(route);
  if (!value) return null;
  if (value.startsWith('/')) return value;
  const values = value.split('/');
  return route.replace(/\[[^\]]+\]/g, () => values.shift());
}

/** Pages with distances that are meant. What they report is listed apart and is no defect. */
export const KEPT = {
  '/msp/schedule': 'calendar with measures of its own',
  '/msp/technician-dispatch': 'calendar with measures of its own',
  '/msp/test/ui-kit': 'shows every size beside the others',
};

const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function renderReport(results) {
  const all = [];
  for (const { route, states = [], ...own } of results) {
    // The page is still there behind a tab or a new row: what it shows is listed once.
    const seen = new Set();
    for (const { state, defects = [] } of [own, ...states]) {
      for (const { measure, value, element } of defects) {
        const key = `${measure} ${value} ${element}`;
        if (seen.has(key)) continue;
        seen.add(key);
        all.push([state ? `${route}, behind \`${state}\`` : route, measure, value, element]);
      }
    }
  }
  const isKept = ([route]) => Object.hasOwn(KEPT, route.split(',')[0]);
  const rows = all.filter((row) => !isKept(row));
  const kept = all.filter(isKept).map(([route, ...row]) => [route, ...row, KEPT[route.split(',')[0]]]);
  const menus = Object.fromEntries(
    ['msp', 'portal'].map((area) => [area, results.find(({ route, sideMenu }) => areaOf(route) === area && sideMenu)?.sideMenu]),
  );
  if (menus.msp && menus.portal) {
    for (const key of Object.keys(menus.msp)) {
      if (menus.msp[key] !== menus.portal[key]) rows.push(['both side menus', key, `${menus.msp[key]} and ${menus.portal[key]}`, 'MSP app and client portal']);
    }
  }
  const states = results.flatMap((result) => result.states ?? []);
  const notOpened = [
    ...results.filter(({ skipped, error, status }) => skipped || error || status >= 400).map(({ route, skipped, error, status }) => [route, skipped ?? error ?? `status ${status}`]),
    ...results.filter(({ route, landed }) => landed && !route.includes('[') && landed !== route).map(({ route, landed }) => [route, `goes to ${landed}`]),
    ...results.flatMap(({ route, states: list = [] }) => list.filter(({ error }) => error).map(({ state, error }) => [`${route}, behind \`${state}\``, error])),
  ];
  const table = (head, body) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...body.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n');
  const measuredRoutes = results.filter(({ measured, status }) => measured && !(status >= 400)).length;
  const report = [
    '# UI sweep',
    `${measuredRoutes} of ${results.length} routes measured, and ${states.length} states behind tabs and "New" and "Add" buttons. ${rows.length} defects.`,
    '## Defects',
    rows.length ? table(['Route', 'Measure', 'Value', 'Element'], rows) : 'None.',
    '## Kept on purpose',
    kept.length ? table(['Route', 'Measure', 'Value', 'Element', 'Why'], kept) : 'None.',
    '## Not measured, or measured elsewhere',
    notOpened.length ? table(['Route', 'Why'], notOpened) : 'None.',
  ].join('\n\n');
  const failed = [...results, ...states].filter(({ error, status }) => error || status >= 400).length;
  return { report: `${report}\n`, defects: rows.length, failed, measured: measuredRoutes };
}
