'use server'

import { createTenantKnex, tenantDb, runWithTenant } from '@alga-psa/db';
import { TenantEmailService } from './TenantEmailService';
import { DatabaseTemplateProcessor } from './templateProcessors';
import { getUserInfoForEmail, resolveEmailLocale } from './emailLocaleResolver';

interface SendVerificationEmailParams {
  email: string;
  token: string;
  registrationId: string;
  tenant: string;
}

export async function sendVerificationEmail({
  email,
  token,
  registrationId,
  tenant
}: SendVerificationEmailParams): Promise<boolean> {
  try {
    return await runWithTenant(tenant, async () => {
      const { knex } = await createTenantKnex();

      // Get the base URL from environment variable or default to localhost
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL;
      const verificationUrl = `${baseUrl}/auth/verify?token=${token}&registrationId=${registrationId}`;

      // Get both client names from their respective tables
      const [registrationCompany, tenantRecord] = await Promise.all([
        tenantDb(knex, tenant).table('clients').select('client_name').first(),
        tenantDb(knex, tenant).table('tenants').select('client_name').first()
      ]);

      if (!registrationCompany || !tenantRecord) {
        throw new Error('Client information not found');
      }

      // Resolve recipient locale so the template is rendered in the user's language
      const recipientInfo = (await getUserInfoForEmail(tenant, email)) || { email };
      const recipientLocale = await resolveEmailLocale(tenant, recipientInfo);

      // Prepare template data
      const templateData = {
        email,
        verificationUrl,
        registrationClientName: registrationCompany.client_name,
        tenantClientName: tenantRecord.client_name,
        currentYear: new Date().getFullYear()
      };

      // Resolve the finished fields before the tenant service can queue the message.
      const templateProcessor = new DatabaseTemplateProcessor(knex, 'email-verification');
      const renderedTemplate = await templateProcessor.process({
        templateData,
        tenantId: tenant,
        locale: recipientLocale,
      });
      const result = await TenantEmailService.getInstance(tenant).sendEmail({
        mailClass: 'account',
        tenantId: tenant,
        to: email,
        renderedTemplate,
        locale: recipientLocale
      });

      return result.success;
    });
  } catch (error) {
    console.error('Error sending verification email:', error);
    return false;
  }
}
