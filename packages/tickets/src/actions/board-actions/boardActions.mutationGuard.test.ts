/**
 * createBoard / updateBoard / deleteBoard share boardMutationGuard: principal
 * check, then an unconditional ticket_settings:<action> check, then a strict
 * input projection — all before any read or write.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const conversationField = 'inbound_reply_reopen_email_conversations_enabled';
const proConfiguration = vi.hoisted(() => vi.fn<() => boolean>(() => false));

vi.mock('@enterprise/lib/conversations/boardReopenAvailability', async (loadCommunity) => {
  const community = await loadCommunity<typeof import('@enterprise/lib/conversations/boardReopenAvailability')>();
  return {
    canConfigureEmailConversationReopen: (tenant: string) =>
      proConfiguration() ? Promise.resolve(true) : community.canConfigureEmailConversationReopen(tenant),
  };
});

let currentUser: any;
const granted = new Set<string>();
const writes: Array<{ table: string; op: string; payload?: unknown }> = [];
const reads: string[] = [];

const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
let afterCommit: Array<() => unknown> = [];
const publishEventMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: async (_user: any, resource: string, action: string) =>
    granted.has(`${resource}:${action}`),
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => {
    // Read, never import: a module import from this package to the server app's public tree
    // is an Nx dependency edge, and a package must not depend on the application it is built into.
    const pack = JSON.parse(readFileSync(
      resolve(__dirname, '../../../../../server/public/locales/es/msp/settings.json'), 'utf8',
    ));
    return { t: (key: string) => key.split('.').reduce((value: any, part) => value?.[part], pack) };
  },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  registerAfterCommit: (_trx: unknown, hook: () => unknown) => afterCommit.push(hook),
  withTransaction: async (...args: any[]) => {
    afterCommit = [];
    try {
      const result = await withTransactionMock(...args);
      for (const hook of afterCommit) await hook();
      return result;
    } finally { afterCommit = []; }
  },
  tenantDb: (conn: any, _tenant: string) => ({ table: (table: string) => conn(table) }),
}));

vi.mock('@alga-psa/core/config/deletion', () => ({
  countLiveCoManagedEscalationsForBoard: async () => 0,
  countCoManagedBoardScopes: async () => 0,
  countBoardChecklistApplyRules: async () => 0,
  describeBoardDependencies: async () => ({}),
}));
vi.mock('../../models/board', () => ({ default: class Board {} }));
vi.mock('../../services/itilStandardsService', () => ({
  ItilStandardsService: class {
    static async handleItilConfiguration() {}
    static async cleanupUnusedItilStandards() {}
  },
}));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
}));
vi.mock('./boardTicketStatusActions', () => ({
  saveBoardTicketStatusesForBoard: vi.fn(async () => []),
}));
vi.mock('./boardViewSettingsSchema', () => ({
  parseTicketViewSettings: (value: unknown) => value,
}));
vi.mock('../../lib/ticketSlaSql', () => ({ ticketSlaBreachedBindings: {}, ticketSlaBreachedSql: {} }));

const boardRow = { board_id: 'board-a', board_name: 'A', is_default: false, is_inactive: false };

function createTrx() {
  return ((table: string) => {
    reads.push(table);
    const builder: any = {
      // The create now asks the shared board field rules for its default priority (R7), which
      // awaits the builder itself: an empty result means "no priority fits", which is what this
      // harness wants — it is about the guard, not about priorities.
      then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
      orWhereNull: vi.fn(() => builder),
      pluck: vi.fn(async () => []),
      where: vi.fn(() => builder),
      whereNot: vi.fn(() => builder),
      whereNull: vi.fn(() => builder),
      select: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      orderByRaw: vi.fn(() => builder),
      max: vi.fn(() => builder),
      count: vi.fn(() => builder),
      first: vi.fn(async () => (table === 'boards' ? boardRow : undefined)),
      update: vi.fn((payload: unknown) => {
        writes.push({ table, op: 'update', payload });
        return { returning: vi.fn(async () => [boardRow]) };
      }),
      insert: vi.fn((payload: unknown) => {
        writes.push({ table, op: 'insert', payload });
        return { returning: vi.fn(async () => [{ ...boardRow, board_id: 'new-board' }]) };
      }),
      del: vi.fn(async () => {
        writes.push({ table, op: 'delete' });
        return 1;
      }),
    };
    return builder;
  }) as any;
}

let warnSpy: ReturnType<typeof vi.spyOn>;
/** Which check refused, as logged server-side (the caller only ever sees the generic denial). */
const refusedBy = () =>
  warnSpy.mock.calls
    .filter((c: any[]) => c[0] === '[boards] mutation refused')
    .map((c: any[]) => (c[1] as { code: string }).code);
const PRINCIPAL = 'BOARD_PRINCIPAL_NOT_ALLOWED';
const PERMISSION = 'BOARD_PERMISSION_MISSING';

const denied = { permissionError: expect.stringContaining('Permission denied') };

describe('board mutation guard', () => {
  beforeEach(() => {
    proConfiguration.mockReturnValue(false);
    vi.clearAllMocks();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    granted.clear();
    writes.length = 0;
    reads.length = 0;
    currentUser = { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' };
    createTenantKnexMock.mockResolvedValue({ knex: { any: true } });
    withTransactionMock.mockImplementation(async (_db: unknown, cb: (trx: unknown) => Promise<unknown>) =>
      cb(createTrx())
    );
    publishEventMock.mockResolvedValue(undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('ignores the Community field before strict validation with capability forced on', async () => {
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:on');
    granted.add('ticket_settings:create');
    granted.add('ticket_settings:update');
    const { createBoard, updateBoard } = await import('./boardActions');

    await expect(createBoard({ board_name: 'New board', [conversationField]: true } as any))
      .resolves.toMatchObject({ board_id: 'board-a' });
    await expect(updateBoard('board-a', { description: 'Changed', [conversationField]: 'ignore me' } as any))
      .resolves.toMatchObject({ board_id: 'board-a' });
    expect(writes.filter(({ table }) => table === 'boards')).toEqual([
      expect.objectContaining({ op: 'insert', payload: expect.objectContaining({ board_name: 'New board' }) }),
      expect.objectContaining({ op: 'update', payload: { description: 'Changed' } }),
    ]);
    for (const write of writes) expect(write.payload).not.toHaveProperty(conversationField);
    const count = writes.length;
    await expect(updateBoard('board-a', { [conversationField]: false })).resolves.toMatchObject({ board_id: 'board-a' });
    expect(writes).toHaveLength(count);
    await expect(updateBoard('board-a', { [conversationField]: true, made_up_column: true } as any))
      .resolves.toMatchObject({ actionError: expect.stringContaining('made_up_column') });
  });

  it('carries admitted boolean values into SQL and leaves omitted updates alone', async () => {
    proConfiguration.mockReturnValue(true);
    granted.add('ticket_settings:create');
    granted.add('ticket_settings:update');
    const { createBoard, updateBoard } = await import('./boardActions');

    await createBoard({ board_name: 'New board', [conversationField]: true } as any);
    await updateBoard('board-a', { [conversationField]: false });
    await updateBoard('board-a', { description: 'Changed' });
    expect(writes.filter(({ table }) => table === 'boards').map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ board_name: 'New board', [conversationField]: true }),
      { [conversationField]: false },
      { description: 'Changed' },
    ]);

    await expect(createBoard({ board_name: 'Invalid', [conversationField]: 'true' } as any))
      .resolves.toMatchObject({ actionError: expect.stringContaining(conversationField) });
    await expect(updateBoard('board-a', { [conversationField]: null } as any))
      .resolves.toMatchObject({ actionError: expect.stringContaining(conversationField) });
    expect(writes.filter(({ table }) => table === 'boards')).toHaveLength(3);
  });

  it('T205: the switch refusal carries a key through the action localization boundary', async () => {
    granted.add('ticket_settings:update');
    const { switchBoardType } = await import('./boardActions');
    const { localizeActionError } = await import('@alga-psa/auth/localizeActionError');
    const result = await switchBoardType('board-a', 'custom');
    expect(result).toMatchObject({ messageKey: 'msp/settings:ticketing.boards.errors.noCustomPriorities' });
    const localized = await localizeActionError(result);
    expect(localized).toMatchObject({ actionError: expect.stringContaining('Cree primero una prioridad.') });
    expect(writes).toHaveLength(0);
  });

  it.each(['create', 'update'] as const)(
    '%s returns permission denial before validating malformed input',
    async (action) => {
      const { createBoard, updateBoard } = await import('./boardActions');
      const malformedInput = { board_name: 42 };
      const result = action === 'create'
        ? await createBoard(malformedInput as any)
        : await updateBoard('board-a', malformedInput as any);

      expect(result).toMatchObject(denied);
      expect(result).not.toHaveProperty('actionError');
      expect(refusedBy()).toEqual([PERMISSION]);
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(reads).toHaveLength(0);
      expect(writes).toHaveLength(0);
      expect(publishEventMock).not.toHaveBeenCalled();
    }
  );
  it.each([
    ['create', 'internal', PERMISSION],
    ['create', 'client', PRINCIPAL],
    ['update', 'internal', PERMISSION],
    ['update', 'client', PRINCIPAL],
  ] as const)('%s returns a permission error before validating input for a denied %s user', async (action, userType, code) => {
    currentUser.user_type = userType;
    if (userType === 'client') granted.add(`ticket_settings:${action}`);
    const { createBoard, updateBoard } = await import('./boardActions');
    const invalidInputs = [
      null as any,
      { board_name: 42, tenant: 'other-tenant' } as any,
    ];

    for (const invalidInput of invalidInputs) {
      const result = action === 'create'
        ? await createBoard(invalidInput)
        : await updateBoard('board-a', invalidInput);
      expect(result).toMatchObject(denied);
      expect(result).not.toHaveProperty('actionError');
    }
    expect(refusedBy()).toEqual([code, code]);
    expect(withTransactionMock).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  });

  describe('createBoard', () => {
    it('denies without ticket_settings:create and touches nothing (existing default stays default)', async () => {
      granted.add('ticket_settings:update');
      granted.add('ticket:create');
      const { createBoard } = await import('./boardActions');
      const result = await createBoard({ board_name: 'X', is_default: true } as any);
      expect(result).toMatchObject(denied);
      expect(result).not.toHaveProperty('code');
      expect(result).not.toHaveProperty('actionError');
      expect(refusedBy()).toEqual([PERMISSION]);
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(reads).toHaveLength(0);
      expect(writes).toHaveLength(0);
    });

    it('denies a client-portal principal even when permissions are granted', async () => {
      currentUser.user_type = 'client';
      granted.add('ticket_settings:create');
      const { createBoard } = await import('./boardActions');
      const result = await createBoard({ board_name: 'X' } as any);
      expect(result).toMatchObject(denied);
      expect(refusedBy()).toEqual([PRINCIPAL]);
      expect(writes).toHaveLength(0);
    });

    it('does not leak which check refused: portal and missing-permission callers see identical text', async () => {
      const { createBoard } = await import('./boardActions');
      const missing = await createBoard({ board_name: 'X' } as any);
      currentUser.user_type = 'client';
      granted.add('ticket_settings:create');
      const portal = await createBoard({ board_name: 'X' } as any);
      expect(portal).toEqual(missing);
      expect(refusedBy()).toEqual([PERMISSION, PRINCIPAL]);
    });

    it('allows a permitted MSP user', async () => {
      granted.add('ticket_settings:create');
      const { createBoard } = await import('./boardActions');
      const result = await createBoard({
        board_name: 'X',
        is_pinned: false,
        ticket_statuses: [{ name: 'Open', is_closed: false, is_default: true }],
      } as any);
      expect(result).not.toHaveProperty('permissionError');
      expect(result).not.toHaveProperty('actionError');
      expect(writes.some((w) => w.table === 'boards' && w.op === 'insert')).toBe(true);
    });

    it.each([
      ['tenant', { tenant: 'other' }],
      ['board_id', { board_id: 'abc' }],
      ['made-up column', { not_a_column: 1 }],
      ['dead display_* column', { display_priority: true }],
      ['wrongly typed value', { is_default: 'yes' }],
      ['wrongly typed name', { board_name: 42 }],
    ])('rejects %s before any write', async (_label, extra) => {
      granted.add('ticket_settings:create');
      const { createBoard } = await import('./boardActions');
      const result = await createBoard({ board_name: 'X', ...extra } as any);
      expect(result).toMatchObject({ actionError: expect.stringContaining('Invalid board input') });
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(reads).toHaveLength(0);
      expect(writes).toHaveLength(0);
      expect(refusedBy()).toEqual([]);
    });
  });

  describe('updateBoard', () => {
    it('denies a payload WITHOUT is_pinned/list_view_settings/ticket_statuses (finding 2 bypass), leaving defaults untouched', async () => {
      const { updateBoard } = await import('./boardActions');
      const result = await updateBoard('board-a', { is_default: true, board_name: 'Hijack' } as any);
      expect(result).toMatchObject(denied);
      expect(result).not.toHaveProperty('actionError');
      expect(refusedBy()).toEqual([PERMISSION]);
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(reads).toHaveLength(0);
      expect(writes).toHaveLength(0);
    });

    it('denies a client-portal principal', async () => {
      currentUser.user_type = 'client';
      granted.add('ticket_settings:update');
      const { updateBoard } = await import('./boardActions');
      const result = await updateBoard('board-a', { board_name: 'Y' } as any);
      expect(result).toMatchObject(denied);
      expect(refusedBy()).toEqual([PRINCIPAL]);
      expect(writes).toHaveLength(0);
    });

    it('allows a permitted MSP user and writes only the projection', async () => {
      granted.add('ticket_settings:update');
      const { updateBoard } = await import('./boardActions');
      const result = await updateBoard('board-a', { board_name: 'Y', description: undefined } as any);
      expect(result).not.toHaveProperty('permissionError');
      const update = writes.find((w) => w.table === 'boards' && w.op === 'update');
      expect(update?.payload).toEqual({ board_name: 'Y' });
    });

    it.each([
      ['tenant', { tenant: 'other' }],
      ['board_id', { board_id: 'other-board' }],
      ['made-up column', { not_a_column: 1 }],
      ['wrongly typed value', { is_inactive: 'false' }],
      ['malformed status', { ticket_statuses: [{ name: 'Open' }] }],
    ])('rejects %s before any read or write', async (_label, extra) => {
      granted.add('ticket_settings:update');
      const { updateBoard } = await import('./boardActions');
      const result = await updateBoard('board-a', { board_name: 'Y', ...extra } as any);
      expect(result).toMatchObject({ actionError: expect.stringContaining('Invalid board input') });
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
    });
  });

  describe('deleteBoard', () => {
    it('denies ticket:delete without ticket_settings:delete', async () => {
      granted.add('ticket:delete');
      const { deleteBoard } = await import('./boardActions');
      const result = await deleteBoard('board-a');
      expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
      expect(refusedBy()).toEqual([PERMISSION]);
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
    });

    it('denies a client-portal principal', async () => {
      currentUser.user_type = 'client';
      granted.add('ticket_settings:delete');
      const { deleteBoard } = await import('./boardActions');
      const result = await deleteBoard('board-a');
      expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
      expect(refusedBy()).toEqual([PRINCIPAL]);
      expect(withTransactionMock).not.toHaveBeenCalled();
    });

    it('lets a ticket_settings:delete MSP user past the guard (no ticket:delete needed)', async () => {
      granted.add('ticket_settings:delete');
      const { deleteBoard } = await import('./boardActions');
      const result = await deleteBoard('board-a').catch((e: Error) => e);
      expect(result).not.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(refusedBy()).toEqual([]);
      expect(withTransactionMock).toHaveBeenCalled();
    });
  });
});
