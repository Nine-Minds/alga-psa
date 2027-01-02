'use client';

import React from 'react';
import useSWR from 'swr';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getContactSharedWorkspaces } from '../actions/assetGroupActions';
import { useAssetStatusRegistry } from './shared/useAssetStatusOptions';
import { assetStatusLabel } from '../lib/assetStatus';
import { HolderEquipmentSection } from './equipment/HolderEquipmentSection';

/**
 * F060 / F061 / FR-E12: the contact page's Equipment tile — open holdings
 * from the `checkouts` ledger (held assets, license seats, accessories, and
 * components via held assets), plus the shared workspaces the contact uses
 * and a link to the printable equipment-held sheet.
 *
 * Injected into `ContactBentoLayout` through its `assetsSlot` prop: the clients
 * package cannot depend on the assets package, the same reason the create-ticket
 * href is prebuilt by the page.
 */
export function ContactAssetsSection({ contactId, id = 'contact-assets' }: { contactId: string; id?: string }) {
  const { t } = useTranslation('msp/assets');
  // F021: a custom status reads as its registry label here too, not its slug.
  const { statuses: assetStatuses } = useAssetStatusRegistry();

  const { data: workspaces } = useSWR(
    contactId ? ['contact', contactId, 'shared-workspaces'] : null,
    async ([, cid]) => {
      const result = await getContactSharedWorkspaces(cid);
      return Array.isArray(result) ? result : [];
    }
  );

  const hasWorkspaces = (workspaces?.length ?? 0) > 0;

  const sharedWorkspacesFooter = hasWorkspaces ? (
    <div className="mt-block border-t border-[rgb(var(--color-border-100))] pt-block">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]">
        {t('contactAssets.sharedWorkspaces', { defaultValue: 'Shared workspaces' })}
      </div>
      <div className="divide-y divide-[rgb(var(--color-border-100))]">
        {(workspaces ?? []).map((group) => (
          <div
            key={group.group_id}
            id={`${id}-workspace-${group.group_id}`}
            className="flex items-center justify-between gap-block py-list-row text-sm"
          >
            <span className="truncate font-medium text-[rgb(var(--color-text-800))]">{group.name}</span>
            <span className="flex-shrink-0 text-xs text-[rgb(var(--color-text-500))]">
              {[
                group.location_name,
                t('contactAssets.memberCount', {
                  defaultValue_one: '{{count}} asset',
                  defaultValue_other: '{{count}} assets',
                  count: group.member_count ?? 0,
                }),
              ].filter(Boolean).join(' · ')}
            </span>
          </div>
        ))}
      </div>
    </div>
  ) : null;

  return (
    <HolderEquipmentSection
      holderKind="contact"
      holderId={contactId}
      id={id}
      title={t('contactAssets.title', { defaultValue: 'Equipment' })}
      variant="tile"
      formatAssetStatus={(row) => assetStatusLabel(t, row.asset_status, assetStatuses)}
      extraFooter={sharedWorkspacesFooter}
      suppressEmptyCollapse={hasWorkspaces}
    />
  );
}

export default ContactAssetsSection;
