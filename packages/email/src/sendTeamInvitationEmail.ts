import { EMAIL_TEMPLATE_RENDER_FAILED } from './renderEmailTemplate';
import { getSystemEmailService, TenantEmailService } from './index';
import { LanguageAwareTemplateProcessor } from './templateProcessors';
import { getConnection, runWithTenant } from '@alga-psa/db';
import { resolveEmailLocale } from './emailLocaleResolver';
import { SupportedLocale } from './lib/localeConfig';
import { formatValidityDuration } from './lib/validityDuration';
import logger from '@alga-psa/core/logger';

interface SendTeamInvitationEmailParams {
  email: string;
  teamMemberName: string;
  tenantName: string;
  roleName: string;
  invitedByName: string;
  inviteLink: string;
  /** Tenant's invitation validity in whole days; rendered in the language of the template that is sent. */
  validityDays: number;
  tenant: string;
}

export async function sendTeamInvitationEmail({
  email,
  teamMemberName,
  tenantName,
  roleName,
  invitedByName,
  inviteLink,
  validityDays,
  tenant
}: SendTeamInvitationEmailParams): Promise<boolean> {
  try {
    return await runWithTenant(tenant, async () => {
      const knex = await getConnection(tenant);

      // The invitee doesn't have a users row yet, so resolve locale using the
      // tenant/organization default for internal users (no userId/clientId).
      const recipientLocale: SupportedLocale = await resolveEmailLocale(tenant, {
        email,
        userType: 'internal'
      });

      const templateData = {
        teamMemberName,
        tenantName,
        roleName,
        invitedByName,
        inviteLink,
        currentYear: new Date().getFullYear()
      };

      // Derive validity wording from the database row selected by locale lookup.
      const processor = new LanguageAwareTemplateProcessor(knex, 'team-invitation', (language) => ({
        expirationTime: formatValidityDuration(language, validityDays),
      }));
      const renderedTemplate = await processor.process({ tenantId: tenant, locale: recipientLocale, templateData });
      const emailParams = {
        mailClass: 'account' as const,
        to: email,
        renderedTemplate,
        locale: recipientLocale,
      };

      const tenantEmailService = TenantEmailService.getInstance(tenant);
      let result = await tenantEmailService.sendEmail({
        ...emailParams,
        tenantId: tenant
      });

      if (!result.success && result.metadata?.errorCode !== EMAIL_TEMPLATE_RENDER_FAILED &&
          result.metadata?.errorCode !== 'TENANT_SUSPENDED') {
        logger.warn('[SendTeamInvitationEmail] Tenant email provider failed, falling back to system provider', {
          tenant,
          error: result.error || 'unknown_error'
        });
        const systemEmailService = await getSystemEmailService();
        result = await systemEmailService.sendEmail({
          ...emailParams,
          tenantId: tenant
        });
      }

      if (!result.success) {
        logger.error('Failed to send team invitation email:', result.error);
        // Throw error to trigger transaction rollback
        throw new Error(result.error || 'Failed to send team invitation email');
      }

      return result.success;
    });
  } catch (error) {
    logger.error('Error sending team invitation email:', error);
    // Re-throw the error to ensure transaction rollback
    throw error;
  }
}
