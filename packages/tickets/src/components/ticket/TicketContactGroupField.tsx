'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { ContactGroupSelect } from '@alga-psa/ui/components/ContactGroupSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketContactGroupOption } from '../../actions/clientLookupActions';

export interface TicketContactGroupFieldProps {
  id: string;
  clientId: string | null | undefined;
  boardId?: string | null;
  value: string | null | undefined;
  /** The saved group's name, shown until (or unless) the options resolve it. */
  valueName?: string | null;
  onChange: (groupId: string | null) => void;
  loadOptions: (clientId: string, boardId?: string | null) => Promise<TicketContactGroupOption[]>;
  /** Told the client's groups once they are read; an empty list also when reading them failed. */
  onOptionsLoaded?: (clientId: string, groups: TicketContactGroupOption[]) => void;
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
  onOptionsLoaded,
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
        if (cancelled) return;
        setLoaded({ clientId, groups });
        onOptionsLoaded?.(clientId, groups);
      })
      .catch((error) => {
        console.error('[TicketContactGroupField] Failed to load contact groups:', error);
        if (cancelled) return;
        setLoaded({ clientId, groups: [] });
        onOptionsLoaded?.(clientId, []);
      });
    return () => {
      cancelled = true;
    };
  }, [clientId, boardId, loadOptions, onOptionsLoaded]);

  // A board change keeps the previous counts on screen; another client's groups never are.
  const groups = useMemo(
    () => (loaded && loaded.clientId === clientId ? loaded.groups : []),
    [loaded, clientId],
  );
  const selected = value ? groups.find((group) => group.group_id === value) : undefined;

  const options = useMemo(
    () => groups.map((group) => ({
      group_id: group.group_id,
      mailable_count: group.mailable_count,
      label: t('contactGroup.optionWithCount', {
        name: group.name,
        count: group.member_count,
        defaultValue_one: '{{name}} ({{count}} member)',
        defaultValue: '{{name}} ({{count}} members)',
      }),
    })),
    [groups, t],
  );

  if (!clientId) return null;

  return (
    <ContactGroupSelect
      id={id}
      label={t('fields.contactGroup', 'Contact group')}
      options={options}
      value={value}
      unknownLabel={valueName || t('filters.unknownContactGroup', 'Unknown group')}
      noneLabel={t('contactGroup.none', 'None')}
      nobodyNotifiedText={t('contactGroup.nobodyNotified', 'Nobody will be notified')}
      onChange={onChange}
      disabled={disabled}
      className={className}
    >
      {selected && selected.portal_blocked_count > 0 ? (
        <p id={`${id}-portal-blocked`} className="mt-fact text-xs text-[rgb(var(--color-text-500))]">
          {t('contactGroup.portalBlocked', {
            count: selected.portal_blocked_count,
            defaultValue_one: '{{count}} member cannot open this ticket in the portal',
            defaultValue: '{{count}} members cannot open this ticket in the portal',
          })}
        </p>
      ) : null}
    </ContactGroupSelect>
  );
}

export default TicketContactGroupField;
