'use client';

import React, { useState, useCallback, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ColumnDefinition } from '@alga-psa/types';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Upload, AlertTriangle, Check } from 'lucide-react';
import { decodeSpreadsheetBytes, type CsvFormat } from '@alga-psa/core/csvFile';
import { readDayFirstDate } from '@alga-psa/core/csvValues';
import { mapGermanColumns } from '@alga-psa/core/germanColumnNames';
import { checkExistingClients, generateClientCSVTemplate } from '@alga-psa/clients/actions';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PreviousRecordsImportButton, RecordsImportFooter, RecordsImportProgress } from '@alga-psa/ui/components/recordsImport/RecordsImportProgress';
import { useRecordsImport } from '@alga-psa/ui/components/recordsImport/useRecordsImport';
import { CsvFileFormatControls, CsvUnevenRowsNotice } from '@alga-psa/ui/components/csvFile/CsvFileFormatControls';
import { useCsvFile } from '@alga-psa/ui/components/csvFile/useCsvFile';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { CLIENT_IMPORT_FIELDS } from '../../lib/recordsImport/fields';
import { CLIENT_SINCE_FORMAT_MESSAGE, toClientSinceDate } from '../../lib/clientSince';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';

interface ClientsImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** The background import ended; the list behind the dialog is out of date. */
  onImportComplete: () => Promise<void> | void;
}

type MappableClientField = 
  | 'client_name'
  | 'email'
  | 'phone_number'
  | 'phone_extension'
  | 'website'
  | 'client_type'
  | 'is_inactive'
  | 'notes'
  | 'client_since'
  | 'tags'
  | 'location_name'
  | 'address_line1'
  | 'address_line2'
  | 'city'
  | 'state_province'
  | 'postal_code'
  | 'country';

interface ICSVColumnMapping {
  csvHeader: string;
  clientField: MappableClientField | null;
}

interface ICSVValidationResult {
  /** The row's number in the user's file, where row 1 holds the headers. */
  rowNumber: number;
  isValid: boolean;
  errors: string[];
  warnings: string[];
  data: Record<string, any>;
  isExisting?: boolean;
}

interface ImportOptions {
  updateExisting: boolean;
  skipInvalid: boolean;
}

/** Names per existence check, so a large file does not become one huge query. */
const EXISTING_CHECK_CHUNK = 1000;

// English on purpose: CSV headers are matched against these labels. The screen shows
// getFieldLabel(), which reads the translation and falls back to this table.
const COMPANY_FIELDS: Record<MappableClientField, string> = {
  client_name: 'Client name *',
  email: 'Email',
  phone_number: 'Phone number',
  phone_extension: 'Extension',
  website: 'Website',
  client_type: 'Client type',
  is_inactive: 'Is inactive',
  notes: 'Notes',
  client_since: 'Client since',
  tags: 'Tags',
  location_name: 'Location name',
  address_line1: 'Address line 1',
  address_line2: 'Address line 2',
  city: 'City',
  state_province: 'State/province',
  postal_code: 'Postal code',
  country: 'Country'
} as const;

const GERMAN_COLUMNS = {
  company: 'client_name',
  email: 'email',
  phone: 'phone_number',
  phone_extension: 'phone_extension',
  website: 'website',
  notes: 'notes',
  customer_since: 'client_since',
  tags: 'tags',
  site: 'location_name',
  street: 'address_line1',
  street_extra: 'address_line2',
  city: 'city',
  region: 'state_province',
  postal_code: 'postal_code',
  country: 'country'
} as const;

function autoMapColumns(headers: string[]): ICSVColumnMapping[] {
  const fields = mapGermanColumns<MappableClientField>(headers, GERMAN_COLUMNS, (header) => {
    const headerLower = header.toLowerCase();
    let clientField: MappableClientField | null = null;

    Object.entries(COMPANY_FIELDS).forEach(([field, label]) => {
      if (headerLower.includes(field.toLowerCase()) || 
          headerLower.includes(label.toLowerCase())) {
        clientField = field as MappableClientField;
      }
    });

    return clientField;
  });
  return headers.map((csvHeader, index) => ({ csvHeader, clientField: fields[index] }));
}

const ClientsImportDialog: React.FC<ClientsImportDialogProps> = ({
  isOpen,
  onClose,
  onImportComplete,
}) => {
  const { t } = useTranslation('msp/clients');
  const { t: tCommon } = useTranslation('common');
  // LEVERAGE: pattern spreadsheet-column-mapping — hand-rolled header-to-field mapping step; see SpreadsheetColumnMappingStep (packages/ui), used first by the price book import.
  const [step, setStep] = useState<'upload' | 'mapping' | 'preview'>('upload');
  const [file, setFile] = useState<File | null>(null);
  const csv = useCsvFile({ decode: decodeSpreadsheetBytes });
  const { contents, clear: clearCsv } = csv;
  const [columnMappings, setColumnMappings] = useState<ICSVColumnMapping[]>([]);
  const [validationResults, setValidationResults] = useState<ICSVValidationResult[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [importOptions, setImportOptions] = useState<ImportOptions>({
    updateExisting: false,
    skipInvalid: false
  });
  const [showUpdateConfirmation, setShowUpdateConfirmation] = useState(false);
  const [existingClientsCount, setExistingClientsCount] = useState(0);
  const [isProcessing, setIsProcessing] = useState(false);
  const [showOptionalFields, setShowOptionalFields] = useState(false);
  const run = useRecordsImport('clients', { isOpen, onFinished: () => void onImportComplete() });

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  const resetSteps = useCallback(() => {
    setStep('upload');
    setFile(null);
    clearCsv();
    setColumnMappings([]);
    setValidationResults([]);
    setErrors([]);
    setImportOptions({
      updateExisting: false,
      skipInvalid: false
    });
    setShowUpdateConfirmation(false);
    setExistingClientsCount(0);
    setIsProcessing(false);
    setShowOptionalFields(false);
    setCurrentPage(1);
    setPageSize(10);
  }, [clearCsv]);

  // Reset state when dialog opens
  useEffect(() => {
    if (isOpen) resetSteps();
  }, [isOpen, resetSteps]);

  const getFieldLabel = useCallback(
    (field: MappableClientField) => t(`clientsImportDialog.fields.${field}`, { defaultValue: COMPANY_FIELDS[field] }),
    [t]
  );

  const getFieldOptions = useCallback((currentMappingValue: string | null) => {
    // Get all currently mapped fields except the current one
    const mappedFields = columnMappings
      .filter(m => m.clientField && m.clientField !== currentMappingValue)
      .map(m => m.clientField);
    
    return [
      { value: 'unassigned', label: t('clientsImportDialog.selectField', { defaultValue: 'Select field' }) },
      ...Object.entries(COMPANY_FIELDS)
        .filter(([value]) => !mappedFields.includes(value as MappableClientField))
        .map(([value]): { value: string; label: string } => ({
          value,
          label: getFieldLabel(value as MappableClientField),
        })),
    ];
  }, [columnMappings, getFieldLabel, t]);

  const validateClientData = useCallback((mappedData: Record<string, any>): Omit<ICSVValidationResult, 'rowNumber'> => {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!mappedData.client_name) {
      errors.push(t('clientsImportDialog.clientNameRequired', { defaultValue: 'Client name is required' }));
    }

    if (mappedData.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mappedData.email)) {
      errors.push(t('clientsImportDialog.invalidEmail', { defaultValue: 'Invalid email format' }));
    }

    if (mappedData.credit_limit && isNaN(Number(mappedData.credit_limit))) {
      errors.push(t('clientsImportDialog.creditLimitNumber', { defaultValue: 'Credit limit must be a number' }));
    }

    // Same parser the import action runs, so a bad tenure date shows up in the
    // preview instead of only in the results list.
    if (mappedData.client_since && toClientSinceDate(mappedData.client_since) === undefined) {
      errors.push(t('clientsImportDialog.rows.clientSinceInvalid', { defaultValue: CLIENT_SINCE_FORMAT_MESSAGE }));
    }

    if (mappedData.auto_invoice && typeof mappedData.auto_invoice !== 'boolean') {
      warnings.push(t('clientsImportDialog.warnings.autoInvoice', {
        defaultValue: 'Auto invoice should be true/false',
      }));
    }

    if (mappedData.is_inactive && mappedData.is_inactive.toLowerCase() !== 'true' && mappedData.is_inactive.toLowerCase() !== 'false') {
      warnings.push(t('clientsImportDialog.warnings.isInactive', {
        defaultValue: 'Is inactive should be true/false',
      }));
    }

    if (mappedData.is_tax_exempt && typeof mappedData.is_tax_exempt !== 'boolean') {
      warnings.push(t('clientsImportDialog.warnings.isTaxExempt', {
        defaultValue: 'Is tax exempt should be true/false',
      }));
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      data: {
        ...mappedData,
        client_name: mappedData.client_name,
        // Only a mapped column is sent: an unmapped one must not reset the stored value on an update.
        ...(mappedData.is_inactive !== undefined && { is_inactive: mappedData.is_inactive.toLowerCase() === 'true' }),
        ...(mappedData.is_tax_exempt !== undefined && { is_tax_exempt: mappedData.is_tax_exempt.toLowerCase() === 'true' }),
        ...(mappedData.auto_invoice !== undefined && { auto_invoice: mappedData.auto_invoice.toLowerCase() === 'true' }),
        credit_limit: mappedData.credit_limit ? Number(mappedData.credit_limit) : undefined
      }
    };
  }, [t]);

  const readErrorText = useCallback((error: unknown) => csv.errorText(error)
    ?? tCommon('recordsImport.failure.file_unreadable', { defaultValue: 'The file could not be read.' }), [csv, tCommon]);

  const handleFileUpload = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const uploadedFile = event.target.files?.[0];
    if (!uploadedFile) return;

    setFile(uploadedFile);
    setErrors([]);
    setIsProcessing(true);

    try {
      const { headers } = await csv.open(uploadedFile);
      setColumnMappings(autoMapColumns(headers));
      setStep('mapping');
    } catch (error) {
      if (!csv.errorText(error)) console.error('Error reading client CSV file:', error);
      setErrors([readErrorText(error)]);
    } finally {
      setIsProcessing(false);
    }
  }, [csv, readErrorText]);

  const handleFormatChange = useCallback((change: Partial<CsvFormat>) => {
    try {
      const { headers } = csv.change(change);
      setErrors([]);
      // The user's own choices stay unless the columns changed.
      setColumnMappings(prev => prev.length === headers.length && prev.every((mapping, index) => mapping.csvHeader === headers[index])
        ? prev
        : autoMapColumns(headers));
      return null;
    } catch (error) {
      return readErrorText(error);
    }
  }, [csv, readErrorText]);

  const handleMapColumn = useCallback((csvHeader: string, value: string) => {
    setColumnMappings(prev =>
      prev.map((mapping): ICSVColumnMapping => 
        mapping.csvHeader === csvHeader
          ? { ...mapping, clientField: value === 'unassigned' ? null : value as MappableClientField }
          : mapping
      )
    );
  }, []);

  const validateMappings = useCallback(() => {
    const errors: string[] = [];
    const requiredFields: MappableClientField[] = ['client_name'];

    for (const requiredField of requiredFields) {
      if (!columnMappings.some(mapping => mapping.clientField === requiredField)) {
        errors.push(t('clientsImportDialog.errors.requiredFieldNotMapped', {
          field: getFieldLabel(requiredField),
          defaultValue: 'Required field "{{field}}" is not mapped',
        }));
      }
    }

    return errors;
  }, [columnMappings, getFieldLabel, t]);

  const handlePreview = useCallback(async () => {
    const mappingErrors = validateMappings();
    if (mappingErrors.length > 0) {
      setErrors(mappingErrors);
      return;
    }

    if (contents) {
      setIsProcessing(true);
      setErrors([]);

      try {
        const results = contents.rows.map((row, rowIndex): ICSVValidationResult => {
          const mappedData: Record<string, any> = {};
          columnMappings.forEach((mapping, index) => {
            if (mapping.clientField) {
              mappedData[mapping.clientField] = row[index];
            }
          });

          if (mappedData.client_since) {
            mappedData.client_since = readDayFirstDate(mappedData.client_since) ?? mappedData.client_since;
          }

          return { ...validateClientData(mappedData), rowNumber: contents.rowNumbers[rowIndex] };
        });
        contents.unevenRows.forEach((row) => results.push({
          rowNumber: row.row,
          isValid: false,
          errors: [csv.unevenRowText(row)],
          warnings: [],
          data: {},
        }));
        results.sort((a, b) => a.rowNumber - b.rowNumber);

        // Check for existing clients
        const clientNames = results
          .filter(result => result.isValid && result.data.client_name)
          .map((result): string => result.data.client_name);

        const existingClientNames = new Set<string>();
        for (let from = 0; from < clientNames.length; from += EXISTING_CHECK_CHUNK) {
          const existing = await checkExistingClients(clientNames.slice(from, from + EXISTING_CHECK_CHUNK));
          if (!Array.isArray(existing)) {
            setErrors([getErrorMessage(existing)]);
            return;
          }
          existing.forEach((name) => existingClientNames.add(name.toLowerCase()));
        }

        // Mark existing clients in validation results
        const updatedResults = results.map((result): ICSVValidationResult => ({
          ...result,
          isExisting: result.data.client_name ? existingClientNames.has(result.data.client_name.trim().toLowerCase()) : false
        }));

        const existingCount = updatedResults.filter(result => result.isExisting).length;

        if (existingCount > 0) {
          setExistingClientsCount(existingCount);
          setShowUpdateConfirmation(true);
        }

        setValidationResults(updatedResults);
        setStep('preview');
      } catch (error) {
        console.error('Error processing client CSV data:', error);
        setErrors([t('clientsImportDialog.errors.processData', { defaultValue: 'Error processing CSV data' })]);
      } finally {
        setIsProcessing(false);
      }
    }
  }, [contents, csv, columnMappings, validateClientData, validateMappings, t]);

  const handleImport = useCallback(async () => {
    if (isProcessing) return;

    try {
      setIsProcessing(true);
      setErrors([]);

      const invalidCount = validationResults.filter((result) => !result.isValid).length;
      if (invalidCount > 0 && !importOptions.skipInvalid) {
        setErrors([
          t('clientsImportDialog.invalidRowsBlocked', {
            defaultValue: 'Fix {{count}} invalid rows or enable "Skip invalid records" before importing.',
            count: invalidCount,
          })
        ]);
        return;
      }

      const importableRows = validationResults.filter((result) => result.isValid);
      if (importableRows.length === 0) {
        setErrors([t('clientsImportDialog.noValidRows', { defaultValue: 'There are no valid client rows to import.' })]);
        return;
      }

      const started = await run.start(
        serializeRecordsImportFile(CLIENT_IMPORT_FIELDS, importableRows.map((row) => row.data), importableRows.map((row) => row.rowNumber)),
        file?.name ?? 'clients.csv',
        importOptions.updateExisting ? 'update' : 'skip',
      );
      // The import has its file now; "Import another file" must not offer this one again.
      if (started) resetSteps();
    } catch (error) {
      console.error('Error importing clients:', error);
      setErrors([t('clientsImportDialog.errors.importFailed', { defaultValue: 'Error importing clients' })]);
    } finally {
      setIsProcessing(false);
    }
  }, [isProcessing, validationResults, importOptions, file, run, t, resetSteps]);

  const handleClose = useCallback(() => {
    if (!isProcessing && !run.upload) {
      resetSteps();
      onClose();
    }
  }, [isProcessing, onClose, run, resetSteps]);

  const footer = (
    <>
      {step === 'mapping' && contents && (
        <div className="flex justify-end space-x-toolbar">
          <Button id="mapping-back-btn" variant="outline" onClick={() => setStep('upload')} disabled={isProcessing}>
            {t('common.actions.back', { defaultValue: 'Back' })}
          </Button>
          <Button id="mapping-preview-btn" onClick={handlePreview} disabled={isProcessing || contents.rows.length === 0}>
            {isProcessing
              ? t('clientsImportDialog.processing', { defaultValue: 'Processing...' })
              : t('clientsImportDialog.previewTitle', { defaultValue: 'Preview import' })}
          </Button>
        </div>
      )}
      {step === 'preview' && validationResults.length > 0 && (
        <div className="flex justify-end space-x-toolbar">
          <Button
            id="preview-back-btn"
            variant="outline"
            onClick={() => setStep('mapping')}
            disabled={isProcessing}
          >
            {t('common.actions.back', { defaultValue: 'Back' })}
          </Button>
          <Button
            id="preview-import-btn"
            onClick={handleImport}
            disabled={
              validationResults.every(result => !result.isValid) ||
              (!importOptions.skipInvalid && validationResults.some(result => !result.isValid)) ||
              isProcessing
            }
          >
            {isProcessing
              ? t('clientsImportDialog.importing', { defaultValue: 'Importing...' })
              : t('common.actions.import', { defaultValue: 'Import' })}
          </Button>
        </div>
      )}
    </>
  );

  return (
    <>
      <Dialog
        isOpen={isOpen}
        onClose={handleClose}
        title={t('clientsImportDialog.title', { defaultValue: 'Import clients' })}
        className="max-w-5xl"
        footer={run.shown
          ? <RecordsImportFooter idPrefix="clients" run={run} onClose={handleClose} />
          : step !== 'upload' ? footer : undefined}
      >
        <DialogContent>
          {(run.error || errors.length > 0) && (
            <Alert variant="destructive" className="mb-block">
              <AlertDescription>
                <ul>
                  {[...(run.error ? [run.error] : []), ...errors].map((error, index): React.JSX.Element => (
                    <li key={index}>{error}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {run.shown && (
            <RecordsImportProgress
              idPrefix="clients"
              run={run}
              name={{ label: t('clientsImportDialog.clientName', { defaultValue: 'Client name' }), field: 'client_name' }}
            />
          )}

          {!run.shown && step === 'upload' && (
            <div className="text-center p-empty border-2 border-dashed border-gray-300 rounded-lg">
              <Upload className="mx-auto h-12 w-12 text-gray-400" />
              <p className="mt-head text-sm text-gray-600">
                {t('clientsImportDialog.uploadDescription', { defaultValue: 'Upload a CSV file with client data' })}
              </p>
              <p className="mt-fact text-xs text-gray-500">
                <strong>{t('clientsImportDialog.required', { defaultValue: 'Required:' })}</strong> client_name<br />
                <strong>{t('clientsImportDialog.clientFields', { defaultValue: 'Client fields:' })}</strong> website, client_type, is_inactive, notes, client_since (YYYY-MM-DD), tags<br />
                <strong>{t('clientsImportDialog.locationFields', { defaultValue: 'Location fields:' })}</strong> location_name, email, phone_number, phone_extension, address_line1, address_line2, city, state_province, postal_code, country<br />
                <strong>{t('clientsImportDialog.note', { defaultValue: 'Note:' })}</strong>{' '}
                {t('clientsImportDialog.isInactiveNote', {
                  defaultValue: "is_inactive should be 'true' or 'false' (case-insensitive)",
                })}
              </p>
              <div className="mt-block space-y-field">
                <Input
                  id="client-csv-upload"
                  type="file"
                  accept=".csv"
                  onChange={handleFileUpload}
                  disabled={isProcessing || !run.ready}
                />
                <Button
                  id="download-template-btn"
                  variant="outline"
                  onClick={async () => {
                    const template = await generateClientCSVTemplate();
                    const blob = new Blob([template], { type: 'text/csv;charset=utf-8;' });
                    const link = document.createElement('a');
                    const url = URL.createObjectURL(blob);
                    link.setAttribute('href', url);
                    link.setAttribute('download', 'client_import_template.csv');
                    link.style.visibility = 'hidden';
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                  }}
                  className="w-full"
                >
                  {t('clientsImportDialog.downloadTemplate', { defaultValue: 'Download CSV template' })}
                </Button>
                <PreviousRecordsImportButton idPrefix="clients" run={run} />
              </div>
            </div>
          )}

          {!run.shown && step === 'mapping' && contents && (
            <div>
              <h3 className="text-lg font-medium mb-title">
                {t('clientsImportDialog.mapFieldsTitle', { defaultValue: 'Map client fields to CSV columns' })}
              </h3>
              <p className="text-sm text-gray-600 mb-block">
                {t('clientsImportDialog.mapFieldsDescription', {
                  defaultValue: 'Select which CSV column contains the data for each client field. Fields marked with * are required.',
                })}
              </p>
              <CsvFileFormatControls
                id="clients-import"
                format={contents.format}
                detected={contents.detected}
                onChange={handleFormatChange}
                sampleRows={contents.rows}
                disabled={isProcessing}
              />
              <CsvUnevenRowsNotice
                id="clients-import"
                rows={contents.unevenRows}
                hasUsableRows={contents.rows.length > 0}
                textOf={csv.unevenRowText}
              />
              <div className="max-h-[60vh] overflow-y-auto pr-toolbar">
                <div className="mb-head flex items-center gap-block text-sm font-semibold text-gray-700">
                  <span className="w-1/3">{t('clientsImportDialog.clientField', { defaultValue: 'Client field' })}</span>
                  <span className="w-2/3">{t('clientsImportDialog.selectCsvColumn', { defaultValue: 'Select CSV column' })}</span>
                </div>
                <div className="border-t pt-field space-y-block">
                  {Object.entries(COMPANY_FIELDS).map(([fieldKey]: [string, string]): React.JSX.Element => {
                    const currentMapping = columnMappings.find(m => m.clientField === fieldKey);
                    const csvHeader = currentMapping?.csvHeader || 'unassigned';
                    
                    // Get already mapped CSV headers (excluding current field's mapping)
                    const mappedHeaders = columnMappings
                      .filter(m => m.clientField && m.clientField !== fieldKey)
                      .map(m => m.csvHeader);
                    
                    return (
                      <div key={fieldKey} className="flex items-center gap-block">
                        <span className="w-1/3 text-sm font-medium">{getFieldLabel(fieldKey as MappableClientField)}</span>
                        <span className="text-gray-400">←</span>
                        <CustomSelect
                          options={[
                            { value: 'unassigned', label: t('clientsImportDialog.notMapped', { defaultValue: 'Not mapped' }) },
                            ...contents.headers
                              .filter(header => !mappedHeaders.includes(header))
                              .map(header => ({
                                value: header,
                                label: header
                              }))
                          ]}
                          value={csvHeader}
                          onValueChange={(value) => {
                            // Clear any existing mapping for this CSV column
                            if (value !== 'unassigned') {
                              setColumnMappings(prev => prev.map(m => 
                                m.csvHeader === value ? { ...m, clientField: null } : m
                              ));
                            }
                            // Update the mapping for this field
                            if (currentMapping) {
                              handleMapColumn(currentMapping.csvHeader, value !== 'unassigned' ? fieldKey as MappableClientField : 'unassigned');
                            } else if (value !== 'unassigned') {
                              // Find the mapping for the selected CSV column and update it
                              const targetMapping = columnMappings.find(m => m.csvHeader === value);
                              if (targetMapping) {
                                handleMapColumn(value, fieldKey as MappableClientField);
                              }
                            }
                          }}
                          className="w-2/3"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="mt-block text-xs text-gray-500">
                <p>{t('clientsImportDialog.requiredHelp', { defaultValue: '* Required fields must be mapped for import to proceed' })}</p>
                <p className="mt-fact">
                  {t('clientsImportDialog.note', { defaultValue: 'Note:' })}{' '}
                  {t('clientsImportDialog.isInactiveNote', {
                    defaultValue: "is_inactive should be 'true' or 'false' (case-insensitive)",
                  })}
                </p>
              </div>
              {contents.rows.length > 100 && (
                <Alert variant="warning" className="mt-block">
                  <AlertDescription>
                    {t('clientsImportDialog.recordsMessage', {
                      defaultValue: 'You are importing {{count}} records. Processing may take a moment.',
                      count: contents.rows.length,
                    })}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}

          {!run.shown && step === 'preview' && validationResults.length > 0 && (
            <div>
              <h3 className="text-lg font-medium mb-head">
                {t('clientsImportDialog.previewTitle', { defaultValue: 'Preview import' })}
              </h3>
              <Alert variant="info" className="mb-block">
                <AlertDescription>
                  <strong>{t('clientsImportDialog.totalRecords', { defaultValue: 'Total records:' })}</strong> {validationResults.length} |
                  <strong className="ml-toolbar">{t('clientsImportDialog.validCount', { defaultValue: 'Valid:' })}</strong> {validationResults.filter(r => r.isValid).length} |
                  <strong className="ml-toolbar">{t('clientsImportDialog.invalidCount', { defaultValue: 'Invalid:' })}</strong> {validationResults.filter(r => !r.isValid).length}
                </AlertDescription>
              </Alert>
              <div className="mb-block space-y-block">
                <div className="flex items-center justify-between py-list-row">
                  <div>
                    <div className="text-gray-900 font-medium">
                      {t('clientsImportDialog.updateExistingLabel', { defaultValue: 'Update existing clients' })}
                    </div>
                    <div className="text-sm text-gray-500">
                      {t('clientsImportDialog.replaceExisting', { defaultValue: 'Replace data for existing clients' })}
                    </div>
                  </div>
                  <div className="flex items-center gap-toolbar">
                    <span className="text-sm text-gray-700">
                      {importOptions.updateExisting
                        ? t('common.yes', { defaultValue: 'Yes' })
                        : t('common.no', { defaultValue: 'No' })}
                    </span>
                    <Switch
                      checked={importOptions.updateExisting}
                      onCheckedChange={(checked) =>
                        setImportOptions(prev => ({ ...prev, updateExisting: checked }))
                      }
                      className="data-[state=checked]:bg-primary-500"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between py-list-row">
                  <div>
                    <div className="text-gray-900 font-medium">
                      {t('clientsImportDialog.skipInvalidRecords', { defaultValue: 'Skip invalid records' })}
                    </div>
                    <div className="text-sm text-gray-500">
                      {t('clientsImportDialog.continueOnValidationErrors', {
                        defaultValue: 'Continue import even if some records have validation errors',
                      })}
                    </div>
                  </div>
                  <div className="flex items-center gap-toolbar">
                    <span className="text-sm text-gray-700">
                      {importOptions.skipInvalid
                        ? t('common.yes', { defaultValue: 'Yes' })
                        : t('common.no', { defaultValue: 'No' })}
                    </span>
                    <Switch
                      checked={importOptions.skipInvalid}
                      onCheckedChange={(checked) =>
                        setImportOptions(prev => ({ ...prev, skipInvalid: checked }))
                      }
                      className="data-[state=checked]:bg-primary-500"
                    />
                  </div>
                </div>
              </div>
              <div className="max-h-96 overflow-x-auto overflow-y-auto">
                <DataTable
                  key={`${currentPage}-${pageSize}`}
                  id="clients-import-preview-table"
                  pagination={true}
                  currentPage={currentPage}
                  onPageChange={setCurrentPage}
                  pageSize={pageSize}
                  onItemsPerPageChange={handlePageSizeChange}
                  data={validationResults.map((result): Record<string, any> => ({
                    row: result.rowNumber,
                    status: result.isValid,
                    client_name: result.data.client_name,
                    email: result.data.email,
                    exists: result.isExisting
                      ? t('common.yes', { defaultValue: 'Yes' })
                      : t('common.no', { defaultValue: 'No' }),
                    errors: result.errors,
                    warnings: result.warnings
                  }))}
                  columns={[
                    {
                      title: tCommon('recordsImport.table.row', { defaultValue: 'Row' }),
                      dataIndex: 'row',
                      kind: 'number',
                      keep: 5,
                    },
                    {
                      title: t('clientsImportDialog.status', { defaultValue: 'Status' }),
                      dataIndex: 'status',
                      kind: 'status',
                      keep: 1,
                      render: (value: boolean) => value ? (
                        <div className="flex justify-center">
                          <Tooltip content={t('clientsImportDialog.validReady', {
                            defaultValue: 'Valid - Ready to import',
                          })}>
                            <Check className="h-5 w-5 text-green-500 cursor-help" />
                          </Tooltip>
                        </div>
                      ) : (
                        <div className="flex justify-center">
                          <Tooltip content={t('clientsImportDialog.invalidHasErrors', {
                            defaultValue: 'Invalid - Has errors',
                          })}>
                            <AlertTriangle className="h-5 w-5 text-red-500 cursor-help" />
                          </Tooltip>
                        </div>
                      ),
                    },
                    {
                      title: t('clientsImportDialog.clientName', { defaultValue: 'Client name' }),
                      dataIndex: 'client_name',
                      kind: 'name',
                      keep: 'always',
                    },
                    {
                      title: t('clientsImportDialog.email', { defaultValue: 'Email' }),
                      dataIndex: 'email',
                      kind: 'text',
                      keep: 3,
                    },
                    {
                      title: t('clientsImportDialog.exists', { defaultValue: 'Exists' }),
                      dataIndex: 'exists',
                      kind: 'status',
                      keep: 4,
                    },
                    {
                      title: t('clientsImportDialog.issues', { defaultValue: 'Issues' }),
                      dataIndex: 'issues',
                      kind: 'longText',
                      keep: 2,
                      render: (value: any, record: any) => {
                        const errors = record.errors || [];
                        const warnings = record.warnings || [];
                        
                        if (errors.length === 0 && warnings.length === 0) {
                          return <span className="text-gray-400">-</span>;
                        }
                        
                        return (
                          <div className="whitespace-normal break-words text-sm space-y-fact min-w-0">
                            {errors.length > 0 && (
                              <div className="text-red-600">
                                {errors.map((error: string, i: number) => (
                                  <div key={`error-${i}`} className="break-words">• {error}</div>
                                ))}
                              </div>
                            )}
                            {warnings.length > 0 && (
                              <div className="text-yellow-600">
                                {warnings.map((warning: string, i: number) => (
                                  <div key={`warning-${i}`} className="break-words">• {warning}</div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      },
                    }
                  ] as ColumnDefinition<any>[]}
                />
              </div>
            </div>
          )}

        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        isOpen={showUpdateConfirmation}
        onClose={() => setShowUpdateConfirmation(false)}
        onConfirm={() => {
          setShowUpdateConfirmation(false);
          setImportOptions(prev => ({ ...prev, updateExisting: true }));
          setStep('preview');
        }}
        title={t('clientsImportDialog.updateExistingTitle', { defaultValue: 'Update existing clients' })}
        message={t('clientsImportDialog.updateExistingMessage', {
          defaultValue: '{{count}} clients already exist. Do you want to update them with the new data?',
          count: existingClientsCount,
        })}
        confirmLabel={t('common.actions.update', { defaultValue: 'Update' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
      />
    </>
  );
};

export default ClientsImportDialog;
