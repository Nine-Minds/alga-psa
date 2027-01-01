import type { Knex } from 'knex';
import { auditLog, tenantDb } from '@alga-psa/db';
import type { IClientTaxSettings, IUserWithRoles, TaxSource } from '@alga-psa/types';
import { initializeClientDefaultTax } from './defaultTaxRate';
import { requireBillingClient } from './billingClientAuthorization';

export async function getClientTaxSettings(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<IClientTaxSettings | null> {
  const row = await tenantDb(knexOrTrx, tenant).table<IClientTaxSettings>('client_tax_settings')
    .where({ client_id: clientId })
    .first();
  return row ?? null;
}

export async function updateClientTaxSettings(
  knexOrTrx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  taxSettings: Omit<IClientTaxSettings, 'tenant'>
): Promise<IClientTaxSettings> {
  await requireBillingClient(knexOrTrx, tenant, user, clientId, 'billing', 'update');
  const db = tenantDb(knexOrTrx, tenant);
  await db.table<IClientTaxSettings>('client_tax_settings')
    .where({ client_id: clientId })
    .update({
      is_reverse_charge_applicable: taxSettings.is_reverse_charge_applicable,
      tax_source_override: taxSettings.tax_source_override ?? null
    });

  const updated = await db.table<IClientTaxSettings>('client_tax_settings')
    .where({ client_id: clientId })
    .first();

  if (!updated) throw new Error('One or more tax settings components could not be found.');
  return updated;
}

export async function createDefaultTaxSettings(
  knexOrTrx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string
): Promise<IClientTaxSettings> {
  await requireBillingClient(knexOrTrx, tenant, user, clientId, 'billing', 'update');
  // Converged with the shared, transactional initializer so every client
  // creation path (UI, public API, Entra provisioning, shared model) resolves
  // the same configured/legacy default and writes exactly one client-wide
  // `is_default` association. Initialization no longer creates or rounds
  // rate-global tax components.
  return initializeClientDefaultTax(knexOrTrx, tenant, clientId);
}

export async function getClientTaxExemptStatus(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<{ is_tax_exempt: boolean; tax_exemption_certificate?: string } | null> {
  const row = await tenantDb(knexOrTrx, tenant).table('clients')
    .where({ client_id: clientId })
    .first()
    .select('is_tax_exempt', 'tax_exemption_certificate');

  if (!row) return null;
  return {
    is_tax_exempt: Boolean((row as any).is_tax_exempt),
    tax_exemption_certificate: (row as any).tax_exemption_certificate ?? ''
  };
}

export function updateClientTaxExemptStatus(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  isTaxExempt: boolean,
  taxExemptionCertificate?: string
): Promise<{ is_tax_exempt: boolean; tax_exemption_certificate?: string }>;
export function updateClientTaxExemptStatus(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  isTaxExempt: boolean,
  taxExemptionCertificate?: string | null
): Promise<{ is_tax_exempt: boolean; tax_exemption_certificate?: string | null }>;
export async function updateClientTaxExemptStatus(
  knexOrTrx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  isTaxExempt: boolean,
  taxExemptionCertificate?: string | null
): Promise<{ is_tax_exempt: boolean; tax_exemption_certificate?: string | null }> {
  const currentClient = await requireBillingClient(knexOrTrx, tenant, user, clientId, 'client', 'update');
  const updateData: { is_tax_exempt: boolean; tax_exemption_certificate?: string | null } = {
    is_tax_exempt: isTaxExempt
  };

  if (taxExemptionCertificate !== undefined) {
    updateData.tax_exemption_certificate = taxExemptionCertificate;
  } else if (!isTaxExempt) {
    updateData.tax_exemption_certificate = '';
  }

  await tenantDb(knexOrTrx, tenant).table('clients').where({ client_id: clientId }).update(updateData);
  await auditLog(knexOrTrx, {
    tenant,
    userId: user.user_id,
    operation: 'UPDATE',
    tableName: 'clients',
    recordId: clientId,
    changedData: {
      is_tax_exempt: { from: currentClient.is_tax_exempt, to: isTaxExempt },
      ...(taxExemptionCertificate !== undefined && {
        tax_exemption_certificate: { from: currentClient.tax_exemption_certificate, to: taxExemptionCertificate },
      }),
    },
    details: {
      action: 'TAX_EXEMPT_STATUS_CHANGE',
      client_id: clientId,
      previous_status: currentClient.is_tax_exempt,
      new_status: isTaxExempt,
    },
  });
  return updateData;
}

type ClientTaxExemptionPatch = {
  is_tax_exempt?: boolean;
  tax_exemption_certificate?: string | null;
};

/** Compare with the client row locked by the caller's write transaction. */
export function changedClientTaxExemption(
  patch: ClientTaxExemptionPatch,
  current: ClientTaxExemptionPatch,
) {
  const statusChanged = patch.is_tax_exempt !== undefined &&
    patch.is_tax_exempt !== Boolean(current.is_tax_exempt);
  const certificate = patch.tax_exemption_certificate;
  const certificateChanged = certificate !== undefined &&
    (certificate ?? '') !== (current.tax_exemption_certificate ?? '');
  if (!statusChanged && !certificateChanged) return null;

  return {
    isTaxExempt: patch.is_tax_exempt ?? Boolean(current.is_tax_exempt),
    // An explicitly submitted certificate is authoritative, including when it
    // accompanies a status change and matches the old certificate.
    certificate,
  };
}

export type ClientTaxSourceInfo = {
  taxSource: TaxSource;
  isOverride: boolean;
};

export async function getEffectiveTaxSourceForClient(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<ClientTaxSourceInfo> {
  const db = tenantDb(knexOrTrx, tenant);
  const clientSettings = await db.table('client_tax_settings')
    .where({ client_id: clientId })
    .select('tax_source_override')
    .first();

  if (clientSettings?.tax_source_override) {
    return {
      taxSource: clientSettings.tax_source_override as TaxSource,
      isOverride: true
    };
  }

  const tenantSettings = await db.table('tenant_settings')
    .select('default_tax_source', 'allow_external_tax_override')
    .first();

  return {
    taxSource: (tenantSettings?.default_tax_source as TaxSource) || 'internal',
    isOverride: false
  };
}

export async function canClientOverrideTaxSource(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<boolean> {
  const tenantSettings = await tenantDb(knexOrTrx, tenant).table('tenant_settings')
    .select('allow_external_tax_override')
    .first();

  return Boolean(tenantSettings?.allow_external_tax_override);
}
