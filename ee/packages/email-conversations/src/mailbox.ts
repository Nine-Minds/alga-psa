import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { EmailProviderManager, TenantEmailService } from '@alga-psa/email';
import { EmailConversationError } from './errors';
import { mailboxAddress } from './storage';

const receiverConfigTables = {
  google: 'google_email_provider_config',
  imap: 'imap_email_provider_config',
  microsoft: 'microsoft_email_provider_config',
} as const;

interface ReceivingProvider {
  id: string;
  mailbox: string;
  provider_type: keyof typeof receiverConfigTables;
  is_active: boolean | null;
  status: string | null;
  inbound_paused_at: Date | null;
}

export async function resolveMailboxSender(trx: Knex.Transaction, tenant: string, mailboxId: string) {
  const db = tenantDb(trx, tenant);
  const mailbox = await db.table('email_sender_addresses').where({ sender_id: mailboxId }).forShare()
    .first('email_address', 'display_name', 'microsoft_provider_id', 'verification_status');
  if (!mailbox) throw new EmailConversationError('EMAIL_MAILBOX_UNAVAILABLE');

  // The locked, explicit mailbox supplies From even when settings are unavailable.
  // Keep the ticket sender display-name default without applying any sender routes.
  const from = { email: mailbox.email_address, name: mailbox.display_name?.trim() || 'Support' };
  const settings = await TenantEmailService.getTenantEmailSettings(tenant, trx);
  return {
    settings, from, transport: settings?.emailProvider?.toLowerCase(),
    boundMicrosoftProviderId: mailbox.microsoft_provider_id ?? null,
    verificationStatus: mailbox.verification_status,
  };
}

export async function validateMailboxReadiness(
  trx: Knex.Transaction, tenant: string, sender: Awaited<ReturnType<typeof resolveMailboxSender>>,
  check: 'connection' | 'configuration' | 'delivery',
) {
  const { settings, from, transport: transportType, boundMicrosoftProviderId, verificationStatus } = sender;
  if (!settings) throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');

  const microsoftProviderId = transportType === 'microsoft' ? boundMicrosoftProviderId : null;
  const parsedAddress = mailboxAddress.safeParse(from.email);
  const transport = settings.providerConfigs.find((config) => config.isEnabled);
  if (verificationStatus !== 'verified' || !parsedAddress.success || !transport || transport.providerType !== transportType ||
      !['smtp', 'resend', 'microsoft'].includes(transport.providerType) ||
      (from.name && /[\r\n\0\p{Surrogate}]/u.test(from.name)) ||
      (transportType === 'microsoft' && !microsoftProviderId)) {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  const address = parsedAddress.data;
  const db = tenantDb(trx, tenant);
  const receivers = db.table<ReceivingProvider>('email_providers')
    .where({ is_active: true, status: 'connected' })
    .whereNull('inbound_paused_at');
  if (check !== 'delivery') receivers.forShare();
  const receiver = await (microsoftProviderId
    ? receivers.where({ id: microsoftProviderId, provider_type: 'microsoft' })
    : receivers.whereIn('provider_type', Object.keys(receiverConfigTables))
      .whereRaw('lower(btrim(??)) = ?', ['mailbox', address]))
    .first('id', 'mailbox', 'provider_type');
  if (!receiver) throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_RECEIVE');
  if (receiver.mailbox.trim().toLowerCase() !== address) {
    throw new EmailConversationError('EMAIL_MAILBOX_RECEIVE_ADDRESS_MISMATCH');
  }

  const receivingConfig = () => db.table(receiverConfigTables[receiver.provider_type])
    .where({ email_provider_id: receiver.id }).first('email_provider_id');
  const config = receivingConfig();
  if (!await (check === 'connection' ? config : config.forShare())) {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_RECEIVE');
  }

  if (transportType === 'resend') {
    const domain = await db.table('email_domains')
      .where({ domain_name: address.split('@')[1], status: 'verified' }).forShare().first('domain_name');
    if (!domain) throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  // Delivery initializes the exact tenant transport outside the database transaction.
  if (check === 'delivery') return { from, transport: transport.providerType, microsoftProviderId, receivingProviderId: receiver.id };
  try {
    const manager = new EmailProviderManager();
    if (check === 'configuration') {
      // Review and confirmation use the configured sender without connecting to a transport.
      await manager.validateConfiguredTransport(settings, transport, microsoftProviderId ?? undefined, trx);
    } else {
      // There is an enabled tenant config, so the manager cannot select its system sender.
      await manager.initialize({
        ...settings,
        providerConfigs: [microsoftProviderId
          ? { ...transport, config: { ...transport.config, inboundProviderId: microsoftProviderId } }
          : transport],
      });
      if (!(await manager.getAvailableProviders(tenant)).length) throw new Error('Provider unavailable');
    }
  } catch {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  // The creation probe can refresh Microsoft tokens on the admin pool. Lock the receiver
  // configuration only after that write has completed in connection mode.
  if (check === 'connection' && !await receivingConfig().forShare()) {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_RECEIVE');
  }
  return { from, transport: transport.providerType, microsoftProviderId, receivingProviderId: receiver.id };
}

export async function requireReplyCapableMailbox(trx: Knex.Transaction, tenant: string, mailboxId: string) {
  const sender = await resolveMailboxSender(trx, tenant, mailboxId);
  return validateMailboxReadiness(trx, tenant, sender, 'connection');
}
