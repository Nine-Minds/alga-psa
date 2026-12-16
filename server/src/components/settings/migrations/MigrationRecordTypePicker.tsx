'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Button } from '@alga-psa/ui/components/Button';
import { requiredBy, type MigrationRecordType } from '@alga-psa/migration-connectors/recordTypeSelection';
import type { MigrationJobDetails } from '@/lib/migrations/types';
import { recordTypeLabel } from './migrationUi';
import { exclusionMessage } from './migrationConversionMessages';

interface PickerProps {
  roster?: readonly MigrationRecordType[];
  pullSourceType?: MigrationJobDetails['sourceType'];
  excluded: string[];
  onChange: (excluded: string[]) => void;
  disabled: boolean;
}

export function MigrationRecordTypePicker({ roster, pullSourceType, excluded, onChange, disabled }: PickerProps) {
  const { t } = useTranslation('msp/settings');
  if (!roster?.length) return null;

  function include(item: MigrationRecordType) {
    // Selecting a child restores its parents, even after tickets were unchecked.
    const next = new Set(excluded);
    const restore = (entry: MigrationRecordType) => {
      if (!next.delete(entry.type)) return;
      for (const dependency of roster ?? []) {
        if (entry.requires.includes(dependency.type)) restore(dependency);
      }
    };
    restore(item);
    onChange([...next]);
  }

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{t('importExport.migration.selection.title')}</legend>
      <Button id="amp-tickets-time-preset" type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => onChange(roster.filter(item => !item.always &&
          !['tickets', 'ticket_comments', 'time_entries'].includes(item.type)).map(item => item.type))}>
        {t('importExport.migration.selection.preset')}
      </Button>
      <div className="grid gap-3 sm:grid-cols-2">
        {roster.map(item => {
          const dependent = requiredBy(roster, excluded, item.type);
          const locked = item.always || Boolean(dependent);
          const id = `amp-record-type-${item.type}`;
          return (
            <div key={item.type}>
              <Checkbox id={id} label={recordTypeLabel(item.type, t)} checked={locked || !excluded.includes(item.type)}
                disabled={disabled || locked} aria-describedby={`${id}-help`}
                onChange={event => event.target.checked ? include(item) : onChange([...excluded, item.type])} />
              <p id={`${id}-help`} className="pl-6 text-xs text-muted-foreground">
                {item.always ? t('importExport.migration.selection.always')
                  : dependent ? t('importExport.migration.selection.requiredBy', { name: recordTypeLabel(dependent, t) })
                    : item.type === 'ticket_comments' && pullSourceType === 'connectwise-psa-csv'
                      ? t('importExport.migration.selection.connectWisePullComments')
                      : t(`importExport.migration.selection.omit.${item.type}`)}
              </p>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

export function MigrationExclusions({ entries }: { entries: MigrationJobDetails['excludedRecordTypes'] }) {
  const { t } = useTranslation('msp/settings');
  if (!entries?.length) return null;
  return (
    <ul className="space-y-1 rounded-md border border-border p-3 text-sm">
      {entries.map(({ type, atSource }) => <li key={type}>{exclusionMessage(type, atSource, t)}</li>)}
    </ul>
  );
}
