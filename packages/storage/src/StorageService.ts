async function loadSharp() {
  try {
    const mod = await import('sharp');
    return (mod as any).default ?? (mod as any);
  } catch (error) {
    throw new Error(
      `Failed to load optional dependency "sharp" (required for image processing). ` +
        `Ensure platform-specific sharp binaries are installed. Original error: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
import { fileTypeFromBuffer } from 'file-type';
import { createHash } from 'node:crypto';
import { Readable } from 'stream';
import { v4 as uuidv4 } from 'uuid';
import { StorageProviderFactory, generateStoragePath } from './StorageProviderFactory';
import { FileStoreModel } from './models/storage';
import { EXPORT_ARTIFACT_METADATA_KEY } from './productArtifacts';
import type { FileStore } from './types/storage';
import { StorageError, type SeekableInput } from './providers/StorageProvider';
import { UploadContentTypeError, isUploadContentTypeError, isUploadSizeLimitError } from './ingest/errors';
import { hasSvgRoot, isUtf8Text, resolveUploadMime } from './ingest/mime';
import { MAX_BUFFERED_IMAGE_BYTES } from './ingest/bufferedCap';
import { normalizeMime } from './config/storage-mime';
import { byteCounter, collect, ingestToWriteSession, runPipeline } from './ingest/pipeline';
import { renderSquareMark, type LogoCropRect } from './imageCrop';
import fs from 'fs';
import { stageFileUpload, deferFileUploadEvents } from './fileUploadTransaction';
import type { Knex } from 'knex';

import {
    validateFileUpload as validateFileConfig,
    validateSystemArtifact,
    getUploadPolicy,
    type StorageArtifactOrigin,
} from './config/storage';

export type SystemArtifactStreamMime =
  | 'application/vnd.alga.amp+zip'
  | 'application/octet-stream'
  | 'application/pdf'
  | 'application/zip'
  | 'application/json'
  | 'application/vnd.sqlite3'
  | 'text/csv';

/**
 * Run the attachment validator for user uploads, or the size-only validator
 * for product-generated artifacts. Omitting `origin` keeps the user-upload
 * allowlist, so a call site that forgets to declare provenance fails closed.
 */
async function validateUpload(origin: StorageArtifactOrigin | undefined, mimeType: string, fileSize: number): Promise<void> {
    if ((origin ?? 'user-upload') === 'system-artifact') {
        await validateSystemArtifact(fileSize);
        return;
    }
    await validateFileConfig(mimeType, fileSize);
}
import { createTenantKnex, runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
// Not from @alga-psa/validation: it is exported as TypeScript source, which the plain-node workers cannot load.
import { isValidUUID } from '@alga-psa/core';
import {
  buildDocumentDeletedPayload,
  buildDocumentUploadedPayload,
  buildFileUploadedPayload,
  buildMediaProcessingSucceededPayload,
} from './workflowEventPayloads';

/** Normalises the accepted inputs to a stream; a Buffer is one chunk. */
function toSourceStream(input: Buffer | Readable): Readable {
  return Buffer.isBuffer(input) ? Readable.from([input]) : input;
}

export interface UploadFileOptions {
      mime_type?: string;
      uploaded_by_id: string;
      metadata?: Record<string, any>;
      isImageAvatar?: boolean;
      isEntityLogo?: boolean;
      // Browser tab icon: raster input is flattened to a 32x32 PNG, SVG/ICO are
      // stored untouched. Takes precedence over isEntityLogo.
      isFavicon?: boolean;
      // Square mark cut from a logo: the chosen zone (fractions of the source)
      // rendered at avatar size. SVG sources are rasterized for this. Takes
      // precedence over every other image branch.
      cropRect?: LogoCropRect;
      // Derived artifacts (e.g. preview/thumbnail regenerations) are not
      // first-class documents. Set this to skip DOCUMENT_UPLOADED /
      // MEDIA_PROCESSING_SUCCEEDED so a preview upload can't re-trigger the
      // workflow that produced it. FILE_UPLOADED still fires (unchanged).
      isDerivedArtifact?: boolean;
      /** Who chose the MIME type. Defaults to `'user-upload'`. */
      origin?: StorageArtifactOrigin;
    }

/** Square canvas every raster favicon is rendered onto. */
const FAVICON_DIMENSION = 32;

function changeFileExtension(filename: string, newExtension: string): string {
  const nameParts = filename.split('.');
  if (nameParts.length > 1) {
    nameParts.pop();
  }
  return `${nameParts.join('.')}.${newExtension}`;
}

/** Export packages have their own permission, expiry and download audit boundary. */
// Narrower than `assertServableFile`: the migration jobs read their own sources
// and packages through this service.
function assertOrdinaryFile(file: FileStore): void {
  if (file.metadata?.[EXPORT_ARTIFACT_METADATA_KEY] === 'tenant-export') {
    throw new Error('Tenant export artifacts require the export download route');
  }
}
 
export class StorageService {
  async getFileReadStream(fileId: string, range?: { start: number; end: number }): Promise<Readable> {
    const { knex } = await createTenantKnex();
    const file = await FileStoreModel.findById(knex, fileId);
    if (!file) {
      throw new Error('File not found');
    }
    assertOrdinaryFile(file);

    const provider = await StorageProviderFactory.createProvider();
    return provider.getReadStream(file.storage_path, range);
  }

  /**
   * Only for the export route after it authorizes the user and checks the job's
   * state/expiry. Bind the file to that job and format as well as the tenant
   * context; generic file APIs must never opt into this access path.
   */
  async getTenantExportArtifactReadStream(fileId: string, exportJobId: string, kind: 'amp' | 'csv'): Promise<Readable> {
    const { knex } = await createTenantKnex();
    const file = await FileStoreModel.findById(knex, fileId);
    if (!file || file.metadata?.alga_artifact !== 'tenant-export'
      || file.metadata.export_job_id !== exportJobId || file.metadata.artifact_kind !== kind) {
      throw new Error('Export artifact not found');
    }
    const provider = await StorageProviderFactory.createProvider();
    return provider.getReadStream(file.storage_path);
  }
    /**
     * Seekable location of a stored file for external tools (ffmpeg): an absolute path (local)
     * or a short-lived presigned URL on the internal endpoint (S3/MinIO). Server-side use only.
     */
    static async getSeekableInput(fileId: string, ttlSeconds = 900): Promise<SeekableInput> {
      const { knex } = await createTenantKnex();
      const file = await FileStoreModel.findById(knex, fileId);
      if (!file) {
        throw new Error('File not found');
      }
      assertOrdinaryFile(file);
      const provider = await StorageProviderFactory.createProvider();
      if (!provider.getSeekableInput) {
        throw new Error('Storage provider does not support seekable input');
      }
      return provider.getSeekableInput(file.storage_path, ttlSeconds);
    }

    /** Store a generated artifact with a product-selected media type. */
    static async uploadStream(
      tenant: string,
      stream: Readable,
      originalName: string,
      options: {
        mime_type: SystemArtifactStreamMime;
        uploaded_by_id: string;
        size: number;
        metadata?: Record<string, any>;
        origin: 'system-artifact';
      }
    ): Promise<FileStore> {
      if (!options.uploaded_by_id) throw new Error('uploaded_by_id is required');
      if (options.origin !== 'system-artifact') {
        throw new UploadContentTypeError('File type not allowed for this stream origin', options.mime_type, undefined);
      }
      await validateSystemArtifact(options.size);
      const provider = await StorageProviderFactory.createProvider();
      const storagePath = generateStoragePath(tenant, '', originalName);
      const fileId = uuidv4();
      await stageFileUpload(tenant, fileId, storagePath);
      const counted = byteCounter(options.size);
      const transfer = runPipeline(stream, counted);
      void transfer.catch(() => undefined);
      let uploaded: Awaited<ReturnType<typeof provider.upload>>;
      try {
        uploaded = await provider.upload(counted, storagePath, {
          mime_type: options.mime_type, size: options.size, origin: 'system-artifact',
        });
        await transfer;
      } catch (error) {
        counted.destroy();
        await transfer.catch(() => undefined);
        throw error;
      }
      if (uploaded.size !== options.size) {
        await provider.delete(uploaded.path);
        throw new Error('Uploaded stream size did not match the declared size');
      }
      const { knex } = await createTenantKnex(tenant);
      // Metadata rides on the insert: a caller that marks what kind of artifact
      // this row is (a tenant export package, say) must never see a window in
      // which the row exists unmarked.
      return await FileStoreModel.create(knex, {
        fileId, file_name: uploaded.path.split('/').pop()!, original_name: originalName,
        mime_type: uploaded.mime_type, file_size: uploaded.size, storage_path: uploaded.path,
        uploaded_by_id: options.uploaded_by_id,
        metadata: options.metadata,
      });
    }

    /** Stream a non-image upload through size/type/hash stages into a provider write session. */
    private static async ingestAndRecord(
      tenant: string,
      fileInput: Buffer | Readable,
      originalName: string,
      declaredMime: string,
      options: UploadFileOptions,
      uploadStartedAtMs: number
    ): Promise<FileStore> {
      const isSystemArtifact = (options.origin ?? 'user-upload') === 'system-artifact';
      const policy = await getUploadPolicy();
      if (!isSystemArtifact) {
        // Fail on the declared type before reading a byte; the bytes are checked by sniffHead.
        await validateUpload(options.origin, declaredMime, 0);
      }
      const provider = await StorageProviderFactory.createProvider();
      const storagePath = generateStoragePath(tenant, '', originalName);
      const fileId = uuidv4();
      await stageFileUpload(tenant, fileId, storagePath);

      const source = toSourceStream(fileInput);
      // A failure in any stage aborts the session: no object, and no row is created below.
      const ingested = await ingestToWriteSession(source, provider, storagePath, {
        maxFileSize: policy.maxFileSize,
        declaredMime,
        allowedMimeTypes: isSystemArtifact ? null : policy.allowedMimeTypes,
      });

      return await StorageService.recordUpload(tenant, {
        fileId,
        storagePath,
        uploadedPath: ingested.upload.path,
        originalName,
        mime: ingested.mime,
        size: ingested.size,
        sha256: ingested.sha256,
      }, options, false, uploadStartedAtMs);
    }

    /** Create the file_stores row (only after the object is committed) and publish workflow events. */
    private static async recordUpload(
      tenant: string,
      stored: {
        fileId: string;
        storagePath: string;
        uploadedPath: string;
        originalName: string;
        mime: string;
        size: number;
        /** Null when the bytes were stored in several requests and never passed through one hash stage. */
        sha256: string | null;
      },
      options: UploadFileOptions & { migrationSource?: boolean },
      isEntityImage: boolean,
      uploadStartedAtMs: number
    ): Promise<FileStore> {
      const { fileId } = stored;
      const { knex } = await createTenantKnex(tenant);
      const fileRecord = await FileStoreModel.create(knex, {
        fileId,
        file_name: stored.storagePath.split('/').pop()!,
        original_name: stored.originalName,
        mime_type: stored.mime,
        file_size: stored.size,
        content_sha256: stored.sha256,
        storage_path: stored.uploadedPath,
        uploaded_by_id: options.uploaded_by_id,
        metadata: options.metadata
      });

      // A staged migration archive must never start tenant file workflows.
      if (options.migrationSource) return fileRecord;
      const publishUploaded = async () => {
        if (!options.isDerivedArtifact) {
          try {
            const uploadedByUserId = isValidUUID(options.uploaded_by_id) ? options.uploaded_by_id : undefined;
            await publishWorkflowEvent({
              eventType: 'DOCUMENT_UPLOADED',
              payload: buildDocumentUploadedPayload({
                documentId: fileRecord.file_id,
                uploadedByUserId,
                uploadedAt: fileRecord.created_at,
                fileName: fileRecord.original_name,
                contentType: fileRecord.mime_type,
                sizeBytes: fileRecord.file_size,
                storageKey: fileRecord.storage_path,
              }),
              ctx: {
                tenantId: tenant,
                occurredAt: fileRecord.created_at,
                actor: uploadedByUserId
                  ? { actorType: 'USER', actorUserId: uploadedByUserId }
                  : { actorType: 'SYSTEM' },
              },
              idempotencyKey: `document_uploaded:${fileRecord.file_id}:${fileRecord.created_at}`,
            });
          } catch (error) {
            console.error('[StorageService] Failed to publish DOCUMENT_UPLOADED workflow event', error);
          }
        }

        try {
          const uploadedByUserId = isValidUUID(options.uploaded_by_id) ? options.uploaded_by_id : undefined;
          await publishWorkflowEvent({
            eventType: 'FILE_UPLOADED',
            payload: buildFileUploadedPayload({
              fileId: fileRecord.file_id,
              uploadedByUserId,
              uploadedAt: fileRecord.created_at,
              fileName: fileRecord.original_name,
              contentType: fileRecord.mime_type,
              sizeBytes: fileRecord.file_size,
              storageKey: fileRecord.storage_path,
            }),
            ctx: {
              tenantId: tenant,
              occurredAt: fileRecord.created_at,
              actor: uploadedByUserId
                ? { actorType: 'USER', actorUserId: uploadedByUserId }
                : { actorType: 'SYSTEM' },
            },
            idempotencyKey: `file_uploaded:${fileRecord.file_id}:${fileRecord.created_at}`,
          });

          if (isEntityImage && !options.isDerivedArtifact) {
            await publishWorkflowEvent({
              eventType: 'MEDIA_PROCESSING_SUCCEEDED',
              payload: buildMediaProcessingSucceededPayload({
                fileId: fileRecord.file_id,
                processedAt: new Date().toISOString(),
                durationMs: Math.max(0, Date.now() - uploadStartedAtMs),
                outputs: [
                  {
                    type: 'entity_image_normalized',
                    contentType: fileRecord.mime_type,
                    fileName: fileRecord.original_name,
                    sizeBytes: fileRecord.file_size,
                  },
                ],
              }),
              ctx: {
                tenantId: tenant,
                occurredAt: new Date().toISOString(),
                actor: uploadedByUserId
                  ? { actorType: 'USER', actorUserId: uploadedByUserId }
                  : { actorType: 'SYSTEM' },
              },
              idempotencyKey: `media_processing_succeeded:entity_image:${fileRecord.file_id}:${fileRecord.created_at}`,
            });
          }
        } catch (error) {
          console.error('[StorageService] Failed to publish FILE_UPLOADED/MEDIA_PROCESSING_SUCCEEDED workflow event', error);
        }

      };
      if (!deferFileUploadEvents(fileId, publishUploaded)) await publishUploaded();
      return fileRecord;
    }

    /**
     * Record (and publish the upload events for) an object whose bytes were already committed by a
     * provider write session, e.g. a resumable chunked upload. The caller owns validation: the size
     * and MIME were checked while the chunks streamed in. No content hash is recorded because the
     * bytes arrived in separate requests.
     *
     * `isDerivedArtifact` is for bytes that are deliberately not a document — a
     * generated preview, say: the file is recorded and FILE_UPLOADED still
     * fires, but DOCUMENT_UPLOADED does not, because a tenant workflow on
     * "Document Uploaded" would otherwise run for something no documents row
     * will ever describe.
     */
    static async recordCommittedUpload(
      tenant: string,
      stored: { storagePath: string; originalName: string; mime: string; size: number },
      options: { uploaded_by_id: string; metadata?: Record<string, any>; isDerivedArtifact?: boolean; migrationSource?: boolean }
    ): Promise<FileStore> {
      if (!options.uploaded_by_id) throw new Error('uploaded_by_id is required');
      return StorageService.recordUpload(tenant, {
        fileId: uuidv4(),
        storagePath: stored.storagePath,
        uploadedPath: stored.storagePath,
        originalName: stored.originalName,
        mime: stored.mime,
        size: stored.size,
        sha256: null,
      }, options, false, Date.now());
    }

    static async uploadFile(
    tenant: string,
    fileInput: Buffer | Readable,
    originalName: string,
    options: UploadFileOptions
  ) {
    try {
      if (!options.uploaded_by_id) {
        throw new Error('uploaded_by_id is required');
      }

      const uploadStartedAtMs = Date.now();

      if (!(fileInput instanceof Buffer) && !(fileInput instanceof Readable)) {
        throw new Error('Invalid file input type. Must be Buffer or Readable stream.');
      }

      const originalMimeType = options.mime_type || 'application/octet-stream';

      const isEntityImage = options.isImageAvatar ||
        (options.metadata?.context &&
         ['user_avatar', 'contact_avatar', 'client_logo'].includes(options.metadata.context));

      if (!isEntityImage) {
        return await StorageService.ingestAndRecord(tenant, fileInput, originalName, originalMimeType, options, uploadStartedAtMs);
      }

      // Avatars, logos, favicons and crops are buffered on purpose (sharp needs the whole
      // image), explicitly and capped, rather than by an unbounded stream read.
      const sourceStream = toSourceStream(fileInput);
      const collector = collect(MAX_BUFFERED_IMAGE_BYTES);
      await runPipeline(sourceStream, collector);
      const fileBuffer = collector.buffer();
      const fileSize = fileBuffer.length;

      await validateUpload(options.origin, originalMimeType, fileSize);

      let processedBuffer = fileBuffer;
      let processedMimeType = originalMimeType;
      let processedOriginalName = originalName;
      let processedFileSize = fileSize;

      // --- Image Processing Logic ---
      {
        // SVGs are text/XML-based so fileTypeFromBuffer cannot detect them.
        // Check extension and content to identify SVGs.
        const isSvg = originalName.toLowerCase().endsWith('.svg') ||
          normalizeMime(originalMimeType) === 'image/svg+xml';
        const detectedType = isSvg ? undefined : await fileTypeFromBuffer(fileBuffer);
        const declared = normalizeMime(originalMimeType);
        if (isSvg && (!hasSvgRoot(fileBuffer) || !isUtf8Text(fileBuffer) || (declared !== 'image/svg+xml' && declared !== 'application/octet-stream'))) {
          throw new UploadContentTypeError('File content does not match the declared SVG type', originalMimeType, undefined);
        }
        if (!isSvg) {
          const policy = await getUploadPolicy();
          resolveUploadMime(originalMimeType, detectedType?.mime, policy.allowedMimeTypes);
        }

        if (options.cropRect) {
          if (!isSvg) {
            if (!detectedType || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(detectedType.mime)) {
              throw new Error('Invalid file format. Only JPEG, PNG, GIF, WebP, SVG are allowed for avatars/logos.');
            }
          }
          // The output is WebP, so the source check below never sees an SVG's own type.
          if (isSvg) await validateUpload(options.origin, 'image/svg+xml', fileSize);
          const sharp = await loadSharp();
          processedBuffer = await renderSquareMark(sharp, fileBuffer, options.cropRect, isSvg);
          processedMimeType = 'image/webp';
          processedFileSize = processedBuffer.length;
          processedOriginalName = changeFileExtension(originalName, 'webp');
        } else if (isSvg) {
          // SVGs are vector and don't need raster processing — store as-is
          processedBuffer = fileBuffer;
          processedMimeType = 'image/svg+xml';
          processedFileSize = fileBuffer.length;
        } else if (options.isFavicon) {
          const icoMimeTypes = ['image/x-icon', 'image/vnd.microsoft.icon'];

          if (detectedType && icoMimeTypes.includes(detectedType.mime)) {
            // An .ico is already an icon container at the sizes its author chose.
            processedBuffer = fileBuffer;
            processedMimeType = detectedType.mime;
            processedFileSize = fileBuffer.length;
          } else {
            const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

            if (!detectedType || !allowedMimeTypes.includes(detectedType.mime)) {
              throw new Error('Invalid file format. Only PNG, ICO, SVG, JPEG, GIF, WebP are allowed for favicons.');
            }

            const sharp = await loadSharp();
            // Browsers accept PNG favicons, so a single 32x32 PNG is enough and
            // keeps every raster source (including a wide one) uncropped.
            processedBuffer = await sharp(fileBuffer)
              .resize(FAVICON_DIMENSION, FAVICON_DIMENSION, {
                fit: 'contain',
                background: { r: 0, g: 0, b: 0, alpha: 0 },
              })
              .png()
              .toBuffer();

            processedMimeType = 'image/png';
            processedFileSize = processedBuffer.length;
            processedOriginalName = changeFileExtension(originalName, 'png');
          }
        } else {
          const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

          if (!detectedType || !allowedMimeTypes.includes(detectedType.mime)) {
            throw new Error('Invalid file format. Only JPEG, PNG, GIF, WebP, SVG are allowed for avatars/logos.');
          }

          const sharp = await loadSharp();
          // Logos must preserve their aspect ratio — a wide wordmark was being
          // center-cropped to a 256px-wide square (alga0002162). Avatars keep the
          // square cover-crop so they fill circular/framed slots cleanly.
          const LOGO_MAX_DIMENSION = 1024;
          // A logo also has to survive an email: Outlook renders no WebP, so a
          // logo is stored as PNG (alpha preserved) and needs no transcode at
          // send time. Avatars never leave the browser, so they stay WebP.
          processedBuffer = options.isEntityLogo
            ? await sharp(fileBuffer)
                .resize(LOGO_MAX_DIMENSION, LOGO_MAX_DIMENSION, {
                  fit: 'inside',
                  withoutEnlargement: true,
                })
                .png()
                .toBuffer()
            : await sharp(fileBuffer)
                .resize(256, 256, {
                  fit: 'cover',
                  withoutEnlargement: true,
                })
                .webp({ quality: 85 })
                .toBuffer();

          processedMimeType = options.isEntityLogo ? 'image/png' : 'image/webp';
          processedFileSize = processedBuffer.length;

          processedOriginalName = changeFileExtension(originalName, options.isEntityLogo ? 'png' : 'webp');
        }
      }
      // The allowlist judges what the user sent, never a format the product converted it to.
      const isConverted = processedBuffer !== fileBuffer;
      if (isConverted) {
        await validateSystemArtifact(processedFileSize);
        const actualMimeType = (await fileTypeFromBuffer(processedBuffer))?.mime;
        if (actualMimeType !== processedMimeType) {
          throw new UploadContentTypeError('Converted image does not match its type', processedMimeType, actualMimeType);
        }
      } else {
        // Stored as sent (SVG, ICO): still the user's bytes, checked under their real type.
        await validateUpload(options.origin, processedMimeType, processedFileSize);
      }

      const provider = await StorageProviderFactory.createProvider();

      const storagePath = generateStoragePath(tenant, '', processedOriginalName);

      const fileId = uuidv4();
      await stageFileUpload(tenant, fileId, storagePath);
      const uploadResult = await provider.upload(processedBuffer, storagePath, {
        mime_type: processedMimeType,
        // Tells the provider the product chose this type, so it enforces size only.
        ...(isConverted ? { origin: 'system-artifact' as const } : options.origin && { origin: options.origin }),
      });

      return await StorageService.recordUpload(tenant, {
        fileId,
        storagePath,
        uploadedPath: uploadResult.path,
        originalName: processedOriginalName,
        mime: processedMimeType,
        size: processedFileSize,
        sha256: createHash('sha256').update(processedBuffer).digest('hex'),
      }, options, !!isEntityImage, uploadStartedAtMs);
    } catch (error) {
      console.error("Error in uploadFile:", error);
      if (error instanceof StorageError) {
        throw error; // Re-throw specific storage errors
      }
      if (isUploadSizeLimitError(error) || isUploadContentTypeError(error)) {
        throw error; // Keep the stable code/status so entry points can map to 413 / 415
      }
      // Add specific error handling for sharp errors if needed
      if (error instanceof Error && error.message.includes('Input buffer contains unsupported image format')) {
          throw new StorageError(
            'Unsupported image format provided.',
            'UNSUPPORTED_IMAGE_FORMAT',
            'StorageService',
            'upload',
            false,
            error
          );
      }
      throw new Error('Failed to upload file: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

    static async downloadFile(file_id: string): Promise<{
      buffer: Buffer;
      metadata: {
        original_name: string;
        mime_type: string;
        size: number;
      }
    }> {
        try {
            // Get file record
            const { knex } = await createTenantKnex();
            const fileRecord = await FileStoreModel.findById(knex, file_id);
            if (!fileRecord) {
                throw new Error('File not found');
            }
            assertOrdinaryFile(fileRecord);

            // Get storage provider
            const provider = await StorageProviderFactory.createProvider();

            // Download file from storage provider
            const buffer = await provider.download(fileRecord.storage_path);

            return {
                buffer,
                metadata: {
                    original_name: fileRecord.original_name,
                    mime_type: fileRecord.mime_type,
                    size: fileRecord.file_size
                },
            };
        } catch (error) {
            if (error instanceof StorageError) {
                throw error;
            }
            throw new Error('Failed to download file: ' + (error as Error).message);
        }
    }

    /**
     * Delete a product-generated artifact: the object and its `file_stores`
     * row, with no `DOCUMENT_DELETED` workflow event. The upload side
     * (`uploadStream` with `origin: 'system-artifact'`) publishes no document
     * event either, so an artifact that was never a document does not announce
     * its deletion to the document indexer or to tenant workflow triggers.
     *
     * The tenant is a parameter, not an inherited async context: the callers are
     * background sweeps (maintenance fan-out calls its handlers directly), and a
     * row read with no tenant in context throws instead of deleting anything.
     * Returns false when there is no such row left to delete, so an idempotent
     * caller can tell "already gone" from "could not be deleted".
     */
    static async deleteSystemArtifact(
        tenant: string,
        file_id: string,
        deleted_by_id: string,
        transaction?: Knex.Transaction
    ): Promise<boolean> {
        try {
            return await runWithTenant(tenant, async () => {
                const { knex: connection } = await createTenantKnex(tenant);
                const knex = transaction ?? connection;
                const fileRecord = await FileStoreModel.findById(knex, file_id);
                if (!fileRecord) return false;
                const provider = await StorageProviderFactory.createProvider();
                // Both supported providers treat deleting an absent path as a success.
                await provider.delete(fileRecord.storage_path);
                await FileStoreModel.softDelete(knex, file_id, deleted_by_id);
                return true;
            });
        } catch (error) {
            if (error instanceof StorageError) {
                throw error;
            }
            throw new Error('Failed to delete file: ' + (error as Error).message);
        }
    }

    /**
     * A file marked `kept_for_quotes` stays: a sent quote keeps its picture when the document is
     * replaced, deleted or previewed again. The quote code clears the mark after the last line that
     * shows the file, and then deletes it. The mark alone decides: older previews have no metadata of
     * their own, and some are the uploaded file itself.
     */
    static async deleteFile(file_id: string, deleted_by_id: string, transaction?: Knex.Transaction): Promise<void> {
        try {
            // Get file record
            const { knex: connection, tenant } = await createTenantKnex();
            const knex = transaction ?? connection;
            const fileRecord = await FileStoreModel.findById(knex, file_id);
            if (!fileRecord) {
                throw new Error('File not found');
            }
            assertOrdinaryFile(fileRecord);

            const removed = await withTransaction(knex, async (trx) => {
                // Waits for a quote line that is taking this file right now, then reads its mark.
                const current = await tenantDb(trx, fileRecord.tenant).table<FileStore>('external_files')
                    .where({ file_id, is_deleted: false })
                    .forUpdate()
                    .first('metadata');
                if (!current || current.metadata?.kept_for_quotes) return false;
                const provider = await StorageProviderFactory.createProvider();
                await provider.delete(fileRecord.storage_path);
                await FileStoreModel.softDelete(trx, file_id, deleted_by_id);
                return true;
            });
            if (removed) await this.publishFileDeleted(knex, fileRecord, deleted_by_id, tenant!);
        } catch (error) {
            if (error instanceof StorageError) {
                throw error;
            }
            throw new Error('Failed to delete file: ' + (error as Error).message);
        }
    }

    private static async publishFileDeleted(
        knex: Knex | Knex.Transaction,
        fileRecord: FileStore,
        deleted_by_id: string,
        tenant: string,
    ): Promise<void> {
        const file_id = fileRecord.file_id;
        try {
          const deletedRecord = await FileStoreModel.findById(knex, file_id);
          const deletedAt = deletedRecord?.deleted_at ?? new Date().toISOString();
          const deletedByUserId = isValidUUID(deleted_by_id) ? deleted_by_id : undefined;

          await publishWorkflowEvent({
            eventType: 'DOCUMENT_DELETED',
            payload: buildDocumentDeletedPayload({
              documentId: fileRecord.file_id,
              deletedByUserId,
              deletedAt,
            }),
            ctx: {
              tenantId: tenant!,
              occurredAt: deletedAt,
              actor: deletedByUserId
                ? { actorType: 'USER', actorUserId: deletedByUserId }
                : { actorType: 'SYSTEM' },
            },
            idempotencyKey: `document_deleted:${fileRecord.file_id}:${deletedAt}`,
          });
        } catch (error) {
          console.error('[StorageService] Failed to publish DOCUMENT_DELETED workflow event', error);
        }
    }

    static async validateFileUpload(
        tenant: string,
        mime_type: string,
        file_size: number
    ): Promise<void> {
        await validateFileConfig(mime_type, file_size);
    }

    static async createDocumentSystemEntry(options: {
      fileId: string;
      category: string;
      metadata: Record<string, unknown>;
    }): Promise<void> {
      try {
        const { knex } = await createTenantKnex();
        await FileStoreModel.createDocumentSystemEntry(knex, options);
      } catch (error) {
        throw new Error('Failed to create document system entry: ' + (error as Error).message);
      }
    }

    static async getFileMetadata(fileId: string): Promise<FileStore> {
      try {
        const { knex } = await createTenantKnex();
        const file = await FileStoreModel.findById(knex, fileId);
        if (!file) {
          throw new Error('File not found');
        }
        assertOrdinaryFile(file);
        return file;
      } catch (error) {
        throw new Error('Failed to get file metadata: ' + (error as Error).message);
      }
    }

    static async updateFileMetadata(fileId: string, metadata: Record<string, unknown>): Promise<void> {
      try {
        const { knex } = await createTenantKnex();
        const file = await FileStoreModel.findById(knex, fileId);
        if (!file) throw new Error('File not found');
        assertOrdinaryFile(file);
        await FileStoreModel.updateMetadata(knex, fileId, metadata);
      } catch (error) {
        throw new Error('Failed to update file metadata: ' + (error as Error).message);
      }
    }

    static async storePDF(
      invoiceId: string,
      invoiceNumber: string,
      buffer: Buffer,
      metadata: Record<string, any>
    ) {
        const { tenant } = await createTenantKnex();

        if (!tenant) {
            throw new Error('No tenant found');
        }

        return this.uploadFile(
            tenant,
            buffer,
            `invoice_${invoiceNumber}.pdf`,
            {
                mime_type: 'application/pdf',
                uploaded_by_id: metadata.uploaded_by_id || 'system',
                metadata: {
                    ...metadata,
                    invoice_id: invoiceId
                }
            }
        );
    }
}
