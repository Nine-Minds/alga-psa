import { createReadStream } from 'node:fs';
import { NextResponse } from 'next/server';
import { createTenantKnex } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import { validateSpreadsheetMapping, type SpreadsheetMappingProblem } from '@alga-psa/migration-connectors/spreadsheetMapping';
import { createSpreadsheetMigrationJob } from '@/lib/migrations/migrationJobCreation';
import { MAX_SPREADSHEET_MAPPING_HEADER_BYTES } from '@/lib/migrations/spreadsheetInspection';
import { withSpreadsheetUpload } from '@/lib/migrations/spreadsheetUpload';

export const runtime = 'nodejs';

const invalidMapping = (problems: SpreadsheetMappingProblem[]) =>
  NextResponse.json({ error: 'AMP_SPREADSHEET_MAPPING_INVALID', problems }, { status: 400 });

export async function POST(request: Request) {
  return withSpreadsheetUpload(request, async ({ path, name, size, mime, entityType, tenant, userId }) => {
    const header = request.headers.get('x-amp-column-mapping');
    let mapping: Record<string, string> | undefined;
    if (header !== null) {
      if (Buffer.byteLength(header) > MAX_SPREADSHEET_MAPPING_HEADER_BYTES) {
        return invalidMapping([{ code: 'mapping_too_large' }]);
      }
      try {
        const value: unknown = JSON.parse(decodeURIComponent(header));
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.values(value).some((target) => typeof target !== 'string')) {
          return invalidMapping([{ code: 'malformed_mapping' }]);
        }
        mapping = value as Record<string, string>;
      } catch {
        return invalidMapping([{ code: 'malformed_mapping' }]);
      }
    }

    const { inspectEntitySpreadsheet } = await import('@alga-psa/migration-connectors/csv');
    const inspection = await inspectEntitySpreadsheet(path, entityType);
    if (mapping) {
      const problems = validateSpreadsheetMapping(entityType, inspection.headers, mapping);
      if (problems.length) return invalidMapping(problems);
    } else if (!Object.keys(inspection.mapping).length) {
      return NextResponse.json({ error: 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS' }, { status: 400 });
    }

    const { knex } = await createTenantKnex(tenant);
    const job = await createSpreadsheetMigrationJob(knex, tenant, userId, {
      name, size, entityType, mapping,
      store: async () => {
        const stream = createReadStream(path);
        try {
          const file = await StorageService.uploadStream(tenant, stream, name, {
            size, mime_type: mime, origin: 'system-artifact', uploaded_by_id: userId,
            metadata: { alga_artifact: 'migration-source' },
          });
          return file.file_id;
        } finally {
          stream.destroy();
        }
      },
      discard: async (fileId) => { await StorageService.deleteSystemArtifact(tenant, fileId, userId); },
    });
    return NextResponse.json(job, { status: 201 });
  });
}
