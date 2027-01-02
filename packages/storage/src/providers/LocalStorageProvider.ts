import { resolveMimeForBuffer } from '../ingest/mime';
import { MAX_BUFFERED_IMAGE_BYTES } from '../ingest/bufferedCap';
import { isUploadContentTypeError } from '../ingest/errors';
import { SNIFF_HEAD_BYTES } from '../ingest/pipeline';
import { DEFAULT_MAX_FILE_SIZE_BYTES } from '../config/storage';
import { Readable } from 'stream';
import path from 'path';
import { promises as fs } from 'fs';
import { createReadStream } from 'fs';
import { randomUUID } from 'crypto';
import { Buffer } from 'buffer';
import { LocalProviderConfig, StorageCapabilities } from '../types/storage';
import {
    BaseStorageProvider,
    UploadResult,
    StorageError,
    RangeOptions,
    type SeekableInput,
    type LocalWriteSessionHandle,
    type PartReceipt,
    type WriteSessionHandle,
    type WriteSessionOptions,
} from './StorageProvider';

const STAGING_ROOT = '.alga-upload-staging';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class LocalStorageProvider extends BaseStorageProvider {
    private readonly basePath: string;
    private readonly maxFileSize: number;

    constructor(config: LocalProviderConfig) {
        super('local', config);
        this.basePath = config.basePath;
        this.maxFileSize = Number.isSafeInteger(config.maxFileSize) && config.maxFileSize >= 0
            ? config.maxFileSize
            : DEFAULT_MAX_FILE_SIZE_BYTES;
    }

    /**
     * Local write sessions store each part in its own sidecar file `<partialPath>.<n>`
     * (fsync'd before the receipt is returned). Parts have variable sizes and arrive in any
     * order, so a byte offset cannot be derived from the part number; sidecars need no offset.
     * completeWrite concatenates the sidecars in part order into `<partialPath>`, fsyncs it and
     * renames it over the final path atomically. Everything is derived from the handle plus
     * basePath, so a fresh instance can resume.
     */
    protected async doBeginWrite(storagePath: string, options: WriteSessionOptions): Promise<LocalWriteSessionHandle> {
        const relPath = this.toRelative(storagePath);
        const sessionDir = path.join(STAGING_ROOT, randomUUID());
        const partialPath = path.join(sessionDir, 'assembled');
        await fs.mkdir(path.dirname(this.resolveRelative(relPath)), { recursive: true });
        const root = path.join(this.basePath, STAGING_ROOT);
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        if (!(await fs.lstat(root)).isDirectory()) {
            throw this.writeError('INVALID_WRITE_HANDLE', 'Invalid local staging root');
        }
        await fs.mkdir(path.join(this.basePath, sessionDir), { mode: 0o700 });
        return { provider: 'local', path: relPath, partialPath, mimeType: options.mimeType, metadata: options.metadata, origin: options.origin };
    }

    protected async doWritePart(
        handle: WriteSessionHandle,
        partNumber: number,
        part: Readable | Buffer,
        size: number,
        signal?: AbortSignal
    ): Promise<Partial<PartReceipt>> {
        const { partialPath } = this.localHandle(handle);
        const { partial } = await this.openSessionState(partialPath);
        const sidecar = `${partial}.${partNumber}`;
        if (size > this.maxFileSize) throw this.writeError('FILE_TOO_LARGE', 'Part exceeds the upload size limit');
        const file = await fs.open(sidecar, 'w');
        let written = 0;
        try {
            const chunks: Iterable<Buffer | string> | AsyncIterable<Buffer | string> = Buffer.isBuffer(part) ? [part] : part;
            for await (const raw of chunks) {
                signal?.throwIfAborted();
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                if (written + chunk.length > size) {
                    throw this.writeError('PART_SIZE_MISMATCH', `Part ${partNumber} exceeded its declared size`);
                }
                let offset = 0;
                while (offset < chunk.length) {
                    const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
                    offset += bytesWritten;
                }
                written += chunk.length;
            }
            if (written !== size) {
                throw this.writeError('PART_SIZE_MISMATCH', `Part ${partNumber} declared ${size} bytes but ${written} were received`);
            }
            await file.sync();
        } catch (error) {
            await file.close().catch(() => undefined);
            await fs.unlink(sidecar).catch(() => undefined);
            throw error;
        }
        await file.close();
        return {};
    }

    protected async doCompleteWrite(handle: WriteSessionHandle, parts: PartReceipt[]): Promise<UploadResult> {
        const local = this.localHandle(handle);
        const { partial, publicationMarker, readyToPublish } = await this.openSessionState(local.partialPath);
        const finalPath = this.resolveRelative(local.path);
        const sessionDir = path.dirname(partial);
        let total = 0;
        let mime = local.mimeType || 'application/octet-stream';

        try {
            const expectedSize = parts.reduce((size, part) => size + part.size, 0);
            if (expectedSize > this.maxFileSize) {
                throw this.writeError('FILE_TOO_LARGE', 'Assembled file exceeds the upload size limit');
            }
            // Once ready to publish, only rename may remove the assembled file.
            // Retrying after a transient failure reuses it, while a successful
            // rename consumes it even if removing the staging directory fails.
            const out = await fs.open(partial, readyToPublish ? 'r+' : 'w+').catch((error) => {
                if (readyToPublish && error.code === 'ENOENT') {
                    throw this.writeError('WRITE_SESSION_PUBLISHED', 'Write session has already published its file');
                }
                throw error;
            });
            try {
                await out.truncate(0);
                for (const part of parts) {
                    const sidecar = `${partial}.${part.partNumber}`;
                    const stats = await fs.lstat(sidecar).catch(() => null);
                    if (!stats?.isFile() || stats.size !== part.size) {
                        throw this.writeError('INVALID_PARTS', `Part ${part.partNumber} is missing or does not match its receipt`);
                    }
                    for await (const chunk of createReadStream(sidecar)) {
                        const buf = chunk as Buffer;
                        total += buf.length;
                        if (total > expectedSize) {
                            throw this.writeError('INVALID_PARTS', 'Assembled file exceeds its receipted size');
                        }
                        let offset = 0;
                        while (offset < buf.length) {
                            const { bytesWritten } = await out.write(buf, offset, buf.length - offset);
                            offset += bytesWritten;
                        }
                    }
                }
                if (total !== expectedSize) {
                    throw this.writeError('INVALID_PARTS', 'Assembled file does not match its receipted size');
                }
                const allowlist = this.config.allowedMimeTypes;
                if (local.origin !== 'system-artifact' && allowlist && !allowlist.some((type) => type.trim() === '*/*')) {
                    const head = Buffer.alloc(Math.min(total, SNIFF_HEAD_BYTES));
                    const { bytesRead } = await out.read(head, 0, head.length, 0);
                    mime = (await resolveMimeForBuffer(
                        mime,
                        head.subarray(0, bytesRead),
                        allowlist,
                        total > bytesRead,
                        // A genuine entity image can have a root tag beyond the sniff window.
                        () => createReadStream(partial, { start: bytesRead, end: MAX_BUFFERED_IMAGE_BYTES - 1 }),
                    )).mime;
                }
                await out.sync();
            } finally {
                await out.close();
            }
            if (!readyToPublish) await fs.writeFile(publicationMarker, '', { flag: 'wx' });
            await fs.rename(partial, finalPath);
        } catch (error) {
            const failedValidation = isUploadContentTypeError(error) ||
                (error instanceof StorageError && ['FILE_TOO_LARGE', 'INVALID_PARTS'].includes(error.code));
            if (failedValidation) {
                await fs.rm(sessionDir, { recursive: true, force: true });
            }
            throw error;
        }
        // Retire the handle before recursively removing files. If removal
        // fails partway, it cannot erase the marker from a resumable session.
        const retired = path.join(path.dirname(sessionDir), `completed-${path.basename(sessionDir)}`);
        try {
            await fs.rename(sessionDir, retired);
            await fs.rm(retired, { recursive: true, force: true });
        } catch (error) {
            console.warn('Published local upload staging cleanup failed', {
                code: error instanceof Error && 'code' in error ? error.code : undefined,
            });
        }

        return { path: local.path, size: total, mime_type: mime, metadata: local.metadata };
    }

    protected async doAbortWrite(handle: WriteSessionHandle): Promise<void> {
        const { partialPath } = this.localHandle(handle);
        const partial = await this.stagedFile(partialPath, true);
        await fs.rm(path.dirname(partial), { recursive: true, force: true });
    }

    private async openSessionState(partialPath: string) {
        const partial = await this.stagedFile(partialPath).catch((error) => {
            if (error.code === 'ENOENT') {
                throw this.writeError('WRITE_SESSION_CLOSED', 'Write session staging directory is missing');
            }
            throw error;
        });
        const publicationMarker = path.join(path.dirname(partial), 'ready-to-publish');
        const exists = (file: string) => fs.stat(file).then(() => true, (error) => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
        const readyToPublish = await exists(publicationMarker);
        // A failed rename leaves the assembled file in place for retry.
        if (readyToPublish && !(await exists(partial))) {
            throw this.writeError('WRITE_SESSION_PUBLISHED', 'Write session has already published its file');
        }
        return { partial, publicationMarker, readyToPublish };
    }

    private async stagedFile(partialPath: string, allowMissing = false): Promise<string> {
        const partial = path.join(this.basePath, partialPath);
        for (const directory of [path.join(this.basePath, STAGING_ROOT), path.dirname(partial)]) {
            const stats = await fs.lstat(directory).catch((error) => {
                if (allowMissing && error.code === 'ENOENT') return undefined;
                throw error;
            });
            if (stats && !stats.isDirectory()) {
                throw this.writeError('INVALID_WRITE_HANDLE', 'Invalid local staging directory');
            }
        }
        return partial;
    }

    /** Normalises a caller-supplied storage path to a path relative to basePath, rejecting escapes. */
    private toRelative(storagePath: string): string {
        if (typeof storagePath !== 'string' || !storagePath) {
            throw this.writeError('INVALID_WRITE_HANDLE', 'Storage path is required');
        }
        const resolved = path.resolve(this.basePath, `.${path.sep}${storagePath}`);
        const rel = path.relative(path.resolve(this.basePath), resolved);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || this.isStagingPath(rel)) {
            throw new StorageError('Invalid path: Path traversal detected', 'PATH_TRAVERSAL', 'local', 'upload', false);
        }
        return rel;
    }

    private resolveRelative(relPath: string): string {
        if (path.isAbsolute(relPath)) {
            throw new StorageError('Invalid path: absolute paths are not allowed', 'PATH_TRAVERSAL', 'local', 'upload', false);
        }
        return path.join(path.resolve(this.basePath), this.toRelative(relPath));
    }

    private localHandle(handle: WriteSessionHandle): LocalWriteSessionHandle {
        const h = handle as LocalWriteSessionHandle;
        if (typeof h.path !== 'string' || typeof h.partialPath !== 'string') {
            throw this.writeError('INVALID_WRITE_HANDLE', 'Local write session handle requires path and partialPath');
        }
        const [root, sessionId, file, ...rest] = h.partialPath.split(path.sep);
        if (this.toRelative(h.path) !== h.path || root !== STAGING_ROOT ||
            !UUID.test(sessionId ?? '') || file !== 'assembled' || rest.length) {
            throw this.writeError('INVALID_WRITE_HANDLE', 'Local write session handle paths are invalid');
        }
        return h;
    }

    getCapabilities(): StorageCapabilities {
        return {
            supportsBuckets: false,
            supportsStreaming: true,
            supportsMetadata: true,
            supportsTags: false,
            supportsVersioning: false,
            maxFileSize: this.maxFileSize,
            allowedMimeTypes: this.config.allowedMimeTypes
        };
    } 

    async download(storagePath: string): Promise<Buffer> {
        try {
            const fullPath = this.resolveRelative(this.toRelative(storagePath));
            
            if (!await this.exists(storagePath)) {
                throw new Error('File not found');
            }

            return await fs.readFile(fullPath);
        } catch (error) {
            this.handleError('download', error);
        }
    }

    async delete(storagePath: string): Promise<void> {
        try {
            const fullPath = this.resolveRelative(this.toRelative(storagePath));
            
            if (!await this.exists(storagePath)) {
                return; // File doesn't exist, consider delete successful
            }

            // Leave the parent available for sessions still staging their parts.
            await fs.unlink(fullPath);
        } catch (error) {
            this.handleError('delete', error);
        }
    }

    async exists(storagePath: string): Promise<boolean> {
        try {
            const fullPath = this.resolveRelative(this.toRelative(storagePath));
            await fs.access(fullPath);
            return true;
        } catch {
            return false;
        }
    }

    async listFiles(prefix: string): Promise<string[]> {
        try {
            const fullPath = path.resolve(path.join(this.basePath, prefix));
            const relative = path.relative(path.resolve(this.basePath), fullPath);
            if (this.isStagingPath(relative)) return [];
            if (relative) this.toRelative(relative);
            const entries = await fs.readdir(fullPath, { withFileTypes: true });
            
            const files: string[] = [];
            for (const entry of entries) {
                if (!relative && entry.name === STAGING_ROOT) continue;
                const entryPath = path.join(prefix, entry.name);
                if (entry.isFile()) {
                    files.push(entryPath);
                } else if (entry.isDirectory()) {
                    const subFiles = await this.listFiles(entryPath);
                    files.push(...subFiles);
                }
            }
            
            return files;
        } catch (error) {
            if (error instanceof Error) {
                this.handleError('list', error);
            }
            return [];
        }
    }

    async getReadStream(storagePath: string, range?: RangeOptions): Promise<Readable> {
        try {
            const fullPath = this.resolveRelative(this.toRelative(storagePath));
            
            if (!await this.exists(storagePath)) {
                throw new Error('File not found');
            }

            if (range) {
                // Create a read stream with the specified range
                return createReadStream(fullPath, {
                    start: range.start,
                    end: range.end
                });
            } else {
                // Create a read stream for the entire file
                return createReadStream(fullPath);
            }
        } catch (error) {
            this.handleError('download', error);
        }
    }

    async getSeekableInput(storagePath: string, _ttlSeconds: number): Promise<SeekableInput> {
        // Stored paths are rooted ("/<tenant>/<file>"): join them under basePath like every other
        // method here (path.resolve would discard basePath), then make the result absolute.
        const fullPath = this.resolveRelative(this.toRelative(storagePath));
        if (!await this.exists(storagePath)) {
            throw new StorageError('File not found', 'NOT_FOUND', 'local', 'download');
        }
        return { kind: 'file', path: fullPath };
    }

    async getMetadata(storagePath: string): Promise<Record<string, string>> {
        try {
            const fullPath = this.resolveRelative(this.toRelative(storagePath));
            const stats = await fs.stat(fullPath);
            
            return {
                size: stats.size.toString(),
                created: stats.birthtime.toISOString(),
                modified: stats.mtime.toISOString(),
            };
        } catch (error) {
            this.handleError('metadata', error);
        }
    }

    private isStagingPath(relative: string): boolean {
        return relative === STAGING_ROOT || relative.startsWith(`${STAGING_ROOT}${path.sep}`);
    }
}
