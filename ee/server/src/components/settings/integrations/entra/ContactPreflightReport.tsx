'use client';

import React from 'react';
import { AlertTriangle, ArrowRight, Building2, Eye, ShieldAlert } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Progress } from '@alga-psa/ui/components/Progress';
import { EntraSection } from './EntraSection';
import { RelativeTime } from './RelativeTime';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type {
  EntraPreflightAmbiguousSample,
  EntraPreflightBucketId,
  EntraPreflightClientGroup,
  EntraPreflightDepartureSample,
  EntraPreflightExclusionSample,
  EntraPreflightIdentity,
  EntraPreflightIdentitySample,
  EntraPreflightMatchedCriteria,
  EntraPreflightPortalConsequence,
  EntraPreflightResponse,
  EntraPreflightTransferSample,
} from '@alga-psa/integrations/actions';

interface ContactPreflightReportProps {
  report: EntraPreflightResponse;
  /** Re-run the preflight. Omitted where the report is not the caller's to refresh. */
  onRecheck?: () => void;
  rechecking?: boolean;
}

/** Read order: what will be created first, then what needs a person. */
const BUCKET_ORDER: EntraPreflightBucketId[] = [
  'create',
  'link',
  'needs_decision',
  'conflict',
  'dismissed',
  'mark_inactive',
  'no_change',
];

const BUCKET_LABEL_KEYS: Record<EntraPreflightBucketId, string> = {
  create: 'integrations.entra.preflight.buckets.create.label',
  link: 'integrations.entra.preflight.buckets.link.label',
  needs_decision: 'integrations.entra.preflight.buckets.needsDecision.label',
  conflict: 'integrations.entra.preflight.buckets.conflict.label',
  dismissed: 'integrations.entra.preflight.buckets.dismissed.label',
  mark_inactive: 'integrations.entra.preflight.buckets.markInactive.label',
  no_change: 'integrations.entra.preflight.buckets.noChange.label',
};

const BUCKET_DESCRIPTION_KEYS: Record<EntraPreflightBucketId, string> = {
  create: 'integrations.entra.preflight.buckets.create.description',
  link: 'integrations.entra.preflight.buckets.link.description',
  needs_decision: 'integrations.entra.preflight.buckets.needsDecision.description',
  conflict: 'integrations.entra.preflight.buckets.conflict.description',
  dismissed: 'integrations.entra.preflight.buckets.dismissed.description',
  mark_inactive: 'integrations.entra.preflight.buckets.markInactive.description',
  no_change: 'integrations.entra.preflight.buckets.noChange.description',
};

const BUCKET_BAR_CLASSES: Record<EntraPreflightBucketId, string> = {
  create: 'bg-success',
  link: 'bg-primary-500',
  needs_decision: 'bg-warning',
  conflict: 'bg-warning',
  dismissed: 'bg-muted-foreground/40',
  mark_inactive: 'bg-destructive',
  no_change: 'bg-muted-foreground/40',
};

type ClientOutcomeKey =
  | 'joins'
  | 'updates'
  | 'transfers'
  | 'exclusions'
  | 'departures'
  | 'unchanged'
  | 'dismissed'
  | 'ambiguous';

const OUTCOME_BAR_CLASSES: Record<ClientOutcomeKey, string> = {
  joins: 'bg-success',
  updates: 'bg-primary-500',
  transfers: 'bg-primary-500',
  exclusions: 'bg-warning',
  departures: 'bg-destructive',
  unchanged: 'bg-muted-foreground/40',
  dismissed: 'bg-muted-foreground/40',
  ambiguous: 'bg-warning',
};

type TFunction = (key: string, options?: Record<string, unknown>) => string;

function readableIdentityLabel(
  identity: Pick<EntraPreflightIdentitySample, 'displayName' | 'email' | 'userPrincipalName'>,
  fallback: string
): string {
  return identity.displayName || identity.email || identity.userPrincipalName || fallback;
}

function readableClientName(name: string | null | undefined, fallback: string): string {
  return name && name.trim().length > 0 ? name.trim() : fallback;
}

function readableExclusionReason(reason: string, t: TFunction): string {
  const keyMap: Record<string, string> = {
    no_matching_rule: 'integrations.entra.preflight.reasons.noMatchingRule',
    guest_user: 'integrations.entra.preflight.reasons.guestUser',
    unlicensed: 'integrations.entra.preflight.reasons.unlicensed',
    shared_mailbox: 'integrations.entra.userImportFilter.sharedMailboxReason',
    excluded_group: 'integrations.entra.preflight.reasons.excludedGroup',
    not_in_include_group: 'integrations.entra.preflight.reasons.notInIncludeGroup',
    excluded_pattern: 'integrations.entra.preflight.reasons.excludedPattern',
    account_disabled: 'integrations.entra.preflight.reasons.accountDisabled',
    account_deleted: 'integrations.entra.preflight.reasons.accountDeleted',
  };
  const key = keyMap[reason];
  return key ? t(key) : reason.replaceAll('_', ' ');
}

const KNOWN_DEFERRED_REASONS = new Set([
  'unknown_group_membership',
  'incomplete_directory_read',
  'incomplete_delta',
  'incomplete_user_facts',
  'unavailable_attribute',
  'unknown_eligibility_group',
  'fresh_read_required',
]);

function formatDeferredReason(reason: string, t: TFunction): string {
  if (KNOWN_DEFERRED_REASONS.has(reason)) {
    return t(`integrations.entra.preflight.deferredReasons.${reason}`);
  }
  return t('integrations.entra.preflight.deferredReasons.fallback');
}

function formatCriteriaTags(criteria: EntraPreflightMatchedCriteria, t: TFunction): string[] {
  const tags: string[] = [];
  if (criteria.legacyUnrestricted) {
    tags.push(t('integrations.entra.preflight.criteria.allEligibleUsers'));
    return tags;
  }

  let unnamedGroups = 0;
  for (const group of criteria.groups) {
    if (group.displayName) {
      tags.push(t('integrations.entra.preflight.criteria.group', { value: group.displayName }));
    } else {
      unnamedGroups += 1;
    }
  }
  if (unnamedGroups > 0) {
    tags.push(
      unnamedGroups === 1
        ? t('integrations.entra.preflight.criteria.unnamedGroupOne')
        : t('integrations.entra.preflight.criteria.unnamedGroupMany', { count: unnamedGroups })
    );
  }
  for (const domain of criteria.mailDomains) {
    tags.push(t('integrations.entra.preflight.criteria.emailDomain', { value: domain }));
  }
  for (const suffix of criteria.upnSuffixes) {
    tags.push(t('integrations.entra.preflight.criteria.upnSuffix', { value: suffix }));
  }
  for (const department of criteria.departments) {
    tags.push(t('integrations.entra.preflight.criteria.department', { value: department }));
  }
  for (const company of criteria.companyNames) {
    tags.push(t('integrations.entra.preflight.criteria.companyName', { value: company }));
  }
  return tags;
}

function formatPortalConsequenceLabels(
  portal: EntraPreflightPortalConsequence | undefined,
  t: TFunction
): string[] {
  if (!portal) return [];
  const labels: string[] = [];
  if (portal.sourceAccessRevoked) {
    labels.push(t('integrations.entra.preflight.consequences.sourcePortalRevoked'));
  }
  if (portal.sourcePendingInvitationsRevoked > 0) {
    labels.push(
      portal.sourcePendingInvitationsRevoked === 1
        ? t('integrations.entra.preflight.consequences.sourcePortalInviteRevokedOne')
        : t('integrations.entra.preflight.consequences.sourcePortalInviteRevokedMany', {
            count: portal.sourcePendingInvitationsRevoked,
          })
    );
  }
  if (portal.destinationOutcome === 'enable') {
    labels.push(
      portal.destinationDefaultRoleName
        ? t('integrations.entra.preflight.consequences.destPortalEnableWithRole', {
            role: portal.destinationDefaultRoleName,
          })
        : t('integrations.entra.preflight.consequences.destPortalEnable')
    );
  } else if (portal.destinationOutcome === 'deny') {
    labels.push(
      portal.destinationEntitlementGroupName
        ? t('integrations.entra.preflight.consequences.destPortalDenyMissingGroup', {
            group: portal.destinationEntitlementGroupName,
          })
        : t('integrations.entra.preflight.consequences.destPortalDeny')
    );
  } else if (portal.destinationOutcome === 'workflow_managed') {
    labels.push(t('integrations.entra.preflight.consequences.destPortalWorkflow'));
  } else if (portal.destinationOutcome === 'disabled') {
    labels.push(t('integrations.entra.preflight.consequences.destPortalDisabled'));
  } else if (portal.destinationOutcome === 'unknown') {
    labels.push(t('integrations.entra.preflight.consequences.destPortalUnknown'));
  }
  return labels;
}

function formatSeatConsequenceLabels(
  seatActions: ReadonlyArray<'withdraw_invitation' | 'revoke_seat'> | undefined,
  legacyReviewCount: number | undefined,
  t: TFunction
): string[] {
  const labels: string[] = [];
  for (const action of seatActions ?? []) {
    if (action === 'withdraw_invitation') {
      labels.push(t('integrations.entra.preflight.consequences.withdrawCoManagedInvitation'));
    } else if (action === 'revoke_seat') {
      labels.push(t('integrations.entra.preflight.consequences.revokeCoManagedSeat'));
    }
  }
  if (legacyReviewCount && legacyReviewCount > 0) {
    labels.push(
      legacyReviewCount === 1
        ? t('integrations.entra.preflight.consequences.legacySeatReviewOne')
        : t('integrations.entra.preflight.consequences.legacySeatReviewMany', {
            count: legacyReviewCount,
          })
    );
  }
  return labels;
}

function renderOwnershipConflictItem(
  sample: EntraPreflightAmbiguousSample,
  t: TFunction,
  keyPrefix: string
): React.JSX.Element {
  const personFallback = t('integrations.entra.preflight.unnamedPerson');
  const clientFallback = t('integrations.entra.preflight.unnamedClient');
  const label = readableIdentityLabel(sample, personFallback);

  return (
    <li
      key={`${keyPrefix}-${sample.entraObjectId}`}
      className="rounded-md border border-border/50 bg-[rgb(var(--color-card))] p-2.5 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {label}
          {sample.email && sample.email !== label ? (
            <span className="font-normal text-muted-foreground"> · {sample.email}</span>
          ) : null}
        </span>
        <Badge variant="warning" size="sm">
          {t('integrations.entra.preflight.outcomes.ownershipConflictBadge')}
        </Badge>
      </div>
      {sample.priorOwnerClientId ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('integrations.entra.preflight.outcomes.priorOwnerHeld', {
            client: readableClientName(sample.priorOwnerClientName, clientFallback),
          })}
        </p>
      ) : null}
      {sample.competingOwners && sample.competingOwners.length > 0 ? (
        <ul className="mt-1.5 space-y-1">
          {sample.competingOwners.map((owner, index) => {
            const criteriaTags = formatCriteriaTags(owner.matchedCriteria, t);
            return (
              <li
                key={`${keyPrefix}-${sample.entraObjectId}-owner-${index}`}
                className="flex flex-wrap items-center gap-1.5 text-xs"
              >
                <span className="font-medium">
                  {readableClientName(owner.clientName, clientFallback)}
                </span>
                {criteriaTags.map((tag, tagIdx) => (
                  <Badge key={`${tag}-${tagIdx}`} variant="default-muted" size="sm">
                    {tag}
                  </Badge>
                ))}
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

function renderTransferItem(
  sample: EntraPreflightTransferSample,
  t: TFunction,
  keyPrefix: string
): React.JSX.Element {
  const personFallback = t('integrations.entra.preflight.unnamedPerson');
  const clientFallback = t('integrations.entra.preflight.unnamedClient');
  const label = readableIdentityLabel(sample, personFallback);
  const fromClient = readableClientName(sample.fromClientName, clientFallback);
  const toClient = readableClientName(sample.toClientName, clientFallback);

  const sourceOutcomeLabel =
    sample.sourceOutcome === 'deactivate'
      ? t('integrations.entra.preflight.transfers.sourceDeactivate', { client: fromClient })
      : t('integrations.entra.preflight.transfers.sourceRetain', { client: fromClient });

  const destOutcomeLabel =
    sample.destinationOutcome === 'create'
      ? t('integrations.entra.preflight.transfers.destCreate', { client: toClient })
      : sample.destinationOutcome === 'link'
        ? t('integrations.entra.preflight.transfers.destLink', { client: toClient })
        : sample.destinationOutcome === 'ambiguous'
          ? t('integrations.entra.preflight.transfers.destAmbiguous', { client: toClient })
          : t('integrations.entra.preflight.transfers.destBlocked', { client: toClient });

  const portalLabels = formatPortalConsequenceLabels(sample.portalConsequence, t);
  const seatLabels = formatSeatConsequenceLabels(
    sample.coManagedSeatConsequences,
    sample.legacyCoManagedSeatReviewCount,
    t
  );

  return (
    <li
      key={`${keyPrefix}-${sample.entraObjectId}-${sample.direction}`}
      className="rounded-md border border-border/50 bg-[rgb(var(--color-card))] p-2.5 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {label}
          {sample.email && sample.email !== label ? (
            <span className="font-normal text-muted-foreground"> · {sample.email}</span>
          ) : null}
        </span>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium">
          <span>{fromClient}</span>
          <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <span>{toClient}</span>
        </span>
      </div>
      <div className="mt-1.5 space-y-1 text-xs text-muted-foreground">
        <p>{sourceOutcomeLabel}</p>
        <p>{destOutcomeLabel}</p>
        {sample.blockedMessage ? (
          <p className="text-destructive">{sample.blockedMessage}</p>
        ) : null}
      </div>
      {portalLabels.length > 0 || seatLabels.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {portalLabels.map((text, idx) => (
            <Badge key={`portal-${idx}`} variant="default-muted" size="sm">
              {text}
            </Badge>
          ))}
          {seatLabels.map((text, idx) => (
            <Badge key={`seat-${idx}`} variant="warning" size="sm">
              {text}
            </Badge>
          ))}
        </div>
      ) : null}
    </li>
  );
}

function renderExclusionItem(
  sample: EntraPreflightExclusionSample,
  t: TFunction,
  keyPrefix: string
): React.JSX.Element {
  const personFallback = t('integrations.entra.preflight.unnamedPerson');
  const label = readableIdentityLabel(sample, personFallback);
  const portalLabels = formatPortalConsequenceLabels(sample.portalConsequence, t);
  const seatLabels = formatSeatConsequenceLabels(
    sample.coManagedSeatConsequences,
    sample.legacyCoManagedSeatReviewCount,
    t
  );

  return (
    <li
      key={`${keyPrefix}-${sample.entraObjectId}`}
      className="rounded-md border border-border/50 bg-[rgb(var(--color-card))] p-2 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {label}
          {sample.email && sample.email !== label ? (
            <span className="font-normal text-muted-foreground"> · {sample.email}</span>
          ) : null}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={sample.outcome === 'deactivate' ? 'error' : 'warning'} size="sm">
            {sample.outcome === 'deactivate'
              ? t('integrations.entra.preflight.exclusions.deactivatedBadge')
              : t('integrations.entra.preflight.exclusions.retainedBadge')}
          </Badge>
          <Badge variant="default-muted" size="sm">
            {readableExclusionReason(sample.exclusionReason, t)}
          </Badge>
        </div>
      </div>
      {portalLabels.length > 0 || seatLabels.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {portalLabels.map((text, idx) => (
            <Badge key={`portal-${idx}`} variant="default-muted" size="sm">
              {text}
            </Badge>
          ))}
          {seatLabels.map((text, idx) => (
            <Badge key={`seat-${idx}`} variant="warning" size="sm">
              {text}
            </Badge>
          ))}
        </div>
      ) : null}
    </li>
  );
}

function renderDepartureItem(
  sample: EntraPreflightDepartureSample,
  t: TFunction,
  keyPrefix: string
): React.JSX.Element {
  const personFallback = t('integrations.entra.preflight.unnamedPerson');
  const label = readableIdentityLabel(sample, personFallback);
  const portalLabels = formatPortalConsequenceLabels(sample.portalConsequence, t);
  const seatLabels = formatSeatConsequenceLabels(
    sample.coManagedSeatConsequences,
    sample.legacyCoManagedSeatReviewCount,
    t
  );

  return (
    <li
      key={`${keyPrefix}-${sample.entraObjectId}`}
      className="rounded-md border border-border/50 bg-[rgb(var(--color-card))] p-2 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {label}
          {sample.email && sample.email !== label ? (
            <span className="font-normal text-muted-foreground"> · {sample.email}</span>
          ) : null}
        </span>
        <Badge variant="error" size="sm">
          {sample.departureReason === 'deleted'
            ? t('integrations.entra.preflight.departures.deletedBadge')
            : t('integrations.entra.preflight.departures.disabledBadge')}
        </Badge>
      </div>
      {portalLabels.length > 0 || seatLabels.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {portalLabels.map((text, idx) => (
            <Badge key={`portal-${idx}`} variant="default-muted" size="sm">
              {text}
            </Badge>
          ))}
          {seatLabels.map((text, idx) => (
            <Badge key={`seat-${idx}`} variant="warning" size="sm">
              {text}
            </Badge>
          ))}
        </div>
      ) : null}
    </li>
  );
}

/**
 * What the sync would do, before it does it.
 *
 * Groups dry-run outcomes by client for shared and single-client directories,
 * showing counts and expandable drill-downs for joins, updates, transfers
 * (both sides + portal/invitation/co-managed seat consequences), exclusions,
 * departures, unchanged, unassigned, and ambiguous/conflicting identities.
 * Gracefully falls back to the legacy bucket layout for minimal payloads.
 */
export function ContactPreflightReport({
  report,
  onRecheck,
  rechecking = false,
}: ContactPreflightReportProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [expandedLegacyBucket, setExpandedLegacyBucket] =
    React.useState<EntraPreflightBucketId | null>(null);
  const [expandedKeys, setExpandedKeys] = React.useState<Record<string, boolean>>({});

  const toggleExpanded = React.useCallback((key: string) => {
    setExpandedKeys((current) => ({ ...current, [key]: !current[key] }));
  }, []);

  const directoryPreview = report.directoryPreview;
  const hasGroupedPreview = Boolean(directoryPreview && directoryPreview.clients.length > 0);
  const personFallback = t('integrations.entra.preflight.unnamedPerson');
  const clientFallback = t('integrations.entra.preflight.unnamedClient');

  const resolvedDirectoryTotal = hasGroupedPreview
    ? typeof directoryPreview!.totalDirectoryIdentities === 'number' &&
      Number.isFinite(directoryPreview!.totalDirectoryIdentities)
      ? directoryPreview!.totalDirectoryIdentities
      : directoryPreview!.clients.reduce(
          (sum, client) =>
            sum +
            client.joins.count +
            client.updates.count +
            client.exclusions.count +
            client.departures.count +
            client.unchanged.count +
            (client.dismissed?.count ?? 0) +
            client.ambiguous.localMatchCount +
            (client.ambiguous.emailConflictCount ?? 0),
          0
        ) +
        directoryPreview!.transfers.count +
        directoryPreview!.ownershipConflicts.count +
        directoryPreview!.unassigned.count +
        directoryPreview!.deferred.count
    : 0;

  const totalChecked = hasGroupedPreview
    ? Math.max(report.totalIdentities || 0, resolvedDirectoryTotal)
    : Math.max(
        report.totalIdentities || 0,
        (report.buckets ?? []).reduce((sum, bucket) => sum + (bucket.count || 0), 0)
      );

  const visibleWarnings = (report.warnings ?? []).filter(
    (warning) =>
      !warning.startsWith('User type data unavailable') &&
      !warning.startsWith('License data unavailable')
  );

  const seatSummary =
    directoryPreview?.coManagedSeatConsequences ?? report.coManagedSeatConsequences;
  const legacyReviewSummary =
    directoryPreview?.legacyCoManagedSeatReviews ?? report.legacyCoManagedSeatReviews;
  const hasAccessConsequences =
    (seatSummary?.total ?? 0) > 0 || (legacyReviewSummary?.count ?? 0) > 0;

  const renderClientCard = (client: EntraPreflightClientGroup, isSharedDirectory: boolean) => {
    const clientName = readableClientName(client.clientName, clientFallback);
    const baseTotal = Math.max(client.totalIdentities, 1);

    const rows: Array<{
      key: ClientOutcomeKey;
      label: string;
      count: number;
      show: boolean;
      summaryDetail?: string;
      renderDetails: () => React.JSX.Element;
    }> = [
      {
        key: 'joins',
        label: t('integrations.entra.preflight.outcomes.joins.label'),
        count: client.joins.count,
        show: true,
        summaryDetail:
          client.joins.count > 0
            ? [
                client.joins.createdCount > 0
                  ? t('integrations.entra.preflight.outcomes.joins.createdCount', {
                      count: client.joins.createdCount,
                    })
                  : null,
                client.joins.linkedCount > 0
                  ? t('integrations.entra.preflight.outcomes.joins.linkedCount', {
                      count: client.joins.linkedCount,
                    })
                  : null,
                client.joins.returnedCount > 0
                  ? t('integrations.entra.preflight.outcomes.joins.returnedCount', {
                      count: client.joins.returnedCount,
                    })
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.joins.description')}
            </p>
            <ul
              className="space-y-1.5"
              id={`entra-preflight-samples-${client.clientId}-joins`}
            >
              {client.joins.samples.map((sample) => {
                const label = readableIdentityLabel(sample, personFallback);
                return (
                  <li
                    key={`${client.clientId}-join-${sample.entraObjectId}`}
                    className="flex flex-wrap items-center justify-between gap-2 text-sm"
                  >
                    <span className="min-w-0 truncate">
                      {label}
                      {sample.email && sample.email !== label ? ` · ${sample.email}` : ''}
                    </span>
                    <Badge
                      variant={
                        sample.action === 'create'
                          ? 'success'
                          : sample.action === 'return'
                            ? 'warning'
                            : 'default-muted'
                      }
                      size="sm"
                    >
                      {sample.action === 'create'
                        ? t('integrations.entra.preflight.outcomes.joins.actionCreate')
                        : sample.action === 'return'
                          ? t('integrations.entra.preflight.outcomes.joins.actionReturn')
                          : t('integrations.entra.preflight.outcomes.joins.actionLink')}
                    </Badge>
                  </li>
                );
              })}
              {client.joins.count > client.joins.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.joins.count - client.joins.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        key: 'updates',
        label: t('integrations.entra.preflight.outcomes.updates.label'),
        count: client.updates.count,
        show: true,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.updates.description')}
            </p>
            <ul
              className="flex flex-wrap gap-x-4 gap-y-1"
              id={`entra-preflight-samples-${client.clientId}-updates`}
            >
              {client.updates.samples.map((sample) => {
                const label = readableIdentityLabel(sample, personFallback);
                return (
                  <li key={`${client.clientId}-upd-${sample.entraObjectId}`} className="text-sm">
                    {label}
                    {sample.email && sample.email !== label ? ` · ${sample.email}` : ''}
                  </li>
                );
              })}
              {client.updates.count > client.updates.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.updates.count - client.updates.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        key: 'transfers',
        label: t('integrations.entra.preflight.outcomes.transfers.label'),
        count: client.transfers.count,
        show: isSharedDirectory || client.transfers.count > 0,
        summaryDetail:
          client.transfers.count > 0
            ? [
                client.transfers.incomingCount > 0
                  ? t('integrations.entra.preflight.outcomes.transfers.incomingCount', {
                      count: client.transfers.incomingCount,
                    })
                  : null,
                client.transfers.outgoingCount > 0
                  ? t('integrations.entra.preflight.outcomes.transfers.outgoingCount', {
                      count: client.transfers.outgoingCount,
                    })
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.transfers.description')}
            </p>
            <ul
              className="space-y-2"
              id={`entra-preflight-samples-${client.clientId}-transfers`}
            >
              {client.transfers.samples.map((sample) =>
                renderTransferItem(sample, t, `${client.clientId}-tx`)
              )}
              {client.transfers.count > client.transfers.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.transfers.count - client.transfers.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        key: 'exclusions',
        label: t('integrations.entra.preflight.outcomes.exclusions.label'),
        count: client.exclusions.count,
        show: isSharedDirectory || client.exclusions.count > 0,
        summaryDetail:
          client.exclusions.count > 0
            ? [
                client.exclusions.deactivatedCount > 0
                  ? t('integrations.entra.preflight.outcomes.exclusions.deactivatedCount', {
                      count: client.exclusions.deactivatedCount,
                    })
                  : null,
                client.exclusions.retainedCount > 0
                  ? t('integrations.entra.preflight.outcomes.exclusions.retainedCount', {
                      count: client.exclusions.retainedCount,
                    })
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.exclusions.description')}
            </p>
            <ul
              className="space-y-1.5"
              id={`entra-preflight-samples-${client.clientId}-exclusions`}
            >
              {client.exclusions.samples.map((sample) =>
                renderExclusionItem(sample, t, `${client.clientId}-exc`)
              )}
              {client.exclusions.count > client.exclusions.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.exclusions.count - client.exclusions.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        key: 'departures',
        label: t('integrations.entra.preflight.outcomes.departures.label'),
        count: client.departures.count,
        show: true,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.departures.description')}
            </p>
            <ul
              className="space-y-1.5"
              id={`entra-preflight-samples-${client.clientId}-departures`}
            >
              {client.departures.samples.map((sample) =>
                renderDepartureItem(sample, t, `${client.clientId}-dep`)
              )}
              {client.departures.count > client.departures.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.departures.count - client.departures.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        key: 'ambiguous',
        label: t('integrations.entra.preflight.outcomes.ambiguous.label'),
        count: client.ambiguous.count,
        show: isSharedDirectory || client.ambiguous.count > 0,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.ambiguous.description')}
            </p>
            <ul
              className="space-y-2"
              id={`entra-preflight-samples-${client.clientId}-ambiguous`}
            >
              {client.ambiguous.samples.map((sample) => {
                if (sample.kind === 'ownership_conflict') {
                  return renderOwnershipConflictItem(sample, t, `${client.clientId}-amb`);
                }
                const label = readableIdentityLabel(sample, personFallback);
                const badgeKey =
                  sample.kind === 'email_owned_by_other_client'
                    ? 'integrations.entra.preflight.outcomes.emailOwnedBadge'
                    : 'integrations.entra.preflight.outcomes.localAmbiguousBadge';
                return (
                  <li
                    key={`${client.clientId}-amb-${sample.entraObjectId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-[rgb(var(--color-card))] p-2 text-sm"
                  >
                    <span>
                      {label}
                      {sample.email && sample.email !== label ? ` · ${sample.email}` : ''}
                    </span>
                    <Badge variant="warning" size="sm">
                      {t(badgeKey)}
                    </Badge>
                  </li>
                );
              })}
              {client.ambiguous.count > client.ambiguous.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.ambiguous.count - client.ambiguous.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        // Email held at another client and the review item already dismissed: skipped, not waiting on anyone.
        // LEVERAGE: pattern preflight-identity-name-list — unchanged, updates and dismissed each render the same name · email list with a "more" tail.
        key: 'dismissed',
        label: t('integrations.entra.preflight.outcomes.dismissed.label'),
        count: client.dismissed?.count ?? 0,
        show: (client.dismissed?.count ?? 0) > 0,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.dismissed.description')}
            </p>
            <ul
              className="flex flex-wrap gap-x-4 gap-y-1"
              id={`entra-preflight-samples-${client.clientId}-dismissed`}
            >
              {(client.dismissed?.samples ?? []).map((sample) => {
                const label = readableIdentityLabel(sample, personFallback);
                return (
                  <li key={`${client.clientId}-dis-${sample.entraObjectId}`} className="text-sm">
                    {label}
                    {sample.email && sample.email !== label ? ` · ${sample.email}` : ''}
                  </li>
                );
              })}
              {(client.dismissed?.count ?? 0) > (client.dismissed?.samples.length ?? 0) ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: (client.dismissed?.count ?? 0) - (client.dismissed?.samples.length ?? 0),
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
      {
        key: 'unchanged',
        label: t('integrations.entra.preflight.outcomes.unchanged.label'),
        count: client.unchanged.count,
        show: true,
        renderDetails: () => (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t('integrations.entra.preflight.outcomes.unchanged.description')}
            </p>
            <ul
              className="flex flex-wrap gap-x-4 gap-y-1"
              id={`entra-preflight-samples-${client.clientId}-unchanged`}
            >
              {client.unchanged.samples.map((sample) => {
                const label = readableIdentityLabel(sample, personFallback);
                return (
                  <li key={`${client.clientId}-unc-${sample.entraObjectId}`} className="text-sm">
                    {label}
                    {sample.email && sample.email !== label ? ` · ${sample.email}` : ''}
                  </li>
                );
              })}
              {client.unchanged.count > client.unchanged.samples.length ? (
                <li className="text-sm text-muted-foreground">
                  {t('integrations.entra.preflight.moreNames', {
                    count: client.unchanged.count - client.unchanged.samples.length,
                  })}
                </li>
              ) : null}
            </ul>
          </div>
        ),
      },
    ];

    return (
      <div
        key={client.mappingId || client.clientId}
        id={`entra-preflight-client-${client.clientId}`}
        className="border-t border-border/60 pt-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Building2 className="h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{clientName}</p>
              {client.primaryDomain || client.directoryDisplayName ? (
                <p className="truncate text-xs text-muted-foreground">
                  {[client.directoryDisplayName, client.primaryDomain].filter(Boolean).join(' · ')}
                </p>
              ) : null}
            </div>
          </div>
          <Badge variant="default-muted" size="sm">
            {t('integrations.entra.preflight.clientIdentityCount', {
              count: client.totalIdentities,
            })}
          </Badge>
        </div>

        <div className="mt-3 space-y-2">
          {rows
            .filter((row) => row.show)
            .map((row) => {
              const expandKey = `${client.clientId}:${row.key}`;
              const isExpanded = Boolean(expandedKeys[expandKey]);
              const percent = Math.round((row.count / baseTotal) * 100);

              return (
                <div
                  key={row.key}
                  id={`entra-preflight-client-${client.clientId}-${row.key}`}
                >
                  <div className="flex items-center gap-3">
                    <span className="flex w-52 min-w-0 flex-shrink-0 flex-col text-sm">
                      <span className="flex items-center gap-2">
                        <span
                          className={`h-2.5 w-2.5 flex-shrink-0 rounded-sm ${OUTCOME_BAR_CLASSES[row.key]}`}
                          aria-hidden="true"
                        />
                        <span className="truncate">{row.label}</span>
                      </span>
                      {row.summaryDetail ? (
                        <span className="pl-4 text-xs text-muted-foreground">
                          {row.summaryDetail}
                        </span>
                      ) : null}
                    </span>
                    <Progress
                      value={percent}
                      className="h-2 flex-1"
                      indicatorClassName={OUTCOME_BAR_CLASSES[row.key]}
                      aria-label={`${clientName} ${row.label}`}
                    />
                    <span
                      className="w-12 flex-shrink-0 text-right text-sm font-semibold tabular-nums"
                      data-outcome-count={row.count}
                    >
                      {row.count}
                    </span>
                    <span className="w-28 flex-shrink-0 text-right">
                      {row.count > 0 ? (
                        <Button
                          id={`entra-preflight-expand-${client.clientId}-${row.key}`}
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="whitespace-nowrap"
                          onClick={() => toggleExpanded(expandKey)}
                        >
                          {isExpanded
                            ? t('integrations.entra.preflight.hideDetails')
                            : t('integrations.entra.preflight.showDetails')}
                        </Button>
                      ) : null}
                    </span>
                  </div>

                  {isExpanded ? (
                    <div className="mt-1.5 rounded-md border border-border/50 bg-muted/30 p-3">
                      {row.renderDetails()}
                    </div>
                  ) : null}
                </div>
              );
            })}
        </div>
      </div>
    );
  };

  return (
    <EntraSection
      id="entra-preflight-report"
      icon={Eye}
      title={t('integrations.entra.preflight.title')}
      description={
        <span className="flex flex-wrap items-center gap-x-1.5">
          {t('integrations.entra.preflight.summaryNoTime', { count: totalChecked })}
          <span id="entra-preflight-age" className="inline-flex items-center gap-1">
            {t('integrations.entra.preflight.checkedLabel')}
            <RelativeTime value={report.checkedAt} fallback={null} />
          </span>
        </span>
      }
      action={
        <div className="flex flex-shrink-0 items-center gap-2">
          {directoryPreview?.isSharedDirectory ? (
            <Badge variant="default-muted" id="entra-preflight-shared-directory">
              {t('integrations.entra.preflight.sharedDirectoryBadge', {
                count: directoryPreview.clients.length,
              })}
            </Badge>
          ) : null}
          <Badge variant="default-muted" id="entra-preflight-nothing-written">
            {t('integrations.entra.preflight.nothingWritten')}
          </Badge>
          {onRecheck ? (
            <Button
              id="entra-preflight-recheck"
              type="button"
              size="xs"
              variant="outline"
              onClick={onRecheck}
              disabled={rechecking}
            >
              {rechecking
                ? t('integrations.entra.pilot.actions.previewing')
                : t('integrations.entra.preflight.checkAgain')}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3">
        {!hasGroupedPreview &&
        Object.entries(report.excludedByReason ?? {}).filter(([, count]) => count > 0).length > 0 ? (
          <div
            className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
            id="entra-preflight-filter-exclusions"
          >
            <p className="font-medium">{t('integrations.entra.userImportFilter.exclusions')}</p>
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              {Object.entries(report.excludedByReason ?? {})
                .filter(([, count]) => count > 0)
                .map(([reason, count]) => (
                  <li key={reason}>
                    {readableExclusionReason(reason, t)}:{' '}
                    <span className="font-semibold tabular-nums">{count}</span>
                  </li>
                ))}
            </ul>
          </div>
        ) : null}

        {report.unknownFieldCounts?.userType || report.unknownFieldCounts?.assignedLicenseCount ? (
          <p
            className="text-sm text-warning-700 dark:text-warning-300"
            id="entra-preflight-unknown-filter-fields"
          >
            {t('integrations.entra.userImportFilter.unknown')}
            {report.unknownFieldCounts.userType
              ? ` ${t('integrations.entra.userImportFilter.userType', {
                  count: report.unknownFieldCounts.userType,
                })}`
              : ''}
            {report.unknownFieldCounts.assignedLicenseCount
              ? ` ${t('integrations.entra.userImportFilter.license', {
                  count: report.unknownFieldCounts.assignedLicenseCount,
                })}`
              : ''}
          </p>
        ) : null}

        {visibleWarnings.map((warning, index) => (
          <p key={`${index}-${warning}`} className="text-sm text-warning-700 dark:text-warning-300">
            {warning}
          </p>
        ))}

        {hasGroupedPreview && directoryPreview ? (
          <div className="space-y-3" id="entra-preflight-directory-groups">
            {!directoryPreview.snapshotComplete ? (
              <div
                className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                id="entra-preflight-incomplete-snapshot"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-warning" aria-hidden="true" />
                <p>{t('integrations.entra.preflight.incompleteSnapshotNotice')}</p>
              </div>
            ) : null}

            {directoryPreview.clients.map((client) =>
              renderClientCard(client, directoryPreview.isSharedDirectory)
            )}

            {directoryPreview.ownershipConflicts.count > 0 ? (
              <div
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                id="entra-preflight-ownership-conflicts"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-warning" aria-hidden="true" />
                    <span className="font-medium">
                      {t('integrations.entra.preflight.directorySections.conflictsTitle', {
                        count: directoryPreview.ownershipConflicts.count,
                      })}
                    </span>
                  </div>
                  <Button
                    id="entra-preflight-expand-ownership-conflicts"
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => toggleExpanded('dir:conflicts')}
                  >
                    {expandedKeys['dir:conflicts']
                      ? t('integrations.entra.preflight.hideDetails')
                      : t('integrations.entra.preflight.showDetails')}
                  </Button>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('integrations.entra.preflight.directorySections.conflictsDescription')}
                </p>
                {expandedKeys['dir:conflicts'] ? (
                  <ul className="mt-2 space-y-2" id="entra-preflight-ownership-conflicts-list">
                    {directoryPreview.ownershipConflicts.samples.map((sample) =>
                      renderOwnershipConflictItem(sample, t, 'dir-conflict')
                    )}
                    {directoryPreview.ownershipConflicts.count >
                    directoryPreview.ownershipConflicts.samples.length ? (
                      <li className="text-xs text-muted-foreground">
                        {t('integrations.entra.preflight.moreNames', {
                          count:
                            directoryPreview.ownershipConflicts.count -
                            directoryPreview.ownershipConflicts.samples.length,
                        })}
                      </li>
                    ) : null}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {directoryPreview.unassigned.count > 0 ? (
              <div
                className="rounded-md border border-border/60 bg-muted/20 p-3 text-sm"
                id="entra-preflight-unassigned"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {t('integrations.entra.preflight.directorySections.unassignedTitle', {
                      count: directoryPreview.unassigned.count,
                    })}
                  </span>
                  <Button
                    id="entra-preflight-expand-unassigned"
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => toggleExpanded('dir:unassigned')}
                  >
                    {expandedKeys['dir:unassigned']
                      ? t('integrations.entra.preflight.hideDetails')
                      : t('integrations.entra.preflight.showDetails')}
                  </Button>
                </div>
                <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  {Object.entries(directoryPreview.unassigned.byReason)
                    .filter(([, count]) => count > 0)
                    .map(([reason, count]) => (
                      <li key={reason}>
                        {readableExclusionReason(reason, t)}:{' '}
                        <span className="font-semibold tabular-nums">{count}</span>
                      </li>
                    ))}
                </ul>
                {expandedKeys['dir:unassigned'] ? (
                  <ul
                    className="mt-2 space-y-1.5"
                    id="entra-preflight-unassigned-list"
                  >
                    {directoryPreview.unassigned.samples.map((sample) => {
                      const label = readableIdentityLabel(sample, personFallback);
                      return (
                        <li
                          key={`unassigned-${sample.entraObjectId}`}
                          className="flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <span>
                            {label}
                            {sample.email && sample.email !== label ? ` · ${sample.email}` : ''}
                          </span>
                          <Badge variant="default-muted" size="sm">
                            {readableExclusionReason(sample.exclusionReason, t)}
                          </Badge>
                        </li>
                      );
                    })}
                    {directoryPreview.unassigned.count >
                    directoryPreview.unassigned.samples.length ? (
                      <li className="text-xs text-muted-foreground">
                        {t('integrations.entra.preflight.moreNames', {
                          count:
                            directoryPreview.unassigned.count -
                            directoryPreview.unassigned.samples.length,
                        })}
                      </li>
                    ) : null}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {directoryPreview.deferred.count > 0 ? (
              <div
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                id="entra-preflight-deferred"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {t('integrations.entra.preflight.directorySections.deferredTitle', {
                      count: directoryPreview.deferred.count,
                    })}
                  </span>
                  <Button
                    id="entra-preflight-expand-deferred"
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => toggleExpanded('dir:deferred')}
                  >
                    {expandedKeys['dir:deferred']
                      ? t('integrations.entra.preflight.hideDetails')
                      : t('integrations.entra.preflight.showDetails')}
                  </Button>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('integrations.entra.preflight.directorySections.deferredDescription')}
                </p>
                {expandedKeys['dir:deferred'] ? (
                  <ul className="mt-2 space-y-1.5" id="entra-preflight-deferred-list">
                    {directoryPreview.deferred.samples.map((sample) => {
                      const label = readableIdentityLabel(sample, personFallback);
                      return (
                        <li
                          key={`deferred-${sample.entraObjectId}`}
                          className="flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <span>
                            {label}
                            {sample.affectedClientNames.length > 0
                              ? ` · ${sample.affectedClientNames.join(', ')}`
                              : ''}
                          </span>
                          <Badge variant="warning" size="sm">
                            {formatDeferredReason(sample.reason, t)}
                          </Badge>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {hasAccessConsequences ? (
              <div
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"
                id="entra-preflight-access-consequences"
              >
                <div className="flex items-center gap-2 font-medium">
                  <ShieldAlert className="h-4 w-4 text-warning" aria-hidden="true" />
                  <span>{t('integrations.entra.preflight.accessConsequences.title')}</span>
                </div>
                <ul className="mt-2 space-y-1 text-xs">
                  {(seatSummary?.withdrawInvitationCount ?? 0) > 0 ? (
                    <li>
                      {t('integrations.entra.preflight.accessConsequences.withdrawInvitations', {
                        count: seatSummary!.withdrawInvitationCount,
                      })}
                    </li>
                  ) : null}
                  {(seatSummary?.revokeSeatCount ?? 0) > 0 ? (
                    <li>
                      {t('integrations.entra.preflight.accessConsequences.revokeSeats', {
                        count: seatSummary!.revokeSeatCount,
                      })}
                    </li>
                  ) : null}
                  {(legacyReviewSummary?.count ?? 0) > 0 ? (
                    <li>
                      {t('integrations.entra.preflight.accessConsequences.legacyReviews', {
                        count: legacyReviewSummary!.count,
                      })}
                    </li>
                  ) : null}
                </ul>
                {legacyReviewSummary && legacyReviewSummary.items.length > 0 ? (
                  <ul
                    className="mt-2 space-y-1 border-t border-border/40 pt-2 text-xs text-muted-foreground"
                    id="entra-preflight-legacy-seat-reviews"
                  >
                    {legacyReviewSummary.items.slice(0, 10).map((item, idx) => {
                      const label = readableIdentityLabel(item, item.matchedEmail || personFallback);
                      return (
                        <li key={`legacy-${idx}`} className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{label}</span>
                          <span>·</span>
                          <span>{readableClientName(item.clientName, clientFallback)}</span>
                          <Badge variant="warning" size="sm">
                            {item.currentState === 'invited'
                              ? t('integrations.entra.preflight.accessConsequences.stateInvited')
                              : t('integrations.entra.preflight.accessConsequences.stateActive')}
                          </Badge>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-2">
            {BUCKET_ORDER.map((bucketId) => {
              const bucket = (report.buckets ?? []).find((entry) => entry.bucket === bucketId);
              const count = bucket?.count ?? 0;
              const samples = bucket?.samples ?? [];
              const isExpanded = expandedLegacyBucket === bucketId;
              const percent = totalChecked > 0 ? Math.round((count / totalChecked) * 100) : 0;

              return (
                <div key={bucketId} id={`entra-preflight-bucket-${bucketId}`}>
                  <div className="flex items-center gap-3">
                    <span className="flex w-52 min-w-0 flex-shrink-0 items-center gap-2 text-sm">
                      <span
                        className={`h-2.5 w-2.5 flex-shrink-0 rounded-sm ${BUCKET_BAR_CLASSES[bucketId]}`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{t(BUCKET_LABEL_KEYS[bucketId])}</span>
                    </span>
                    <Progress
                      value={percent}
                      className="h-2 flex-1"
                      indicatorClassName={BUCKET_BAR_CLASSES[bucketId]}
                      aria-label={t(BUCKET_LABEL_KEYS[bucketId])}
                    />
                    <span
                      className="w-12 flex-shrink-0 text-right text-sm font-semibold tabular-nums"
                      data-bucket-count={count}
                    >
                      {count}
                    </span>
                    <span className="w-28 flex-shrink-0 text-right">
                      {count > 0 ? (
                        <Button
                          id={`entra-preflight-expand-${bucketId}`}
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="whitespace-nowrap"
                          onClick={() => setExpandedLegacyBucket(isExpanded ? null : bucketId)}
                        >
                          {isExpanded
                            ? t('integrations.entra.preflight.hideNames')
                            : t('integrations.entra.preflight.showNames')}
                        </Button>
                      ) : null}
                    </span>
                  </div>

                  {isExpanded ? (
                    <div className="mt-1 rounded-md border border-border/50 bg-muted/30 p-3">
                      {bucketId === 'mark_inactive' &&
                      samples.some((identity) => identity.reason === 'excluded_by_filter') ? (
                        <>
                          {samples.some((identity) => identity.reason !== 'excluded_by_filter') && (
                            <p className="text-sm text-muted-foreground">
                              {t(BUCKET_DESCRIPTION_KEYS[bucketId])}
                            </p>
                          )}
                          <p className="text-sm text-muted-foreground">
                            {t('integrations.entra.userImportFilter.excludedContactInactive')}
                          </p>
                        </>
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {t(BUCKET_DESCRIPTION_KEYS[bucketId])}
                        </p>
                      )}
                      {samples.length > 0 ? (
                        <ul
                          className="mt-2 flex flex-wrap gap-x-4 gap-y-1"
                          id={`entra-preflight-samples-${bucketId}`}
                        >
                          {samples.map((identity: EntraPreflightIdentity) => {
                            const label = readableIdentityLabel(identity, personFallback);
                            return (
                              <li key={identity.entraObjectId} className="min-w-0 truncate text-sm">
                                {label}
                                {identity.email && identity.email !== label
                                  ? ` · ${identity.email}`
                                  : ''}
                              </li>
                            );
                          })}
                          {count > samples.length ? (
                            <li className="text-sm text-muted-foreground">
                              {t('integrations.entra.preflight.moreNames', {
                                count: count - samples.length,
                              })}
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </EntraSection>
  );
}

export default ContactPreflightReport;
