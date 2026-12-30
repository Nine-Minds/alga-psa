import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db/tenantDb';
import {
  CLIENT_BILLING_PROFILES_TABLE,
  ensureClientDefaultBillingProfile,
  type ClientBillingProfileRow,
} from './billingProfiles';
import { profileBillingCycle } from './clientCadenceFrequencyRule';
import { withProfileCadenceSync } from './billingProfileCadenceSync';
import { removeInvoiceCopyRecipientsForProfile } from './invoiceCopyRecipients';
import { isPreferredPaymentMethod } from './paymentPreferences';
import { assertPaymentTermAssignment, InvalidPaymentTermError } from './paymentTermValidation';

/**
 * Create, change and delete a client's billing profiles.
 *
 * The one implementation behind both the web actions
 * (`packages/clients/src/actions/clientBillingProfileActions.ts`) and the REST
 * API (`ClientService`). It holds the rules, not the authorization: callers
 * check permission and client scope first, and own the transaction.
 *
 * Every write looks the profile up by id AND client, so a profile of another
 * client is `notThisClient`, whoever asks.
 */

export type BillingProfileRuleCode =
  | 'nameRequired'
  | 'notThisClient'
  | 'archivedCannotBeDefault'
  | 'defaultCannotArchive'
  | 'defaultCannotDelete'
  | 'defaultCannotBeUnset'
  | 'inUse'
  | 'invalidPaymentTerms'
  | 'invalidPaymentMethod'
  | 'invalidBillingCycle'
  | 'invalidBillToLocation'
  | 'invalidBillingContact'
  | 'invalidInvoiceTemplate';

const RULE_MESSAGES: Record<BillingProfileRuleCode, string> = {
  nameRequired: 'A billing profile needs a name.',
  notThisClient: 'That billing profile does not belong to this client.',
  archivedCannotBeDefault: 'An archived billing profile cannot be made the default.',
  defaultCannotArchive: 'The default billing profile cannot be archived. Make another profile the default first.',
  defaultCannotDelete: 'The default billing profile cannot be deleted. Make another profile the default first.',
  defaultCannotBeUnset: 'A client always has one default billing profile. To change it, set is_default to true on the profile that should be the default.',
  inUse: 'This billing profile is in use.',
  invalidPaymentTerms: 'Choose one of the listed payment terms.',
  invalidPaymentMethod: 'Choose one of the listed payment methods.',
  invalidBillingCycle: 'Choose one of the listed billing cycles.',
  invalidBillToLocation: 'The bill-to location does not belong to this client.',
  invalidBillingContact: 'The billing contact does not belong to this client.',
  invalidInvoiceTemplate: 'That invoice template does not exist.',
};

/** A refused profile write. `code` doubles as the `msp/clients:errors.billingProfile.*` key. */
export class BillingProfileRuleError extends Error {
  constructor(
    readonly code: BillingProfileRuleCode,
    /** Only for `inUse`: what still points at the profile. */
    readonly references: string[] = [],
  ) {
    super(
      code === 'inUse'
        ? `This billing profile is used by ${references.join(', ')}. Archive it instead — deleting it would erase how those charges were attributed.`
        : RULE_MESSAGES[code],
    );
    this.name = 'BillingProfileRuleError';
  }
}

/**
 * The phase-2 bill-to, tax, PO, and delivery settings a profile may carry
 * (F080–F088, F129).
 *
 * Every field is nullable and NULL means "inherit from the client" (F087) — so
 * clearing a field is a real operation, not a no-op, and the editor sends
 * explicit nulls.
 *
 * `billing_profile_id` is **not** part of the tax *region* chain and never
 * becomes one (F089, decision D9): region follows delivery, and a profile's
 * bill-to jurisdiction is not where the work happened.
 */
export interface ClientBillingProfileSettingsInput {
  bills_separately?: boolean;
  bill_to_name?: string | null;
  bill_to_location_id?: string | null;
  billing_contact_id?: string | null;
  billing_email?: string | null;
  is_tax_exempt?: boolean | null;
  tax_exemption_certificate?: string | null;
  tax_id_number?: string | null;
  po_number?: string | null;
  po_required?: boolean | null;
  invoice_delivery_method?: string | null;
  invoice_template_id?: string | null;
  /** The cycle this profile's invoices follow; null inherits the client's. */
  billing_cycle?: string | null;
  /** One of PAYMENT_TERMS; null inherits the client's terms. */
  payment_terms?: string | null;
  /** One of PREFERRED_PAYMENT_METHODS; null inherits the client's method. */
  preferred_payment_method?: string | null;
  /** True: invoices on this profile carry no copies, not even the client's list. */
  no_invoice_copies?: boolean;
}

export const BILLING_PROFILE_SETTINGS_FIELDS = [
  'bills_separately',
  'bill_to_name',
  'bill_to_location_id',
  'billing_contact_id',
  'billing_email',
  'is_tax_exempt',
  'tax_exemption_certificate',
  'tax_id_number',
  'po_number',
  'po_required',
  'invoice_delivery_method',
  'invoice_template_id',
  'billing_cycle',
  'payment_terms',
  'preferred_payment_method',
  'no_invoice_copies',
] as const satisfies ReadonlyArray<keyof ClientBillingProfileSettingsInput>;

const PROFILE_ROW_COLUMNS = [
  'billing_profile_id', 'client_id', 'name', 'is_default', 'is_active', 'is_system_managed_default',
] as const;

type StoredProfile = ClientBillingProfileRow & ClientBillingProfileSettingsInput;

/**
 * Tables that hold a reference to a billing profile, and the column that holds
 * it. Used both to decide whether a profile may be deleted (F041) and to give
 * the user a reason rather than a constraint error.
 */
const PROFILE_REFERENCE_SOURCES: Array<{ table: string; column: string; label: string }> = [
  { table: 'invoice_charges', column: 'billing_profile_id', label: 'invoice charges' },
  { table: 'invoices', column: 'billing_profile_id', label: 'invoices' },
  { table: 'client_billing_cycles', column: 'billing_profile_id', label: 'billing periods' },
  { table: 'client_contracts', column: 'billing_profile_id', label: 'contracts' },
  { table: 'contract_lines', column: 'billing_profile_id', label: 'contract lines' },
  { table: 'client_locations', column: 'default_billing_profile_id', label: 'locations' },
  { table: 'tickets', column: 'billing_profile_id', label: 'tickets' },
  { table: 'projects', column: 'billing_profile_id', label: 'projects' },
  { table: 'assets', column: 'billing_profile_id', label: 'assets' },
];

async function referencesToProfile(
  trx: Knex.Transaction,
  tenant: string,
  billingProfileId: string,
): Promise<string[]> {
  const db = tenantDb(trx, tenant);
  const found: string[] = [];
  for (const source of PROFILE_REFERENCE_SOURCES) {
    const row = await db
      .table(source.table)
      .where({ [source.column]: billingProfileId })
      .first(trx.raw('1 as present'));
    if (row) found.push(source.label);
  }
  return found;
}

/**
 * The profile, with every profile of the client locked in one order: two
 * concurrent default switches then queue instead of deadlocking on each
 * other's rows.
 */
async function lockOwnedProfile(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  billingProfileId: string,
): Promise<StoredProfile> {
  const rows = (await tenantDb(trx, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .where({ client_id: clientId })
    .orderBy('billing_profile_id', 'asc')
    .forUpdate()
    .select(...PROFILE_ROW_COLUMNS, ...BILLING_PROFILE_SETTINGS_FIELDS)) as StoredProfile[];
  const profile = rows.find((row) => row.billing_profile_id === billingProfileId);
  if (!profile) throw new BillingProfileRuleError('notThisClient');
  return profile;
}

/**
 * The columns to write for `settings`, validated. An omitted field is left
 * alone; an explicit null clears it back to inheriting. References are checked
 * only when they change, so resubmitting a stored value never fails.
 */
async function settingsUpdate(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  settings: ClientBillingProfileSettingsInput,
  stored: Partial<StoredProfile>,
): Promise<Record<string, unknown>> {
  const update: Record<string, unknown> = {};
  for (const field of BILLING_PROFILE_SETTINGS_FIELDS) {
    if (settings[field] !== undefined) update[field] = settings[field];
  }

  // Payment terms and method drive billing behaviour (due date, whether an
  // invoice offers online payment), so only known keys are accepted.
  try {
    await assertPaymentTermAssignment(trx, tenant, update.payment_terms, stored.payment_terms);
    if (update.payment_terms === '') update.payment_terms = null;
  } catch (error) {
    if (!(error instanceof InvalidPaymentTermError)) throw error;
    throw new BillingProfileRuleError('invalidPaymentTerms');
  }
  if (update.preferred_payment_method != null && !isPreferredPaymentMethod(update.preferred_payment_method)) {
    throw new BillingProfileRuleError('invalidPaymentMethod');
  }
  if (update.billing_cycle === '') update.billing_cycle = null;
  if (
    update.billing_cycle != null
    && update.billing_cycle !== stored.billing_cycle
    && !profileBillingCycle(update.billing_cycle as string)
  ) {
    throw new BillingProfileRuleError('invalidBillingCycle');
  }

  const db = tenantDb(trx, tenant);
  const references: Array<{
    field: 'bill_to_location_id' | 'billing_contact_id' | 'invoice_template_id';
    table: string;
    where: Record<string, unknown>;
    code: BillingProfileRuleCode;
  }> = [
    {
      field: 'bill_to_location_id',
      table: 'client_locations',
      where: { location_id: update.bill_to_location_id, client_id: clientId },
      code: 'invalidBillToLocation',
    },
    {
      field: 'billing_contact_id',
      table: 'contacts',
      where: { contact_name_id: update.billing_contact_id, client_id: clientId },
      code: 'invalidBillingContact',
    },
    {
      field: 'invoice_template_id',
      table: 'invoice_templates',
      where: { template_id: update.invoice_template_id },
      code: 'invalidInvoiceTemplate',
    },
  ];
  for (const reference of references) {
    const value = update[reference.field];
    if (value == null || value === stored[reference.field]) continue;
    const row = await db.table(reference.table).where(reference.where).first(trx.raw('1 as present'));
    if (!row) throw new BillingProfileRuleError(reference.code);
  }

  // Both switches are NOT NULL: a cleared one is off.
  for (const field of ['bills_separately', 'no_invoice_copies'] as const) {
    if (field in update) update[field] = Boolean(update[field]);
  }
  return update;
}

function requireName(name: string | null | undefined): string {
  const trimmed = name?.trim();
  if (!trimmed) throw new BillingProfileRuleError('nameRequired');
  return trimmed;
}

/** The client must exist; its default profile is provisioned here when it has none yet. */
export async function createBillingProfile(
  trx: Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    name: string;
    settings?: ClientBillingProfileSettingsInput;
    actorUserId: string | null;
  },
): Promise<ClientBillingProfileRow> {
  const name = requireName(input.name);
  // The first profile a client holds must be the default, or the database
  // guard rejects the commit.
  await ensureClientDefaultBillingProfile(trx, tenant, input.clientId);
  const settings = await settingsUpdate(trx, tenant, input.clientId, input.settings ?? {}, {});

  const [created] = await tenantDb(trx, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .insert(
      {
        ...settings,
        tenant,
        client_id: input.clientId,
        name,
        is_default: false,
        is_system_managed_default: false,
        is_active: true,
        created_by: input.actorUserId,
        updated_by: input.actorUserId,
      },
      [...PROFILE_ROW_COLUMNS],
    );
  return created as ClientBillingProfileRow;
}

export interface UpdateBillingProfileInput {
  clientId: string;
  billingProfileId: string;
  name?: string;
  /** Only `true` is a change; a client always has a default, so `false` is refused. */
  isDefault?: boolean;
  /** False archives the profile: gone from pickers, history untouched (F038). */
  isActive?: boolean;
  settings?: ClientBillingProfileSettingsInput;
  actorUserId: string | null;
}

/**
 * Rename, change settings, archive or restore, and make default, in any
 * combination. Everything is validated before the first write. A change of
 * billing cycle, or of which invoice the client's lines land on, also rebuilds
 * their unbilled service periods.
 */
export async function updateBillingProfile(
  trx: Knex.Transaction,
  tenant: string,
  input: UpdateBillingProfileInput,
): Promise<void> {
  const write = () => writeBillingProfile(trx, tenant, input);
  const canMoveCadence = input.isDefault !== undefined
    || input.isActive !== undefined
    || input.settings?.billing_cycle !== undefined
    || input.settings?.bills_separately !== undefined;
  await (canMoveCadence ? withProfileCadenceSync(trx, tenant, input.clientId, write) : write());
}

async function writeBillingProfile(
  trx: Knex.Transaction,
  tenant: string,
  input: UpdateBillingProfileInput,
): Promise<void> {
  const name = input.name === undefined ? undefined : requireName(input.name);
  const profile = await lockOwnedProfile(trx, tenant, input.clientId, input.billingProfileId);

  if (input.isDefault === false) throw new BillingProfileRuleError('defaultCannotBeUnset');
  // The default is where attribution terminates (F040): archiving it would
  // leave charges pointing at a profile no one can see.
  if (input.isActive === false && profile.is_default) throw new BillingProfileRuleError('defaultCannotArchive');
  if (input.isDefault && !(input.isActive ?? profile.is_active)) {
    throw new BillingProfileRuleError('archivedCannotBeDefault');
  }
  const settings = await settingsUpdate(trx, tenant, input.clientId, input.settings ?? {}, profile);

  const db = tenantDb(trx, tenant);
  const stamp = { updated_by: input.actorUserId, updated_at: trx.fn.now() };
  const changes = {
    ...settings,
    // A renamed profile is no longer the one the system named.
    ...(name === undefined ? {} : { name, is_system_managed_default: false }),
    ...(input.isActive === undefined ? {} : { is_active: input.isActive }),
  };
  if (Object.keys(changes).length > 0) {
    await db.table(CLIENT_BILLING_PROFILES_TABLE)
      .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
      .update({ ...changes, ...stamp });
  }

  // Both writes sit in one transaction (F039): the F002 guard is deferred to
  // COMMIT precisely so an atomic switch is expressible, while a committed
  // zero-default state stays unreachable.
  if (input.isDefault && !profile.is_default) {
    await db.table(CLIENT_BILLING_PROFILES_TABLE)
      .where({ client_id: input.clientId, is_default: true })
      .update({ is_default: false, ...stamp });
    await db.table(CLIENT_BILLING_PROFILES_TABLE)
      .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
      .update({ is_default: true, ...stamp });
  }
}

/**
 * Deletion is only for profiles nothing points at (F041). Once a charge has
 * been attributed to a profile, deleting it would erase the attribution rather
 * than retire the profile — so the caller is pointed at archiving instead.
 */
export async function deleteBillingProfile(
  trx: Knex.Transaction,
  tenant: string,
  input: { clientId: string; billingProfileId: string },
): Promise<void> {
  const profile = await lockOwnedProfile(trx, tenant, input.clientId, input.billingProfileId);
  if (profile.is_default) throw new BillingProfileRuleError('defaultCannotDelete');

  const references = await referencesToProfile(trx, tenant, input.billingProfileId);
  if (references.length > 0) throw new BillingProfileRuleError('inUse', references);

  await removeInvoiceCopyRecipientsForProfile(trx, tenant, input.billingProfileId);
  await tenantDb(trx, tenant)
    .table(CLIENT_BILLING_PROFILES_TABLE)
    .where({ billing_profile_id: input.billingProfileId, client_id: input.clientId })
    .del();
}
