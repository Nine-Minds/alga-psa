// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Load the shipped translations without adding a dependency on the server build.
function loadSettings(locale: 'en' | 'de') {
  const path = resolve(__dirname, '../../../../../../server/public/locales', locale, 'msp/settings.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}
const de = loadSettings('de');
const en = loadSettings('en');

// This package's unit runner uses the classic JSX transform.
vi.stubGlobal('React', React);
const h = React.createElement;
let locale: 'en' | 'de' = 'de';
const i18n = createInstance();
await i18n.init({ lng: 'de', resources: { en: { translation: en }, de: { translation: de } }, interpolation: { escapeValue: false } });
const translators = { de: i18n.getFixedT('de'), en: i18n.getFixedT('en') };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
  useTranslation: () => ({ t: translators[locale] }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('../../../actions/policyActions', () => ({
  getPermissions: async () => [{ permission_id: 'report', resource: 'service_summary_report', action: 'read', description: 'See the Service summary report in the client portal', msp: false, client: true }],
  getInspectableRoles: async () => [{ role_id: 'portal-role', role_name: 'Portal reader', msp: false, client: true }],
  getRolePermissions: async () => [],
  assignPermissionToRole: vi.fn(), removePermissionFromRole: vi.fn(),
}));
vi.mock('@alga-psa/ui/components/Card', () => Object.fromEntries(['Card', 'CardHeader', 'CardContent', 'CardTitle', 'CardDescription'].map(name => [name, ({ children }: any) => h('div', null, children)])));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, options, value, onValueChange }: any) =>
  h('select', { id, value: value ?? 'all', onChange: (event: any) => onValueChange(event.target.value) }, options.map((option: any) => h('option', { key: option.value, value: option.value }, option.label))),
}));
vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({ default: ({ options, onChange }: any) =>
  h('div', null, options.map((option: any) => h('button', { key: option.value, onClick: () => onChange(option.value) }, option.label))),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data, columns }: any) =>
  h('div', null, data.map((row: any, index: number) => h('div', { key: index }, columns.map((column: any) => h('div', { key: column.dataIndex }, column.render?.(row[column.dataIndex], row)))))),
}));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ content, children }: any) => h('div', { title: content }, children) }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: () => h('input', { type: 'checkbox' }) }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children }: any) => h('button', null, children) }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('./ManagedRoleNotice', () => ({ ManagedRoleNotice: () => null }));
const { default: PermissionsMatrix } = await import('./PermissionsMatrix');

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it('translates the report resource, dropdown and tooltip in both matrix views', async () => {
  const { rerender } = render(h(PermissionsMatrix));
  fireEvent.click(screen.getByText(de.permissions.views.clientPortal));
  await screen.findByRole('option', { name: 'Leistungsübersichtsbericht' });
  fireEvent.change(document.getElementById('permissions-filter-role')!, { target: { value: 'portal-role' } });
  expect(await screen.findByTitle(de.permissions.descriptions.service_summary_report.read)).toBeTruthy();
  expect(screen.getAllByText('Leistungsübersichtsbericht')).toHaveLength(2);
  expect(screen.queryByTitle(en.permissions.descriptions.service_summary_report.read)).toBeNull();

  // The all-roles resource view uses a separate tooltip renderer and stats line.
  fireEvent.change(document.getElementById('permissions-filter-role')!, { target: { value: 'all' } });
  fireEvent.change(document.getElementById('permissions-filter-resource')!, { target: { value: 'service_summary_report' } });
  expect(await screen.findByTitle(de.permissions.descriptions.service_summary_report.read)).toBeTruthy();
  expect(screen.getByText('1 Rolle für Leistungsübersichtsbericht')).toBeTruthy();

  locale = 'en';
  rerender(h(PermissionsMatrix));
  expect(await screen.findByRole('option', { name: 'Service summary report' })).toBeTruthy();
  expect(screen.getByTitle(en.permissions.descriptions.service_summary_report.read)).toBeTruthy();
});

const roleControl = () => document.getElementById('permissions-filter-role') as HTMLSelectElement;
const portalView = () => screen.getByText('Client portal', { selector: 'button' });

it('opens the client portal view again with its role after a reload, and drops the role with the view', async () => {
  locale = 'en';
  const { unmount } = render(h(PermissionsMatrix));
  fireEvent.click(portalView());
  await screen.findByRole('option', { name: 'Portal reader' });
  fireEvent.change(roleControl(), { target: { value: 'portal-role' } });
  await screen.findByRole('checkbox');
  expect(window.location.search).toBe('?perms.view=client&perms.role=portal-role');
  unmount();

  render(h(PermissionsMatrix));
  await screen.findByRole('checkbox');
  expect(roleControl().selectedOptions[0].textContent).toBe('Portal reader');

  fireEvent.click(screen.getByText('MSP'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(window.location.search).toBe('');
});

it('never edits a role of the other view', async () => {
  locale = 'en';
  window.history.replaceState(null, '', '/?perms.role=portal-role');
  render(h(PermissionsMatrix));
  // Loaded: the roles arrive together with the resources.
  await screen.findByText(en.permissions.stats.empty);
  await new Promise(settled => setTimeout(settled));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByText(en.permissions.stats.empty)).toBeTruthy();
});
