'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { ContactGroupSelect } from '@alga-psa/ui/components/ContactGroupSelect';
import { getErrorMessage, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  listClientContactGroupOptions,
  setClientDefaultContactGroup,
  type ClientContactGroupOption,
} from '../../../actions/contactGroupActions';
import { isContactGroupError } from './contactGroupsResult';

export interface ClientDefaultContactGroupFieldProps {
  clientId: string;
  /** Changes when the client's groups changed elsewhere on the screen. */
  revision?: number;
  onChanged?: () => void;
  /** Absent where the Contact groups tab is not on the screen. */
  onOpenGroupsTab?: () => void;
}

/** The group new tickets of a client start with; the same value as the star on the Contact groups tab. */
export default function ClientDefaultContactGroupField({
  clientId,
  revision = 0,
  onChanged,
  onOpenGroupsTab,
}: ClientDefaultContactGroupFieldProps) {
  const { t } = useTranslation('msp/clients');
  const [loaded, setLoaded] = useState<{ clientId: string; groups: ClientContactGroupOption[]; canManage: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    listClientContactGroupOptions(clientId)
      .then((result) => {
        if (cancelled) return;
        if (isContactGroupError(result)) {
          // Without permission to read contacts there is nothing to offer here.
          setLoaded(null);
          setError(isActionPermissionError(result) ? null : getErrorMessage(result));
          return;
        }
        setError(null);
        setLoaded({ clientId, ...result });
      })
      .catch((loadError) => {
        console.error('Failed to load contact groups:', loadError);
        if (!cancelled) setError(t('clientDetails.contactGroups.loadError'));
      });
    return () => { cancelled = true; };
    // `t` changes identity with the language only; a reload is not needed for that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, revision]);

  const save = async (groupId: string | null) => {
    setIsSaving(true);
    try {
      const result = await setClientDefaultContactGroup(clientId, groupId);
      if (isContactGroupError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setLoaded((current) => current && {
        ...current,
        groups: current.groups.map((group) => ({ ...group, is_client_default: group.group_id === groupId })),
      });
      toast.success(t('clientDetails.contactGroups.defaultSaved'));
      onChanged?.();
    } catch (saveError) {
      console.error('Failed to save the default contact group:', saveError);
      toast.error(t('clientDetails.contactGroups.defaultFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  const current = loaded?.clientId === clientId ? loaded : null;
  if (!current && !error) return null;

  return (
    <div id="client-default-contact-group" className="space-y-label">
      <label
        htmlFor="client-default-contact-group-select"
        className="text-sm text-[rgb(var(--color-text-700))] font-medium"
      >
        {t('clientDetails.defaultContactGroup.label')}
      </label>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {current && (
        <ContactGroupSelect
          id="client-default-contact-group-select"
          options={current.groups.map((group) => ({
            group_id: group.group_id,
            mailable_count: group.mailable_count,
            label: t('clientDetails.defaultContactGroup.option', { name: group.name, count: group.member_count }),
          }))}
          value={current.groups.find((group) => group.is_client_default)?.group_id ?? null}
          unknownLabel=""
          noneLabel={t('clientDetails.defaultContactGroup.none')}
          nobodyNotifiedText={t('clientDetails.defaultContactGroup.nobodyNotified')}
          onChange={(groupId) => void save(groupId)}
          disabled={!current.canManage || isSaving}
          emptyState={(
            <div className="space-y-head">
              <p className="text-sm text-[rgb(var(--color-text-500))]">{t('clientDetails.defaultContactGroup.empty')}</p>
              {onOpenGroupsTab && (
                <Button
                  id="client-default-contact-group-open-groups-tab"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onOpenGroupsTab}
                >
                  {t('clientDetails.defaultContactGroup.openGroups')}
                </Button>
              )}
            </div>
          )}
        >
          <p className="mt-fact text-xs text-[rgb(var(--color-text-500))]">{t('clientDetails.defaultContactGroup.help')}</p>
        </ContactGroupSelect>
      )}
    </div>
  );
}
