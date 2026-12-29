import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NextResponse } from 'next/server';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import {
  csvReadFailure,
  logMigrationUploadFailure,
  migrationUploadErrorCode,
  spreadsheetParseFailure,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { isSpreadsheetEntityType, MAX_SPREADSHEET_INSPECT_BYTES } from '@/lib/migrations/spreadsheetInspection';

import { listMigrationMappingProfiles } from '@/lib/migrations/migrationActions';
import { findSavedSpreadsheetMapping, spreadsheetHeaderSignature } from '@/lib/migrations/spreadsheetMappingProfiles';

export const runtime = 'nodejs';

const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST /api/migrations/jobs/inspect — the columns of a spreadsheet, a few sample rows and the proposed mapping for the
 * record type its rows are, so that the user can correct the mapping before the import starts. Writes nothing: the file
 * lives in a temp directory for the duration of the request.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return refuse('IMPORT_EXPORT_PERMISSION_DENIED', 403);
  }
  const tenant = user.tenant;
  const entityType = request.headers.get('x-amp-entity-type');
  // Only the kind of file matters here; the job takes the name from the upload.
  const extension = /\.(csv|xlsx)$/i.exec(request.headers.get('x-amp-file-name') ?? '')?.[1].toLowerCase();
  if (!request.body || !extension || !isSpreadsheetEntityType(entityType)) return refuse('AMP_SPREADSHEET_INVALID');

  let directory: string | undefined;
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > MAX_SPREADSHEET_INSPECT_BYTES ? new Error('AMP_LIMIT_EXCEEDED') : null, chunk);
    },
  });
  try {
    directory = await mkdtemp(join(tmpdir(), 'amp-inspect-'));
    const inputPath = join(directory, `source.${extension}`);
    return await runWithTenant(tenant, async () => {
      await pipeline(Readable.fromWeb(request.body as never), meter, createWriteStream(inputPath, { mode: 0o600 }));
      const { inspectEntitySpreadsheet, SpreadsheetParseError } = await import('@alga-psa/migration-connectors/csv');
      const inspection = await inspectEntitySpreadsheet(inputPath, entityType).catch((error: unknown) => {
        const parsed = error instanceof SpreadsheetParseError && spreadsheetParseFailure(error);
        if (parsed) return parsed;
        throw error;
      });
      if ('error' in inspection) return NextResponse.json(inspection, { status: 400 });
      const { knex } = await createTenantKnex(tenant);
      const defaultCurrency = await resolveConfiguredTenantCurrency(knex, tenant);
      const profiles = await listMigrationMappingProfiles(entityType, spreadsheetHeaderSignature(inspection.headers), 'manage');
      const saved = findSavedSpreadsheetMapping(entityType, inspection.headers, inspection.mapping, profiles);
      return NextResponse.json({
        ...inspection,
        ...(saved ? { mapping: saved, inferredMapping: inspection.mapping, proposalSource: 'saved' } : {}),
        ...(defaultCurrency ? { defaultCurrency } : {}),
      });
    });
  } catch (error) {
    const unreadable = csvReadFailure(error);
    if (unreadable) return NextResponse.json(unreadable, { status: 400 });
    const code = migrationUploadErrorCode(error, 'AMP_SPREADSHEET_FAILED');
    if (code === 'AMP_SPREADSHEET_FAILED') logMigrationUploadFailure('/api/migrations/jobs/inspect', tenant, error);
    return refuse(code);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
      .catch((error) => logMigrationUploadFailure('/api/migrations/jobs/inspect', tenant, error));
  }
}
