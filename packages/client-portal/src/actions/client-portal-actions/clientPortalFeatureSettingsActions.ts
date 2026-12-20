'use server';

import { hasPermission, withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import {
  permissionError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { clampPortalInvitationValidityDays } from '@alga-psa/portal-shared/lib/portalInvitationValidity';
import {
  normalizeTenantSettings,
  resolveClientPortalFeatureSettings,
  type ClientPortalFeatureSettings,
} from '../../lib/clientPortalFeatureSettings';
import { getClientPortalFeatureSettingsForTenant } from '../../lib/clientPortalFeatureSettingsDb';

export const getClientPortalFeatureSettings = withAuth(async (
  _user,
  { tenant },
): Promise<ClientPortalFeatureSettings> => {
  const { knex } = await createTenantKnex();
  return getClientPortalFeatureSettingsForTenant(knex, tenant);
});

export const updateClientPortalFeatureSettings = withAuth(async (
  user,
  { tenant },
  updated: Partial<ClientPortalFeatureSettings>,
): Promise<ClientPortalFeatureSettings | ActionPermissionError> => {
  const { knex } = await createTenantKnex();

  // These switches decide what the MSP exposes to its clients — which portal
  // features exist, and which sections of the service summary a client reads.
  // `settings:update` is a client-grantable permission (client:Admin holds it
  // by default), so user_type is what keeps the decision on the MSP side: a
  // portal admin must not be able to re-enable a report, or a section of one,
  // that the MSP deliberately left off.
  if (user.user_type !== 'internal') {
    return permissionError(
      'Permission denied: client portal settings are managed by the MSP',
      'client-portal:errors.access.settingsUpdate',
    );
  }

  if (!(await hasPermission(user, 'settings', 'update', knex))) {
    return permissionError('Permission denied: settings:update required', 'client-portal:errors.access.settingsUpdate');
  }

  const scopedDb = tenantDb(knex, tenant);
  const existing = await scopedDb
    .table('tenant_settings')
    .select('settings')
    .first();
  const settings = normalizeTenantSettings(existing?.settings);
  const currentClientPortal = normalizeTenantSettings(settings.clientPortal);
  const nextClientPortal = {
    ...currentClientPortal,
    ...(updated.appointmentsEnabled === undefined
      ? {}
      : { appointmentsEnabled: updated.appointmentsEnabled }),
    // Clamped on the way in as well as on the way out, so a stray value from a
    // future caller never reaches the invitations the tenant sends.
    ...(updated.invitationValidityDays === undefined
      ? {}
      : { invitationValidityDays: clampPortalInvitationValidityDays(updated.invitationValidityDays) }),
    // The Reports section, then one flag per report, so enabling one report
    // never enables another.
    ...(updated.reportsEnabled === undefined
      ? {}
      : { reportsEnabled: updated.reportsEnabled }),
    ...(updated.warrantyReportEnabled === undefined
      ? {}
      : { warrantyReportEnabled: updated.warrantyReportEnabled }),
    ...(updated.auditReportEnabled === undefined
      ? {}
      : { auditReportEnabled: updated.auditReportEnabled }),
    ...(updated.serviceSummaryEnabled === undefined
      ? {}
      : { serviceSummaryEnabled: updated.serviceSummaryEnabled }),
    ...(updated.serviceSummarySlaEnabled === undefined
      ? {}
      : { serviceSummarySlaEnabled: updated.serviceSummarySlaEnabled }),
    ...(updated.serviceSummaryHoursEnabled === undefined
      ? {}
      : { serviceSummaryHoursEnabled: updated.serviceSummaryHoursEnabled }),
  };
  const nextSettings = {
    ...settings,
    clientPortal: nextClientPortal,
  };
  const now = new Date();

  await scopedDb
    .table('tenant_settings')
    .insert({
      tenant,
      settings: JSON.stringify(nextSettings),
      updated_at: now,
    })
    .onConflict('tenant')
    .merge({
      settings: JSON.stringify(nextSettings),
      updated_at: now,
    });

  return resolveClientPortalFeatureSettings(nextSettings);
});
