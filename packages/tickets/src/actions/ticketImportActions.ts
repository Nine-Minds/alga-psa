'use server';

import { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { isActiveInternalMspPrincipal } from '../lib/ticketRecordAuthorization';
import { unparseCSV } from '@alga-psa/core';
import type { MappableTicketField, ITicketImportReferenceData } from '@alga-psa/types';

// ---------------------------------------------------------------------------
// CSV template
// ---------------------------------------------------------------------------

export const generateTicketCSVTemplate = withAuth(async (_user, _ctx): Promise<string> => {
  const templateData = [
    {
      title: 'Network connectivity issue',
      description: 'Client reports intermittent connectivity drops in office',
      status: 'Open',
      priority: 'High',
      category: 'Network',
      client: 'Acme Corp',
      contact: 'John Smith',
      assigned_to: 'Jane Doe',
      assigned_team: 'Tier 2 Support',
      due_date: '2024-03-15',
      entered_at: '2024-03-01',
      closed_at: '',
      is_closed: 'No',
      tags: 'network,urgent',
    },
    {
      title: 'Email not syncing',
      description: 'Outlook not syncing with Exchange server',
      status: 'In Progress',
      priority: 'Medium',
      category: 'Email',
      client: 'Globex Industries',
      contact: 'Bob Johnson',
      assigned_to: 'Mike Wilson',
      assigned_team: '',
      due_date: '2024-03-10',
      entered_at: '2024-02-28',
      closed_at: '',
      is_closed: 'No',
      tags: 'email,exchange',
    },
    {
      title: 'Printer driver installation',
      description: 'Install new printer drivers on 5 workstations',
      status: 'Closed',
      priority: 'Low',
      category: 'Hardware',
      client: 'Acme Corp',
      contact: 'Sarah Lee',
      assigned_to: 'Jane Doe',
      assigned_team: 'Tier 1 Support',
      due_date: '2024-02-20',
      entered_at: '2024-02-15',
      closed_at: '2024-02-19',
      is_closed: 'Yes',
      tags: 'hardware',
    },
    {
      title: 'VPN access request',
      description: 'New employee needs VPN access configured',
      status: 'Open',
      priority: 'Medium',
      category: 'Security',
      client: 'Initech',
      contact: 'Peter Gibbons',
      assigned_to: '',
      assigned_team: '',
      due_date: '',
      entered_at: '2024-03-05',
      closed_at: '',
      is_closed: 'No',
      tags: 'vpn,onboarding',
    },
  ];

  const fields: MappableTicketField[] = [
    'title',
    'description',
    'status',
    'priority',
    'category',
    'client',
    'contact',
    'assigned_to',
    'assigned_team',
    'due_date',
    'entered_at',
    'closed_at',
    'is_closed',
    'tags',
  ];

  return unparseCSV(templateData, fields);
});

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

export const getTicketImportReferenceData = withAuth(async (
  user,
  { tenant },
  defaultBoardId?: string
): Promise<ITicketImportReferenceData> => {
  // This returns the tenant's internal user directory (names and email addresses)
  // alongside every board, client and contact, so it needs the same read gate as
  // the tickets it feeds — being authenticated is not enough.
  if (!isActiveInternalMspPrincipal(user) || !await hasPermission(user, 'ticket', 'read')) {
    throw new Error('Permission denied: Cannot read ticket import reference data');
  }

  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    const tenantScopedTable = (table: string) => tenantDb(trx, tenant).table(table);

    // What the dialog offers to create. The import asks again for every row.
    const canCreate: ITicketImportReferenceData['canCreate'] = {
      clients: await hasPermission(user, 'client', 'create', trx),
      contacts: await hasPermission(user, 'contact', 'create', trx),
      priorities: await hasPermission(user, 'priority', 'create', trx),
      ticketSettings: await hasPermission(user, 'ticket_settings', 'update', trx),
    };

    const [boards, users, teams, priorities, clients, contacts, allStatuses, allCategories] = await Promise.all([
      // Active boards (include priority_type and category_type for ITIL enforcement)
      tenantScopedTable('boards')
        .select('board_id', 'board_name', 'is_default', 'priority_type', 'category_type')
        .where('is_inactive', false)
        .orderBy('board_name'),

      // Active internal users
      tenantScopedTable('users')
        .select('user_id', 'username', 'first_name', 'last_name', 'email', 'user_type', 'is_inactive', 'tenant')
        .where('is_inactive', false)
        .where('user_type', 'internal')
        .orderBy(['first_name', 'last_name']),

      // Teams
      tenantScopedTable('teams')
        .select('team_id', 'team_name')
        .orderBy('team_name'),

      // Ticket priorities (include ITIL flag for board-type enforcement)
      tenantScopedTable('priorities')
        .select('priority_id', 'priority_name', 'is_from_itil_standard')
        .where('item_type', 'ticket')
        .orderBy('order_number'),

      // Active clients
      tenantScopedTable('clients')
        .select('client_id', 'client_name')
        .where('is_inactive', false)
        .orderBy('client_name'),

      // Active contacts
      tenantScopedTable('contacts')
        .select('contact_name_id', 'full_name', 'email', 'client_id')
        .where('is_inactive', false)
        .orderBy('full_name'),

      // All ticket statuses (with board_id)
      tenantScopedTable('statuses')
        .select('status_id', 'name', 'board_id', 'is_default', 'is_closed')
        .where('status_type', 'ticket')
        .orderBy('order_number'),

      // All ticket categories (with board_id)
      tenantScopedTable('categories')
        .select('category_id', 'category_name', 'board_id', 'parent_category')
        .orderBy('category_name'),
    ]);

    // Build lookup maps
    const boardLookup: Record<string, string> = {};
    boards.forEach((b: { board_id: string; board_name: string; priority_type?: string }) => {
      boardLookup[b.board_name.toLowerCase().trim()] = b.board_id;
    });

    const userLookup: Record<string, string> = {};
    users.forEach((u: { user_id: string; first_name: string; last_name: string; username: string; email: string }) => {
      const fullName = `${u.first_name} ${u.last_name}`.toLowerCase().trim();
      if (fullName) userLookup[fullName] = u.user_id;
      if (u.username) userLookup[u.username.toLowerCase().trim()] = u.user_id;
      if (u.email) userLookup[u.email.toLowerCase().trim()] = u.user_id;
    });

    const teamLookup: Record<string, string> = {};
    teams.forEach((t: { team_id: string; team_name: string }) => {
      teamLookup[t.team_name.toLowerCase().trim()] = t.team_id;
    });

    const priorityLookup: Record<string, string> = {};
    priorities.forEach((p: { priority_id: string; priority_name: string }) => {
      priorityLookup[p.priority_name.toLowerCase().trim()] = p.priority_id;
    });

    const clientLookup: Record<string, string> = {};
    clients.forEach((c: { client_id: string; client_name: string }) => {
      clientLookup[c.client_name.toLowerCase().trim()] = c.client_id;
    });

    const contactLookupByClient: Record<string, Record<string, string>> = {};
    contacts.forEach((c: { contact_name_id: string; full_name: string; email: string | null; client_id: string | null }) => {
      const cid = c.client_id || '_unassigned';
      if (!contactLookupByClient[cid]) contactLookupByClient[cid] = {};
      if (c.full_name) contactLookupByClient[cid][c.full_name.toLowerCase().trim()] = c.contact_name_id;
      if (c.email) contactLookupByClient[cid][c.email.toLowerCase().trim()] = c.contact_name_id;
    });

    // Group statuses by board
    const statusesByBoard: ITicketImportReferenceData['statusesByBoard'] = {};
    allStatuses.forEach((s: { status_id: string; name: string; board_id: string | null; is_default: boolean; is_closed: boolean }) => {
      const boardId = s.board_id || '_global';
      if (!statusesByBoard[boardId]) statusesByBoard[boardId] = [];
      statusesByBoard[boardId].push({
        status_id: s.status_id,
        name: s.name,
        is_default: Boolean(s.is_default),
        is_closed: Boolean(s.is_closed),
      });
    });

    // Build status lookup by board
    const statusLookupByBoard: Record<string, Record<string, string>> = {};
    for (const [boardId, statuses] of Object.entries(statusesByBoard)) {
      statusLookupByBoard[boardId] = {};
      statuses.forEach(s => {
        statusLookupByBoard[boardId][s.name.toLowerCase().trim()] = s.status_id;
      });
    }

    // Group categories by board. A category with no board belongs to no board (R2), so it is
    // offered for no row — there is no `_global` bucket any more.
    const categoriesByBoard: ITicketImportReferenceData['categoriesByBoard'] = {};
    allCategories.forEach((c: { category_id: string; category_name: string; board_id: string | null; parent_category: string | null }) => {
      const boardId = c.board_id;
      if (!boardId) return;
      if (!categoriesByBoard[boardId]) categoriesByBoard[boardId] = [];
      categoriesByBoard[boardId].push({
        category_id: c.category_id,
        category_name: c.category_name,
        parent_category: c.parent_category,
      });
    });

    // Build category lookup by board
    const categoryLookupByBoard: Record<string, Record<string, string>> = {};
    for (const [boardId, categories] of Object.entries(categoriesByBoard)) {
      categoryLookupByBoard[boardId] = {};
      categories.forEach(c => {
        categoryLookupByBoard[boardId][c.category_name.toLowerCase().trim()] = c.category_id;
      });
    }

    return {
      boards,
      users,
      teams,
      priorities,
      clients,
      contacts,
      statusesByBoard,
      categoriesByBoard,
      boardLookup,
      userLookup,
      teamLookup,
      priorityLookup,
      clientLookup,
      contactLookupByClient,
      statusLookupByBoard,
      categoryLookupByBoard,
      canCreate,
    };
  });
});
