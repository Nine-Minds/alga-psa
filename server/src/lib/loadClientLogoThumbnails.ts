import 'server-only';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getAuthorizedDocumentByFileId } from '@alga-psa/documents/actions/documentActions';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { StorageProviderFactory } from '@alga-psa/storage';

const MAX_LOGOS = 36;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 8 * 1024;
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export const loadClientLogoThumbnails = withAuth(async (
  user,
  { tenant },
  clientIds: string[],
): Promise<Record<string, string>> => {
  if (!clientIds.length) return {};

  const urls = await getClientLogoUrlsBatch(clientIds.slice(0, MAX_LOGOS), tenant);
  const entries = [...urls].flatMap(([clientId, url]) => {
    const fileId = url?.match(/^\/api\/documents\/view\/([\da-f-]{36})(?:\?|$)/i)?.[1];
    return fileId ? [{ clientId, fileId }] : [];
  });
  if (!entries.length) return {};

  const { knex } = await createTenantKnex();
  const files = await tenantDb(knex, tenant).table('external_files')
    .whereIn('file_id', entries.map(({ fileId }) => fileId))
    .where({ is_deleted: false })
    .whereBetween('file_size', [1, MAX_SOURCE_BYTES])
    .select('file_id', 'file_size', 'mime_type', 'storage_path');
  const filesById = new Map(files.map((file) => [file.file_id, file]));
  const [{ default: sharp }, provider] = await Promise.all([
    import('sharp'),
    StorageProviderFactory.createProvider(),
  ]);

  const result: Record<string, string> = {};
  // Bound concurrent storage reads and image decodes for larger pages.
  for (let index = 0; index < entries.length; index += 4) {
    await Promise.all(entries.slice(index, index + 4).map(async ({ clientId, fileId }) => {
      const file = filesById.get(fileId);
      if (!file || !ALLOWED_TYPES.has(file.mime_type)) return;
      try {
        const document = await withTransaction(knex, (trx) => getAuthorizedDocumentByFileId(trx, tenant, user, fileId));
        if (!document) return;

        const stream = await provider.getReadStream(file.storage_path);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_SOURCE_BYTES) return;
          chunks.push(bytes);
        }

        const thumbnail = await sharp(Buffer.concat(chunks), { limitInputPixels: 16_000_000 })
          .rotate()
          .resize(96, 96, { fit: 'cover', withoutEnlargement: true })
          .webp({ quality: 70 })
          .toBuffer();
        if (thumbnail.length <= MAX_THUMBNAIL_BYTES) {
          result[clientId] = `data:image/webp;base64,${thumbnail.toString('base64')}`;
        }
      } catch {
        // A missing or unreadable logo leaves the initials in place.
      }
    }));
  }
  return result;
});
