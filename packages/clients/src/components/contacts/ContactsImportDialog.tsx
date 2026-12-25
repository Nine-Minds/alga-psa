'use client';

import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import { ColumnDefinition } from '@alga-psa/types';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import {
  ICSVColumnMapping,
  ICSVPreviewData,
  ICSVValidationResult,
  MappableField,
  ICSVImportOptions,
} from '@alga-psa/types';
import { checkExistingEmails, generateContactCSVTemplate } from '@alga-psa/clients/actions';
import { Upload, AlertTriangle, Check, Download } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { parseCSV, unparseCSV } from '@alga-psa/core';
import {
  formatContactCsvAdditionalEmailAddresses,
  isValidContactCsvEmailValue,
  parseContactCsvAdditionalEmailAddresses,
} from '../../lib/contactCsvEmailFields';
import { buildContactCsvImportRows, type ContactCsvRecord } from '../../lib/contactCsvImportPayload';
import { CONTACT_IMPORT_FIELDS } from '../../lib/recordsImport/fields';
import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { PreviousRecordsImportButton, RecordsImportFooter, RecordsImportProgress } from '@alga-psa/ui/components/recordsImport/RecordsImportProgress';
import { useRecordsImport } from '@alga-psa/ui/components/recordsImport/useRecordsImport';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';

interface ContactsImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** The background import ended; the list behind the dialog is out of date. */
  onImportComplete: () => void;
}

interface ImportOptionsProps {
  importOptions: ICSVImportOptions;
  onOptionsChange: (options: ICSVImportOptions) => void;
}

/** Addresses per existence check, so a large file does not become one huge query. */
const EXISTING_CHECK_CHUNK = 1000;

const ContactsImportDialog: React.FC<ContactsImportDialogProps> = ({
  isOpen,
  onClose,
  onImportComplete,
}) => {
  const { t } = useTranslation('msp/contacts');
  // LEVERAGE: pattern spreadsheet-column-mapping — hand-rolled header-to-field mapping step; see SpreadsheetColumnMappingStep (packages/ui), used first by the price book import.
  const [step, setStep] = useState<'upload' | 'mapping' | 'preview'>('upload');
  const [previewData, setPreviewData] = useState<ICSVPreviewData | null>(null);
  const [fullCSVData, setFullCSVData] = useState<string[][] | null>(null);
  const [columnMappings, setColumnMappings] = useState<ICSVColumnMapping[]>([]);
  const [validationResults, setValidationResults] = useState<ICSVValidationResult[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [importOptions, setImportOptions] = useState<ICSVImportOptions>({
    updateExisting: false,
    skipInvalid: false,
    dryRun: false
  });
  const [isProcessing, setIsProcessing] = useState(false);
  const [showUpdateConfirmation, setShowUpdateConfirmation] = useState(false);
  const [existingContactsCount, setExistingContactsCount] = useState(0);
  const run = useRecordsImport('contacts', { isOpen, onFinished: onImportComplete });
  const [fileName, setFileName] = useState('');

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const contactFields = useMemo(() => ({
    full_name: t('contactsImportDialog.fields.name', { defaultValue: 'Name *' }),
    email: t('contactsImportDialog.fields.email', { defaultValue: 'Email *' }),
    primary_email_type: t('contactsImportDialog.fields.primaryEmailLabel', { defaultValue: 'Primary email label' }),
    additional_email_addresses: t('contactsImportDialog.fields.additionalEmails', { defaultValue: 'Additional email addresses' }),
    phone_number: t('contactsImportDialog.fields.defaultPhoneNumber', { defaultValue: 'Default phone number' }),
    client: t('contactsImportDialog.fields.client', { defaultValue: 'Client' }),
    tags: t('contactsImportDialog.fields.tags', { defaultValue: 'Tags' }),
    role: t('contactsImportDialog.fields.role', { defaultValue: 'Role' }),
    notes: t('contactsImportDialog.fields.notes', { defaultValue: 'Notes' }),
    work_arrangement: t('contactsImportDialog.fields.workArrangement', { defaultValue: 'Work arrangement' }),
    locations: t('contactsImportDialog.fields.locations', { defaultValue: 'Locations' }),
    primary_location: t('contactsImportDialog.fields.primaryLocation', { defaultValue: 'Primary location' })
  } as const satisfies Record<MappableField, string>), [t]);

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  const resetSteps = useCallback(() => {
    setStep('upload');
    setPreviewData(null);
    setFullCSVData(null);
    setColumnMappings([]);
    setValidationResults([]);
    setErrors([]);
    setImportOptions({
      updateExisting: false,
      skipInvalid: false,
      dryRun: false
    });
    setIsProcessing(false);
    setShowUpdateConfirmation(false);
    setExistingContactsCount(0);
    setCurrentPage(1);
    setPageSize(10);
  }, []);

  // Reset state when dialog opens
  useEffect(() => {
    if (isOpen) resetSteps();
  }, [isOpen, resetSteps]);

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const uploadedFile = event.target.files?.[0];
    if (!uploadedFile) return;

    setErrors([]);
    setFileName(uploadedFile.name);

    try {
      const text = await uploadedFile.text();
      const rows = parseCSV(text) as string[][];
      
      if (rows.length < 2) {
        throw new Error(t('contactsImportDialog.errors.emptyCsv', { defaultValue: 'CSV file is empty or invalid' }));
      }

      const headers = rows[0];
      const dataRows = rows.slice(1); // All data rows (excluding header)

      setFullCSVData(dataRows); // Store all rows for import
      setPreviewData({
        headers,
        rows: dataRows.slice(0, 5) // First 5 rows for preview only
      });

      const autoMappings: ICSVColumnMapping[] = headers.map((header: string): ICSVColumnMapping => {
        const headerLower = header.toLowerCase();
        let contactField: MappableField | null = null;

        // Check more specific patterns first
        if (headerLower === 'client' || headerLower === 'client_name' || headerLower === 'client name') contactField = 'client';
        else if (headerLower === 'full_name' || headerLower === 'full name' || headerLower === 'name') contactField = 'full_name';
        else if (headerLower === 'primary_email_type' || headerLower === 'primary email type' || headerLower === 'email label' || headerLower === 'primary email label') contactField = 'primary_email_type';
        else if (headerLower === 'additional_email_addresses' || headerLower === 'additional email addresses' || headerLower === 'additional emails') contactField = 'additional_email_addresses';
        else if (headerLower.includes('client')) contactField = 'client';
        else if (headerLower === 'email') contactField = 'email';
        else if (headerLower.includes('additional') && headerLower.includes('email')) contactField = 'additional_email_addresses';
        else if (headerLower.includes('primary') && headerLower.includes('email') && headerLower.includes('type')) contactField = 'primary_email_type';
        else if (headerLower.includes('email')) contactField = 'email';
        else if (headerLower.includes('phone')) contactField = 'phone_number';
        else if (headerLower.includes('tag')) contactField = 'tags';
        else if (headerLower.includes('role')) contactField = 'role';
        else if (headerLower.includes('note')) contactField = 'notes';
        else if (headerLower.includes('name')) contactField = 'full_name';

        return {
          csvHeader: header,
          contactField,
        };
      });

      setColumnMappings(autoMappings);
      setStep('mapping');
    } catch (error) {
      setErrors([t('contactsImportDialog.errors.readingCsv', {
        defaultValue: 'Error reading CSV file: {{message}}',
        message: error instanceof Error ? error.message : String(error),
      })]);
    }
  };

  const handleMapColumn = (csvHeader: string, value: string) => {
    setColumnMappings(prev =>
      prev.map((mapping: ICSVColumnMapping): ICSVColumnMapping =>
        mapping.csvHeader === csvHeader
          ? { ...mapping, contactField: value === 'unassigned' ? null : value as MappableField }  // Convert 'unassigned' to null
          : mapping
      )
    );
  };

  const validateMappings = () => {
    const errors: string[] = [];
    const requiredFields: MappableField[] = ['full_name', 'email'];

    for (const requiredField of requiredFields) {
      if (!columnMappings.some((mapping: ICSVColumnMapping): boolean => mapping.contactField === requiredField)) {
        errors.push(t('contactsImportDialog.errors.requiredFieldNotMapped', {
          defaultValue: `Required field "${contactFields[requiredField]}" is not mapped`,
          field: contactFields[requiredField]
        }));
      }
    }

    return errors;
  };
  
  const handlePreview = async () => {
    const mappingErrors = validateMappings();
    if (mappingErrors.length > 0) {
      setErrors(mappingErrors);
      return;
    }

    if (fullCSVData) {
      setIsProcessing(true);
      setErrors([]);

      try {
        // Process ALL rows from fullCSVData, not just preview rows
        const results = fullCSVData.map((row: string[]): ICSVValidationResult => {
          const mappedData: Record<MappableField, string> = {} as Record<MappableField, string>;
          const errors: string[] = [];
          const warnings: string[] = [];

          columnMappings.forEach((mapping, index) => {
            if (mapping.contactField !== null) {
              mappedData[mapping.contactField] = row[index];
            }
          });

          if (!mappedData.full_name) errors.push(t('contactsImportDialog.errors.nameRequired', { defaultValue: 'Name is required' }));
          if (!mappedData.email) {
            errors.push(t('contactsImportDialog.errors.emailRequired', { defaultValue: 'Email is required' }));
          } else if (!isValidContactCsvEmailValue(mappedData.email)) {
            errors.push(t('contactsImportDialog.errors.invalidEmail', { defaultValue: 'Invalid email format' }));
          }

          const additionalEmailParse = parseContactCsvAdditionalEmailAddresses(
            mappedData.additional_email_addresses,
            mappedData.email
          );
          errors.push(...additionalEmailParse.errors);

          return {
            isValid: errors.length === 0,
            errors,
            warnings,
            data: mappedData
          };
        });

        // Check for existing emails
        const emails = results.flatMap((result) => {
          const parsedAdditionalEmails = parseContactCsvAdditionalEmailAddresses(
            result.data.additional_email_addresses,
            result.data.email
          ).rows.map((row) => row.email_address);

          return [
            isValidContactCsvEmailValue(result.data.email) ? result.data.email : undefined,
            ...parsedAdditionalEmails,
          ].filter((email): email is string => Boolean(email));
        });

        const existingEmailSet = new Set<string>();
        // At least one request, which answers a file without a single valid address.
        for (let from = 0; from === 0 || from < emails.length; from += EXISTING_CHECK_CHUNK) {
          const existing = await checkExistingEmails(emails.slice(from, from + EXISTING_CHECK_CHUNK));
          if (!Array.isArray(existing)) {
            setErrors([getErrorMessage(existing)]);
            return;
          }
          existing.forEach((email) => existingEmailSet.add(email.toLowerCase()));
        }

        // Add isExisting property to results
        const resultsWithExisting = results.map(result => ({
          ...result,
          isExisting: [
            result.data.email,
            ...parseContactCsvAdditionalEmailAddresses(
              result.data.additional_email_addresses,
              result.data.email
            ).rows.map((row) => row.email_address),
          ].some((email) => email ? existingEmailSet.has(email.toLowerCase()) : false)
        }));

        // Count existing contacts
        const existingCount = resultsWithExisting.filter(r => r.isExisting).length;
        if (existingCount > 0 && !importOptions.updateExisting) {
          setExistingContactsCount(existingCount);
          setShowUpdateConfirmation(true);
        }

        setValidationResults(resultsWithExisting);
        setStep('preview');
      } catch (error) {
        console.error('Error processing contact CSV data:', error);
        setErrors([t('contactsImportDialog.errors.processingCsv', { defaultValue: 'Error processing CSV data' })]);
      } finally {
        setIsProcessing(false);
      }
    }
  };

  const handleImport = async () => {
    // Numbered as in the user's file, where row 1 holds the headers. Invalid rows go along when the user allows
    // them: the import refuses each one and says why.
    const rows = validationResults
      .map((result, index) => ({ ...result, rowNumber: index + 2 }))
      .filter((result) => result.isValid || importOptions.skipInvalid);
    const records = rows.map((row): ContactCsvRecord => row.data);

    const started = await run.start(
      serializeRecordsImportFile(CONTACT_IMPORT_FIELDS, buildContactCsvImportRows(records, columnMappings), rows.map((row) => row.rowNumber)),
      fileName,
      importOptions.updateExisting ? 'update' : 'skip',
    );
    // The import has its file now; "Import another file" must not offer this one again.
    if (started) resetSteps();
  };

  const handleClose = () => {
    if (!run.upload) onClose();
  };

  const handleDownloadFailedRecords = async () => {
    let failedRecords: Array<Record<string, any>>;
    try {
      failedRecords = (await run.loadProblemRows()).map((row) => row.values!);
    } catch (error) {
      setErrors([getErrorMessage(error)]);
      return;
    }
    // Only write a Tags column when the import carried one: re-importing this
    // file must not turn an unmapped Tags column into an explicit blank.
    const includeTags = failedRecords.some((record) => record.tags !== undefined);
    const fields = [
      'full_name',
      'email',
      'primary_email_type',
      'additional_email_addresses',
      'phone_number',
      'client',
      ...(includeTags ? ['tags'] : []),
      'role',
      'notes',
    ];
    const csvContent = unparseCSV(
      failedRecords.map((record): Record<string, string> => ({
        full_name: record.full_name || '',
        email: record.email || '',
        primary_email_type: record.primary_email_custom_type || record.primary_email_canonical_type || '',
        additional_email_addresses: formatContactCsvAdditionalEmailAddresses(record.additional_email_addresses),
        phone_number: record.phone_number || '',
        client: record.client || '',
        tags: record.tags || '',
        role: record.role || '',
        notes: record.notes || '',
      })),
      fields
    );

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'failed_contacts.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  };

  const ImportOptions: React.FC<ImportOptionsProps> = ({ importOptions, onOptionsChange }) => (
    <div className="mb-6 space-y-4">
      <div className="flex items-center justify-between py-3">
        <div>
          <div className="text-gray-900 font-medium">{t('contactsImportDialog.importOptions.updateExisting.title', { defaultValue: 'Update existing contacts' })}</div>
          <div className="text-sm text-gray-500">{t('contactsImportDialog.importOptions.updateExisting.description', { defaultValue: 'Replace data for existing contacts' })}</div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-gray-700">
            {importOptions.updateExisting ? t('common.yes', { defaultValue: 'Yes' }) : t('common.no', { defaultValue: 'No' })}
          </span>
          <Switch
            checked={importOptions.updateExisting}
            onCheckedChange={(checked) =>
              onOptionsChange({ ...importOptions, updateExisting: checked })
            }
            className="data-[state=checked]:bg-primary-500"
          />
        </div>
      </div>
  
      <div className="flex items-center justify-between py-3">
        <div>
          <div className="text-gray-900 font-medium">{t('contactsImportDialog.importOptions.skipInvalid.title', { defaultValue: 'Skip invalid records' })}</div>
          <div className="text-sm text-gray-500">{t('contactsImportDialog.importOptions.skipInvalid.description', { defaultValue: 'Continue import even if some records have validation errors' })}</div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-gray-700">
            {importOptions.skipInvalid ? t('common.yes', { defaultValue: 'Yes' }) : t('common.no', { defaultValue: 'No' })}
          </span>
          <Switch
            checked={importOptions.skipInvalid}
            onCheckedChange={(checked) =>
              onOptionsChange({ ...importOptions, skipInvalid: checked })
            }
            className="data-[state=checked]:bg-primary-500"
          />
        </div>
      </div>
    </div>
  );

  const footer = (
    <>
      {step === 'mapping' && previewData && (
        <div className="flex justify-end space-x-2">
          <Button id='back-to-upload' variant="outline" onClick={() => setStep('upload')} disabled={isProcessing}>{t('common.actions.back', { defaultValue: 'Back' })}</Button>
          <Button id='preview-import' onClick={handlePreview} disabled={isProcessing}>
            {isProcessing ? t('contactsImportDialog.mapping.processing', { defaultValue: 'Processing...' }) : t('contactsImportDialog.mapping.preview', { defaultValue: 'Preview' })}
          </Button>
        </div>
      )}
      {step === 'preview' && validationResults.length > 0 && (
        <div className="flex justify-end space-x-2">
          <Button id='back-to-mapping' variant="outline" onClick={() => setStep('mapping')}>{t('common.actions.back', { defaultValue: 'Back' })}</Button>
          <Button
            id='import-contacts'
            onClick={handleImport}
            disabled={validationResults.every(result => !result.isValid)}
          >
            {t('common.actions.import', { defaultValue: 'Import' })}
          </Button>
        </div>
      )}
    </>
  );

  const runStatus = run.status;
  const hasFailedRecords = Boolean(runStatus?.resultsAvailable && runStatus.skipped + runStatus.failed + runStatus.notProcessed > 0);

  return (
    <>
      <Dialog
        isOpen={isOpen}
        onClose={handleClose}
        title={t('contactsImportDialog.title', { defaultValue: 'Import contacts' })}
        className="max-w-5xl"
        footer={run.shown
          ? <RecordsImportFooter idPrefix="contacts" run={run} onClose={handleClose} />
          : step !== 'upload' ? footer : undefined}
      >
        <DialogContent>
          {(run.error || errors.length > 0) && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>
                <ul>
                  {[...(run.error ? [run.error] : []), ...errors].map((error: string, index: number): React.JSX.Element => (
                    <li key={index}>{error}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {run.shown && (
            <RecordsImportProgress
              idPrefix="contacts"
              run={run}
              name={{ label: t('contactsImportDialog.table.name', { defaultValue: 'Name' }), field: 'full_name' }}
              detail={{ label: t('contactsImportDialog.table.email', { defaultValue: 'Email' }), field: 'email' }}
              actions={hasFailedRecords && (
                <div className="flex justify-end mb-4">
                  <Button
                    id="download-failed-records"
                    variant="outline"
                    onClick={handleDownloadFailedRecords}
                    className="flex items-center gap-2"
                  >
                    <Download size={16} />
                    {t('contactsImportDialog.results.downloadFailedRecords', { defaultValue: 'Download failed records' })}
                  </Button>
                </div>
              )}
            />
          )}

          {!run.shown && step === 'upload' && (
            <div>
              <div className="text-center p-8 border-2 border-dashed border-gray-300 rounded-lg">
                <Upload className="mx-auto h-12 w-12 text-gray-400" />
                <p className="mt-2 text-sm text-gray-600">{t('contactsImportDialog.upload.help', { defaultValue: 'Upload a CSV file with contact data' })}</p>
                <p className="mt-1 text-xs text-gray-500">
                  <strong>{t('contactsImportDialog.upload.requiredLabel', { defaultValue: 'Required:' })}</strong> full_name, email<br />
                  <strong>{t('contactsImportDialog.upload.emailFieldsLabel', { defaultValue: 'Email fields:' })}</strong>{' '}
                  {t('contactsImportDialog.upload.emailFieldsDescription', {
                    defaultValue: 'primary_email_type (work/personal/billing/other or a custom label), additional_email_addresses (use `label:email@example.com | label:email@example.com`)',
                  })}
                  <br />
                  <strong>{t('contactsImportDialog.upload.contactFieldsLabel', { defaultValue: 'Contact fields:' })}</strong>{' '}
                  {t('contactsImportDialog.upload.contactFieldsDescription', { defaultValue: 'phone_number (imports as the default work phone), role, notes, tags' })}
                  <br />
                  <strong>{t('contactsImportDialog.upload.clientFieldLabel', { defaultValue: 'Client field:' })}</strong>{' '}
                  {t('contactsImportDialog.upload.clientFieldDescription', { defaultValue: 'client (matches existing clients by name)' })}
                  <br />
                  <strong>{t('contactsImportDialog.upload.noteLabel', { defaultValue: 'Note:' })}</strong>{' '}
                  {t('contactsImportDialog.upload.hybridEmailNote', {
                    defaultValue: 'CSV import/export keeps `email` as the primary/default contact email. Tags should be comma-separated values.',
                  })}
                </p>
                <Input
                  type="file"
                  accept=".csv"
                  onChange={handleFileUpload}
                  disabled={!run.ready}
                  className="mt-4"
                />
              </div>
              <div className="mt-4">
                <Button
                  id="download-template-btn"
                  variant="outline"
                  onClick={async () => {
                    const template = await generateContactCSVTemplate();
                    const blob = new Blob([template], { type: 'text/csv;charset=utf-8;' });
                    const link = document.createElement('a');
                    const url = URL.createObjectURL(blob);
                    link.setAttribute('href', url);
                    link.setAttribute('download', 'contact_import_template.csv');
                    link.style.visibility = 'hidden';
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                  }}
                  className="w-full"
                >
                  {t('contactsImportDialog.upload.downloadTemplate', { defaultValue: 'Download CSV template' })}
                </Button>
                <PreviousRecordsImportButton idPrefix="contacts" run={run} />
              </div>
            </div>
          )}

          {!run.shown && step === 'mapping' && previewData && (
            <div>
              <h3 className="text-lg font-medium mb-4">{t('contactsImportDialog.mapping.title', { defaultValue: 'Map contact fields to CSV columns' })}</h3>
              <p className="text-sm text-gray-600 mb-4">
                {t('contactsImportDialog.mapping.description', { defaultValue: 'Select which CSV column contains the data for each contact field. Fields marked with * are required.' })}
              </p>
              <div className="max-h-[60vh] overflow-y-auto pr-2">
                <div className="mb-2 flex items-center gap-4 text-sm font-semibold text-gray-700">
                  <span className="w-1/3">{t('contactsImportDialog.mapping.contactFieldHeader', { defaultValue: 'Contact field' })}</span>
                  <span className="w-2/3">{t('contactsImportDialog.mapping.csvColumnHeader', { defaultValue: 'Select CSV column' })}</span>
                </div>
                <div className="border-t pt-4 space-y-3">
                  {Object.entries(contactFields).map(([fieldKey, fieldLabel]: [string, string]): React.JSX.Element => {
                    const currentMapping = columnMappings.find(m => m.contactField === fieldKey);
                    const csvHeader = currentMapping?.csvHeader || 'unassigned';
                    
                    // Get already mapped CSV headers (excluding current field's mapping)
                    const mappedHeaders = columnMappings
                      .filter(m => m.contactField && m.contactField !== fieldKey)
                      .map(m => m.csvHeader);
                    
                    return (
                      <div key={fieldKey} className="flex items-center gap-4">
                        <span className="w-1/3 text-sm font-medium">{fieldLabel}</span>
                        <span className="text-gray-400">←</span>
                        <CustomSelect
                          options={[
                            { value: 'unassigned', label: t('contactsImportDialog.mapping.notMapped', { defaultValue: 'Not mapped' }) },
                            ...previewData.headers
                              .filter(header => !mappedHeaders.includes(header))
                              .map(header => ({
                                value: header,
                                label: header
                              }))
                          ]}
                          value={csvHeader}
                          onValueChange={(value) => {
                            if (value === 'unassigned') {
                              // Clear the mapping for this field
                              if (currentMapping) {
                                handleMapColumn(currentMapping.csvHeader, 'unassigned');
                              }
                            } else {
                              // Clear any existing mapping for this CSV column
                              setColumnMappings(prev => prev.map(m => 
                                m.csvHeader === value ? { ...m, contactField: null } : m
                              ));
                              
                              // Find the mapping for the selected CSV column and update it
                              const targetMapping = columnMappings.find(m => m.csvHeader === value);
                              if (targetMapping) {
                                handleMapColumn(value, fieldKey);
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
              <div className="mt-6 text-xs text-gray-500">
                <p>{t('contactsImportDialog.mapping.requiredFieldsNote', { defaultValue: '* Required fields must be mapped for import to proceed' })}</p>
              </div>
              {fullCSVData && fullCSVData.length > 100 && (
                <Alert variant="warning" className="mt-4">
                  <AlertDescription>
                    {t('contactsImportDialog.mapping.largeImportWarning', {
                      defaultValue: 'You are importing {{count}} records. Processing may take a moment.',
                      count: fullCSVData.length
                    })}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}

          {!run.shown && step === 'preview' && validationResults.length > 0 && (
            <div>
              <h3 className="text-lg font-medium mb-4">{t('contactsImportDialog.preview.title', { defaultValue: 'Preview import' })}</h3>
              <Alert variant="info" className="mb-4">
                <AlertDescription>
                  <strong>{t('contactsImportDialog.preview.totalRecords', { defaultValue: 'Total records:' })}</strong> {validationResults.length} |
                  <strong className="ml-2">{t('contactsImportDialog.preview.valid', { defaultValue: 'Valid:' })}</strong> {validationResults.filter(r => r.isValid).length} |
                  <strong className="ml-2">{t('contactsImportDialog.preview.invalid', { defaultValue: 'Invalid:' })}</strong> {validationResults.filter(r => !r.isValid).length}
                </AlertDescription>
              </Alert>
              <ImportOptions
                importOptions={importOptions}
                onOptionsChange={setImportOptions}
              />
              <div className="max-h-96 overflow-x-auto overflow-y-auto">
                <DataTable
                  key={`${currentPage}-${pageSize}`}
                  id="contacts-import-validation-preview-table"
                  pagination={true}
                  currentPage={currentPage}
                  onPageChange={setCurrentPage}
                  pageSize={pageSize}
                  onItemsPerPageChange={handlePageSizeChange}
                  data={validationResults.map((result: ICSVValidationResult, index: number): Record<string, any> => {
                    const rowData = (fullCSVData?.[index] || []).reduce((
                      acc: Record<string, string>,
                      cell: string,
                      idx: number
                    ): Record<string, string> => {
                      const mapping = columnMappings[idx];
                      if (mapping.contactField) {
                        acc[mapping.contactField] = cell;
                      }
                      return acc;
                    }, {});

                    return {
                      status: result.isValid,
                      full_name: rowData.full_name || '',
                      email: rowData.email || '',
                      exists: (result as any).isExisting ? t('common.yes', { defaultValue: 'Yes' }) : t('common.no', { defaultValue: 'No' }),
                      errors: result.errors,
                      warnings: result.warnings
                    };
                  })}
                  columns={[
                    {
                      title: t('contactsImportDialog.table.status', { defaultValue: 'Status' }),
                      dataIndex: 'status',
                      render: (value: boolean) => value ? (
                        <div className="flex justify-center">
                          <Tooltip content={t('contactsImportDialog.tooltips.validReady', { defaultValue: 'Valid - Ready to import' })}>
                            <Check className="h-5 w-5 text-green-500 cursor-help" />
                          </Tooltip>
                        </div>
                      ) : (
                        <div className="flex justify-center">
                          <Tooltip content={t('contactsImportDialog.tooltips.invalidHasErrors', { defaultValue: 'Invalid - Has errors' })}>
                            <AlertTriangle className="h-5 w-5 text-red-500 cursor-help" />
                          </Tooltip>
                        </div>
                      ),
                    },
                    {
                      title: t('contactsImportDialog.table.name', { defaultValue: 'Name' }),
                      dataIndex: 'full_name',
                    },
                    {
                      title: t('contactsImportDialog.table.email', { defaultValue: 'Email' }),
                      dataIndex: 'email',
                    },
                    {
                      title: t('contactsImportDialog.table.exists', { defaultValue: 'Exists' }),
                      dataIndex: 'exists',
                    },
                    {
                      title: t('contactsImportDialog.table.issues', { defaultValue: 'Issues' }),
                      dataIndex: 'issues',
                      width: '40%',
                      render: (value: any, record: any) => {
                        const errors = record.errors || [];
                        const warnings = record.warnings || [];

                        if (errors.length === 0 && warnings.length === 0) {
                          return <span className="text-gray-400">-</span>;
                        }

                        return (
                          <div className="whitespace-normal break-words text-sm space-y-1 min-w-0">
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
        }}
        title={t('contactsImportDialog.confirmUpdate.title', { defaultValue: 'Update existing contacts' })}
        message={t('contactsImportDialog.confirmUpdate.message', {
          defaultValue: '{{count}} contacts already exist. Do you want to update them with the new data?',
          count: existingContactsCount
        })}
        confirmLabel={t('common.actions.update', { defaultValue: 'Update' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
      />
    </>
  );
};

export default ContactsImportDialog;
