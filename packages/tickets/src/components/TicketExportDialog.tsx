'use client';

import React, { useState, useCallback } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Download, FileSpreadsheet } from 'lucide-react';
import { RecordsExportStatus } from '@alga-psa/ui/components/recordsExport/RecordsExportStatus';
import { useRecordsExport } from '@alga-psa/ui/components/recordsExport/useRecordsExport';
import type { ITicketListFilters } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TicketExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  filters: ITicketListFilters;
  totalCount: number;
  selectedTicketIds: string[];
  /** Set when the selection is everything these filters match. */
  matchingFilters?: ITicketListFilters | null;
}

const EXPORT_FIELDS = [
  { key: 'ticket_number', labelKey: 'fields.ticketNumber', fallback: 'Ticket number' },
  { key: 'title', labelKey: 'fields.title', fallback: 'Title' },
  { key: 'status', labelKey: 'fields.status', fallback: 'Status' },
  { key: 'is_closed', labelKey: 'fields.isClosed', fallback: 'Is closed' },
  { key: 'priority', labelKey: 'fields.priority', fallback: 'Priority' },
  { key: 'board', labelKey: 'fields.board', fallback: 'Board' },
  { key: 'category', labelKey: 'fields.category', fallback: 'Category' },
  { key: 'subcategory', labelKey: 'fields.subcategory', fallback: 'Subcategory' },
  { key: 'client', labelKey: 'fields.client', fallback: 'Client' },
  { key: 'contact', labelKey: 'properties.contact', fallback: 'Contact' },
  { key: 'contact_group', labelKey: 'fields.contactGroup', fallback: 'Contact group' },
  { key: 'assigned_to', labelKey: 'fields.assignedTo', fallback: 'Assigned to' },
  { key: 'assigned_team', labelKey: 'fields.assignedTeam', fallback: 'Assigned team' },
  { key: 'entered_by', labelKey: 'fields.enteredBy', fallback: 'Entered by' },
  { key: 'updated_by', labelKey: 'fields.updatedBy', fallback: 'Updated by' },
  { key: 'closed_by', labelKey: 'fields.closedBy', fallback: 'Closed by' },
  { key: 'entered_at', labelKey: 'fields.enteredAt', fallback: 'Entered at' },
  { key: 'updated_at', labelKey: 'fields.updatedAt', fallback: 'Last updated' },
  { key: 'latest_activity_at', labelKey: 'fields.lastActivity', fallback: 'Last activity' },
  { key: 'closed_at', labelKey: 'fields.closedAt', fallback: 'Closed at' },
  { key: 'due_date', labelKey: 'fields.dueDate', fallback: 'Due date' },
  { key: 'response_state', labelKey: 'fields.responseState', fallback: 'Response state' },
  { key: 'ticket_origin', labelKey: 'fields.ticketOrigin', fallback: 'Ticket origin' },
  { key: 'tags', labelKey: 'settings.display.columns.tags', fallback: 'Tags' },
];

const ALL_FIELD_KEYS = EXPORT_FIELDS.map(f => f.key);

const TicketExportDialog: React.FC<TicketExportDialogProps> = ({
  isOpen,
  onClose,
  filters,
  totalCount,
  selectedTicketIds,
  matchingFilters = null,
}) => {
  const { t } = useTranslation('features/tickets');
  const run = useRecordsExport('tickets');
  const [selectedFields, setSelectedFields] = useState<Set<string>>(new Set(ALL_FIELD_KEYS));

  const exportCount = selectedTicketIds.length;
  const allSelected = selectedFields.size === EXPORT_FIELDS.length;
  const noneSelected = selectedFields.size === 0;
  const selectedTicketsSummary = t('export.selectedTicketsSummary', 'Exporting {{count}} selected ticket', {
    count: exportCount,
  });
  const selectedSummaryCount = String(exportCount);
  const selectedSummaryCountIndex = selectedTicketsSummary.indexOf(selectedSummaryCount);

  const toggleField = useCallback((key: string) => {
    setSelectedFields(prev => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelectedFields(prev =>
      prev.size === EXPORT_FIELDS.length ? new Set() : new Set(ALL_FIELD_KEYS)
    );
  }, []);

  const handleExport = useCallback(async () => {
    const fields = ALL_FIELD_KEYS.filter((key) => selectedFields.has(key));
    const started = await run.start(matchingFilters
      ? { mode: 'matching', filters: matchingFilters, fields }
      : { mode: 'selected', ticketIds: selectedTicketIds, sortBy: filters.sortBy, sortDirection: filters.sortDirection, fields });
    if (started) onClose();
  }, [filters.sortBy, filters.sortDirection, matchingFilters, onClose, run, selectedFields, selectedTicketIds]);

  const footer = (
    <div className="flex justify-end space-x-toolbar">
      <Button
        id="export-cancel-btn"
        variant="outline"
        onClick={onClose}
      >
        {t('actions.cancel', 'Cancel')}
      </Button>
      <Button
        id="export-tickets-btn"
        onClick={() => void handleExport()}
        disabled={exportCount === 0 || noneSelected || run.active || run.starting}
        className="flex items-center gap-toolbar"
      >
        <Download className="h-4 w-4" />
        {t('export.confirm', 'Export {{count}} ticket', { count: exportCount })}
      </Button>
    </div>
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('export.title', 'Export tickets')}
      className="max-w-lg"
      footer={footer}
    >
      <DialogContent>
        <RecordsExportStatus idPrefix="ticket-export-dialog" run={run} className="mb-block" />

        <div>
          <Alert variant="info" className="mb-block" showIcon={false}>
            <AlertDescription className="flex items-center gap-toolbar">
              <FileSpreadsheet className="h-4 w-4 shrink-0" />
              <span>
                {selectedSummaryCountIndex >= 0 ? (
                  <>
                    {selectedTicketsSummary.slice(0, selectedSummaryCountIndex)}
                    <strong>{selectedSummaryCount}</strong>
                    {selectedTicketsSummary.slice(selectedSummaryCountIndex + selectedSummaryCount.length)}
                  </>
                ) : (
                  selectedTicketsSummary
                )}
                {' '}
                <span className="text-xs opacity-75">
                  {t('export.appliedFiltersSummary', '(of {{count}} ticket matching applied filters)', {
                    count: totalCount,
                  })}
                </span>
              </span>
            </AlertDescription>
          </Alert>

          <div>
            <div className="flex items-center justify-between mb-head">
              <h3 className="text-sm font-medium text-gray-700 dark:text-[rgb(var(--color-text-200))]">
                {t('export.fieldsTitle', 'Fields to export')}
              </h3>
              <button
                type="button"
                onClick={toggleAll}
                className="text-xs text-primary-600 hover:text-primary-700 dark:text-[rgb(var(--color-primary-400))] dark:hover:text-[rgb(var(--color-primary-300))]"
              >
                {allSelected
                  ? t('export.deselectAll', 'Deselect all')
                  : t('export.selectAll', 'Select all')}
              </button>
            </div>
            <div className="border rounded-lg dark:border-[rgb(var(--color-border-200))]">
              <div className="grid grid-cols-2 gap-x-field gap-y-0.5 p-tile">
                {EXPORT_FIELDS.map((field) => (
                  <Checkbox
                    key={field.key}
                    id={`export-field-${field.key}`}
                    label={t(field.labelKey, field.fallback)}
                    checked={selectedFields.has(field.key)}
                    onChange={() => toggleField(field.key)}
                    size="sm"
                    skipRegistration
                  />
                ))}
              </div>
            </div>
            <p className="mt-help text-xs text-gray-500 dark:text-[rgb(var(--color-text-500))]">
              {t('export.selectedCount', '{{selected}} of {{total}} fields selected', {
                selected: selectedFields.size,
                total: EXPORT_FIELDS.length,
              })}
            </p>
          </div>

        </div>
      </DialogContent>
    </Dialog>
  );
};

export default TicketExportDialog;
