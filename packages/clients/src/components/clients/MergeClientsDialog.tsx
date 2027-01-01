'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, Loader2 } from 'lucide-react';
import type { IClient } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import {
  applyClientMergeAccountingRemap,
  mergeClientIntoParent,
  previewClientMerge,
  type ClientMergePreview,
} from '../../actions/clientMergeActions';
import { getClientById } from '../../actions/queryActions';
import { searchClientsForPicker } from '../../actions/clientPickerActions';
import type { ContractDateChoice } from '../../lib/clientMergePlan';
import { LineCycleChangeItems } from './LineCycleChangeItems';

/**
 * Absorbing a client into another as a billing profile.
 *
 * The wizard exists because this operation is irreversible and touches
 * everything a client owns. Nothing is written until the last step, the
 * penultimate step is a dry run against real data, and the confirmation is a
 * typed client name rather than a button that happens to be red. Each
 * intermediate step exists because it asks a question only the operator can
 * answer: which profile a contact belongs to, whether a contract keeps its
 * dates, and whether an accounting mapping should follow.
 */

type WizardStep = 'select' | 'contacts' | 'contracts' | 'assets' | 'options' | 'confirm' | 'accounting';

// FR-G3: the assets step sits between contracts and the options/confirm pair,
// because the billing choice it asks for governs what the confirm step is
// about to do.
const STEP_ORDER: WizardStep[] = ['select', 'contacts', 'contracts', 'assets', 'options', 'confirm'];

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface MergeClientsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** The client the merge was launched from; pre-selected as the destination. */
  targetClientId: string;
  onMerged?: () => void;
}

interface ContractChoiceState {
  choice: ContractDateChoice;
  cutoverDate: string;
}

interface ContactAssignmentState {
  billingProfileId: string;
  /** A label — who runs this segment. At most one contact per profile. */
  isManager: boolean;
  /** The portal grant, separate and opt-in (Q6). */
  canViewProfileTickets: boolean;
}

const toDate = (value: string | null | undefined): Date | undefined => {
  if (!value) return undefined;
  const parsed = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

const toIsoDate = (value: Date): string => value.toISOString().slice(0, 10);

export const MergeClientsDialog: React.FC<MergeClientsDialogProps> = ({
  isOpen,
  onClose,
  targetClientId: initialTargetClientId,
  onMerged,
}) => {
  const { t } = useTranslation('msp/clients');
  const [step, setStep] = useState<WizardStep>('select');
  // FR-G2: the default keeps today's behaviour — the merged site stays billed
  // under its own profile.
  const [billingStrategy, setBillingStrategy] = useState<'source_profile' | 'target_default'>('source_profile');
  const [targetClientId, setTargetClientId] = useState<string | null>(initialTargetClientId);
  const [sourceClientId, setSourceClientId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ClientMergePreview | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [isMerging, setIsMerging] = useState(false);
  const [contactProfiles, setContactProfiles] = useState<Record<string, ContactAssignmentState>>({});
  // Per contact, the whole location set after the merge. Pre-filled with the links as they stand,
  // so doing nothing moves them unchanged; a "Use it" click re-points one of them.
  const [contactLocations, setContactLocations] = useState<Record<string, Array<{ locationId: string; isPrimary: boolean }>>>({});
  const [contractChoices, setContractChoices] = useState<Record<string, ContractChoiceState>>({});
  const [pinPortalGrants, setPinPortalGrants] = useState(true);
  const [confirmText, setConfirmText] = useState('');
  const [remapChoices, setRemapChoices] = useState<Record<string, boolean>>({});
  const [mergedPreview, setMergedPreview] = useState<ClientMergePreview | null>(null);

  const reset = useCallback(() => {
    setStep('select');
    setTargetClientId(initialTargetClientId);
    setSourceClientId(null);
    setPreview(null);
    setContactProfiles({});
    setContractChoices({});
    setPinPortalGrants(true);
    setConfirmText('');
    setRemapChoices({});
    setMergedPreview(null);
  }, [initialTargetClientId]);

  useEffect(() => {
    if (isOpen) reset();
  }, [isOpen, reset]);

  // The chosen source client and its recorded parent are read by id; the tenant's client list is
  // never loaded (the pickers search on the server).
  const [sourceClient, setSourceClient] = useState<IClient | null>(null);
  const [recordedParent, setRecordedParent] = useState<IClient | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSourceClient(null);
    setRecordedParent(null);
    if (!isOpen || !sourceClientId) return;
    void (async () => {
      try {
        const source = await getClientById(sourceClientId);
        if (cancelled || !source || isReturnedActionError(source)) return;
        setSourceClient(source);
        const parentId = (source.properties?.parent_client_id as string | undefined) ?? null;
        if (!parentId) return;
        const parent = await getClientById(parentId);
        if (!cancelled && parent && !isReturnedActionError(parent)) setRecordedParent(parent);
      } catch (error) {
        if (!cancelled) toast.error(getErrorMessage(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, sourceClientId]);

  /** The per-contact location sets as they stand, in the shape both the dry run and the merge take. */
  const locationAssignments = useCallback(
    () => Object.entries(contactLocations).map(([contactNameId, locations]) => ({ contactNameId, locations })),
    [contactLocations],
  );

  /**
   * Re-runs the dry run with the chosen location sets and keeps only its blockers: the operator's
   * own choices are not reset, so this cannot be folded into loadPreview.
   */
  const revalidatePreview = useCallback(async () => {
    if (!sourceClientId || !targetClientId) return true;
    setIsLoadingPreview(true);
    try {
      const result = await previewClientMerge({
        sourceClientId,
        targetClientId,
        contactLocationAssignments: locationAssignments(),
      });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return false;
      }
      setPreview(result);
      return result.blockers.length === 0;
    } catch (error) {
      toast.error(getErrorMessage(error));
      return false;
    } finally {
      setIsLoadingPreview(false);
    }
  }, [locationAssignments, sourceClientId, targetClientId]);

  const loadPreview = useCallback(async () => {
    if (!sourceClientId || !targetClientId) return false;
    setIsLoadingPreview(true);
    try {
      const result = await previewClientMerge({ sourceClientId, targetClientId });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        setPreview(null);
        return false;
      }
      setPreview(result);
      // The suggestions are the starting point for every per-row decision, so
      // the operator only has to touch the rows they disagree with.
      setContactProfiles(Object.fromEntries(
        result.contacts
          .filter((contact) => contact.suggestedBillingProfileId)
          .map((contact) => [contact.contactNameId, {
            billingProfileId: contact.suggestedBillingProfileId as string,
            // Neither flag is suggested: naming a manager is an organisational
            // fact the MSP knows, and the ticket grant widens what someone can
            // read, so both stay off until asked for.
            isManager: false,
            canViewProfileTickets: false,
          }]),
      ));
      // Pre-filled from the current links, suggestion *not* applied: nothing is re-pointed without
      // the operator's click.
      setContactLocations(Object.fromEntries(result.contacts.map((contact) => [
        contact.contactNameId,
        contact.locations.map((location) => ({ locationId: location.locationId, isPrimary: location.isPrimary })),
      ])));
      setContractChoices(Object.fromEntries(result.contracts.map((contract) => [
        contract.clientContractId,
        { choice: contract.suggestedChoice, cutoverDate: contract.suggestedCutoverDate },
      ])));
      setRemapChoices(Object.fromEntries(result.externalMappings.map((mapping) => [
        mapping.mappingId,
        // Pre-selected unless the destination slot is already taken, where
        // applying it could only fail.
        !mapping.targetAlreadyMapped,
      ])));
      return true;
    } catch (error) {
      toast.error(getErrorMessage(error));
      setPreview(null);
      return false;
    } finally {
      setIsLoadingPreview(false);
    }
  }, [sourceClientId, targetClientId]);

  /**
   * One manager per profile is a partial unique index, and a second one would
   * abort the whole merge at COMMIT rather than fail this row — so the picker
   * moves the flag instead of letting the operator create the conflict.
   */
  /** Toggle one location in a contact's set; a lone link is the primary one. */
  const toggleContactLocation = useCallback((contactNameId: string, locationId: string, checked: boolean) => {
    setContactLocations((current) => {
      const existing = current[contactNameId] ?? [];
      const next = checked
        ? [...existing, { locationId, isPrimary: false }]
        : existing.filter((link) => link.locationId !== locationId);
      const primary = next.length === 1
        ? next[0].locationId
        : next.find((link) => link.isPrimary)?.locationId ?? null;
      return {
        ...current,
        [contactNameId]: next.map((link) => ({ locationId: link.locationId, isPrimary: link.locationId === primary })),
      };
    });
  }, []);

  /** The one-click "Use it": swap this link for the matching target location, keeping the primary flag. */
  const swapToTargetLocation = useCallback((contactNameId: string, fromLocationId: string, toLocationId: string) => {
    setContactLocations((current) => {
      const existing = current[contactNameId] ?? [];
      const replaced = existing.find((link) => link.locationId === fromLocationId);
      if (!replaced) return current;
      const withoutBoth = existing.filter(
        (link) => link.locationId !== fromLocationId && link.locationId !== toLocationId,
      );
      return {
        ...current,
        [contactNameId]: [...withoutBoth, { locationId: toLocationId, isPrimary: replaced.isPrimary }],
      };
    });
  }, []);

  const updateContactAssignment = useCallback((
    contactNameId: string,
    patch: Partial<ContactAssignmentState>,
  ) => {
    setContactProfiles((current) => {
      const existing = current[contactNameId] ?? {
        billingProfileId: '',
        isManager: false,
        canViewProfileTickets: false,
      };
      const next = { ...current, [contactNameId]: { ...existing, ...patch } };
      const row = next[contactNameId];
      if (row.isManager) {
        for (const [otherId, other] of Object.entries(next)) {
          if (otherId !== contactNameId && other.isManager && other.billingProfileId === row.billingProfileId) {
            next[otherId] = { ...other, isManager: false };
          }
        }
      }
      return next;
    });
  }, []);

  const profileOptions = useMemo(
    () => (preview?.profiles ?? []).map((profile) => ({
      value: profile.billingProfileId,
      label: profile.mergedName,
    })),
    [preview],
  );

  const blockers = preview?.blockers ?? [];
  const canProceed = Boolean(sourceClientId && targetClientId && preview && blockers.length === 0);

  const handleNext = async () => {
    if (step === 'select') {
      // A refused dry run stays here: every later step would describe a client it could not read.
      if (await loadPreview()) setStep('contacts');
      return;
    }
    // Leaving the Contacts step, the chosen location sets go through the engine's own guard before
    // the operator is allowed any further; a refusal shows as a blocker on this step.
    if (step === 'contacts' && !(await revalidatePreview())) return;
    const index = STEP_ORDER.indexOf(step);
    setStep(STEP_ORDER[Math.min(index + 1, STEP_ORDER.length - 1)]);
  };

  const handleBack = () => {
    const index = STEP_ORDER.indexOf(step);
    setStep(STEP_ORDER[Math.max(index - 1, 0)]);
  };

  const handleMerge = async () => {
    if (!sourceClientId || !targetClientId || !preview) return;
    setIsMerging(true);
    try {
      const result = await mergeClientIntoParent({
        sourceClientId,
        targetClientId,
        contactAssignments: Object.entries(contactProfiles).map(([contactNameId, assignment]) => ({
          contactNameId,
          billingProfileId: assignment.billingProfileId,
          isManager: assignment.isManager,
          canViewProfileTickets: assignment.canViewProfileTickets,
        })),
        contractDecisions: Object.entries(contractChoices).map(([clientContractId, choice]) => ({
          clientContractId,
          choice: choice.choice,
          cutoverDate: choice.choice === 'cutover' ? choice.cutoverDate : null,
        })),
        contactLocationAssignments: locationAssignments(),
        pinPortalGrants,
        billingStrategy,
        // Accounting is a separate, post-merge confirmation (Q8): nothing is
        // remapped by the merge itself.
        externalRemapChoices: [],
      });

      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }

      toast.success(t('mergeClients.merged', {
        defaultValue: '"{{source}}" merged into "{{target}}"',
        source: preview.sourceClientName,
        target: preview.targetClientName,
      }));
      onMerged?.();

      if (preview.externalMappings.length > 0) {
        setMergedPreview(preview);
        setStep('accounting');
        return;
      }
      onClose();
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setIsMerging(false);
    }
  };

  const handleApplyRemaps = async () => {
    if (!mergedPreview) return;
    const chosen = Object.entries(remapChoices)
      .filter(([, apply]) => apply)
      .map(([mappingId]) => ({ mappingId, apply: true }));
    if (chosen.length === 0) {
      onClose();
      return;
    }

    setIsMerging(true);
    try {
      // The merge itself is already committed, so this is its own operation:
      // a wrong choice here is a mapping to fix, not a merge to unpick.
      const result = await applyClientMergeAccountingRemap({
        sourceClientId: mergedPreview.sourceClientId,
        targetClientId: mergedPreview.targetClientId,
        choices: chosen,
      });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      if (result.skipped.length > 0) {
        toast.error(t('mergeClients.accountingSkipped', {
          defaultValue: '{{count}} mapping(s) could not be re-pointed and need a manual re-link.',
          count: result.skipped.length,
        }));
      }
      toast.success(t('mergeClients.accountingRemapped', {
        defaultValue: 'Accounting mappings re-pointed',
      }));
      onClose();
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setIsMerging(false);
    }
  };

  const renderSelect = () => (
    <div className="space-y-field">
      <p className="text-sm text-gray-600">
        {t('mergeClients.description', {
          defaultValue:
            'The client you choose becomes a billing profile of the destination client. Its invoices, billing cycles, payment methods and credits stay attached to that profile; its tickets, contacts, assets and contracts move across. This cannot be undone.',
        })}
      </p>

      <div className="space-y-label">
        <label className="text-sm font-medium text-gray-700">
          {t('mergeClients.sourceLabel', { defaultValue: 'Client to merge' })}
        </label>
        <ClientPicker
          id="merge-source-client-picker"
          searchClients={searchClientsForPicker}
          selectedClientId={sourceClientId}
          onSelect={(clientId) => {
            setSourceClientId(clientId);
            setPreview(null);
          }}
          disabledClientIds={new Set(targetClientId ? [targetClientId] : [])}
          disabledTooltip={t('mergeClients.cannotMergeIntoItself', { defaultValue: 'A client cannot be merged into itself' })}
          placeholder={t('mergeClients.sourcePlaceholder', { defaultValue: 'Select a client' })}
        />
      </div>

      <div className="space-y-label">
        <label className="text-sm font-medium text-gray-700">
          {t('mergeClients.targetLabel', { defaultValue: 'Destination client' })}
        </label>
        <ClientPicker
          id="merge-target-client-picker"
          searchClients={searchClientsForPicker}
          selectedClientId={targetClientId}
          onSelect={(clientId) => {
            setTargetClientId(clientId);
            setPreview(null);
          }}
          disabledClientIds={new Set(sourceClientId ? [sourceClientId] : [])}
          disabledTooltip={t('mergeClients.cannotMergeIntoItself', { defaultValue: 'A client cannot be merged into itself' })}
          placeholder={t('mergeClients.targetPlaceholder', { defaultValue: 'Select a client' })}
        />
        {/* The recorded parent is a suggestion, never a requirement: most
            tenants never fill the field in. */}
        {recordedParent && recordedParent.client_id !== targetClientId && (
          <div className="flex items-center gap-toolbar text-xs text-gray-600">
            <span>
              {t('mergeClients.recordedParent', {
                defaultValue: '"{{source}}" records "{{parent}}" as its parent client.',
                source: sourceClient?.client_name ?? '',
                parent: recordedParent.client_name,
              })}
            </span>
            <Button
              id="merge-use-recorded-parent"
              size="sm"
              variant="ghost"
              onClick={() => {
                setTargetClientId(recordedParent.client_id);
                setPreview(null);
              }}
            >
              {t('mergeClients.useRecordedParent', { defaultValue: 'Use it' })}
            </Button>
          </div>
        )}
      </div>
    </div>
  );

  const renderContacts = () => (
    <div className="space-y-block">
      <p className="text-sm text-gray-600">
        {t('mergeClients.contactsDescription', {
          defaultValue:
            'Every contact moves to the destination client. Choose which billing profile each one belongs to, and name the manager of a segment here if you already know who it is. The ticket checkbox is a separate grant: it lets that person see every ticket attributed to their profile in the portal.',
        })}
      </p>
      {(preview?.contacts.length ?? 0) === 0 ? (
        <p className="text-sm text-gray-500">
          {t('mergeClients.noContacts', { defaultValue: 'This client has no contacts.' })}
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
              <th className="py-1">{t('mergeClients.contactColumn', { defaultValue: 'Contact' })}</th>
              <th className="py-1">{t('mergeClients.profileColumn', { defaultValue: 'Billing profile' })}</th>
              <th className="py-1">{t('mergeClients.locationsColumn', { defaultValue: 'Locations' })}</th>
              <th className="w-20 py-1">{t('mergeClients.managerColumn', { defaultValue: 'Manager' })}</th>
              <th className="w-32 py-1">
                {t('mergeClients.seesTicketsColumn', { defaultValue: 'Sees profile tickets' })}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {preview?.contacts.map((contact) => {
              const assignment = contactProfiles[contact.contactNameId];
              return (
                <tr key={contact.contactNameId}>
                  <td className="py-1.5 pr-3">
                    <p className="truncate text-sm font-medium">{contact.fullName}</p>
                    {contact.email && <p className="truncate text-xs text-gray-500">{contact.email}</p>}
                  </td>
                  <td className="pr-3">
                    <CustomSelect
                      id={`merge-contact-profile-${contact.contactNameId}`}
                      options={profileOptions}
                      value={assignment?.billingProfileId ?? null}
                      onValueChange={(value) => updateContactAssignment(contact.contactNameId, {
                        billingProfileId: value,
                      })}
                      placeholder={t('mergeClients.noProfile', { defaultValue: 'No profile' })}
                      className="w-56"
                    />
                  </td>
                  <td className="pr-3">
                    <div id={`merge-contact-locations-${contact.contactNameId}`} className="space-y-1">
                      {contact.workArrangement === 'remote' && (
                        <Badge id={`merge-contact-remote-${contact.contactNameId}`} variant="secondary">
                          {t('mergeClients.remoteBadge', { defaultValue: 'Remote' })}
                        </Badge>
                      )}
                      {(preview?.locationsAfterMerge ?? []).length === 0 ? (
                        <p className="text-xs text-gray-500">
                          {t('mergeClients.noLocationsAfterMerge', { defaultValue: 'No locations' })}
                        </p>
                      ) : (
                        (preview?.locationsAfterMerge ?? []).map((location) => {
                          const chosen = (contactLocations[contact.contactNameId] ?? [])
                            .find((link) => link.locationId === location.locationId);
                          return (
                            <div key={location.locationId} className="flex items-center gap-toolbar">
                              <Checkbox
                                id={`merge-contact-location-${contact.contactNameId}-${location.locationId}`}
                                label={location.locationName || t('mergeClients.unnamedLocation', { defaultValue: 'Location' })}
                                checked={Boolean(chosen)}
                                onChange={(event) =>
                                  toggleContactLocation(contact.contactNameId, location.locationId, event.target.checked)
                                }
                              />
                              {location.fromSource && (
                                <span className="text-xs text-gray-500">
                                  {t('mergeClients.movingFrom', {
                                    defaultValue: 'moving from {{client}}',
                                    client: preview?.sourceClientName ?? '',
                                  })}
                                </span>
                              )}
                              {chosen?.isPrimary && (
                                <span className="text-xs text-gray-500">
                                  {t('mergeClients.primaryLocation', { defaultValue: 'Primary' })}
                                </span>
                              )}
                            </div>
                          );
                        })
                      )}
                      {/* One hint per link that has a same-named target location. The swap only
                          happens on the click: nothing is re-pointed behind the operator's back. */}
                      {contact.locations
                        .filter((link) => link.suggestedTargetLocationId
                          && (contactLocations[contact.contactNameId] ?? []).some((chosen) => chosen.locationId === link.locationId))
                        .map((link) => (
                          <p key={`hint-${link.locationId}`} className="text-xs text-gray-500">
                            {t('mergeClients.targetAlsoHas', {
                              defaultValue: '{{client}} also has "{{location}}"',
                              client: preview?.targetClientName ?? '',
                              location: link.locationName ?? '',
                            })}{' '}
                            <button
                              type="button"
                              id={`merge-contact-use-target-${contact.contactNameId}-${link.locationId}`}
                              className="text-[rgb(var(--color-primary-600))] underline"
                              onClick={() => swapToTargetLocation(
                                contact.contactNameId,
                                link.locationId,
                                link.suggestedTargetLocationId!,
                              )}
                            >
                              {t('mergeClients.useIt', { defaultValue: 'Use it' })}
                            </button>
                          </p>
                        ))}
                    </div>
                  </td>
                  <td>
                    <Checkbox
                      id={`merge-contact-manager-${contact.contactNameId}`}
                      checked={Boolean(assignment?.isManager)}
                      disabled={!assignment?.billingProfileId}
                      onChange={(event) => updateContactAssignment(contact.contactNameId, {
                        isManager: event.target.checked,
                      })}
                    />
                  </td>
                  <td>
                    <Checkbox
                      id={`merge-contact-tickets-${contact.contactNameId}`}
                      checked={Boolean(assignment?.canViewProfileTickets)}
                      disabled={!assignment?.billingProfileId}
                      onChange={(event) => updateContactAssignment(contact.contactNameId, {
                        canViewProfileTickets: event.target.checked,
                      })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );

  // The first period was worked out for the original dates; a cutover starts it on another day.
  const keepsOriginalDates = Object.values(contractChoices).every((choice) => choice.choice === 'original');
  const renderBillingCycleChanges = () => (preview?.billingCycleChanges.length ?? 0) > 0 && (
    <Alert variant="warning" id="merge-billing-cycle-changes">
      <AlertDescription>
        <ul className="list-disc space-y-fact pl-5">
          {preview?.billingCycleChanges.map((change) => (
            <LineCycleChangeItems
              key={`${change.previousBillingCycle}-${change.billingCycle}`}
              change={keepsOriginalDates ? change : { ...change, shortFirstPeriod: null }}
            />
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );

  const renderContracts = () => (
    <div className="space-y-block">
      <p className="text-sm text-gray-600">
        {t('mergeClients.contractsDescription', {
          defaultValue:
            'A cutover ends the contract on the old client and starts a copy on the destination from the date you choose. Billing periods stay as they are unless a contract line changes its billing cycle, which is shown here.',
        })}
      </p>
      {renderBillingCycleChanges()}
      {(preview?.contracts.length ?? 0) === 0 ? (
        <p className="text-sm text-gray-500">
          {t('mergeClients.noContracts', { defaultValue: 'This client has no contracts.' })}
        </p>
      ) : (
        <ul className="divide-y divide-gray-200 rounded-md border border-gray-200">
          {preview?.contracts.map((contract) => {
            const choice = contractChoices[contract.clientContractId];
            return (
              <li key={contract.clientContractId} className="space-y-2 px-tile-x py-list-row">
                <div className="flex items-center justify-between gap-block">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {contract.contractName ?? t('mergeClients.unnamedContract', { defaultValue: 'Contract' })}
                    </p>
                    <p className="truncate text-xs text-gray-500">
                      {contract.startDate.slice(0, 10)}
                      {' → '}
                      {contract.endDate
                        ? contract.endDate.slice(0, 10)
                        : t('mergeClients.openEnded', { defaultValue: 'open-ended' })}
                    </p>
                  </div>
                  <CustomSelect
                    id={`merge-contract-choice-${contract.clientContractId}`}
                    options={[
                      { value: 'original', label: t('mergeClients.keepOriginalDates', { defaultValue: 'Keep original dates' }) },
                      { value: 'cutover', label: t('mergeClients.cutOver', { defaultValue: 'Cut over' }) },
                    ]}
                    value={choice?.choice ?? 'original'}
                    onValueChange={(value) =>
                      setContractChoices((current) => ({
                        ...current,
                        [contract.clientContractId]: {
                          choice: value as ContractDateChoice,
                          cutoverDate: current[contract.clientContractId]?.cutoverDate
                            ?? contract.suggestedCutoverDate,
                        },
                      }))
                    }
                    className="w-56"
                  />
                </div>
                {choice?.choice === 'cutover' && (
                  <DatePicker
                    id={`merge-contract-cutover-${contract.clientContractId}`}
                    label={t('mergeClients.cutoverDate', { defaultValue: 'Cutover date' })}
                    value={toDate(choice.cutoverDate)}
                    onChange={(date) =>
                      setContractChoices((current) => ({
                        ...current,
                        [contract.clientContractId]: {
                          choice: 'cutover',
                          cutoverDate: date ? toIsoDate(date) : contract.suggestedCutoverDate,
                        },
                      }))
                    }
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  const renderOptions = () => (
    <div className="space-y-field">
      <div className="flex items-start gap-toolbar rounded-md border border-gray-200 p-tile">
        <Checkbox
          id="merge-pin-portal-grants"
          checked={pinPortalGrants}
          onChange={(event) => setPinPortalGrants(event.target.checked)}
        />
        <div>
          <label htmlFor="merge-pin-portal-grants" className="text-sm font-medium">
            {t('mergeClients.pinGrantsLabel', { defaultValue: 'Keep portal users on their own billing segments' })}
          </label>
          <p className="text-xs text-gray-600">
            {t('mergeClients.pinGrantsHelp', {
              defaultValue:
                'A portal user with no billing-segment restriction currently sees every profile of their client. After the merge that would be every profile of the destination client. Leaving this on records the segments they have today.',
            })}
          </p>
          {(preview?.unrestrictedPortalUserIds.length ?? 0) > 0 && (
            <p className="mt-fact text-xs text-gray-500">
              {t('mergeClients.pinGrantsCount', {
                defaultValue: '{{count}} portal user(s) affected',
                count: preview?.unrestrictedPortalUserIds.length ?? 0,
              })}
            </p>
          )}
        </div>
      </div>

      {(preview?.visibilityGroupRenames.length ?? 0) > 0 && (
        <div className="rounded-md border border-gray-200 p-tile">
          <p className="text-sm font-medium">
            {t('mergeClients.groupRenames', { defaultValue: 'Contact groups renamed to avoid a clash' })}
          </p>
          <ul className="mt-fact space-y-fact text-xs text-gray-600">
            {preview?.visibilityGroupRenames.map((rename) => (
              <li key={rename.groupId} className="flex items-center gap-1">
                <span>{rename.from}</span>
                <ArrowRight className="h-3 w-3" />
                <span>{rename.to}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  const renderAssets = () => (
    <div id="merge-assets-section" className="space-y-block">
      <p className="text-sm text-gray-600">
        {t('mergeClients.assetsDescription', {
          defaultValue:
            'These devices and RMM organizations move to the destination client. Sync keeps them there afterwards.',
        })}
      </p>

      <div className="rounded-md border border-gray-200 p-tile">
        <ul className="grid grid-cols-2 gap-x-block gap-y-fact text-xs text-gray-600">
          <li className="flex justify-between">
            <span>{t('mergeClients.assetsTotal', { defaultValue: 'Assets' })}</span>
            <span className="font-medium">{preview?.assets.total ?? 0}</span>
          </li>
          <li className="flex justify-between">
            <span>{t('mergeClients.assetGroups', { defaultValue: 'Asset groups' })}</span>
            <span className="font-medium">{preview?.assets.groups ?? 0}</span>
          </li>
        </ul>
        {(preview?.assets.byRmmOrganization.length ?? 0) > 0 ? (
          <ul className="mt-2 space-y-fact border-t border-gray-100 pt-2 text-xs text-gray-600">
            {preview?.assets.byRmmOrganization.map((organization) => (
              <li
                key={`${organization.integrationId}:${organization.externalOrganizationId}`}
                className="flex justify-between gap-toolbar"
              >
                <span className="truncate">
                  {organization.provider}: {organization.externalOrganizationName || organization.externalOrganizationId}
                </span>
                <span className="font-medium">
                  {t('mergeClients.deviceCount', { defaultValue: '{{count}} devices', count: organization.deviceCount })}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {/* FR-G3: one choice, governing every moving row with no explicit profile. */}
      <div id="merge-billing-strategy" className="space-y-2 rounded-md border border-gray-200 p-tile">
        <p className="text-sm font-medium">
          {t('mergeClients.billingStrategyHeading', { defaultValue: 'Bill merged work and devices under' })}
        </p>
        <RadioGroup
          name="merge-billing-strategy"
          label={t('mergeClients.billingStrategyHeading', { defaultValue: 'Bill merged work and devices under' })}
          value={billingStrategy}
          onChange={(strategy) => setBillingStrategy(strategy as typeof billingStrategy)}
          options={[
            {
              value: 'source_profile',
              label: t('mergeClients.billingStrategySource', {
                defaultValue: '{{source}} billing profile, kept as a separate profile on {{target}}',
                source: preview?.sourceClientName ?? '',
                target: preview?.targetClientName ?? '',
              }),
            },
            {
              value: 'target_default',
              label: t('mergeClients.billingStrategyTarget', {
                defaultValue: '{{target}} default billing profile',
                target: preview?.targetClientName ?? '',
              }),
            },
          ]}
        />
        <p className="text-xs text-gray-500">
          {t('mergeClients.billingStrategyHelp', {
            defaultValue:
              'Applies to {{tickets}} ticket(s), {{projects}} project(s), {{assets}} asset(s) and {{mappings}} RMM device group(s) that have no billing profile of their own. Rows with an explicit profile keep it, and invoices, billing cycles, payments and credits always stay on the merged profile.',
            tickets: preview?.billingChoice.unstampedTickets ?? 0,
            projects: preview?.billingChoice.unstampedProjects ?? 0,
            assets: preview?.billingChoice.unstampedAssets ?? 0,
            mappings: preview?.billingChoice.unstampedRmmMappings ?? 0,
          })}
        </p>
      </div>
    </div>
  );

  const renderConfirm = () => (
    <div className="space-y-field">
      <div className="rounded-md border border-gray-200 p-tile">
        <p className="text-sm font-medium">
          {t('mergeClients.previewHeading', { defaultValue: 'What will move' })}
        </p>
        <ul className="mt-head grid grid-cols-2 gap-x-block gap-y-fact text-xs text-gray-600">
          {Object.entries(preview?.counts ?? {})
            .filter(([, count]) => count > 0)
            .map(([label, count]) => (
              <li key={label} className="flex justify-between">
                <span>{label === 'telephony call record' ? t('mergeClients.callRecords', { defaultValue: 'Call records' }) : label}</span>
                <span className="font-medium">{count}</span>
              </li>
            ))}
        </ul>
      </div>

      {renderBillingCycleChanges()}

      {/* Stated before the merge, not discovered after it: how many links travel and how many the
          operator re-pointed on the Contacts step. */}
      <p id="merge-contact-location-summary" className="text-xs text-gray-600">
        {t('mergeClients.contactLocationSummary', {
          defaultValue: '{{count}} contact location links, {{repointed}} re-pointed',
          count: Object.values(contactLocations).reduce((total, links) => total + links.length, 0),
          repointed: (preview?.contacts ?? []).reduce((total, contact) => {
            const before = new Set(contact.locations.map((link) => link.locationId));
            return total + (contactLocations[contact.contactNameId] ?? [])
              .filter((link) => !before.has(link.locationId)).length;
          }, 0),
        })}
      </p>

      <div className="rounded-md border border-gray-200 p-tile">
        <p className="text-sm font-medium">
          {t('mergeClients.profilesHeading', { defaultValue: 'Billing profiles after the merge' })}
        </p>
        <ul className="mt-fact space-y-fact text-xs text-gray-600">
          {preview?.profiles.map((profile) => (
            <li key={profile.billingProfileId} className="flex items-center gap-1">
              <span>{profile.currentName}</span>
              <ArrowRight className="h-3 w-3" />
              <span className="font-medium">{profile.mergedName}</span>
            </li>
          ))}
        </ul>
      </div>

      <Input
        id="merge-confirm-input"
        label={t('mergeClients.confirmLabel', {
          defaultValue: 'Type "{{name}}" to confirm',
          name: preview?.sourceClientName ?? '',
        })}
        value={confirmText}
        onChange={(event) => setConfirmText(event.target.value)}
      />
    </div>
  );

  const renderAccounting = () => (
    <div className="space-y-block">
      <p className="text-sm text-gray-600">
        {t('mergeClients.accountingDescription', {
          defaultValue:
            'These accounting mappings still point at the merged client. Re-pointing them at the destination is suggested, but nothing is changed unless you confirm it — leave a row unticked to re-link it by hand later.',
        })}
      </p>
      <ul className="divide-y divide-gray-200 rounded-md border border-gray-200">
        {mergedPreview?.externalMappings.map((mapping) => (
          <li key={mapping.mappingId} className="flex items-start gap-toolbar px-tile-x py-list-row">
            <Checkbox
              id={`merge-remap-${mapping.mappingId}`}
              checked={Boolean(remapChoices[mapping.mappingId])}
              disabled={mapping.targetAlreadyMapped}
              onChange={(event) =>
                setRemapChoices((current) => ({ ...current, [mapping.mappingId]: event.target.checked }))
              }
            />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">
                {mapping.integrationType} · {mapping.externalEntityId}
              </p>
              {mapping.targetAlreadyMapped && (
                <p className="text-xs text-amber-700">
                  {t('mergeClients.accountingAlreadyMapped', {
                    defaultValue:
                      'The destination client is already mapped for this integration, so this one has to be re-linked by hand.',
                  })}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );

  const body = () => {
    if (isLoadingPreview) {
      return (
        <div className="flex items-center gap-toolbar py-empty text-sm text-gray-600">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('mergeClients.loadingPreview', { defaultValue: 'Working out what would move…' })}
        </div>
      );
    }
    const content = renderStep();
    if (blockers.length === 0 || step === 'accounting') return content;

    // Shown from the moment the preview lands: the Next button disables on a
    // blocker, and a disabled button with no reason beside it is a dead end.
    return (
      <div className="space-y-block">
        <div className="flex items-start gap-toolbar rounded-md border border-red-200 bg-red-50 p-tile">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
          <ul className="space-y-fact text-sm text-red-700">
            {blockers.map((blocker) => (
              <li key={blocker.code}>{blocker.message}</li>
            ))}
          </ul>
        </div>
        {content}
      </div>
    );
  };

  const renderStep = () => {
    switch (step) {
      case 'select': return renderSelect();
      case 'contacts': return renderContacts();
      case 'contracts': return renderContracts();
      case 'assets': return renderAssets();
      case 'options': return renderOptions();
      case 'confirm': return renderConfirm();
      case 'accounting': return renderAccounting();
      default: return null;
    }
  };

  const confirmMatches = Boolean(preview && confirmText.trim() === preview.sourceClientName.trim());

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      id="merge-clients-dialog"
      title={t('mergeClients.title', { defaultValue: 'Merge a client into this one' })}
      className="max-w-2xl"
    >
      <DialogContent>{body()}</DialogContent>
      <DialogFooter>
        {step === 'accounting' ? (
          <>
            <Button id="merge-accounting-apply" onClick={() => void handleApplyRemaps()} disabled={isMerging}>
              {t('mergeClients.accountingApply', { defaultValue: 'Apply selected' })}
            </Button>
            <Button id="merge-accounting-skip" variant="secondary" onClick={onClose} disabled={isMerging}>
              {t('mergeClients.accountingSkip', { defaultValue: 'Skip for now' })}
            </Button>
          </>
        ) : step === 'confirm' ? (
          <>
            <Button
              id="merge-clients-submit"
              variant="destructive"
              disabled={!canProceed || !confirmMatches || isMerging}
              onClick={() => void handleMerge()}
            >
              {isMerging
                ? t('mergeClients.merging', { defaultValue: 'Merging…' })
                : t('mergeClients.submit', { defaultValue: 'Merge client' })}
            </Button>
            <Button id="merge-clients-back" variant="secondary" onClick={handleBack} disabled={isMerging}>
              {t('common.actions.back', { defaultValue: 'Back' })}
            </Button>
          </>
        ) : (
          <>
            <Button
              id="merge-clients-next"
              onClick={() => void handleNext()}
              disabled={step === 'select' ? !sourceClientId || !targetClientId : !canProceed}
            >
              {t('common.actions.next', { defaultValue: 'Next' })}
            </Button>
            {step !== 'select' && (
              <Button id="merge-clients-back" variant="secondary" onClick={handleBack}>
                {t('common.actions.back', { defaultValue: 'Back' })}
              </Button>
            )}
            <Button id="merge-clients-cancel" variant="ghost" onClick={onClose}>
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
};

export default MergeClientsDialog;
