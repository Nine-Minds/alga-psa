'use client';

import { rmmMappingErrorMessage } from '@alga-psa/integrations/components/settings/integrations/rmmMappingErrors';
import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { buildRmmPeopleModeOptions, RmmUserContactMappingPanel } from '@alga-psa/integrations/components/settings/integrations/RmmUserContactMappingPanel';
import { RmmOrganizationClientChangeDialog } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationClientChangeDialog';
import { RmmOrganizationBillingProfileSelect } from '@alga-psa/integrations/components/settings/integrations/RmmOrganizationBillingProfileSelect';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { getAllContacts } from '@alga-psa/clients/actions';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { lookupClientsByIds, useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import type { PickerClientOption } from '@alga-psa/ui/components/AsyncClientPicker';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Switch } from '@alga-psa/ui/components/Switch';
import type { IContact, ColumnDefinition } from '@alga-psa/types';
import { RefreshCw } from 'lucide-react';
import {
  getHuntressOrganizationMappings,
  syncHuntressOrganizationMappings,
  updateHuntressOrganizationMapping,
} from '../../../../lib/actions/integrations/huntressActions';
import type { RmmOrganizationMapping } from '../../../../interfaces/rmm.interfaces';

interface Props {
  refreshKey?: number;
  onMappingChanged?: () => void;
}

function isAutoMatched(mapping: RmmOrganizationMapping): boolean {
  const metadata =
    typeof mapping.metadata === 'string'
      ? (() => {
          try {
            return JSON.parse(mapping.metadata as unknown as string);
          } catch {
            return {};
          }
        })()
      : mapping.metadata ?? {};
  return (metadata as Record<string, unknown>).auto_matched === true;
}

const HuntressOrganizationMappingManager: React.FC<Props> = ({ refreshKey, onMappingChanged }) => {
  const { t } = useTranslation('msp/integrations');
  const [mappings, setMappings] = useState<RmmOrganizationMapping[]>([]);
  // The mapped clients, resolved by id in one batch; the row pickers search on the server.
  const [knownClients, setKnownClients] = useState<PickerClientOption[]>([]);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isPending, startTransition] = useTransition();
  const { renderQuickAddContact } = useQuickAddClient();
  const [quickAddContactFor, setQuickAddContactFor] = useState<{
    mappingId: string;
    clientId: string;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [mappingsResult, contactsResult] = await Promise.all([
        getHuntressOrganizationMappings(),
        getAllContacts('active'),
      ]);
      const mappedClients = await lookupClientsByIds(
        searchClientsForPicker,
        mappingsResult.map((m) => m.client_id).filter((id): id is string => !!id),
      );
      setMappings(mappingsResult);
      setKnownClients(mappedClients);
      setContacts(contactsResult ?? []);
    } catch {
      setError(t('integrations.rmm.huntress.errors.load', { defaultValue: 'Failed to load organization mappings' }));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const handleSync = () => {
    startTransition(async () => {
      const result = await syncHuntressOrganizationMappings();
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.huntress.errors.sync', { defaultValue: 'Sync failed' })));
        return;
      }
      await load();
      onMappingChanged?.();
    });
  };

  // FR-G4: re-pointing an organization moves its devices, so confirm first.
  const [pendingClientChange, setPendingClientChange] = useState<{ mappingId: string; clientId: string | null } | null>(null);

  const handleClientChangeConfirmed = (mappingId: string, clientId: string | null) => {
    startTransition(async () => {
      const result = await updateHuntressOrganizationMapping(mappingId, {
        client_id: clientId,
        default_contact_id: null,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.huntress.errors.updateMapping', { defaultValue: 'Failed to update mapping' })));
        return;
      }
      await load();
      onMappingChanged?.();
    });
  };

  const handleDefaultContactChange = (mappingId: string, contactId: string) => {
    startTransition(async () => {
      const result = await updateHuntressOrganizationMapping(mappingId, {
        default_contact_id: contactId || null,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.huntress.errors.updateContact', { defaultValue: 'Failed to update default contact' })));
        return;
      }
      await load();
      onMappingChanged?.();
    });
  };

  const handlePeopleModeChange = (mappingId: string, mode: string) => {
    startTransition(async () => {
      const result = await updateHuntressOrganizationMapping(mappingId, {
        contact_assignment_mode: mode,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.peopleMode.updateFailed', { defaultValue: 'Failed to update the people mode' })));
        return;
      }
      await load();
      onMappingChanged?.();
    });
  };

  // F090: the profile this organization's alert tickets are attributed to.
  const handleBillingProfileChange = (mappingId: string, billingProfileId: string | null) => {
    startTransition(async () => {
      const result = await updateHuntressOrganizationMapping(mappingId, {
        billing_profile_id: billingProfileId,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.billingProfile.updateFailed', { defaultValue: 'Failed to update the billing profile' })));
        return;
      }
      await load();
      onMappingChanged?.();
    });
  };

  const peopleModeOptions = buildRmmPeopleModeOptions(t);

  const handleAutoCreateToggle = (mappingId: string, enabled: boolean) => {
    startTransition(async () => {
      const result = await updateHuntressOrganizationMapping(mappingId, {
        auto_create_tickets: enabled,
      });
      if (!result.success) {
        setError(rmmMappingErrorMessage(t, result.error, t('integrations.rmm.huntress.errors.updateMapping', { defaultValue: 'Failed to update mapping' })));
        return;
      }
      await load();
      onMappingChanged?.();
    });
  };

  const unmappedCount = mappings.filter((m) => !m.client_id).length;

  const handleClientChange = (mappingId: string, clientId: string | null) => {
    const current = mappings.find((m) => m.mapping_id === mappingId);
    if (clientId && current?.client_id && current.client_id !== clientId) {
      setPendingClientChange({ mappingId: mappingId, clientId: clientId });
      return;
    }
    void handleClientChangeConfirmed(mappingId, clientId);
  };

  const pendingClientId = pendingClientChange?.clientId ?? null;
  const { clients: pendingClients } = useClientNames(pendingClientId ? [pendingClientId] : [], searchClientsForPicker, knownClients);
  const pendingClientName = pendingClientId ? pendingClients[pendingClientId]?.client_name ?? null : null;

  const columns: ColumnDefinition<RmmOrganizationMapping>[] = [
    {
      title: t('integrations.rmm.huntress.columns.organization', { defaultValue: 'Huntress organization' }),
      dataIndex: 'external_organization_name',
      kind: 'name',
      render: (_v, mapping) => mapping.external_organization_name,
    },
    {
      title: t('integrations.rmm.huntress.columns.client', { defaultValue: 'Alga client' }),
      dataIndex: 'client_id',
      kind: 'control',
      keep: 1,
      sortable: false,
      render: (_v, mapping) => (
        <ClientPicker
          id={`huntress-client-picker-${mapping.mapping_id}`}
          searchClients={searchClientsForPicker}
          knownClients={knownClients}
          selectedClientId={mapping.client_id ?? null}
          onSelect={(clientId) => handleClientChange(mapping.mapping_id, clientId)}
          filterState="active"
          onFilterStateChange={() => {}}
          clientTypeFilter="all"
          onClientTypeFilterChange={() => {}}
        />
      ),
    },
    {
      // FR-D8: what sync does with the device's signed-in user.
      title: t('integrations.rmm.peopleMode.label', { defaultValue: 'People' }),
      dataIndex: 'contact_assignment_mode',
      kind: 'control',
      keep: 4,
      sortable: false,
      render: (_v, mapping) => (
        <CustomSelect
          id={`rmm-org-people-mode-${mapping.mapping_id}`}
          value={mapping.contact_assignment_mode ?? 'suggest'}
          onValueChange={(mode) => void handlePeopleModeChange(mapping.mapping_id, mode)}
          options={peopleModeOptions}
        />
      ),
    },
    {
      // F090: which profile this organization's alert tickets bill to.
      title: t('integrations.rmm.billingProfile.label', { defaultValue: 'Billing profile' }),
      dataIndex: 'billing_profile_id',
      kind: 'control',
      keep: 6,
      sortable: false,
      render: (_v, mapping) => (
        <RmmOrganizationBillingProfileSelect
          mappingId={mapping.mapping_id}
          clientId={mapping.client_id}
          value={(mapping as { billing_profile_id?: string | null }).billing_profile_id}
          onChange={(billingProfileId) => handleBillingProfileChange(mapping.mapping_id, billingProfileId)}
        />
      ),
    },
    {
      title: t('integrations.rmm.huntress.columns.defaultContact', { defaultValue: 'Default contact' }),
      dataIndex: 'default_contact_id',
      kind: 'control',
      keep: 5,
      sortable: false,
      render: (_v, mapping) => (
        <ContactPicker
          id={`huntress-default-contact-picker-${mapping.mapping_id}`}
          contacts={contacts}
          value={mapping.default_contact_id ?? ''}
          onValueChange={(contactId) =>
            handleDefaultContactChange(mapping.mapping_id, contactId)
          }
          clientId={mapping.client_id ?? undefined}
          disabled={!mapping.client_id}
          placeholder={t('integrations.rmm.huntress.selectContact', { defaultValue: 'Select contact' })}
          onAddNew={
            mapping.client_id
              ? () =>
                  setQuickAddContactFor({
                    mappingId: mapping.mapping_id,
                    clientId: mapping.client_id!,
                  })
              : undefined
          }
        />
      ),
    },
    {
      title: t('integrations.rmm.huntress.columns.createTickets', { defaultValue: 'Create tickets' }),
      dataIndex: 'auto_create_tickets',
      kind: 'selection',
      keep: 2,
      sortable: false,
      render: (_v, mapping) => (
        <Switch
          id={`huntress-auto-create-${mapping.mapping_id}`}
          size="sm"
          aria-label={t('integrations.rmm.huntress.columns.createTickets', { defaultValue: 'Create tickets' })}
          checked={mapping.auto_create_tickets !== false}
          onCheckedChange={(checked) => handleAutoCreateToggle(mapping.mapping_id, checked)}
        />
      ),
    },
    {
      title: t('integrations.rmm.huntress.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'mapping_id',
      kind: 'status',
      keep: 3,
      sortable: false,
      render: (_v, mapping) =>
        mapping.client_id ? (
          isAutoMatched(mapping) ? (
            <Badge variant="secondary">{t('integrations.rmm.huntress.status.autoMatched', { defaultValue: 'Auto-matched' })}</Badge>
          ) : (
            <Badge variant="default">{t('integrations.rmm.huntress.status.mapped', { defaultValue: 'Mapped' })}</Badge>
          )
        ) : (
          <Badge variant="outline">{t('integrations.rmm.huntress.status.unmapped', { defaultValue: 'Unmapped → triage' })}</Badge>
        ),
    },
  ];

  return (
    <>
    <RmmOrganizationClientChangeDialog
      mappingId={pendingClientChange?.mappingId ?? null}
      pendingClientName={pendingClientName}
      isOpen={Boolean(pendingClientChange)}
      onCancel={() => setPendingClientChange(null)}
      onConfirm={() => {
        const pending = pendingClientChange;
        setPendingClientChange(null);
        if (pending) handleClientChangeConfirmed(pending.mappingId, pending.clientId);
      }}
    />
    <SettingsSection
      id="huntress-org-mappings"
      wide
      title={t('integrations.rmm.huntress.title', { defaultValue: 'Organization mapping' })}
      description={(
        <>
          {t('integrations.rmm.huntress.description', { defaultValue: 'Map Huntress organizations to clients. Incidents for unmapped organizations go to the fallback client and triage board.' })}
          {unmappedCount > 0 ? ` ${t('integrations.rmm.huntress.unmappedSuffix', { defaultValue: '({{count}} unmapped)', count: unmappedCount })}` : ''}
        </>
      )}
      actions={(
        <Button
          id="huntress-sync-orgs"
          variant="outline"
          onClick={handleSync}
          disabled={isPending}
        >
          <RefreshCw className="mr-1 h-4 w-4" /> {t('integrations.rmm.huntress.syncButton', { defaultValue: 'Sync organizations' })}
        </Button>
      )}
    >
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {loading ? (
        <p className="text-sm text-muted-foreground">{t('integrations.rmm.huntress.loading', { defaultValue: 'Loading…' })}</p>
      ) : mappings.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('integrations.rmm.huntress.empty', { defaultValue: 'No organizations yet — click "Sync organizations".' })}
        </p>
      ) : (
        <>
          <DataTable
            id="huntress-org-mappings"
            data={mappings}
            columns={columns}
            pagination
          />
          {/* FR-D8: one Signed-in users panel per mapped organization. */}
          {mappings
            .filter((m) => m.client_id)
            .map((m) => (
              <RmmUserContactMappingPanel
                key={`signed-in-${m.mapping_id}`}
                organizationName={m.external_organization_name || m.external_organization_id}
                mappingId={m.mapping_id}
                clientId={m.client_id ?? null}
                contacts={contacts}
                idPrefix={`huntress-signed-in-${m.mapping_id}`}
              />
            ))}
        </>
      )}
    </SettingsSection>
    {renderQuickAddContact({
      isOpen: !!quickAddContactFor,
      onClose: () => setQuickAddContactFor(null),
      onContactAdded: (newContact) => {
        setContacts((prev) => {
          const i = prev.findIndex((c) => c.contact_name_id === newContact.contact_name_id);
          if (i >= 0) {
            const next = [...prev];
            next[i] = newContact;
            return next;
          }
          return [...prev, newContact];
        });
        if (quickAddContactFor) {
          handleDefaultContactChange(quickAddContactFor.mappingId, newContact.contact_name_id);
        }
        setQuickAddContactFor(null);
      },
      selectedClientId: quickAddContactFor?.clientId ?? null,
    })}
    </>
  );
};

export default HuntressOrganizationMappingManager;
