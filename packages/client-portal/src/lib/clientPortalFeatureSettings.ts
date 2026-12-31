import {
  DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS,
  resolvePortalInvitationValidityDays,
} from '@alga-psa/portal-shared/lib/portalInvitationValidity';

export interface ClientPortalFeatureSettings {
  appointmentsEnabled: boolean;
  /** Whole days a client portal invitation stays usable. */
  invitationValidityDays: number;
  /**
   * The portal's whole Reports section. Off hides every report whatever its own
   * switch says. On by default: the warranty and audit reports shipped before
   * this switch, and a tenant that granted them must not lose them on upgrade.
   * Every report still needs its own permission on the portal role.
   */
  reportsEnabled: boolean;
  /** Warranty expiry report. On by default, for the same reason. */
  warrantyReportEnabled: boolean;
  /** Site audits report. On by default, for the same reason. */
  auditReportEnabled: boolean;
  /** Service summary report. Off until the MSP turns it on. */
  serviceSummaryEnabled: boolean;
  /** Whether the summary's SLA met/missed section is exposed to the portal. */
  serviceSummarySlaEnabled: boolean;
  /** Whether the summary's hours and prepaid-bucket sections are exposed. */
  serviceSummaryHoursEnabled: boolean;
}

export const DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS: ClientPortalFeatureSettings = {
  appointmentsEnabled: true,
  invitationValidityDays: DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS,
  reportsEnabled: true,
  warrantyReportEnabled: true,
  auditReportEnabled: true,
  serviceSummaryEnabled: false,
  serviceSummarySlaEnabled: true,
  serviceSummaryHoursEnabled: true,
};

type ClientPortalReportSwitch =
  | 'warrantyReportEnabled'
  | 'auditReportEnabled'
  | 'serviceSummaryEnabled';

/** Whether the MSP offers this report: the Reports section and the report's own switch. */
export function clientPortalReportEnabled(
  settings: ClientPortalFeatureSettings,
  report: ClientPortalReportSwitch,
): boolean {
  return settings.reportsEnabled && settings[report];
}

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
    reportsEnabled: clientPortal.reportsEnabled !== false,
    warrantyReportEnabled: clientPortal.warrantyReportEnabled !== false,
    auditReportEnabled: clientPortal.auditReportEnabled !== false,
    // Opt-in, so an upgrade never starts showing clients their own numbers.
    serviceSummaryEnabled: clientPortal.serviceSummaryEnabled === true,
    // Section exposure is opt-out: once the report is on, it carries what it
    // says on the tin unless the MSP takes a section away.
    serviceSummarySlaEnabled: clientPortal.serviceSummarySlaEnabled !== false,
    serviceSummaryHoursEnabled: clientPortal.serviceSummaryHoursEnabled !== false,
  };
}
