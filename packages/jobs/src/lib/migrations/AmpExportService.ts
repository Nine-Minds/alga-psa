import { assetOriginFields, clientBillingFields, locationBillingFields } from './workspaceBillingSupport';
import { historicalTimestamp } from '@alga-psa/shared/lib/tickets/historicalTimestamp';
import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import { canonicalizeAlgaContent } from './algaContent';
import {
  CO_MANAGED_EXPORT_PROFILE,
  appendRow,
  declareOwnStoreContent,
  exportedValue,
  exportWorkspaceRecords,
  reconcileWorkspaceReferences,
  tenantOwnerExportProfile,
  workspaceId,
  WorkspaceExportLimitError,
  type WorkspaceExclude,
  type WorkspaceExportSignals,
} from './workspaceExport';
import { exportWorkspaceFiles, declareNamedConversationFilesLeftOut } from './workspaceFiles';
import { planInvoicePdfs, renderInvoicePdfs, type InvoicePdf, type InvoicePdfPlan, type InvoicePdfRenderContext } from './invoicePdfs';
import { fixedStatementId, statedId } from './transferBlockers';
import { streamAuditEntries, streamedBatches, type AmpStreamedEntity } from './auditEntries';
import { CORE_DETAIL_MAPPING } from './apply/workspaceMapping';
import type { AmpAttachmentInput } from '@alga-psa/migration-sdk';
import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { WORKSPACE_EXPORT_ROWS_PER_ENTITY } from './types';
import {
  AMP_ENTITY_TABLES,
  packageFormatVersion,
  AMP_LIMITS,
  ampContentFields,
  workspaceFields,
  type AmpAssetRecord,
  type AmpContactRecord,
  type AmpCoreDetailEntity,
  type AmpLocationRecord,
  type AmpManifest,
  type AmpOrganizationRecord,
  type AmpPackageDiagnosticRecord,
  type AmpPackageRows,
  type AmpTable,
  type AmpTicketCommentRecord,
  type AmpTicketRecord,
} from '@alga-psa/migration-spec';
import { runConversionTask } from './conversionWorker';
import { AmpPackageBuilder, createAmpTemporaryDirectory, type AmpManifestInput, type AmpStagedPackage } from '@alga-psa/migration-sdk';


/** A sealed, validated package on private temporary disk. The caller streams it and must call
 * `dispose()` (idempotent) when the download ends or fails; an abandoned directory is removed by
 * the SDK's 24 h temporary-directory sweep. The package is never held in memory. */
export interface AmpExportResult {
  path: string;
  size: number;
  manifest: AmpManifest;
  rowCounts: Record<string, number>;
  dispose: () => Promise<void>;
}

/**
 * One repeatable-read snapshot of the workspace: its rows and the file bytes
 * staged on private temporary disk while that snapshot was open. Every
 * requested format is written from this one snapshot, so the `.amp` and the CSV
 * bundle of one export always report the same counts. Valid only inside the
 * `withTenantOwnerSnapshot` callback — the staged bytes are disposed on return.
 */
export interface AmpExportSnapshot {
  rows: AmpPackageRows;
  attachments: readonly AmpAttachmentInput[];
  /** Record types too long to hold in memory: on disk until the callback returns, and in no list of `rows`. */
  streamed: readonly AmpStreamedEntity[];
  /** Where the PDF of each finalized invoice came from, by the invoice's package id. Only with files, and never for a draft. */
  invoicePdfs?: ReadonlyMap<string, InvoicePdf>;
  window: { startedAt: string; completedAt: string };
}

/**
 * Alga → AMP 2 export for workspace records and files. The export is a conforming AMP
 * producer: identifiers are namespaced Alga ids (never interpreted as Alga
 * ids on re-import — the identity ledger treats them as opaque source keys),
 * reference data travels as names, and the output validates against the same
 * SDK validator every other producer uses.
 *
 * `products`, `vendor_products`, `stock_locations` and `product_stock` are deliberately NOT
 * exported: they are import-only entities (distributor price lists, catalog seeds, another
 * system's stock), and round-tripping them through the SKU-match semantics would be lossy. A
 * tenant's own products, vendors and stock travel as `services`, `suppliers`, `supplier_items`
 * and the `inventory_*` entities.
 */
export class AmpExportService {
  constructor(
    private readonly knex: Knex,
    private readonly tenant: string
  ) {}

  /** Existing general export retains its core-record coverage. Full workspace extraction is
   * admitted separately by the co-managed customer-admin boundary. Both use the same AMP writer. */
  async exportTenant(): Promise<AmpExportResult> {
    return this.exportWith(async (_trx, rows) => {
      rows.exclusions = [...(rows.exclusions ?? []), { package_record_id: 'core-record-export-only', reason: 'deferred',
        detail: 'This configured export covers core organization, contact, ticket and asset records. Workspace domains and files require the customer-admin workspace export.' }];
      return undefined;
    });
  }

  async exportWorkspace(authorize?: (trx: Knex.Transaction, rows: AmpPackageRows) => Promise<void>): Promise<AmpExportResult> {
    return this.exportWith(async (trx, records) => {
      await exportWorkspaceRecords(trx, this.tenant, records, CO_MANAGED_EXPORT_PROFILE);
      if (authorize) await authorize(trx, records);
      return exportWorkspaceFiles(trx, this.tenant, records);
    });
  }

  /**
   * A tenant exporting its own data. Admission is `import_export:manage` at the
   * action/route boundary, not the co-managed export-admin boundary, so no
   * authorize callback narrows the snapshot. The callback receives the snapshot
   * and may write it in several formats before the staged bytes are released.
   * With `invoicePdfs`, an export with files also accounts for the PDF of every
   * finalized invoice and renders the missing ones.
   */
  async withTenantOwnerSnapshot<T>(
    options: { includeFiles: boolean; signals?: WorkspaceExportSignals; invoicePdfs?: InvoicePdfRenderContext },
    write: (snapshot: AmpExportSnapshot) => Promise<T>
  ): Promise<T> {
    const profile = tenantOwnerExportProfile({ includeFiles: options.includeFiles });
    return this.withSnapshot(
      async (trx, records) => {
        await exportWorkspaceRecords(trx, this.tenant, records, profile, options.signals);
        declareOwnStoreContent(records, profile);
        if (profile.includeFiles) {
          return exportWorkspaceFiles(trx, this.tenant, records, { profile, signals: options.signals });
        }
        // Records-only: the file rows have no bytes to point at, so they are
        // dropped and the omission is declared rather than silently shipped.
        records.files = [];
        await declareNamedConversationFilesLeftOut(trx, this.tenant, records, options.signals);
        records.exclusions = [...(records.exclusions ?? []), { package_record_id: 'files-not-requested',
          reason: 'deferred', detail: 'File content was not requested for this export; records were exported without attachments.' }];
        return undefined;
      },
      write,
      options.signals, profile.includeBilling, options.invoicePdfs
    );
  }

  /** Seal one snapshot as an `.amp` package on private temporary disk. */
  async writeAmpPackage(snapshot: AmpExportSnapshot, signal?: AbortSignal): Promise<AmpExportResult> {
    return this.writePackage(snapshot, signal);
  }

  private async exportWith(contribute: (trx: Knex.Transaction, rows: AmpPackageRows) => Promise<Awaited<ReturnType<typeof exportWorkspaceFiles>> | undefined>): Promise<AmpExportResult> {
    return this.withSnapshot(contribute, snapshot => this.writeAmpPackage(snapshot));
  }

  private async withSnapshot<T>(
    contribute: (trx: Knex.Transaction, rows: AmpPackageRows) => Promise<Awaited<ReturnType<typeof exportWorkspaceFiles>> | undefined>,
    write: (snapshot: AmpExportSnapshot) => Promise<T>,
    signals?: WorkspaceExportSignals, includeBilling = false, renderContext?: InvoicePdfRenderContext
  ): Promise<T> {
    const namespace = `alga:${this.tenant}`;
    // The graph is read under one MVCC snapshot; parallel per-table reads must
    // share the same transaction or references can point across two versions.
    const startedAt = new Date().toISOString();
    let files: Awaited<ReturnType<typeof exportWorkspaceFiles>> | undefined;
    let audit: Awaited<ReturnType<typeof streamAuditEntries>> | undefined;
    let pdfPlan: InvoicePdfPlan | undefined;
    try {
      const rows = await this.knex.transaction(async (trx) => {
        const db = tenantDb(trx, this.tenant);
        const records = await this.exportSnapshot(db, namespace, signals, includeBilling);
        files = await contribute(trx, records);
        const exclude = (prefix: string): WorkspaceExclude => (reason, detail, note) => {
          const position = `${prefix}-${records.exclusions?.length}`;
          const packageRecordId = includeBilling ? fixedStatementId(note.code) ?? statedId(note, position) : position;
          appendRow(records, 'exclusions', { package_record_id: packageRecordId, reason, detail });
          signals?.onExclusion?.({ packageRecordId, reason, detail, ...note });
        };
        reconcileWorkspaceReferences(records, exclude('missing-parent'));
        shortenOversizedText(records, exclude('shortened-text'));
        if (includeBilling) audit = await streamAuditEntries({ trx, tenant: this.tenant, rows: records, exclude: exclude('audit-entries'), signals });
        if (renderContext && files) pdfPlan = await planInvoicePdfs(trx, this.tenant, records);
        return records;
      }, { isolationLevel: 'repeatable read' });
      const completedAt = new Date().toISOString();
      await canonicalizeAlgaContent(rows);
      // Rendering takes minutes to an hour, so it waits until the snapshot is closed.
      const invoicePdfs = files && pdfPlan && renderContext && await renderInvoicePdfs({ db: this.knex, tenant: this.tenant, plan: pdfPlan, rows, files, signals,
        context: renderContext, streamedBytes: audit ? (await stat(audit.entries.path)).size : 0 });
      return await write({ rows, attachments: files?.attachments ?? [], streamed: audit ? [audit.entries] : [], invoicePdfs, window: { startedAt, completedAt } });
    } finally {
      await audit?.dispose();
      await files?.dispose();
    }
  }

  private async exportSnapshot(db: ReturnType<typeof tenantDb>, namespace: string, signals?: WorkspaceExportSignals, includeBilling = false): Promise<AmpPackageRows> {
    // Read one entity at a time. Each extractor pages within the same snapshot,
    // so cancellation and progress do not wait for all core tables to load.
    let completedRows = 0;
    const extract = async <T>(reader: (signals: WorkspaceExportSignals) => Promise<T[]>): Promise<T[]> => {
      const records = await reader({
        ...signals,
        onProgress: update => signals?.onProgress?.({ ...update, rows: completedRows + (update.rows ?? 0) }),
      });
      completedRows += records.length;
      return records;
    };
    const organizations = await extract(progress => this.exportOrganizations(db, namespace, progress, includeBilling));
    const locations = await extract(progress => this.exportLocations(db, namespace, progress, includeBilling));
    const contacts = await extract(progress => this.exportContacts(db, namespace, progress, includeBilling));
    const tickets = await extract(progress => this.exportTickets(db, namespace, progress, includeBilling));
    const ticketComments = await extract(progress => this.exportTicketComments(db, namespace, progress, includeBilling));
    const assets = await extract(progress => this.exportAssets(db, namespace, progress, includeBilling));

    // Children whose parent rows were filtered (e.g. a comment on a ticket
    // outside the export) would break package referential integrity; drop
    // them explicitly rather than emit an invalid package.
    const ticketIds = new Set(tickets.map((ticket) => ticket.package_record_id));
    const contactIds = new Set(contacts.map((contact) => contact.package_record_id));
    const organizationIds = new Set(organizations.map((org) => org.package_record_id));
    const locationIds = new Set(locations.map((location) => location.package_record_id));
    // Tenant-local internal notes belong to this workspace. MSP-private stores are never queried.
    const customerComments = ticketComments;

    const rows: AmpPackageRows = {
      organizations,
      locations: locations.filter((location) =>
        organizationIds.has(location.organization_package_record_id)
      ),
      contacts: contacts.map((contact) => ({
        ...contact,
        organization_package_record_id:
          contact.organization_package_record_id &&
          organizationIds.has(contact.organization_package_record_id)
            ? contact.organization_package_record_id
            : null,
      })),
      tickets: tickets.map((ticket) => ({
        ...ticket,
        organization_package_record_id:
          ticket.organization_package_record_id &&
          organizationIds.has(ticket.organization_package_record_id)
            ? ticket.organization_package_record_id
            : null,
        requester_package_record_id:
          ticket.requester_package_record_id && contactIds.has(ticket.requester_package_record_id)
            ? ticket.requester_package_record_id
            : null,
        location_package_record_id:
          ticket.location_package_record_id && locationIds.has(ticket.location_package_record_id)
            ? ticket.location_package_record_id
            : null,
      })),
      ticket_comments: customerComments
        .filter((comment) => ticketIds.has(comment.ticket_package_record_id))
        .map((comment) => ({
          ...comment,
          author_package_record_id:
            comment.author_package_record_id && contactIds.has(comment.author_package_record_id)
              ? comment.author_package_record_id
              : null,
        })),
      assets: assets.map((asset) => ({
        ...asset,
        organization_package_record_id:
          asset.organization_package_record_id &&
          organizationIds.has(asset.organization_package_record_id)
            ? asset.organization_package_record_id
            : null,
        location_package_record_id:
          asset.location_package_record_id && locationIds.has(asset.location_package_record_id)
            ? asset.location_package_record_id
            : null,
      })),
      exclusions: [
        { package_record_id: 'credential-vault-excluded', reason: 'secret', detail: 'Credential vault material and connection secrets are never exported.' },
        // A tenant's own export carries them.
        ...(includeBilling ? [] : [{ package_record_id: 'commercial-catalog-excluded', reason: 'commercial' as const, detail: 'Products and vendor price lists are not part of workspace export.' }]),
        { package_record_id: 'provider-state-excluded', reason: 'secret', detail: 'Provider credentials, bindings, attendance and provider-only recordings are excluded. Connections must be reauthorized in the target.' },
        { package_record_id: 'msp-private-stores-excluded', reason: 'msp_private', detail: 'MSP-owned private conversation stores, authorizations and cross-tenant provider state are excluded.' },
      ],
    };

    return rows;
  }

  private async writePackage({ rows, attachments, streamed, window: snapshot }: AmpExportSnapshot, signal?: AbortSignal): Promise<AmpExportResult> {
    const directory = createAmpTemporaryDirectory('package');
    const dispose = () => rm(directory, { recursive: true, force: true });
    let staged: AmpStagedPackage | undefined;
    try {
      const packagePath = join(directory, 'export.amp');
      staged = await stageRows(packagePath, rows, streamed, {
        format_version: packageFormatVersion(rows),
        package_id: randomUUID(),
        created_at: new Date().toISOString(),
        producer_name: 'alga-export',
        producer_version: '1.0.0',
        source_system: 'alga-psa',
        source_instance_id: this.tenant,
        export_started_at: snapshot.startedAt,
        export_completed_at: snapshot.completedAt,
      }, signal);
      // Hashing, compressing and validating a package block whichever thread
      // does them for minutes, so a thread of their own does.
      const { validation } = await runConversionTask({ kind: 'seal', staged, attachments, outputPath: packagePath }, { signal });
      if (!validation?.valid || !validation.manifest) {
        const summary = (validation?.diagnostics ?? [])
          .slice(0, 5)
          .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`)
          .join(' | ');
        throw new Error(`Alga export produced a non-conforming package: ${summary}`);
      }

      const rowCounts = snapshotRowCounts({ rows, streamed });
      return { path: packagePath, size: (await stat(packagePath)).size, manifest: validation.manifest, rowCounts, dispose };
    } catch (error) {
      await dispose();
      throw error;
    } finally {
      if (staged) await rm(staged.directory, { recursive: true, force: true });
    }
  }

  /** Keyset pages keep native query results bounded, including the one-row
   * overflow probe. Only mapped records accumulate, under the writer budget.
   * The caller supplies a tenant-scoped query ordered by its unique key. */
  private async readCoreRows<T>(
    query: Knex.QueryBuilder,
    key: string,
    entity: string,
    map: (row: any) => T | null,
    signals?: WorkspaceExportSignals
  ): Promise<T[]> {
    const records: T[] = [];
    let read = 0;
    let cursor: string | undefined;
    const keyColumn = key.split('.').at(-1)!;
    await signals?.assertNotCancelled?.();
    await signals?.onProgress?.({ entity, rows: 0 });
    for (;;) {
      await signals?.assertNotCancelled?.();
      const pageSize = Math.min(1000, WORKSPACE_EXPORT_ROWS_PER_ENTITY - read + 1);
      const pageQuery = query.clone().limit(pageSize);
      if (cursor !== undefined) pageQuery.where(key, '>', cursor);
      const page = await pageQuery;
      await signals?.assertNotCancelled?.();
      read += page.length;
      if (read > WORKSPACE_EXPORT_ROWS_PER_ENTITY) {
        throw new WorkspaceExportLimitError('rowsPerEntity', entity, WORKSPACE_EXPORT_ROWS_PER_ENTITY);
      }
      for (const row of page) {
        const record = map(row);
        if (record !== null) records.push(record);
      }
      await signals?.onProgress?.({ entity, rows: records.length });
      if (page.length < pageSize) return records;
      cursor = String(page[page.length - 1][keyColumn]);
    }
  }

  private async exportOrganizations(
    db: ReturnType<typeof tenantDb>,
    namespace: string,
    signals?: WorkspaceExportSignals, includeBilling = false
  ): Promise<AmpOrganizationRecord[]> {
    const query = db
      .table('clients')
      .select('client_id', 'client_name', 'url', 'properties', 'created_at', 'updated_at', ...(includeBilling ? [...clientBillingFields, 'billing_contact_id', 'invoice_template_id', ...detailColumns('organizations')] : []))
      .orderBy('client_id');
    return this.readCoreRows(query, 'client_id', 'organizations', (row) => ({
      package_record_id: `org-${row.client_id}`,
      source_record_id: row.client_id,
      external_identifier_namespace: namespace,
      // The nominated billing contact travels as a package identity: a native
      // UUID would name another installation's row. Invoice delivery reads it
      // ahead of the client's billing email.
      ...(includeBilling ? { extension_json: JSON.stringify({ billing: {
        ...Object.fromEntries(clientBillingFields.map(key => [key, key === 'credit_limit' && row[key] != null ? Number(row[key]) : row[key]])),
        billing_contact_package_record_id: row.billing_contact_id ? `contact-${row.billing_contact_id}` : null,
        // The layout this client's invoices use. A built-in one is named by its code further on (`nameChosenLayouts`).
        invoice_layout_package_record_id: row.invoice_template_id ? workspaceId('invoice_layouts', row.invoice_template_id) : null,
        standard_invoice_layout_code: null,
      } }) } : {}),
      name: row.client_name,
      website: row.url || null,
      ...(includeBilling ? coreDetails('organizations', row) : {}),
      phone: (row.properties as { phone?: string } | null)?.phone ?? null,
      created_at: toRfc3339(row.created_at) ?? toRfc3339(new Date())!,
      updated_at: toRfc3339(row.updated_at),
    }), signals);
  }

  private async exportLocations(
    db: ReturnType<typeof tenantDb>,
    namespace: string,
    signals?: WorkspaceExportSignals, includeBilling = false
  ): Promise<AmpLocationRecord[]> {
    const query = db
      .table('client_locations')
      .select(
        'location_id',
        'client_id',
        'location_name',
        ...(includeBilling ? ['region_code', 'default_billing_profile_id', ...locationBillingFields, ...detailColumns('locations')] : []),
        'address_line1',
        'address_line2',
        'city',
        'state_province',
        'postal_code',
        'country_code',
        'phone',
        'created_at',
        'updated_at'
      )
      .orderBy('location_id');
    return this.readCoreRows(query, 'location_id', 'locations', (row) => ({
      package_record_id: `loc-${row.location_id}`,
      source_record_id: row.location_id,
      external_identifier_namespace: namespace,
      organization_package_record_id: `org-${row.client_id}`,
      // Which address is the billing one, which is the default and whether it
      // is still in use decide where an invoice is sent and what it shows.
      ...(includeBilling ? { extension_json: JSON.stringify({ region_code: row.region_code,
        ...Object.fromEntries(locationBillingFields.map(key => [key, row[key] ?? null])), ...billingProfileExtension(row.default_billing_profile_id) }) } : {}),
      ...(includeBilling ? coreDetails('locations', row) : {}),
      name: row.location_name || 'Location',
      address_line1: row.address_line1 || null,
      address_line2: row.address_line2 || null,
      city: row.city || null,
      region: row.state_province || null,
      postal_code: row.postal_code || null,
      country_code: normalizeCountryCode(row.country_code),
      phone: row.phone || null,
      created_at: toRfc3339(row.created_at),
      updated_at: toRfc3339(row.updated_at),
    }), signals);
  }

  private async exportContacts(
    db: ReturnType<typeof tenantDb>,
    namespace: string,
    signals?: WorkspaceExportSignals, includeBilling = false
  ): Promise<AmpContactRecord[]> {
    const query = db
      .table('contacts')
      .select('contact_name_id', 'full_name', 'email', 'role', 'client_id', 'created_at', 'updated_at', ...(includeBilling ? ['is_inactive', ...detailColumns('contacts')] : []))
      .orderBy('contact_name_id');
    return this.readCoreRows(query, 'contact_name_id', 'contacts', (row) => {
      const nameParts = String(row.full_name ?? '').trim().split(/\s+/);
      const firstName = nameParts.slice(0, -1).join(' ') || nameParts[0] || null;
      const lastName = nameParts.length > 1 ? nameParts[nameParts.length - 1] : null;
      return {
        package_record_id: `contact-${row.contact_name_id}`,
        source_record_id: row.contact_name_id,
        external_identifier_namespace: namespace,
        organization_package_record_id: row.client_id ? `org-${row.client_id}` : null,
        ...(includeBilling ? { extension_json: JSON.stringify({ is_inactive: row.is_inactive }), ...coreDetails('contacts', row) } : {}),
        first_name: firstName,
        last_name: lastName,
        email: row.email || null,
        title: row.role || null,
        created_at: toRfc3339(row.created_at),
        updated_at: toRfc3339(row.updated_at),
      };
    }, signals);
  }

  private async exportTickets(
    db: ReturnType<typeof tenantDb>,
    namespace: string,
    signals?: WorkspaceExportSignals, includeBilling = false
  ): Promise<AmpTicketRecord[]> {
    const query = db
      .table('tickets as t')
      .leftJoin('statuses as s', function join() {
        this.on('s.tenant', 't.tenant').andOn('s.status_id', 't.status_id');
      })
      .leftJoin('priorities as p', function join() {
        this.on('p.tenant', 't.tenant').andOn('p.priority_id', 't.priority_id');
      })
      .leftJoin('categories as c', function join() {
        this.on('c.tenant', 't.tenant').andOn('c.category_id', 't.category_id');
      })
      .leftJoin('clients as cl', function join() {
        this.on('cl.tenant', 't.tenant').andOn('cl.client_id', 't.client_id');
      })
      .select(
        't.ticket_id',
        't.ticket_number',
        't.board_id', 't.status_id', 't.priority_id', 't.category_id', 't.assigned_to', 't.attributes',
        't.title',
        't.client_id',
        't.contact_name_id',
        't.location_id',
        ...(includeBilling ? ['t.billing_profile_id', ...detailColumns('tickets').map(column => `t.${column}`)] : []),
        this.knex.raw('??::text AS ??', ['t.entered_at', 'entered_at']),
        this.knex.raw('??::text AS ??', ['t.updated_at', 'updated_at']),
        this.knex.raw('??::text AS ??', ['t.closed_at', 'closed_at']),
        's.name as status_name',
        'p.priority_name',
        'c.category_name'
      )
      .orderBy('t.ticket_id');
    return this.readCoreRows(query, 't.ticket_id', 'tickets', (row) => ({
      package_record_id: `ticket-${row.ticket_id}`,
      ...(includeBilling && row.billing_profile_id ? { extension_json: JSON.stringify(billingProfileExtension(row.billing_profile_id)) } : {}),
      ...(includeBilling ? coreDetails('tickets', row) : {}),
      source_record_id: row.ticket_id,
      external_identifier_namespace: namespace,
      organization_package_record_id: row.client_id ? `org-${row.client_id}` : null,
      requester_package_record_id: row.contact_name_id ? `contact-${row.contact_name_id}` : null,
      location_package_record_id: row.location_id ? `loc-${row.location_id}` : null,
      title: row.title,
      description: typeof row.attributes?.description === 'string' ? row.attributes.description : row.attributes?.description == null ? null : JSON.stringify(row.attributes.description),
      board_package_record_id: row.board_id ? `work_boards:${row.board_id}` : null,
      status_package_record_id: row.status_id ? `work_statuses:${row.status_id}` : null,
      priority_package_record_id: row.priority_id ? `work_priorities:${row.priority_id}` : null,
      category_package_record_id: row.category_id ? `work_categories:${row.category_id}` : null,
      assignee_package_record_id: row.assigned_to ? `people:${row.assigned_to}` : null,
      status_name: row.status_name || null,
      priority_name: row.priority_name || null,
      category_name: row.category_name || null,
      // Round-trip fidelity: this workspace's own ticket number is the "source
      // number" from the importing tenant's point of view.
      source_ticket_number: row.ticket_number || null,
      closed_at: toRfc3339(row.closed_at),
      created_at: toRfc3339(row.entered_at),
      updated_at: toRfc3339(row.updated_at),
    }), signals);
  }

  private async exportTicketComments(
    db: ReturnType<typeof tenantDb>,
    namespace: string,
    signals?: WorkspaceExportSignals, includeBilling = false
  ): Promise<AmpTicketCommentRecord[]> {
    const query = db
      .table('comments')
      .select('comment_id', 'ticket_id', 'note', 'is_internal', 'contact_id', 'thread_id', 'user_id', 'parent_comment_id', 'actor_reference_id', 'actor_display_name', 'actor_organization_name', 'publish_state', ...(includeBilling ? detailColumns('ticket_comments') : []),
        // Read text before pg can round microseconds through JavaScript Date.
        ...['scheduled_publish_at', 'published_at', 'created_at', 'updated_at'].map(
          column => this.knex.raw('??::text AS ??', [column, column])
        ))
      .whereNull('deleted_at')
      .whereNotNull('note')
      // AMP carries no conversation: a named comment would arrive in the ticket's main stream.
      .whereRaw('?', [mainStreamCommentSql(this.knex, 'comments')])
      .orderBy('comment_id');
    return this.readCoreRows(query, 'comment_id', 'ticket_comments', (row) => String(row.note ?? '').trim().length === 0 ? null : ({
        package_record_id: `comment-${row.comment_id}`,
        ...(includeBilling ? coreDetails('ticket_comments', row) : {}),
        source_record_id: row.comment_id,
        external_identifier_namespace: namespace,
        ticket_package_record_id: `ticket-${row.ticket_id}`,
        author_package_record_id: row.contact_id ? `contact-${row.contact_id}` : null,
        body: row.note,
        author_historical_package_record_id: row.actor_reference_id ? `historical_people:${row.actor_reference_id}` : null,
        author_name: row.actor_display_name ?? null,
        author_organization: row.actor_organization_name ?? null,
        publication_state: row.publish_state === 'canceled' ? 'cancelled' : row.publish_state ?? 'published',
        scheduled_at: toRfc3339(row.scheduled_publish_at),
        published_at: toRfc3339(row.published_at),
        thread_package_record_id: row.thread_id ? `conversation_threads:${row.thread_id}` : null,
        author_person_package_record_id: row.user_id ? `people:${row.user_id}` : null,
        parent_package_record_id: row.parent_comment_id ? `comment-${row.parent_comment_id}` : null,
        is_internal: row.is_internal ? 1 : 0,
        created_at: toRfc3339(row.created_at),
        updated_at: toRfc3339(row.updated_at),
      }), signals);
  }

  private async exportAssets(
    db: ReturnType<typeof tenantDb>,
    namespace: string,
    signals?: WorkspaceExportSignals, includeBilling = false
  ): Promise<AmpAssetRecord[]> {
    const query = db
      .table('assets')
      .select(
        'asset_id',
        'asset_tag',
        'warranty_end_date',
        'notes_document_id',
        'name',
        'asset_type',
        'serial_number',
        'client_id',
        'location_id',
        'status',
        'contact_name_id',
        'manufacturer',
        'model',
        'purchase_date',
        'attributes',
        'created_at',
        'updated_at',
        ...(includeBilling ? ['billing_profile_id', ...Object.keys(assetOriginFields), ...detailColumns('assets')] : [])
      )
      .orderBy('asset_id');
    return this.readCoreRows(query, 'asset_id', 'assets', (row) => {
      // Pre-20261009 rows kept make/model in attributes; the columns win.
      const attributes = (row.attributes ?? {}) as { manufacturer?: string; model?: string };
      return {
        package_record_id: `asset-${row.asset_id}`,
        ...(includeBilling ? { ...assetExtension(row), ...coreDetails('assets', row) } : {}),
        source_record_id: row.asset_id,
        external_identifier_namespace: namespace,
        organization_package_record_id: row.client_id ? `org-${row.client_id}` : null,
        location_package_record_id: row.location_id ? `loc-${row.location_id}` : null,
        name: row.name,
        asset_type_name: row.asset_type || null,
        tag: row.asset_tag ?? null,
        asset_tag: row.asset_tag ?? null,
        warranty_ends_on: toDateOnly(row.warranty_end_date),
        notes_document_package_record_id: row.notes_document_id ? `documents:${row.notes_document_id}` : null,
        assignee_package_record_id: row.contact_name_id ? `contact-${row.contact_name_id}` : null,
        serial_number: row.serial_number || null,
        manufacturer: row.manufacturer ?? attributes.manufacturer ?? null,
        model: row.model ?? attributes.model ?? null,
        status: row.status || null,
        assignee_external_identifier: row.contact_name_id ? `contact-${row.contact_name_id}` : null,
        purchase_date: toDateOnly(row.purchase_date),
        created_at: toRfc3339(row.created_at),
        updated_at: toRfc3339(row.updated_at),
      };
    }, signals);
  }
}

/** The fields 2.10 added to core records. Only a tenant's own export reads them. */
const detailColumns = (entity: AmpCoreDetailEntity): string[] => Object.values(CORE_DETAIL_MAPPING[entity].columns);
/** The one core detail column that is a SQL date; every other moment is an instant. */
const coreDetails = (entity: AmpCoreDetailEntity, row: Record<string, unknown>): Record<string, string | number | null> => {
  const fields = workspaceFields(entity);
  return Object.fromEntries(Object.entries(CORE_DETAIL_MAPPING[entity].columns).map(([column, native]) =>
    [column, exportedValue(fields[column], row[native], fields[column].kind === 'date' ? 'date' : undefined, `${entity}.${column}`)]));
};

/** Where a record's work is billed, read back by `billingProfileReference`. */
const billingProfileExtension = (profileId: unknown) => ({ billing_profile_package_record_id: profileId ? workspaceId('billing_profiles', profileId) : null });

/** Where an asset came from: its vendor, the product it is one of and its stock unit. Read back by `assetOrigin`. */
function assetExtension(row: Record<string, unknown>): { extension_json?: string } {
  const extension = {
    ...(row.billing_profile_id ? billingProfileExtension(row.billing_profile_id) : {}),
    ...Object.fromEntries(Object.entries(assetOriginFields).filter(([column]) => row[column])
      .map(([column, { field, target }]) => [field, workspaceId(target, row[column])])),
  };
  return Object.keys(extension).length ? { extension_json: JSON.stringify(extension) } : {};
}

/** How many records of each type a snapshot holds, wherever it holds them. */
export const snapshotRowCounts = ({ rows, streamed }: Pick<AmpExportSnapshot, 'rows' | 'streamed'>): Record<string, number> => Object.fromEntries([
  ...Object.entries(rows).map(([table, tableRows]) => [table, tableRows?.length ?? 0]),
  ...streamed.map(entity => [entity.table, entity.count]),
]);

const STAGED_ROWS_PER_TURN = 500;

/** Write the rows in short transactions, so the host keeps answering between them. */
async function stageRows(path: string, rows: AmpPackageRows, streamed: readonly AmpStreamedEntity[], manifest: AmpManifestInput, signal?: AbortSignal): Promise<AmpStagedPackage> {
  const builder = new AmpPackageBuilder(path).begin(manifest);
  try {
    for (const [table, values] of Object.entries(rows)) {
      const records = (values ?? []) as readonly Record<string, unknown>[];
      for (let offset = 0; offset < records.length; offset += STAGED_ROWS_PER_TURN) {
        signal?.throwIfAborted();
        builder.appendRows(table as AmpTable, records.slice(offset, offset + STAGED_ROWS_PER_TURN));
        await setImmediate();
      }
    }
    for (const entity of streamed) for await (const records of streamedBatches(entity, STAGED_ROWS_PER_TURN)) {
      signal?.throwIfAborted();
      builder.appendRows(entity.table, records);
      await setImmediate();
    }
    return builder.detach();
  } finally {
    builder.abort();
  }
}

/**
 * Producer obligation: emitted values respect the AMP limits. Live data can
 * exceed them (a pasted log in a ticket title), so such a value is cut at its
 * own field's limit — authored content has the larger one — and said so twice:
 * a diagnostic names each record inside the package, and an exclusion puts the
 * count on the Exports screen. JSON is left whole; cutting it would corrupt it.
 */
function shortenOversizedText(rows: AmpPackageRows, exclude: WorkspaceExclude): void {
  const diagnostics: AmpPackageDiagnosticRecord[] = [];
  for (const table of AMP_ENTITY_TABLES) {
    const content = ampContentFields(table);
    const fields = workspaceFields(table);
    const shortened = new Map<string, number>();
    for (const row of (rows[table] ?? []) as readonly Record<string, unknown>[]) {
      for (const [field, value] of Object.entries(row)) {
        if (typeof value !== 'string' || value.length * 3 <= AMP_LIMITS.textBytes) continue;
        if (field.endsWith('_json') || fields[field]?.kind === 'json') continue;
        const limit = content.has(field) ? AMP_LIMITS.contentBytes : AMP_LIMITS.textBytes;
        if (Buffer.byteLength(value, 'utf8') <= limit) continue;
        row[field] = truncateUtf8(value, limit);
        shortened.set(field, (shortened.get(field) ?? 0) + 1);
        diagnostics.push({
          package_record_id: `truncation-${diagnostics.length + 1}`,
          severity: 'warning',
          code: 'TEXT_TRUNCATED',
          message: `Field "${field}" exceeded the ${limit}-byte text limit and was truncated.`,
          entity_type: table,
          entity_package_record_id: String(row.package_record_id ?? ''),
        });
      }
    }
    if (shortened.size) {
      const count = [...shortened.values()].reduce((total, values) => total + values, 0), names = [...shortened.keys()].join(',');
      exclude('deferred', `${count} ${table} value(s) (${names}) were longer than the format allows and were shortened.`,
        { code: 'TEXT_SHORTENED', entity: table, count, fields: names });
    }
  }
  if (diagnostics.length > 0) {
    rows.package_diagnostics = [...(rows.package_diagnostics ?? []), ...diagnostics];
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) {
    return value;
  }
  // toString on a sliced buffer never emits a broken code point; it replaces
  // a trailing partial sequence, which we then trim away.
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
}

function toRfc3339(value: unknown): string | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return historicalTimestamp(String(value));
}

function toDateOnly(value: unknown): string | null {
  const timestamp = toRfc3339(value);
  return timestamp ? timestamp.slice(0, 10) : null;
}

function normalizeCountryCode(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(trimmed) ? trimmed : null;
}
