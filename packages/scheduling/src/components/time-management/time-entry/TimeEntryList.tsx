'use client';

import { memo } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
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
    <div className="space-y-4">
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
              onDelete={isEditable ? onDelete : undefined}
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
        <Button 
          id={`${id}-add-new-entry-btn`}
          onClick={onAddEntry}
          variant="outline"
          className="w-full flex items-center justify-center gap-2"
          disabled={editingIndex !== null && entries[editingIndex]?.isNew}
        >
          <Plus className="h-4 w-4" />
          {t('timeEntryList.actions.addEntry')}
        </Button>
      )}
    </div>
  );
});

export default TimeEntryList;
