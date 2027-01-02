import { packagedQuoteSnapshot } from './quoteSnapshot';
import { supportsFullTransfer, supportedPeriod, contactInactive, locationTaxRegion, clientBillingDefaults, clientBillingFields, workspaceBillingPolicy } from './workspaceBillingSupport';
import { creditProvenance } from './workspaceCredit';
import { migrationTargetPolicies } from './types';
import { stat } from 'node:fs/promises';
import type { Knex } from 'knex';
import { registeredManagedRoleIdentities, tenantDb } from '@alga-psa/db';
import { AMP_COMPATIBILITY, columnsRequiringAmp210, columnsRequiringAmp211, columnsRequiringAmp212, columnsRequiringAmp213, columnsRequiringAmp215, columnsRequiringAmp216, columnsRequiringAmp217, columnsRequiringAmp218, columnsRequiringAmp219, columnsRequiringAmp220, columnsRequiringAmp28, columnsRequiringAmp29, tablesRequiringAmp210, tablesRequiringAmp211, tablesRequiringAmp212, tablesRequiringAmp213, tablesRequiringAmp28, tablesRequiringAmp29, AMP_BILLING_TABLES, AMP_TENANT_OWNER_TABLES, AMP_ENTITY_TABLES, AMP_TABLE_COLUMNS, AMP_LIMITS, AMP_OPTIONAL_DOMAIN_TABLES, AMP_WORKSPACE_TABLES, type AmpManifest } from '@alga-psa/migration-spec';
import { AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';
import { CORE_DETAIL_MAPPING, WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { isParentScoped } from './ownRows';
import { pricingRows, pricingTables } from './workspacePricing';
import { ACCEPTABLE_EXCLUSIONS } from './workspaceTableCoverage';
import { TransferGaps, hasUnfinishedClock, heldBackOnArrival, sortedGaps, statedId } from './transferBlockers';
import { LAYOUT_CHOICES, builtInLayoutCodes, clientInvoiceLayout } from './layoutChoices';
import { assertWorkspacePackageBinding, workspacePackageDigest } from './workspaceProvenance';
import type { TransferGap } from './types';

export interface WorkspaceTransferIssue {
  code: string;
  entity?: string;
  fields?: string[];
  message: string;
  recovery: string;
}

export interface WorkspaceTransferPreflight {
  state: 'blocked' | 'ready';
  package: { sha256: string; bytes: number; manifest?: AmpManifest; rowCounts: Record<string, number | undefined> };
  stagedCounts: Record<string, number | undefined>;
  /** Tickets whose service level clock arrives paused. */
  unfinishedClocks: number;
  destination: { targetTenant: string; reader: typeof AMP_COMPATIBILITY; resumeJobId?: string };
  limits: typeof AMP_LIMITS;
  /** Informational package claims; never used for authorization or admission. */
  declaredCapabilities: unknown;
  capabilities: { financialHistoryTransport: true; fullBillingRestore: boolean; activation: boolean };
  exclusions: { count: number; sample: Record<string, unknown>[] };
  /** Business data outside billing that stays at the source. The transfer waits for the operator to accept it. */
  notCarried: string[];
  /** Every omission the package declares, money first. What a tenant admin reviews and accepts; the operator's list is `notCarried`. */
  gaps: TransferGap[];
  issues: WorkspaceTransferIssue[];
}

/** The outcome of `validateAmpPackage`, for a caller that already ran it off this thread. */
type PackageValidation = Pick<ReturnType<typeof validateAmpPackage>, 'valid' | 'diagnostics' | 'rowCounts'> & { manifest?: AmpManifest | null };

/** Read-only installation preflight. This deliberately distinguishes a format
 * this reader understands from a transfer this destination can safely finish.
 * No uploaded capability/policy enables a server capability, creates a tenant,
 * or clears a blocker. The report is also useful before provisioning a target.
 *
 * With `existingTarget` the package is checked for a tenant that is already there, on
 * behalf of its own admin. Whether that tenant may receive it is decided apart
 * (`tenantImportFreshness`), and what the package leaves out never blocks it: every
 * omission is listed in `gaps` for the admin to accept. A damaged package, or one
 * whose data does not add up, is refused just the same.
 */
export async function preflightWorkspaceTransfer(knex: Knex, packagePath: string, targetTenant: string,
  options: { existingTarget?: boolean; validation?: PackageValidation } = {}): Promise<WorkspaceTransferPreflight> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetTenant)) {
    throw new Error('A fresh target tenant UUID is required');
  }
  const bytes = (await stat(packagePath)).size;
  const sha256 = await workspacePackageDigest(packagePath);
  const validation: PackageValidation = options.validation ?? validateAmpPackage(packagePath);
  // Protected files are held back, never staged, so they are a gap and not part of what arrives.
  const { protected_files: _heldBack, ...stagedCounts } = validation.rowCounts;
  const report: WorkspaceTransferPreflight = {
    state: 'blocked',
    package: { sha256, bytes, manifest: validation.manifest ?? undefined, rowCounts: validation.rowCounts },
    stagedCounts,
    unfinishedClocks: 0,
    destination: { targetTenant, reader: AMP_COMPATIBILITY }, limits: AMP_LIMITS,
    declaredCapabilities: null,
    capabilities: { financialHistoryTransport: true, fullBillingRestore: false, activation: false },
    exclusions: { count: 0, sample: [] }, notCarried: [], gaps: [], issues: [],
  };
  const issue = (code: string, message: string, recovery: string, extra: Partial<WorkspaceTransferIssue> = {}) => {
    report.issues.push({ code, message, recovery, ...extra });
  };
  if (!validation.valid || !validation.manifest) {
    for (const diagnostic of validation.diagnostics) {
      issue(diagnostic.code, diagnostic.message, 'Keep the original package. Use a compatible reader or generate a new export on a supported source release; do not relabel its format version.');
    }
    return report;
  }
  const manifest = validation.manifest;
  report.declaredCapabilities = manifest.capabilities_json ? JSON.parse(manifest.capabilities_json) : null;
  if (manifest.source_system !== 'alga-psa') {
    issue('TRANSFER_SOURCE_UNSUPPORTED', 'A full tenant transfer requires an Alga tenant-owner export.', 'Use ordinary partial import for other producers, or download a tenant-owner AMP export from the source Settings screen.');
  }
  if (manifest.source_instance_id?.toLowerCase() === targetTenant.toLowerCase()) {
    issue('TRANSFER_SOURCE_EQUALS_TARGET', 'The source and destination tenant identifiers are identical.', 'Provision a different, fresh destination.');
  }
  const own = tenantDb(knex, targetTenant);
  const existing = await own.table('tenants').first('tenant', 'suspended_at', 'suspended_reason');
  if (existing && !options.existingTarget) {
    const job = await own.table('migration_jobs').where({ package_sha256: sha256, created_target: true }).first();
    try {
      if (!job) throw new Error('No server-owned admission exists for this package and target');
      assertWorkspacePackageBinding(job, targetTenant, sha256, manifest);
      const admission = migrationTargetPolicies(job)?.transfer;
      if (existing.suspended_reason !== 'amp_workspace_review' || !existing.suspended_at || !admission ||
        admission.target !== targetTenant || admission.digest !== sha256 || admission.packageId !== manifest.package_id) {
        throw new Error('No matching transfer suspension');
      }
      report.destination.resumeJobId = job.migration_job_id;
    } catch {
      issue('TRANSFER_TARGET_NOT_FRESH', 'The target exists and is not an admitted resume of this package.', 'Use the original package for an admitted resume, or provision a different fresh destination. Never clear or overwrite an unrelated tenant.');
    }
  }
  const reader = new AmpSqliteReader(packagePath);
  const gaps = new TransferGaps();
  let heldBack: string[] = [];
  try {
    for (const exclusion of reader.readRows('exclusions')) {
      report.exclusions.count++;
      gaps.add(exclusion as { package_record_id: unknown; reason: unknown; detail: unknown });
      if (report.exclusions.sample.length < 100) report.exclusions.sample.push(exclusion);
      // Credential exclusion is expected; omitted business records or bytes are
      // not a successful full transfer. The package is descriptive, not authority:
      // which omissions an operator may accept is this build's list, not a flag in it.
      if (exclusion.reason === 'deferred' && ACCEPTABLE_EXCLUSIONS.has(String(exclusion.package_record_id))) {
        report.notCarried.push(String(exclusion.detail));
        continue;
      }
      const expected = (exclusion.reason === 'secret' && ['credential-vault-excluded', 'provider-state-excluded', 'audit-entries-withheld:security'].includes(String(exclusion.package_record_id)))
        || (exclusion.reason === 'deferred' && ['product-artifacts-excluded', 'managed-roles-excluded', 'audit-entries-withheld:other', 'audit-entries-withheld:details', 'invoice-pdfs-rendered'].includes(String(exclusion.package_record_id)))
        // The source had no PDF of it either; the invoice itself travels whole.
        || (exclusion.reason === 'attachment_unreadable' && String(exclusion.package_record_id).startsWith('invoice-pdf-missing:'))
        || (exclusion.reason === 'msp_private' && exclusion.package_record_id === 'cross-tenant-stores-excluded');
      if (!expected && !options.existingTarget) {
        if (!report.issues.some(item => item.code === 'TRANSFER_EXCLUSIONS')) {
          issue('TRANSFER_EXCLUSIONS', 'The package declares business data or file exclusions.', 'Review the exclusion inventory. Re-export missing source records/files or use a release that supports those entities; do not remove the exclusions to claim a complete transfer.');
        }
      }
    }
    const tables = new Set(reader.tableNames());
    if (tables.has('protected_files')) heldBack = reader.allRows('protected_files').map(row => String(row.file_name));
    // Repeated in the operator's transfer report with what was left at the source.
    if (heldBack.length) report.notCarried.push(`Files in named ticket conversations held back: ${heldBack.length} (${heldBack.join(', ')}). Their conversations are not part of the package, so nothing here could limit who reads them.`);
    const workspace = validation.rowCounts.workspaces === 1 ? reader.allRows('workspaces')[0] : undefined;
    const profile = JSON.parse(String(workspace?.extension_json ?? 'null'));
    // A package is whole by the minor it was written in; what a later one added was not there to carry.
    const later = new Set<string>([...tablesRequiringAmp28(manifest.format_version), ...tablesRequiringAmp29(manifest.format_version), ...tablesRequiringAmp210(manifest.format_version), ...tablesRequiringAmp211(manifest.format_version), ...tablesRequiringAmp212(manifest.format_version), ...tablesRequiringAmp213(manifest.format_version)]);
    const complete = supportsFullTransfer(manifest.format_version) && manifest.producer_name === 'alga-export'
      && manifest.producer_version === '1.0.0' && manifest.source_instance_id && workspace?.source_record_id === manifest.source_instance_id
      && profile?.profile === 'tenant_owner' && (profile.files === true || options.existingTarget) && [...[...AMP_BILLING_TABLES, ...AMP_TENANT_OWNER_TABLES].filter(entity => !later.has(entity)), 'people', 'locations', 'contacts', 'organizations', 'services', 'time_records']
        .every(entity => {
          if (!tables.has(entity)) return false;
          const columns = new Set([...reader.columnNames(entity), ...columnsRequiringAmp28(manifest.format_version, entity), ...columnsRequiringAmp29(manifest.format_version, entity), ...columnsRequiringAmp210(manifest.format_version, entity), ...columnsRequiringAmp211(manifest.format_version, entity), ...columnsRequiringAmp212(manifest.format_version, entity), ...columnsRequiringAmp213(manifest.format_version, entity), ...columnsRequiringAmp216(manifest.format_version, entity), ...columnsRequiringAmp217(manifest.format_version, entity), ...columnsRequiringAmp218(manifest.format_version, entity), ...columnsRequiringAmp219(manifest.format_version, entity), ...columnsRequiringAmp220(manifest.format_version, entity)]);
          return AMP_TABLE_COLUMNS[entity as keyof typeof AMP_TABLE_COLUMNS].every(column => columns.has(column));
        });
    if (complete) {
      const clients = await knex('clients').columnInfo();
      const settings = await knex('default_billing_settings').columnInfo();
      const locations = await knex('client_locations').columnInfo();
      const contacts = await knex('contacts').columnInfo();
      if (!locations.region_code || !contacts.is_inactive || !settings.default_currency_code || clientBillingFields.some(field => !clients[field])) {
        issue('TRANSFER_FIELDS_MISSING', 'Destination lacks billing defaults.', 'Migrate client and tenant billing settings.');
      }
      try {
        if (profile.currency !== null && !/^[A-Z]{3}$/.test(String(profile.currency))) throw new Error('Invalid currency');
        workspaceBillingPolicy(workspace.extension_json);
        for (const row of reader.readRows('organizations')) clientBillingDefaults(row.extension_json);
        for (const row of reader.readRows('locations')) locationTaxRegion(row.extension_json);
        for (const row of reader.readRows('contacts')) contactInactive(row.extension_json);
        for (const row of reader.readRows('organizations')) clientInvoiceLayout(row.extension_json);
      } catch {
        issue('TRANSFER_DEFAULTS_MISSING', 'Missing currency, client defaults, location tax region or contact activity.', 'Re-export on a compatible source installation.');
      }
      for (const person of reader.readRows('people')) {
        if (!['internal', 'client'].includes(String(person.principal_type)) || person.inactive == null ||
          (person.principal_type === 'client' && !person.contact_package_record_id)) {
          issue('TRANSFER_PRINCIPAL_UNSUPPORTED', 'An imported user lacks a supported type, activity state or portal contact.', 'Repair user and contact associations at the source and export again.');
          break;
        }
      }
      if (reader.validationDatabase.prepare(`SELECT 1 FROM client_tax_settings s JOIN billing_profiles p
          ON p.package_record_id = s.billing_profile_package_record_id WHERE p.organization_package_record_id <> s.organization_package_record_id LIMIT 1`).get()
        || reader.validationDatabase.prepare(`SELECT 1 FROM client_tax_rates r JOIN locations l
          ON l.package_record_id = r.location_package_record_id WHERE l.organization_package_record_id <> r.organization_package_record_id LIMIT 1`).get()) {
        issue('TRANSFER_TAX_OWNER', 'Tax profile or location belongs to a different client.', 'Correct tax assignments at the source and export again.');
      }
      if (reader.validationDatabase.prepare(`SELECT 1 FROM recurring_periods p
          LEFT JOIN invoice_charges c ON c.package_record_id = p.charge_package_record_id
          LEFT JOIN invoice_charge_details d ON d.package_record_id = p.detail_package_record_id
          WHERE (p.invoice_package_record_id IS NULL) <> (p.linked_at IS NULL)
            OR (p.charge_package_record_id IS NULL) <> (p.detail_package_record_id IS NULL)
            OR (p.charge_package_record_id IS NOT NULL AND
              (p.state <> 'billed' OR p.invoice_package_record_id IS NOT c.invoice_package_record_id
               OR p.charge_package_record_id IS NOT d.charge_package_record_id)) LIMIT 1`).get()) {
        issue('TRANSFER_PERIOD_INVOICE', 'Recurring period invoice links are inconsistent.', 'Repair the charge and invoice history and export again.');
      }
      for (const row of reader.readRows('recurring_periods')) {
        if (!supportedPeriod(row.period_key, row.timing) || !['client', 'contract'].includes(String(row.cadence_owner))
          || !['advance', 'arrears'].includes(String(row.due_position))) {
          issue('TRANSFER_PERIOD_UNSUPPORTED', 'Unsupported recurring period key or timing metadata.', 'Use a compatible release and regenerate the export.');
          break;
        }
      }
      for (const row of reader.readRows('usage_records')) {
        if (!/^-?\d+(?:\.\d+)?$/.test(String(row.quantity_decimal))) {
          issue('TRANSFER_USAGE_QUANTITY', 'Invalid usage quantity.', 'Correct usage at the source and export again.');
          break;
        }
      }
      const readable = !report.issues.some(item => item.code === 'TRANSFER_DEFAULTS_MISSING');
      if (readable) for (const [entity, layouts] of Object.entries({ organizations: 'invoice_layouts', ...LAYOUT_CHOICES,
        invoice_layout_assignments: 'invoice_layouts', quote_layout_assignments: 'quote_layouts' } as const)) {
        if (!validation.rowCounts[entity as keyof typeof LAYOUT_CHOICES]) continue;
        const known = new Set((await builtInLayoutCodes(own, layouts)).values());
        for (const row of reader.readRows(entity as keyof typeof LAYOUT_CHOICES)) {
          const code = entity === 'organizations' ? clientInvoiceLayout(row.extension_json).standardCode : row.standard_layout_code;
          if (code == null || known.has(String(code))) continue;
          issue('TRANSFER_LAYOUT_MISSING', `${entity} use a standard document layout this destination does not have.`, 'Upgrade and migrate the destination, or choose another layout at the source and export again.', { entity });
          break;
        }
      }
      report.capabilities.fullBillingRestore = true;
      report.capabilities.activation = true;
    }
    // Signed content is verified against the hash made at signing before any workspace is created for it.
    if (tables.has('quote_decisions')) {
      let layouts: Set<string> | undefined;
      for (const row of reader.readRows('quote_decisions')) {
        try {
          const code = packagedQuoteSnapshot(row as Record<string, unknown>)?.standardLayoutCode;
          if (code == null || (layouts ??= new Set((await builtInLayoutCodes(own, 'quote_layouts')).values())).has(code)) continue;
          issue('TRANSFER_LAYOUT_MISSING', 'quote_decisions use a standard document layout this destination does not have.', 'Upgrade and migrate the destination, or choose another layout at the source and export again.', { entity: 'quote_decisions' });
        } catch {
          issue('TRANSFER_SNAPSHOT_INVALID', 'A signed quote record does not match the hash made when it was signed.', 'Upload the package exactly as the source produced it. If it still fails, the signed record is damaged at the source.', { entity: 'quote_decisions' });
        }
        break;
      }
    }
    // An older package has no such column, and its tickets no clock.
    if (tables.has('tickets')) for (const ticket of reader.readRows('tickets')) if (hasUnfinishedClock(ticket)) report.unfinishedClocks++;
    if (tables.has('attachments')) {
      for (const row of reader.readRows('attachments')) {
        if (row.entity_type === 'files') continue;
        report.stagedCounts.files = (report.stagedCounts.files ?? 0) + 1;
        report.stagedCounts.attachment_links = (report.stagedCounts.attachment_links ?? 0) + 1;
      }
    }
    if (options.existingTarget) {
      if (tables.has('package_diagnostics')) for (const row of reader.readRows('package_diagnostics')) gaps.addDiagnostic(row);
      if (gaps.tooMany) issue('TRANSFER_STATEMENTS_UNREADABLE', 'The package makes more unknown statements about missing data than an export writes.', 'Upload the package exactly as Settings > Import/export produced it.');
    } else if (tables.has('package_diagnostics') && reader.rowCount('package_diagnostics')) issue('TRANSFER_DIAGNOSTICS', 'Source diagnostics may indicate truncated data.', 'Resolve the export diagnostics and regenerate the package.');
    for (const entity of AMP_ENTITY_TABLES) {
      if (validation.rowCounts[entity] && ![...AMP_WORKSPACE_TABLES, 'organizations', 'locations', 'contacts', 'tickets', 'ticket_comments', 'assets'].includes(entity)) {
        issue('TRANSFER_ENTITY_UNSUPPORTED', `No quiet workspace projection for ${entity}.`, 'Install a destination supporting this domain before retrying.', { entity });
      }
    }
    // Alga requires a client on tickets and assets. A contact may have none, and
    // is restored that way.
    for (const entity of ['tickets', 'assets'] as const) {
      if (validation.rowCounts[entity] && reader.validationDatabase.prepare(`SELECT 1 FROM ${entity} WHERE organization_package_record_id IS NULL LIMIT 1`).get()) {
        issue('TRANSFER_OWNER_MISSING', `Missing client for ${entity}.`, 'Assign the source records to their client and export again.', { entity });
      }
    }
    // Written by an export that kept the layout assignment of a deleted client. The database refuses such a row.
    for (const entity of ['invoice_layout_assignments', 'quote_layout_assignments'] as const) {
      if (validation.rowCounts[entity] && reader.validationDatabase.prepare(`SELECT 1 FROM ${entity} WHERE scope <> 'tenant' AND organization_package_record_id IS NULL LIMIT 1`).get()) {
        issue('TRANSFER_OWNER_MISSING', `Missing client for ${entity}.`, 'Update the source installation and export again: it leaves out the layout assignments of deleted clients.', { entity });
      }
    }
    if (validation.rowCounts.roles) {
      // The destination reserves these identities and would refuse the role halfway through the apply.
      const identities = registeredManagedRoleIdentities();
      const reserved = (row: Record<string, unknown>) => identities.find(role => String(row.name).trim().toLowerCase() === role.role_name.trim().toLowerCase()
        && (row.internal === 1) === role.msp && (row.external === 1) === role.client);
      for (const row of reader.readRows('roles')) {
        const role = reserved(row);
        if (!role) continue;
        issue('TRANSFER_ROLE_RESERVED', `The role "${role.role_name}" uses a name the destination reserves.`, 'Rename the role at the source, or export again if the system created it.', { entity: 'roles' });
        break;
      }
    }
    if (validation.rowCounts.financial_transactions) {
      try {
        for (const row of reader.readRows('financial_transactions')) {
          const metadata = creditProvenance(row.extension_json, (entity, id) => {
            // entity is always a constant from the credit reference allowlist.
            if (!reader.validationDatabase.prepare(`SELECT 1 FROM ${entity} WHERE package_record_id = ?`).get(id)) {
              throw new Error('Missing credit reference');
            }
            return id;
          });
          if (row.kind === 'credit_application') {
            const applied = metadata.applied_credits as { amount: number }[];
            if (!applied?.length || applied.reduce((sum, item) => sum + BigInt(item.amount), 0n) !== -BigInt(String(row.amount_minor))) {
              throw new Error('Unreconciled credit application');
            }
          }
        }
      } catch {
        issue('TRANSFER_CREDIT_HISTORY', 'Credit allocations or reversal references are missing or inconsistent.', 'Repair the credit history at the source and re-export before proceeding.');
      }
    }
    if (validation.rowCounts.contract_line_service_configs) {
      for (const [table, fields] of Object.entries(pricingTables)) {
        const columns = await knex(table).columnInfo();
        if (['tenant', 'config_id', ...fields].some(field => !columns[field])) issue('TRANSFER_FIELDS_MISSING', `Incomplete ${table} schema.`, 'Migrate the destination pricing tables.');
      }
      try {
        for (const row of reader.readRows('contract_line_service_configs')) pricingRows(row.extension_json);
      } catch {
        issue('TRANSFER_PRICING_MISSING', 'Service pricing details are incomplete.', 'Re-export the source using a compatible release.');
      }
    }
    for (const entity of AMP_WORKSPACE_TABLES) {
      const count = validation.rowCounts[entity], optional = AMP_OPTIONAL_DOMAIN_TABLES.includes(entity);
      if (!count && (optional || !(complete && AMP_BILLING_TABLES.includes(entity)))) continue;
      const mapping = WORKSPACE_MAPPING[entity];
      if (!await knex.schema.hasTable(mapping.table)) {
        if (optional) {
          // Everything else comes across. `MigrationStager` leaves these records in the package.
          const detail = `${entity}: ${count} record(s) stay in the package; this installation does not have the record type.`;
          gaps.add({ package_record_id: statedId({ code: 'DOMAIN_NOT_PROVISIONED', entity, count }, 'destination'), reason: 'deferred', detail });
          report.notCarried.push(detail);
          report.stagedCounts[entity] = 0;
          continue;
        }
        issue('TRANSFER_DOMAIN_MISSING', `The destination does not provision ${entity}.`, 'Install the required domain and migrations before retrying; product edition alone does not establish deployment or restore capability.', { entity });
        continue;
      }
      const columns = await knex(mapping.table).columnInfo();
      const newerFields = [...columnsRequiringAmp215(manifest.format_version, entity), ...columnsRequiringAmp216(manifest.format_version, entity), ...columnsRequiringAmp217(manifest.format_version, entity), ...columnsRequiringAmp218(manifest.format_version, entity), ...columnsRequiringAmp219(manifest.format_version, entity), ...columnsRequiringAmp220(manifest.format_version, entity)];
      const mappedColumns = Object.entries(mapping.columns)
        .filter(([field]) => !newerFields.includes(field)).map(([, column]) => column);
      const missing = [...new Set([...(isParentScoped(mapping.table) ? [] : ['tenant']), mapping.key, ...(entity === 'recurring_periods' ? ['schedule_key'] : []), ...mappedColumns].filter(column => !columns[column]))];
      if (missing.length) issue('TRANSFER_FIELDS_MISSING', `The destination lacks mapped fields for ${entity}.`, 'Upgrade and migrate the destination to a compatible schema before retrying.', { entity, fields: missing });
    }
    for (const [entity, { table, columns }] of Object.entries(CORE_DETAIL_MAPPING)) {
      if (!validation.rowCounts[entity as keyof typeof CORE_DETAIL_MAPPING]) continue;
      const info = await knex(table).columnInfo();
      const missing = Object.values(columns).filter(column => !info[column]);
      if (missing.length) issue('TRANSFER_FIELDS_MISSING', `The destination lacks mapped fields for ${entity}.`, 'Upgrade and migrate the destination to a compatible schema before retrying.', { entity, fields: missing });
    }
  } finally { reader.close(); }
  if (!report.capabilities.fullBillingRestore) {
    for (const entity of AMP_BILLING_TABLES.filter(entity => validation.rowCounts[entity])) {
      issue('TRANSFER_BILLING_NOT_APPLIED', `Cannot restore ${entity} from an incomplete package.`, 'Generate a tenant-owner export (AMP 2.7 or later) with files.', { entity });
    }
    issue('TRANSFER_CAPABILITY_MISSING', 'The package lacks the complete tenant-owner transfer schema of AMP 2.7 or later.', 'Upgrade the source and download a new tenant-owner AMP export including files. Older packages remain readable for partial import.');
  }
  report.gaps = sortedGaps([...gaps.list(), ...heldBackOnArrival({ protected_files: heldBack.length }, heldBack)]);
  report.state = report.issues.length ? 'blocked' : 'ready';
  return report;
}
