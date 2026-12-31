import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CONVERSATION_FILE_MAX_BYTES, conversationFileUploadLimit, snapshotConversationFile, assertConversationFilePath, conversationFilePath,
  registerConversationFileOwner, getConversationFileOwner, unregisterConversationFileOwner, describeConversationFile,
  assertConversationFileBytes, sha256Hex,
} from '../files';
import { createConversationFileDownloadHandler, conversationFileResponseHeaders } from '../files/download';

const id = () => crypto.randomUUID();

describe('limits', () => {
  it('named constants and body-limit helper (parity with the co-managed helper)', () => {
    expect(CONVERSATION_FILE_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(conversationFileUploadLimit('20mb')).toBe(20 * 1024 * 1024 - 65536);
    expect(conversationFileUploadLimit('100mb')).toBe(26_214_400);
    expect(conversationFileUploadLimit('garbage')).toBe(0);
  });
});

describe('snapshot', () => {
  it('validates and hashes; boundary size passes, one over fails', () => {
    const ok = snapshotConversationFile({ fileName: 'a.txt', mimeType: 'Text/Plain', content: new Uint8Array(CONVERSATION_FILE_MAX_BYTES) });
    expect(ok.size).toBe(CONVERSATION_FILE_MAX_BYTES); expect(ok.mimeType).toBe('text/plain');
    for (const bad of [{ fileName: '', mimeType: 'text/plain' }, { fileName: 'a/b', mimeType: 'text/plain' }, { fileName: 'a', mimeType: 'nope' }])
      expect(() => snapshotConversationFile({ ...bad, content: new Uint8Array(1) })).toThrowError(expect.objectContaining({ code: 'INVALID_FILE' }));
    expect(() => snapshotConversationFile({ fileName: 'a', mimeType: 'text/plain', content: new Uint8Array(CONVERSATION_FILE_MAX_BYTES + 1) })).toThrowError(expect.objectContaining({ code: 'INVALID_FILE' }));
  });
  it('derives and asserts the storage path; verifies bytes', () => {
    const tenant = id(), file_id = id();
    expect(() => assertConversationFilePath({ tenant, file_id, storage_path: conversationFilePath(tenant, file_id) })).not.toThrow();
    expect(() => assertConversationFilePath({ tenant, file_id, storage_path: '../../etc/passwd' })).toThrowError(expect.objectContaining({ code: 'FILE_NOT_FOUND' }));
    const content = new TextEncoder().encode('x');
    expect(() => assertConversationFileBytes(content, { size: 1, contentHash: sha256Hex(content) })).not.toThrow();
    expect(() => assertConversationFileBytes(content, { size: 1, contentHash: sha256Hex('y') })).toThrowError(expect.objectContaining({ code: 'FILE_CONTENT_MISMATCH' }));
  });
  it('descriptor carries no path, url or bytes', () => {
    const d = describeConversationFile({ tenant: id(), file_id: id(), file_name: 'a', mime_type: 'text/plain', file_size: 3, content_hash: 'a'.repeat(64) });
    expect(Object.keys(d).sort()).toEqual(['contentHash', 'fileId', 'fileName', 'mimeType', 'size', 'tenant']);
  });
});

describe('owner registry', () => {
  it('validates owner type, is process-global, and unknown types are absent', () => {
    const adapter = { canRead: async () => true, canWrite: async () => true };
    expect(() => registerConversationFileOwner('Bad Type', adapter)).toThrow();
    expect(() => registerConversationFileOwner('half_open', { canWrite: async () => true } as never)).toThrow();
    expect(getConversationFileOwner('half_open')).toBeUndefined();
    registerConversationFileOwner('unit_owner', adapter);
    expect(getConversationFileOwner('unit_owner')).toBe(adapter);
    expect(unregisterConversationFileOwner('unit_owner')).toBe(true);
    expect(getConversationFileOwner('unit_owner')).toBeUndefined();
  });
});

it('keeps reviewed publication unavailable without an edition registration', async () => {
  const { bindReviewedConversationPublisher, getConversationKind, INTERNAL_CONVERSATION_KIND } = await import('../server');
  expect(getConversationKind('email')).toBeUndefined();
  expect(() => bindReviewedConversationPublisher(INTERNAL_CONVERSATION_KIND))
    .toThrowError(expect.objectContaining({ code: 'CONVERSATION_KIND_UNAVAILABLE' }));
});

describe('download route adapter', () => {
  const deps = (guard: () => Response | null) => {
    const getDb = vi.fn(); const resolveActor = vi.fn(async () => null); const storage = vi.fn();
    return { handler: createConversationFileDownloadHandler({ guard, resolveActor, getDb, storage }), getDb, resolveActor, storage };
  };
  it('returns 404 with zero session/DB/storage work when the capability guard is closed (R2)', async () => {
    const { handler, getDb, resolveActor, storage } = deps(() => new Response('Not found', { status: 404 }));
    const res = await handler(new Request('http://x/f'), { params: Promise.resolve({ fileId: id() }) });
    expect(res.status).toBe(404);
    expect(getDb).not.toHaveBeenCalled(); expect(resolveActor).not.toHaveBeenCalled(); expect(storage).not.toHaveBeenCalled();
  });
  it('no session is a 404 and touches no database', async () => {
    const { handler, getDb } = deps(() => null);
    expect((await handler(new Request('http://x/f'), { params: { fileId: id() } })).status).toBe(404);
    expect(getDb).not.toHaveBeenCalled();
  });
  it('hardened headers', () => {
    const h = conversationFileResponseHeaders('résumé "x".txt', 4);
    expect(h['Content-Type']).toBe('application/octet-stream'); expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Cache-Control']).toBe('no-store, private'); expect(h['Content-Security-Policy']).toContain('sandbox');
    expect(h['Content-Disposition']).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9");
  });
});

describe('contracts', () => {
  const root = resolve(__dirname, '../../../..');
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === '.next') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out); else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name) && !/\.(test|spec)\./.test(name)) out.push(p);
    }
    return out;
  };
  it('no worker entry statically imports @alga-psa/conversations (workers boot if it fails to resolve)', () => {
    // The export worker has to register the file reader, so its loader may import it lazily.
    const lazyLoader = join(root, 'ee/temporal-workflows/src/activities/co-managed-export-files.ts');
    for (const dir of ['services/workflow-worker/src', 'services/email-service/src', 'ee/temporal-workflows/src']) {
      for (const file of walk(join(root, dir))) {
        const source = readFileSync(file, 'utf8');
        expect(source, file).not.toMatch(/(\bfrom|\brequire\(|^\s*import)\s*['"]@alga-psa\/conversations/m);
        if (file !== lazyLoader) expect(source, file).not.toMatch(/import\(\s*['"]@alga-psa\/conversations/);
      }
    }
  });
  it('the client-safe entry pulls in no server module', () => {
    const src = readFileSync(join(root, 'packages/conversations/src/index.ts'), 'utf8') + readFileSync(join(root, 'packages/conversations/src/limits.ts'), 'utf8')
      + readFileSync(join(root, 'packages/conversations/src/files/errors.ts'), 'utf8');
    expect(src).not.toMatch(/from '(node:crypto|knex|next\/[^']*|@alga-psa\/(db|storage)[^']*)'/);
  });
  it('every exports-map subpath resolves where consumer aliases look (src/<subpath>.ts or src/<subpath>/index.ts)', () => {
    // server/tsconfig.json, next.config.mjs, server/vitest.config.ts and the worker tsconfigs all map
    // `@alga-psa/conversations/<subpath>` to `src/<subpath>`; the exports map must agree with them.
    const pkgDir = join(root, 'packages/conversations');
    const exportsMap = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).exports as Record<string, { import: string }>;
    for (const [subpath, target] of Object.entries(exportsMap)) {
      const sub = subpath === '.' ? '' : subpath.slice(2);
      const conventional = [join(pkgDir, 'src', `${sub}.ts`), join(pkgDir, 'src', sub, 'index.ts')].map(p => resolve(p));
      expect(conventional, `${subpath} -> ${target.import}`).toContain(resolve(pkgDir, target.import));
    }
  });
  it('mounts one route, the session-only file download, and nothing else from server/src/app', () => {
    const files = walk(join(root, 'server/src/app')).filter(f => /route\.tsx?$/.test(f));
    const mounted = files.filter(f => readFileSync(f, 'utf8').includes('@alga-psa/conversations'));
    expect(mounted).toEqual([join(root, 'server/src/app/api/conversation-files/[fileId]/route.ts')]);
    expect(readFileSync(mounted[0], 'utf8')).toContain('createConversationFileDownloadHandler');
  });
});
