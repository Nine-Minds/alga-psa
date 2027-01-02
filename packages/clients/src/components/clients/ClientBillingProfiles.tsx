'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Pencil, Star, Archive, Trash2, RotateCcw, Settings2, Merge } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { Badge } from '@alga-psa/ui/components/Badge';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  archiveClientBillingProfile,
  createClientBillingProfile,
  deleteClientBillingProfile,
  getClientBillingProfiles,
  renameClientBillingProfile,
  setDefaultClientBillingProfile,
  unarchiveClientBillingProfile,
  type ClientBillingProfile,
} from '../../actions/clientBillingProfileActions';
import { ClientBillingProfileSettings } from './ClientBillingProfileSettings';
import type { AutopayOverviewResult } from '@alga-psa/types';
import { ClientAutopaySettings } from './ClientAutopaySettings';
import { AlgaPayBillingProfileAutopay } from './AlgaPayBillingProfileAutopay';
import MergeClientsDialog from './MergeClientsDialog';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';

/**
 * Billing profiles on the client detail page (F035–F041).
 *
 * A billing profile is a billing dimension orthogonal to the client tree:
 * contracts, contract lines, locations, tickets, and projects point at one, and
 * every generated charge resolves exactly one. The section is always shown
 * here — this is where a second profile gets created, so it cannot hide behind
 * "the client has more than one profile" the way the pickers do. Everything
 * *downstream* stays invisible until a second profile exists (decision D6).
 */

interface ClientBillingProfilesProps {
  clientId: string;
  /** Preloaded by the billing-setup bundle; absent callers fetch their own. */
  initialProfiles?: ClientBillingProfile[];
  initialAutopayByProfileId?: Partial<Record<string, AutopayOverviewResult>>;
  /** A profile, its settings or the choice of default was saved. */
  onChanged?: () => void;
  /** Without billing:update profiles and their settings are shown but cannot be changed. */
  readOnly?: boolean;
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const ClientBillingProfiles: React.FC<ClientBillingProfilesProps> = ({ clientId, initialProfiles, initialAutopayByProfileId, onChanged, readOnly = false }) => {
  const { t } = useTranslation('msp/clients');
  const { enabled: algaPayEnabled } = useFeatureFlag('alga-pay', { defaultValue: false });
  const [profiles, setProfiles] = useState<ClientBillingProfile[]>(initialProfiles ?? []);
  const [isLoading, setIsLoading] = useState(!initialProfiles);
  // Autopay overviews from the bundle are only valid until the first reload.
  const [autopayInitial, setAutopayInitial] = useState(initialAutopayByProfileId);
  const hasInitialProfilesRef = React.useRef(!!initialProfiles);
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null);
  const [newProfileName, setNewProfileName] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [settingsProfileId, setSettingsProfileId] = useState<string | null>(null);
  const [isMergeOpen, setIsMergeOpen] = useState(false);

  const reload = useCallback(async () => {
    setIsLoading(true);
    try {
      const result = await getClientBillingProfiles(clientId, { includeInactive: true });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      setProfiles(result);
      setAutopayInitial(undefined);
    } catch (error) {
      // The action can also *throw* (e.g. withAuth rejects before the action
      // body runs). Swallowing it into the toast keeps the promise returned by
      // this callback settled — otherwise an unauthenticated render surfaces
      // as an unhandled rejection instead of an error message.
      toast.error(getErrorMessage(error));
    } finally {
      setIsLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    if (hasInitialProfilesRef.current) {
      hasInitialProfilesRef.current = false;
      return;
    }
    void reload();
  }, [reload]);

  const run = useCallback(
    async (
      profileId: string | null,
      action: () => Promise<unknown>,
      successMessage: string,
    ) => {
      setBusyProfileId(profileId);
      try {
        const result = await action();
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
          return false;
        }
        toast.success(successMessage);
        onChanged?.();
        await reload();
        return true;
      } catch (error) {
        toast.error(getErrorMessage(error));
        return false;
      } finally {
        setBusyProfileId(null);
      }
    },
    [reload, onChanged],
  );

  const handleCreate = async () => {
    const name = newProfileName.trim();
    if (!name) return;
    setIsCreating(true);
    const created = await run(
      null,
      () => createClientBillingProfile({ clientId, name }),
      t('clientBillingProfiles.created', { name, defaultValue: 'Billing profile "{{name}}" created' }),
    );
    setIsCreating(false);
    if (created) setNewProfileName('');
  };

  const handleRename = async (profile: ClientBillingProfile) => {
    const name = editingName.trim();
    if (!name || name === profile.name) {
      setEditingProfileId(null);
      return;
    }
    const renamed = await run(
      profile.billing_profile_id,
      () => renameClientBillingProfile({ clientId, billingProfileId: profile.billing_profile_id, name }),
      t('clientBillingProfiles.renamed', { defaultValue: 'Billing profile renamed' }),
    );
    if (renamed) setEditingProfileId(null);
  };

  const activeProfiles = profiles.filter((profile) => profile.is_active);
  const archivedProfiles = profiles.filter((profile) => !profile.is_active);

  return (
    <Card className="mt-block">
      <CardHeader>
        <CardTitle>{t('clientBillingProfiles.title', { defaultValue: 'Billing profiles' })}</CardTitle>
        <p className="text-sm text-gray-500">
          {t('clientBillingProfiles.description', {
            defaultValue:
              'Bill separate sites, entities, or facilities within this client. Charges are attributed to a profile through the contract, contract line, or work item they come from; anything unassigned falls back to the default profile.',
          })}
        </p>
      </CardHeader>
      <CardContent className="space-y-field">
        {isLoading ? (
          <p className="text-sm text-gray-500">{t('clientBillingProfiles.loading', { defaultValue: 'Loading billing profiles…' })}</p>
        ) : (
          <ul className="divide-y divide-gray-200 rounded-md border border-gray-200">
            {activeProfiles.map((profile) => {
              const isBusy = busyProfileId === profile.billing_profile_id;
              const isEditing = editingProfileId === profile.billing_profile_id;
              return (
                <li key={profile.billing_profile_id} className="px-tile-x py-list-row">
                  <div className="flex items-center justify-between gap-toolbar">
                  <div className="flex min-w-0 flex-1 items-center gap-toolbar">
                    {isEditing ? (
                      <Input
                        id={`billing-profile-name-${profile.billing_profile_id}`}
                        value={editingName}
                        onChange={(event) => setEditingName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') void handleRename(profile);
                          if (event.key === 'Escape') setEditingProfileId(null);
                        }}
                        autoFocus
                        className="max-w-xs"
                      />
                    ) : (
                      <span className="truncate text-sm font-medium">{profile.name}</span>
                    )}
                    {profile.is_default && (
                      <Badge variant="default-muted" className="shrink-0">
                        {t('clientBillingProfiles.defaultBadge', { defaultValue: 'Default' })}
                      </Badge>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-toolbar">
                    {isEditing ? (
                      <>
                        <Button
                          id={`cancel-billing-profile-${profile.billing_profile_id}`}
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditingProfileId(null)}
                        >
                          {t('common.actions.cancel', { defaultValue: 'Cancel' })}
                        </Button>
                        <Button
                          id={`save-billing-profile-${profile.billing_profile_id}`}
                          size="sm"
                          variant="default"
                          disabled={isBusy}
                          onClick={() => void handleRename(profile)}
                        >
                          {t('common:actions.save')}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          id={`settings-billing-profile-${profile.billing_profile_id}`}
                          size="icon"
                          variant="ghost"
                          title={t('clientBillingProfiles.settings', { defaultValue: 'Billing settings' })}
                          disabled={isBusy}
                          onClick={() =>
                            setSettingsProfileId((current) =>
                              current === profile.billing_profile_id
                                ? null
                                : profile.billing_profile_id,
                            )
                          }
                        >
                          <Settings2 className="h-4 w-4" />
                        </Button>
                        <Button
                          id={`rename-billing-profile-${profile.billing_profile_id}`}
                          size="icon"
                          variant="ghost"
                          title={t('clientBillingProfiles.rename', { defaultValue: 'Rename' })}
                          disabled={isBusy || readOnly}
                          onClick={() => {
                            setEditingProfileId(profile.billing_profile_id);
                            setEditingName(profile.name);
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        {!profile.is_default && (
                          <Button
                            id={`default-billing-profile-${profile.billing_profile_id}`}
                            size="icon"
                            variant="ghost"
                            title={t('clientBillingProfiles.makeDefault', { defaultValue: 'Make default' })}
                            disabled={isBusy || readOnly}
                            onClick={() =>
                              void run(
                                profile.billing_profile_id,
                                () =>
                                  setDefaultClientBillingProfile({
                                    clientId,
                                    billingProfileId: profile.billing_profile_id,
                                  }),
                                t('clientBillingProfiles.madeDefault', { name: profile.name, defaultValue: '"{{name}}" is now the default billing profile' }),
                              )
                            }
                          >
                            <Star className="h-4 w-4" />
                          </Button>
                        )}
                        {!profile.is_default && (
                          <Button
                            id={`archive-billing-profile-${profile.billing_profile_id}`}
                            size="icon"
                            variant="ghost"
                            title={t('clientBillingProfiles.archive', { defaultValue: 'Archive' })}
                            disabled={isBusy || readOnly}
                            onClick={() =>
                              void run(
                                profile.billing_profile_id,
                                () =>
                                  archiveClientBillingProfile({
                                    clientId,
                                    billingProfileId: profile.billing_profile_id,
                                  }),
                                t('clientBillingProfiles.archived', { name: profile.name, defaultValue: '"{{name}}" archived' }),
                              )
                            }
                          >
                            <Archive className="h-4 w-4" />
                          </Button>
                        )}
                        {!profile.is_default && (
                          <Button
                            id={`delete-billing-profile-${profile.billing_profile_id}`}
                            size="icon"
                            variant="ghost"
                            title={t('clientBillingProfiles.delete', { defaultValue: 'Delete' })}
                            disabled={isBusy || readOnly}
                            onClick={() =>
                              void run(
                                profile.billing_profile_id,
                                () =>
                                  deleteClientBillingProfile({
                                    clientId,
                                    billingProfileId: profile.billing_profile_id,
                                  }),
                                t('clientBillingProfiles.deleted', { name: profile.name, defaultValue: '"{{name}}" deleted' }),
                              )
                            }
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                  </div>
                  {settingsProfileId === profile.billing_profile_id && (
                    <div className="mt-block">
                      <ClientBillingProfileSettings
                        clientId={clientId}
                        billingProfileId={profile.billing_profile_id}
                        onSaved={onChanged}
                        readOnly={readOnly}
                      />
                    </div>
                  )}
                  <ClientAutopaySettings clientId={clientId} billingProfileId={profile.billing_profile_id} profileName={profile.name} initialOverview={autopayInitial?.[profile.billing_profile_id]} />
                  {algaPayEnabled && (
                    <AlgaPayBillingProfileAutopay
                      clientId={clientId}
                      billingProfileId={profile.billing_profile_id}
                      profileName={profile.name}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {archivedProfiles.length > 0 && (
          <div>
            <h4 className="mb-head text-xs font-medium uppercase tracking-wide text-gray-500">
              {t('clientBillingProfiles.archivedHeading', { defaultValue: 'Archived' })}
            </h4>
            <ul className="divide-y divide-gray-200 rounded-md border border-gray-200">
              {archivedProfiles.map((profile) => (
                <li
                  key={profile.billing_profile_id}
                  className="flex items-center justify-between px-tile-x py-list-row"
                >
                  <span className="truncate text-sm text-gray-500">{profile.name}</span>
                  <Button
                    id={`restore-billing-profile-${profile.billing_profile_id}`}
                    size="icon"
                    variant="ghost"
                    title={t('clientBillingProfiles.restore', { defaultValue: 'Restore' })}
                    disabled={readOnly || busyProfileId === profile.billing_profile_id}
                    onClick={() =>
                      void run(
                        profile.billing_profile_id,
                        () =>
                          unarchiveClientBillingProfile({
                            clientId,
                            billingProfileId: profile.billing_profile_id,
                          }),
                        t('clientBillingProfiles.restored', { name: profile.name, defaultValue: '"{{name}}" restored' }),
                      )
                    }
                  >
                    <RotateCcw className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex items-end gap-toolbar">
          <Input
            id="new-billing-profile-name"
            disabled={readOnly}
            label={t('clientBillingProfiles.addLabel', { defaultValue: 'Add a billing profile' })}
            placeholder={t('clientBillingProfiles.addPlaceholder', { defaultValue: 'e.g. North Plant' })}
            value={newProfileName}
            onChange={(event) => setNewProfileName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void handleCreate();
            }}
            className="max-w-xs"
          />
          <CreateButton
            id="create-billing-profile-btn"
            type="button"
            variant="secondary"
            disabled={readOnly || isCreating || !newProfileName.trim()}
            onClick={() => void handleCreate()}
            label={t('clientBillingProfiles.addButton', { defaultValue: 'Add profile' })}
          />
        </div>

        {/* The other way a profile comes into existence: an existing client
            that was only ever separate because profiles did not exist yet. */}
        <div className="flex items-center justify-between gap-toolbar rounded-md border border-dashed border-gray-300 px-tile-x py-tile-y">
          <p className="text-sm text-gray-600">
            {t('clientBillingProfiles.mergeHelp', {
              defaultValue:
                'Already track a site or entity as its own client? Merge it in and it becomes a billing profile here, keeping its invoices and history.',
            })}
          </p>
          <Button
            id="merge-client-into-profile-btn"
            type="button"
            variant="outline"
            onClick={() => setIsMergeOpen(true)}
          >
            <Merge className="h-4 w-4" />
            {t('clientBillingProfiles.mergeButton', { defaultValue: 'Merge a client in' })}
          </Button>
        </div>

        <MergeClientsDialog
          isOpen={isMergeOpen}
          onClose={() => setIsMergeOpen(false)}
          targetClientId={clientId}
          onMerged={() => {
            onChanged?.();
            void reload();
          }}
        />
      </CardContent>
    </Card>
  );
};

export default ClientBillingProfiles;
