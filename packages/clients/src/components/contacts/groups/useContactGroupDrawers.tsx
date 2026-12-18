'use client';

import React, { useCallback } from 'react';
import type { IContactGroup } from '@alga-psa/types';
import { useDrawer } from '@alga-psa/ui';
import { getContactGroupById } from '@alga-psa/clients/actions';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ContactGroupEditForm } from './ContactGroupEditForm';
import { ContactGroupQuickView } from './ContactGroupQuickView';

const isActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

export interface ContactGroupDrawerOptions {
  /** Called with the refreshed group after a save or an icon change. */
  onChanged?: (group: IContactGroup) => void;
  canManage?: boolean;
  defaultCountry?: string;
}

type OpenGroupDrawer = (groupId: string, options?: ContactGroupDrawerOptions) => Promise<void>;

/**
 * Quick view and edit for a contact group in the shared drawer, opened from
 * just an id like the contact drawers. Both always load the group fresh so
 * member order, phones and icons are never stale.
 */
export function useContactGroupDrawers(): { openQuickView: OpenGroupDrawer; openEdit: OpenGroupDrawer } {
  const { openDrawer, replaceDrawer, closeDrawer } = useDrawer();
  const { t } = useTranslation('msp/contacts');

  const loadInto = useCallback(async (
    groupId: string,
    render: (group: IContactGroup) => React.ReactNode,
  ) => {
    openDrawer(
      <div className="p-4 text-sm text-[rgb(var(--color-text-600))]">
        {t('contactGroupDrawer.loading', { defaultValue: 'Loading group...' })}
      </div>,
    );
    try {
      const result = await getContactGroupById(groupId);
      if (isActionError(result)) {
        replaceDrawer(<div className="p-4 text-sm text-[rgb(var(--color-destructive))]">{getErrorMessage(result)}</div>);
        return;
      }
      replaceDrawer(render(result as IContactGroup));
    } catch (error) {
      console.error('Error loading contact group:', error);
      replaceDrawer(
        <div className="p-4 text-sm text-[rgb(var(--color-destructive))]">
          {t('contactGroupDrawer.loadFailed', { defaultValue: 'Failed to load group.' })}
        </div>,
      );
    }
  }, [openDrawer, replaceDrawer, t]);

  const renderEdit = useCallback((group: IContactGroup, options?: ContactGroupDrawerOptions) => (
    <ContactGroupEditForm
      group={group}
      onAvatarChange={(avatarUrl) => options?.onChanged?.({ ...group, avatarUrl })}
      onSaved={(saved) => {
        options?.onChanged?.(saved);
        closeDrawer();
      }}
      onCancel={() => closeDrawer()}
    />
  ), [closeDrawer]);

  const openEdit = useCallback<OpenGroupDrawer>(
    (groupId, options) => loadInto(groupId, (group) => renderEdit(group, options)),
    [loadInto, renderEdit],
  );

  const openQuickView = useCallback<OpenGroupDrawer>(
    (groupId, options) => loadInto(groupId, (group) => (
      <ContactGroupQuickView
        group={group}
        canManage={options?.canManage}
        defaultCountry={options?.defaultCountry}
        onEdit={() => replaceDrawer(renderEdit(group, options))}
      />
    )),
    [loadInto, renderEdit, replaceDrawer],
  );

  return { openQuickView, openEdit };
}
