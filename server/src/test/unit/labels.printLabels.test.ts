import { describe, expect, it, vi } from 'vitest';
import type { LabelViewModel, LabelViewModelProvider } from '@alga-psa/types';
import { printLabels, sanitizeLabelOverride, type PrintLabelsDeps } from '../../lib/labels/printLabels';
import { getStandardLabelTemplateAstByCode } from '@alga-psa/billing/lib/label-template-ast/standardTemplates';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

const vm = (id: string): LabelViewModel => ({
  labelClass: 'ticket-work-tag', entityType: 'ticket', recordId: id,
  url: `https://x.test/msp/tickets/${id}`, identifier: id.slice(0, 4), code128Value: null,
  title: null, clientName: null, detail: null, secondaryIdentifier: null, serialSuffix: null,
});

const L = (ids: string[]) => ids.map((recordId) => ({ recordId }));

const productVm = (id: string): LabelViewModel => ({
  labelClass: 'product-identity', entityType: 'product', recordId: id,
  url: `https://x.test/msp/inventory/stock?productId=${id}`, identifier: 'FTS-00064', code128Value: 'FTS-00064',
  title: 'UniFi 6 Pro', clientName: null, detail: 'Ubiquiti', secondaryIdentifier: null, serialSuffix: null,
  product: {
    sku: 'FTS-00064', manufacturerBarcode: null, manufacturer: 'Ubiquiti', vendor: null, categoryLabel: null,
    unitOfMeasure: null, priceLine: null, storageLocation: null, forLine: null,
  },
});

const setup = (readable: string[], userType = 'internal') => {
  const provider: LabelViewModelProvider = {
    entityType: 'ticket', labelClass: 'ticket-work-tag',
    getLabelViewModels: vi.fn(async (_c, ids) => ids.map((i) => (readable.includes(i) ? vm(i) : null))),
  };
  const productProvider: LabelViewModelProvider = {
    entityType: 'product', labelClass: 'product-identity',
    getLabelViewModels: vi.fn(async (_c, ids) => ids.map((i) => (readable.includes(i) ? productVm(i) : null))),
  };
  const renderPdf = vi.fn(async (..._args: unknown[]): Promise<{ pdf: Buffer; labels: number; sheets: number; missingImages?: number; unavailableImages?: number }> => ({ pdf: Buffer.from('%PDF'), labels: 1, sheets: 1 }));
  const getProductLabelParts = vi.fn(async (_c: unknown, subjects: ReadonlyArray<{ recordId: string; locationId?: string }>) =>
    subjects.map((subject) => ({
      storageLocation: subject.locationId ? `Location ${subject.locationId.slice(0, 4)}` : 'Default warehouse',
      forLine: 'Emerald City Dental',
    })),
  );
  const deps: PrintLabelsDeps = {
    providers: { 'ticket-work-tag': provider, 'asset-identity': undefined, 'stock-unit-identity': undefined, 'staging-container': undefined, 'rma-work-tag': undefined, 'product-identity': productProvider },
    renderPdf, describeClientError: () => null,
    resolveTemplate: vi.fn(async () => ({ ok: true as const, templateCode: 'standard-ticket-work-tag', templateAst: null })) as never,
    getLinkedAssetParts: vi.fn(async (_c, subjects: unknown[]) => subjects.map(() => null)) as never,
    getProductLabelParts: getProductLabelParts as never,
  };
  const caller = { user: { user_type: userType } as never, tenant: 't', baseUrl: 'https://x.test' };
  return { deps, provider, productProvider, renderPdf, getProductLabelParts, caller };
};

describe('printLabels', () => {
  it('renders in request order, passing the provider view models through', async () => {
    const s = setup([A, B, C]);
    const r = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([C, A, B]) });
    expect(r.ok).toBe(true);
    const items = (s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>;
    expect(items.map((i) => i.viewModel.recordId)).toEqual([C, A, B]);
  });

  it('hands the localized phone-extension label to the providers', async () => {
    const s = setup([A]);
    s.deps.phoneExtensionLabel = async () => 'poste';
    await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
    expect((s.provider.getLabelViewModels as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ phoneExtensionLabel: 'poste' });
  });

  it('passes the counts of images the renderer could not print through to the caller', async () => {
    const s = setup([A]);
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) }))
      .toMatchObject({ ok: true, missingImages: 0, unavailableImages: 0 });
    expect((s.renderPdf.mock.calls[0] as unknown[])[3]).toEqual({ baseUrl: 'https://x.test' });
    s.renderPdf.mockResolvedValueOnce({ pdf: Buffer.from('%PDF'), labels: 1, sheets: 1, missingImages: 3, unavailableImages: 2 });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) }))
      .toMatchObject({ ok: true, missingImages: 3, unavailableImages: 2 });
  });

  it('T-skip: unreadable records are skipped and only counted; missing and unauthorized look the same', async () => {
    const s = setup([A]);
    const missing = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, B]) });
    const other = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, C]) });
    expect(missing).toMatchObject({ ok: true, skipped: 1 });
    expect(other).toMatchObject({ ok: true, skipped: 1 });
    const items = (s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>;
    expect(items.map((i) => i.viewModel.recordId)).toEqual([A]);
  });

  it('T-skip: when nothing is readable (single or whole batch) the answer is the uniform 404', async () => {
    const s = setup([]);
    const single = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
    const batch = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, B]) });
    expect(single).toEqual({ ok: false, status: 404, message: 'Not found.' });
    expect(batch).toEqual(single);
    expect(s.renderPdf).not.toHaveBeenCalled();
  });

  it('T-overrides: sanitises and applies title/detail for a single ticket only', async () => {
    const s = setup([A, B]);
    await printLabels(s.deps, s.caller, {
      labelClass: 'ticket-work-tag', labels: L([A]), overrides: { title: '  Laptop\u0000\n 12 ', detail: 'x'.repeat(300) },
    });
    const vms = ((s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>).map((i) => i.viewModel);
    expect(vms[0].title).toBe('Laptop 12');
    expect(vms[0].detail).toHaveLength(120);
    expect(vms[0].url).toBe(`https://x.test/msp/tickets/${A}`);
    for (const body of [
      { labelClass: 'ticket-work-tag', labels: L([A, B]), overrides: { title: 'x' } },
      { labelClass: 'asset-identity', labels: L([A]), overrides: { title: 'x' } },
      { labelClass: 'ticket-work-tag', labels: L([A]), overrides: { title: 5 } },
    ]) {
      expect(await printLabels(s.deps, s.caller, body)).toMatchObject({ ok: false, status: 400 });
    }
    expect(sanitizeLabelOverride(' \u0007 ')).toBeNull();
  });

  it('T-asset-link: merges linked asset parts into ticket view models, one entry per subject', async () => {
    const s = setup([A]);
    const parts = s.deps.getLinkedAssetParts as ReturnType<typeof vi.fn>;
    parts.mockResolvedValue([{ assetId: C, assetTag: 'WL-1', serialSuffix: '9876' }]);
    await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: [{ recordId: A, linkedAssetId: C }] });
    expect(parts.mock.calls[0][1]).toEqual([{ recordId: A, linkedAssetId: C }]);
    const vms = ((s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>).map((i) => i.viewModel);
    expect(vms[0]).toMatchObject({ secondaryIdentifier: 'WL-1', serialSuffix: '9876' });
  });

  it('requests worksheet details only for resolved portrait ticket templates at least 210 mm wide', async () => {
    const s = setup([A]);
    const parts = s.deps.getLinkedAssetParts as ReturnType<typeof vi.fn>;
    const linkedAssetInfo = { assetId: C, name: 'Desktop', manufacturer: null, model: null, cpuLine: null, ramLine: null, storageLine: null, osLine: null };
    parts.mockResolvedValue([{ assetId: C, assetTag: 'WL-1', serialSuffix: null, assetSerialNumber: '1234567', linkedAssetInfo }]);
    const resolve = s.deps.resolveTemplate as ReturnType<typeof vi.fn>;

    await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
    expect(s.provider.getLabelViewModels).toHaveBeenLastCalledWith(expect.objectContaining({ includeWorksheetDetails: false }), [A]);
    expect(parts).toHaveBeenLastCalledWith(expect.objectContaining({ includeWorksheetDetails: false }), expect.anything());
    const tagViewModel = ((s.renderPdf.mock.calls.at(-1) as unknown[])[1] as Array<{ viewModel: LabelViewModel }>)[0].viewModel;
    expect(tagViewModel).not.toHaveProperty('assetSerialNumber');
    expect(tagViewModel).not.toHaveProperty('linkedAsset');

    resolve.mockResolvedValue({ ok: true, templateCode: 'standard-ticket-customer-worksheet', templateAst: null });
    await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
    expect(s.provider.getLabelViewModels).toHaveBeenLastCalledWith(expect.objectContaining({ includeWorksheetDetails: true }), [A]);
    expect(parts).toHaveBeenLastCalledWith(expect.objectContaining({ includeWorksheetDetails: true }), expect.anything());
    const worksheetViewModel = ((s.renderPdf.mock.calls.at(-1) as unknown[])[1] as Array<{ viewModel: LabelViewModel }>)[0].viewModel;
    expect(worksheetViewModel.assetSerialNumber).toBe('1234567');
    expect(worksheetViewModel.linkedAsset).toEqual(linkedAssetInfo);

    resolve.mockResolvedValue({
      ok: true,
      templateCode: 'custom',
      templateAst: getStandardLabelTemplateAstByCode('standard-ticket-customer-worksheet'),
    });
    await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
    expect(s.provider.getLabelViewModels).toHaveBeenLastCalledWith(expect.objectContaining({ includeWorksheetDetails: true }), [A]);
  });

  describe('worksheet size rule on custom templates', () => {
    const customAst = (width: number, height: number) => {
      const base = getStandardLabelTemplateAstByCode('standard-ticket-customer-worksheet')!;
      return {
        ...base,
        metadata: { ...base.metadata, printSettings: { ...base.metadata?.printSettings, paperPreset: undefined, customPageSize: { width, height, unit: 'mm' as const } } },
      };
    };
    const printWith = async (labelClass: 'ticket-work-tag' | 'asset-identity', templateAst: unknown) => {
      const s = setup([A]);
      if (labelClass !== 'ticket-work-tag') {
        s.deps.providers[labelClass] = { ...s.provider, entityType: 'asset', labelClass } as never;
      }
      (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, templateCode: 'custom', templateAst });
      const r = await printLabels(s.deps, s.caller, { labelClass, labels: L([A]) });
      expect(r).toMatchObject({ ok: true });
      return (s.provider.getLabelViewModels as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].includeWorksheetDetails;
    };

    it('a portrait ticket work tag 210 mm wide is a worksheet; 209 mm wide is a label', async () => {
      expect(await printWith('ticket-work-tag', customAst(210, 297))).toBe(true);
      expect(await printWith('ticket-work-tag', customAst(209, 297))).toBe(false);
    });

    it('a landscape A4 ticket work tag is a label', async () => {
      expect(await printWith('ticket-work-tag', customAst(297, 210))).toBe(false);
    });

    it('a full-page portrait template of another label class never requests worksheet details', async () => {
      expect(await printWith('asset-identity', customAst(210, 297))).toBe(false);
    });
  });

  it('F3: one ticket named three times with different picks gives three labels, each with its own parts', async () => {
    const s = setup([A]);
    const parts = s.deps.getLinkedAssetParts as ReturnType<typeof vi.fn>;
    parts.mockResolvedValue(
      ['Shelf 1', 'Shelf 2', 'Shelf 3'].map((custodyLocation, i) => ({
        assetId: `asset-${i}`, assetTag: `T${i}`, serialSuffix: null, custodyLocation, nextAction: null,
      }))
    );
    const labels = [A, A, A].map((recordId, i) => ({ recordId, linkedAssetId: `${i}${C.slice(1)}` }));
    const r = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels });
    expect(r).toMatchObject({ ok: true, skipped: 0 });
    expect(s.provider.getLabelViewModels).toHaveBeenCalledWith(expect.anything(), [A]); // once per unique record
    const vms = ((s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>).map((i) => i.viewModel);
    expect(vms.map((v) => v.custodyLocation)).toEqual(['Shelf 1', 'Shelf 2', 'Shelf 3']);
    expect(vms.map((v) => v.secondaryIdentifier)).toEqual(['T0', 'T1', 'T2']);
  });

  it('skips are counted per subject; an unreadable ticket named three times counts three', async () => {
    const s = setup([A]);
    const r = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, B, B, B]) });
    expect(r).toMatchObject({ ok: true, skipped: 3 });
    const parts = s.deps.getLinkedAssetParts as ReturnType<typeof vi.fn>;
    expect(parts.mock.calls[0][1]).toEqual([{ recordId: A }]);
  });

  it('overrides need exactly one distinct recordId (repeated is fine, two distinct is a 400)', async () => {
    const s = setup([A, B]);
    expect(
      await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, A]), overrides: { title: 'x' } })
    ).toMatchObject({ ok: true });
    expect(
      await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, B]), overrides: { title: 'x' } })
    ).toMatchObject({ ok: false, status: 400 });
  });

  it('linkedAssetId on another label class is dropped silently, not rejected', async () => {
    const s = setup([A]);
    s.deps.providers['asset-identity'] = { ...s.provider, entityType: 'asset', labelClass: 'asset-identity' } as never;
    const r = await printLabels(s.deps, s.caller, { labelClass: 'asset-identity', labels: [{ recordId: A, linkedAssetId: C }] });
    expect(r).toMatchObject({ ok: true });
  });

  it('the removed `ids` and `items` fields are rejected, and top-level `linkedAssetId` is ignored', async () => {
    const s = setup([A]);
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', ids: [A] } as never)).toMatchObject({ ok: false, status: 400 });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]), ids: [A] } as never)).toMatchObject({ ok: false, status: 400 });
    expect(await printLabels(s.deps, s.caller, { items: [{ labelClass: 'ticket-work-tag', id: A }] } as never)).toMatchObject({ ok: false, status: 400 });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]), items: [] } as never)).toMatchObject({ ok: false, status: 400 });
    expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
    const r = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]), linkedAssetId: C } as never);
    expect((s.deps.getLinkedAssetParts as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual([{ recordId: A }]);
    expect(r).toMatchObject({ ok: true });
  });

  it('T-custody: merges custody lines from the same seam; a ticket with no readable held asset is unchanged', async () => {
    const s = setup([A, B]);
    (s.deps.getLinkedAssetParts as ReturnType<typeof vi.fn>).mockResolvedValue([
      { assetId: C, assetTag: 'WL-1', serialSuffix: null, custodyLocation: 'Main Office / Shelf B3', nextAction: 'Waiting on vendor, Oct 29' },
      null,
    ]);
    await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, B]) });
    const vms = ((s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>).map((i) => i.viewModel);
    expect(vms[0]).toMatchObject({ custodyLocation: 'Main Office / Shelf B3', nextAction: 'Waiting on vendor, Oct 29' });
    expect(vms[1].custodyLocation ?? null).toBeNull();
    expect(vms[1].nextAction ?? null).toBeNull();
    // Only the seam is called: printing has no write dependency to call.
    expect(s.deps.getLinkedAssetParts).toHaveBeenCalledTimes(1);
  });

  it('T-resolve: a template of the wrong class is a 400 before any data read', async () => {
    const s = setup([A]);
    (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, message: 'wrong class' });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]), templateId: 'standard-asset-label' }))
      .toEqual({ ok: false, status: 400, message: 'wrong class' });
    expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
  });

  it('client-portal users get the same 404 without touching the provider', async () => {
    const s = setup([A], 'client');
    const r = await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
    expect(r).toEqual({ ok: false, status: 404, message: 'Not found.' });
    expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
  });

  it('validates input before any data access', async () => {
    const s = setup([A]);
    for (const body of [
      { labelClass: 'nope', labels: L([A]) },
      { labelClass: 'ticket-work-tag', labels: L([]) },
      { labelClass: 'ticket-work-tag', labels: L(['not-a-uuid']) },
      { labelClass: 'ticket-work-tag', labels: L(Array(201).fill(A)) },
      { labelClass: 'ticket-work-tag', labels: L([A]), templateCode: 5 },
    ]) {
      expect(await printLabels(s.deps, s.caller, body)).toMatchObject({ ok: false, status: 400 });
    }
    expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
  });

  it('a class without a provider is a 422, not a data read', async () => {
    const s = setup([A]);
    expect(await printLabels(s.deps, s.caller, { labelClass: 'asset-identity', labels: L([A]) })).toMatchObject({ status: 422 });
  });

  it('maps renderer client errors to 422 and rethrows others', async () => {
    const s = setup([A]);
    s.renderPdf.mockRejectedValueOnce(new Error('bad layout'));
    s.deps.describeClientError = (e) => ({ message: (e as Error).message });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) })).toEqual({
      ok: false,
      status: 422,
      message: 'bad layout',
    });

    s.renderPdf.mockRejectedValueOnce(new Error('boom'));
    s.deps.describeClientError = () => null;
    await expect(printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) })).rejects.toThrow('boom');
  });

  it('preserves request-level worksheet error codes for client localization', async () => {
    const s = setup([A]);
    s.renderPdf.mockRejectedValueOnce(new Error('too small'));
    s.deps.describeClientError = () => ({ message: 'Too small', errorCode: 'worksheetPageSize' });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) })).toEqual({
      ok: false,
      status: 422,
      message: 'Too small',
      errorCode: 'worksheetPageSize',
    });
  });

  it('a 422 lists every record that cannot print, with the suggested template', async () => {
    const s = setup([A, B, C]);
    const failures = [
      { index: 0, recordId: A, identifier: 'levelio:Z2lk', templateCode: 'standard-asset-label-code128', message: 'too long', suggestedTemplateCode: 'standard-asset-label' },
      { index: 2, recordId: C, identifier: 'levelio:Z2lm', templateCode: 'standard-asset-label-code128', message: 'too long', suggestedTemplateCode: 'standard-asset-label' },
    ];
    s.renderPdf.mockRejectedValueOnce(new Error('2 of 3 labels cannot be printed'));
    s.deps.describeClientError = (e) => ({ message: (e as Error).message, failures });
    expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A, B, C]) })).toEqual({
      ok: false,
      status: 422,
      message: '2 of 3 labels cannot be printed',
      failures,
    });
  });

  describe('layout: a request with none prints at the template size', () => {
    const DEFAULT_LAYOUT = { kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } };
    const customAst = (pageSize: { width: number; height: number; unit: 'in' | 'mm' } | null) => ({
      kind: 'invoice-template-ast',
      metadata: { printSettings: { paperPreset: 'Letter', marginMm: 3, ...(pageSize ? { customPageSize: pageSize } : {}) } },
    });
    const layoutOf = (renderPdf: ReturnType<typeof vi.fn>) => (renderPdf.mock.calls[0] as unknown[])[2];
    const withTemplate = (s: ReturnType<typeof setup>, templateAst: unknown) =>
      (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true, templateCode: 'ac9f0f26-0000-4000-8000-000000000001', templateAst,
      });

    it('a custom 62 x 80 mm template prints one per page at 62 x 80 mm', async () => {
      const s = setup([A]);
      withTemplate(s, customAst({ width: 62, height: 80, unit: 'mm' }));
      expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) })).toMatchObject({ ok: true });
      expect(layoutOf(s.renderPdf)).toEqual({ kind: 'one-per-page', pageSize: { width: 62, height: 80, unit: 'mm' } });
    });

    it('a standard template keeps the 4 x 2 in roll page it has today', async () => {
      const s = setup([A]);
      expect(await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) })).toMatchObject({ ok: true });
      expect(layoutOf(s.renderPdf)).toEqual(DEFAULT_LAYOUT);
    });

    it('a worksheet author who chose preset paper prints on that paper', async () => {
      // The designer clears `customPageSize` when an author picks a preset paper, so a Letter
      // worksheet declares only `paperPreset: 'Letter'`. It still prints on Letter, not the roll.
      const s = setup([A]);
      withTemplate(s, customAst(null));
      await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]) });
      expect(layoutOf(s.renderPdf)).toEqual({ kind: 'one-per-page', pageSize: { width: 215.9, height: 279.4, unit: 'mm' } });
    });

    it('a non-worksheet class with no size keeps the default', async () => {
      const s = setup([A]);
      const boxes: LabelViewModelProvider = {
        entityType: 'staging_container', labelClass: 'staging-container',
        getLabelViewModels: vi.fn(async (_c, ids) => ids.map(() => ({ ...vm(A), labelClass: 'staging-container', entityType: 'staging_container' }) as LabelViewModel)),
      };
      s.deps.providers['staging-container'] = boxes;
      (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true, templateCode: 'custom-staging', templateAst: customAst(null),
      });
      await printLabels(s.deps, s.caller, { labelClass: 'staging-container', labels: L([A]) });
      expect(layoutOf(s.renderPdf)).toEqual(DEFAULT_LAYOUT);
    });

    it('an explicit layout is passed through untouched', async () => {
      const s = setup([A]);
      withTemplate(s, customAst({ width: 62, height: 80, unit: 'mm' }));
      const layout = { kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } };
      await printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]), layout });
      expect(layoutOf(s.renderPdf)).toBe(layout);
    });

    it('classes whose templates disagree fall back to the default', async () => {
      const s = setup([A]);
      const boxes: LabelViewModelProvider = {
        entityType: 'staging_container', labelClass: 'staging-container',
        getLabelViewModels: vi.fn(async (_c, ids) => ids.map(() => ({ ...vm(A), labelClass: 'staging-container', entityType: 'staging_container' }) as LabelViewModel)),
      };
      s.deps.providers['staging-container'] = boxes;
      (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, cls: string) => ({
        ok: true,
        templateCode: `custom-${cls}`,
        templateAst: customAst(cls === 'ticket-work-tag' ? { width: 62, height: 80, unit: 'mm' } : { width: 50, height: 25, unit: 'mm' }),
      }));
      await printLabels(s.deps, s.caller, {
        labels: [{ labelClass: 'ticket-work-tag', recordId: A }, { labelClass: 'staging-container', recordId: A }],
      });
      expect(layoutOf(s.renderPdf)).toEqual(DEFAULT_LAYOUT);
    });

    it('refuses a mixed batch with a worksheet and no layout before reading any record', async () => {
      const s = setup([A]);
      const boxes: LabelViewModelProvider = {
        entityType: 'staging_container', labelClass: 'staging-container',
        getLabelViewModels: vi.fn(async (_c, ids) => ids.map(() => ({ ...vm(A), labelClass: 'staging-container', entityType: 'staging_container' }) as LabelViewModel)),
      };
      s.deps.providers['staging-container'] = boxes;
      (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, cls: string) => ({
        ok: true,
        templateCode: cls === 'ticket-work-tag' ? 'standard-ticket-customer-worksheet' : `standard-${cls}`,
        templateAst: null,
      }));
      const labels = [{ labelClass: 'ticket-work-tag' as const, recordId: A }, { labelClass: 'staging-container' as const, recordId: A }];
      expect(await printLabels(s.deps, s.caller, { labels })).toMatchObject({ ok: false, status: 422, errorCode: 'worksheetMixedBatch' });
      expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
      expect(boxes.getLabelViewModels).not.toHaveBeenCalled();

      // An explicit layout is the caller's choice; the renderer judges whether the worksheet fits it.
      const layout = { kind: 'one-per-page', pageSize: { width: 8.5, height: 11, unit: 'in' } };
      expect(await printLabels(s.deps, s.caller, { labels, layout })).toMatchObject({ ok: true });
    });

    it('the 422 carries the refusal code the renderer reported', async () => {
      const s = setup([A]);
      s.renderPdf.mockRejectedValueOnce(new Error('designed for 62.0 x 80.0 mm'));
      s.deps.describeClientError = (e) => ({ message: (e as Error).message, code: 'template-size-mismatch' });
      expect(await printLabels(s.deps, s.caller, {
        labelClass: 'ticket-work-tag', labels: L([A]), layout: { kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } },
      })).toEqual({ ok: false, status: 422, message: 'designed for 62.0 x 80.0 mm', code: 'template-size-mismatch' });
    });
  });

  describe('mixed items (C6 bulk print)', () => {
    const boxVm = (id: string): LabelViewModel => ({
      labelClass: 'staging-container', entityType: 'staging_container', recordId: id,
      url: `https://x.test/msp/projects/${C}/staging?containerId=${id}`, identifier: `PRJ-1-B0${id.slice(0, 1)}`,
      code128Value: `PRJ-1-B0${id.slice(0, 1)}`, title: null, clientName: null, detail: null,
      secondaryIdentifier: null, serialSuffix: null, sequence: { n: 1, total: 2 },
    });
    const mixedSetup = (readableBoxes: string[], readableTickets: string[]) => {
      const s = setup(readableTickets);
      const boxes: LabelViewModelProvider = {
        entityType: 'staging_container', labelClass: 'staging-container',
        getLabelViewModels: vi.fn(async (_c, ids) => ids.map((i) => (readableBoxes.includes(i) ? boxVm(i) : null))),
      };
      s.deps.providers['staging-container'] = boxes;
      (s.deps.resolveTemplate as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, cls: string) => ({
        ok: true as const, templateCode: `standard-${cls}`,
      }));
      return { ...s, boxes };
    };

    it('keeps request order across classes, one provider call per class, each with its own template', async () => {
      const s = mixedSetup([A, B], [C]);
      const r = await printLabels(s.deps, s.caller, {
        labels: [
          { labelClass: 'staging-container', recordId: A },
          { labelClass: 'ticket-work-tag', recordId: C },
          { labelClass: 'staging-container', recordId: B },
        ],
      });
      expect(r).toMatchObject({ ok: true, skipped: 0 });
      expect(s.boxes.getLabelViewModels).toHaveBeenCalledTimes(1);
      expect((s.boxes.getLabelViewModels as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual([A, B]);
      const items = (s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel; templateCode: string }>;
      expect(items.map((i) => [i.viewModel.recordId, i.templateCode])).toEqual([
        [A, 'standard-staging-container'],
        [C, 'standard-ticket-work-tag'],
        [B, 'standard-staging-container'],
      ]);
    });

    it('skips and counts unreadable records; nothing readable is the uniform 404', async () => {
      const s = mixedSetup([A], []);
      const partial = await printLabels(s.deps, s.caller, {
        labels: [{ labelClass: 'staging-container', recordId: A }, { labelClass: 'ticket-work-tag', recordId: B }],
      });
      expect(partial).toMatchObject({ ok: true, skipped: 1 });
      const none = await printLabels(s.deps, s.caller, { labels: [{ labelClass: 'staging-container', recordId: B }] });
      expect(none).toEqual({ ok: false, status: 404, message: 'Not found.' });
    });

    it('validates labels and the shared cap, and refuses template/overrides on a mixed request before any data read', async () => {
      const s = mixedSetup([A], [A]);
      const mix = [{ labelClass: 'staging-container', recordId: A }, { labelClass: 'ticket-work-tag', recordId: A }];
      for (const body of [
        { labels: [] },
        { labels: Array(201).fill({ labelClass: 'staging-container', recordId: A }) },
        { labels: [{ labelClass: 'nope', recordId: A }] },
        { labels: [{ labelClass: 'staging-container', recordId: 'x' }] },
        { labels: mix, templateId: 'standard-staging-container' },
        { labels: mix, overrides: { title: 'x' } },
      ]) {
        expect(await printLabels(s.deps, s.caller, body)).toMatchObject({ ok: false, status: 400 });
      }
      expect(s.boxes.getLabelViewModels).not.toHaveBeenCalled();
      expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
    });

    it('a subject class wins over the request default; the default fills subjects without one', async () => {
      const s = mixedSetup([A], [C]);
      const r = await printLabels(s.deps, s.caller, {
        labelClass: 'ticket-work-tag',
        labels: [{ recordId: C }, { labelClass: 'staging-container', recordId: A }],
      });
      expect(r).toMatchObject({ ok: true, skipped: 0 });
      const items = (s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>;
      expect(items.map((i) => i.viewModel.recordId)).toEqual([C, A]);
    });

    it('a mixed request counts skips per subject', async () => {
      const s = mixedSetup([A], [C]);
      const r = await printLabels(s.deps, s.caller, {
        labels: [
          { labelClass: 'staging-container', recordId: A },
          { labelClass: 'ticket-work-tag', recordId: B },
          { labelClass: 'ticket-work-tag', recordId: B },
          { labelClass: 'ticket-work-tag', recordId: C },
        ],
      });
      expect(r).toMatchObject({ ok: true, skipped: 2 });
    });

    it('a subject with no class and no request default is a 400', async () => {
      const s = mixedSetup([A], [A]);
      expect(await printLabels(s.deps, s.caller, { labels: [{ recordId: A }] })).toMatchObject({ ok: false, status: 400 });
      expect(await printLabels(s.deps, s.caller, { labels: [{ labelClass: 'ticket-work-tag', recordId: A }, { recordId: B }] })).toMatchObject({ ok: false, status: 400 });
      expect(s.provider.getLabelViewModels).not.toHaveBeenCalled();
    });

    it('a mixed batch is all-or-nothing on render failure', async () => {
      const s = mixedSetup([A], [C]);
      s.renderPdf.mockRejectedValueOnce(new Error('1 of 2 labels cannot be printed'));
      s.deps.describeClientError = (e) => ({ message: (e as Error).message });
      expect(await printLabels(s.deps, s.caller, {
        labels: [{ labelClass: 'staging-container', recordId: A }, { labelClass: 'ticket-work-tag', recordId: C }],
      })).toEqual({ ok: false, status: 422, message: '1 of 2 labels cannot be printed' });
    });
  });
});

describe('printLabels: product labels', () => {
  const LOC = '55555555-5555-4555-8555-555555555555';
  const SO = '66666666-6666-4666-8666-666666666666';
  const TR = '77777777-7777-4777-8777-777777777777';
  const items = (s: ReturnType<typeof setup>) =>
    ((s.renderPdf.mock.calls[0] as unknown[])[1] as Array<{ viewModel: LabelViewModel }>).map((i) => i.viewModel);

  it('merges the resolved storage location and For line into each product label, in request order', async () => {
    const s = setup([A, B]);
    const result = await printLabels(s.deps, s.caller, {
      labelClass: 'product-identity',
      labels: [{ recordId: B, locationId: LOC }, { recordId: A }, { recordId: B, locationId: LOC }],
      productContext: { salesOrderId: SO },
    });
    expect(result.ok).toBe(true);
    expect(items(s).map((vm) => [vm.recordId, vm.product?.storageLocation])).toEqual([
      [B, 'Location 5555'],
      [A, 'Default warehouse'],
      [B, 'Location 5555'],
    ]);
    expect(items(s).every((vm) => vm.product?.forLine === 'Emerald City Dental')).toBe(true);
    // The context dep sees exactly the product subjects, in order, with their own locations.
    expect(s.getProductLabelParts.mock.calls[0][1]).toEqual([
      { recordId: B, locationId: LOC }, { recordId: A }, { recordId: B, locationId: LOC },
    ]);
    expect(s.getProductLabelParts.mock.calls[0][2]).toEqual({ salesOrderId: SO });
  });

  it('a quantity is repeated subjects: each one is its own label, order preserved', async () => {
    const s = setup([A, B]);
    await printLabels(s.deps, s.caller, {
      labelClass: 'product-identity',
      labels: [{ recordId: A }, { recordId: A }, { recordId: A }, { recordId: B }],
    });
    expect(items(s).map((vm) => vm.recordId)).toEqual([A, A, A, B]);
    // One provider read per distinct record, however many labels it prints.
    expect((s.productProvider.getLabelViewModels as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual([A, B]);
  });

  it('drops locationId on any other class instead of refusing it', async () => {
    const s = setup([A]);
    const result = await printLabels(s.deps, s.caller, {
      labelClass: 'ticket-work-tag',
      labels: [{ recordId: A, locationId: LOC }],
    });
    expect(result.ok).toBe(true);
    expect(s.getProductLabelParts).not.toHaveBeenCalled();
  });

  it('refuses a productContext that is not a product-only batch, names both origins, or is malformed', async () => {
    const s = setup([A]);
    const refusals = await Promise.all([
      printLabels(s.deps, s.caller, { labelClass: 'ticket-work-tag', labels: L([A]), productContext: { salesOrderId: SO } }),
      printLabels(s.deps, s.caller, {
        labels: [{ labelClass: 'product-identity', recordId: A }, { labelClass: 'ticket-work-tag', recordId: A }],
        productContext: { salesOrderId: SO },
      }),
      printLabels(s.deps, s.caller, { labelClass: 'product-identity', labels: L([A]), productContext: { salesOrderId: SO, transferId: TR } }),
      printLabels(s.deps, s.caller, { labelClass: 'product-identity', labels: L([A]), productContext: { salesOrderId: 'not-a-uuid' } }),
      printLabels(s.deps, s.caller, { labelClass: 'product-identity', labels: L([A]), productContext: [] }),
    ]);
    expect(refusals.map((r) => (r.ok ? null : r.status))).toEqual([400, 400, 400, 400, 400]);
    expect(s.renderPdf).not.toHaveBeenCalled();
  });

  it('refuses a malformed locationId on a product label', async () => {
    const s = setup([A]);
    const result = await printLabels(s.deps, s.caller, {
      labelClass: 'product-identity',
      labels: [{ recordId: A, locationId: 'shelf-b3' }],
    });
    expect(result).toMatchObject({ ok: false, status: 400 });
  });

  it('accepts a product batch with no context at all', async () => {
    const s = setup([A]);
    const result = await printLabels(s.deps, s.caller, { labelClass: 'product-identity', labels: L([A]) });
    expect(result.ok).toBe(true);
    expect(s.getProductLabelParts.mock.calls[0][2]).toEqual({});
  });
});
