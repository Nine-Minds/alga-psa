import {
  DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS,
  resolvePortalInvitationValidityDays,
} from '@alga-psa/portal-shared/lib/portalInvitationValidity';

export interface ClientPortalFeatureSettings {
  appointmentsEnabled: boolean;
  /** Whole days a client portal invitation stays usable. */
  invitationValidityDays: number;
  /**
   * Per-report master switch for the client service summary. OFF by default:
   * handing a portal role the Client Reports permission opens the Reports
   * section, but each report still has to be turned on deliberately, so a
   * future warranty or audit report cannot ride in on this one's grant.
   */
  serviceSummaryEnabled: boolean;
  /** Whether the summary's SLA met/missed section is exposed to the portal. */
  serviceSummarySlaEnabled: boolean;
  /** Whether the summary's hours and prepaid-bucket sections are exposed. */
  serviceSummaryHoursEnabled: boolean;
}

export const DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS: ClientPortalFeatureSettings = {
  appointmentsEnabled: true,
  invitationValidityDays: DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS,
  serviceSummaryEnabled: false,
  serviceSummarySlaEnabled: true,
  serviceSummaryHoursEnabled: true,
};

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return value as Record<string, unknown>;
}

export function normalizeTenantSettings(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }

  return asRecord(value);
}

export function resolveClientPortalFeatureSettings(value: unknown): ClientPortalFeatureSettings {
  const settings = normalizeTenantSettings(value);
  const clientPortal = asRecord(settings.clientPortal);

  return {
    appointmentsEnabled:
      clientPortal.appointmentsEnabled !== false,
    // One resolver owns the validity, so the send path and this card cannot
    // disagree about how long a tenant's invitations last.
    invitationValidityDays: resolvePortalInvitationValidityDays(settings),
    // Opt-in, so an upgrade never starts showing clients their own numbers.
    serviceSummaryEnabled: clientPortal.serviceSummaryEnabled === true,
    // Section exposure is opt-out: once the report is on, it carries what it
    // says on the tin unless the MSP takes a section away.
    serviceSummarySlaEnabled: clientPortal.serviceSummarySlaEnabled !== false,
    serviceSummaryHoursEnabled: clientPortal.serviceSummaryHoursEnabled !== false,
  };
}
