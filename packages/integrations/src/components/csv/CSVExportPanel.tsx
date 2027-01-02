'use client';

import React, { useMemo, useState, useCallback } from 'react';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@alga-psa/ui/components/Card';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Button } from '@alga-psa/ui/components/Button';
import { StringDateRangePicker } from '@alga-psa/ui/components/DateRangePicker';
import { Label } from '@alga-psa/ui/components/Label';
import { Download, FileText, AlertCircle, CheckCircle2 } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import {
  INVOICE_STATUS_DISPLAY_ORDER,
  DEFAULT_ACCOUNTING_EXPORT_STATUSES,
  type InvoiceStatus
} from '@alga-psa/types';
import { useInvoiceStatusOptions } from '@alga-psa/ui/hooks/useInvoiceEnumOptions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ExportFilters {
  startDate?: string;
  endDate?: string;
  invoiceStatuses?: string[];
}

interface CSVExportPanelProps {
  onExportComplete?: (result: { filename: string; invoiceCount: number }) => void;
}

type ExportErrorDetail = {
  code: string;
  message: string;
  line_id?: string | null;
  metadata?: Record<string, any> | null;
};

export function CSVExportPanel({ onExportComplete }: CSVExportPanelProps) {
  const { t } = useTranslation('msp/integrations');
  const INVOICE_STATUS_OPTIONS = useInvoiceStatusOptions(INVOICE_STATUS_DISPLAY_ORDER);
  const [dateRange, setDateRange] = useState<{ from: string; to: string }>({
    from: '',
    to: ''
  });
  const [selectedStatuses, setSelectedStatuses] = useState<InvoiceStatus[]>(DEFAULT_ACCOUNTING_EXPORT_STATUSES);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exportErrors, setExportErrors] = useState<ExportErrorDetail[] | null>(null);
  const [success, setSuccess] = useState<{ filename: string; invoiceCount: number } | null>(null);

  const summarizedErrors = useMemo(() => {
    if (!exportErrors) {
      return [];
    }
    const seen = new Set<string>();
    const unique: ExportErrorDetail[] = [];
    for (const item of exportErrors) {
      const key =
        `${item.code}:` +
        (item.metadata?.service_id ||
          item.metadata?.tax_region_id ||
          item.metadata?.payment_term_id ||
          item.message);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      unique.push(item);
    }
    return unique.slice(0, 8);
  }, [exportErrors]);

  const handleStatusToggle = useCallback((status: InvoiceStatus) => {
    setSelectedStatuses((prev) =>
      prev.includes(status)
        ? prev.filter((s) => s !== status)
        : [...prev, status]
    );
  }, []);

  const handleExport = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    setExportErrors(null);
    setSuccess(null);

    try {
      const filters: ExportFilters = {};

      if (dateRange.from) {
        filters.startDate = dateRange.from;
      }
      if (dateRange.to) {
        filters.endDate = dateRange.to;
      }
      if (selectedStatuses.length > 0) {
        filters.invoiceStatuses = selectedStatuses;
      }

      const response = await fetch('/api/accounting/csv/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ filters })
      });

      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const message =
          (data && typeof data.message === 'string' && data.message) ||
          (data && typeof data.error?.message === 'string' && data.error.message) ||
          t('integrations.csv.export.errors.failed', { defaultValue: 'Export failed' });
        const errors = data && Array.isArray(data.errors) ? (data.errors as ExportErrorDetail[]) : null;
        setError(message);
        setExportErrors(errors);
        return;
      }

      // Get metadata from headers
      const invoiceCount = parseInt(response.headers.get('X-Invoice-Count') || '0', 10);
      const contentDisposition = response.headers.get('Content-Disposition') || '';
      const filenameMatch = contentDisposition.match(/filename="(.+?)"/);
      const filename = filenameMatch ? filenameMatch[1] : 'quickbooks-invoices.csv';

      // Download the file
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      setSuccess({ filename, invoiceCount });
      onExportComplete?.({ filename, invoiceCount });
    } catch (err) {
      setError(t('integrations.csv.export.errors.failed', { defaultValue: 'Export failed' }));
    } finally {
      setIsLoading(false);
    }
  }, [dateRange, selectedStatuses, onExportComplete, t]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-toolbar">
          <FileText className="h-5 w-5" />
          {t('integrations.csv.export.title', { defaultValue: 'CSV export for QuickBooks' })}
        </CardTitle>
        <CardDescription>
          {t('integrations.csv.export.description', { defaultValue: 'Export invoices as a CSV file for manual import into QuickBooks.' })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-field">
        {/* Date Range */}
        <div>
          <StringDateRangePicker
            id="csv-export-date-range"
            label={t('integrations.csv.export.fields.dateRange', { defaultValue: 'Date range (optional)' })}
            value={dateRange}
            onChange={setDateRange}
          />
        </div>

        {/* Invoice Statuses */}
        <div className="space-y-label">
          <Label>{t('integrations.csv.export.fields.invoiceStatuses', { defaultValue: 'Invoice statuses' })}</Label>
          <div className="flex flex-wrap gap-toolbar">
            {INVOICE_STATUS_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => handleStatusToggle(option.value)}
                className={`px-inset-x py-list-row text-sm rounded-full border transition-colors ${
                  selectedStatuses.includes(option.value)
                    ? 'bg-primary/10 border-primary text-primary'
                    : 'bg-card border-border text-foreground hover:bg-muted/50'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {/* Error Message */}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>
              <div>{error}</div>
              {summarizedErrors.length > 0 && (
                <ul className="mt-head ml-toolbar list-disc space-y-fact text-sm">
                  {summarizedErrors.map((item, index) => {
                    const serviceName = item.metadata?.service_name as string | undefined;
                    const serviceId = item.metadata?.service_id as string | undefined;
                    const label =
                      item.code === 'missing_service_mapping'
                        ? (serviceName
                            ? t('integrations.csv.export.errors.missingItemMappingNamed', { defaultValue: 'Missing item mapping: {{serviceName}}', serviceName })
                            : serviceId
                              ? t('integrations.csv.export.errors.missingItemMappingId', { defaultValue: 'Missing item mapping ({{serviceId}})', serviceId })
                              : t('integrations.csv.export.errors.missingItemMapping', { defaultValue: 'Missing item mapping' }))
                        : item.code === 'missing_discount_mapping'
                          ? t('integrations.csv.export.errors.missingDiscountMapping', { defaultValue: 'Missing discount mapping (Discounts tab)' })
                          : item.message;
                    return <li key={`${item.code}-${index}`}>{label}</li>;
                  })}
                </ul>
              )}
              <div className="mt-head ml-toolbar text-sm opacity-80">
                {t('integrations.csv.export.errors.configureMissingMappings', { defaultValue: 'Configure missing mappings above, then retry the export.' })}
              </div>
            </AlertDescription>
          </Alert>
        )}

        {/* Success Message */}
        {success && (
          <Alert variant="success">
            <AlertDescription>
              {success.invoiceCount === 1
                ? t('integrations.csv.export.success.one', { defaultValue: 'Exported {{count}} invoice to {{filename}}', count: success.invoiceCount, filename: success.filename })
                : t('integrations.csv.export.success.other', { defaultValue: 'Exported {{count}} invoices to {{filename}}', count: success.invoiceCount, filename: success.filename })}
            </AlertDescription>
          </Alert>
        )}

        {/* Export Button */}
        <div className="flex justify-end">
          <Button
            id="csv-export-button"
            onClick={handleExport}
            disabled={isLoading}
          >
            {isLoading ? (
              <>
                <Spinner size="button" variant="inverted" />
                {t('integrations.csv.export.actions.generating', { defaultValue: 'Generating...' })}
              </>
            ) : (
              <>
                <Download className="h-4 w-4" />
                {t('integrations.csv.export.actions.exportCsv', { defaultValue: 'Export CSV' })}
              </>
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
