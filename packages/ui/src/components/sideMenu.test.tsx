/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SideMenuSkeleton, sideMenu } from './sideMenu';

const root = path.resolve(__dirname, '../../../..');
const MENUS = {
  msp: [
    ...['Sidebar', 'SidebarMenuItem', 'SidebarSubMenuItem', 'SidebarBottomMenuItem', 'SidebarCollapsedFlyout'].map(
      (name) => `server/src/components/layout/${name}.tsx`,
    ),
    'packages/ui/src/components/extensions/DynamicNavigationSlot.tsx',
  ],
  portal: ['ClientPortalSidebar', 'ClientPortalExtensionsNav', 'ClientPortalSupportContact'].map(
    (name) => `packages/client-portal/src/components/layout/${name}.tsx`,
  ),
};

afterEach(cleanup);

describe('side menu measures', () => {
  it.each([...MENUS.msp, ...MENUS.portal])('%s takes them from the shared definition', (file) => {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    expect(source).toContain('sideMenu.');
    // An entry, a list, a section label, a divider or the collapse button with numbers of its own.
    expect(source).not.toMatch(/\bmx-2\b|className="space-y-1"|\bmt-6\b|\bmy-3\b|-right-3/);
  });

  it.each(['server/src/components/layout/Sidebar.tsx', 'packages/client-portal/src/components/layout/ClientPortalSidebar.tsx'])(
    '%s uses every panel measure',
    (file) => {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      for (const name of ['width', 'brandRow', 'wideLogo', 'navTop', 'nav', 'section', 'sectionLabel', 'sectionDivider', 'list', 'collapseToggle']) {
        expect(source, name).toMatch(new RegExp(`sideMenu\\.${name}\\b`));
      }
    },
  );

  it('starts the last entries of the MSP menu where the others start', () => {
    const source = fs.readFileSync(path.join(root, 'server/src/components/layout/Sidebar.tsx'), 'utf8');
    const bottom = source.slice(source.indexOf('sideMenu.bottom'), source.indexOf("renderMenuItem(item, 'bottom-menu')"));
    expect(bottom).toMatch(/<div className=\{sideMenu\.section\}>\s*<ul className=\{sideMenu\.list\}>/);
  });

  it('keeps one entry gap before a section without a title', () => {
    expect(sideMenu.list).toBe('space-y-1');
    expect(sideMenu.section.split(' ')).toEqual(expect.arrayContaining(['mt-1', 'first:mt-0']));
    expect(sideMenu.bottom.split(' ')).toContain('pt-1');
  });

  it.each([true, false])('gives a loading row the box of a real entry (open: %s)', (open) => {
    const { container } = render(<SideMenuSkeleton open={open} count={2} />);
    const rows = [...container.querySelectorAll('li')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      for (const name of row.className.split(' ')) expect(sideMenu.entry(open).split(' ')).toContain(name);
    }
  });
});
