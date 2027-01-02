import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * These tests exercise the IMAP/in-app artifact pipeline end to end at the
 * module boundary: the shared storage policy (mocked to mirror
 * packages/storage/src/config/storage.ts), the attachment ledger, the document
 * rows, and the internal system trail comment.
 */

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const tables = new Map<string, Row[]>();
  const comments: Row[] = [];
  const uploads: Row[] = [];
  // Injected storage-policy behaviour: a thrown error exercises the
  // infrastructure-failure classification without a real broken import.
  const storageState = {
    policyError: null as Error | null,
    artifactError: null as Error | null,
    uploadPolicyError: null as Error | null,
    policyCalls: [] as Array<{ mimeType: string; fileSize: number }>,
    artifactCalls: [] as number[],
  };

  const getTable = (name: string): Row[] => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };

  const uniqueKeys: Record<string, string[]> = {
    email_processed_attachments: ['provider_id', 'email_id', 'attachment_id'],
  };

  function makeBuilder(tableName: string) {
    const conditions: Array<[string, any]> = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: any = null;
    let wantFirst = false;
    let selectedCols: string[] | null = null;
    const orderSpecs: Array<[string, string]> = [];

    const matches = (row: Row) =>
      conditions.every(([col, val]) => (val === '__NOT_NULL__' ? row[col] != null : row[col] === val));

    const execute = async (): Promise<any> => {
      const table = getTable(tableName);

      if (op === 'insert') {
        const rows = Array.isArray(payload) ? payload : [payload];
        const keys = uniqueKeys[tableName];
        for (const row of rows) {
          if (keys) {
            const duplicate = table.find((existing) => keys.every((k) => existing[k] === row[k]));
            if (duplicate) {
              const error: any = new Error('duplicate key value violates unique constraint');
              error.code = '23505';
              throw error;
            }
          }
          table.push({ ...row });
        }
        return rows.length;
      }

      let rows = table.filter(matches);

      if (orderSpecs.length > 0) {
        rows = [...rows].sort((a, b) => {
          for (const [col, dir] of orderSpecs) {
            if (a[col] === b[col]) continue;
            const cmp = a[col] > b[col] ? 1 : -1;
            return dir === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
      }

      if (op === 'update') {
        for (const row of rows) Object.assign(row, payload);
        return rows.length;
      }

      const projected = selectedCols
        ? rows.map((row) => {
            const out: Row = {};
            for (const col of selectedCols!) {
              const asMatch = col.match(/^(.*?)\s+as\s+(.*)$/i);
              out[asMatch ? asMatch[2].trim() : col] = row[asMatch ? asMatch[1].trim() : col];
            }
            return out;
          })
        : rows.map((row) => ({ ...row }));

      return wantFirst ? projected[0] : projected;
    };

    const builder: any = {
      select(...cols: any[]) {
        selectedCols = cols.length ? cols.map(String) : null;
        return builder;
      },
      where(arg1: any, arg2?: any) {
        if (typeof arg1 === 'string') conditions.push([arg1, arg2]);
        else for (const [key, value] of Object.entries(arg1)) conditions.push([key, value]);
        return builder;
      },
      andWhere(arg1: any, arg2?: any) {
        return builder.where(arg1, arg2);
      },
      whereNotNull(col: string) {
        conditions.push([col, '__NOT_NULL__']);
        return builder;
      },
      whereRaw() {
        // The trail-marker predicate is exercised via the metadata marker; the
        // in-memory store has no JSON query engine, so raw predicates are
        // treated as always-true and the marker is checked by `first()`.
        return builder;
      },
      orderBy(col: string, dir = 'asc') {
        orderSpecs.push([col, String(dir).toLowerCase()]);
        return builder;
      },
      first(...cols: any[]) {
        if (cols.length) builder.select(...cols);
        wantFirst = true;
        return execute();
      },
      insert(data: any) {
        op = 'insert';
        payload = data;
        return execute();
      },
      update(data: any) {
        op = 'update';
        payload = data;
        return execute();
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      },
    };
    return builder;
  }

  const knex: any = (name: string) => makeBuilder(name);
  knex.table = (name: string) => makeBuilder(name);
  knex.transaction = async (callback: any) => callback(knex);
  knex.raw = async () => undefined;
  knex.fn = { now: () => new Date() };

  return { knex, tables, comments, uploads, getTable, storageState };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async () => ''),
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async () => '',
    getTenantSecret: async () => '',
  })),
  secretProvider: { getSecret: vi.fn(async () => '') },
}));

// No co-managed capability is served: `shared_it` cannot be held, which is the tenant these tests describe.
vi.mock('@alga-psa/core/capability', () => ({
  serves: vi.fn(async () => ({ served: false })),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => conn,
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => h.knex,
}));

vi.mock('../tenantAdminTransaction', () => ({
  withTenantAdminTransaction: async (_tenantId: string, callback: any, existing?: any) =>
    callback(existing ?? h.knex, h.knex),
}));

vi.mock('../../../models/ticketModel', () => ({
  TicketModel: {
    createComment: async (input: any, tenant: string) => {
      const commentId = `comment-${h.comments.length + 1}`;
      h.comments.push({ ...input, tenant, comment_id: commentId });
      h.getTable('comments').push({
        comment_id: commentId,
        ticket_id: input.ticket_id,
        note: input.content,
        metadata: input.metadata ? JSON.stringify(input.metadata) : null,
        is_internal: input.is_internal,
        author_type: input.author_type,
      });
      return { comment_id: commentId };
    },
  },
}));

const durable = vi.hoisted(() => ({
  transitions: [] as Array<Record<string, any>>,
  emailData: null as any,
}));

vi.mock('../inboundEmailDurableStore', () => ({
  claimArtifact: async (_db: unknown, args: { artifact_key: string }) => ({
    claimed: true,
    row: { artifact_key: args.artifact_key, source_attachment_id: args.artifact_key, lease_token: 't', lease_version: 1, attempt_count: 1 },
  }),
  getArtifact: async () => null,
  reclaimArtifact: async () => ({ claimed: false }),
  getInbox: async () => ({
    tenant: 'tenant-1', provider_id: 'provider-1', provider_type: 'imap', source_object_key: 'k', source_sha256: 'x',
    status: 'succeeded', outcome_kind: 'replied', ticket_id: 'ticket-1', comment_id: null,
  }),
  getDurableLeaseTtlMs: () => 1000,
  getDurableMaxAttempts: () => 5,
  transitionArtifact: async (_db: unknown, args: Record<string, any>) => {
    durable.transitions.push(args);
    return true;
  },
}));
vi.mock('../inboundEmailSourceStager', () => ({
  readStagedSourceMime: async () => Buffer.from(''),
  parseStagedMimeIntoEmailDetails: async () => ({ emailData: durable.emailData }),
}));

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function fakeStorageModule() {
  const allowedMimeTypes = () =>
    (process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES || '*/*').split(',').map((value) => value.trim());
  const maxFileSize = () => Number(process.env.STORAGE_LOCAL_MAX_FILE_SIZE || '524288000');

  const validateFileUpload = async (mimeType: string, fileSize: number) => {
    h.storageState.policyCalls.push({ mimeType, fileSize });
    if (h.storageState.policyError) throw h.storageState.policyError;
    if (fileSize > maxFileSize()) {
      throw new Error(`File size exceeds limit of ${maxFileSize()} bytes`);
    }
    // The real matcher, so the label check here ignores `;` parameters as production does.
    const { isMimeAllowed } = await import('../../../../packages/storage/src/config/storage-mime');
    if (!isMimeAllowed(allowedMimeTypes(), mimeType)) throw new Error('File type not allowed');
  };

  const getUploadPolicy = async () => {
    if (h.storageState.uploadPolicyError) throw h.storageState.uploadPolicyError;
    return { maxFileSize: maxFileSize(), allowedMimeTypes: allowedMimeTypes() };
  };

  const validateSystemArtifact = async (fileSize: number) => {
    h.storageState.artifactCalls.push(fileSize);
    if (h.storageState.artifactError) throw h.storageState.artifactError;
    if (fileSize > maxFileSize()) {
      throw new Error(`File size exceeds limit of ${maxFileSize()} bytes`);
    }
  };

  // A write-session provider: persisted artifacts reach it through the streaming ingest.
  const createProvider = async () => ({
    beginWrite: async (path: string, options?: { mimeType?: string }) => ({ provider: 'local', path, partialPath: path, mimeType: options?.mimeType, written: 0 }),
    writePart: async (handle: any, partNumber: number, part: Buffer, size: number, opts?: { final?: boolean }) => {
      handle.written += size;
      return { partNumber, size, final: Boolean(opts?.final) };
    },
    completeWrite: async (handle: any) => {
      h.uploads.push({ path: handle.path, size: handle.written, mime: handle.mimeType });
      return { path: handle.path, size: handle.written, mime_type: handle.mimeType };
    },
    abortWrite: async () => undefined,
  });

  const generateStoragePath = (tenant: string, _base: string, filename: string) =>
    `test/${tenant}/${filename}`;

  return {
    getStorageConfig: async () => ({
      defaultProvider: 'local',
      providers: {
        local: { maxFileSize: maxFileSize(), allowedMimeTypes: allowedMimeTypes() },
      },
    }),
    validateFileUpload,
    validateSystemArtifact,
    getUploadPolicy,
    StorageProviderFactory: { createProvider },
    generateStoragePath,
  };
}

// The production code loads the narrow `config/storage` subpath so the built
// email-service worker can resolve it; mock that exact module, not the barrel.
vi.mock('@alga-psa/storage/config/storage', () => {
  const module = fakeStorageModule();
  return {
    getStorageConfig: module.getStorageConfig,
    validateFileUpload: module.validateFileUpload,
    validateSystemArtifact: module.validateSystemArtifact,
    getUploadPolicy: module.getUploadPolicy,
  };
});
vi.mock('@alga-psa/storage/StorageProviderFactory', () => {
  const module = fakeStorageModule();
  return {
    StorageProviderFactory: module.StorageProviderFactory,
    generateStoragePath: module.generateStoragePath,
  };
});

function seedTables() {
  h.tables.clear();
  h.comments.length = 0;
  h.uploads.length = 0;
  h.storageState.policyError = null;
  h.storageState.artifactError = null;
  h.storageState.uploadPolicyError = null;
  h.storageState.policyCalls.length = 0;
  h.storageState.artifactCalls.length = 0;
  h.tables.set('users', [{ user_id: 'system-user', created_at: '2020-01-01T00:00:00.000Z' }]);
  for (const table of [
    'email_processed_attachments',
    'external_files',
    'documents',
    'document_associations',
    'document_folders',
    'document_default_folders',
    'comments',
    'email_providers',
  ]) {
    h.tables.set(table, []);
  }
}

function buildEmailData(overrides: Partial<any> = {}) {
  return {
    id: 'email-voicemail@example.test',
    provider: 'imap',
    providerId: 'provider-1',
    tenant: 'tenant-1',
    receivedAt: '2026-01-01T00:00:00.000Z',
    from: { email: 'phone-system@example.test' },
    to: [{ email: 'support@example.test' }],
    subject: 'New voicemail',
    body: { text: 'Voicemail attached', html: undefined },
    attachments: [],
    ...overrides,
  } as any;
}

function wavAttachment() {
  return {
    id: 'attachment-wav-1',
    name: 'voicemail.wav',
    contentType: 'audio/wav',
    size: 12,
    content: Buffer.from('RIFF....WAVE').toString('base64'),
  };
}

async function run(overrides: Partial<any> = {}) {
  const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
  return processInboundEmailArtifactsBestEffort({
    tenantId: 'tenant-1',
    providerId: 'provider-1',
    ticketId: 'ticket-1',
    scopeLabel: 'new-ticket',
    emailData: buildEmailData(overrides),
  });
}

describe('processInboundEmailArtifactsBestEffort — inbound upload policy', () => {
  beforeEach(() => {
    seedTables();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('persists an audio attachment as a downloadable ticket document under the default policy', async () => {
    await run({ attachments: [wavAttachment()] });

    const documents = h.getTable('documents');
    const wavDocument = documents.find((doc) => doc.mime_type === 'audio/wav');
    expect(wavDocument).toBeTruthy();
    expect(wavDocument.file_id).toBeTruthy();
    expect(wavDocument.storage_path).toBeTruthy();

    const association = h.getTable('document_associations').find(
      (row) => row.document_id === wavDocument.document_id
    );
    expect(association).toMatchObject({ entity_id: 'ticket-1', entity_type: 'ticket' });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed).toMatchObject({ processing_status: 'success' });
    expect(processed.file_id).toBe(wavDocument.file_id);

    // No trail comment for a successful attachment.
    expect(h.comments).toHaveLength(0);
  });

  it('skips a disallowed audio attachment and posts exactly one internal system comment', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    await run({ attachments: [wavAttachment()] });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed.processing_status).toBe('skipped');
    expect(String(processed.error_message)).toContain('attachment_type_not_allowed:audio/wav');

    expect(h.getTable('documents').some((doc) => doc.mime_type === 'audio/wav')).toBe(false);
    // The raw .eml is a system artifact: a restrictive user allow-list must not
    // suppress the archive, and it must not appear as a trail skip.
    expect(h.getTable('documents').some((doc) => doc.mime_type === 'message/rfc822')).toBe(true);

    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]).toMatchObject({
      is_internal: true,
      author_type: 'system',
      is_system_generated: true,
    });
    expect(h.comments[0].content).toContain('voicemail.wav');
    expect(h.comments[0].content).toContain('attachment_type_not_allowed:audio/wav');
    // Author display is covered by tickets/lib/commentAuthorResolution.test.ts.
  });

  it('skips a genuinely oversized attachment as attachment_too_large and lists it in the trail', async () => {
    vi.stubEnv('STORAGE_LOCAL_MAX_FILE_SIZE', '10');

    await run({ attachments: [wavAttachment()] });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed.processing_status).toBe('skipped');
    expect(processed.error_message).toBe('attachment_too_large:12');

    expect(h.comments).toHaveLength(1);
    expect(h.comments[0].content).toContain('voicemail.wav');
    expect(h.comments[0].content).toContain('attachment_too_large:12');
  });

  it('skips an attachment over the named inbound cap even though the provider max is larger', async () => {
    // Provider max is 500 MB here; the inbound cap (MAX_ATTACHMENT_BYTES, 100 MiB) is what applies.
    const { MAX_ATTACHMENT_BYTES } = await import('../inboundEmailArtifactHelpers');
    const oversize = MAX_ATTACHMENT_BYTES + 1;

    await run({ attachments: [{ ...wavAttachment(), size: oversize }] });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed.processing_status).toBe('skipped');
    expect(processed.error_message).toBe(`attachment_too_large:${oversize}`);
    expect(h.uploads.filter((u) => u.path.endsWith('voicemail.wav'))).toHaveLength(0);
    expect(h.comments[0].content).toContain('voicemail.wav');
  });

  it('keeps a MIME-wrapped base64 attachment just under the cap (whitespace is not counted)', async () => {
    vi.stubEnv('STORAGE_LOCAL_MAX_FILE_SIZE', '12');
    const wrapped = Buffer.from('RIFF....WAVE').toString('base64').replace(/(.{4})/g, '$1\r\n');

    await run({ attachments: [{ ...wavAttachment(), size: 12, content: wrapped }] });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed.processing_status).toBe('success');
    expect(h.uploads.filter((u) => u.path.endsWith('voicemail.wav'))).toHaveLength(1);
  });

  it('skips an attachment whose real bytes exceed the cap although its declared size was small', async () => {
    vi.stubEnv('STORAGE_LOCAL_MAX_FILE_SIZE', '8');

    // Declared 4 bytes, actually 12: the provider max (8) is the effective cap, checked on the decoded byte count.
    await run({ attachments: [{ ...wavAttachment(), size: 4 }] });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed.processing_status).toBe('skipped');
    expect(processed.error_message).toBe('attachment_too_large:12');
    expect(h.uploads.filter((u) => u.path.endsWith('voicemail.wav'))).toHaveLength(0);
  });

  it('marks an arbitrary validator failure as failed (not skipped, not too_large) and reports the real error', async () => {
    h.storageState.policyError = new Error('storage config unavailable');

    await run({ attachments: [wavAttachment()] });

    const processed = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-wav-1'
    );
    expect(processed.processing_status).toBe('failed');
    expect(processed.error_message).toBe('storage config unavailable');
    expect(String(processed.error_message)).not.toContain('too_large');
    expect(String(processed.error_message)).not.toContain('not_allowed');

    expect(h.comments).toHaveLength(1);
    expect(h.comments[0].content).toContain('storage config unavailable');
  });

  it('reports an original-email infrastructure failure in the trail instead of silently omitting it', async () => {
    h.storageState.artifactError = new Error('artifact storage unavailable');

    await run({ attachments: [wavAttachment()] });

    const original = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === '__original_email_source__'
    );
    expect(original.processing_status).toBe('failed');
    expect(original.error_message).toBe('artifact storage unavailable');

    expect(h.comments).toHaveLength(1);
    expect(h.comments[0].content).toContain('original-email');
    expect(h.comments[0].content).toContain('artifact storage unavailable');
  });

  it('does not duplicate the trail comment when the same email is processed again', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    await run({ attachments: [wavAttachment()] });
    await run({ attachments: [wavAttachment()] });

    expect(h.comments).toHaveLength(1);
  });

  it('never suppresses the original .eml archive for a restrictive user allow-list', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    await run({ attachments: [wavAttachment()] });

    const emlDocument = h.getTable('documents').find((doc) => doc.mime_type === 'message/rfc822');
    expect(emlDocument).toBeTruthy();
    expect(emlDocument.file_id).toBeTruthy();
  });

  it('preserves inline CID image dedup without emitting a trail comment', async () => {
    const result = await run({
      body: { text: '', html: '<p><img src="cid:inline-image-1" /></p>' },
      attachments: [
        {
          id: 'attachment-inline-1',
          name: 'signature.png',
          contentType: 'image/png',
          size: PNG.length,
          contentId: '<inline-image-1>',
          isInline: true,
          content: PNG.toString('base64'),
        },
      ],
    });

    expect(result.embeddedImageUrlMappings).toHaveLength(1);
    expect(result.embeddedImageUrlMappings[0]).toMatchObject({
      source: 'cid',
      reference: 'inline-image-1',
    });

    const base = h.getTable('email_processed_attachments').find(
      (row) => row.attachment_id === 'attachment-inline-1'
    );
    expect(base.processing_status).toBe('skipped');
    expect(String(base.error_message)).toContain('Inline/CID');

    expect(h.comments).toHaveLength(0);
  });
  it('serves a body-embedded image to the readers of that body, but not the sender\'s file attachments', async () => {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      ticketId: 'ticket-1',
      scopeLabel: 'new-ticket',
      clientVisibleAttachments: false,
      clientVisibleEmbeddedImages: true,
      emailData: buildEmailData({
        body: { text: '', html: '<p><img src="cid:inline-image-1" /></p>' },
        attachments: [
          {
            id: 'attachment-inline-1',
            name: 'screenshot.png',
            contentType: 'image/png',
            size: PNG.length,
            contentId: '<inline-image-1>',
            isInline: true,
            content: PNG.toString('base64'),
          },
          wavAttachment(),
        ],
      }),
    });

    const documents = h.getTable('documents');
    expect(documents.find((doc) => doc.mime_type === 'image/png')?.is_client_visible).toBe(true);
    expect(documents.find((doc) => doc.mime_type === 'audio/wav')?.is_client_visible).toBe(false);

    const embedded = h.getTable('email_processed_attachments').find(
      (row) => String(row.attachment_id).startsWith('embedded-cid-')
    );
    expect(embedded.content_id).toBe('inline-image-1');
  });

  it('keeps every artifact of an internal note staff-only, even in a client-visible folder', async () => {
    h.getTable('document_folders').push({
      tenant: 'tenant-1', folder_id: 'folder-1', folder_path: '/Tickets/Attachments', entity_id: 'ticket-1', entity_type: 'ticket', is_client_visible: true,
    });
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    const input = { tenantId: 'tenant-1', providerId: 'provider-1', ticketId: 'ticket-1', scopeLabel: 'reply' as const, clientVisibleAttachments: true };

    await processInboundEmailArtifactsBestEffort({ ...input, staffOnly: true, emailData: buildEmailData({ attachments: [wavAttachment()] }) });

    const documents = h.getTable('documents');
    expect(documents.map((doc) => doc.mime_type).sort()).toEqual(['audio/wav', 'message/rfc822']);
    expect(documents.map((doc) => doc.is_client_visible)).toEqual([false, false]);
  });

  it('files an emailed file as organization_private/false, without rejecting it, when the target folder is shared_it and the customer has no seat arrangement', async () => {
    h.getTable('document_folders').push({
      tenant: 'tenant-1', folder_id: 'folder-it', folder_path: '/Tickets/Attachments', entity_id: 'ticket-1', entity_type: 'ticket',
      audience: 'shared_it', is_client_visible: false,
    });
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');

    await expect(
      processInboundEmailArtifactsBestEffort({
        tenantId: 'tenant-1', providerId: 'provider-1', ticketId: 'ticket-1', scopeLabel: 'reply',
        emailData: buildEmailData({ attachments: [wavAttachment()] }),
      }),
    ).resolves.not.toThrow();

    const documents = h.getTable('documents');
    const wav = documents.find((doc) => doc.mime_type === 'audio/wav');
    expect(wav).toBeTruthy();
    expect(wav).toMatchObject({ audience: 'organization_private', is_client_visible: false });
    // Nothing is refused: every stored artifact is staff-only, none is shared_it or client-visible.
    expect(documents.length).toBeGreaterThan(0);
    for (const doc of documents) expect(doc).toMatchObject({ audience: 'organization_private', is_client_visible: false });
    expect(h.getTable('email_processed_attachments').find((row) => row.attachment_id === 'attachment-wav-1')).toMatchObject({ processing_status: 'success' });
  });

  it('never asks who may read an embedded image when the body embeds none', async () => {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    const whoMayRead = vi.fn(async () => true);

    await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      ticketId: 'ticket-1',
      scopeLabel: 'reply',
      clientVisibleEmbeddedImages: whoMayRead,
      emailData: buildEmailData({ attachments: [wavAttachment()] }),
    });

    expect(whoMayRead).not.toHaveBeenCalled();
  });

  it('keeps an embedded image staff-only when its visibility cannot be read', async () => {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      ticketId: 'ticket-1',
      scopeLabel: 'reply',
      clientVisibleEmbeddedImages: async () => {
        throw new Error('comment read failed');
      },
      emailData: buildEmailData({
        body: { text: '', html: '<p><img src="cid:inline-image-1" /></p>' },
        attachments: [
          {
            id: 'attachment-inline-1',
            name: 'screenshot.png',
            contentType: 'image/png',
            size: PNG.length,
            contentId: '<inline-image-1>',
            isInline: true,
            content: PNG.toString('base64'),
          },
        ],
      }),
    });

    const pngDocument = h.getTable('documents').find((doc) => doc.mime_type === 'image/png');
    expect(pngDocument).toBeTruthy();
    expect(pngDocument.is_client_visible).toBeFalsy();
    expect(
      warn.mock.calls.some(([message]) => String(message).includes('embedded image visibility lookup failed'))
    ).toBe(true);
  });

  it('keeps a native reply on ticket documents when no destination is given', async () => {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      ticketId: 'ticket-1',
      scopeLabel: 'reply',
      clientVisibleAttachments: true,
      emailData: buildEmailData({
        attachments: [wavAttachment(), { ...wavAttachment(), id: 'attachment-unnamed', name: '' }],
      }),
    });

    const documents = h.getTable('documents');
    expect(documents.map((doc) => [doc.mime_type, doc.is_client_visible]))
      .toEqual([['audio/wav', true], ['message/rfc822', false]]);
    expect(h.getTable('document_associations').map((row) => [row.document_id, row.entity_type, row.entity_id]))
      .toEqual(documents.map((doc) => [doc.document_id, 'ticket', 'ticket-1']));
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]).toMatchObject({ ticket_id: 'ticket-1', is_internal: true, author_type: 'system' });
    expect(h.comments[0].content).toContain('was not attached: missing_filename');
  });

  it('writes a destination\'s files without documents, a trail comment or the original email', async () => {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    const write = vi.fn(async (file: { fileName: string }) =>
      file.fileName === 'voicemail.wav' ? { fileId: 'file-1' } : { skipped: 'attachment_limit_exceeded' });
    const settle = vi.fn(async (_ids: string[]) => {});
    const refuse = vi.fn(async (_files: Array<{ id: string; reason: string }>) => {});

    const result = await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      scopeLabel: 'reply',
      destination: { maxBytes: PNG.length, write, settle, refuse, abandon: vi.fn(), pending: vi.fn() },
      emailData: buildEmailData({
        body: { text: '', html: '<p><img src="cid:inline-image-1" /></p>' },
        attachments: [
          wavAttachment(),
          {
            id: 'attachment-inline-1', name: 'signature.png', contentType: 'image/png', size: PNG.length,
            contentId: '<inline-image-1>', isInline: true, content: PNG.toString('base64'),
          },
          { ...wavAttachment(), id: 'attachment-large', name: 'large.wav', size: PNG.length + 1 },
        ],
      }),
    });

    // The inline image is written once, and the destination's own ceiling applies.
    expect(write.mock.calls.map(([file]) => file.fileName).sort()).toEqual(['signature.png', 'voicemail.wav']);
    expect(result.embeddedImageUrlMappings).toEqual([]);
    for (const table of ['documents', 'document_associations', 'external_files']) {
      expect(h.getTable(table)).toHaveLength(0);
    }
    expect(h.comments).toHaveLength(0);
    const outcomes = Object.fromEntries(h.getTable('email_processed_attachments')
      .map((row) => [row.file_name, row.error_message ?? row.processing_status]));
    expect(outcomes).toMatchObject({
      'voicemail.wav': 'success',
      'large.wav': `attachment_too_large:${PNG.length + 1}`,
    });
    // Stored or refused, every attachment is accounted for. The inline copy has nothing to say:
    // the image is stored under its embedded id.
    expect(refuse.mock.calls.flatMap(([files]) => files)).toEqual([
      { id: 'attachment-large', reason: 'too_large' },
      { id: expect.stringMatching(/^embedded-cid-/), reason: 'too_many' },
    ]);
    expect(settle.mock.calls.flatMap(([ids]) => ids))
      .toEqual(expect.arrayContaining(['attachment-wav-1', 'attachment-inline-1']));
  });
});

const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(62), Buffer.from([0x80, 0, 0, 0]), Buffer.alloc(512, 7)]);
const HTML = Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const JUNK_PDF = Buffer.concat([Buffer.from('junk before the header\n'), PDF]);
const TEXT = Buffer.from('a plain note\n');
const UTF16_TEXT = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Windows "Unicode" text\r\n', 'utf16le')]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** One stored (uncompressed) ZIP entry: enough for the sniffer to see a ZIP container. */
function zipWith(entryName: string): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(entryName.length, 26);
  return Buffer.concat([header, Buffer.from(entryName), Buffer.alloc(64)]);
}

const NARROW_LIST = 'application/pdf,image/png,text/plain';

function file(id: string, name: string, contentType: string, bytes: Buffer) {
  return { id, name, contentType, size: bytes.length, content: bytes.toString('base64') };
}

const rowFor = (attachmentId: string) =>
  h.getTable('email_processed_attachments').find((row) => row.attachment_id === attachmentId)!;
const embeddedRow = () =>
  h.getTable('email_processed_attachments').find((row) => String(row.attachment_id).startsWith('embedded-'))!;
/** Everything stored except the `.eml` archive. */
const userDocuments = () => h.getTable('documents').filter((doc) => doc.mime_type !== 'message/rfc822');
const userUploads = () => h.uploads.filter((u) => !u.path.endsWith('.eml'));

function cidEmail(contentType: string, bytes: Buffer) {
  return {
    body: { text: '', html: '<p><img src="cid:x" /></p>' },
    attachments: [{ ...file('inline-1', 'picture', contentType, bytes), contentId: '<x>', isInline: true }],
  };
}

function dataUrlEmail(contentType: string, bytes: Buffer) {
  return { body: { text: '', html: `<p><img src="data:${contentType};base64,${bytes.toString('base64')}" /></p>` } };
}

function expectTypeSkip(row: Row) {
  expect(row.processing_status).toBe('skipped');
  expect(String(row.error_message)).toMatch(/^attachment_type_not_allowed:/);
  expect(userDocuments()).toHaveLength(0);
  expect(userUploads()).toHaveLength(0);
  expect(h.comments).toHaveLength(1);
  expect(h.comments[0]).toMatchObject({ is_internal: true, author_type: 'system' });
  expect(h.comments[0].content).toContain(row.error_message);
}

describe('processInboundEmailArtifactsBestEffort — content must satisfy the allowlist', () => {
  beforeEach(() => {
    seedTables();
    durable.transitions.length = 0;
    vi.unstubAllEnvs();
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', NARROW_LIST);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['EXE', 'application/pdf', EXE],
    ['HTML', 'application/pdf', HTML],
    ['SVG', 'application/pdf', SVG],
    ['EXE', 'image/png', EXE],
    ['HTML', 'image/png', HTML],
    ['SVG', 'image/png', SVG],
  ])('1: skips %s labelled %s', async (_kind, label, bytes) => {
    await run({ attachments: [file('bad', 'bad.bin', label, bytes)] });

    expectTypeSkip(rowFor('bad'));
  });

  it.each([
    ['EXE', 'CID', EXE, cidEmail],
    ['SVG', 'CID', SVG, cidEmail],
    ['EXE', 'data URL', EXE, dataUrlEmail],
    ['SVG', 'data URL', SVG, dataUrlEmail],
  ])('2: rejects %s labelled image/png embedded by %s', async (_kind, _how, bytes, email) => {
    const result = await run(email('image/png', bytes));

    expect(result.embeddedImageUrlMappings).toEqual([]);
    expectTypeSkip(embeddedRow());
  });

  it.each([
    ['CID', cidEmail],
    ['data URL', dataUrlEmail],
  ])('3: rejects an SVG embedded by %s', async (_how, email) => {
    const result = await run(email('image/svg+xml', SVG));

    expect(result.embeddedImageUrlMappings).toEqual([]);
    expectTypeSkip(embeddedRow());
  });

  it('4: skips HTML labelled application/pdf with a content-type parameter', async () => {
    await run({ attachments: [file('bad', 'x.pdf', 'application/pdf; name=x.pdf', HTML)] });

    expectTypeSkip(rowFor('bad'));
  });

  it('5: keeps UTF-16LE text declared text/plain', async () => {
    await run({ attachments: [file('note', 'note.txt', 'text/plain', UTF16_TEXT)] });

    expect(rowFor('note')).toMatchObject({ processing_status: 'success', content_type: 'text/plain' });
  });

  it('6: keeps the other artifacts of an email with one bad attachment, once', async () => {
    const email = { attachments: [file('bad', 'bad.pdf', 'application/pdf', EXE), file('good', 'good.pdf', 'application/pdf', PDF)] };

    await run(email);
    await run(email);

    expect(rowFor('good').processing_status).toBe('success');
    expect(rowFor('bad').processing_status).toBe('skipped');
    expect(h.getTable('documents').map((doc) => doc.mime_type).sort()).toEqual(['application/pdf', 'message/rfc822']);
    expect(h.uploads).toHaveLength(2);
    expect(h.comments).toHaveLength(1);
  });

  it.each([
    ['report.pdf', 'application/pdf', PDF],
    ['note.txt', 'text/plain', TEXT],
    ['letter.docx', DOCX_MIME, zipWith('word/document.xml')],
  ])('7: stores %s with its type', async (name, type, bytes) => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', `application/pdf,text/plain,${DOCX_MIME}`);

    await run({ attachments: [file('good', name, type, bytes)] });

    expect(rowFor('good')).toMatchObject({ processing_status: 'success', content_type: type });
    expect(userDocuments()).toHaveLength(1);
    expect(userDocuments()[0].mime_type).toBe(type);
  });

  it('8: archives the .eml as message/rfc822 under a PDF-only list', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    await run();

    expect(rowFor('__original_email_source__')).toMatchObject({ processing_status: 'success', content_type: 'message/rfc822' });
  });

  it.each([
    ['CID', cidEmail],
    ['data URL', dataUrlEmail],
  ])('9: stores and maps a real PNG embedded by %s under a PDF-only list', async (_how, email) => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    const result = await run(email('image/png', PNG));

    expect(result.embeddedImageUrlMappings).toHaveLength(1);
    expect(embeddedRow()).toMatchObject({ processing_status: 'success', content_type: 'image/png' });
  });

  it('10: keeps a PDF with leading junk as application/octet-stream under */*', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', '*/*');

    await run({ attachments: [file('odd', 'odd.pdf', 'application/pdf', JUNK_PDF)] });

    expect(rowFor('odd')).toMatchObject({ processing_status: 'success', content_type: 'application/octet-stream' });
    expect(userDocuments()[0].mime_type).toBe('application/octet-stream');
    expect(userUploads()).toEqual([expect.objectContaining({ mime: 'application/octet-stream', size: JUNK_PDF.length })]);
    expect(h.comments).toHaveLength(0);
  });

  it('10: skips a PDF with leading junk under a PDF-only list', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    await run({ attachments: [file('odd', 'odd.pdf', 'application/pdf', JUNK_PDF)] });

    expectTypeSkip(rowFor('odd'));
    expect(rowFor('odd').error_message).toBe('attachment_type_not_allowed:application/pdf');
  });

  it('10: the octet-stream retry still sniffs, so an EXE labelled PDF stays rejected', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf,application/octet-stream');

    await run({ attachments: [file('bad', 'bad.pdf', 'application/pdf', EXE)] });

    expectTypeSkip(rowFor('bad'));
    expect(rowFor('bad').error_message).toBe('attachment_type_not_allowed:application/x-msdownload');
  });

  it('11: fails the attachment and stores nothing when the upload policy cannot be loaded', async () => {
    h.storageState.uploadPolicyError = new Error('storage config unavailable');

    await run({ attachments: [file('good', 'good.pdf', 'application/pdf', PDF)] });

    expect(rowFor('good')).toMatchObject({ processing_status: 'failed', error_message: 'storage config unavailable' });
    expect(userDocuments()).toHaveLength(0);
    expect(userUploads()).toHaveLength(0);
  });

  it('12: the durable artifact worker ends a type rejection as skipped, without a retry', async () => {
    durable.emailData = buildEmailData({ attachments: [file('bad', 'bad.pdf', 'application/pdf', EXE)] });
    const { processInboundArtifactJob } = await import('../inboundEmailArtifactWorker');

    const disposition = await processInboundArtifactJob(
      { jobId: 'j', tenantId: 'tenant-1', inboxId: 'inbox-1', recordId: 'bad' } as any,
      {} as any
    );

    expect(disposition).toEqual({ disposition: 'ack' });
    expect(durable.transitions).toEqual([
      expect.objectContaining({ status: 'skipped', error: 'attachment_type_not_allowed:application/x-msdownload' }),
    ]);
  });
});

describe('processInboundEmailArtifactsBestEffort — destination files pass the same content check', () => {
  beforeEach(() => {
    seedTables();
    vi.unstubAllEnvs();
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', NARROW_LIST);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function runToDestination(overrides: Partial<any>) {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    const write = vi.fn(async (_file: { mimeType: string }) => ({ fileId: 'file-1' }));
    const settle = vi.fn(async (_ids: string[]) => {});
    const refuse = vi.fn(async (_files: Array<{ id: string; reason: string }>) => {});
    await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      scopeLabel: 'reply',
      destination: { maxBytes: 1024 * 1024, write, settle, refuse, abandon: vi.fn(), pending: vi.fn() },
      emailData: buildEmailData(overrides),
    });
    return {
      write,
      settled: settle.mock.calls.flatMap(([ids]) => ids),
      refused: refuse.mock.calls.flatMap(([files]) => files),
    };
  }

  it.each([
    ['EXE', 'application/pdf', EXE, 'application/x-msdownload'],
    ['HTML', 'image/png', HTML, 'image/png'],
  ])('refuses %s labelled %s for good', async (_kind, label, bytes, named) => {
    const { write, settled, refused } = await runToDestination({ attachments: [file('bad', 'bad.bin', label, bytes)] });

    expect(write).not.toHaveBeenCalled();
    expect(rowFor('bad')).toMatchObject({ processing_status: 'skipped', error_message: `attachment_type_not_allowed:${named}` });
    expect(refused).toEqual([{ id: 'bad', reason: 'type' }]);
    expect(settled).toEqual([]);
  });

  it.each([
    ['CID', cidEmail],
    ['data URL', dataUrlEmail],
  ])('refuses a mislabelled image embedded by %s, with no opaque fallback', async (_how, email) => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf,application/octet-stream');

    const { write, refused } = await runToDestination(email('image/png', EXE));

    expect(write).not.toHaveBeenCalled();
    expect(embeddedRow()).toMatchObject({
      processing_status: 'skipped', error_message: 'attachment_type_not_allowed:application/x-msdownload',
    });
    expect(refused).toContainEqual({ id: embeddedRow().attachment_id, reason: 'type' });
  });

  it.each([
    ['CID', cidEmail],
    ['data URL', dataUrlEmail],
  ])('stores a real PNG embedded by %s under a PDF-only list', async (_how, email) => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf');

    const { write } = await runToDestination(email('image/png', PNG));

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].mimeType).toBe('image/png');
    expect(embeddedRow()).toMatchObject({ processing_status: 'success', content_type: 'image/png' });
  });

  it('writes and records the opaque fallback type', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', 'application/pdf,application/octet-stream');

    const { write, settled } = await runToDestination({ attachments: [file('odd', 'odd.pdf', 'application/pdf', JUNK_PDF)] });

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].mimeType).toBe('application/octet-stream');
    expect(rowFor('odd')).toMatchObject({ processing_status: 'success', content_type: 'application/octet-stream' });
    expect(settled).toEqual(['odd']);
  });

  it('writes an attached email under its own type, which the reply-token check reads', async () => {
    vi.stubEnv('STORAGE_LOCAL_ALLOWED_MIME_TYPES', '*/*');

    const { write } = await runToDestination({ attachments: [file('eml', 'original.eml', 'message/rfc822', TEXT)] });

    expect(write.mock.calls[0][0].mimeType).toBe('message/rfc822');
  });

  it('leaves the attachment retryable when the upload policy cannot be loaded', async () => {
    h.storageState.uploadPolicyError = new Error('storage config unavailable');

    const { write, settled } = await runToDestination({ attachments: [file('good', 'good.pdf', 'application/pdf', PDF)] });

    expect(write).not.toHaveBeenCalled();
    expect(rowFor('good')).toMatchObject({ processing_status: 'failed', error_message: 'storage config unavailable' });
    expect(settled).toEqual([]);
  });
});

describe('conversation reply files that are refused', () => {
  beforeEach(() => {
    seedTables();
    vi.unstubAllEnvs();
  });

  it.each([
    ['attachment_too_large:26214401', 'too_large'],
    ['attachment_limit_exceeded', 'too_many'],
    ['attachment_type_not_allowed:application/x-msdownload', 'type'],
    ['Embedded extraction only supports image MIME types', 'type'],
    ['attachment_contains_reply_routing', 'security'],
    ['attachment_invalid_name_or_type', 'invalid'],
    ['Attachment missing filename', 'invalid'],
    ['Unsupported attachment type: #microsoft.graph.itemAttachment', 'invalid'],
    ['Inline/CID attachments referenced in body are handled by embedded extraction', null],
    ['conversation_unavailable', null],
  ])('reads the ledger text %s as %s', async (message, reason) => {
    const { conversationFileRefusal } = await import('../inboundFileRefusal');
    expect(conversationFileRefusal(message)).toBe(reason);
  });

  async function deliver(attachments: unknown[]) {
    const { processInboundEmailArtifactsBestEffort } = await import('../processInboundEmailArtifacts');
    const destination = {
      maxBytes: 1024, write: vi.fn(async () => ({ fileId: 'file-1' })), settle: vi.fn(async () => {}),
      refuse: vi.fn(async () => {}), abandon: vi.fn(), pending: vi.fn(),
    };
    await processInboundEmailArtifactsBestEffort({
      tenantId: 'tenant-1', providerId: 'provider-1', scopeLabel: 'reply', destination,
      emailData: buildEmailData({ attachments }),
    });
    return destination;
  }

  it('tells a refusal again from the ledger when the same reply is delivered again', async () => {
    const large = { ...wavAttachment(), size: 2048 };
    for (const destination of [await deliver([large]), await deliver([large])]) {
      expect(destination.refuse.mock.calls).toEqual([[[{ id: large.id, reason: 'too_large' }]]]);
      expect(destination.settle).not.toHaveBeenCalled();
    }
    expect(h.getTable('email_processed_attachments')).toHaveLength(1);
  });

  // Microsoft Graph can leave an attachment without a name.
  it.each([undefined, null, ''])('refuses a file named %j as invalid', async (name) => {
    const destination = await deliver([{ ...wavAttachment(), name }]);

    expect(destination.write).not.toHaveBeenCalled();
    expect(destination.refuse).toHaveBeenCalledWith([{ id: 'attachment-wav-1', reason: 'invalid' }]);
  });
});
