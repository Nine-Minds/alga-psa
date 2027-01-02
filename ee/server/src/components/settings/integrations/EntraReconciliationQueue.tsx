'use client';

import React from 'react';
import { AlertTriangle, ArrowRight, Clock, ShieldAlert, Users } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { EntraSection } from './entra/EntraSection';
import { SettingsPart, SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  dismissEntraQueueItem,
  getEntraReconciliationQueue,
  resolveEntraQueueToExisting,
  resolveEntraQueueToNew,
  type EntraIncompleteReconciliationItem,
  type EntraPreflightMatchedCriteria,
  type EntraReconciliationQueueItem,
} from '@alga-psa/integrations/actions';
import { getAllContacts } from '@alga-psa/clients/actions';
import { QuickAddContact } from '@alga-psa/clients/components';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import type { IContact } from '@alga-psa/types';

type QueueCategoryFilter = 'all' | 'conflicts' | 'access' | 'incomplete' | 'emailOwned' | 'matches';
type TFunction = (key: string, options?: Record<string, unknown>) => string;

const LEGACY_SEAT_REVIEW_EFFECT_TYPE = 'legacy_co_managed_seat_manual_review';

function formatDateTime(value: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return new Date(parsed).toLocaleString();
}

function resolveItemReason(item: EntraReconciliationQueueItem): string {
  if (typeof item.reason === 'string' && item.reason.trim().length > 0) {
    return item.reason.trim();
  }
  const payloadReason = item.payload?.reason;
  if (typeof payloadReason === 'string' && payloadReason.trim().length > 0) {
    return payloadReason.trim();
  }
  return 'multiple_email_matches';
}

function readablePersonName(
  person: {
    displayName?: string | null;
    email?: string | null;
    userPrincipalName?: string | null;
  },
  fallback: string
): string {
  return person.displayName || person.email || person.userPrincipalName || fallback;
}

function readableClient(name: string | null | undefined, fallback: string): string {
  return name && name.trim().length > 0 ? name.trim() : fallback;
}

function readableCriteriaLabels(criteria: EntraPreflightMatchedCriteria, t: TFunction): string[] {
  const labels: string[] = [];
  if (criteria.legacyUnrestricted) {
    labels.push(t('integrations.entra.preflight.criteria.allEligibleUsers'));
    return labels;
  }

  let unnamedGroups = 0;
  for (const group of criteria.groups) {
    if (group.displayName) {
      labels.push(t('integrations.entra.preflight.criteria.group', { value: group.displayName }));
    } else {
      unnamedGroups += 1;
    }
  }
  if (unnamedGroups > 0) {
    labels.push(
      unnamedGroups === 1
        ? t('integrations.entra.preflight.criteria.unnamedGroupOne')
        : t('integrations.entra.preflight.criteria.unnamedGroupMany', { count: unnamedGroups })
    );
  }
  for (const domain of criteria.mailDomains) {
    labels.push(t('integrations.entra.preflight.criteria.emailDomain', { value: domain }));
  }
  for (const suffix of criteria.upnSuffixes) {
    labels.push(t('integrations.entra.preflight.criteria.upnSuffix', { value: suffix }));
  }
  for (const department of criteria.departments) {
    labels.push(t('integrations.entra.preflight.criteria.department', { value: department }));
  }
  for (const company of criteria.companyNames) {
    labels.push(t('integrations.entra.preflight.criteria.companyName', { value: company }));
  }
  return labels;
}

function readablePortalConflictReason(conflictType: string, t: TFunction): string {
  const map: Record<string, string> = {
    email_conflict: 'integrations.entra.reconciliation.portalConflicts.reasons.emailConflict',
    oauth_link_conflict: 'integrations.entra.reconciliation.portalConflicts.reasons.oauthLinkConflict',
    contact_conflict: 'integrations.entra.reconciliation.portalConflicts.reasons.contactConflict',
    role_conflict: 'integrations.entra.reconciliation.portalConflicts.reasons.roleConflict',
    sign_in_conflict: 'integrations.entra.reconciliation.portalConflicts.reasons.signInConflict',
  };
  const key = map[conflictType];
  return key ? t(key) : conflictType.replaceAll('_', ' ');
}

function readablePortalConflictSource(source: string, t: TFunction): string {
  if (source === 'microsoft_sign_in') {
    return t('integrations.entra.reconciliation.portalConflicts.sources.microsoftSignIn');
  }
  return t('integrations.entra.reconciliation.portalConflicts.sources.entraSync');
}

function readableExclusionReason(reason: string, t: TFunction): string {
  const map: Record<string, string> = {
    no_matching_rule: 'integrations.entra.preflight.reasons.noMatchingRule',
    guest_user: 'integrations.entra.preflight.reasons.guestUser',
    unlicensed: 'integrations.entra.preflight.reasons.unlicensed',
    shared_mailbox: 'integrations.entra.userImportFilter.sharedMailboxReason',
    excluded_group: 'integrations.entra.preflight.reasons.excludedGroup',
    not_in_include_group: 'integrations.entra.preflight.reasons.notInIncludeGroup',
    excluded_pattern: 'integrations.entra.preflight.reasons.excludedPattern',
  };
  const key = map[reason];
  return key ? t(key) : reason.replaceAll('_', ' ');
}

function readableTriggerKind(kind: string, t: TFunction): string {
  const map: Record<string, string> = {
    transfer: 'integrations.entra.reconciliation.triggers.transfer',
    departure: 'integrations.entra.reconciliation.triggers.departure',
    exclusion: 'integrations.entra.reconciliation.triggers.exclusion',
    overlap: 'integrations.entra.reconciliation.triggers.overlap',
    join: 'integrations.entra.reconciliation.triggers.join',
    return: 'integrations.entra.reconciliation.triggers.return',
    same_owner: 'integrations.entra.reconciliation.triggers.sameOwner',
  };
  const key = map[kind];
  return key ? t(key) : kind.replaceAll('_', ' ');
}

function readableEffectType(effectType: string, t: TFunction): string {
  const map: Record<string, string> = {
    client_portal_access_reconciliation:
      'integrations.entra.reconciliation.incomplete.effects.portalAccess',
    co_managed_seat_reconciliation:
      'integrations.entra.reconciliation.incomplete.effects.coManagedSeat',
    pending_link_promotion:
      'integrations.entra.reconciliation.incomplete.effects.pendingLinkPromotion',
  };
  const key = map[effectType];
  return key ? t(key) : effectType.replaceAll('_', ' ');
}

export default function EntraReconciliationQueue() {
  const { t } = useTranslation('msp/integrations');
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(null);
  const [items, setItems] = React.useState<EntraReconciliationQueueItem[]>([]);
  const [incompleteReconciliations, setIncompleteReconciliations] = React.useState<
    EntraIncompleteReconciliationItem[]
  >([]);
  const [allContacts, setAllContacts] = React.useState<IContact[]>([]);
  const [resolvingItemId, setResolvingItemId] = React.useState<string | null>(null);
  const [existingContactIdByItem, setExistingContactIdByItem] = React.useState<
    Record<string, string>
  >({});
  const [quickAddItem, setQuickAddItem] = React.useState<EntraReconciliationQueueItem | null>(null);
  const [categoryFilter, setCategoryFilter] = React.useState<QueueCategoryFilter>('all');

  const personFallback = t('integrations.entra.reconciliation.unnamedPerson');
  const clientFallback = t('integrations.entra.reconciliation.unnamedClient');

  const loadQueue = React.useCallback(
    async (options?: { preserveSuccessMessage?: boolean }) => {
      setLoading(true);
      setError(null);
      if (!options?.preserveSuccessMessage) {
        setSuccessMessage(null);
      }
      try {
        const result = await getEntraReconciliationQueue(50);
        if ('error' in result) {
          setItems([]);
          setIncompleteReconciliations([]);
          setError(result.error || t('integrations.entra.reconciliation.errors.loadQueue'));
          return;
        }
        setItems(result.data?.items || []);
        setIncompleteReconciliations(result.data?.incompleteReconciliations || []);
      } finally {
        setLoading(false);
      }
    },
    [t]
  );

  React.useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  React.useEffect(() => {
    const loadContacts = async () => {
      try {
        const result = await getAllContacts('active');
        const normalized = (Array.isArray(result) ? result : []) as IContact[];
        setAllContacts(normalized);
      } catch {
        setAllContacts([]);
      }
    };
    void loadContacts();
  }, []);

  const contactsByClient = React.useMemo(() => {
    const grouped = new Map<string, IContact[]>();
    for (const contact of allContacts) {
      const clientId = typeof contact.client_id === 'string' ? contact.client_id : null;
      if (!clientId) {
        continue;
      }
      const bucket = grouped.get(clientId) || [];
      bucket.push(contact);
      grouped.set(clientId, bucket);
    }
    return grouped;
  }, [allContacts]);

  const contactNameById = React.useMemo(() => {
    const lookup = new Map<string, string>();
    for (const contact of allContacts) {
      if (contact.contact_name_id) {
        const label = contact.full_name || contact.email || '';
        if (label) {
          lookup.set(contact.contact_name_id, label);
        }
      }
    }
    return lookup;
  }, [allContacts]);

  const ownershipConflicts = React.useMemo(
    () => items.filter((item) => resolveItemReason(item) === 'ownership_conflict'),
    [items]
  );

  const portalConflicts = React.useMemo(
    () => items.filter((item) => resolveItemReason(item) === 'portal_identity_conflict'),
    [items]
  );

  const retainedExclusions = React.useMemo(
    () => items.filter((item) => resolveItemReason(item) === 'excluded_contact_retained'),
    [items]
  );

  // A different reason from `ownership_conflict`: the email belongs to a contact at another client
  // (or at none). Its own section and count, and Dismiss is the only action.
  const emailOwnedItems = React.useMemo(
    () => items.filter((item) => resolveItemReason(item) === 'email_owned_by_other_client'),
    [items]
  );

  const ambiguousMatches = React.useMemo(
    () =>
      items.filter((item) => {
        const reason = resolveItemReason(item);
        return (
          reason !== 'ownership_conflict' &&
          reason !== 'email_owned_by_other_client' &&
          reason !== 'portal_identity_conflict' &&
          reason !== 'excluded_contact_retained'
        );
      }),
    [items]
  );

  const legacySeatReviews = React.useMemo(
    () =>
      incompleteReconciliations.filter(
        (entry) => entry.effectType === LEGACY_SEAT_REVIEW_EFFECT_TYPE
      ),
    [incompleteReconciliations]
  );

  const incompleteEffects = React.useMemo(
    () =>
      incompleteReconciliations.filter(
        (entry) => entry.effectType !== LEGACY_SEAT_REVIEW_EFFECT_TYPE
      ),
    [incompleteReconciliations]
  );

  const unresolvedAccessCount =
    legacySeatReviews.length + portalConflicts.length + retainedExclusions.length;
  const totalOpenCount =
    ownershipConflicts.length +
    unresolvedAccessCount +
    incompleteEffects.length +
    emailOwnedItems.length +
    ambiguousMatches.length;

  const activeCategoryCount = [
    ownershipConflicts.length > 0,
    unresolvedAccessCount > 0,
    incompleteEffects.length > 0,
    emailOwnedItems.length > 0,
    ambiguousMatches.length > 0,
  ].filter(Boolean).length;

  const handleResolveExisting = React.useCallback(
    async (item: EntraReconciliationQueueItem) => {
      const contactNameId = String(existingContactIdByItem[item.queueItemId] || '').trim();
      if (!contactNameId) {
        setError(t('integrations.entra.reconciliation.errors.enterContactId'));
        return;
      }

      setResolvingItemId(item.queueItemId);
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await resolveEntraQueueToExisting({
          queueItemId: item.queueItemId,
          contactNameId,
        });
        if ('error' in result) {
          setError(result.error || t('integrations.entra.reconciliation.errors.resolveFailed'));
        } else {
          const identityLabel = readablePersonName(item, personFallback);
          const contactLabel =
            contactNameById.get(contactNameId) ||
            t('integrations.entra.reconciliation.selectedContactFallback');
          setSuccessMessage(
            t('integrations.entra.reconciliation.success.resolvedExistingNamed', {
              identity: identityLabel,
              contact: contactLabel,
            })
          );
          await loadQueue({ preserveSuccessMessage: true });
        }
      } finally {
        setResolvingItemId(null);
      }
    },
    [contactNameById, existingContactIdByItem, loadQueue, personFallback, t]
  );

  const handleDismiss = React.useCallback(
    async (item: EntraReconciliationQueueItem) => {
      setResolvingItemId(item.queueItemId);
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await dismissEntraQueueItem({ queueItemId: item.queueItemId });
        if ('error' in result) {
          setError(result.error || t('integrations.entra.reconciliation.errors.resolveFailed'));
        } else {
          setSuccessMessage(
            t('integrations.entra.reconciliation.success.dismissed', {
              identity: readablePersonName(item, personFallback),
            })
          );
          await loadQueue({ preserveSuccessMessage: true });
        }
      } finally {
        setResolvingItemId(null);
      }
    },
    [loadQueue, personFallback, t]
  );

  const handleResolveNew = React.useCallback(
    async (item: EntraReconciliationQueueItem) => {
      setResolvingItemId(item.queueItemId);
      setError(null);
      setSuccessMessage(null);
      try {
        const result = await resolveEntraQueueToNew({ queueItemId: item.queueItemId });
        if ('error' in result) {
          setError(result.error || t('integrations.entra.reconciliation.errors.resolveFailed'));
        } else {
          setSuccessMessage(
            t('integrations.entra.reconciliation.success.resolvedNewNamed', {
              identity: readablePersonName(item, personFallback),
            })
          );
          await loadQueue({ preserveSuccessMessage: true });
        }
      } finally {
        setResolvingItemId(null);
      }
    },
    [loadQueue, personFallback, t]
  );

  const categoryCountByFilter: Record<QueueCategoryFilter, number> = {
    all: totalOpenCount,
    conflicts: ownershipConflicts.length,
    access: unresolvedAccessCount,
    incomplete: incompleteEffects.length,
    emailOwned: emailOwnedItems.length,
    matches: ambiguousMatches.length,
  };
  const effectiveCategoryFilter: QueueCategoryFilter =
    activeCategoryCount <= 1 ||
    (categoryFilter !== 'all' && categoryCountByFilter[categoryFilter] === 0)
      ? 'all'
      : categoryFilter;

  React.useEffect(() => {
    if (categoryFilter !== effectiveCategoryFilter) {
      setCategoryFilter(effectiveCategoryFilter);
    }
  }, [categoryFilter, effectiveCategoryFilter]);

  const showConflicts =
    ownershipConflicts.length > 0 &&
    (effectiveCategoryFilter === 'all' || effectiveCategoryFilter === 'conflicts');
  const showAccess =
    unresolvedAccessCount > 0 &&
    (effectiveCategoryFilter === 'all' || effectiveCategoryFilter === 'access');
  const showIncomplete =
    incompleteEffects.length > 0 &&
    (effectiveCategoryFilter === 'all' || effectiveCategoryFilter === 'incomplete');
  const showEmailOwned =
    emailOwnedItems.length > 0 &&
    (effectiveCategoryFilter === 'all' || effectiveCategoryFilter === 'emailOwned');
  const showMatches =
    ambiguousMatches.length > 0 &&
    (effectiveCategoryFilter === 'all' || effectiveCategoryFilter === 'matches');

  return (
    <EntraSection
      id="entra-reconciliation-queue"
      icon={Users}
      title={t('integrations.entra.reconciliation.title')}
      description={t('integrations.entra.reconciliation.description')}
      wide
      tone={totalOpenCount > 0 ? 'warning' : 'default'}
      action={
        <Button
          id="entra-reconciliation-queue-refresh"
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void loadQueue()}
          disabled={loading}
        >
          {t('integrations.entra.reconciliation.actions.refresh')}
        </Button>
      }
    >
      {loading ? (
        <p className="text-sm text-muted-foreground">
          {t('integrations.entra.reconciliation.loading')}
        </p>
      ) : null}
      {!loading && totalOpenCount === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('integrations.entra.reconciliation.empty')}
        </p>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {successMessage ? <p className="text-sm text-success">{successMessage}</p> : null}

      {activeCategoryCount > 1 ? (
        <div className="flex flex-wrap gap-toolbar" id="entra-reconciliation-queue-filters">
          <Button
            id="entra-queue-filter-all"
            type="button"
            size="xs"
            variant={effectiveCategoryFilter === 'all' ? 'default' : 'outline'}
            onClick={() => setCategoryFilter('all')}
          >
            {t('integrations.entra.reconciliation.filters.all', { count: totalOpenCount })}
          </Button>
          {ownershipConflicts.length > 0 ? (
            <Button
              id="entra-queue-filter-conflicts"
              type="button"
              size="xs"
              variant={effectiveCategoryFilter === 'conflicts' ? 'default' : 'outline'}
              onClick={() => setCategoryFilter('conflicts')}
            >
              {t('integrations.entra.reconciliation.filters.conflicts', {
                count: ownershipConflicts.length,
              })}
            </Button>
          ) : null}
          {unresolvedAccessCount > 0 ? (
            <Button
              id="entra-queue-filter-access"
              type="button"
              size="xs"
              variant={effectiveCategoryFilter === 'access' ? 'default' : 'outline'}
              onClick={() => setCategoryFilter('access')}
            >
              {t('integrations.entra.reconciliation.filters.access', {
                count: unresolvedAccessCount,
              })}
            </Button>
          ) : null}
          {incompleteEffects.length > 0 ? (
            <Button
              id="entra-queue-filter-incomplete"
              type="button"
              size="xs"
              variant={effectiveCategoryFilter === 'incomplete' ? 'default' : 'outline'}
              onClick={() => setCategoryFilter('incomplete')}
            >
              {t('integrations.entra.reconciliation.filters.incomplete', {
                count: incompleteEffects.length,
              })}
            </Button>
          ) : null}
          {emailOwnedItems.length > 0 ? (
            <Button
              id="entra-queue-filter-email-owned"
              type="button"
              size="xs"
              variant={effectiveCategoryFilter === 'emailOwned' ? 'default' : 'outline'}
              onClick={() => setCategoryFilter('emailOwned')}
            >
              {t('integrations.entra.reconciliation.filters.emailOwned', {
                count: emailOwnedItems.length,
              })}
            </Button>
          ) : null}
          {ambiguousMatches.length > 0 ? (
            <Button
              id="entra-queue-filter-matches"
              type="button"
              size="xs"
              variant={effectiveCategoryFilter === 'matches' ? 'default' : 'outline'}
              onClick={() => setCategoryFilter('matches')}
            >
              {t('integrations.entra.reconciliation.filters.matches', {
                count: ambiguousMatches.length,
              })}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-block">
        {showConflicts ? (
          <div className="space-y-head" id="entra-queue-section-ownership-conflicts">
            <div className="flex items-center gap-toolbar">
              <AlertTriangle className="h-4 w-4 text-warning" aria-hidden="true" />
              <h4 className="text-sm font-semibold">
                {t('integrations.entra.reconciliation.sections.ownershipConflicts.title', {
                  count: ownershipConflicts.length,
                })}
              </h4>
            </div>
            <p className="text-xs text-muted-foreground">
              {t('integrations.entra.reconciliation.sections.ownershipConflicts.description')}
            </p>
            {ownershipConflicts.map((item) => {
              const person = readablePersonName(item, personFallback);
              const directoryLabel = [item.directoryDisplayName, item.directoryPrimaryDomain]
                .filter(Boolean)
                .join(' · ');

              return (
                <div
                  key={item.queueItemId}
                  className="rounded-md border border-warning/40 bg-warning/5 p-inset text-sm"
                  id={`entra-queue-item-${item.queueItemId}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-toolbar">
                    <p className="font-medium">{person}</p>
                    <Badge variant="warning" size="sm">
                      {t('integrations.entra.reconciliation.ownershipConflict.badge')}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.queuedAt', {
                      identity:
                        item.email ||
                        item.userPrincipalName ||
                        t('integrations.entra.reconciliation.noEmailIdentity'),
                      time: formatDateTime(item.createdAt),
                    })}
                    {directoryLabel ? ` · ${directoryLabel}` : ''}
                  </p>

                  {item.priorOwner ? (
                    <p className="mt-fact text-xs text-muted-foreground">
                      {t('integrations.entra.reconciliation.ownershipConflict.priorOwnerHeld', {
                        client: readableClient(item.priorOwner.clientName, clientFallback),
                      })}
                    </p>
                  ) : null}

                  {item.competingOwners && item.competingOwners.length > 0 ? (
                    <div className="mt-head space-y-fact">
                      <p className="text-xs font-medium">
                        {t('integrations.entra.reconciliation.ownershipConflict.competingClients')}
                      </p>
                      <ul className="space-y-fact">
                        {item.competingOwners.map((owner, idx) => {
                          const criteriaLabels = readableCriteriaLabels(owner.matchedCriteria, t);
                          return (
                            <li
                              key={`${item.queueItemId}-competing-${idx}`}
                              className="flex flex-wrap items-center gap-toolbar text-xs"
                            >
                              <span className="font-medium">
                                {readableClient(owner.clientName, clientFallback)}
                              </span>
                              {criteriaLabels.map((label, tagIdx) => (
                                <Badge key={`${label}-${tagIdx}`} variant="default-muted" size="sm">
                                  {label}
                                </Badge>
                              ))}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}

                  <p className="mt-head rounded-md bg-muted/40 p-inset text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.ownershipConflict.correction')}
                  </p>
                </div>
              );
            })}
          </div>
        ) : null}

        {showAccess ? (
          <div className="space-y-head" id="entra-queue-section-unresolved-access">
            <div className="flex items-center gap-toolbar">
              <ShieldAlert className="h-4 w-4 text-warning" aria-hidden="true" />
              <h4 className="text-sm font-semibold">
                {t('integrations.entra.reconciliation.sections.unresolvedAccess.title', {
                  count: unresolvedAccessCount,
                })}
              </h4>
            </div>

            {legacySeatReviews.map((review) => {
              const payload = review.payload ?? {};
              const matchedEmail =
                typeof payload.matchedEmail === 'string' && payload.matchedEmail.trim()
                  ? payload.matchedEmail.trim()
                  : review.personEmail || null;
              const person =
                review.personDisplayName ||
                matchedEmail ||
                t('integrations.entra.reconciliation.unnamedPerson');
              const seatState = payload.assignmentState === 'active' ? 'active' : 'invited';
              const legacyClientName =
                typeof payload.clientName === 'string' && payload.clientName.trim()
                  ? payload.clientName.trim()
                  : review.sourceClientName || review.destinationClientName;
              const hasMoveClients = Boolean(
                review.sourceClientName &&
                  review.destinationClientName &&
                  review.sourceClientName !== review.destinationClientName
              );

              return (
                <div
                  key={review.effectId}
                  className="rounded-md border border-warning/40 bg-warning/5 p-inset text-sm"
                  id={`entra-queue-legacy-seat-${review.effectId}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-toolbar">
                    <p className="font-medium">
                      {person}
                      {matchedEmail && matchedEmail !== person ? (
                        <span className="font-normal text-muted-foreground"> · {matchedEmail}</span>
                      ) : null}
                    </p>
                    <div className="flex flex-wrap items-center gap-toolbar">
                      <Badge variant="warning" size="sm">
                        {t('integrations.entra.reconciliation.legacySeats.badge')}
                      </Badge>
                      <Badge variant="default-muted" size="sm">
                        {seatState === 'active'
                          ? t('integrations.entra.reconciliation.legacySeats.stateActive')
                          : t('integrations.entra.reconciliation.legacySeats.stateInvited')}
                      </Badge>
                      <Badge variant="default-muted" size="sm">
                        {readableTriggerKind(review.transitionKind, t)}
                      </Badge>
                    </div>
                  </div>
                  <div className="mt-fact flex flex-wrap items-center gap-toolbar text-xs text-muted-foreground">
                    {hasMoveClients ? (
                      <span className="inline-flex items-center gap-toolbar">
                        <span>{review.sourceClientName}</span>
                        <ArrowRight className="h-3 w-3" aria-hidden="true" />
                        <span>{review.destinationClientName}</span>
                      </span>
                    ) : (
                      <span>{readableClient(legacyClientName, clientFallback)}</span>
                    )}
                    <span>·</span>
                    <span>{formatDateTime(review.updatedAt || review.createdAt)}</span>
                  </div>
                  <p className="mt-fact text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.legacySeats.untouchedReason')}
                  </p>
                  <p className="mt-fact rounded-md bg-muted/40 p-inset text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.legacySeats.correction')}
                  </p>
                </div>
              );
            })}

            {portalConflicts.map((item) => {
              const person = readablePersonName(item, personFallback);
              const conflictType =
                typeof item.payload?.conflictType === 'string'
                  ? item.payload.conflictType
                  : 'email_conflict';
              const source =
                typeof item.payload?.source === 'string' ? item.payload.source : 'entra_sync';

              return (
                <div
                  key={item.queueItemId}
                  className="rounded-md border border-warning/40 bg-warning/5 p-inset text-sm"
                  id={`entra-queue-item-${item.queueItemId}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-toolbar">
                    <p className="font-medium">{person}</p>
                    <div className="flex flex-wrap items-center gap-toolbar">
                      <Badge variant="warning" size="sm">
                        {t('integrations.entra.reconciliation.portalConflicts.badge')}
                      </Badge>
                      <Badge variant="default-muted" size="sm">
                        {readablePortalConflictSource(source, t)}
                      </Badge>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {readableClient(item.clientName, clientFallback)} ·{' '}
                    {t('integrations.entra.reconciliation.queuedAt', {
                      identity:
                        item.email ||
                        item.userPrincipalName ||
                        t('integrations.entra.reconciliation.noEmailIdentity'),
                      time: formatDateTime(item.createdAt),
                    })}
                  </p>
                  <p className="mt-fact text-xs font-medium">
                    {readablePortalConflictReason(conflictType, t)}
                  </p>
                  <p className="mt-fact rounded-md bg-muted/40 p-inset text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.portalConflicts.correction')}
                  </p>
                </div>
              );
            })}

            {retainedExclusions.map((item) => {
              const person = readablePersonName(item, personFallback);
              const exclusionReason =
                typeof item.payload?.exclusionReason === 'string'
                  ? item.payload.exclusionReason
                  : 'no_matching_rule';

              return (
                <div
                  key={item.queueItemId}
                  className="rounded-md border border-border/60 p-inset text-sm"
                  id={`entra-queue-item-${item.queueItemId}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-toolbar">
                    <p className="font-medium">{person}</p>
                    <div className="flex flex-wrap items-center gap-toolbar">
                      <Badge variant="warning" size="sm">
                        {t('integrations.entra.reconciliation.retainedExclusion.badge')}
                      </Badge>
                      <Badge variant="default-muted" size="sm">
                        {readableExclusionReason(exclusionReason, t)}
                      </Badge>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {readableClient(item.clientName, clientFallback)} ·{' '}
                    {t('integrations.entra.reconciliation.queuedAt', {
                      identity:
                        item.email ||
                        item.userPrincipalName ||
                        t('integrations.entra.reconciliation.noEmailIdentity'),
                      time: formatDateTime(item.createdAt),
                    })}
                  </p>
                  <p className="mt-fact text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.retainedExclusion.explanation')}
                  </p>
                  <div className="mt-head flex flex-wrap items-center justify-between gap-toolbar rounded-md bg-muted/40 p-inset">
                    <span className="text-xs text-muted-foreground">
                      {t('integrations.entra.reconciliation.retainedExclusion.correction')}
                    </span>
                    <Button
                      id={`entra-queue-dismiss-${item.queueItemId}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={resolvingItemId === item.queueItemId}
                      onClick={() => void handleDismiss(item)}
                    >
                      {t('integrations.entra.reconciliation.actions.dismiss')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        {showIncomplete ? (
          <div className="space-y-head" id="entra-queue-section-incomplete-reconciliations">
            <div className="flex items-center gap-toolbar">
              <Clock className="h-4 w-4 text-warning" aria-hidden="true" />
              <h4 className="text-sm font-semibold">
                {t('integrations.entra.reconciliation.sections.incomplete.title', {
                  count: incompleteEffects.length,
                })}
              </h4>
            </div>
            <p className="text-xs text-muted-foreground">
              {t('integrations.entra.reconciliation.sections.incomplete.description')}
            </p>

            {incompleteEffects.map((effect) => {
              const person =
                effect.personDisplayName ||
                effect.personEmail ||
                t('integrations.entra.reconciliation.unnamedPerson');
              const needsManual = effect.exhausted || effect.manualReviewRequired;

              return (
                <div
                  key={effect.effectId}
                  className="rounded-md border border-border/60 p-inset text-sm"
                  id={`entra-queue-incomplete-${effect.effectId}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-toolbar">
                    <p className="font-medium">
                      {person}
                      {effect.personEmail && effect.personEmail !== person ? (
                        <span className="font-normal text-muted-foreground">
                          {' '}
                          · {effect.personEmail}
                        </span>
                      ) : null}
                    </p>
                    <div className="flex flex-wrap items-center gap-toolbar">
                      <Badge variant={needsManual ? 'error' : 'warning'} size="sm">
                        {needsManual
                          ? t('integrations.entra.reconciliation.incomplete.manualReviewBadge')
                          : effect.status === 'in_progress'
                            ? t('integrations.entra.reconciliation.incomplete.statusInProgress')
                            : effect.status === 'failed'
                              ? t('integrations.entra.reconciliation.incomplete.statusRetrying')
                              : t('integrations.entra.reconciliation.incomplete.statusPending')}
                      </Badge>
                      <Badge variant="default-muted" size="sm">
                        {readableEffectType(effect.effectType, t)}
                      </Badge>
                      <Badge variant="default-muted" size="sm">
                        {effect.phase === 'block'
                          ? t('integrations.entra.reconciliation.incomplete.phaseBlock')
                          : t('integrations.entra.reconciliation.incomplete.phaseEnable')}
                      </Badge>
                    </div>
                  </div>

                  <div className="mt-fact flex flex-wrap items-center gap-toolbar text-xs text-muted-foreground">
                    <span>{readableTriggerKind(effect.transitionKind, t)}</span>
                    {effect.sourceClientName || effect.destinationClientName ? (
                      <>
                        <span>·</span>
                        {effect.sourceClientName && effect.destinationClientName ? (
                          <span className="inline-flex items-center gap-toolbar">
                            <span>{effect.sourceClientName}</span>
                            <ArrowRight className="h-3 w-3" aria-hidden="true" />
                            <span>{effect.destinationClientName}</span>
                          </span>
                        ) : (
                          <span>{effect.sourceClientName || effect.destinationClientName}</span>
                        )}
                      </>
                    ) : null}
                    {effect.maxAttempts > 0 ? (
                      <>
                        <span>·</span>
                        <span>
                          {t('integrations.entra.reconciliation.incomplete.attempts', {
                            count: effect.attemptCount,
                            max: effect.maxAttempts,
                          })}
                        </span>
                      </>
                    ) : null}
                  </div>

                  {effect.blockedByIncompleteBlockPhase ? (
                    <p className="mt-fact text-xs text-warning">
                      {t('integrations.entra.reconciliation.incomplete.waitingOnBlockPhase')}
                    </p>
                  ) : null}

                  {effect.lastError ? (
                    <p className="mt-fact text-xs text-destructive">{effect.lastError}</p>
                  ) : null}

                  <p className="mt-head rounded-md bg-muted/40 p-inset text-xs text-muted-foreground">
                    {needsManual
                      ? t('integrations.entra.reconciliation.incomplete.nextActionManual')
                      : t('integrations.entra.reconciliation.incomplete.nextActionAutomatic')}
                  </p>
                </div>
              );
            })}
          </div>
        ) : null}

        {showEmailOwned ? (
          <div id="entra-queue-section-email-owned">
            <SettingsPart
              title={t('integrations.entra.reconciliation.sections.emailOwned.title', {
                count: emailOwnedItems.length,
              })}
              help={t('integrations.entra.reconciliation.sections.emailOwned.description')}
            >
            <div className="space-y-block">
              {emailOwnedItems.map((item) => (
                <div
                  key={item.queueItemId}
                  className="rounded-md border border-border/60 p-tile text-sm"
                  id={`entra-queue-item-${item.queueItemId}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-toolbar">
                    <p className="font-medium">{readablePersonName(item, personFallback)}</p>
                    <Badge variant="warning" size="sm" id={`entra-queue-reason-${item.queueItemId}`}>
                      {t('integrations.entra.reconciliation.reason.emailOwnedByOtherClient')}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('integrations.entra.reconciliation.queuedAt', {
                      identity:
                        item.email ||
                        item.userPrincipalName ||
                        t('integrations.entra.reconciliation.noEmailIdentity'),
                      time: formatDateTime(item.createdAt),
                    })}
                  </p>
                  <div
                    className="mt-fact text-xs text-muted-foreground"
                    id={`entra-queue-owner-${item.queueItemId}`}
                  >
                    {item.owner?.visible ? (
                      <>
                        <p>
                          {item.owner.clientName
                            ? t('integrations.entra.reconciliation.owner.at', {
                                name: item.owner.fullName,
                                client: item.owner.clientName,
                              })
                            : t('integrations.entra.reconciliation.owner.noClient', {
                                name: item.owner.fullName,
                              })}
                        </p>
                        {item.owner.kind === 'additional' ? (
                          <p>{t('integrations.entra.reconciliation.owner.additionalNote')}</p>
                        ) : null}
                        {item.owner.isInactive ? (
                          <p>{t('integrations.entra.reconciliation.owner.inactiveNote')}</p>
                        ) : null}
                      </>
                    ) : (
                      <p>{t('integrations.entra.reconciliation.owner.hidden')}</p>
                    )}
                  </div>
                  <div className="mt-block flex flex-wrap gap-toolbar">
                    <Button
                      id={`entra-queue-dismiss-${item.queueItemId}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={resolvingItemId === item.queueItemId}
                      onClick={() => void handleDismiss(item)}
                    >
                      {t('integrations.entra.reconciliation.actions.dismiss')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
            </SettingsPart>
          </div>
        ) : null}

        {showMatches ? (
          <div className="space-y-head" id="entra-queue-section-ambiguous-matches">
            {activeCategoryCount > 1 ? (
              <h4 className="text-sm font-semibold">
                {t('integrations.entra.reconciliation.sections.ambiguousMatches.title', {
                  count: ambiguousMatches.length,
                })}
              </h4>
            ) : null}
            {ambiguousMatches.map((item) => (
              <div
                key={item.queueItemId}
                className="rounded-md border border-border/60 p-inset text-sm"
                id={`entra-queue-item-${item.queueItemId}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-toolbar">
                  <p className="font-medium">{readablePersonName(item, personFallback)}</p>
                  {item.clientName ? (
                    <Badge variant="default-muted" size="sm">
                      {item.clientName}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('integrations.entra.reconciliation.queuedAt', {
                    identity:
                      item.email ||
                      item.userPrincipalName ||
                      t('integrations.entra.reconciliation.noEmailIdentity'),
                    time: formatDateTime(item.createdAt),
                  })}
                </p>
                <p className="mt-fact text-xs text-muted-foreground">
                  {t('integrations.entra.reconciliation.candidate.label', {
                    count: item.candidateContacts.length,
                  })}
                </p>
                {item.candidateContacts.length > 0 ? (
                  <ul className="mt-fact list-disc pl-indent text-xs text-muted-foreground">
                    {item.candidateContacts.slice(0, 3).map((candidate, index) => (
                      <li key={`${item.queueItemId}-candidate-${index}`}>
                        {String(
                          candidate.fullName ||
                            candidate.email ||
                            t('integrations.entra.reconciliation.candidate.fallback')
                        )}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="mt-block space-y-head">
                  {item.clientId ? (
                    <p className="text-xs text-muted-foreground">
                      {item.clientName
                        ? t('integrations.entra.reconciliation.scopedToNamedClient', {
                            client: item.clientName,
                          })
                        : t('integrations.entra.reconciliation.scopedToMappedClient')}
                    </p>
                  ) : null}
                  <SettingsRow>
                    <ContactPicker
                      id={`entra-queue-existing-contact-${item.queueItemId}`}
                      contacts={
                        item.clientId ? contactsByClient.get(item.clientId) || [] : allContacts
                      }
                      value={existingContactIdByItem[item.queueItemId] || ''}
                      onValueChange={(val) => {
                        setExistingContactIdByItem((current) => ({
                          ...current,
                          [item.queueItemId]: val,
                        }));
                      }}
                      placeholder={t('integrations.entra.reconciliation.contactPicker.placeholder')}
                      label={t('integrations.entra.reconciliation.contactPicker.label')}
                      buttonWidth="full"
                      onAddNew={() => setQuickAddItem(item)}
                    />
                    <Button
                      id={`entra-queue-resolve-existing-${item.queueItemId}`}
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={resolvingItemId === item.queueItemId}
                      onClick={() => void handleResolveExisting(item)}
                    >
                      {t('integrations.entra.reconciliation.actions.resolveExisting')}
                    </Button>
                    <Button
                      id={`entra-queue-resolve-new-${item.queueItemId}`}
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={resolvingItemId === item.queueItemId}
                      onClick={() => void handleResolveNew(item)}
                    >
                      {t('integrations.entra.reconciliation.actions.resolveNew')}
                    </Button>
                    <Button
                      id={`entra-queue-dismiss-${item.queueItemId}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={resolvingItemId === item.queueItemId}
                      onClick={() => void handleDismiss(item)}
                    >
                      {t('integrations.entra.reconciliation.actions.dismiss')}
                    </Button>
                  </SettingsRow>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <QuickAddContact
        isOpen={quickAddItem !== null}
        onClose={() => setQuickAddItem(null)}
        onContactAdded={(newContact) => {
          setAllContacts((currentContacts) => {
            const existingIndex = currentContacts.findIndex(
              (contact) => contact.contact_name_id === newContact.contact_name_id
            );
            if (existingIndex >= 0) {
              const nextContacts = [...currentContacts];
              nextContacts[existingIndex] = newContact;
              return nextContacts;
            }
            return [...currentContacts, newContact];
          });
          if (quickAddItem) {
            setExistingContactIdByItem((current) => ({
              ...current,
              [quickAddItem.queueItemId]: newContact.contact_name_id,
            }));
          }
          setQuickAddItem(null);
        }}
        selectedClientId={quickAddItem?.clientId || null}
      />
    </EntraSection>
  );
}
