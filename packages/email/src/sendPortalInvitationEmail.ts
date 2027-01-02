import { EMAIL_TEMPLATE_RENDER_FAILED } from './renderEmailTemplate';
import { getSystemEmailService, TenantEmailService } from './index';
import { LanguageAwareTemplateProcessor } from './templateProcessors';
import { getConnection, runWithTenant } from '@alga-psa/db';
import { getUserInfoForEmail, resolveEmailLocale } from './emailLocaleResolver';
import { SupportedLocale } from './lib/localeConfig';
import { formatValidityDuration } from './lib/validityDuration';
import logger from '@alga-psa/core/logger';

interface SendPortalInvitationEmailParams {
  email: string;
  contactName: string;
  clientName: string;      // Recipient's own client company
  tenantName?: string;     // MSP sending the invitation
  portalLink: string;
  /** Tenant's invitation validity in whole days; rendered in the language of the template that is sent. */
  validityDays: number;
  tenant: string;
  supportEmail?: string;   // MSP support contact shown to the recipient
  supportPhone?: string;
  fromName?: string;
  recipientUserId?: string;
  clientId?: string;  // Client ID (from contact.company_id) for locale resolution when user doesn't exist yet
}

export async function sendPortalInvitationEmail({
  email,
  contactName,
  clientName,
  tenantName,
  portalLink,
  validityDays,
  tenant,
  supportEmail,
  supportPhone,
  fromName,
  recipientUserId,
  clientId
}: SendPortalInvitationEmailParams): Promise<boolean> {
  try {
    return await runWithTenant(tenant, async () => {
      const knex = await getConnection(tenant);

      // Resolve recipient locale for language-aware email
      let recipientLocale: SupportedLocale;

      // Get recipient information for locale resolution
      // For portal invitations, we need to include clientId for contacts who don't have user accounts yet
      const baseInfo = recipientUserId
        ? { email, userId: recipientUserId }
        : await getUserInfoForEmail(tenant, email) || { email };

      const recipientInfo = {
        ...baseInfo,
        ...(clientId && { clientId }) // Add clientId if provided, ensures it's used even when user doesn't exist yet
      };

      logger.info('[SendPortalInvitationEmail] Recipient info:', recipientInfo);

      // Portal invitations are ALWAYS for client users (contacts), never internal users
      // So we should always do full locale resolution with client/tenant hierarchy
      recipientLocale = await resolveEmailLocale(tenant, recipientInfo);
      logger.info('[SendPortalInvitationEmail] Resolved locale:', {
        locale: recipientLocale,
        email,
        userId: recipientInfo.userId,
        clientId: recipientInfo.clientId
      });

      // Prepare template data. clientLocationEmail/clientLocationPhone are kept
      // as aliases of the support contact so template rows that predate the
      // supportEmail/supportPhone rename still render the right values.
      const resolvedSupportEmail = supportEmail || 'Not provided';
      const resolvedSupportPhone = supportPhone || 'Not provided';
      const templateData = {
        contactName,
        clientName,
        tenantName: tenantName || clientName,
        portalLink,
        currentYear: new Date().getFullYear(),
        supportEmail: resolvedSupportEmail,
        supportPhone: resolvedSupportPhone,
        clientLocationEmail: resolvedSupportEmail,
        clientLocationPhone: resolvedSupportPhone
      };

      // Derive validity wording from the database row selected by locale lookup.
      const processor = new LanguageAwareTemplateProcessor(knex, 'portal-invitation', (language) => ({
        expirationTime: formatValidityDuration(language, validityDays),
      }));
      const renderedTemplate = await processor.process({ tenantId: tenant, locale: recipientLocale, templateData });
      const emailParams = {
        mailClass: 'account' as const,
        to: email,
        renderedTemplate,
        locale: recipientLocale,
        fromName,
        replyTo: supportEmail,
      };

      const tenantEmailService = TenantEmailService.getInstance(tenant);
      let result = await tenantEmailService.sendEmail({
        ...emailParams,
        tenantId: tenant
      });

      if (!result.success && result.metadata?.errorCode !== EMAIL_TEMPLATE_RENDER_FAILED &&
          result.metadata?.errorCode !== 'TENANT_SUSPENDED') {
        logger.warn('[SendPortalInvitationEmail] Tenant email provider failed, falling back to system provider', {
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
        logger.error('Failed to send portal invitation email:', result.error);
        // Throw error to trigger transaction rollback
        throw new Error(result.error || 'Failed to send portal invitation email');
      }

      return result.success;
    });
  } catch (error) {
    logger.error('Error sending portal invitation email:', error);
    // Re-throw the error to ensure transaction rollback
    throw error;
  }
}
