'use client';

import React, { useEffect, useMemo, useState } from 'react';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketContactGroupOption } from '../../actions/clientLookupActions';

const NO_GROUP_VALUE = 'none';

export interface TicketContactGroupFieldProps {
  id: string;
  clientId: string | null | undefined;
  boardId?: string | null;
  value: string | null | undefined;
  /** The saved group's name, shown until (or unless) the options resolve it. */
  valueName?: string | null;
  onChange: (groupId: string | null) => void;
  loadOptions: (clientId: string, boardId?: string | null) => Promise<TicketContactGroupOption[]>;
  disabled?: boolean;
  className?: string;
}

/**
 * A client's contact groups as one optional ticket field, next to the requester and never instead
 * of them. Renders nothing while the client has no groups and the ticket carries none.
 */
export function TicketContactGroupField({
  id,
  clientId,
  boardId,
  value,
  valueName,
  onChange,
  loadOptions,
  disabled,
  className,
}: TicketContactGroupFieldProps): React.JSX.Element | null {
  const { t } = useTranslation('features/tickets');
  const [loaded, setLoaded] = useState<{ clientId: string; groups: TicketContactGroupOption[] } | null>(null);

  useEffect(() => {
    if (!clientId) {
      setLoaded(null);
      return;
    }
    let cancelled = false;
    loadOptions(clientId, boardId ?? null)
      .then((groups) => {
        if (!cancelled) setLoaded({ clientId, groups });
      })
      .catch((error) => {
        console.error('[TicketContactGroupField] Failed to load contact groups:', error);
        if (!cancelled) setLoaded({ clientId, groups: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [clientId, boardId, loadOptions]);

  // A board change keeps the previous counts on screen; another client's groups never are.
  const groups = useMemo(
    () => (loaded && loaded.clientId === clientId ? loaded.groups : []),
    [loaded, clientId],
  );
  const selected = value ? groups.find((group) => group.group_id === value) : undefined;

  const options = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      { value: NO_GROUP_VALUE, label: t('contactGroup.none', 'None') },
      ...groups.map((group) => ({
        value: group.group_id,
        label: t('contactGroup.optionWithCount', {
          name: group.name,
          count: group.member_count,
          defaultValue_one: '{{name}} ({{count}} member)',
          defaultValue: '{{name}} ({{count}} members)',
        }),
      })),
    ];
    if (value && !selected) {
      list.push({ value, label: valueName || t('filters.unknownContactGroup', 'Unknown group') });
    }
    return list;
  }, [groups, selected, t, value, valueName]);

  if (!clientId || (groups.length === 0 && !value)) return null;

  return (
    <div className={className}>
      <CustomSelect
        id={id}
        label={t('fields.contactGroup', 'Contact group')}
        options={options}
        value={value ?? NO_GROUP_VALUE}
        onValueChange={(next) => onChange(next === NO_GROUP_VALUE ? null : next)}
        disabled={disabled}
        className="w-full"
      />
      {selected && selected.mailable_count === 0 ? (
        <p id={`${id}-nobody-notified`} className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
          {t('contactGroup.nobodyNotified', 'Nobody will be notified')}
        </p>
      ) : null}
      {selected && selected.portal_blocked_count > 0 ? (
        <p id={`${id}-portal-blocked`} className="mt-1 text-xs text-[rgb(var(--color-text-500))]">
          {t('contactGroup.portalBlocked', {
            count: selected.portal_blocked_count,
            defaultValue_one: '{{count}} member cannot open this ticket in the portal',
            defaultValue: '{{count}} members cannot open this ticket in the portal',
          })}
        </p>
      ) : null}
    </div>
  );
}

export default TicketContactGroupField;
