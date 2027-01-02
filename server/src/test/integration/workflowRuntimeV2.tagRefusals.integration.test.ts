import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  ensureWorkflowScheduleStateTable,
  resetWorkflowRuntimeTables
} from '../helpers/workflowRuntimeV2TestUtils';
import { auditLog, createTenantKnex, getCurrentTenantId, tenantDb } from '@alga-psa/db';
import {
  createWorkflowDefinitionAction,
  publishWorkflowDefinitionAction,
  updateWorkflowDefinitionDraftAction
} from '@alga-psa/workflows/actions';
import {
  ensureWorkflowRuntimeV2TestRegistrations,
  buildWorkflowDefinition,
  actionCallStep
} from '../helpers/workflowRuntimeV2TestHelpers';

/** A save or publish refused because of its tags returns a coded, translatable error and stores nothing. */
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(),
    getCurrentTenantId: vi.fn(),
    auditLog: vi.fn().mockResolvedValue(undefined)
  };
});

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: (user: any, ctx: { tenant: string }, ...args: any[]) => Promise<any>) =>
    async (...args: any[]) => action(
      {
        user_id: userId,
        tenant: tenantId,
        roles: []
      },
      { tenant: tenantId },
      ...args
    );
  const withOptionalAuth = (action: (user: any, ctx: { tenant: string }, ...args: any[]) => Promise<any>) =>
    async (...args: any[]) => action(
      {
        user_id: userId,
        tenant: tenantId,
        roles: []
      },
      { tenant: tenantId },
      ...args
    );
  const withAuthCheck = (action: (user: any, ...args: any[]) => Promise<any>) =>
    async (...args: any[]) => action(
      {
        user_id: userId,
        tenant: tenantId,
        roles: []
      },
      ...args
    );

  return {
    withAuth,
    withOptionalAuth,
    withAuthCheck,
    AuthenticationError: class AuthenticationError extends Error {},
    hasPermission: vi.fn().mockResolvedValue(true),
    checkMultiplePermissions: vi.fn().mockResolvedValue(true),
    getCurrentUser: vi.fn(),
    preCheckDeletion: vi.fn()
  };
});

vi.mock('@alga-psa/workflows/lib/workflowRuntimeV2Temporal', () => ({
  startWorkflowRuntimeV2TemporalRun: vi.fn(),
  cancelWorkflowRuntimeV2TemporalRun: vi.fn()
}));

const mockedCreateTenantKnex = vi.mocked(createTenantKnex);
const mockedGetCurrentTenantId = vi.mocked(getCurrentTenantId);

let db: Knex;
let tenantId: string;
let userId: string;

const NEW_TAG = 'Brand new tag';

const REFUSALS = [
  {
    name: 'target mismatch',
    code: 'WORKFLOW_TAG_TARGET_MISMATCH',
    messageKey: 'msp/workflows:inputMappingEditor.tagTargetMismatch',
    message: /Remove and re-add/,
    badTag: () => ({ tag_ids: { client: uuidv4() } }),
  },
  {
    name: 'invalid name',
    code: 'WORKFLOW_TAG_INVALID_NAME',
    messageKey: 'msp/workflows:serverErrors.tagInvalidName',
    message: /tag name isn’t valid/,
    badTag: () => 'x'.repeat(51),
  },
  {
    name: 'deleted definition',
    code: 'WORKFLOW_TAG_DEFINITION_DELETED',
    messageKey: 'msp/workflows:serverErrors.tagDefinitionDeleted',
    message: /Unavailable tag/,
    badTag: () => ({ tag_ids: { ticket: uuidv4() } }),
  },
];

/** The new valid name comes first, so its definition is created before the refusal. */
function definitionWithTags(workflowId: string, tags: unknown[]) {
  return {
    id: workflowId,
    ...buildWorkflowDefinition({
      steps: [actionCallStep({
        id: 'tag-step',
        actionId: 'tags.add',
        inputMapping: { entity_type: 'ticket', entity_id: uuidv4(), tags },
      })],
    }),
  };
}

async function storedState() {
  const rows = (table: string, order: string) => tenantDb(db, tenantId).table(table).select('*').orderBy(order);
  return {
    definitions: await rows('workflow_definitions', 'workflow_id'),
    versions: await rows('workflow_definition_versions', 'version_id'),
    references: await rows('tag_references', 'tag_id'),
    tags: await rows('tag_definitions', 'tag_id'),
  };
}

async function savedWorkflow(tags: unknown[] = ['Keep']) {
  const result = await createWorkflowDefinitionAction({ definition: definitionWithTags(uuidv4(), tags) });
  return result.workflowId;
}

beforeAll(async () => {
  ensureWorkflowRuntimeV2TestRegistrations();
  db = await createTestDbConnection();
  await ensureWorkflowScheduleStateTable(db);
});

beforeEach(async () => {
  await resetWorkflowRuntimeTables(db);
  tenantId = uuidv4();
  userId = uuidv4();
  await db('tenants').insert({ tenant: tenantId, client_name: 'Tag refusals', email: 'tags@example.com' });
  mockedCreateTenantKnex.mockResolvedValue({ knex: db, tenant: tenantId });
  mockedGetCurrentTenantId.mockReturnValue(tenantId);
});

afterAll(async () => {
  await db.destroy();
});

describe.each(REFUSALS)('workflow tag refusal: $name', ({ code, messageKey, message, badTag }) => {
  const refusal = { actionError: expect.stringMatching(message), messageKey };

  it('is returned by create, which stores nothing', async () => {
    const before = await storedState();
    vi.mocked(auditLog).mockClear();

    const result = await createWorkflowDefinitionAction({
      definition: definitionWithTags(uuidv4(), [NEW_TAG, badTag()]),
    });

    expect(result).toEqual(refusal);
    expect(await storedState()).toEqual(before);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('is returned by a draft update, which leaves the draft as it was', async () => {
    const workflowId = await savedWorkflow();
    const before = await storedState();
    vi.mocked(auditLog).mockClear();

    const result = await updateWorkflowDefinitionDraftAction({
      workflowId,
      definition: definitionWithTags(workflowId, [NEW_TAG, badTag()]),
    });

    expect(result).toEqual(refusal);
    expect(await storedState()).toEqual(before);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('stops publish, which leaves the draft and versions as they were', async () => {
    const workflowId = await savedWorkflow();
    expect((await publishWorkflowDefinitionAction({ workflowId, version: 1 })).ok).toBe(true);
    const before = await storedState();
    vi.mocked(auditLog).mockClear();

    const result = await publishWorkflowDefinitionAction({
      workflowId,
      version: 2,
      definition: definitionWithTags(workflowId, [NEW_TAG, badTag()]),
    });

    // Publish validation finds a mismatch before the version write, and keeps its own response shape.
    if (code === 'WORKFLOW_TAG_TARGET_MISMATCH') {
      expect(result).toMatchObject({ ok: false, errors: [expect.objectContaining({ code })] });
    } else {
      expect(result).toEqual(refusal);
    }
    expect(await storedState()).toEqual(before);
    expect(auditLog).not.toHaveBeenCalled();
  });
});

describe('workflow tag refusal: a saved tag deleted since the save', () => {
  it('is returned when the stored draft is published', async () => {
    const workflowId = await savedWorkflow();
    await tenantDb(db, tenantId).table('tag_references').delete();
    await tenantDb(db, tenantId).table('tag_definitions').delete();
    const before = await storedState();

    const result = await publishWorkflowDefinitionAction({ workflowId, version: 1 });

    expect(result).toMatchObject({ messageKey: 'msp/workflows:serverErrors.tagDefinitionDeleted' });
    expect(await storedState()).toEqual(before);
  });
});

describe('workflow tag refusal: portable tag_labels payloads', () => {
  it('refuses a mismatched target type in tag_labels without storing anything', async () => {
    const before = await storedState();
    vi.mocked(auditLog).mockClear();

    const result = await createWorkflowDefinitionAction({
      definition: definitionWithTags(uuidv4(), [NEW_TAG, { tag_labels: { client: 'VIP' } }]),
    });

    expect(result).toEqual({
      actionError: expect.stringMatching(/Remove and re-add/),
      messageKey: 'msp/workflows:inputMappingEditor.tagTargetMismatch',
    });
    expect(await storedState()).toEqual(before);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('refuses an invalid tag name in tag_labels without storing anything', async () => {
    const before = await storedState();
    vi.mocked(auditLog).mockClear();

    const result = await createWorkflowDefinitionAction({
      definition: definitionWithTags(uuidv4(), [NEW_TAG, { tag_labels: { ticket: 'x'.repeat(51) } }]),
    });

    expect(result).toEqual({
      actionError: expect.stringMatching(/tag name isn’t valid/),
      messageKey: 'msp/workflows:serverErrors.tagInvalidName',
    });
    expect(await storedState()).toEqual(before);
    expect(auditLog).not.toHaveBeenCalled();
  });
});
