import { reconcileMigrationRunnerFailure } from './migrationRunnerRecovery';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AMP_LIMITS } from '@alga-psa/migration-spec';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
// Reserves the seat role's identity here, so preflight refuses a role the apply would.
import '@alga-psa/co-managed/seatRole';
import { assertWorkspaceBillingSupported, supportsFullTransfer } from '@alga-psa/jobs/lib/migrations/workspaceBillingSupport';
import { createAmpTemporaryDirectory, validateAmpPackage } from '@alga-psa/migration-sdk';
import { MigrationStager } from '@alga-psa/jobs/lib/migrations/MigrationStager';
import { MigrationDomainApplier } from '@alga-psa/jobs/lib/migrations/apply/MigrationDomainApplier';
import { reconcileTransfer } from '@alga-psa/jobs/lib/migrations/apply/reconcileTransfer';
import { ApplierContext } from '@alga-psa/jobs/lib/migrations/apply/context';
import { MigrationLedger } from '@alga-psa/jobs/lib/migrations/apply/MigrationLedger';
import { MigrationPlanner } from '@alga-psa/jobs/lib/migrations/apply/MigrationPlanner';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { migrationTargetPolicies, type MigrationJobConfiguration, type MigrationTargetPolicies } from '@alga-psa/jobs/lib/migrations/types';

export const WORKSPACE_TARGET_POLICIES: MigrationTargetPolicies = Object.freeze({
  createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true,
});

/** Hash a package by streaming: a workspace package is never held in memory. */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), async (source) => { for await (const chunk of source) hash.update(chunk); });
  return hash.digest('hex');
}

/** Installation-only admission to the normal AMP staging/ledger/applier pipeline. No archive
 * decoder, restore receipts, source-user login, subscription or provider activation exists here. */
interface WorkspaceInput {
  packagePath: string;
  targetTenant: string;
  name: string;
  email: string;
  transfer?: boolean;
  expectedDigest?: string;
  /** The operator has read the preflight's `notCarried` list and goes ahead without those records. */
  acceptNotCarried?: boolean;
}

export class AmpWorkspaceImportService {
  constructor(private readonly knex: Knex) {}

  async requireOwner() {
    const authority = await this.knex.raw(`SELECT r.rolsuper OR pg_has_role(current_user, d.datdba, 'MEMBER') AS allowed
      FROM pg_roles r CROSS JOIN pg_database d WHERE r.rolname=current_user AND d.datname=current_database()`);
    if (authority.rows.length !== 1 || authority.rows[0].allowed !== true) throw new Error('AMP workspace import requires installation database-owner authority');
  }

  async importPackage(input: WorkspaceInput) {
    // Installation authority, not product edition or co-management, admits a
    // fresh destination. The browser upload path cannot grant this authority.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.targetTenant) || !input.name.trim() || !input.email.trim()) throw new Error('Fresh target UUID, name and email are required');
    await this.requireOwner();
    const directory = createAmpTemporaryDirectory('package'), path = join(directory, 'input.amp');
    try {
      let size = 0;
      await pipeline(createReadStream(input.packagePath), new Transform({ transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > AMP_LIMITS.packageBytes) return callback(new Error('AMP package limit exceeded'));
        callback(null, chunk);
      } }), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      return await this.importImmutablePackage({ ...input, packagePath: path });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async importImmutablePackage(input: WorkspaceInput) {
    const validation = validateAmpPackage(input.packagePath);
    if (!validation.valid || !validation.manifest) throw new Error(`AMP package rejected: ${validation.diagnostics.map(item => item.code).join(', ')}`);
    // Refuse before creating even the suspended target. A carried billing row
    // cannot become a successful tenant restore merely because apply skipped it.
    const report = input.transfer ? await preflightWorkspaceTransfer(this.knex, input.packagePath, input.targetTenant) : undefined;
    if (report && report.state !== 'ready') throw new Error(report.issues.map(i => i.code + ' ' + i.message + ' ' + i.recovery).join('\n'));
    if (report?.notCarried.length && !input.acceptNotCarried) {
      throw new Error(`TRANSFER_NOT_CARRIED This package leaves business data at the source. Review the list, then repeat with --accept-not-carried.\n${report.notCarried.join('\n')}`);
    }
    if (!report) assertWorkspaceBillingSupported(validation.rowCounts);
    if (validation.manifest.source_instance_id?.toLowerCase() === input.targetTenant.toLowerCase()) throw new Error('Source and target tenants must differ');
    const sha256 = report?.package.sha256 ?? await sha256OfFile(input.packagePath);
    if ((input.transfer || input.expectedDigest) && sha256 !== input.expectedDigest) throw new Error('Package digest differs from the reviewed upload');
    const transfer = report ? { target: input.targetTenant, digest: sha256, packageId: validation.manifest.package_id,
      counts: report.stagedCounts, notCarried: report.notCarried } : undefined;
    // A dedicated session lock spans creation, staging and resumable application. Other destinations
    // remain independent; a second request cannot import a different package into this target.
    const connection = await this.knex.client.acquireConnection();
    const lock = `amp-workspace:${input.targetTenant.toLowerCase()}`;
    let admittedJobId: string | undefined;
    try {
      await this.knex.raw('SELECT pg_advisory_lock(hashtextextended(?, 0))', [lock]).connection(connection);
      if (report?.destination.resumeJobId) {
        // A killed dispatcher may never record a runner ID. Race the
        // worker claim atomically. Its queued_at fence rejects late delivery.
        await tenantDb(this.knex, input.targetTenant).table('migration_jobs').where({
          migration_job_id: report.destination.resumeJobId, created_target: true,
          package_sha256: sha256, state: 'queued',
        }).whereNull('job_id').where('queued_at', '<', this.knex.raw("now() - interval '5 minutes'"))
          .update({ state: 'ready', queued_at: null, updated_at: this.knex.fn.now() });
        await reconcileMigrationRunnerFailure(this.knex, input.targetTenant, report.destination.resumeJobId);
      }
      const job = await this.knex.transaction(async trx => {
        const own = tenantDb(trx, input.targetTenant);
        const exists = await own.table('tenants').first();
        if (exists) {
          const previous = await own.table('migration_jobs').where({ package_sha256: sha256 }).first();
          if (!previous || !migrationTargetPolicies(previous)) throw new Error('Target tenant already exists and is not this AMP import');
          if (Boolean(migrationTargetPolicies(previous)?.transfer) !== Boolean(transfer) || !exists.suspended_at ||
              exists.suspended_reason !== 'amp_workspace_review') throw new Error('Target is not a suspended import of this kind');
          return previous;
        }
        await own.table('tenants').insert({ tenant: input.targetTenant, client_name: input.name, email: input.email, product_code: 'psa', suspended_at: trx.fn.now(), suspended_reason: 'amp_workspace_review' });
        const actor = randomUUID(), board = randomUUID(), client = randomUUID();
        await own.table('users').insert({ tenant: input.targetTenant, user_id: actor, username: `amp-import-${actor}`, email: `amp-import-${actor}@invalid`, hashed_password: randomBytes(64).toString('hex'), is_inactive: true, user_type: 'internal' });
        if (!transfer) await own.table('clients').insert({ tenant: input.targetTenant, client_id: client, client_name: input.name });
        await own.table('boards').insert({ tenant: input.targetTenant, board_id: board, board_name: 'Imported workspace', is_default: true });
        const configuration: MigrationJobConfiguration = {
          defaultClientId: transfer ? null : client,
          tickets: { boardId: board, statusMapping: {}, priorityMapping: {}, defaultRequesterClientId: client },
        };
        const [created] = await own.table('migration_jobs').insert({ tenant: input.targetTenant, migration_job_id: randomUUID(), owner_user_id: actor,
          source_file_name: 'workspace.amp', package_sha256: sha256, created_target: true, target_policies: JSON.stringify({ ...WORKSPACE_TARGET_POLICIES, transfer }), configuration: JSON.stringify(configuration), state: 'uploaded' }).returning('*');
        return created;
      });
      if (transfer && ['ready', 'queued', 'applying'].includes(job.state)) {
        return { targetTenant: input.targetTenant, migrationJobId: job.migration_job_id, state: job.state, resumed: true };
      }
      admittedJobId = job.migration_job_id;
      if (job.state === 'completed') return { targetTenant: input.targetTenant, migrationJobId: job.migration_job_id, state: 'completed', resumed: true };
      const staged = await new MigrationStager(this.knex, input.targetTenant).stage(job.migration_job_id, input.packagePath);
      if (staged.rejected) throw new Error('AMP staging rejected the package');
      await this.configureTicketReferences(input.targetTenant, job.migration_job_id);
      if (transfer) {
        const plan = await new MigrationPlanner(this.knex, input.targetTenant).preflight(job.migration_job_id);
        if (plan.state !== 'ready') throw new Error(JSON.stringify(plan.issues));
        return { targetTenant: input.targetTenant, migrationJobId: job.migration_job_id, state: 'ready', plan: plan.plan };
      }
      await tenantDb(this.knex, input.targetTenant).table('migration_jobs').where({ migration_job_id: job.migration_job_id }).update({ state: 'applying', error: null });
      const applied = await new MigrationDomainApplier(this.knex, input.targetTenant).applyJob(job.migration_job_id, job.owner_user_id);
      const state = applied.failed || applied.cancelled ? 'failed' : 'completed';
      await tenantDb(this.knex, input.targetTenant).table('migration_jobs').where({ migration_job_id: job.migration_job_id }).update({ state, completed_at: this.knex.fn.now(), updated_at: this.knex.fn.now() });
      return { targetTenant: input.targetTenant, migrationJobId: job.migration_job_id, state, ...applied };
    } catch (error) {
      if (admittedJobId) await tenantDb(this.knex, input.targetTenant).table('migration_jobs').where({ migration_job_id: admittedJobId }).update({ state: 'failed', error: (error as Error).message, updated_at: this.knex.fn.now() });
      throw error;
    } finally {
      try { await this.knex.raw('SELECT pg_advisory_unlock(hashtextextended(?, 0))', [lock]).connection(connection); }
      finally { await this.knex.client.releaseConnection(connection); }
    }
  }

  /** A dispatch reservation can be claimed only by the worker for this attempt. */
  async dispatch(tenant: string, jobId: string, digest: string, schedule: (payload: {
    tenantId: string; migrationJobId: string; migrationQueuedAt: string; userId: string;
  }) => Promise<string>) {
    await this.requireOwner();
    const own = tenantDb(this.knex, tenant);
    const key = { migration_job_id: jobId, created_target: true, package_sha256: digest };
    const job = await own.table('migration_jobs').where(key).first();
    if (!job || migrationTargetPolicies(job)?.transfer?.target !== tenant) throw new Error('Unknown transfer admission');
    const queuedAt = new Date().toISOString();
    const claimed = await own.table('migration_jobs').where({ ...key, state: 'ready' }).update({
      state: 'queued', queued_at: queuedAt, job_id: null, completed_at: null, cancel_requested_at: null, updated_at: this.knex.fn.now(),
    });
    if (!claimed) throw new Error('Transfer is no longer ready');
    const pending = () => own.table('migration_jobs').where({ ...key, state: 'queued', queued_at: queuedAt }).whereNull('job_id');
    try {
      const runnerId = await schedule({ tenantId: tenant, migrationJobId: jobId, migrationQueuedAt: queuedAt, userId: job.owner_user_id });
      if (!runnerId) throw new Error('Missing migration runner ID');
      await pending().update({ job_id: runnerId });
      return runnerId;
    } catch (error) {
      await pending().update({ state: 'failed', error: (error as Error).message });
      throw error;
    }
  }

  /** Deliberately separate from apply. No source identity or connection is enabled. */
  async activate(tenant: string, jobId: string, digest: string) {
    await this.requireOwner();
    return this.knex.transaction(async trx => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`amp-workspace:${tenant.toLowerCase()}`]);
      const own = tenantDb(trx, tenant);
      const target = await own.table('tenants').where({ suspended_reason: 'amp_workspace_review' }).whereNotNull('suspended_at').forUpdate().first();
      const job = await own.table('migration_jobs').where({ migration_job_id: jobId, state: 'completed', package_sha256: digest }).forUpdate().first();
      const policies = job && migrationTargetPolicies(job);
      if (!target || !supportsFullTransfer(job?.manifest?.format_version) || !policies?.transfer || policies.transfer.target !== tenant || policies.transfer.digest !== digest ||
        policies.transfer.packageId !== job.package_id || !await own.table('migration_reports').where({ migration_job_id: jobId, report_type: 'transfer' }).first()) {
        throw new Error('Activation requires a completed, reconciled and suspended transfer for this digest');
      }
      if (await own.table('users').where({ is_inactive: false }).first() || await own.table('workflow_definitions').where({ is_paused: false }).first()) {
        throw new Error('Activation refused because an identity or workflow is already enabled');
      }
      const context = new ApplierContext(tenant, jobId, 0, job.owner_user_id, {}, new MigrationLedger(tenant), policies);
      const summary = await reconcileTransfer(trx, context);
      const assignments = own.table('migration_identity_mappings as m')
        .join('migration_staged_records as s', function () {
          this.on('s.tenant', 'm.tenant').andOn('s.migration_job_id', 'm.migration_job_id')
            .andOn('s.entity_type', 'm.entity_type').andOn('s.namespace', 'm.namespace').andOn('s.source_record_id', 'm.source_record_id');
        }).where({ 'm.migration_job_id': jobId, 'm.entity_type': 'client_contracts' })
        .whereRaw("s.payload->>'active' = '1'").select('m.target_entity_id');
      await own.table('client_contracts').whereIn('client_contract_id', assignments).update({ is_active: true });
      await own.table('tenants').update({ suspended_at: null, suspended_reason: null });
      await own.table('migration_reports').insert({ tenant, migration_job_id: jobId, report_type: 'activation',
        summary: JSON.stringify({ digest, authorizedBy: (await trx.raw('SELECT current_user AS actor')).rows[0].actor }) });
      return { state: 'activated', tenant, jobId, summary };
    }, { isolationLevel: 'serializable' });
  }

  private async configureTicketReferences(tenant: string, jobId: string) {
    await this.knex.transaction(async trx => {
      const own = tenantDb(trx, tenant);
      const job = await own.table('migration_jobs').where({ migration_job_id: jobId }).forUpdate().first();
      const configuration = typeof job.configuration === 'string' ? JSON.parse(job.configuration) : job.configuration;
      const tickets = await own.table('migration_staged_records').where({ migration_job_id: jobId, entity_type: 'tickets' }).select('payload');
      const payloads = tickets.map(row => (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown>);
      for (const [field, table, key, nameColumn, mapping, reference] of [
        ['status_name', 'statuses', 'status_id', 'name', 'statusMapping', 'status_package_record_id'],
        ['priority_name', 'priorities', 'priority_id', 'priority_name', 'priorityMapping', 'priority_package_record_id'],
      ]) {
        // Name-mapped placeholders are only a fallback for tickets without a packaged catalog reference;
        // a workspace package carries its own statuses/priorities, which the workspace appliers create.
        const names = new Set(payloads.filter(payload => payload[reference] == null).map(payload => String(payload[field] ?? '')).filter(Boolean));
        // Ticket statuses are unique per (board, order_number): each placeholder takes the next position.
        let position = table === 'statuses'
          ? Number((await own.table('statuses').where({ board_id: configuration.tickets.boardId, status_type: 'ticket' }).max('order_number as max').first())?.max ?? 0)
          : 0;
        for (const name of names) {
          if (configuration.tickets[mapping][name]) continue;
          const id = randomUUID();
          await own.table(table).insert({ tenant, [key]: id, [nameColumn]: name, ...(table === 'statuses' ? { status_type: 'ticket', item_type: 'ticket', order_number: ++position, board_id: configuration.tickets.boardId } : {}) });
          configuration.tickets[mapping][name] = id;
        }
      }
      await own.table('migration_jobs').where({ migration_job_id: jobId }).update({ configuration: JSON.stringify(configuration) });
    });
  }
}
