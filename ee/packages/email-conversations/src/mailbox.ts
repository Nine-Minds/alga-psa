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

export async function requireReplyCapableMailbox(trx: Knex.Transaction, tenant: string, mailboxId: string): Promise<void> {
  const db = tenantDb(trx, tenant);
  const mailbox = await db.table('email_sender_addresses').where({ sender_id: mailboxId }).forShare().first();
  if (!mailbox) throw new EmailConversationError('EMAIL_MAILBOX_UNAVAILABLE');

  const settings = await TenantEmailService.getTenantEmailSettings(tenant, trx);
  const transport = settings?.providerConfigs.find((config) => config.isEnabled);
  const transportType = settings?.emailProvider?.toLowerCase();
  const address = mailboxAddress.safeParse(mailbox.email_address);
  if (!settings || !transport || transport.providerType !== transportType || !address.success ||
      !['smtp', 'resend', 'microsoft'].includes(transport.providerType)) {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  let microsoftProviderId: string | undefined;
  try {
    microsoftProviderId = TenantEmailService.resolveOutboundSender({ tenantId: tenant, mailClass: 'ticket', senderId: mailboxId }, {
      ...settings, outboundSenders: [mailbox],
    }).microsoftProviderId;
  } catch {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }
  if (transportType === 'microsoft' && !microsoftProviderId) {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  const receivers = db.table<ReceivingProvider>('email_providers')
    .where({ is_active: true, status: 'connected' })
    .whereNull('inbound_paused_at').forShare();
  const receiver = await (microsoftProviderId
    ? receivers.where({ id: microsoftProviderId, provider_type: 'microsoft' })
    : receivers.whereIn('provider_type', Object.keys(receiverConfigTables))
      .whereRaw('lower(btrim(??)) = ?', ['mailbox', address.data]))
    .first('id', 'mailbox', 'provider_type');
  if (!receiver) throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_RECEIVE');
  if (receiver.mailbox.trim().toLowerCase() !== address.data) {
    throw new EmailConversationError('EMAIL_MAILBOX_RECEIVE_ADDRESS_MISMATCH');
  }

  const receivingConfig = () => db.table(receiverConfigTables[receiver.provider_type])
    .where({ email_provider_id: receiver.id }).first('email_provider_id');
  if (!await receivingConfig()) throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_RECEIVE');

  if (transportType === 'resend') {
    const domain = await db.table('email_domains')
      .where({ domain_name: address.data.split('@')[1], status: 'verified' }).forShare().first('domain_name');
    if (!domain) throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  // Use the configured tenant transport directly. The manager only enters its
  // system fallback when there is no enabled config, which is rejected above.
  try {
    const manager = new EmailProviderManager();
    await manager.initialize({
      ...settings,
      providerConfigs: [microsoftProviderId
        ? { ...transport, config: { ...transport.config, inboundProviderId: microsoftProviderId } }
        : transport],
    });
    if (!(await manager.getAvailableProviders(tenant)).length) throw new Error('Provider unavailable');
  } catch {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_SEND');
  }

  // Microsoft initialization can persist refreshed tokens on the admin pool.
  // Lock the receiver configuration only after that write has completed.
  if (!await receivingConfig().forShare()) {
    throw new EmailConversationError('EMAIL_MAILBOX_CANNOT_RECEIVE');
  }
}
