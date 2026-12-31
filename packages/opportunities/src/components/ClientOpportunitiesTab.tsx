'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ClientLifecycleStatus, IOpportunityListItem } from '@alga-psa/types';
import { createOpportunity, listOpportunities } from '../actions';
import { PipelineList } from './pipeline/PipelineList';
import { CreateOpportunityDialog, type CreateOpportunityInput } from './dialogs/CreateOpportunityDialog';

/**
 * The Opportunities tab on client detail: this client's deals plus a
 * create shortcut with the client already fixed.
 */
export function ClientOpportunitiesTab({
  clientId,
  clientName,
  clientLifecycleStatus,
  onOpen,
}: {
  clientId: string;
  clientName: string;
  clientLifecycleStatus?: ClientLifecycleStatus | null;
  /** Host override so the deal opens in a drawer instead of leaving the client screen. */
  onOpen?: (opportunityId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation('msp/opportunities');
  const router = useRouter();
  const [items, setItems] = useState<IOpportunityListItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await listOpportunities({ status: 'all', client_id: clientId, page: 1, page_size: 100 });
      setItems(result.data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [clientId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDeal = useCallback(
    (opportunityId: string) => {
      if (onOpen) {
        void onOpen(opportunityId);
        return;
      }
      router.push(`/msp/opportunities/${opportunityId}`);
    },
    [onOpen, router],
  );

  const handleCreate = async (input: CreateOpportunityInput) => {
    try {
      const created = await createOpportunity(input);
      toast.success(t('opportunities.toast.created', 'Opportunity created'));
      openDeal((created as { opportunity_id: string }).opportunity_id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  return (
    <div id={`client-opportunities-tab-${clientId}`}>
      <div className="mb-field flex justify-end">
        <CreateButton id="client-opportunities-new" size="sm" onClick={() => setCreateOpen(true)} label={t('opportunities.add', 'Add opportunity')} />
      </div>
      {loaded && items.length === 0 ? (
        <EmptyState
          title={t('opportunities.clientTab.emptyTitle', 'No opportunities for this client yet')}
          description={t('opportunities.clientTab.emptyBody', 'Create one to start tracking new work for this client.')}
        />
      ) : (
        <PipelineList items={items} onOpen={openDeal} onValuesChanged={load} />
      )}
      <CreateOpportunityDialog
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        lockedClient={{ client_id: clientId, client_name: clientName, lifecycle_status: clientLifecycleStatus }}
        onSubmit={handleCreate}
      />
    </div>
  );
}
