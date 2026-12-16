'use client';

import React, { useCallback } from 'react';
import { useDrawer } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getContactByContactNameId } from '@alga-psa/clients/actions';
import { getCurrentUserAsync } from '../../../lib/usersHelpers';
import dynamic from 'next/dynamic';

// Lazy: keeps the editor-heavy ContactQuickView out of the initial client graph.
const ContactQuickView = dynamic(() => import('./ContactQuickView'), { ssr: false });

/**
 * Open a contact's quick view in the shared drawer from just an id — one hop
 * to full contact details instead of contacts-list → row → quick view.
 */
export function useContactQuickViewDrawer(): (
  contactId: string,
  options?: { onChangesSaved?: () => void },
) => Promise<void> {
  const { openDrawer, replaceDrawer } = useDrawer();
  const { t } = useTranslation('msp/clients');

  return useCallback(async (contactId, options) => {
    openDrawer(
      <div className="p-4 text-sm text-gray-600">
        {t('contacts.quickView.loading', { defaultValue: 'Loading contact...' })}
      </div>
    );
    try {
      const [contact, currentUser] = await Promise.all([
        getContactByContactNameId(contactId),
        getCurrentUserAsync(),
      ]);

      if (!contact || !currentUser) {
        replaceDrawer(
          <div className="p-4 text-sm text-gray-600">
            {t('contacts.quickView.notFound', { defaultValue: 'Contact not found.' })}
          </div>
        );
        return;
      }

      replaceDrawer(
        <ContactQuickView
          contact={contact}
          clientName={contact.client_name ?? null}
          userId={currentUser.user_id}
          onChangesSaved={options?.onChangesSaved}
        />
      );
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : t('contacts.quickView.loadFailed', { defaultValue: 'Failed to load contact.' });
      replaceDrawer(<div className="p-4 text-sm text-red-600">{message}</div>);
    }
  }, [openDrawer, replaceDrawer, t]);
}
