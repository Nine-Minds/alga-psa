import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const state = {
    rows: [] as any[],
    joins: [] as any[],
    wheres: [] as any[],
    selects: [] as any[],
  };
  const query: any = {
    where(...args: any[]) {
      state.wheres.push(args);
      return query;
    },
    whereRaw(sql: string) {
      state.wheres.push([sql]);
      return query;
    },
    orderBy() {
      return query;
    },
    whereNotNull() {
      // No client was merged.
      return { select: async () => [] };
    },
    async select(...columns: string[]) {
      state.selects.push(columns);
      return state.rows.map((row) => ({ ...row }));
    },
  };
  return {
    document: vi.fn(),
    scope: vi.fn(),
    state,
    query,
    hasPermissionMock: vi.fn(async () => true),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: hoisted.hasPermissionMock,
}));

vi.mock('@alga-psa/authorization/readScope', () => ({ resolveNarrowedReadScope: hoisted.scope, applyReadScope: vi.fn() }));
vi.mock('@alga-psa/shared/lib/documentAccess', () => ({ getAuthorizedDocumentById: hoisted.document }));
vi.mock('@alga-psa/shared/lib/documentAuthorization', () => ({ isDocumentFieldRedacted: (doc: any, key: string) => !(key in doc) }));
vi.mock('@alga-psa/auth/lib/meetingDocumentActor', () => ({ resolveMeetingDocumentBrowserActor: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  getTenantContext: () => 'tenant-1',
  withTransaction: (_knex: unknown, run: any) => run({}),
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: (_knex: any, tenant: string) => ({
    table: (name: string) => {
      hoisted.state.wheres.push([{ table: name, tenant }]);
      return hoisted.query;
    },
    tenantJoin: (builder: any, table: string, left: string, right: string) => {
      hoisted.state.joins.push([table, left, right]);
      return builder;
    },
  }),
}));

import { getInteractionCallArtifacts, getInteractionTranscript } from './interactionCallArtifactActions';

describe('getInteractionCallArtifacts', () => {
  beforeEach(() => {
    hoisted.document.mockResolvedValue({ content: null });
    hoisted.scope.mockResolvedValue(null);
    hoisted.state.rows.length = 0;
    hoisted.state.joins.length = 0;
    hoisted.state.wheres.length = 0;
    hoisted.state.selects.length = 0;
    hoisted.hasPermissionMock.mockReset();
    hoisted.hasPermissionMock.mockResolvedValue(true);
  });

  it('T172: returns the call artifacts joined through the call record of the interaction, tenant-scoped', async () => {
    const client = { matched_client_id: 'client-1', client_id: 'client-1' };
    hoisted.state.rows.push(
      { ...client, artifact_id: 'a-1', artifact_type: 'transcript', document_id: 'doc-1', file_id: null, created_date_time: '2026-09-15T10:00:00.000Z' },
      { ...client, artifact_id: 'a-2', artifact_type: 'recording', document_id: null, file_id: 'file-1', created_date_time: null },
    );

    const result = await getInteractionCallArtifacts('interaction-1');

    expect(result).toEqual({
      withheld: false,
      artifacts: [
        { artifactId: 'a-1', artifactType: 'transcript', documentId: 'doc-1', fileId: null, createdDateTime: '2026-09-15T10:00:00.000Z' },
        { artifactId: 'a-2', artifactType: 'recording', documentId: null, fileId: 'file-1', createdDateTime: null },
      ],
    });
    expect(hoisted.state.wheres[0]).toEqual([{ table: 'telephony_call_artifacts as artifact', tenant: 'tenant-1' }]);
    expect(hoisted.state.wheres).toContainEqual(['call.interaction_id', 'interaction-1']);
    expect(hoisted.state.joins).toEqual([['telephony_call_records as call', 'artifact.call_record_id', 'call.call_record_id'], ['interactions as i', 'call.interaction_id', 'i.interaction_id'], ['contacts as party', 'call.matched_contact_id', 'party.contact_name_id']]);
  });

  it('withholds media whose call has no matching client', async () => {
    const media = { artifact_type: 'recording', document_id: null, matched_client_id: null };
    hoisted.state.rows.push(
      { ...media, artifact_id: 'moved', client_id: 'client-2' },
      { ...media, artifact_id: 'unattributed', client_id: null },
      { ...media, artifact_id: 'own', matched_client_id: 'client-2', client_id: 'client-2' },
    );
    const { artifacts, withheld } = await getInteractionCallArtifacts('interaction-1');
    expect(artifacts.map(row => row.artifactId)).toEqual(['own']);
    expect(withheld).toBe(true);
  });

  it('withholds document metadata, transcript text and voicemail files outside document scope', async () => {
    hoisted.document.mockResolvedValue(null);
    const client = { matched_client_id: 'client-1', client_id: 'client-1' };
    hoisted.state.rows.push(
      { ...client, artifact_type: 'transcript', document_id: 'doc-1' },
      { ...client, artifact_type: 'voicemail', document_id: 'doc-2', file_id: 'file' },
      { ...client, artifact_type: 'voicemail', document_id: null, file_id: 'orphan' },
    );
    await expect(getInteractionCallArtifacts('interaction-1')).resolves.toEqual({ artifacts: [], withheld: false });
    await expect(getInteractionTranscript('doc-1')).resolves.toBeNull();
    expect(hoisted.state.wheres).toContainEqual(['artifact.artifact_type', 'transcript']);
  });

  it('withholds even bare recordings for a redacted interaction', async () => {
    hoisted.scope.mockResolvedValue({ bundleRules: [{ constraintKey: 'hide_sensitive_fields' }] });
    hoisted.state.rows.push({ artifact_type: 'recording', file_id: 'file' });
    await expect(getInteractionCallArtifacts('interaction-1')).resolves.toEqual({ artifacts: [], withheld: false });
  });

  it('T173: an interaction without artifacts yields an empty list', async () => {
    await expect(getInteractionCallArtifacts('interaction-2')).resolves.toEqual({ artifacts: [], withheld: false });
  });

  it('rejects missing interaction ids before querying', async () => {
    await expect(getInteractionCallArtifacts('')).rejects.toThrow('Interaction ID is required');
    expect(hoisted.state.selects).toHaveLength(0);
  });

  it('rejects callers without interaction:read', async () => {
    hoisted.hasPermissionMock.mockResolvedValue(false);

    await expect(getInteractionCallArtifacts('interaction-1')).rejects.toThrow('Forbidden');
    expect(hoisted.state.selects).toHaveLength(0);
  });
});
