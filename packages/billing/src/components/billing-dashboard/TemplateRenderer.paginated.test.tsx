// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const renderTemplateOnServerMock = vi.fn();

vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({
  renderTemplateOnServer: (...args: unknown[]) => renderTemplateOnServerMock(...args),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

import { TemplateRenderer } from './TemplateRenderer';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const template = { template_id: 'tpl-1', templateAst: { kind: 'invoice-template-ast' } } as never;
const invoiceData = { invoiceNumber: 'INV-1', items: [], subtotal: 0, tax: 0, total: 0 } as never;
const fragment = { html: '<p id="invoice-content">Invoice</p>', css: 'p { color: red; }' };

function expectProtectedFragment(iframe: HTMLElement) {
  expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
  expect(iframe.getAttribute('srcdoc')).toContain("script-src 'none'");
  expect(iframe.getAttribute('srcdoc')).toContain(fragment.html);
  expect(iframe.getAttribute('srcdoc')).toContain(fragment.css);
  expect(document.querySelector('#invoice-content')).toBeNull();
  expect([...document.querySelectorAll('style')].some((style) => style.textContent?.includes(fragment.css))).toBe(false);
}

describe('TemplateRenderer', () => {
  it('frames the paginated document and asks the server to paginate', async () => {
    const documentHtml = '<html><body>two sheets</body></html>';
    renderTemplateOnServerMock.mockResolvedValue({ ...fragment, documentHtml });
    render(<TemplateRenderer template={template} invoiceData={invoiceData} paginated />);

    const frame = await screen.findByTitle('Invoice preview');
    expect(frame.getAttribute('srcdoc')).toBe(documentHtml);
    expect(frame.getAttribute('data-automation-id')).toBe('invoice-preview-pages');
    expect(renderTemplateOnServerMock.mock.calls.at(-1)?.[2]).toMatchObject({ paginate: true });
  });

  it('frames the pagination fallback inside the caller’s paper shell', async () => {
    renderTemplateOnServerMock.mockResolvedValue(fragment);
    render(
      <TemplateRenderer
        template={template}
        invoiceData={invoiceData}
        paginated
        fallbackWrapper={(children) => <div data-automation-id="paper-shell">{children}</div>}
      />,
    );

    const frame = await screen.findByTitle('Invoice preview');
    expect(document.querySelector('[data-automation-id="paper-shell"] iframe')).toBe(frame);
    expectProtectedFragment(frame);
  });

  it('frames an unpaginated fragment without requesting a chunking pass', async () => {
    renderTemplateOnServerMock.mockResolvedValue(fragment);
    render(<TemplateRenderer template={template} invoiceData={invoiceData} />);

    expectProtectedFragment(await screen.findByTitle('Invoice preview'));
    expect(renderTemplateOnServerMock.mock.calls.at(-1)?.[2]).toMatchObject({ paginate: false });
  });

  it('frames the override without invoking the render action', () => {
    render(<TemplateRenderer template={null} invoiceData={null} renderOverride={fragment} />);
    expectProtectedFragment(screen.getByTitle('Invoice preview'));
    expect(renderTemplateOnServerMock).not.toHaveBeenCalled();
  });

  it('escapes style element delimiters when building an override document', () => {
    render(<TemplateRenderer
      template={null}
      invoiceData={null}
      renderOverride={{ ...fragment, css: 'p { color: red; }</style><script>window.marker = true;</script>' }}
    />);
    const srcdoc = screen.getByTitle('Invoice preview').getAttribute('srcdoc')!;
    const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
    expect(doc.querySelectorAll('style')).toHaveLength(1);
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.querySelector('style')?.textContent).toContain('p { color: red; }');
  });
});
