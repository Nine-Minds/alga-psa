import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NextResponse } from 'next/server';
import { runWithTenant } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth';
import { getUploadPolicy } from '@alga-psa/storage/config/storage';
import {
  csvReadFailure,
  logMigrationUploadFailure,
  migrationUploadErrorCode,
  spreadsheetParseFailure,
} from '@alga-psa/jobs/lib/migrations/migrationUploadErrors';
import { isSpreadsheetEntityType, spreadsheetUploadLimit, type SpreadsheetEntityType } from './spreadsheetInspection';

interface SpreadsheetUpload {
  path: string;
  name: string;
  size: number;
  mime: string;
  entityType: SpreadsheetEntityType;
  tenant: string;
  userId: string;
}

const MIME = {
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export async function withSpreadsheetUpload(
  request: Request, useUpload: (upload: SpreadsheetUpload) => Promise<Response>,
): Promise<Response> {
  const user = await getCurrentUser();
  if (!user?.tenant || !(await hasPermission(user, 'import_export', 'manage'))) {
    return NextResponse.json({ error: 'IMPORT_EXPORT_PERMISSION_DENIED' }, { status: 403 });
  }

  const tenant = user.tenant;
  const route = new URL(request.url).pathname;
  let directory: string | undefined;
  try {
    let name: string;
    try {
      name = decodeURIComponent(request.headers.get('x-amp-file-name') ?? '');
    } catch {
      throw new Error('AMP_SPREADSHEET_INVALID');
    }
    const extension = /\.(csv|xlsx)$/i.exec(name)?.[1].toLowerCase() as keyof typeof MIME | undefined;
    const entityType = request.headers.get('x-amp-entity-type');
    const declared = request.headers.get('x-amp-file-size') ?? '';
    const size = Number(declared);
    const body = request.body;
    if (!body || !extension || !isSpreadsheetEntityType(entityType) || /[/\\\u0000-\u001f\u007f]/.test(name)
      || !/^\d+$/.test(declared) || !Number.isSafeInteger(size) || size <= 0) {
      throw new Error('AMP_SPREADSHEET_INVALID');
    }

    return await runWithTenant(tenant, async () => {
      const maxFileSize = spreadsheetUploadLimit((await getUploadPolicy()).maxFileSize);
      let received = 0;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > maxFileSize) return callback(new Error('AMP_LIMIT_EXCEEDED'));
          if (received > size) return callback(new Error('AMP_UPLOAD_SIZE_MISMATCH'));
          callback(null, chunk);
        },
      });

      try {
        if (size > maxFileSize) throw new Error('AMP_LIMIT_EXCEEDED');
        directory = await mkdtemp(join(tmpdir(), 'amp-spreadsheet-'));
        const path = join(directory, `source.${extension}`);
        await pipeline(Readable.fromWeb(body as never), meter, createWriteStream(path, { mode: 0o600 }));
        if (received !== size) throw new Error('AMP_UPLOAD_SIZE_MISMATCH');
        return await useUpload({ path, name, size, mime: MIME[extension], entityType, tenant, userId: user.user_id });
      } catch (error) {
        if (error instanceof Error && error.message === 'AMP_LIMIT_EXCEEDED') {
          return NextResponse.json({ error: error.message, params: { megabytes: maxFileSize / (1024 * 1024) } }, { status: 413 });
        }
        throw error;
      }
    });
  } catch (error) {
    const parse = csvReadFailure(error) ?? (error instanceof Error && error.name === 'SpreadsheetParseError'
      ? spreadsheetParseFailure(error as Error & { code: string }) : null);
    if (parse) return NextResponse.json(parse, { status: 400 });
    const code = migrationUploadErrorCode(error, 'AMP_SPREADSHEET_FAILED');
    if (code === 'AMP_SPREADSHEET_FAILED' || code === 'AMP_STORAGE_REJECTED') logMigrationUploadFailure(route, tenant, error);
    return NextResponse.json({ error: code }, { status: 400 });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
