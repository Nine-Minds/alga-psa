'use client';

import { memo } from 'react';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import TimeEntryEditForm from './time-sheet/TimeEntryEditForm';
import TimeEntryReadOnly from './time-sheet/TimeEntryReadOnly';
import { ITimeEntryWithNew, TimeInputs, Service } from './time-sheet/types';
import { TaxRegion } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TimeEntryListProps {
  id: string;
  entries: ITimeEntryWithNew[];
  services: Service[];
  taxRegions: TaxRegion[];
  timeInputs: TimeInputs;
  editingIndex: number | null;
  totalDurations: number[];
  isEditable: boolean;
  lastNoteInputRef: React.RefObject<HTMLTextAreaElement | null>;
  onSave: (index: number) => Promise<void>;
  onDelete: (index: number) => Promise<void>;
  onEdit: (index: number) => void;
  onUpdateEntry: (index: number, entry: ITimeEntryWithNew) => void;
  onUpdateTimeInputs: (inputs: TimeInputs) => void;
  onAddEntry: () => void;
  date?: Date;
  savingEntryIndex: number | null;
  disableSaveActions: boolean;
}

const TimeEntryList = memo(function TimeEntryList({
  id,
  entries,
  services,
  taxRegions,
  timeInputs,
  editingIndex,
  totalDurations,
  isEditable,
  lastNoteInputRef,
  onSave,
  onDelete,
  onEdit,
  onUpdateEntry,
  onUpdateTimeInputs,
  onAddEntry,
  date,
  savingEntryIndex,
  disableSaveActions
}: TimeEntryListProps) {
  const { t } = useTranslation('msp/time-entry');

  return (
    <div className="space-y-field">
      {entries.map((entry, index): React.JSX.Element => (
        <div key={entry?.entry_id || entry?.tempId || `entry-${index}`}>
          {editingIndex === index ? (
            <TimeEntryEditForm
              id={id}
              entry={entry}
              index={index}
              isEditable={isEditable}
              services={services}
              taxRegions={taxRegions}
              timeInputs={timeInputs}
              totalDuration={totalDurations[index] || 0}
              onSave={isEditable ? onSave : undefined}
              onDelete={onDelete}
              onUpdateEntry={onUpdateEntry}
              onUpdateTimeInputs={onUpdateTimeInputs}
              lastNoteInputRef={lastNoteInputRef}
              date={date}
              isNewEntry={entry.isNew || false}
              isSaving={savingEntryIndex === index}
              disableSave={disableSaveActions}
            />
          ) : (
            <TimeEntryReadOnly
              id={id}
              entry={entry}
              index={index}
              isEditable={isEditable}
              services={services}
              onEdit={onEdit}
              onDelete={onDelete}
            />
          )}
        </div>
      ))}
      
      {isEditable && entries.length > 0 && (
        <CreateButton
          id={`${id}-add-new-entry-btn`}
          onClick={onAddEntry}
          variant="outline"
          className="w-full"
          disabled={editingIndex !== null && entries[editingIndex]?.isNew}
          label={t('timeEntryList.actions.addEntry')}
        />
      )}
    </div>
  );
});

export default TimeEntryList;
