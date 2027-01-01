/**
 * Resumable chunked document uploads, end to end: route handlers -> session service -> storage
 * write sessions -> document creation, against a migrated PostgreSQL and a real object store.
 *
 * Runs once per storage provider: `s3` against MinIO (STORAGE_S3_* from the environment; the
 * MinIO lane) and `local` against a temp directory. Nothing is skipped.
 *
 *   TEST_DB_NAME=up47_test DB_HOST=127.0.0.1 DB_PORT=55747 DB_PASSWORD_ADMIN=postgres \
 *   DB_PASSWORD_SERVER=postgres STORAGE_S3_ENDPOINT=http://127.0.0.1:59747 \
 *   npx vitest run src/test/integration/documentUploadSessions.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';

// S3 is an enterprise-edition provider; the factory reads this when the class loads.
vi.hoisted(() => { process.env.EDITION = 'enterprise'; });

const auth = vi.hoisted(() => ({ user: null as any, denied: new Set<string>() }));
const jobs = vi.hoisted(() => ({ scheduleJob: vi.fn(async () => ({ jobId: 'job-1' })) }));
const events = vi.hoisted(() => ({ workflow: vi.fn(async () => undefined) }));

// Document events are tenant-facing: a workflow can be attached to "Document
// Uploaded". The fixture records them so a non-document upload can prove it
// publishes none.
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/event-bus/publishers')>()),
  publishWorkflowEvent: events.workflow,
}));

vi.mock('@alga-psa/core/jobRunnerAccessor', () => ({ getJobRunner: async () => ({ scheduleJob: jobs.scheduleJob }) }));
vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
  ...actual,
  // The session boundary: the signed-in test user, or the real AuthenticationError.
  withAuth: (fn: any) => async (...args: unknown[]) => {
    if (!auth.user) throw new actual.AuthenticationError();
    return fn(auth.user, { tenant: auth.user.tenant }, ...args);
  },
  hasPermission: async (_user: unknown, resource: string, action: string) => !auth.denied.has(`${resource}:${action}`),
  checkMultiplePermissions: async (_user: unknown, checks: { resource: string; action: string }[]) =>
    checks.map((check) => ({ ...check, granted: !auth.denied.has(`${check.resource}:${check.action}`) })),
  };
});
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => !auth.denied.has(`${resource}:${action}`),
  checkMultiplePermissions: async (_user: unknown, checks: { resource: string; action: string }[]) =>
    checks.map((check) => ({ ...check, granted: !auth.denied.has(`${check.resource}:${check.action}`) })),
}));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async (_user: unknown, resource: string, action: string) => !auth.denied.has(`${resource}:${action}`) }));
// LEVERAGE: pattern test-rbac-forwarding — auth and authorization fixtures must share one permission policy.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: async (...args: Parameters<typeof import('@alga-psa/authorization/rbac').hasPermission>) => {
    const { hasPermission } = await import('@alga-psa/auth');
    return hasPermission(args[0] as import('@alga-psa/types').IUser, args[1], args[2], args[3]);
  },
}));

import { runWithTenant, tenantDb } from '@alga-psa/db';
import { CreateBucketCommand, HeadObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { StorageService } from '@alga-psa/storage/StorageService';
import { SNIFF_HEAD_BYTES } from '@alga-psa/storage/ingest/pipeline';
import sharp from 'sharp';
import { stageInboundSourceMime } from '../../../../shared/services/email/inboundEmailSourceStager';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { clearCachedStorageConfig, getUploadPolicy } from '@alga-psa/storage/config/storage';
import type { StorageProviderInterface } from '@alga-psa/storage/providers/StorageProvider';
import { uploadDocument } from '@alga-psa/documents/actions/documentActions';
import { expireUploadSessions } from '@alga-psa/documents/lib/documentUploadSessions';
import {
  abortUploadHandler,
  completeUploadHandler,
  createUploadHandler,
  getUploadHandler,
  putChunkHandler,
} from '@/lib/api/documentUploads/handlers';
import {
  MiB,
  contentRange,
  createUploadFixture,
  dropUploadFixture,
  generatedBody,
  matchesPattern,
  request,
  type UploadFixture,
} from './support/documentUploadHarness';

const HOOK_TIMEOUT = 600_000;
const MIME = 'application/octet-stream';

type Provider = 's3' | 'local';

async function configureProvider(provider: Provider, localDir: string): Promise<void> {
  process.env.STORAGE_DEFAULT_PROVIDER = provider;
  process.env.STORAGE_LOCAL_BASE_PATH = localDir;
  process.env.STORAGE_S3_REGION ||= 'us-east-1';
  process.env.STORAGE_S3_BUCKET ||= 'alga-upload-sessions-test';
  process.env.STORAGE_S3_ENDPOINT ||= 'http://127.0.0.1:9000';
  process.env.STORAGE_S3_ACCESS_KEY ||= 'minioadmin';
  process.env.STORAGE_S3_SECRET_KEY ||= 'minioadmin';
  clearCachedStorageConfig();
  StorageProviderFactory.clearProvider();
  if (provider === 's3') {
    const client = new S3Client({
      region: process.env.STORAGE_S3_REGION,
      endpoint: process.env.STORAGE_S3_ENDPOINT,
      forcePathStyle: true,
      credentials: { accessKeyId: process.env.STORAGE_S3_ACCESS_KEY!, secretAccessKey: process.env.STORAGE_S3_SECRET_KEY! },
    });
    await client.send(new CreateBucketCommand({ Bucket: process.env.STORAGE_S3_BUCKET! })).catch((error) => {
      if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(String(error?.name ?? error))) throw error;
    });
    s3 = client;
  }
}
let s3: S3Client | undefined;

describe.each<Provider>(['s3', 'local'])('resumable document uploads (%s storage)', (providerType) => {
  let db: Knex;
  let fx: UploadFixture;
  let localDir: string;

  const asUploader = () => { auth.user = { user_id: fx.uploader, tenant: fx.tenant, user_type: 'internal', roles: [] }; };
  const row = async (sessionId: string) => await tenantDb(db, fx.tenant).table('document_upload_sessions').where({ session_id: sessionId }).first();

  const storedDocument = async (documentId: string) =>
    await tenantDb(db, fx.tenant).table('documents').where({ document_id: documentId }).first();

  async function create(size: number, extra: Record<string, unknown> = {}) {
    const response = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName: 'big.bin', mimeType: MIME, size, entityType: 'ticket', entityId: fx.ticket, ...extra },
    }));
    return { response, json: await response.clone().json() };
  }
  const put = (sessionId: string, start: number, length: number, total: number, body = generatedBody(length), headers?: Record<string, string>) =>
    putChunkHandler(request('PUT', `/api/documents/uploads/${sessionId}`, {
      headers: { ...contentRange(start, length, total), ...headers },
      body: body.body,
    }), sessionId);
  const head = (sessionId: string) => getUploadHandler(request('HEAD', `/api/documents/uploads/${sessionId}`), sessionId, { head: true });
  const complete = (sessionId: string) => completeUploadHandler(request('POST', `/api/documents/uploads/${sessionId}/complete`), sessionId);
  const abort = (sessionId: string) => abortUploadHandler(request('DELETE', `/api/documents/uploads/${sessionId}`), sessionId);

  /** Uploads a 13 MiB file in 5 + 5 + 3 MiB chunks. */
  async function uploadAll(sessionId: string, sizes = [5 * MiB, 5 * MiB, 3 * MiB]) {
    const total = sizes.reduce((a, b) => a + b, 0);
    let offset = 0;
    for (const size of sizes) {
      const response = await put(sessionId, offset, size, total);
      expect(response.status).toBe(200);
      offset += size;
    }
    return total;
  }

  beforeAll(async () => {
    localDir = mkdtempSync(join(tmpdir(), 'alga-uploads-'));
    await configureProvider(providerType, localDir);
    db = await createTestDbConnection();
    fx = await createUploadFixture(db);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await dropUploadFixture(db, fx).catch((error) => console.warn('fixture cleanup skipped:', error?.message));
    await db?.destroy().catch(() => undefined);
    rmSync(localDir, { recursive: true, force: true });
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    asUploader();
    auth.denied.clear();
    jobs.scheduleJob.mockClear();
    events.workflow.mockClear();
    await configureProvider(providerType, localDir);
  });

  describe('T004: upload classification', () => {
    beforeEach(async () => {
      vi.stubEnv(`STORAGE_${providerType.toUpperCase()}_ALLOWED_MIME_TYPES`, 'image/*');
      await configureProvider(providerType, localDir);
      expect((await getUploadPolicy()).allowedMimeTypes).toEqual(['image/*']);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      clearCachedStorageConfig();
      StorageProviderFactory.clearProvider();
    });

    async function upload(bytes: Buffer<ArrayBuffer>, name: string, type = 'image/png') {
      const form = new FormData();
      form.set('file', new File([bytes], name, { type }));
      return runWithTenant(fx.tenant, () => uploadDocument(form, { userId: fx.uploader }));
    }

    async function storedObjects() {
      if (providerType === 's3') {
        const result = await s3!.send(new ListObjectsV2Command({
          Bucket: process.env.STORAGE_S3_BUCKET!,
          Prefix: `/${fx.tenant}/`,
        }));
        expect(result.IsTruncated).toBe(false);
        return (result.Contents ?? []).map(({ Key }) => Key).sort();
      }
      const provider = await StorageProviderFactory.createProvider();
      return (await provider.listFiles!('')).sort();
    }

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );

    it.each([
      { kind: 'HTML', bytes: Buffer.from('<!doctype html><html><body>Not a PNG</body></html>') },
      { kind: 'executable', bytes: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(512)]) },
    ])('rejects $kind declared as image/png without persisting anything', async ({ kind, bytes }) => {
      const tables = tenantDb(db, fx.tenant);
      const objectsBefore = await storedObjects();
      const documentsBefore = await tables.table('documents').select('document_id').orderBy('document_id');
      const filesBefore = await tables.table('external_files').select('file_id').orderBy('file_id');

      const result = await upload(bytes, `${kind}.png`);

      expect(result).toEqual({
        success: false,
        error: expect.stringContaining("contents don't match its file type"),
      });
      expect(await storedObjects()).toEqual(objectsBefore);
      expect(await tables.table('documents').select('document_id').orderBy('document_id')).toEqual(documentsBefore);
      expect(await tables.table('external_files').select('file_id').orderBy('file_id')).toEqual(filesBefore);
    });

    it('stores genuine PNG bytes and records the detected MIME', async () => {
      // The image allowlist accepts this declaration, but metadata must use the detected type.
      const result = await upload(png, 'library.png', 'image/png; fixture=declared');
      expect(result).toMatchObject({ success: true });
      if (!('success' in result) || !result.success) throw new Error('Expected document creation');
      const document = await storedDocument(result.document.document_id);
      expect(document).toMatchObject({ document_name: 'library.png', mime_type: 'image/png' });
      const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: document.file_id }).first();
      expect(file).toMatchObject({ mime_type: 'image/png' });
      const provider = await StorageProviderFactory.createProvider();
      expect(await provider.download(file.storage_path)).toEqual(png);
    });

    describe('types with more than one name', () => {
      const cases = [
        { kind: 'RTF', name: 'notes.rtf', declared: 'text/rtf', stored: 'application/rtf', bytes: Buffer.from('{\\rtf1\\ansi Hello.\\par}\n') },
        {
          kind: 'M4A', name: 'silence.m4a', declared: 'audio/mp4', stored: 'audio/x-m4a',
          bytes: readFileSync(new URL('../../../../packages/storage/tests/fixtures/silence.m4a', import.meta.url)),
        },
      ].flatMap((entry) => [
        { ...entry, allowlist: '*/*' },
        { ...entry, allowlist: `${entry.declared},${entry.stored}` },
      ]);

      async function allowOnly(allowlist: string) {
        vi.stubEnv(`STORAGE_${providerType.toUpperCase()}_ALLOWED_MIME_TYPES`, allowlist);
        await configureProvider(providerType, localDir);
        expect((await getUploadPolicy()).allowedMimeTypes).toEqual(allowlist.split(','));
      }

      async function expectStored(documentId: string, bytes: Buffer, stored: string, objectType: string) {
        const document = await storedDocument(documentId);
        expect(document).toMatchObject({ mime_type: stored });
        const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: document.file_id }).first();
        expect(file).toMatchObject({ mime_type: stored });
        if (providerType === 's3') {
          const head = await s3!.send(new HeadObjectCommand({ Bucket: process.env.STORAGE_S3_BUCKET!, Key: file.storage_path }));
          expect(head.ContentType).toBe(objectType);
        }
        const provider = await StorageProviderFactory.createProvider();
        expect((await provider.download(file.storage_path)).equals(bytes)).toBe(true);
      }

      it.each(cases)('stores a $kind document declared $declared under $allowlist', async ({ bytes, name, declared, stored, allowlist }) => {
        await allowOnly(allowlist);
        const result = await upload(Buffer.from(bytes), name, declared);
        expect(result).toMatchObject({ success: true });
        if (!('success' in result) || !result.success) throw new Error('Expected document creation');
        await expectStored(result.document.document_id, bytes, stored, stored);
      });

      it.each(cases)('completes a resumable $kind declared $declared under $allowlist', async ({ bytes, name, declared, stored, allowlist }) => {
        await allowOnly(allowlist);
        const { json } = await create(bytes.length, { fileName: name, mimeType: declared });
        const response = await put(json.sessionId, 0, bytes.length, bytes.length, {
          body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes)); controller.close(); } }),
        } as ReturnType<typeof generatedBody>);
        expect(response.status).toBe(200);
        const completed = await complete(json.sessionId);
        expect(completed.status).toBe(200);
        const { document } = await completed.json();
        // S3 fixes the object's Content-Type when the session opens, before any byte arrives.
        await expectStored(document.document_id, bytes, stored, declared);
      });
    });

    describe('SVG roots and image types', () => {
      const declaration = '<?xml version="1.0"?>';
      const svgRoot = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"';
      const svgBody = '><rect width="32" height="32" fill="red"/></svg>';
      const svg = svgRoot + svgBody;
      const longText = 'x'.repeat(SNIFF_HEAD_BYTES);
      const longPreamble = declaration + '<!--' + longText + '-->' + svg;
      const longOpeningTag = svgRoot + ' aria-label="' + longText + '"' + svgBody;
      // The DOCTYPE and namespace entities Adobe Illustrator writes.
      const illustrator = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<!-- Generator: Adobe Illustrator 16.0.0, SVG Export Plug-In -->',
        '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [',
        '  <!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">',
        '  <!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">',
        '  <!ENTITY ns_svg "http://www.w3.org/2000/svg">',
        '  <!ENTITY ns_xlink "http://www.w3.org/1999/xlink">',
        ']>',
        '<svg version="1.1" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns="&ns_svg;" xmlns:xlink="&ns_xlink;" width="32" height="32" viewBox="0 0 32 32">',
        '<rect width="32" height="32" fill="red"/></svg>',
      ].join('\r\n');
      const jpeg = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#cc0000' } }).jpeg().toBuffer();
      const doctype = (declarations: string, root: string) => `<!DOCTYPE svg [${declarations}]>${root}`;
      const executable = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(512)]);
      const html = Buffer.from('<!doctype html><html><body>Not an image</body></html>');

      const rejected = [
        { kind: 'HTML declared as SVG', bytes: Buffer.from('<html/>'), name: 'logo.svg', mime: 'image/svg+xml' },
        { kind: 'HTML declared as PNG', bytes: html, name: 'logo.png', mime: 'image/png' },
        { kind: 'an executable declared as PNG', bytes: executable, name: 'logo.png', mime: 'image/png' },
        { kind: 'a non-SVG namespace', bytes: Buffer.from('<svg xmlns="urn:other"/>'), name: 'logo.svg', mime: 'image/svg+xml' },
        { kind: 'a non-SVG namespace through an entity', bytes: Buffer.from(doctype('<!ENTITY ns "urn:other">', '<svg xmlns="&ns;"/>')), name: 'logo.svg', mime: 'image/svg+xml' },
        { kind: 'malformed XML', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width=32/>'), name: 'logo.svg', mime: 'image/svg+xml' },
        { kind: 'recursive entities', bytes: Buffer.from(doctype('<!ENTITY a "&#38;b;"><!ENTITY b "&#38;a;">', '<svg xmlns="http://www.w3.org/2000/svg"/>')), name: 'logo.svg', mime: 'image/svg+xml' },
        { kind: 'oversized entity expansion', bytes: Buffer.from(doctype(`<!ENTITY a "${'x'.repeat(2000)}">`, `<svg xmlns="http://www.w3.org/2000/svg" aria-label="${'&a;'.repeat(100)}"/>`)), name: 'logo.svg', mime: 'image/svg+xml' },
        { kind: 'an incomplete long SVG root', bytes: Buffer.from(svgRoot + ' aria-label="' + longText), name: 'logo.svg', mime: 'image/svg+xml' },
      ];

      async function persisted() {
        const tables = tenantDb(db, fx.tenant);
        return {
          objects: await storedObjects(),
          documents: await tables.table('documents').select('document_id').orderBy('document_id'),
          files: await tables.table('external_files').select('file_id').orderBy('file_id'),
        };
      }

      function uploadImage(bytes: Buffer, name: string, mime: string, crop = false) {
        return runWithTenant(fx.tenant, () => StorageService.uploadFile(fx.tenant, bytes, name, {
          uploaded_by_id: fx.uploader,
          mime_type: mime,
          metadata: { context: 'client_logo' },
          isEntityLogo: true,
          ...(crop && { cropRect: { x: 0, y: 0, width: 0.5, height: 0.5 } }),
        }));
      }

      async function storedImage(fileId: string, mime: string) {
        const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: fileId }).first();
        expect(file).toMatchObject({ mime_type: mime });
        if (providerType === 's3') {
          const head = await s3!.send(new HeadObjectCommand({
            Bucket: process.env.STORAGE_S3_BUCKET!,
            Key: file.storage_path,
          }));
          expect(head.ContentType).toBe(mime);
        }
        const provider = await StorageProviderFactory.createProvider();
        const bytes = await provider.download(file.storage_path);
        expect(Number(file.file_size)).toBe(bytes.length);
        return bytes;
      }

      it.each([
        { kind: 'Illustrator DOCTYPE entity', text: illustrator },
        { kind: 'long-preamble', text: longPreamble },
        { kind: 'long-opening-tag', text: longOpeningTag },
        { kind: 'ordinary', text: svg },
        { kind: 'XML declaration', text: declaration + svg },
      ])('stores genuine $kind SVG bytes and MIME', async ({ kind, text }) => {
        if (kind.startsWith('long-')) {
          expect(text.indexOf('>', text.indexOf('<svg'))).toBeGreaterThan(SNIFF_HEAD_BYTES);
        }
        const bytes = Buffer.from(text);
        const file = await uploadImage(bytes, 'logo.svg', 'image/svg+xml');
        expect(file.mime_type).toBe('image/svg+xml');
        expect(await storedImage(file.file_id, 'image/svg+xml')).toEqual(bytes);
      });

      it('rasterizes and crops a genuine SVG as WebP', async () => {
        const file = await uploadImage(Buffer.from(longPreamble), 'logo.svg', 'image/svg+xml', true);
        expect(file.original_name).toBe('logo.webp');
        const bytes = await storedImage(file.file_id, 'image/webp');
        expect(await sharp(bytes).metadata()).toMatchObject({ format: 'webp', width: 256, height: 256 });
      });

      it('records PNG for a genuine PNG logo', async () => {
        const file = await uploadImage(png, 'logo.png', 'image/png; fixture=declared');
        expect(file.mime_type).toBe('image/png');
        const bytes = await storedImage(file.file_id, 'image/png');
        expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 1, height: 1 });
      });

      it('rasterizes and crops an Illustrator DOCTYPE entity SVG', async () => {
        const file = await uploadImage(Buffer.from(illustrator), 'logo.svg', 'image/svg+xml', true);
        const bytes = await storedImage(file.file_id, 'image/webp');
        expect(await sharp(bytes).metadata()).toMatchObject({ format: 'webp', width: 256, height: 256 });
      });

      it('accepts a JPEG logo declared as PNG and stores a converted PNG', async () => {
        const file = await uploadImage(await jpeg(), 'logo.png', 'image/png');
        expect(file.mime_type).toBe('image/png');
        const bytes = await storedImage(file.file_id, 'image/png');
        expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 8, height: 8 });
      });

      async function expectStoredDocument(result: Awaited<ReturnType<typeof upload>>, bytes: Buffer, mime: string) {
        expect(result).toMatchObject({ success: true });
        if (!('success' in result) || !result.success) throw new Error('Expected document creation');
        const document = await storedDocument(result.document.document_id);
        expect(document).toMatchObject({ mime_type: mime });
        expect(await storedImage(document.file_id, mime)).toEqual(bytes);
      }

      it.each([
        { kind: 'Illustrator DOCTYPE entity', text: illustrator },
        { kind: 'long-preamble', text: longPreamble },
        { kind: 'long-opening-tag', text: longOpeningTag },
      ])('stores an ordinary $kind SVG document unchanged', async ({ text }) => {
        const bytes = Buffer.from(text);
        await expectStoredDocument(await upload(Buffer.from(bytes), 'drawing.svg', 'image/svg+xml'), bytes, 'image/svg+xml');
      });

      it('stores an ordinary JPEG declared as PNG unchanged, as JPEG', async () => {
        const bytes = await jpeg();
        await expectStoredDocument(await upload(Buffer.from(bytes), 'photo.png', 'image/png'), bytes, 'image/jpeg');
      });

      it.each(rejected.flatMap((entry) => [{ ...entry, crop: false }, ...(entry.mime === 'image/svg+xml' ? [{ ...entry, crop: true }] : [])]))(
        'rejects an entity logo of $kind (crop: $crop) without persisting anything',
        async ({ bytes, name, mime, crop }) => {
          const before = await persisted();
          await expect(uploadImage(bytes, name, mime, crop)).rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED' });
          expect(await persisted()).toEqual(before);
        },
      );

      it.each(rejected)('rejects an ordinary document of $kind without persisting anything', async ({ bytes, name, mime }) => {
        const before = await persisted();
        expect(await upload(Buffer.from(bytes), name, mime)).toEqual({
          success: false,
          error: expect.stringContaining("contents don't match its file type"),
        });
        expect(await persisted()).toEqual(before);
      });

      /** One resumable upload of `bytes`, split so a second chunk exists past 5 MiB. */
      async function uploadResumable(bytes: Buffer, fileName: string, mimeType: string, chunkBytes = bytes.length) {
        const { json } = await create(bytes.length, { fileName, mimeType });
        let response!: Response;
        for (let start = 0; start < bytes.length; start += chunkBytes) {
          const chunk = bytes.subarray(start, start + chunkBytes);
          response = await put(json.sessionId, start, chunk.length, bytes.length, {
            body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(chunk)); controller.close(); } }),
          } as ReturnType<typeof generatedBody>);
          if (response.status !== 200) break;
        }
        return { sessionId: json.sessionId as string, response };
      }

      it.each([
        { kind: 'long-preamble SVG', bytes: () => Buffer.from(longPreamble), name: 'r.svg', mime: 'image/svg+xml', stored: 'image/svg+xml', chunk: undefined },
        { kind: 'two-chunk long-root SVG', bytes: () => Buffer.from(longOpeningTag + ' '.repeat(5 * MiB)), name: 'r2.svg', mime: 'image/svg+xml', stored: 'image/svg+xml', chunk: 5 * MiB },
        { kind: 'JPEG declared as PNG', bytes: jpeg, name: 'r.png', mime: 'image/png', stored: 'image/jpeg', chunk: undefined },
      ])('completes a resumable $kind', async ({ bytes: build, name, mime, stored, chunk }) => {
        const bytes = await build();
        const { sessionId, response } = await uploadResumable(bytes, name, mime, chunk);
        expect(response.status).toBe(200);
        const completed = await complete(sessionId);
        expect(completed.status).toBe(200);
        const { document } = await completed.json();
        expect(document.mime_type).toBe(stored);
        const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: document.file_id }).first();
        expect(file).toMatchObject({ mime_type: stored });
        const provider = await StorageProviderFactory.createProvider();
        expect((await provider.download(file.storage_path)).equals(bytes)).toBe(true);
      }, HOOK_TIMEOUT);

      it('rejects a resumable incomplete long SVG root without persisting anything', async () => {
        const before = await persisted();
        const { sessionId, response } = await uploadResumable(Buffer.from(svgRoot + ' aria-label="' + longText), 'bad.svg', 'image/svg+xml');
        expect(response.status).toBe(415);
        expect((await response.json()).error.code).toBe('UPLOAD_TYPE_REJECTED');
        expect(Number((await row(sessionId)).committed_offset)).toBe(0);
        expect(await persisted()).toEqual(before);
        await abort(sessionId);
      });

      describe('the allowlist judges the source, not the converted type', () => {
        async function restrict(allowlist: string, maxFileSize?: number) {
          const prefix = `STORAGE_${providerType.toUpperCase()}`;
          vi.stubEnv(`${prefix}_ALLOWED_MIME_TYPES`, allowlist);
          if (maxFileSize) vi.stubEnv(`${prefix}_MAX_FILE_SIZE`, String(maxFileSize));
          await configureProvider(providerType, localDir);
          expect((await getUploadPolicy()).allowedMimeTypes).toEqual(allowlist.split(','));
        }

        const image = (format: 'jpeg' | 'png') =>
          sharp({ create: { width: 48, height: 48, channels: 3, background: '#0055aa' } })[format]().toBuffer();
        const cropRect = { x: 0, y: 0, width: 0.5, height: 0.5 };
        const avatar = { isImageAvatar: true, metadata: { context: 'user_avatar' } };
        const logo = { isEntityLogo: true, metadata: { context: 'client_logo' } };
        const mark = { isImageAvatar: true, cropRect, metadata: { context: 'client_logo' } };
        const favicon = { isImageAvatar: true, isFavicon: true, metadata: { context: 'client_logo' } };

        function send(bytes: Buffer, name: string, mime: string, options: Record<string, unknown>) {
          return runWithTenant(fx.tenant, () => StorageService.uploadFile(fx.tenant, bytes, name, {
            uploaded_by_id: fx.uploader, mime_type: mime, ...options,
          }));
        }

        /** Write sessions still open: local staging directories, or S3 multipart uploads. */
        async function openSessions() {
          if (providerType === 's3') {
            const result = await s3!.send(new ListMultipartUploadsCommand({ Bucket: process.env.STORAGE_S3_BUCKET! }));
            return (result.Uploads ?? []).map(({ UploadId }) => UploadId).sort();
          }
          const staging = join(localDir, '.alga-upload-staging');
          return existsSync(staging) ? readdirSync(staging).sort() : [];
        }

        it.each([
          { kind: 'JPEG avatar', allowlist: 'image/jpeg,image/png', source: 'jpeg' as const, options: avatar, stored: 'webp' },
          { kind: 'PNG avatar', allowlist: 'image/jpeg,image/png', source: 'png' as const, options: avatar, stored: 'webp' },
          { kind: 'cropped logo mark', allowlist: 'image/jpeg,image/png', source: 'png' as const, options: mark, stored: 'webp' },
          { kind: 'JPEG entity logo', allowlist: 'image/jpeg', source: 'jpeg' as const, options: logo, stored: 'png' },
          { kind: 'JPEG favicon', allowlist: 'image/jpeg', source: 'jpeg' as const, options: favicon, stored: 'png' },
        ])('stores a $kind as $stored under $allowlist', async ({ allowlist, source, options, stored }) => {
          await restrict(allowlist);
          const file = await send(await image(source), `picture.${source}`, `image/${source}`, options);
          expect(file.mime_type).toBe(`image/${stored}`);
          // Also checks the row's type and, on MinIO, the object's Content-Type.
          const bytes = await storedImage(file.file_id, `image/${stored}`);
          expect((await sharp(bytes).metadata()).format).toBe(stored);
        });

        const posing = [
          { kind: 'HTML', bytes: html },
          { kind: 'an executable', bytes: executable },
          { kind: 'plain text', bytes: Buffer.from('not an image at all') },
        ].flatMap((entry) => [
          { kind: `${entry.kind} posing as a JPEG`, bytes: entry.bytes, name: 'picture.jpg', mime: 'image/jpeg' },
          { kind: `${entry.kind} posing as an SVG`, bytes: entry.bytes, name: 'picture.svg', mime: 'image/svg+xml' },
        ]);

        const slots = [{ slot: 'avatar', options: avatar }, { slot: 'logo', options: logo }, { slot: 'cropped mark', options: mark }];

        it.each(posing.flatMap((entry) => slots.map((slot) => ({ ...entry, ...slot }))))(
          'refuses $kind as a $slot and leaves nothing behind',
          async ({ bytes, name, mime, options }) => {
            await restrict('image/jpeg,image/png,image/svg+xml');
            const before = await persisted();
            const sessions = await openSessions();
            await expect(send(bytes, name, mime, options)).rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED' });
            expect(await persisted()).toEqual(before);
            expect(await openSessions()).toEqual(sessions);
          },
        );

        it.each([
          { kind: 'declared', declared: 'image/png' },
          { kind: 'detected', declared: 'image/jpeg' },
        ])('refuses a source whose $kind type is not allowed', async ({ declared }) => {
          await restrict('image/jpeg');
          const source = await image('png');
          for (const options of [avatar, logo, mark, favicon]) {
            const before = await persisted();
            const sessions = await openSessions();
            await expect(send(source, 'picture.png', declared, options)).rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED' });
            expect(await persisted()).toEqual(before);
            expect(await openSessions()).toEqual(sessions);
          }
        });

        it('refuses converted output over the size limit although the source is within it', async () => {
          // Low-quality JPEG noise is far smaller than the lossless PNG made from it.
          const source = await sharp({
            create: { width: 128, height: 128, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 60 } },
          }).jpeg({ quality: 10 }).toBuffer();
          const limit = source.length + 100;
          expect((await sharp(source).png().toBuffer()).length).toBeGreaterThan(limit);
          await restrict('image/jpeg', limit);
          const before = await persisted();
          const sessions = await openSessions();
          await expect(send(source, 'noise.jpg', 'image/jpeg', logo)).rejects.toMatchObject({ code: 'UPLOAD_SIZE_LIMIT_EXCEEDED' });
          expect(await persisted()).toEqual(before);
          expect(await openSessions()).toEqual(sessions);
        });

        it.each([
          { kind: 'kept as SVG', options: logo },
          { kind: 'cropped to WebP', options: mark },
        ])('refuses an octet-stream .svg to be $kind when SVG is not allowed', async ({ options }) => {
          await restrict('application/octet-stream,image/webp,image/png');
          const before = await persisted();
          const sessions = await openSessions();
          await expect(send(Buffer.from(svg), 'logo.svg', 'application/octet-stream', options))
            .rejects.toMatchObject({ code: 'UPLOAD_CONTENT_TYPE_REJECTED' });
          expect(await persisted()).toEqual(before);
          expect(await openSessions()).toEqual(sessions);
        });

        it('stages raw inbound email although the allowlist is images only', async () => {
          await restrict('image/*');
          const rawMime = Buffer.from(`From: a@example.com\r\nSubject: ${randomUUID()}\r\n\r\nHello\r\n`);
          const staged = await stageInboundSourceMime({
            tenant: fx.tenant, providerId: randomUUID(), providerType: 'imap', normalizedMessageId: randomUUID(), rawMime,
          });
          const provider = await StorageProviderFactory.createProvider();
          expect(await provider.download(staged.objectKey)).toEqual(rawMime);
        });

        // Only the local provider re-checks the assembled bytes against the allowlist.
        if (providerType === 'local') {
          it('stores a product-generated PDF and refuses the same bytes as a user upload', async () => {
            await restrict('image/*');
            const provider = await StorageProviderFactory.createProvider();
            const pdf = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
            const key = `${fx.tenant}/pdfs/${randomUUID()}.pdf`;
            const sessions = await openSessions();

            await expect(provider.upload(pdf, key, { mime_type: 'application/pdf' })).rejects.toThrow(/not an allowed file type/);
            expect(await provider.exists(key)).toBe(false);
            expect(await openSessions()).toEqual(sessions);

            await provider.upload(pdf, key, { mime_type: 'application/pdf', origin: 'system-artifact' });
            expect(await provider.download(key)).toEqual(pdf);
          });
        }
      });
    });
  });

  it('creates a session with the provider limit and a chunk size of 8-16 MiB', async () => {
    const { response, json } = await create(13 * MiB);
    expect(response.status).toBe(201);
    const policy = await getUploadPolicy();
    expect(json.maxFileSize).toBe(policy.maxFileSize);
    expect(json.chunkSize).toBeGreaterThanOrEqual(8 * MiB);
    expect(json.chunkSize).toBeLessThanOrEqual(16 * MiB);
    const stored = await row(json.sessionId);
    expect(stored).toMatchObject({ status: 'active', uploaded_by: fx.uploader, entity_type: 'ticket', entity_id: fx.ticket });
    expect(Number(stored.committed_offset)).toBe(0);
    expect(stored.write_handle.provider).toBe(providerType);
  });

  it('accepts a session with no target entity, and refuses half a target', async () => {
    const unattached = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName: 'loose.bin', mimeType: MIME, size: 10 },
    }));
    expect(unattached.status).toBe(201);
    const stored = await row((await unattached.json()).sessionId);
    expect(stored).toMatchObject({ entity_type: null, entity_id: null, status: 'active' });

    const half = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName: 'loose.bin', mimeType: MIME, size: 10, entityId: fx.ticket },
    }));
    expect(half.status).toBe(400);
  });

  it('refuses a declared size over the provider limit and a type outside the allowlist', async () => {
    const policy = await getUploadPolicy();
    const tooBig = await create(policy.maxFileSize + 1);
    expect(tooBig.response.status).toBe(413);
    expect(tooBig.json.error.code).toBe('UPLOAD_TOO_LARGE');
    // The browser learns the limit from the refusal itself, before it sends any bytes.
    expect(tooBig.json.error.maxFileSize).toBe(policy.maxFileSize);
    const badBody = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName: 'x', mimeType: '', size: 10, entityType: 'ticket', entityId: fx.ticket },
    }));
    expect(badBody.status).toBe(400);
  });

  it('streams a file in several chunks, reporting the offset after each, and the bytes arrive intact', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    const sizes = [5 * MiB, 5 * MiB, 3 * MiB];
    let offset = 0;
    for (const size of sizes) {
      const response = await put(id, offset, size, 13 * MiB);
      expect(response.status).toBe(200);
      offset += size;
      expect(response.headers.get('Upload-Offset')).toBe(String(offset));
      const status = await head(id);
      expect(status.status).toBe(200);
      expect(status.headers.get('Upload-Offset')).toBe(String(offset));
    }
    const stored = await row(id);
    expect(stored.parts).toHaveLength(3);
    expect(stored.parts.map((p: any) => p.size)).toEqual(sizes);

    const completed = await complete(id);
    expect(completed.status).toBe(200);
    const { document } = await completed.json();
    // The summary names the stored file, so a caller can list or link it without another read.
    expect(document.file_id).toBe((await storedDocument(document.document_id)).file_id);
    const provider = await StorageProviderFactory.createProvider();
    const bytes = await provider.download((await storedDocument(document.document_id)).storage_path);
    expect(bytes.length).toBe(13 * MiB);
    expect(matchesPattern(bytes)).toBe(true);
  }, HOOK_TIMEOUT);

  it('resumes after a dropped chunk: HEAD reports the committed offset and the resent chunk succeeds', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(200);

    // The connection dies 1 MiB into the second chunk.
    const dropped = await put(id, 5 * MiB, 5 * MiB, 13 * MiB, generatedBody(5 * MiB, { failAfter: MiB }));
    expect(dropped.status).toBeGreaterThanOrEqual(400);

    const status = await head(id);
    expect(status.headers.get('Upload-Offset')).toBe(String(5 * MiB));
    const stored = await row(id);
    expect(stored.parts).toHaveLength(1);
    expect(stored.chunk_claim_token).toBeNull();

    // Resume from where the server says it is (the pattern is positional, so offset must match).
    const resumed = await putChunkHandler(request('PUT', `/api/documents/uploads/${id}`, {
      headers: contentRange(5 * MiB, 5 * MiB, 13 * MiB),
      body: generatedBody(5 * MiB).body,
    }), id);
    expect(resumed.status).toBe(200);
    expect((await put(id, 10 * MiB, 3 * MiB, 13 * MiB)).status).toBe(200);
    const completed = await complete(id);
    expect(completed.status).toBe(200);
    const { document } = await completed.json();
    const provider = await StorageProviderFactory.createProvider();
    expect(matchesPattern(await provider.download((await storedDocument(document.document_id)).storage_path))).toBe(true);
  }, HOOK_TIMEOUT);

  it('rejects a chunk sent out of order with 409 and the current offset, committing nothing', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    const response = await put(id, 5 * MiB, 5 * MiB, 13 * MiB);
    expect(response.status).toBe(409);
    expect(response.headers.get('Upload-Offset')).toBe('0');
    expect((await response.json()).error.code).toBe('OFFSET_MISMATCH');
    const stored = await row(id);
    expect(Number(stored.committed_offset)).toBe(0);
    expect(stored.parts).toHaveLength(0);
  });

  it('rejects a range that disagrees with the header or the body with 400', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    // Content-Length says 5 MiB, Content-Range says 6 MiB.
    const lengthMismatch = await put(id, 0, 6 * MiB, 13 * MiB, generatedBody(5 * MiB), { 'content-length': String(5 * MiB) });
    expect(lengthMismatch.status).toBe(400);
    // Body is shorter than the range it claims.
    const short = await putChunkHandler(request('PUT', `/api/documents/uploads/${id}`, {
      headers: { 'content-range': `bytes 0-${5 * MiB - 1}/${13 * MiB}` },
      body: generatedBody(4 * MiB).body,
    }), id);
    expect(short.status).toBe(400);
    expect((await short.json()).error.code).toBe('BODY_LENGTH_MISMATCH');
    // Body longer than the range it claims.
    const long = await putChunkHandler(request('PUT', `/api/documents/uploads/${id}`, {
      headers: { 'content-range': `bytes 0-${5 * MiB - 1}/${13 * MiB}` },
      body: generatedBody(7 * MiB).body,
    }), id);
    expect(long.status).toBe(400);
    expect((await put(id, 0, 5 * MiB, 99 * MiB)).status).toBe(400); // wrong declared total
    const stored = await row(id);
    expect(Number(stored.committed_offset)).toBe(0);
    expect(stored.parts).toHaveLength(0);
  });

  it('stops mid-stream with 413 when a chunk goes over the declared size, and commits nothing', async () => {
    const declared = 5 * MiB;
    const { json } = await create(declared);
    const id = json.sessionId;
    // The header claims the whole file, but the body keeps coming: 64 MiB on offer.
    const oversized = generatedBody(64 * MiB);
    const response = await put(id, 0, declared, declared, oversized);
    expect(response.status).toBe(413);
    expect((await response.json()).error.code).toBe('UPLOAD_TOO_LARGE');
    // Abandoned mid-stream: nowhere near the 64 MiB offered was read.
    expect(oversized.state.pulled).toBeLessThan(declared + 8 * MiB);

    const stored = await row(id);
    expect(Number(stored.committed_offset)).toBe(0);
    expect(stored.parts).toHaveLength(0);
    expect(stored.status).toBe('active');
    expect(stored.chunk_claim_token).toBeNull();
    if (providerType === 's3') {
      const client = s3!;
      // The upload still exists but holds no part from the rejected chunk.
      const handle = stored.write_handle;
      const parts = await client.send(new (await import('@aws-sdk/client-s3')).ListPartsCommand({
        Bucket: handle.bucket, Key: handle.key, UploadId: handle.uploadId,
      }));
      expect(parts.Parts ?? []).toHaveLength(0);
    }

    // A header that already claims bytes past the declared size is refused before reading anything.
    const early = generatedBody(MiB);
    const pre = await put(id, 0, 6 * MiB, declared, early);
    expect(pre.status).toBe(413);
    expect(early.state.pulled).toBe(0);
  }, HOOK_TIMEOUT);

  it('lets only one of two racing chunks at the same offset win', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    const results = await Promise.all([put(id, 0, 5 * MiB, 13 * MiB), put(id, 0, 5 * MiB, 13 * MiB)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const stored = await row(id);
    expect(Number(stored.committed_offset)).toBe(5 * MiB);
    expect(stored.parts).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('treats another tenant or another uploader as not found (404)', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    auth.user = { user_id: fx.otherUser, tenant: fx.tenant, user_type: 'internal', roles: [] };
    expect((await head(id)).status).toBe(404);
    expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(404);
    expect((await complete(id)).status).toBe(404);
    expect((await abort(id)).status).toBe(404);

    const other = await createUploadFixture(db);
    try {
      auth.user = { user_id: other.uploader, tenant: other.tenant, user_type: 'internal', roles: [] };
      expect((await head(id)).status).toBe(404);
      expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(404);
    } finally {
      await dropUploadFixture(db, other).catch(() => undefined);
    }
    asUploader();
    expect((await row(id)).status).toBe('active');
    auth.user = null;
    expect((await head(id)).status).toBe(401);
  });

  it('denies a user who may not attach to the ticket, with the same message as uploadDocument', async () => {
    const sessionCount = async () => Number((await tenantDb(db, fx.tenant).table('document_upload_sessions').count('* as n').first())?.n);
    const before = await sessionCount();
    auth.denied.add('ticket:update');
    const draft = await create(13 * MiB, { commentAttachmentDraft: true });
    expect(draft.response.status).toBe(403);
    expect(draft.json.error.message).toBe('Permission denied: Cannot attach files to this ticket');

    auth.denied.clear();
    auth.denied.add('document:create');
    auth.denied.add('ticket_attachment:create');
    const plain = await create(13 * MiB);
    expect(plain.response.status).toBe(403);
    expect(plain.json.error.message).toBe('Permission denied: Cannot create documents');
    expect(await sessionCount()).toBe(before); // a denial opens no provider session and stores no row
  });

  describe('a client portal uploader', () => {
    const table = (name: string) => tenantDb(db, fx.tenant).table(name);
    const otherClient = randomUUID();
    const otherTicket = randomUUID();
    let portalUser: { user_id: string; tenant: string; user_type: string; clientId: string; contact_id: string; roles: never[] };

    const addTicket = async (ticketId: string, clientId: string) => {
      await table('tickets').insert({
        tenant: fx.tenant, ticket_id: ticketId, ticket_number: `UP-${ticketId.slice(0, 8)}`,
        client_id: clientId, title: 'Portal upload ticket', entered_by: fx.uploader,
      });
      return ticketId;
    };
    /** Everything a refused upload must leave untouched. */
    const stored = async () => ({
      sessions: await table('document_upload_sessions').select('session_id').orderBy('session_id'),
      documents: await table('documents').select('document_id').orderBy('document_id'),
      associations: await table('document_associations').select('association_id').orderBy('association_id'),
    });
    const createFor = (entityType: 'ticket' | 'client', entityId: string) => create(10, { entityType, entityId });

    beforeAll(async () => {
      const contactId = randomUUID();
      const userId = randomUUID();
      await table('clients').insert({ tenant: fx.tenant, client_id: otherClient, client_name: 'Other upload client' });
      await table('contacts').insert({ tenant: fx.tenant, contact_name_id: contactId, client_id: fx.client, full_name: 'Portal uploader', is_inactive: false });
      await table('users').insert({
        tenant: fx.tenant, user_id: userId, username: userId, email: 'portal@example.test', hashed_password: 'unused',
        user_type: 'client', contact_id: contactId, is_inactive: false,
      });
      await addTicket(otherTicket, otherClient);
      portalUser = { user_id: userId, tenant: fx.tenant, user_type: 'client', clientId: fx.client, contact_id: contactId, roles: [] };
    });

    beforeEach(() => { auth.user = portalUser; });

    it.each([
      ["another client's ticket", 'ticket', () => otherTicket],
      ['another client', 'client', () => otherClient],
      ['a ticket that does not exist', 'ticket', () => randomUUID()],
      ['a client that does not exist', 'client', () => randomUUID()],
    ] as const)('is refused %s at create, with no session row', async (_label, entityType, target) => {
      const before = await stored();
      const { response, json } = await createFor(entityType, target());
      expect(response.status).toBe(403);
      expect(json.error.code).toBe('FORBIDDEN');
      expect(await stored()).toEqual(before);
    });

    it('is refused their own ticket without ticket:update, with no session row', async () => {
      auth.denied.add('ticket:update');
      const before = await stored();
      const { response } = await createFor('ticket', fx.ticket);
      expect(response.status).toBe(403);
      expect(await stored()).toEqual(before);
    });

    it('uploads to their own ticket: the document is associated and client-visible', async () => {
      const { response, json } = await createFor('ticket', fx.ticket);
      expect(response.status).toBe(201);
      expect((await put(json.sessionId, 0, 10, 10)).status).toBe(200);
      const completed = await complete(json.sessionId);
      expect(completed.status).toBe(200);
      const { document } = await completed.json();
      expect(await storedDocument(document.document_id)).toMatchObject({ created_by: portalUser.user_id, is_client_visible: true });
      expect(await table('document_associations').where({ document_id: document.document_id }).select('entity_type', 'entity_id'))
        .toEqual([{ entity_type: 'ticket', entity_id: fx.ticket }]);
    }, HOOK_TIMEOUT);

    it('is refused at complete when the ticket has moved to another client', async () => {
      const ticketId = await addTicket(randomUUID(), fx.client);
      const { response, json } = await createFor('ticket', ticketId);
      expect(response.status).toBe(201);
      expect((await put(json.sessionId, 0, 10, 10)).status).toBe(200);
      await table('tickets').where({ ticket_id: ticketId }).update({ client_id: otherClient });
      const before = await stored();

      const completed = await complete(json.sessionId);

      expect(completed.status).toBe(403);
      expect(await stored()).toEqual(before);
      expect((await abort(json.sessionId)).status).toBe(204);
    }, HOOK_TIMEOUT);
  });

  it('requires target update permission even when document creation is allowed', async () => {
    const before = await tenantDb(db, fx.tenant).table('document_upload_sessions').select('session_id');
    auth.denied.add('ticket:update');

    const denied = await create(13 * MiB);

    expect(denied.response.status).toBe(403);
    expect(denied.json.error.code).toBe('FORBIDDEN');
    expect(await tenantDb(db, fx.tenant).table('document_upload_sessions').select('session_id')).toEqual(before);

    auth.denied.clear();
    const allowed = await create(13 * MiB);
    expect(allowed.response.status).toBe(201);
    expect(await row(allowed.json.sessionId)).toMatchObject({ status: 'active', entity_id: fx.ticket });
    expect((await abort(allowed.json.sessionId)).status).toBe(204);
  });

  /** A migration-source session: no target entity, and a purpose the body states. */
  const createMigrationSource = async (size: number, fileName = 'companies.csv') => {
    const response = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName, mimeType: 'application/x-not-believed', size, purpose: 'migration-source' },
    }));
    return { response, json: await response.clone().json() };
  };

  it('completes a migration source into a system-artifact file with no document', async () => {
    // The tenant's document-type allowlist has no CSV in it; a migration source
    // is not a document and does not consult it.
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = 'image/*,application/pdf';
    process.env.STORAGE_S3_ALLOWED_MIME_TYPES = 'image/*,application/pdf';
    clearCachedStorageConfig();
    try {
      const { response, json } = await createMigrationSource(64);
      expect(response.status).toBe(201);
      const session = await row(json.sessionId);
      // The purpose is stored, the target is empty, and the type came from the
      // extension rather than the request's own claim.
      expect(session).toMatchObject({
        purpose: 'migration-source', entity_type: null, entity_id: null,
        mime_type: 'text/csv', document_id: null, file_id: null,
      });

      expect((await put(json.sessionId, 0, 64, 64)).status).toBe(200);
      const completed = await complete(json.sessionId);
      expect(completed.status).toBe(200);
      const body = await completed.json();
      expect(body.purpose).toBe('migration-source');
      expect(body.document).toBeUndefined();
      expect(body.file).toMatchObject({ file_name: 'companies.csv', mime_type: 'text/csv', file_size: 64 });

      const stored = await row(json.sessionId);
      expect(stored).toMatchObject({ status: 'completed', document_id: null, file_id: body.file.file_id });
      const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: body.file.file_id }).first();
      expect(Number(file.file_size)).toBe(64);
      // Nothing was filed as a document, and no preview job was queued for one.
      expect(await tenantDb(db, fx.tenant).table('documents').where({ file_id: body.file.file_id })).toHaveLength(0);
      expect(jobs.scheduleJob).not.toHaveBeenCalled();
      // Staged migration files must never trigger tenant workflows.
      expect(events.workflow).not.toHaveBeenCalled();

      // Completing again returns the same file instead of storing the bytes twice.
      const again = await complete(json.sessionId);
      expect(again.status).toBe(200);
      const againBody = await again.json();
      expect(againBody.alreadyCompleted).toBe(true);
      expect(againBody.file.file_id).toBe(body.file.file_id);
      expect(events.workflow).not.toHaveBeenCalled();
      expect(await tenantDb(db, fx.tenant).table('external_files').where({ original_name: 'companies.csv' })).toHaveLength(1);
    } finally {
      delete process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES;
      delete process.env.STORAGE_S3_ALLOWED_MIME_TYPES;
      clearCachedStorageConfig();
    }
  }, HOOK_TIMEOUT);

  it('accepts every migration source format, refuses anything else, and keeps the storage size limit', async () => {
    for (const name of ['companies.csv', 'Customers.xlsx', 'TicketsView.json', 'export.amp']) {
      const { response, json } = await createMigrationSource(32, name);
      expect(response.status, name).toBe(201);
      expect((await abort(json.sessionId)).status).toBe(204);
    }
    const script = await createMigrationSource(32, 'payload.sh');
    expect(script.response.status).toBe(415);
    expect(script.json.error.code).toBe('UPLOAD_TYPE_NOT_ALLOWED');

    // The same single storage limit documents get, not a second ceiling.
    const policy = await getUploadPolicy();
    const tooBig = await createMigrationSource(policy.maxFileSize + 1);
    expect(tooBig.response.status).toBe(413);
    expect(tooBig.json.error.code).toBe('UPLOAD_TOO_LARGE');
    expect(tooBig.json.error.maxFileSize).toBe(policy.maxFileSize);

    // A misspelled purpose is refused rather than quietly treated as a document
    // upload, which would apply document authorization and the type allowlist.
    for (const purpose of ['migration_source', 'migration-sources', '', 7]) {
      const refused = await createUploadHandler(request('POST', '/api/documents/uploads', {
        json: { fileName: 'companies.csv', mimeType: 'text/csv', size: 32, purpose },
      }));
      expect(refused.status, String(purpose)).toBe(400);
      expect((await refused.json()).error.code).toBe('INVALID_REQUEST');
    }

    // A migration source has nothing to attach to; asking for a target is a 400.
    const targeted = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName: 'companies.csv', mimeType: 'text/csv', size: 32, purpose: 'migration-source', entityType: 'ticket', entityId: fx.ticket },
    }));
    expect(targeted.status).toBe(400);
  }, HOOK_TIMEOUT);

  it('refuses a migration-source session without import_export:manage', async () => {
    auth.denied.add('import_export:manage');
    const refused = await createMigrationSource(32);
    expect(refused.response.status).toBe(403);

    // The document path is unaffected by the import permission.
    const document = await create(10);
    expect(document.response.status).toBe(201);
    expect((await abort(document.json.sessionId)).status).toBe(204);
  });

  const createRecordsImport = async (body: object = {}) => {
    const response = await createUploadHandler(request('POST', '/api/documents/uploads', {
      json: { fileName: 'clients.csv', mimeType: 'text/plain', size: 64, purpose: 'records-import', recordType: 'clients', ...body },
    }));
    return { response, json: await response.clone().json() };
  };

  it('completes a records import into a file that only its import may read', async () => {
    const { response, json } = await createRecordsImport();
    expect(response.status).toBe(201);
    expect(await row(json.sessionId)).toMatchObject({ purpose: 'records-import', entity_type: null, mime_type: 'text/csv' });
    expect((await put(json.sessionId, 0, 64, 64)).status).toBe(200);
    const body = await (await complete(json.sessionId)).json();
    expect(body).toMatchObject({ purpose: 'records-import', file: { file_name: 'clients.csv', mime_type: 'text/csv' } });
    expect(body.document).toBeUndefined();
    expect(await row(json.sessionId)).toMatchObject({ status: 'completed', file_id: body.file.file_id });
    const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: body.file.file_id }).first();
    expect(file.metadata).toMatchObject({ recordsImport: true });
    expect(await tenantDb(db, fx.tenant).table('documents').where({ file_id: body.file.file_id })).toHaveLength(0);
    expect((await (await complete(json.sessionId)).json()).file.file_id).toBe(body.file.file_id);
  }, HOOK_TIMEOUT);

  it('refuses a records import without the right to create those records, for an unknown type and for other files', async () => {
    expect((await createRecordsImport({ fileName: 'clients.xlsx' })).response.status).toBe(415);
    expect((await createRecordsImport({ entityType: 'client', entityId: fx.ticket })).response.status).toBe(400);
    expect((await createRecordsImport({ recordType: 'nothing' })).response.status).toBe(403);
    expect((await createRecordsImport({ recordType: undefined })).response.status).toBe(403);
    auth.denied.add('client:create');
    expect((await createRecordsImport()).response.status).toBe(403);
    // Not the permission of the Migrations screen.
    auth.denied.clear();
    auth.denied.add('import_export:manage');
    expect((await createRecordsImport()).response.status).toBe(201);
  });

  it('records a document upload with the document purpose and still produces a document', async () => {
    const { json } = await create(10);
    expect(await row(json.sessionId)).toMatchObject({ purpose: 'document' });
    expect((await put(json.sessionId, 0, 10, 10)).status).toBe(200);
    const completed = await complete(json.sessionId);
    expect(completed.status).toBe(200);
    const body = await completed.json();
    expect(body.purpose).toBe('document');
    expect(body.file).toBeUndefined();
    expect(await storedDocument(body.document.document_id)).toMatchObject({ tenant: fx.tenant });
    expect(events.workflow).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'FILE_UPLOADED' }));
  }, HOOK_TIMEOUT);

  it('completes into a ticket document with its association, queuing previews once', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    await uploadAll(id);

    const completed = await complete(id);
    expect(completed.status).toBe(200);
    const body = await completed.json();
    expect(body.alreadyCompleted).toBe(false);
    const document = body.document;
    expect(document).toMatchObject({ document_name: 'big.bin', mime_type: MIME, file_size: 13 * MiB });
    expect(await storedDocument(document.document_id)).toMatchObject({ created_by: fx.uploader, tenant: fx.tenant });

    const association = await tenantDb(db, fx.tenant).table('document_associations')
      .where({ document_id: document.document_id }).first();
    expect(association).toMatchObject({ entity_type: 'ticket', entity_id: fx.ticket });
    const storedDoc = await storedDocument(document.document_id);
    const file = await tenantDb(db, fx.tenant).table('external_files').where({ file_id: storedDoc.file_id }).first();
    expect(Number(file.file_size)).toBe(13 * MiB);
    expect(file.storage_path).toBe(storedDoc.storage_path);

    const stored = await row(id);
    expect(stored.status).toBe('completed');
    expect(stored.document_id).toBe(document.document_id);
    expect(jobs.scheduleJob).toHaveBeenCalledTimes(1);
    expect(jobs.scheduleJob).toHaveBeenCalledWith(
      'generate-document-previews',
      { tenantId: fx.tenant, documentId: document.document_id },
      { userId: fx.uploader },
    );

    // A completed upload accepts no more chunks and cannot be aborted.
    expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(409);
    expect((await abort(id)).status).toBe(409);
  }, HOOK_TIMEOUT);

  it('creates no second document when complete is repeated or raced', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    await uploadAll(id);

    const [a, b] = await Promise.all([complete(id), complete(id)]);
    const outcomes = [a, b];
    const okBodies = await Promise.all(outcomes.filter((r) => r.status === 200).map((r) => r.json()));
    expect(okBodies.length).toBeGreaterThanOrEqual(1);
    for (const r of outcomes.filter((x) => x.status !== 200)) expect(r.status).toBe(409);

    const again = await complete(id);
    expect(again.status).toBe(200);
    const againBody = await again.json();
    expect(againBody.alreadyCompleted).toBe(true);
    for (const ok of okBodies) expect(ok.document.document_id).toBe(againBody.document.document_id);

    const stored = await row(id);
    const docs = await tenantDb(db, fx.tenant).table('documents').where({ file_id: (await storedDocument(againBody.document.document_id)).file_id });
    expect(docs).toHaveLength(1);
    expect(stored.document_id).toBe(againBody.document.document_id);
    expect(jobs.scheduleJob).toHaveBeenCalledTimes(1);
  }, HOOK_TIMEOUT);

  it('refuses to complete an upload that is not fully committed', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(200);
    const response = await complete(id);
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('UPLOAD_INCOMPLETE');
    expect((await row(id)).status).toBe('active');
  }, HOOK_TIMEOUT);

  it('aborts: the provider session is gone, the row is aborted, and repeating DELETE is safe', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(200);

    expect((await abort(id)).status).toBe(204);
    expect((await row(id)).status).toBe('aborted');
    expect((await abort(id)).status).toBe(204);
    expect((await abort(id)).status).toBe(204);

    expect((await head(id)).status).toBe(410);
    expect((await put(id, 5 * MiB, 5 * MiB, 13 * MiB)).status).toBe(410);
    expect((await complete(id)).status).toBe(410);
    if (providerType === 's3') {
      const handle = (await row(id)).write_handle;
      const listed = await s3!.send(new ListMultipartUploadsCommand({ Bucket: handle.bucket, Prefix: handle.key }));
      expect((listed.Uploads ?? []).filter((u) => u.UploadId === handle.uploadId)).toHaveLength(0);
    }
  }, HOOK_TIMEOUT);

  it('sweeps an expired session: marks it expired and aborts the provider session', async () => {
    const { json } = await create(13 * MiB);
    const id = json.sessionId;
    expect((await put(id, 0, 5 * MiB, 13 * MiB)).status).toBe(200);
    const { json: fresh } = await create(13 * MiB);

    await tenantDb(db, fx.tenant).table('document_upload_sessions')
      .where({ session_id: id }).update({ expires_at: new Date(Date.now() - 60_000) });
    const result = await expireUploadSessions(db, fx.tenant);
    expect(result.expired).toBe(1);

    expect((await row(id)).status).toBe('expired');
    expect((await row(fresh.sessionId)).status).toBe('active');
    expect((await head(id)).status).toBe(410);
    expect((await put(id, 5 * MiB, 5 * MiB, 13 * MiB)).status).toBe(410);
    if (providerType === 's3') {
      const handle = (await row(id)).write_handle;
      const listed = await s3!.send(new ListMultipartUploadsCommand({ Bucket: handle.bucket, Prefix: handle.key }));
      expect((listed.Uploads ?? []).filter((u) => u.UploadId === handle.uploadId)).toHaveLength(0);
    }
    // Sweeping again finds nothing.
    expect((await expireUploadSessions(db, fx.tenant)).expired).toBe(0);
  }, HOOK_TIMEOUT);

  it('logs provider abort errors and keeps sweeping', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await create(13 * MiB)).json.sessionId);
    await tenantDb(db, fx.tenant).table('document_upload_sessions')
      .whereIn('session_id', ids).update({ expires_at: new Date(Date.now() - 60_000) });
    const real = await StorageProviderFactory.createProvider();
    let calls = 0;
    const flaky = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'abortWrite') {
          return async (handle: any) => {
            calls += 1;
            if (calls === 1) throw new Error('storage unavailable');
            return target.abortWrite(handle);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as StorageProviderInterface;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await expireUploadSessions(db, fx.tenant, { provider: flaky });
    errors.mockRestore();
    expect(result).toEqual({ expired: 3, abortFailures: 1 });
    for (const id of ids) expect((await row(id)).status).toBe('expired');
    expect(calls).toBe(3);
  }, HOOK_TIMEOUT);
});
