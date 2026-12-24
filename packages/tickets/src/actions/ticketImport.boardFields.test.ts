// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { readFileSync } from 'node:fs';

const state = vi.hoisted(() => ({ locale: 'es', prepare: vi.fn(), createTicket: vi.fn() }));
vi.mock('@alga-psa/auth', async () => {
  const { localizeActionError } = await import('../../../auth/src/lib/localizeActionError');
  return {
    localizeActionError,
    withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user', user_type: 'internal' }, { tenant: 'tenant' }, ...args),
  };
});
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const pack = JSON.parse(readFileSync(new URL(`../../../../server/public/locales/${state.locale}/${namespace}.json`, import.meta.url), 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: state.locale, resources: { [state.locale]: { [namespace]: pack } }, defaultNS: namespace, interpolation: { escapeValue: false } });
    return { t: i18n.t.bind(i18n) };
  },
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, callback: any) => callback({}),
  tenantDb: () => ({ table: (table: string) => {
    const rows = table === 'statuses'
      ? [{ status_id: 'open', status_type: 'ticket', board_id: 'itil-board', is_default: true }]
      : table === 'boards' ? [{ board_id: 'itil-board', priority_type: 'itil' }] : [];
    const query: any = {
      where: () => query, select: () => query, orderBy: () => query,
      first: async () => rows[0], pluck: async () => [],
      then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
    };
    return query;
  } }),
}));
vi.mock('@alga-psa/shared/lib/tickets/boardFieldRules', async (importOriginal) => ({
  ...await importOriginal<any>(),
  defaultPriorityForBoard: async () => 'itil-priority',
  prepareTicketCreateFields: (...args: any[]) => state.prepare(...args),
}));
vi.mock('@alga-psa/core', () => ({ unparseCSV: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ createTagsForEntityWithTransaction: vi.fn() }));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({ TicketModel: { createTicket: state.createTicket } }));
vi.mock('@alga-psa/shared/models/clientCreation', () => ({ createClientWithDefaults: vi.fn() }));
vi.mock('@alga-psa/shared/lib/ticketActivity', () => ({
  TICKET_ACTIVITY_ACTOR: {}, TICKET_ACTIVITY_ENTITY: {}, TICKET_ACTIVITY_EVENT: {}, TICKET_ACTIVITY_SOURCE: {}, writeTicketActivity: vi.fn(),
}));
vi.mock('@alga-psa/shared/lib/ticketCloseRules', () => ({ closeRulesHaveEnabledGates: vi.fn(), getBoardCloseRulesRow: vi.fn() }));

import { importTickets } from './ticketImportActions';
import { describePriorityBoardKindMismatch } from '@alga-psa/shared/lib/tickets/boardFieldRules';

const runImport = () => importTickets([{
  title: 'Printer', rowNumber: 7, board_id: 'itil-board', priority_id: 'custom-priority',
  category_id: 'missing-category', client_id: 'client', status_id: 'open', tags: [],
}] as any, [], [], [], [], [], 'itil-board') as Promise<any>;

beforeEach(() => { vi.clearAllMocks(); state.locale = 'es'; });

describe('localized CSV board-field row refusals', () => {
  it('translates the row wrapper and all nested rule messages, retaining named parameters', async () => {
    const mismatch = describePriorityBoardKindMismatch(
      { board_name: 'Service Desk', priority_type: 'itil' },
      { priority_name: 'Custom High', is_from_itil_standard: false },
    )!;
    state.prepare.mockResolvedValue({ problems: [
      { field: 'priority_id', ...mismatch },
      { field: 'category_id', message: 'The selected category no longer exists', messageKey: 'features/tickets:errors.boardFields.categoryMissing' },
    ] });
    const result = await runImport();
    expect(result.ticketsSkipped).toBe(1);
    expect(result.ticketsCreated).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Fila 7: No se puede importar «Printer»');
    expect(result.errors[0]).toContain('Custom High');
    expect(result.errors[0]).toContain('Service Desk');
    expect(result.errors[0]).toContain('prioridad personalizada');
    expect(result.errors[0]).toContain('categoría');
    expect(result.errors[0]).not.toMatch(/Cannot import|is a custom priority|no longer exists|\{\{/);
    expect(state.prepare).toHaveBeenCalledWith({}, 'tenant', {
      boardId: 'itil-board', priorityId: 'custom-priority', categoryId: 'missing-category', policy: 'refuse',
    });
    expect(state.createTicket).not.toHaveBeenCalled();
  });

  it.each(['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'])(
    'localizes the no-fitting-priority row in %s', async (locale) => {
      state.locale = locale;
      state.prepare.mockResolvedValue({ problems: [], priority_id: null });
      const result = await runImport();
      expect(result.ticketsSkipped).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('7');
      expect(result.errors[0]).toContain('Printer');
      expect(result.errors[0]).not.toMatch(/\{\{/);
      if (locale !== 'en') expect(result.errors[0]).not.toContain('no priority fits');
      expect(state.createTicket).not.toHaveBeenCalled();
    },
  );
});
