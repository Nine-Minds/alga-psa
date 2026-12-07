'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  INVOICE_PAPER_PRESET_IDS,
  INVOICE_PAPER_PRESET_REGISTRY,
  MAX_LABELS_PER_REQUEST,
  customPageSizeToMm,
  type LabelClass,
  type LabelPrintErrorCode,
  type LabelPrintFailure,
} from '@alga-psa/types';
import { Dialog, DialogContent } from '../Dialog';
import { Button } from '../Button';
import { Input } from '../Input';
import { Checkbox } from '../Checkbox';
import CustomSelect from '../CustomSelect';
import { Alert, AlertDescription } from '../Alert';
import { useFormatters, useTranslation } from '../../lib/i18n/client';
import {
  DEFAULT_LABEL_LAYOUT_PRESET,
  LABEL_LAYOUT_PRESETS,
  LABEL_LAYOUT_STORAGE_KEY,
  isLabelLayoutPresetId,
  type LabelLayoutPresetId,
} from './labelLayoutPresets';
import {
  useLabelPrint,
  LABEL_TEMPLATE_SIZE_MISMATCH,
  type LabelPrintOutcome,
  type LabelTemplateList,
  type LabelSubject,
  type LinkedAssetChoice,
} from './useLabelPrint';

const MAX_OVERRIDE_LENGTH = 120;
const NO_LINKED_ASSET = '__none__';
const TEMPLATE_PREFERRED_PRESET: LabelLayoutPresetId = 'template-preferred';
/** Most labels anyone prints for one record in one go; the job is then batched to the request cap. */
const MAX_LABEL_QUANTITY = 999;
/**
 * Above this many labels the job is confirmed before it runs: selecting every product with on-hand
 * quantities prefilled can reach thousands of labels, i.e. one PDF and one print dialog per batch.
 */
const CONFIRM_LABELS_ABOVE = MAX_LABELS_PER_REQUEST * 5;
/** Asset labels are stuck on a device and its box, so two is the useful default. */
const DEFAULT_ASSET_COPIES = 2;

/**
 * Expand physical labels into stable adjacent groups: A,A,B,B,B. `countFor` is asked once per subject, so
 * one count for everything (asset copies) and a count per record (product quantities) are the same
 * mechanism. Request order is preserved and a record's copies always stay together.
 */
export function expandLabelCopies<T>(subjects: readonly T[], countFor: (subject: T, index: number) => number): T[] {
  return subjects.flatMap((subject, index) => {
    const count = Math.max(1, Math.min(MAX_LABEL_QUANTITY, Math.trunc(countFor(subject, index)) || 1));
    return Array.from({ length: count }, () => subject);
  });
}

/**
 * Split an expanded job into consecutive requests of at most `max` labels. Requests are never split
 * server-side, so a job larger than the cap prints as several PDFs in order. A record's copies stay in one
 * request unless that record alone exceeds the cap, which only a split can print.
 */
export function chunkLabelBatches<T extends { recordId: string }>(labels: readonly T[], max: number): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let at = 0;
  while (at < labels.length) {
    let end = at;
    while (end < labels.length && labels[end].recordId === labels[at].recordId) end += 1;
    const run = labels.slice(at, end);
    if (run.length > max) {
      if (current.length > 0) batches.push(current);
      current = [];
      for (let from = 0; from < run.length; from += max) batches.push(run.slice(from, from + max));
    } else if (current.length + run.length > max) {
      batches.push(current);
      current = [...run];
    } else {
      current.push(...run);
    }
    at = end;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export interface LabelPrintDialogProps {
  isOpen: boolean;
  onClose: () => void;
  labelClass: LabelClass;
  ids: string[];
  /** Single-ticket extras: prefill for the editable Item / Reason fields. */
  defaultTitle?: string;
  defaultDetail?: string;
  idPrefix?: string;
  /**
   * Product labels: how many labels each record starts at — stock on hand on the Stock screen, the
   * received quantity at receiving. Missing records start at the same-for-all count.
   */
  defaultQuantities?: Record<string, number>;
  /** Product labels: what to call each record in the quantity list. Falls back to the record id. */
  recordLabels?: Record<string, string>;
  /** Product labels: the stock location the printed pieces sit at (the receive / filter location). */
  locationId?: string;
  /** Product labels: where the print comes from, so the optional "For" line can name it. */
  productContext?: { salesOrderId?: string; transferId?: string };
}

/**
 * The label subjects for a ticket work tag: batch -> one per held item (custody !== null), in choice order;
 * otherwise one subject carrying the current pick, if any.
 */
export function buildLabelSubjects(
  ticketId: string,
  choices: ReadonlyArray<LinkedAssetChoice>,
  pickedAssetId: string,
  batch: boolean
): LabelSubject[] {
  if (batch) {
    return choices.filter((c) => c.custody).map((c) => ({ recordId: ticketId, linkedAssetId: c.assetId }));
  }
  return [{ recordId: ticketId, ...(pickedAssetId !== NO_LINKED_ASSET ? { linkedAssetId: pickedAssetId } : {}) }];
}

function readStoredPreset(): LabelLayoutPresetId {
  try {
    const stored = window.localStorage.getItem(LABEL_LAYOUT_STORAGE_KEY);
    if (isLabelLayoutPresetId(stored)) return stored;
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_LABEL_LAYOUT_PRESET;
}

export function LabelPrintDialog({
  isOpen,
  onClose,
  labelClass,
  ids,
  defaultTitle = '',
  defaultDetail = '',
  idPrefix = 'label-print',
  defaultQuantities,
  recordLabels,
  locationId,
  productContext,
}: LabelPrintDialogProps) {
  const { t } = useTranslation('common');
  const { formatNumber } = useFormatters();
  const { print, loadTemplates, loadLinkedAssets, isPrinting } = useLabelPrint();

  const isSingleTicket = labelClass === 'ticket-work-tag' && ids.length === 1;

  const [templates, setTemplates] = useState<LabelTemplateList | null>(null);
  const [templateId, setTemplateId] = useState<string>('');
  const [preset, setPreset] = useState<LabelLayoutPresetId>(DEFAULT_LABEL_LAYOUT_PRESET);
  const [title, setTitle] = useState(defaultTitle);
  const [detail, setDetail] = useState(defaultDetail);
  const [linkedAssets, setLinkedAssets] = useState<LinkedAssetChoice[]>([]);
  const [linkedAssetId, setLinkedAssetId] = useState<string>(NO_LINKED_ASSET);
  const [batch, setBatch] = useState(false);
  const [outcome, setOutcome] = useState<LabelPrintOutcome | null>(null);
  // One PDF per batch. Only the first is opened for the user (a browser drops the later `window.open`
  // calls of one gesture), so every batch is also offered as a link here.
  const [batchUrls, setBatchUrls] = useState<string[]>([]);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  // A batched job leaves `isPrinting` false between its requests, so the button is briefly live again:
  // this keeps a second click from starting the same job a second time and printing it twice.
  const runningRef = useRef(false);
  // One quantity mechanism for every physical label: a count for everything, optionally overridden per
  // record. Asset labels expose only the same-for-all count ("copies per asset").
  const isProduct = labelClass === 'product-identity';
  const hasQuantity = isProduct || labelClass === 'asset-identity';
  const [quantityForAll, setQuantityForAll] = useState(DEFAULT_ASSET_COPIES);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const clampQuantity = (value: number) => Math.max(1, Math.min(MAX_LABEL_QUANTITY, Math.trunc(value) || 1));
  const quantityOf = useCallback(
    (recordId: string) => clampQuantity(quantities[recordId] ?? quantityForAll),
    [quantities, quantityForAll]
  );
  const [confirmedLargeJob, setConfirmedLargeJob] = useState(false);
  const labelCount = hasQuantity ? ids.reduce((total, id) => total + quantityOf(id), 0) : ids.length;
  // Only product jobs are batched; every other class keeps the hard cap it had.
  const batchCount = Math.ceil(labelCount / MAX_LABELS_PER_REQUEST);
  const tooMany = !isProduct && labelCount > MAX_LABELS_PER_REQUEST;
  // A job this size is a roll of labels and a print dialog per batch, so it is confirmed first.
  const needsConfirm = isProduct && labelCount > CONFIRM_LABELS_ABOVE && !confirmedLargeJob;

  useEffect(() => {
    if (!isOpen) return;
    setOutcome(null);
    setBatchUrls([]);
    setExcluded(new Set());
    setTitle(defaultTitle);
    setDetail(defaultDetail);
    setLinkedAssetId(NO_LINKED_ASSET);
    setBatch(false);
    setQuantityForAll(isProduct ? 1 : DEFAULT_ASSET_COPIES);
    setQuantities(isProduct ? { ...(defaultQuantities ?? {}) } : {});
    setConfirmedLargeJob(false);
    setPreset(readStoredPreset());
    let cancelled = false;
    void loadTemplates(labelClass).then((list) => {
      if (cancelled) return;
      setTemplates(list);
      setTemplateId(list?.defaultTemplateId ?? list?.templates[0]?.id ?? '');
    });
    if (isSingleTicket) {
      void loadLinkedAssets(ids[0]).then((assets) => {
        if (!cancelled) setLinkedAssets(assets);
      });
    } else {
      setLinkedAssets([]);
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, labelClass, isSingleTicket, ids.join(','), defaultTitle, defaultDetail, JSON.stringify(defaultQuantities ?? null)]);

  const onPresetChange = (value: string) => {
    if (!isLabelLayoutPresetId(value)) return;
    setPreset(value);
    try {
      window.localStorage.setItem(LABEL_LAYOUT_STORAGE_KEY, value);
    } catch {
      /* storage unavailable */
    }
  };

  const presetOptions = useMemo(
    () =>
      (Object.keys(LABEL_LAYOUT_PRESETS) as LabelLayoutPresetId[]).map((id) => ({
        value: id,
        label: t(`labels.layout.${id}`, { defaultValue: LABEL_LAYOUT_PRESETS[id].defaultLabel }),
      })),
    [t]
  );

  // Template names are names, not interface text: standard templates show the name they carry,
  // the same as every other document type.
  const templateOptions = (templates?.templates ?? []).map((tpl) => ({
    value: tpl.id,
    label: tpl.name,
  }));

  // Human-readable page size for a template or layout preset, used by the paper-mismatch warning.
  const formatPaper = (size?: { width: number; height: number } | null): string | null => {
    if (!size) return null;
    const preset = INVOICE_PAPER_PRESET_IDS.map((id) => INVOICE_PAPER_PRESET_REGISTRY[id]).find(
      (candidate) => Math.abs(size.width - candidate.widthMm) < 1 && Math.abs(size.height - candidate.heightMm) < 1
    );
    if (preset) return t(`labels.paper.${preset.id.toLowerCase()}`, { defaultValue: preset.label });
    return t('labels.paper.custom', {
      defaultValue: '{{width}} × {{height}} mm',
      width: formatNumber(Math.round(size.width)),
      height: formatNumber(Math.round(size.height)),
    });
  };
  const mmFromLayout = (layout: unknown): { width: number; height: number } | null => {
    if (!layout || typeof layout !== 'object') return null;
    const l = layout as {
      kind?: string;
      pageSize?: { width: number; height: number; unit: string };
      labelWidth?: number;
      labelHeight?: number;
      unit?: string;
    };
    const source = l.kind === 'grid' ? { width: l.labelWidth, height: l.labelHeight, unit: l.unit } : l.pageSize;
    if (!source || typeof source.width !== 'number' || typeof source.height !== 'number') return null;
    if (source.unit !== 'in' && source.unit !== 'mm') return null;
    const { widthMm, heightMm } = customPageSizeToMm({ width: source.width, height: source.height, unit: source.unit });
    return { width: widthMm, height: heightMm };
  };
  // The chosen layout gives the template a slot that is not the size it was designed for. Two shapes,
  // both worth a word before the print:
  //  - `tooBig`: the design does not fit the slot (an A4 worksheet sent through the Letter layout). The
  //    server refuses this outright with a paper-size error.
  //  - otherwise the design is SMALLER than the slot (a 2.125 x 1 in product label through the 4 x 2 in
  //    grid). Nothing refuses it — it prints at the slot's origin, lining up with no label on the stock —
  //    so on die-cut stock the dialog is the only thing that can say so.
  const paperMismatch = (() => {
    if (preset === 'template-preferred') return null;
    const resolvedTemplateId = templateId || templates?.defaultTemplateId || templates?.templates[0]?.id;
    const tpl = (templates?.templates ?? []).find((candidate) => candidate.id === resolvedTemplateId);
    const templatePaper = tpl?.paperSizeMm ?? null;
    const layoutPaper = mmFromLayout(LABEL_LAYOUT_PRESETS[preset].layout);
    if (!templatePaper || !layoutPaper) return null;
    const same = Math.abs(templatePaper.width - layoutPaper.width) < 1 && Math.abs(templatePaper.height - layoutPaper.height) < 1;
    if (same) return null;
    const tooBig = templatePaper.width > layoutPaper.width + 1 || templatePaper.height > layoutPaper.height + 1;
    if (!tooBig && !LABEL_LAYOUT_PRESETS[preset].labelStock) return null;
    return { template: formatPaper(templatePaper), layout: formatPaper(layoutPaper), tooBig };
  })();

  const run = useCallback(
    async (skipRecordIds: Set<string>, overrideTemplateCode?: string, layoutPreset: LabelLayoutPresetId = preset) => {
      const selectedLabels: LabelSubject[] = isSingleTicket
        ? buildLabelSubjects(ids[0], linkedAssets, linkedAssetId, batch)
        : ids
            .filter((id) => !skipRecordIds.has(id))
            .map((recordId) => ({ recordId, ...(isProduct && locationId ? { locationId } : {}) }));
      const labels: LabelSubject[] = hasQuantity
        ? expandLabelCopies(selectedLabels, (subject) => quantityOf(subject.recordId)).map((subject) => ({ ...subject }))
        : selectedLabels;
      if (labels.length === 0) return;
      if (runningRef.current) return;
      runningRef.current = true;
      const layout = LABEL_LAYOUT_PRESETS[layoutPreset].layout;
      // A request is never split server-side, so a job over the cap prints as consecutive batches in order.
      const batches = isProduct ? chunkLabelBatches(labels, MAX_LABELS_PER_REQUEST) : [labels];
      let printed = 0;
      let skipped = 0;
      let last: LabelPrintOutcome | null = null;
      const urls: string[] = [];
      try {
        for (const slice of batches) {
          last = await print(
            {
              labelClass,
              labels: slice,
              templateId: overrideTemplateCode ?? (templateId || undefined),
              // No layout = print at the template's own size.
              ...(layout ? { layout } : {}),
              ...(isProduct && productContext && (productContext.salesOrderId || productContext.transferId)
                ? { productContext }
                : {}),
              ...(isSingleTicket
                ? {
                    overrides: {
                      ...(title !== defaultTitle ? { title } : {}),
                      ...(detail !== defaultDetail ? { detail } : {}),
                    },
                  }
                : {}),
            },
            // Only the first batch is opened: a browser ignores the later `window.open` calls of one
            // gesture, which would lose those PDFs while the job still reported success.
            { openPdf: urls.length === 0 }
          );
          // All-or-nothing per request: stop at the first refusal and report what did print.
          if (last.status !== 'printed') break;
          printed += last.printed;
          skipped += last.skipped;
          urls.push(last.blobUrl);
        }
      } finally {
        runningRef.current = false;
      }
      setBatchUrls(urls);
      setOutcome(last && last.status === 'printed' ? { ...last, printed, skipped } : last);
    },
    [ids, print, labelClass, templateId, preset, isSingleTicket, title, detail, defaultTitle, defaultDetail, linkedAssetId, linkedAssets, batch, quantityOf, hasQuantity, isProduct, locationId, productContext]
  );

  const heldAssets = linkedAssets.filter((a) => a.custody);
  const pickedAsset = linkedAssetId !== NO_LINKED_ASSET ? linkedAssets.find((a) => a.assetId === linkedAssetId) : undefined;
  // What the tag will show, in plain language. Null = nothing worth saying (no custody on the tag).
  let preview: string | null = null;
  if (isSingleTicket) {
    if (batch && heldAssets.length > 1) {
      preview = t('labels.dialog.previewBatch', {
        defaultValue: 'Print {{count}} tags, one per held item.',
        count: heldAssets.length,
      });
    } else if (pickedAsset) {
      preview = pickedAsset.custody
        ? t('labels.dialog.previewPicked', { defaultValue: "The tag will show this item's location and next action." })
        : t('labels.dialog.previewPickedNotHeld', { defaultValue: 'This item is not held, so the tag shows no location.' });
    } else if (heldAssets.length > 1) {
      preview = t('labels.dialog.previewSummary', { defaultValue: '{{count}} items held.', count: heldAssets.length });
    } else if (heldAssets.length === 1) {
      const location = heldAssets[0].custody?.custodyLocation;
      preview = location
        ? t('labels.dialog.previewSingle', { defaultValue: 'The tag will show {{location}}.', location })
        : t('labels.dialog.previewSingleNoLocation', { defaultValue: "The tag will show this item's next action." });
    }
  }

  const failures: LabelPrintFailure[] = outcome?.status === 'failed' ? outcome.failures : [];
  // Skipping is only useful when something is left to print. A single ticket's tags all share one
  // record, and a batch where every remaining record failed would otherwise reprint nothing at all.
  const failedRecordIds = new Set(failures.map((f) => f.recordId));
  const canSkipFailures =
    !isSingleTicket && ids.some((id) => !excluded.has(id) && !failedRecordIds.has(id));
  // The chosen layout is smaller than the template's own label size: point at the preset that fits.
  const sizeMismatch =
    outcome?.status === 'failed' &&
    outcome.code === LABEL_TEMPLATE_SIZE_MISMATCH &&
    preset !== TEMPLATE_PREFERRED_PRESET;

  const localizedWorksheetError = (code?: LabelPrintErrorCode): string | null => {
    if (code === 'worksheetPageSize') {
      return t('labels.dialog.worksheetPageSizeError', {
        defaultValue: 'The worksheet does not fit the selected print layout. Use "Match template size" or a layout on the same paper as the template.',
      });
    }
    if (code === 'worksheetMixedBatch') {
      return t('labels.dialog.worksheetMixedBatchError', {
        defaultValue: 'Customer worksheets cannot be printed together with other labels. Print them separately.',
      });
    }
    if (code === 'worksheetTextOverflow') {
      return t('labels.dialog.worksheetTextOverflowError', {
        defaultValue: 'This worksheet contains text that will not fit. Adjust the layout or shorten the content before printing.',
      });
    }
    return null;
  };

  const skipFailures = () => {
    const next = new Set(excluded);
    failures.forEach((f) => next.add(f.recordId));
    setExcluded(next);
    void run(next);
  };

  const matchTemplateSize = () => {
    onPresetChange(TEMPLATE_PREFERRED_PRESET);
    void run(excluded, undefined, TEMPLATE_PREFERRED_PRESET);
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      id={`${idPrefix}-dialog`}
      title={
        isProduct
          ? t('labels.dialog.productTitle', { defaultValue: 'Print product labels' })
          : labelClass === 'asset-identity'
            ? t('labels.dialog.assetTitle', { defaultValue: 'Print asset labels' })
            : t('labels.dialog.ticketTitle', { defaultValue: 'Print work tags' })
      }
      footer={
        <div className="flex justify-end gap-2">
          <Button id={`${idPrefix}-cancel-button`} variant="outline" onClick={onClose}>
            {t('actions.close', { defaultValue: 'Close' })}
          </Button>
          <Button
            id={`${idPrefix}-submit-button`}
            disabled={isPrinting || tooMany || needsConfirm || ids.length === 0}
            onClick={() => void run(excluded)}
          >
            {isPrinting
              ? t('labels.dialog.printing', { defaultValue: 'Preparing…' })
              : t('labels.dialog.print', { defaultValue: 'Print' })}
          </Button>
        </div>
      }
    >
      <DialogContent>
        <div className="space-y-4">
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {t('labels.dialog.count', { defaultValue: '{{count}} selected', count: ids.length })}
          </p>

          {hasQuantity && (
            <div>
              <label htmlFor={`${idPrefix}-copies-per-asset`} className="mb-1 block text-sm font-medium">
                {isProduct
                  ? t('labels.dialog.quantityPerProduct', { defaultValue: 'Labels per product' })
                  : t('labels.dialog.copiesPerAsset', { defaultValue: 'Copies per asset' })}
              </label>
              <Input
                id={`${idPrefix}-copies-per-asset`}
                type="number"
                min={1}
                max={isProduct ? MAX_LABEL_QUANTITY : 10}
                value={quantityForAll}
                onChange={(event) => {
                  const next = isProduct
                    ? clampQuantity(Number(event.target.value))
                    : Math.max(1, Math.min(10, Number(event.target.value) || 1));
                  setQuantityForAll(next);
                  // The same-for-all count replaces every per-row override, so it always means what it says.
                  if (isProduct) setQuantities({});
                }}
              />
              <p className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
                {isProduct
                  ? t('labels.dialog.adjacentQuantities', { defaultValue: 'Labels print together for each product.' })
                  : t('labels.dialog.adjacentCopies', { defaultValue: 'Copies print together for each asset.' })}
              </p>
            </div>
          )}

          {isProduct && ids.length > 0 && (
            <div>
              <p className="mb-1 text-sm font-medium">
                {t('labels.dialog.quantityPerRow', { defaultValue: 'Or set a quantity per product' })}
              </p>
              <div id={`${idPrefix}-quantities`} className="max-h-48 space-y-2 overflow-y-auto pr-1">
                {ids.map((recordId) => (
                  <div key={recordId} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm">{recordLabels?.[recordId] ?? recordId}</span>
                    <div className="w-24">
                      <Input
                        id={`${idPrefix}-quantity-${recordId}`}
                        type="number"
                        min={1}
                        max={MAX_LABEL_QUANTITY}
                        value={quantityOf(recordId)}
                        onChange={(event) =>
                          setQuantities((current) => ({ ...current, [recordId]: clampQuantity(Number(event.target.value)) }))
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {isProduct && batchCount > 1 && (
            <Alert variant="warning">
              <AlertDescription>
                <span id={`${idPrefix}-batches`}>
                  {t('labels.dialog.batches', {
                    defaultValue:
                      '{{total}} labels print as {{batches}} batches of at most {{max}}, one PDF each, in order.',
                    total: labelCount,
                    batches: batchCount,
                    max: MAX_LABELS_PER_REQUEST,
                  })}
                </span>
                {labelCount > CONFIRM_LABELS_ABOVE && (
                  <div className="mt-2">
                    <Checkbox
                      id={`${idPrefix}-confirm-large-job`}
                      label={t('labels.dialog.confirmLargeJob', {
                        defaultValue: 'Yes, print all {{total}} labels',
                        total: labelCount,
                      })}
                      checked={confirmedLargeJob}
                      onChange={(event) => setConfirmedLargeJob(event.target.checked)}
                    />
                  </div>
                )}
              </AlertDescription>
            </Alert>
          )}

          {tooMany && (
            <Alert variant="warning">
              <AlertDescription>
                {t('labels.dialog.tooMany', {
                  defaultValue: 'You can print at most {{max}} labels at a time.',
                  max: MAX_LABELS_PER_REQUEST,
                })}
              </AlertDescription>
            </Alert>
          )}

          {templateOptions.length > 0 && (
            <div>
              <label className="mb-1 block text-sm font-medium">
                {t('labels.dialog.template', { defaultValue: 'Template' })}
              </label>
              <CustomSelect
                id={`${idPrefix}-template-select`}
                options={templateOptions}
                value={templateId}
                onValueChange={setTemplateId}
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-sm font-medium">
              {t('labels.dialog.layout', { defaultValue: 'Layout' })}
            </label>
            <CustomSelect
              id={`${idPrefix}-layout-select`}
              options={presetOptions}
              value={preset}
              onValueChange={onPresetChange}
            />
          </div>

          {/* A worksheet template declares a full-sheet page; a different paper cannot hold it, so say
              so before the print fails with "does not fit on the label". A template designed for a
              smaller label than the stock's own prints without complaint, so it is said here instead. */}
          {paperMismatch && (
            <Alert variant="warning">
              <AlertDescription>
                <span id={`${idPrefix}-paper-mismatch`}>
                  {paperMismatch.tooBig
                    ? t('labels.dialog.paperMismatchWarning', {
                        defaultValue:
                          'This template is designed for {{template}} paper, but the selected layout prints on {{layout}}. Choose "Match template size" or the matching full-sheet layout, or the content will not fit.',
                        template: paperMismatch.template,
                        layout: paperMismatch.layout,
                      })
                    : t('labels.dialog.smallerThanLayoutWarning', {
                        defaultValue:
                          'This template is designed for {{template}} labels, but the selected layout prints {{layout}} labels. Each label would print in the corner of its slot and line up with no label stock. Choose "Match template size" to print at the template’s own size.',
                        template: paperMismatch.template,
                        layout: paperMismatch.layout,
                      })}
                </span>
              </AlertDescription>
            </Alert>
          )}

          {isSingleTicket && (
            <>
              <Input
                id={`${idPrefix}-item-input`}
                label={t('labels.dialog.item', { defaultValue: 'Item' })}
                value={title}
                maxLength={MAX_OVERRIDE_LENGTH}
                onChange={(e) => setTitle(e.target.value)}
              />
              <Input
                id={`${idPrefix}-reason-input`}
                label={t('labels.dialog.reason', { defaultValue: 'Reason' })}
                value={detail}
                maxLength={MAX_OVERRIDE_LENGTH}
                onChange={(e) => setDetail(e.target.value)}
              />
              {linkedAssets.length > 1 && (
                <div>
                  <label className="mb-1 block text-sm font-medium">
                    {t('labels.dialog.linkedAsset', { defaultValue: 'Linked asset' })}
                  </label>
                  <CustomSelect
                    id={`${idPrefix}-linked-asset-select`}
                    options={[
                      { value: NO_LINKED_ASSET, label: t('labels.dialog.noAsset', { defaultValue: 'No asset' }) },
                      ...linkedAssets.map((a) => ({
                        value: a.assetId,
                        label:
                          [[a.assetTag, a.name].filter(Boolean).join(' - ') || t('labels.dialog.unnamedAsset', { defaultValue: 'Unnamed asset' }), a.custody?.custodyLocation]
                            .filter(Boolean)
                            .join(' \u2014 '),
                      })),
                    ]}
                    value={linkedAssetId}
                    onValueChange={setLinkedAssetId}
                    disabled={batch}
                  />
                </div>
              )}
              {heldAssets.length > 1 && (
                <Checkbox
                  id={`${idPrefix}-batch-checkbox`}
                  label={t('labels.dialog.batch', {
                    defaultValue: 'One tag per held item ({{count}})',
                    count: heldAssets.length,
                  })}
                  checked={batch}
                  onChange={(e) => setBatch(e.target.checked)}
                />
              )}
              {preview && (
                <p id={`${idPrefix}-preview`} className="text-sm text-[rgb(var(--color-text-600))]">
                  {preview}
                </p>
              )}
            </>
          )}

          {outcome?.status === 'printed' && (
            <Alert variant="success">
              <AlertDescription>
                <div id={`${idPrefix}-result`}>
                  {t('labels.dialog.printed', {
                    defaultValue: 'Printed {{count}} labels.',
                    count: outcome.printed,
                  })}
                  {outcome.skipped > 0 && (
                    <>
                      {' '}
                      {t('labels.dialog.skipped', {
                        defaultValue: '{{count}} records were skipped because they could not be opened.',
                        count: outcome.skipped,
                      })}
                    </>
                  )}
                  {outcome.missingImages > 0 && (
                    <>
                      {' '}
                      {t('labels.dialog.missingImages', {
                        defaultValue: '{{count}} images in the ticket descriptions could not be included. They are marked on the worksheets.',
                        count: outcome.missingImages,
                      })}
                    </>
                  )}
                  {outcome.unavailableImages > 0 && (
                    <>
                      {' '}
                      {t('labels.dialog.unavailableImages', {
                        defaultValue: '{{count}} images in the ticket descriptions could not be read from storage. They are marked on the worksheets; try printing again later.',
                        count: outcome.unavailableImages,
                      })}
                    </>
                  )}
                  {/* One batch: the usual single PDF. Several batches are listed below instead. */}
                  {outcome.popupBlocked && batchUrls.length <= 1 && (
                    <>
                      {' '}
                      <a
                        id={`${idPrefix}-open-pdf-link`}
                        href={outcome.blobUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="underline"
                      >
                        {t('labels.dialog.openPdf', { defaultValue: 'Open PDF' })}
                      </a>
                    </>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}

          {/* A batched job is one PDF per batch. The browser only opens the first, so the rest are links
              the user clicks. Also shown for a single rendered batch when the job then failed: the
              success alert (and its "Open PDF") is gone then, so this is the only way back to that PDF. */}
          {(batchUrls.length > 1 || (batchUrls.length === 1 && outcome?.status !== 'printed')) && (
            <Alert variant="info">
              <AlertDescription>
                <div id={`${idPrefix}-batch-pdfs`} className="space-y-1">
                  {batchUrls.length > 1 && (
                    <p>
                      {t('labels.dialog.openEachBatch', {
                        defaultValue:
                          'Each batch is its own PDF and only the first opened by itself. Open the others to print them.',
                      })}
                    </p>
                  )}
                  <ul className="list-disc pl-5">
                    {batchUrls.map((url, index) => (
                      <li key={url}>
                        <a
                          id={`${idPrefix}-open-pdf-${index + 1}`}
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                        >
                          {batchUrls.length > 1
                            ? t('labels.dialog.openBatch', {
                                defaultValue: 'Open batch {{index}} of {{total}}',
                                index: index + 1,
                                total: batchUrls.length,
                              })
                            : t('labels.dialog.openPdf', { defaultValue: 'Open PDF' })}
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {outcome?.status === 'failed' && (
            <Alert variant="destructive">
              <AlertDescription>
                <div id={`${idPrefix}-error`} className="space-y-2">
                  <p>
                    {outcome.httpStatus === 404
                      ? t('labels.dialog.notFound', { defaultValue: 'These records could not be opened.' })
                      : localizedWorksheetError(outcome.errorCode) ||
                        (failures.some((failure) => failure.errorCode)
                         ? t('labels.dialog.failed', { defaultValue: 'The labels could not be printed.' })
                         : outcome.message) ||
                        t('labels.dialog.failed', { defaultValue: 'The labels could not be printed.' })}
                  </p>
                  {sizeMismatch && (
                    <p id={`${idPrefix}-size-mismatch`}>
                      {t('labels.dialog.sizeMismatch', {
                        defaultValue:
                          'This layout is smaller than the label this template is designed for. Print at the template’s own size instead.',
                      })}
                      <Button id={`${idPrefix}-match-template-size`} variant="link" size="sm" onClick={matchTemplateSize}>
                        {t(`labels.layout.${TEMPLATE_PREFERRED_PRESET}`, {
                          defaultValue: LABEL_LAYOUT_PRESETS[TEMPLATE_PREFERRED_PRESET].defaultLabel,
                        })}
                      </Button>
                    </p>
                  )}
                  {failures.length > 0 && (
                    <>
                      <ul className="list-disc pl-5">
                        {failures.map((f) => (
                          <li key={`${f.recordId}-${f.index}`}>
                            <span className="font-medium">{f.identifier}</span>: {localizedWorksheetError(f.errorCode) || f.message}
                            {f.suggestedTemplateCode && (
                              <Button
                                id={`${idPrefix}-use-${f.recordId}`}
                                variant="link"
                                size="sm"
                                onClick={() => void run(excluded, f.suggestedTemplateCode)}
                              >
                                {t('labels.dialog.useTemplate', {
                                  defaultValue: 'Use {{template}}',
                                  template: f.suggestedTemplateCode,
                                })}
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                      {canSkipFailures && (
                        <Button id={`${idPrefix}-skip-failures-button`} variant="outline" size="sm" onClick={skipFailures}>
                          {t('labels.dialog.skipFailures', { defaultValue: 'Skip these and print the rest' })}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default LabelPrintDialog;
