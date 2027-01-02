import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { areaOf, hrefFor, listRoutes, portalSlug, renderReport, routeMatcher } from '../routes.mjs';

test('lists the addresses of both editions, without groups and parallel slots', async () => {
  const routes = await listRoutes(resolve(import.meta.dirname, '../../..'));
  assert.ok(routes.includes('/msp/tickets/[id]'));
  assert.ok(routes.includes('/client-portal/tickets'));
  assert.ok(!routes.some((route) => /[@()]/.test(route)));
  assert.equal(new Set(routes).size, routes.length);
});

test('knows who has to sign in', () => {
  assert.deepEqual(['/msp/clients', '/client-portal', '/pay/[token]'].map(areaOf), ['msp', 'portal', 'public']);
});

test('fills a dynamic route from a link or from given values', () => {
  const found = new Map([['/msp/clients/[id]', '/msp/clients/7'], ['/msp/a/[b]/[c]', '1/2']]);
  assert.equal(hrefFor('/msp/clients', found), '/msp/clients');
  assert.equal(hrefFor('/msp/clients/[id]', found), '/msp/clients/7');
  assert.equal(hrefFor('/msp/a/[b]/[c]', found), '/msp/a/1/2');
  assert.equal(hrefFor('/msp/tickets/[id]', found), null);
});

test('names the tenant in the portal address', () => {
  assert.equal(portalSlug('fe7ca3aa-167f-44ec-aa77-e14ade361f65'), 'fe7ca3361f65');
  assert.equal(portalSlug('fe7ca3361f65'), 'fe7ca3361f65');
});

test('does not take a page of its own for a record', () => {
  const pattern = routeMatcher('/msp/clients/[id]', ['/msp/clients/[id]', '/msp/clients/new']);
  assert.ok(pattern.test('/msp/clients/7'));
  assert.ok(!pattern.test('/msp/clients/new'));
  assert.ok(!pattern.test('/msp/clients/7/edit'));
});

test('counts a page that did not open as failed, and not as measured', () => {
  const { report, defects, failed, measured } = renderReport([
    { route: '/client-portal/tickets', error: 'sign-in: Timeout' },
    { route: '/msp/a', measured: {}, status: 500, defects: [] },
    { route: '/msp/b', measured: {}, status: 200, defects: [], states: [{ state: 'add', error: 'Timeout' }] },
    { route: '/msp/tickets/[id]', skipped: 'no record' },
  ]);
  assert.deepEqual({ defects, failed, measured }, { defects: 0, failed: 3, measured: 1 });
  assert.match(report, /^1 of 4 routes measured/m);
  assert.match(report, /\| \/client-portal\/tickets \| sign-in: Timeout \|/);
});

test('reports defects, states, and side menus that differ', () => {
  const { report, defects } = renderReport([
    {
      route: '/msp/a',
      measured: {},
      sideMenu: { entryHeight: '36' },
      defects: [{ measure: 'control height', value: '28', element: 'button#x | y' }],
      states: [
        { state: 'add', defects: [{ measure: 'control height', value: '28', element: 'button#x | y' }, { measure: 'gap between controls', value: '0', element: 'b' }] },
      ],
    },
    { route: '/client-portal', measured: {}, sideMenu: { entryHeight: '40' }, defects: [] },
    { route: '/msp/tickets/[id]', skipped: 'no record' },
    { route: '/msp/schedule', measured: {}, defects: [{ measure: 'gap between controls', value: '4', element: 'c' }] },
  ]);
  assert.equal(defects, 3);
  assert.match(report, /\| \/msp\/schedule \| gap between controls \| 4 \| c \| calendar/);
  assert.match(report, /\| \/msp\/a \| control height \| 28 \| button#x \\\| y \|/);
  assert.match(report, /\/msp\/a, behind `add`/);
  assert.match(report, /\| entryHeight \| 36 and 40 \|/);
  assert.match(report, /\| \/msp\/tickets\/\[id\] \| no record \|/);
});
