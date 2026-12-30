/**
 * One definition per filter drives the control, the count, the chip and what the chip clears.
 *
 * At 1024 px the filters of the ticket, asset and project lists stand behind the Filters button. The
 * test sets two filters in the panel and takes them off again, one by its chip and one with Reset.
 * After each step the control, the count, the chips and the page address must agree. The ticket list
 * keeps its own address, so it is here beside two lists whose address the shared controller writes.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { v4 as uuidv4 } from 'uuid';
import { applyTestEnvDefaults, createTenantAndLogin, createTestDbConnection, getBaseUrl } from './helpers/testSetup';

applyTestEnvDefaults();

interface FilterStep {
  key: string;
  cell: string;
  start: string;
  choice: string;
  chip: string;
  param: [name: string, value: string];
}

const LISTS: Array<{ name: string; path: string; id: string; filters: [FilterStep, FilterStep] }> = [
  {
    name: 'ticket',
    path: '/msp/tickets',
    id: 'ticketing-dashboard',
    filters: [
      { key: 'dueDate', cell: 'due-date', start: 'All due dates', choice: 'Overdue', chip: 'Due date: Overdue', param: ['dueDateFilter', 'overdue'] },
      { key: 'slaStatus', cell: 'sla-status', start: 'All SLA status', choice: 'Has SLA', chip: 'SLA status: Has SLA', param: ['slaStatusFilter', 'has_sla'] },
    ],
  },
  {
    name: 'asset',
    path: '/msp/assets',
    id: 'assets',
    filters: [
      { key: 'ownership', cell: 'ownership', start: 'Ownership', choice: 'MSP-owned', chip: 'Ownership: MSP-owned', param: ['ownership', 'msp'] },
      { key: 'custody', cell: 'custody', start: 'Custody', choice: 'In MSP custody', chip: 'Custody: In MSP custody', param: ['custody', 'yes'] },
    ],
  },
  {
    name: 'project',
    path: '/msp/projects',
    id: 'projects',
    filters: [
      { key: 'status', cell: 'status', start: 'Active projects', choice: 'Inactive projects', chip: 'Projects: Inactive projects', param: ['status', 'inactive'] },
      { key: 'projectStatus', cell: 'project-status', start: 'All open statuses', choice: 'All statuses', chip: 'Status: All statuses', param: ['projectStatus', 'all'] },
    ],
  },
];

test.use({ headless: true, viewport: { width: 1024, height: 800 } });

const addressParam = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
const control = (panel: Locator, { key }: FilterStep) => panel.locator(`[data-list-filter="${key}"]`).getByRole('combobox');

async function choose(page: Page, panel: Locator, filter: FilterStep): Promise<void> {
  await control(panel, filter).click();
  await page.getByRole('option', { name: filter.choice, exact: true }).click();
  await expect(control(panel, filter)).toHaveText(filter.choice);
}

test('the count, the chips and the address follow each filter of the ticket, asset and project lists', async ({ page }) => {
  test.setTimeout(300_000);
  const db = createTestDbConnection();

  try {
    await createTenantAndLogin(db, page, { companyName: `List Filter Chips ${uuidv4().slice(0, 6)}` });

    for (const { name, path, id, filters } of LISTS) {
      await test.step(`${name} list`, async () => {
        const [first, second] = filters;
        const toggle = page.locator(`#${id}-filters-toggle`);
        const panel = page.locator(`#${id}-filters`);
        const reset = page.locator(`#${id}-reset`);
        const chip = ({ cell }: FilterStep) => page.locator(`#${id}-filter-${cell}-remove`);

        await page.goto(`${getBaseUrl()}${path}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
        await expect(toggle).toHaveText('Filters', { timeout: 60_000 });
        await expect(reset).toBeHidden();

        await toggle.click();
        await expect(control(panel, first)).toHaveText(first.start);
        await choose(page, panel, first);
        await expect(toggle).toHaveText('Filters1');
        await choose(page, panel, second);
        await expect(toggle).toHaveText('Filters2');
        for (const filter of filters) {
          await expect(chip(filter)).toHaveAttribute('aria-label', `Remove filter: ${filter.chip}`);
          await expect.poll(() => addressParam(page, filter.param[0])).toBe(filter.param[1]);
        }

        await chip(first).click();
        await expect(chip(first)).toHaveCount(0);
        await expect(control(panel, first)).toHaveText(first.start);
        await expect(toggle).toHaveText('Filters1');
        await expect.poll(() => addressParam(page, first.param[0])).toBeNull();
        expect(addressParam(page, second.param[0])).toBe(second.param[1]);

        await reset.click();
        await expect(chip(second)).toHaveCount(0);
        await expect(control(panel, second)).toHaveText(second.start);
        await expect(toggle).toHaveText('Filters');
        await expect(reset).toBeHidden();
        await expect.poll(() => addressParam(page, second.param[0])).toBeNull();
      });
    }
  } finally {
    await db.destroy().catch(() => undefined);
  }
});
