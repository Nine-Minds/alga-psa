/** @vitest-environment jsdom */

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance, type TFunction } from 'i18next';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const frCommon = JSON.parse(readFileSync(
  resolve(__dirname, '../../../../../server/public/locales/fr/common.json'), 'utf8',
));

const translation = vi.hoisted(() => ({ t: null as TFunction | null }));

const hook = vi.hoisted(() => ({
  print: vi.fn(),
  loadTemplates: vi.fn(),
  loadLinkedAssets: vi.fn(),
}));

vi.mock('../../lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (translation.t) return translation.t(key, options);
      let s = String(options?.defaultValue ?? key);
      for (const [k, v] of Object.entries(options ?? {})) s = s.replace(`{{${k}}}`, String(v));
      return s;
    },
  }),
  useFormatters: () => ({ formatNumber: (value: number) => String(value) }),
}));
vi.mock('./useLabelPrint', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useLabelPrint')>()),
  useLabelPrint: () => ({ ...hook, isPrinting: false }),
}));
vi.mock('../Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: { isOpen: boolean; children: React.ReactNode; footer?: React.ReactNode }) =>
    isOpen ? <div>{children}<div data-testid="dialog-footer">{footer}</div></div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
// Option elements carry no text so the labels only ever appear in data-options, never as page text.
vi.mock('../CustomSelect', () => ({
  default: ({ id, disabled, options, value, onValueChange }: {
    id: string; disabled?: boolean; value?: string;
    options: Array<{ value: string; label: string }>; onValueChange?: (value: string) => void;
  }) => (
    <select
      data-testid="select"
      id={id}
      value={value ?? ''}
      disabled={Boolean(disabled)}
      data-disabled={String(Boolean(disabled))}
      data-options={JSON.stringify(options.map((o) => o.label))}
      onChange={(event) => onValueChange?.(event.target.value)}
    >
      {options.map((option) => <option key={option.value} value={option.value} />)}
    </select>
  ),
}));
vi.mock('../Checkbox', () => ({
  Checkbox: ({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (e: unknown) => void }) => (
    <label>{label}<input type="checkbox" id={id} checked={checked} onChange={onChange as never} /></label>
  ),
}));
vi.mock('../Input', () => ({
  Input: ({ label, value, onChange, onBlur, id }: { label: string; value: string; onChange: (e: unknown) => void; onBlur?: () => void; id: string }) => (
    <label>{label}<input id={id} value={value} onChange={onChange as never} onBlur={onBlur} /></label>
  ),
}));
vi.mock('../Button', () => ({
  Button: ({ children, onClick, disabled, id }: { children: React.ReactNode; onClick?: () => void; disabled?: boolean; id?: string }) => (
    <button id={id} onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));

import { LabelPrintDialog, buildLabelSubjects } from './LabelPrintDialog';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  translation.t = null;
  window.localStorage.clear();
  hook.print.mockReset();
  hook.loadTemplates.mockResolvedValue({ defaultTemplateId: 'standard-ticket-work-tag', templates: [{ id: 'standard-ticket-work-tag', name: 'Ticket', source: 'standard' }] });
  hook.loadLinkedAssets.mockResolvedValue([]);
  window.localStorage.removeItem('alga.labels.layout');
});

describe('LabelPrintDialog', () => {
  it('places print and close actions in the dialog footer', () => {
    const onClose = vi.fn();
    render(<LabelPrintDialog isOpen onClose={onClose} labelClass="asset-identity" ids={[A]} />);
    const footer = screen.getByTestId('dialog-footer');
    expect(footer.contains(screen.getByText('Print'))).toBe(true);
    fireEvent.click(screen.getByText('Close'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('reports the skipped count after printing', async () => {
    hook.print.mockResolvedValue({ status: 'printed', printed: 2, skipped: 3, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A, B]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText(/Printed 2 labels\./)).toBeTruthy());
    expect(screen.getByText(/3 records were skipped because they could not be opened\./)).toBeTruthy();
  });

  it('says how many description images could not be printed, and stays quiet when all were', async () => {
    hook.print.mockResolvedValueOnce({ status: 'printed', printed: 1, skipped: 0, missingImages: 2, blobUrl: 'blob:x', popupBlocked: false });
    const { unmount } = render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText(/2 images in the ticket descriptions could not be included\./)).toBeTruthy());
    unmount();

    hook.print.mockResolvedValueOnce({ status: 'printed', printed: 1, skipped: 0, missingImages: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText(/Printed 1 label/)).toBeTruthy());
    expect(screen.queryByText(/could not be included/)).toBeNull();
  });

  it('reports images that could not be read from storage separately from missing ones', async () => {
    hook.print.mockResolvedValueOnce({ status: 'printed', printed: 1, skipped: 0, missingImages: 0, unavailableImages: 2, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText(/2 images in the ticket descriptions could not be read from storage\./)).toBeTruthy());
    expect(screen.queryByText(/could not be included/)).toBeNull();
  });

  it('offers an Open PDF link when the popup was blocked', async () => {
    hook.print.mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: true });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('Open PDF')).toBeTruthy());
  });

  it('uses the tenant default template for the paper mismatch warning and formats custom paper sizes', async () => {
    window.localStorage.setItem('alga.labels.layout', 'letter-full');
    hook.loadTemplates.mockResolvedValue({
      defaultTemplateId: 'tenant-default',
      templates: [{
        id: 'tenant-default',
        name: 'Tenant worksheet',
        source: 'custom',
        isWorksheet: true,
        paperSizeMm: { width: 300, height: 400 },
      }],
    });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    await waitFor(() => expect(document.body.textContent).toContain(
      'This template is designed for 300 × 400 mm paper, but the selected layout prints on Letter.',
    ));
  });

  it('warns when a template is smaller than the label stock it prints on, and only then', async () => {
    const productTemplates = (paperSizeMm: { width: number; height: number }) => ({
      defaultTemplateId: 'standard-product-label-code128',
      templates: [{
        id: 'standard-product-label-code128',
        name: 'Standard Product Label (Code 128)',
        source: 'standard' as const,
        isWorksheet: false,
        paperSizeMm,
      }],
    });
    const small = { width: 53.975, height: 25.4 };
    const warning = () => document.getElementById('label-print-paper-mismatch');
    const open = async () => {
      const view = render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="product-identity" ids={[A]} />);
      await waitFor(() => expect(document.getElementById('label-print-template-select')).toBeTruthy());
      return view;
    };

    // A 2.125 x 1 in product label in the 4 x 2 in die-cut grid prints at the cell's origin and lines up
    // with no label on the sheet. Nothing refuses it, so this warning is the only thing that says so —
    // and the preset is remembered across label classes, so it arrives without being chosen here.
    window.localStorage.setItem('alga.labels.layout', 'letter-2x5');
    hook.loadTemplates.mockResolvedValue(productTemplates(small));
    const stock = await open();
    expect(warning()!.textContent).toContain(
      'This template is designed for 54 × 25 mm labels, but the selected layout prints 102 × 51 mm labels.',
    );
    expect(warning()!.textContent).toContain('Match template size');
    stock.unmount();

    // Plain paper is a deliberate "print it and cut it out", not a misprint.
    window.localStorage.setItem('alga.labels.layout', 'letter-full');
    const paper = await open();
    expect(warning()).toBeNull();
    paper.unmount();

    // The 4 x 2 in product label fills the same cell exactly.
    window.localStorage.setItem('alga.labels.layout', 'letter-2x5');
    hook.loadTemplates.mockResolvedValue(productTemplates({ width: 101.6, height: 50.8 }));
    const fits = await open();
    expect(warning()).toBeNull();
    fits.unmount();
  });

  it('lists 422 failures, and "Skip these" reprints without the failing records', async () => {
    hook.print
      .mockResolvedValueOnce({
        status: 'failed', httpStatus: 422, message: 'cannot print',
        failures: [{ index: 0, recordId: A, identifier: 'levelio:Z2lk', templateCode: 'x', message: 'too long', suggestedTemplateCode: 'standard-asset-label' }],
      })
      .mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A, B]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('Use standard-asset-label')).toBeTruthy());
    fireEvent.click(screen.getByText('Skip these and print the rest'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    expect(hook.print.mock.calls[1][0].labels).toEqual([{ recordId: B }, { recordId: B }]);
  });

  it('renders French copy controls and prints the chosen copies adjacent for each asset', async () => {
    const missing = vi.fn();
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', fallbackLng: false, resources: { fr: { common: frCommon } },
      saveMissing: true, missingKeyHandler: missing });
    translation.t = i18n.getFixedT('fr', 'common');
    hook.print.mockResolvedValue({ status: 'printed', printed: 6, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A, B]} />);
    const copies = screen.getByLabelText('Exemplaires par actif') as HTMLInputElement;
    expect(copies.value).toBe('2');
    expect(screen.getByText('Les exemplaires de chaque actif sont imprimés ensemble.')).toBeTruthy();
    fireEvent.change(copies, { target: { value: '3' } });
    fireEvent.click(screen.getByText('Imprimer'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toEqual([
      { recordId: A }, { recordId: A }, { recordId: A },
      { recordId: B }, { recordId: B }, { recordId: B },
    ]);
    expect(missing.mock.calls.map(call => call[2]).filter(key =>
      key === 'labels.dialog.copiesPerAsset' || key === 'labels.dialog.adjacentCopies'
    )).toEqual([]);
  });

  it('offers a standard template under the name the API returned, whatever the locale', async () => {
    const i18n = createInstance();
    // A standard template's name is a name, not interface text: even with a translation sitting
    // under its id, the option shows what the API returned.
    await i18n.init({
      lng: 'fr',
      fallbackLng: false,
      resources: {
        fr: {
          common: {
            ...frCommon,
            labels: {
              ...frCommon.labels,
              standardTemplates: { 'standard-ticket-work-tag': 'Étiquette traduite' },
            },
          },
        },
      },
    });
    translation.t = i18n.getFixedT('fr', 'common');
    hook.loadTemplates.mockResolvedValue({
      defaultTemplateId: 'standard-ticket-work-tag',
      templates: [{ id: 'standard-ticket-work-tag', name: 'Standard Ticket Work Tag', source: 'standard' }],
    });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    await waitFor(() => expect(document.getElementById('label-print-template-select')).toBeTruthy());
    const options = JSON.parse(document.getElementById('label-print-template-select')!.getAttribute('data-options')!);
    expect(options).toEqual(['Standard Ticket Work Tag']);
  });

  it('names the ticket whose worksheet overflows, and "Skip these" reprints the rest', async () => {
    hook.print
      .mockResolvedValueOnce({
        status: 'failed',
        httpStatus: 422,
        message: 'server fallback',
        failures: [{ index: 1, recordId: B, identifier: 'TIC-2', templateCode: 'standard-ticket-customer-worksheet', message: 'server detail', errorCode: 'worksheetTextOverflow' }],
      })
      .mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A, B]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('TIC-2')).toBeTruthy());
    expect(screen.getByText(/This worksheet contains text that will not fit\./)).toBeTruthy();
    expect(screen.queryByText('server fallback')).toBeNull();
    expect(screen.queryByText(/server detail/)).toBeNull();
    fireEvent.click(screen.getByText('Skip these and print the rest'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    expect(hook.print.mock.calls[1][0].labels).toEqual([{ recordId: A }]);
  });

  it('localizes worksheet page-size failures instead of showing the server fallback', async () => {
    hook.print.mockResolvedValue({
      status: 'failed',
      httpStatus: 422,
      message: 'server fallback',
      failures: [{ index: 0, recordId: A, identifier: 'TIC-1', templateCode: 'custom', message: 'server detail', errorCode: 'worksheetPageSize' }],
    });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText(
      /The worksheet does not fit the selected print layout/,
    )).toBeTruthy());
    expect(screen.queryByText('server fallback')).toBeNull();
    expect(screen.queryByText(/server detail/)).toBeNull();
  });

  it('a worksheet refused for the whole batch points at the template size and offers no skip', async () => {
    window.localStorage.setItem('alga.labels.layout', 'roll-4x2');
    hook.print.mockResolvedValue({
      status: 'failed', httpStatus: 422, code: 'template-size-mismatch', errorCode: 'worksheetPageSize',
      message: 'server fallback', failures: [],
    });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A, B]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(document.getElementById('label-print-size-mismatch')).toBeTruthy());
    expect(screen.getByText(/The worksheet does not fit the selected print layout\. Use "Match template size"/)).toBeTruthy();
    expect(screen.queryByText('server fallback')).toBeNull();
    expect(screen.queryByText('Skip these and print the rest')).toBeNull();
  });

  it('hides "Skip these" when every remaining record failed', async () => {
    hook.print.mockResolvedValue({
      status: 'failed', httpStatus: 422, message: 'cannot print',
      failures: [
        { index: 0, recordId: A, identifier: 'TIC-1', templateCode: 'x', message: 'too long' },
        { index: 1, recordId: B, identifier: 'TIC-2', templateCode: 'x', message: 'too long' },
      ],
    });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A, B]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('TIC-2')).toBeTruthy());
    expect(screen.queryByText('Skip these and print the rest')).toBeNull();
  });

  it('disables printing above the 200-label limit and says why', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={ids} />);
    expect(screen.getByText('You can print at most 200 labels at a time.')).toBeTruthy();
    expect((screen.getByText('Print') as HTMLButtonElement).disabled).toBe(true);
  });

  it('defaults to the template size: no layout is sent, and the option is offered first', async () => {
    hook.print.mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A]} />);
    const layoutSelect = document.getElementById('label-print-layout-select') as HTMLSelectElement;
    expect(JSON.parse(layoutSelect.getAttribute('data-options')!)[0]).toBe('Match template size');
    expect(layoutSelect.value).toBe('template-preferred');
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect('layout' in hook.print.mock.calls[0][0]).toBe(false);
  });

  it('choosing the 4 x 2 in roll sends that layout and remembers it', async () => {
    hook.print.mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A]} />);
    fireEvent.change(document.getElementById('label-print-layout-select')!, { target: { value: 'roll-4x2' } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].layout).toEqual({ kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } });
    expect(window.localStorage.getItem('alga.labels.layout')).toBe('roll-4x2');
  });

  it('restores a remembered layout choice', async () => {
    window.localStorage.setItem('alga.labels.layout', 'letter-2x5');
    hook.print.mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="asset-identity" ids={[A]} />);
    expect((document.getElementById('label-print-layout-select') as HTMLSelectElement).value).toBe('letter-2x5');
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].layout).toMatchObject({ kind: 'grid', paper: 'Letter' });
  });

  it('a size-mismatch refusal points at the template size and reprints without a layout', async () => {
    window.localStorage.setItem('alga.labels.layout', 'roll-4x2');
    hook.print
      .mockResolvedValueOnce({
        status: 'failed', httpStatus: 422, code: 'template-size-mismatch',
        message: 'Label 1 is designed for 62.0 x 80.0 mm but its label cell is 101.6 x 50.8 mm.',
        failures: [],
      })
      .mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(document.getElementById('label-print-size-mismatch')).toBeTruthy());
    fireEvent.click(screen.getByText('Match template size'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    expect('layout' in hook.print.mock.calls[1][0]).toBe(false);
    expect(window.localStorage.getItem('alga.labels.layout')).toBe('template-preferred');
  });

  it('a refusal without that code shows no template-size pointer', async () => {
    window.localStorage.setItem('alga.labels.layout', 'roll-4x2');
    hook.print.mockResolvedValue({ status: 'failed', httpStatus: 422, message: 'too long', failures: [] });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('too long')).toBeTruthy());
    expect(document.getElementById('label-print-size-mismatch')).toBeNull();
  });

  it('single ticket: sends overrides only for fields the user changed', async () => {
    hook.print.mockResolvedValue({ status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false });
    render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} defaultTitle="Broken screen" />);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Warranty' } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].overrides).toEqual({ detail: 'Warranty' });
    expect(hook.print.mock.calls[0][0].labels).toEqual([{ recordId: A }]);
    expect(hook.print.mock.calls[0][0].linkedAssetId).toBeUndefined();
  });
});

describe('LabelPrintDialog - picked custody (ticket work tag)', () => {
  const held = (loc: string) => ({ custodyLocation: loc, nextAction: 'Follow up Oct 29' });
  const choices3 = [
    { assetId: 'a1', assetTag: 'T-1', name: 'Dock', custody: held('Main Office / Shelf A1') },
    { assetId: 'a2', assetTag: 'T-2', name: 'Laptop', custody: held('Main Office / Shelf B3') },
    { assetId: 'a3', assetTag: 'T-3', name: 'Phone', custody: held('Main Office / Shelf C2') },
  ];
  const open = () => render(<LabelPrintDialog isOpen onClose={vi.fn()} labelClass="ticket-work-tag" ids={[A]} />);
  const printedOk = { status: 'printed', printed: 3, skipped: 0, blobUrl: 'blob:x', popupBlocked: false };

  it('buildLabelSubjects: batch is one subject per held item; otherwise one subject with the pick', () => {
    const mixed = [...choices3, { assetId: 'a4', assetTag: 'T-4', name: 'Not held', custody: null }];
    expect(buildLabelSubjects(A, mixed, '__none__', true)).toEqual([
      { recordId: A, linkedAssetId: 'a1' }, { recordId: A, linkedAssetId: 'a2' }, { recordId: A, linkedAssetId: 'a3' },
    ]);
    expect(buildLabelSubjects(A, mixed, 'a2', false)).toEqual([{ recordId: A, linkedAssetId: 'a2' }]);
    expect(buildLabelSubjects(A, mixed, '__none__', false)).toEqual([{ recordId: A }]);
  });

  it('three held items: batch option shows with the count, and the preview says "3 items held."', async () => {
    hook.loadLinkedAssets.mockResolvedValue(choices3);
    open();
    await waitFor(() => expect(screen.getByLabelText('One tag per held item (3)')).toBeTruthy());
    expect(screen.getByText('3 items held.')).toBeTruthy();
    expect(document.getElementById('label-print-linked-asset-select')!.getAttribute('data-disabled')).toBe('false');
  });

  it('turning batch on disables the picker, previews the count and sends three subjects with distinct assets', async () => {
    hook.loadLinkedAssets.mockResolvedValue(choices3);
    hook.print.mockResolvedValue(printedOk);
    open();
    fireEvent.click(await screen.findByLabelText('One tag per held item (3)'));
    expect(screen.getByText('Print 3 tags, one per held item.')).toBeTruthy();
    expect(document.getElementById('label-print-linked-asset-select')!.getAttribute('data-disabled')).toBe('true');
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    const labels = hook.print.mock.calls[0][0].labels;
    expect(labels).toEqual(['a1', 'a2', 'a3'].map((linkedAssetId) => ({ recordId: A, linkedAssetId })));
  });

  it('picker options carry the shelf, never a raw id', async () => {
    hook.loadLinkedAssets.mockResolvedValue([...choices3, { assetId: 'raw-id-9', assetTag: null, name: null, custody: null }]);
    open();
    await waitFor(() => expect(document.getElementById('label-print-linked-asset-select')).toBeTruthy());
    const options = JSON.parse(document.getElementById('label-print-linked-asset-select')!.getAttribute('data-options')!);
    expect(options).toContain('T-2 - Laptop \u2014 Main Office / Shelf B3');
    expect(JSON.stringify(options)).not.toContain('raw-id-9');
  });

  it('one held item: no batch option, preview names the location, one subject is sent', async () => {
    hook.loadLinkedAssets.mockResolvedValue([choices3[0]]);
    hook.print.mockResolvedValue({ ...printedOk, printed: 1 });
    open();
    await waitFor(() => expect(screen.getByText('The tag will show Main Office / Shelf A1.')).toBeTruthy());
    expect(screen.queryByLabelText(/One tag per held item/)).toBeNull();
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toEqual([{ recordId: A }]);
  });

  it('nothing held: no batch option and no custody preview', async () => {
    hook.loadLinkedAssets.mockResolvedValue([{ assetId: 'a1', assetTag: 'T-1', name: 'Dock', custody: null }]);
    open();
    await waitFor(() => expect(hook.loadLinkedAssets).toHaveBeenCalled());
    expect(screen.queryByLabelText(/One tag per held item/)).toBeNull();
    expect(document.getElementById('label-print-preview')).toBeNull();
  });
});

describe('LabelPrintDialog - product label quantities', () => {
  const P1 = '33333333-3333-4333-8333-333333333333';
  const P2 = '44444444-4444-4444-8444-444444444444';
  const printedOk = { status: 'printed', printed: 1, skipped: 0, blobUrl: 'blob:x', popupBlocked: false };
  const open = (props: Record<string, unknown> = {}) =>
    render(
      <LabelPrintDialog isOpen onClose={vi.fn()} labelClass="product-identity" ids={[P1, P2]} {...props} />,
    );

  beforeEach(() => {
    hook.loadTemplates.mockResolvedValue({
      defaultTemplateId: 'standard-product-label',
      templates: [{ id: 'standard-product-label', name: 'Product', source: 'standard' }],
    });
  });

  it('starts every product at one label and prints one per product', async () => {
    hook.print.mockResolvedValue(printedOk);
    open();
    expect(screen.getByText('Labels per product')).toBeTruthy();
    expect((document.getElementById('label-print-copies-per-asset') as HTMLInputElement).value).toBe('1');
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toEqual([{ recordId: P1 }, { recordId: P2 }]);
  });

  it('prefills a quantity per product and keeps each product\u2019s labels adjacent and in order', async () => {
    hook.print.mockResolvedValue(printedOk);
    open({ defaultQuantities: { [P1]: 3, [P2]: 2 }, recordLabels: { [P1]: 'UniFi 6 Pro', [P2]: 'PoE injector' } });
    expect((document.getElementById(`label-print-quantity-${P1}`) as HTMLInputElement).value).toBe('3');
    expect((document.getElementById(`label-print-quantity-${P2}`) as HTMLInputElement).value).toBe('2');
    expect(screen.getByText('UniFi 6 Pro')).toBeTruthy();
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toEqual([
      { recordId: P1 }, { recordId: P1 }, { recordId: P1 }, { recordId: P2 }, { recordId: P2 },
    ]);
  });

  it('an edited row wins, and the same-for-all count then replaces every row again', async () => {
    hook.print.mockResolvedValue(printedOk);
    open({ defaultQuantities: { [P1]: 1, [P2]: 1 } });
    fireEvent.change(document.getElementById(`label-print-quantity-${P1}`)!, { target: { value: '4' } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toHaveLength(5);

    fireEvent.change(document.getElementById('label-print-copies-per-asset')!, { target: { value: '2' } });
    expect((document.getElementById(`label-print-quantity-${P1}`) as HTMLInputElement).value).toBe('2');
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    expect(hook.print.mock.calls[1][0].labels).toHaveLength(4);
  });

  it('an emptied quantity stays empty while typing and prints one label', async () => {
    hook.print.mockResolvedValue(printedOk);
    open({ defaultQuantities: { [P1]: 3, [P2]: 2 } });
    const quantity = document.getElementById(`label-print-quantity-${P1}`) as HTMLInputElement;
    fireEvent.change(quantity, { target: { value: '' } });
    expect(quantity.value).toBe('');
    fireEvent.blur(quantity);
    expect(quantity.value).toBe('1');
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toHaveLength(3);
  });

  it('prints a job over the cap as consecutive batches of 200 and says so, instead of refusing', async () => {
    hook.print.mockResolvedValue({ ...printedOk, printed: 200 });
    open({ defaultQuantities: { [P1]: 150, [P2]: 150 } });
    expect(screen.getByText(/300 labels print as 2 batches of at most 200/)).toBeTruthy();
    const submit = document.getElementById('label-print-submit-button') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    const [first, second] = hook.print.mock.calls.map((call) => call[0].labels);
    // Whole-record boundaries, in order, nothing printed twice.
    expect(first).toHaveLength(150);
    expect(second).toHaveLength(150);
    expect(new Set(first.map((l: { recordId: string }) => l.recordId))).toEqual(new Set([P1]));
    expect(new Set(second.map((l: { recordId: string }) => l.recordId))).toEqual(new Set([P2]));
    await waitFor(() => expect(screen.getByText(/Printed 400 labels\./)).toBeTruthy());
  });

  it('a second click between the batches of one job does not print that job twice', async () => {
    const pending: Array<() => void> = [];
    hook.print.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ ...printedOk, printed: 150 }))),
    );
    open({ defaultQuantities: { [P1]: 150, [P2]: 150 } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(1));
    // The first batch is answered, so the button is live again for an instant: clicking now must not
    // restart the job and reprint the labels the first batch already produced.
    pending[0]();
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    pending[1]();
    await waitFor(() => expect(screen.getByText(/Printed 300 labels\./)).toBeTruthy());
    expect(hook.print).toHaveBeenCalledTimes(2);
  });

  it('opens only the first batch itself and offers every other batch as a link', async () => {
    hook.print
      .mockResolvedValueOnce({ ...printedOk, printed: 200, blobUrl: 'blob:one' })
      .mockResolvedValueOnce({ ...printedOk, printed: 100, blobUrl: 'blob:two' });
    open({ defaultQuantities: { [P1]: 200, [P2]: 100 } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(2));
    // A browser drops the later window.open calls of one gesture, so only the first batch asks for a tab.
    expect(hook.print.mock.calls[0][1]).toEqual({ openPdf: true });
    expect(hook.print.mock.calls[1][1]).toEqual({ openPdf: false });
    await waitFor(() => expect(document.getElementById('label-print-batch-pdfs')).toBeTruthy());
    expect((document.getElementById('label-print-open-pdf-1') as HTMLAnchorElement).href).toBe('blob:one');
    expect((document.getElementById('label-print-open-pdf-2') as HTMLAnchorElement).href).toBe('blob:two');
    expect(screen.getByText('Open batch 2 of 2')).toBeTruthy();
  });

  it('keeps the links of the batches that did print when a later one is refused', async () => {
    hook.print
      .mockResolvedValueOnce({ ...printedOk, printed: 200, blobUrl: 'blob:one' })
      .mockResolvedValueOnce({ ...printedOk, printed: 200, blobUrl: 'blob:two' })
      .mockResolvedValueOnce({ status: 'failed', httpStatus: 422, message: 'cannot print', failures: [] });
    open({ defaultQuantities: { [P1]: 400, [P2]: 200 } });
    fireEvent.click(document.getElementById('label-print-submit-button')!);
    await waitFor(() => expect(screen.getByText('cannot print')).toBeTruthy());
    expect(document.getElementById('label-print-open-pdf-1')).toBeTruthy();
    expect(document.getElementById('label-print-open-pdf-2')).toBeTruthy();
    expect(document.getElementById('label-print-open-pdf-3')).toBeNull();
  });

  it('offers the one batch that did print when the very next one is refused', async () => {
    // The failure hides the success alert and its "Open PDF", so without this list a blocked first
    // batch would be unreachable.
    hook.print
      .mockResolvedValueOnce({ ...printedOk, printed: 200, blobUrl: 'blob:one', popupBlocked: true })
      .mockResolvedValueOnce({ status: 'failed', httpStatus: 422, message: 'cannot print', failures: [] });
    open({ defaultQuantities: { [P1]: 200, [P2]: 200 } });
    fireEvent.click(document.getElementById('label-print-submit-button')!);
    await waitFor(() => expect(screen.getByText('cannot print')).toBeTruthy());
    expect((document.getElementById('label-print-open-pdf-1') as HTMLAnchorElement).href).toBe('blob:one');
    expect(document.getElementById('label-print-open-pdf-2')).toBeNull();
    expect(screen.getByText('Open PDF')).toBeTruthy();
  });

  it('a single batch keeps the one Open PDF link of a blocked popup', async () => {
    hook.print.mockResolvedValue({ ...printedOk, popupBlocked: true });
    open({ defaultQuantities: { [P1]: 1, [P2]: 1 } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('Open PDF')).toBeTruthy());
    expect(document.getElementById('label-print-batch-pdfs')).toBeNull();
  });

  it('asks before a job of thousands of labels, then prints it', async () => {
    hook.print.mockResolvedValue({ ...printedOk, printed: 200 });
    open({ defaultQuantities: { [P1]: 900, [P2]: 900 } });
    const submit = document.getElementById('label-print-submit-button') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(hook.print).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Yes, print all 1800 labels'));
    expect((document.getElementById('label-print-submit-button') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(document.getElementById('label-print-submit-button')!);
    // 900 labels per product split at the cap: 200 x 4 + 100, twice over.
    await waitFor(() => expect(hook.print).toHaveBeenCalledTimes(10));
  });

  it('stops at the first refused batch and reports it', async () => {
    hook.print
      .mockResolvedValueOnce({ ...printedOk, printed: 200 })
      .mockResolvedValueOnce({ status: 'failed', httpStatus: 422, message: 'cannot print', failures: [] });
    open({ defaultQuantities: { [P1]: 200, [P2]: 200 } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(screen.getByText('cannot print')).toBeTruthy());
    expect(hook.print).toHaveBeenCalledTimes(2);
  });

  it('carries the print location and the sales order the For line names', async () => {
    hook.print.mockResolvedValue(printedOk);
    const LOC = '55555555-5555-4555-8555-555555555555';
    const SO = '66666666-6666-4666-8666-666666666666';
    open({ locationId: LOC, productContext: { salesOrderId: SO } });
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels[0]).toEqual({ recordId: P1, locationId: LOC });
    expect(hook.print.mock.calls[0][0].productContext).toEqual({ salesOrderId: SO });
  });

  it('sends no product context on other classes', async () => {
    hook.print.mockResolvedValue(printedOk);
    render(
      <LabelPrintDialog
        isOpen
        onClose={vi.fn()}
        labelClass="stock-unit-identity"
        ids={[P1]}
        locationId="55555555-5555-4555-8555-555555555555"
        productContext={{ transferId: '66666666-6666-4666-8666-666666666666' }}
      />,
    );
    fireEvent.click(screen.getByText('Print'));
    await waitFor(() => expect(hook.print).toHaveBeenCalled());
    expect(hook.print.mock.calls[0][0].labels).toEqual([{ recordId: P1 }]);
    expect('productContext' in hook.print.mock.calls[0][0]).toBe(false);
  });
});
