// @vitest-environment jsdom
/**
 * A standard layout is listed under the name it carries, with only the "(Standard)" badge
 * translated — template names are names, not interface text.
 */
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({ getDocumentTemplates: vi.fn() }));

vi.mock('../../../actions/documentTemplateActions', () => ({
  getDocumentTemplates: (...args: unknown[]) => actions.getDocumentTemplates(...args),
  saveDocumentTemplate: vi.fn(),
  setDefaultDocumentTemplate: vi.fn(),
  deleteDocumentTemplate: vi.fn(),
}));

vi.mock('./DocumentTemplateEditor', () => ({
  default: () => <div data-automation-id="document-template-editor-mock" />,
  LABEL_CLASS_DEFAULT_LABELS: { 'ticket-work-tag': 'Ticket work tag' },
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => {
    const nameColumn = columns.find((column: any) => column.dataIndex === 'name');
    return (
      <div>
        {data.map((row: any) => (
          <div key={row.template_id} data-testid={`row-${row.template_id}`}>
            {nameColumn.render(row.name, row)}
          </div>
        ))}
      </div>
    );
  },
}));

// Interface text is translated; a name handed to a translated string is not.
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (value: string) => value }),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const translations: Record<string, string> = {
        'documentTemplates.values.nameWithStandardSuffix': '{{name}} (Standard-fr)',
        'documentTemplates.standardNames.standard-ticket-customer-worksheet': 'Feuille de travail client standard',
      };
      const template = translations[key] ?? (options?.defaultValue as string) ?? key;
      return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
        options && options[name] !== undefined ? String(options[name]) : match
      );
    },
    i18n: { language: 'fr' },
  }),
}));

import DocumentTemplatesPage from './DocumentTemplatesPage';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('document layouts list: standard template names', () => {
  it('shows the stored name with only the Standard badge translated', async () => {
    actions.getDocumentTemplates.mockResolvedValue([
      {
        template_id: 'standard-ticket-customer-worksheet',
        name: 'Standard Customer Worksheet',
        source: 'standard',
        code: 'standard-ticket-customer-worksheet',
        templateAst: { metadata: { templateName: 'Standard Customer Worksheet' } },
        is_default: true,
        labelClass: 'ticket-work-tag',
      },
    ]);

    render(<DocumentTemplatesPage documentType="work-tag" />);

    const selector = '[data-testid="row-standard-ticket-customer-worksheet"]';
    await waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
    const row = document.querySelector(selector) as HTMLElement;
    expect(row.textContent).toContain('Standard Customer Worksheet (Standard-fr)');
    expect(row.textContent).not.toContain('Feuille de travail client standard');
  });
});
