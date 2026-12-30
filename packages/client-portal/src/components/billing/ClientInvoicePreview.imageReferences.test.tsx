/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClientInvoicePreview from './ClientInvoicePreview';

const LOGO_REFERENCE = '/api/documents/view/aaaa1111-0000-4000-8000-000000000001?t=123';
const IMAGE_REFERENCE = '/api/documents/view/bbbb2222-0000-4000-8000-000000000002';

const mocks = vi.hoisted(() => ({ getClientInvoicePreview: vi.fn(), templateRenderer: vi.fn() }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key }),
}));

vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientInvoicePreview: mocks.getClientInvoicePreview,
}));

vi.mock('@alga-psa/billing/components', () => ({
  PaperInvoice: ({ children }: any) => <div>{children}</div>,
  TemplateRenderer: (props: unknown) => {
    mocks.templateRenderer(props);
    return <div>Invoice renderer</div>;
  },
}));

vi.mock('@alga-psa/ui/components/Skeleton', () => ({
  Skeleton: () => <div>Loading...</div>,
}));

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ClientInvoicePreview image references', () => {
  it('passes stored logo and designer image references to the final renderer', async () => {
    mocks.getClientInvoicePreview.mockResolvedValue({
      invoice: {
        invoice_id: 'inv-1',
        invoice_number: 'INV-1',
        invoice_date: '2026-02-01',
        due_date: '2026-02-15',
        subtotal: 0,
        tax: 0,
        total: 0,
        total_amount: 0,
        currency_code: 'USD',
        client: { name: 'Acme', address: '1 Main' },
        tenantClient: { name: 'MSP', address: null, logoUrl: LOGO_REFERENCE },
        invoice_charges: [],
      },
      template: {
        template_id: 'tpl-1',
        templateAst: { layout: { children: [
          { type: 'image', src: { type: 'literal', value: IMAGE_REFERENCE } },
        ] } },
      },
    });

    render(<ClientInvoicePreview invoiceId="inv-1" />);

    await screen.findByText('Invoice renderer');
    expect(mocks.templateRenderer).toHaveBeenLastCalledWith(expect.objectContaining({
      invoiceId: 'inv-1',
      invoiceData: expect.objectContaining({ tenantClient: expect.objectContaining({ logoUrl: LOGO_REFERENCE }) }),
      template: expect.objectContaining({
        templateAst: { layout: { children: [
          { type: 'image', src: { type: 'literal', value: IMAGE_REFERENCE } },
        ] } },
      }),
    }));
    expect(screen.queryByRole('img')).toBeNull();
  });
});
