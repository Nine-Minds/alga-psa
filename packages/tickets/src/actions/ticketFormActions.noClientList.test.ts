import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAllClientsMock = vi.hoisted(() => vi.fn());
const getClientByIdMock = vi.hoisted(() => vi.fn());
const getContactsByClientMock = vi.hoisted(() => vi.fn());
const searchClientsForPickerMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) =>
    (...args: unknown[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(), tenantDb: vi.fn(), withTransaction: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getAllUsers: vi.fn().mockResolvedValue([]) }));
vi.mock('./board-actions', () => ({ getBoardsForOperation: vi.fn().mockResolvedValue([{ board_id: 'b1' }]) }));
vi.mock('@alga-psa/reference-data/actions/priorityActions', () => ({
  getAllPriorities: vi.fn().mockResolvedValue([{ priority_id: 'p1' }]),
  getPrioritiesByBoardType: vi.fn(),
}));
vi.mock('./clientLookupActions', () => ({
  getAllClients: (...args: unknown[]) => getAllClientsMock(...args),
  getClientById: (...args: unknown[]) => getClientByIdMock(...args),
  getContactsByClient: (...args: unknown[]) => getContactsByClientMock(...args),
  searchClientsForPicker: (...args: unknown[]) => searchClientsForPickerMock(...args),
}));
vi.mock('../lib/clientPortalVisibility.server', () => ({ getClientContactVisibilityContext: vi.fn() }));

import { getTicketFormData } from './ticketFormActions';

describe('getTicketFormData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getContactsByClientMock.mockResolvedValue([]);
    searchClientsForPickerMock.mockResolvedValue({ clients: [], total: 0 });
  });

  it('never loads the tenant client list and returns no clients field', async () => {
    const result: any = await (getTicketFormData as any)();
    expect(getAllClientsMock).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('clients');
    expect(result.boards).toHaveLength(1);
  });

  it('loads only the prefilled client by id', async () => {
    getClientByIdMock.mockResolvedValue({
      client_id: 'c1',
      client_name: 'Acme',
      client_type: 'company',
      properties: { primary_contact_id: 'contact-1' },
    });
    const result: any = await (getTicketFormData as any)('c1');
    expect(getAllClientsMock).not.toHaveBeenCalled();
    expect(getClientByIdMock).toHaveBeenCalledWith('c1');
    expect(getContactsByClientMock).toHaveBeenCalledWith('c1');
    expect(result.selectedClient).toEqual({
      client_id: 'c1',
      client_name: 'Acme',
      client_type: 'company',
      default_contact_id: 'contact-1',
      default_contact_group_id: null,
    });
  });

  it('starts on the only client the picker would offer', async () => {
    searchClientsForPickerMock.mockResolvedValue({
      clients: [{ client_id: 'c1', client_name: 'Wonderland', client_type: 'company' }],
      total: 1,
    });
    getContactsByClientMock.mockResolvedValue([{ contact_name_id: 'k1' }]);
    getClientByIdMock.mockResolvedValue({
      client_id: 'c1',
      client_name: 'Wonderland',
      client_type: 'company',
      properties: { primary_contact_id: 'k1' },
    });
    const result: any = await (getTicketFormData as any)();
    expect(searchClientsForPickerMock).toHaveBeenCalledWith({ pageSize: 2, status: 'active' });
    expect(getClientByIdMock).toHaveBeenCalledWith('c1');
    expect(result.selectedClient).toEqual({
      client_id: 'c1',
      client_name: 'Wonderland',
      client_type: 'company',
      default_contact_id: 'k1',
      default_contact_group_id: null,
    });
    expect(result.contacts).toEqual([{ contact_name_id: 'k1' }]);
  });

  it('still starts on the only client when loading its details fails, without a default contact', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    searchClientsForPickerMock.mockResolvedValue({
      clients: [{ client_id: 'c1', client_name: 'Wonderland', client_type: 'company' }],
      total: 1,
    });
    getClientByIdMock.mockRejectedValue(new Error('boom'));
    const result: any = await (getTicketFormData as any)();
    expect(result.selectedClient).toEqual({
      client_id: 'c1',
      client_name: 'Wonderland',
      client_type: 'company',
      default_contact_id: null,
      default_contact_group_id: null,
    });
    expect(getContactsByClientMock).toHaveBeenCalledWith('c1');
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('only available client'), expect.any(Error));
    consoleError.mockRestore();
  });

  it('leaves the client empty when there is a choice to make, or the search is refused', async () => {
    searchClientsForPickerMock.mockResolvedValue({
      clients: [
        { client_id: 'c1', client_name: 'A', client_type: 'company' },
        { client_id: 'c2', client_name: 'B', client_type: 'company' },
      ],
      total: 7,
    });
    expect((await (getTicketFormData as any)()).selectedClient).toBeUndefined();

    searchClientsForPickerMock.mockRejectedValue(new Error('Permission denied'));
    const refused: any = await (getTicketFormData as any)();
    expect(refused.selectedClient).toBeUndefined();
    expect(refused.boards).toHaveLength(1);
  });

  it('does not search when a client is prefilled', async () => {
    getClientByIdMock.mockResolvedValue({ client_id: 'c1', client_name: 'Acme', client_type: 'company' });
    await (getTicketFormData as any)('c1');
    expect(searchClientsForPickerMock).not.toHaveBeenCalled();
  });

  it('loads contacts for a prefilled individual client so its default contact can be selected', async () => {
    getClientByIdMock.mockResolvedValue({
      client_id: 'c1',
      client_name: 'Dorothy Gale',
      client_type: 'individual',
      properties: { primary_contact_id: 'contact-1' },
    });
    const result: any = await (getTicketFormData as any)('c1');
    expect(getAllClientsMock).not.toHaveBeenCalled();
    expect(getClientByIdMock).toHaveBeenCalledWith('c1');
    expect(getContactsByClientMock).toHaveBeenCalledWith('c1');
    expect(result.selectedClient).toEqual({
      client_id: 'c1',
      client_name: 'Dorothy Gale',
      client_type: 'individual',
      default_contact_id: 'contact-1',
      default_contact_group_id: null,
    });
  });

  it('returns the client default contact group when the default is a group', async () => {
    getClientByIdMock.mockResolvedValue({
      client_id: 'c1',
      client_name: 'Acme',
      client_type: 'company',
      properties: { primary_contact_group_id: 'group-1' },
    });
    const result: any = await (getTicketFormData as any)('c1');
    expect(result.selectedClient).toMatchObject({ default_contact_id: null, default_contact_group_id: 'group-1' });
  });
});