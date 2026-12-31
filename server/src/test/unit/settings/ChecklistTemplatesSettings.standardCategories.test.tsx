/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
  useTranslation: () => ({ t: (key: string, options?: any) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({
  getAllBoards: vi.fn(async () => [{ board_id: 'a', board_name: 'First' }, { board_id: 'b', board_name: 'Second' }]),
}));
vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({
  getTicketCategories: vi.fn(async () => [
    { category_id: 'parent-a', category_name: 'Hardware', board_id: 'a', standard_category_id: 'hardware' },
    { category_id: 'parent-b', category_name: 'Hardware', board_id: 'b', standard_category_id: 'hardware' },
    { category_id: 'child-a', category_name: 'Printer', board_id: 'a', parent_category: 'parent-a', standard_category_id: 'printer' },
    { category_id: 'child-b', category_name: 'Printer', board_id: 'b', parent_category: 'parent-b', standard_category_id: 'printer' },
    { category_id: 'own', category_name: 'Custom', board_id: 'a' },
  ]),
}));
vi.mock('@alga-psa/reference-data/actions/priorityActions', () => ({ getAllPriorities: vi.fn(async () => []) }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findAllTagsByType: vi.fn(async () => []) }));
vi.mock('@alga-psa/tickets/actions/clientLookupActions', () => ({ listTicketFilterLocations: vi.fn(async () => []) }));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/tickets/actions/checklists/checklistTemplateActions', () => ({
  getChecklistTemplates: vi.fn(async () => [{ template_id: 'template', name: 'Checklist', is_active: true }]),
  getChecklistTemplateApplyRules: vi.fn(async () => [{ apply_rule_id: 'rule', where: { join: 'and', clauses: [
    { path: 'category_id', op: 'eq', value: 'parent-b' },
    { path: 'subcategory_id', op: 'in', value: ['child-b'] },
  ] } }]),
  getChecklistRuleServiceRequestDefinitions: vi.fn(async () => []),
  getChecklistRuleClientNames: vi.fn(async () => []),
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => isOpen ? <div>{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('../../../components/settings/general/ChecklistRuleMatchers', () => ({
  default: ({ options, rule }: any) => <>
    <select aria-label="categories">{options.categories.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
    <select aria-label="subcategories">{options.subcategories.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
    <output data-testid="where">{JSON.stringify(rule.where)}</output>
  </>,
}));
import ChecklistTemplatesSettings from '../../../components/settings/general/ChecklistTemplatesSettings';
afterEach(() => { cleanup(); window.history.replaceState({}, '', '/'); });
it('offers each standard parent and child once and resolves an existing second-board rule', async () => {
  window.history.replaceState({}, '', '/?template=template');
  render(<ChecklistTemplatesSettings />);
  await waitFor(() => expect(screen.getAllByRole('option', { name: 'Hardware' })).toHaveLength(1));
  expect(screen.getAllByRole('option', { name: 'Printer' })).toHaveLength(1);
  expect(screen.getByRole('option', { name: 'Custom (First)' })).toBeDefined();
  expect(JSON.parse(screen.getByTestId('where').textContent!)).toMatchObject({ clauses: [
    { path: 'category_id', value: 'parent-a' }, { path: 'subcategory_id', value: ['child-a'] },
  ] });
});
