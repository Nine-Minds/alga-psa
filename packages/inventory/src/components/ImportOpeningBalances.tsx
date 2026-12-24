'use client';

import React, { useMemo, useRef, useState } from 'react';
import type { CsvFormat } from '@alga-psa/core/csvFile';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Switch } from '@alga-psa/ui/components/Switch';
import { PreviousRecordsImportButton, RecordsImportFooter, RecordsImportProgress } from '@alga-psa/ui/components/recordsImport/RecordsImportProgress';
import { useRecordsImport } from '@alga-psa/ui/components/recordsImport/useRecordsImport';
import { CsvFileFormatControls, CsvUnevenRowsNotice } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { useCsvFile } from '@alga-psa/ui/components/csvFile/useCsvFile';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import type { RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { toast } from 'react-hot-toast';
import {
  validateOpeningBalanceImport,
  type OpeningBalanceNotes,
  type OpeningBalancePreview,
} from '../actions';
import {
  DEFAULT_OPENING_BALANCE_BATCH_LABEL,
  MAX_OPENING_BALANCE_BATCH_LABEL_LENGTH,
  OPENING_BALANCE_RECORDS_IMPORT_FIELDS,
} from '../lib/recordsImport/fields';
import { inImportOrder, openingBalanceFileText, readOpeningBalanceRows, toImportFileRow } from '../lib/recordsImport/openingBalanceRows';

/**
 * CSV opening-balance import (Sam review P1 — the migration switch-blocker): stand up day-one stock from a spreadsheet
 * as REAL ledger receipts. Validate shows what the file would do. Import sends the good rows to a background import, which
 * adds a product to a location once per batch label and a serial number once ever.
 */

const TEMPLATE_CSV = [
  'sku,product,location,quantity,serial_number,mac_address,unit_cost',
  'CBL-HDMI21-6,,Main Warehouse,25,,,3.10',
  ',Samsung 990 PRO 1TB SSD,Main Warehouse,,S7XLNS0X123456,,88.00',
  'YLNK-T46U,,Dmitri Van,4,,805EC0AABBCC,155.00',
].join('\n');

/** A file can hold 100,000 rows, and a page cannot. */
const MAX_LISTED_UNEVEN_ROWS = 1000;

const isReturnedActionError = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

export function ImportOpeningBalances({
  onApplied,
  defaultCurrencyCode = 'USD',
}: {
  onApplied?: () => void | Promise<void>;
  defaultCurrencyCode?: string;
}) {
  const { t } = useTranslation('features/inventory');
  const { money } = useCurrencyFormat();
  const [open, setOpen] = useState(false);
  const csv = useCsvFile({ literalInnerQuotes: true });
  const { contents } = csv;
  const { csvText, ambiguous } = useMemo(
    () => (contents && contents.rows.length > 0 ? openingBalanceFileText(contents) : { csvText: '', ambiguous: [] }),
    [contents],
  );
  const [readError, setReadError] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [batchLabel, setBatchLabel] = useState(DEFAULT_OPENING_BALANCE_BATCH_LABEL);
  const [createSettings, setCreateSettings] = useState(true);
  const [preview, setPreview] = useState<OpeningBalancePreview | null>(null);
  const [skipInvalidRows, setSkipInvalidRows] = useState(false);
  const [validating, setValidating] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const run = useRecordsImport('opening_stock_balances', { isOpen: open, onFinished: () => void onApplied?.() });

  /** A stale preview must never authorize an import of new content. */
  const clearPreview = () => {
    setPreview(null);
    setSkipInvalidRows(false);
  };

  const reset = () => {
    csv.clear();
    setReadError(null);
    setFileName('');
    setBatchLabel(DEFAULT_OPENING_BALANCE_BATCH_LABEL);
    setCreateSettings(true);
    clearPreview();
    if (fileRef.current) fileRef.current.value = '';
  };

  const readFailed = () => t('import_.readFileFailed', "Couldn't read the file.");

  const pickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    clearPreview();
    csv.clear();
    setReadError(null);
    setFileName('');
    if (!file) return;
    try {
      await csv.open(file);
      setFileName(file.name);
    } catch (error) {
      setReadError(csv.errorText(error) ?? readFailed());
    }
  };

  const changeFormat = (format: Partial<CsvFormat>) => {
    try {
      csv.change(format);
      clearPreview();
      setReadError(null);
    } catch (error) {
      setReadError(csv.errorText(error) ?? readFailed());
    }
  };

  const downloadTemplate = () => {
    const url = URL.createObjectURL(new Blob([TEMPLATE_CSV], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'opening-balances-template.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const runValidate = async () => {
    if (!csvText.trim()) {
      toast.error(t('import_.chooseFileFirst', 'Choose a CSV file first.'));
      return;
    }
    setValidating(true);
    clearPreview();
    try {
      const result = await validateOpeningBalanceImport(csvText, { batchLabel, createMissingSettings: createSettings });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setPreview(result);
    } catch (e: any) {
      toast.error(e?.message || t('import_.validationFailed', 'Validation failed.'));
    } finally {
      setValidating(false);
    }
  };

  const unevenRows = contents?.unevenRows ?? [];
  const refusedCount = preview?.error_rows.length ?? 0;
  const invalidCount = refusedCount + unevenRows.length;
  /** Rows that are already in are sent too: the results then list them as skipped. */
  const importCount = preview ? preview.data_rows - (skipInvalidRows ? refusedCount : 0) : 0;
  const canImport = Boolean(preview) && !validating && importCount > 0 && (invalidCount === 0 || skipInvalidRows);

  const runImport = async () => {
    if (!preview || !canImport) return;
    const refused = new Set(preview.error_rows);
    const rows = inImportOrder(readOpeningBalanceRows(csvText).rows.filter((row) => !refused.has(row.rowNumber)));
    const started = await run.start(
      serializeRecordsImportFile(OPENING_BALANCE_RECORDS_IMPORT_FIELDS, rows.map(toImportFileRow), rows.map((row) => row.rowNumber)),
      fileName, 'skip', { batchLabel, createMissingSettings: createSettings },
    );
    // Back to the first step, which "Import another file" shows again. A refused start stays on the preview.
    if (started) reset();
  };

  const close = () => {
    if (!run.upload) setOpen(false);
  };

  const messageText = ({ key, text, params }: RecordsImportMessage) => (key ? t(key, { defaultValue: text, ...params }) : text);
  /** The check only sees a number it cannot read. Say why when the number had two meanings. */
  const rowErrorText = (row: number, message: RecordsImportMessage) => {
    const column = message.key?.endsWith('.quantityInvalid') ? 'quantity' : message.key?.endsWith('.costInvalid') ? 'unit_cost' : null;
    const found = column && ambiguous.find((value) => value.row === row && value.column === column);
    if (!found) return messageText(message);
    return csv.ambiguousText('number', column === 'quantity' ? t('import_.table.qty', 'Qty') : t('import_.table.unitCost', 'Unit cost'), found.value);
  };
  const noteList = ({ count, first }: OpeningBalanceNotes, textOf = (_row: number, message: RecordsImportMessage) => messageText(message)) => (
    <ul className="text-xs space-y-0.5">
      {first.map(({ row, message }, i) => (
        <li key={i}>
          {t('import_.rowPrefix', 'Row {{row}}: ', { row })}{textOf(row, message)}
        </li>
      ))}
      {count > first.length && <li>{t('import_.andMore', '…and {{count}} more', { count: count - first.length })}</li>}
    </ul>
  );

  const footer = run.shown ? <RecordsImportFooter idPrefix="opening-balances" run={run} onClose={close} /> : (
    <div className="flex justify-end gap-2">
      <Button id="import-cancel" variant="outline" onClick={close}>
        {t('common.cancel', 'Cancel')}
      </Button>
      <Button id="import-apply" onClick={runImport} disabled={!canImport}>
        {canImport
          ? t('import_.actions.importRows', 'Import {{count}} rows', { count: importCount })
          : t('import_.actions.import', 'Import')}
      </Button>
    </div>
  );

  return (
    <>
      <Button id="import-opening-button" variant="outline" onClick={() => { reset(); setOpen(true); }}>
        {t('import_.openButton', 'Import opening balances')}
      </Button>

      <Dialog
        isOpen={open}
        onClose={close}
        title={t('import_.dialogTitle', 'Import opening balances')}
        id="import-opening-dialog"
        className="max-w-3xl"
        footer={footer}
      >
        {run.shown && (
          <RecordsImportProgress
            idPrefix="opening-balances"
            run={run}
            name={{ label: t('import_.table.product', 'Product'), field: 'item' }}
            detail={{ label: t('import_.table.location', 'Location'), field: 'location' }}
            skippedHint={t('import_.skippedHelp', 'Stock that was already in was not added again. To add another batch of the same products, import it under a different batch label.')}
          />
        )}
        {!run.shown && <div className="space-y-4 p-1">
          {run.error && (
            <Alert variant="destructive" id="import-start-error"><AlertDescription>{run.error}</AlertDescription></Alert>
          )}
          <p className="text-sm text-muted-foreground">
            {t('import_.intro.text', 'Stand up day-one stock from a CSV. Every row lands as a real ledger receipt tagged with the batch label — rows with a serial number become individual units, rows without become bulk quantities.')}{' '}
            {t('import_.intro.repeat', 'A product at a location is added once per batch label, and a serial number once, so the same file can be imported again safely.')}{' '}
            <button id="import-template" type="button" className="text-primary-600 underline" onClick={downloadTemplate}>
              {t('import_.intro.downloadTemplate', 'Download the template')}
            </button>{' '}
            {t('import_.intro.forColumns', 'for the expected columns.')}
          </p>

          <div className="flex items-end gap-3 flex-wrap">
            <div>
              <label className="block text-sm font-medium mb-1" htmlFor="import-file-input">
                {t('import_.fields.csvFile', 'CSV file')}
              </label>
              <input
                id="import-file-input"
                ref={fileRef}
                type="file"
                accept=".csv,text/csv"
                onChange={pickFile}
                disabled={!run.ready || validating}
                className="block text-sm"
              />
            </div>
            <div className="w-56">
              <Input
                id="import-batch-label"
                label={t('import_.fields.batchLabel', 'Batch label')}
                value={batchLabel}
                maxLength={MAX_OPENING_BALANCE_BATCH_LABEL_LENGTH}
                disabled={validating}
                onChange={(e) => {
                  setBatchLabel(e.target.value);
                  clearPreview();
                }}
              />
            </div>
            <label className="flex items-center gap-2 text-sm pb-2" htmlFor="import-create-settings">
              <Checkbox
                id="import-create-settings"
                checked={createSettings}
                disabled={validating}
                onChange={() => {
                  setCreateSettings((v) => !v);
                  clearPreview();
                }}
              />
              {t('import_.fields.enableTracking', 'Enable stock tracking for products not yet tracked')}
            </label>
          </div>

          {readError && (
            <Alert variant="destructive" id="import-read-error"><AlertDescription>{readError}</AlertDescription></Alert>
          )}
          {contents && (
            <CsvFileFormatControls
              id="opening-balances"
              format={contents.format}
              detected={contents.detected}
              onChange={changeFormat}
              showDecimalMark
              sampleRows={contents.rows}
              disabled={validating}
            />
          )}
          {contents && !preview && (
            <CsvUnevenRowsNotice
              id="opening-balances"
              rows={contents.unevenRows}
              hasUsableRows={contents.rows.length > 0}
              textOf={csv.unevenRowText}
            />
          )}

          <div className="flex items-center gap-3">
            <Button id="import-validate" variant="outline" onClick={runValidate} disabled={validating || !csvText}>
              {validating ? t('import_.actions.validating', 'Validating…') : t('import_.actions.validate', 'Validate')}
            </Button>
            {fileName && <span className="text-xs text-muted-foreground">{fileName}</span>}
            <PreviousRecordsImportButton idPrefix="opening-balances" run={run} />
          </div>

          {preview && preview.file_errors.length > 0 && (
            <Alert variant="destructive" id="import-file-errors">
              <AlertDescription>
                <ul className="text-sm">{preview.file_errors.map((message, i) => <li key={i}>{messageText(message)}</li>)}</ul>
              </AlertDescription>
            </Alert>
          )}

          {preview && preview.file_errors.length === 0 && (
            <div className="space-y-3" id="import-preview">
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm rounded border bg-muted p-3">
                <span>
                  <span className="text-muted-foreground">{t('import_.summary.rows', 'Rows:')}</span> <b>{preview.data_rows + unevenRows.length}</b>
                </span>
                <span>
                  <span className="text-muted-foreground">{t('import_.summary.products', 'Products:')}</span> <b>{preview.summary.products}</b>
                </span>
                <span>
                  <span className="text-muted-foreground">{t('import_.summary.locations', 'Locations:')}</span> <b>{preview.summary.locations}</b>
                </span>
                <span>
                  <span className="text-muted-foreground">{t('import_.summary.serializedUnits', 'Serialized units:')}</span> <b>{preview.summary.serialized_units}</b>
                </span>
                <span>
                  <span className="text-muted-foreground">{t('import_.summary.bulkQuantity', 'Bulk quantity:')}</span> <b>{preview.summary.bulk_quantity}</b>
                </span>
                <span>
                  <span className="text-muted-foreground">{t('import_.summary.value', 'Value:')}</span> <b>{money(preview.summary.total_value_cents, defaultCurrencyCode)}</b>
                </span>
                {preview.summary.settings_to_create > 0 && (
                  <span className="text-warning">
                    {preview.summary.settings_to_create === 1
                      ? t('import_.summary.settingWillEnable', '{{count}} product will be enabled for tracking', { count: preview.summary.settings_to_create })
                      : t('import_.summary.settingsWillEnable', '{{count}} products will be enabled for tracking', { count: preview.summary.settings_to_create })}
                  </span>
                )}
              </div>

              {invalidCount > 0 && (
                <Alert variant="destructive" id="import-errors">
                  <AlertDescription>
                    <p className="text-sm font-medium mb-1">
                      {t('import_.errors.heading', 'Rows that cannot be imported: {{count}}', { count: invalidCount })}
                    </p>
                    {preview.errors.count > 0 && noteList(preview.errors, rowErrorText)}
                    {unevenRows.length > 0 && (
                      <ul id="import-uneven-rows" className="mt-1 max-h-60 overflow-y-auto text-xs space-y-0.5">
                        {unevenRows.slice(0, MAX_LISTED_UNEVEN_ROWS).map((row) => <li key={row.row}>{csv.unevenRowText(row)}</li>)}
                        {unevenRows.length > MAX_LISTED_UNEVEN_ROWS && (
                          <li>{t('import_.andMore', '…and {{count}} more', { count: unevenRows.length - MAX_LISTED_UNEVEN_ROWS })}</li>
                        )}
                      </ul>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {invalidCount > 0 && (
                <div>
                  <Switch
                    id="import-skip-invalid"
                    checked={skipInvalidRows}
                    onCheckedChange={setSkipInvalidRows}
                    label={t('import_.skipInvalid.label', 'Skip invalid rows')}
                  />
                  <p id="import-skip-invalid-help" className="mt-1 text-sm text-muted-foreground">
                    {skipInvalidRows
                      ? t('import_.skipInvalid.on', 'The rows listed above are left out. Correct them and import the file again: rows that are already in are not added twice.')
                      : t('import_.skipInvalid.off', 'Turn this on to import only the valid rows, or correct the file and choose it again.')}
                  </p>
                </div>
              )}

              {preview.skipped.count > 0 && (
                <Alert variant="info" id="import-already-in">
                  <AlertDescription>
                    <p className="text-sm font-medium mb-1">
                      {t('import_.skipped.heading', 'Rows that are already in and will be skipped: {{count}}', { count: preview.skipped.count })}
                    </p>
                    {noteList(preview.skipped)}
                  </AlertDescription>
                </Alert>
              )}

              {preview.warnings.count > 0 && (
                <Alert variant="warning" id="import-warnings">
                  <AlertDescription>{noteList(preview.warnings)}</AlertDescription>
                </Alert>
              )}

              {preview.rows.length > 0 && (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted-foreground border-b">
                      <th className="py-1 pr-2 font-medium">{t('import_.table.product', 'Product')}</th>
                      <th className="py-1 px-2 font-medium">{t('import_.table.location', 'Location')}</th>
                      <th className="py-1 px-2 font-medium text-right">{t('import_.table.qty', 'Qty')}</th>
                      <th className="py-1 px-2 font-medium">{t('import_.table.serial', 'Serial')}</th>
                      <th className="py-1 pl-2 font-medium text-right">{t('import_.table.unitCost', 'Unit cost')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((r) => (
                      <tr key={r.row} className="border-b last:border-0">
                        <td className="py-1 pr-2">{r.service_name || r.sku || r.service_id}</td>
                        <td className="py-1 px-2">{r.location_name}</td>
                        <td className="py-1 px-2 text-right tabular-nums">{r.quantity}</td>
                        <td className="py-1 px-2 font-mono text-xs">{r.serial_number || t('common.emptyValue', '—')}</td>
                        <td className="py-1 pl-2 text-right tabular-nums">
                          {r.unit_cost_cents != null ? money(r.unit_cost_cents, defaultCurrencyCode) : t('common.emptyValue', '—')}
                        </td>
                      </tr>
                    ))}
                    {preview.summary.rows > preview.rows.length && (
                      <tr>
                        <td colSpan={5} className="py-1 text-xs text-muted-foreground">
                          {t('import_.andMoreValidRows', '…and {{count}} more valid rows', { count: preview.summary.rows - preview.rows.length })}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>}
      </Dialog>
    </>
  );
}
