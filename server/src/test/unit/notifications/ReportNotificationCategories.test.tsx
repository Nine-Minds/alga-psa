// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import fr from '../../../../public/locales/fr/msp/reports.json';

const category = { id: 1, name: 'Reports', description: 'Scheduled delivery of reports from the reports hub', is_enabled: true, is_default_enabled: true };
const subtype = { id: 2, category_id: 1, name: 'Scheduled Report Delivery', description: 'A report emailed on its schedule', is_enabled: true, is_default_enabled: true };
vi.mock('@alga-psa/notifications/actions', () => ({
  getCategoriesAction: async () => [category],
  getCategoryWithSubtypesAction: async () => ({ ...category, subtypes: [subtype] }),
  isNotificationActionError: () => false,
  updateCategoryAction: vi.fn(), updateSubtypeAction: vi.fn(),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: () => ({ value: 10, setValue: vi.fn() }) }));
vi.mock('@alga-psa/ui', () => ({ useRegisterUnsavedChanges: vi.fn() }));
const translate = (key: string, fallback: any) => key.split('.').reduce((value: any, part) => value?.[part], fr) ?? (typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key);
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data, columns, onRowClick }: any) => <div>{data.map((row: any) => <div key={row.id}>
  {columns.filter((column: any) => ['name', 'description'].includes(column.dataIndex)).map((column: any) => <button key={column.dataIndex} onClick={() => onRowClick(row)}>{column.render(row[column.dataIndex], row)}</button>)}
</div>)}</div> }));
import { NotificationCategories } from '@alga-psa/notifications/components/settings/NotificationCategories';
afterEach(cleanup);

it('localizes report category, subtype and descriptions on the administration screen', async () => {
  render(<NotificationCategories />);
  fireEvent.click(await screen.findByText(fr.page.title));
  expect(await screen.findByText(fr.scheduledReports.title)).toBeTruthy();
  expect(screen.getAllByText(fr.scheduledReports.description)).toHaveLength(2);
  expect(screen.queryByText(category.description)).toBeNull();
  expect(screen.queryByText(subtype.description)).toBeNull();
  expect(screen.queryByText(subtype.name)).toBeNull();
});
