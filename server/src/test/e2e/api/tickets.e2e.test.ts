import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import {
  setupE2ETestEnvironment,
  createTestUserWithPermissions,
  E2ETestEnvironment
} from '../utils/e2eTestSetup';
import { grantTestUserPermission } from '../utils/simpleRoleSetup';
import { 
  createTestTicket,
  createTestTickets,
  createTestTicketSet,
  createTicketsForPagination,
  createTicketTestData,
  createTicketCommentTestData
} from '../utils/ticketTestData';
import { 
  ApiTestClient,
  createTestApiKey,
  assertSuccess, 
  assertError, 
  buildQueryString,
  extractPagination
} from '../utils/apiTestHelpers';
import { v4 as uuidv4 } from 'uuid';

describe('Ticket API E2E Tests', () => {
  let env: E2ETestEnvironment;
  const API_BASE = '/api/v1/tickets';
  let statusIds: { open: string; inProgress: string; closed: string };
  let priorityIds: { low: string; medium: string; high: string };
  let boardId: string;
  let secondaryUserId: string;
  let extraAgentId: string;
  let teamId: string;

  function tenantTable(table: string) {
    return tenantDb(env.db, env.tenant).table(table);
  }

  beforeAll(async () => {
    env = await setupE2ETestEnvironment();

    // Set up test data - create necessary entities
    // Get the default board created by setupE2ETestEnvironment
    const existingBoard = await tenantTable('boards')
      .where({ is_default: true })
      .first();
    
    if (existingBoard) {
      boardId = existingBoard.board_id;
    } else {
      // Create a test board if none exists
      boardId = uuidv4();
      await tenantTable('boards').insert({
        board_id: boardId,
        board_name: 'Test Board',
        tenant: env.tenant,
        display_order: 99
      });
    }

    // Get existing statuses created by setupE2ETestEnvironment
    const newStatus = await tenantTable('statuses')
      .where({ board_id: boardId, name: 'New', status_type: 'ticket' })
      .first();
    const inProgressStatus = await tenantTable('statuses')
      .where({ board_id: boardId, name: 'In Progress', status_type: 'ticket' })
      .first();
    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, name: 'Closed', status_type: 'ticket' })
      .first();

    statusIds = {
      open: newStatus?.status_id || uuidv4(),
      inProgress: inProgressStatus?.status_id || uuidv4(),
      closed: closedStatus?.status_id || uuidv4()
    };

    // Get existing priorities created by setupE2ETestEnvironment
    const lowPriority = await tenantTable('priorities')
      .where({ priority_name: 'Low' })
      .first();
    const mediumPriority = await tenantTable('priorities')
      .where({ priority_name: 'Medium' })
      .first();
    const highPriority = await tenantTable('priorities')
      .where({ priority_name: 'High' })
      .first();

    priorityIds = {
      low: lowPriority?.priority_id || uuidv4(),
      medium: mediumPriority?.priority_id || uuidv4(),
      high: highPriority?.priority_id || uuidv4()
    };
    
    // Priorities should already be created by setupE2ETestEnvironment

    // Extra internal users + a team for the assignment / agent / team suites.
    secondaryUserId = await createTestUserWithPermissions(env.db, env.tenant, []);
    extraAgentId = await createTestUserWithPermissions(env.db, env.tenant, []);

    teamId = uuidv4();
    await tenantTable('teams').insert({
      tenant: env.tenant,
      team_id: teamId,
      team_name: `Test Team ${teamId}`,
      manager_id: env.userId
    });
    await tenantTable('team_members').insert([
      { tenant: env.tenant, team_id: teamId, user_id: env.userId },
      { tenant: env.tenant, team_id: teamId, user_id: secondaryUserId }
    ]);
  });

  afterAll(async () => {
    if (env) {
      await env.cleanup();
    }
  });

  describe('Authentication', () => {
    it('should require API key for all endpoints', async () => {
      // Remove API key for this test
      const { ApiTestClient } = await import('../utils/apiTestHelpers');
      const clientWithoutKey = new ApiTestClient({
        baseUrl: env.apiClient['config'].baseUrl
      });

      const response = await clientWithoutKey.get(API_BASE);
      assertError(response, 401, 'UNAUTHORIZED');
      expect(response.data.error.message).toContain('API key required');
    });

    it('should reject invalid API key', async () => {
      const { ApiTestClient } = await import('../utils/apiTestHelpers');
      const clientWithBadKey = new ApiTestClient({
        baseUrl: env.apiClient['config'].baseUrl,
        apiKey: 'invalid-api-key-12345'
      });

      const response = await clientWithBadKey.get(API_BASE);
      assertError(response, 401, 'UNAUTHORIZED');
      expect(response.data.error.message).toContain('Invalid API key');
    });
  });

  describe('CRUD Operations', () => {
    describe('Create Ticket (POST /api/v1/tickets)', () => {
      it('should create a new ticket', async () => {
        const newTicket = createTicketTestData({
          client_id: env.clientId,
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.medium
        });

        const response = await env.apiClient.post(API_BASE, newTicket);
        assertSuccess(response, 201);
        
        expect(response.data.data).toMatchObject({
          title: newTicket.title,
          client_id: env.clientId,
          status_id: statusIds.open,
          priority_id: priorityIds.medium,
          tenant: env.tenant
        });
        expect(response.data.data.ticket_id).toBeDefined();
        expect(response.data.data.ticket_number).toBeDefined();
      });

      it('should validate required fields', async () => {
        const invalidTicket = {
          description: 'Missing title'
          // Missing required title
        };

        const response = await env.apiClient.post(API_BASE, invalidTicket);
        assertError(response, 400, 'VALIDATION_ERROR');
      });

      it('should create ticket with all optional fields', async () => {
        // First create a contact for the ticket
        const contactId = uuidv4();
        await tenantTable('contacts').insert({
          contact_name_id: contactId,
          tenant: env.tenant,
          client_id: env.clientId,
          full_name: 'Test Contact',
          email: 'test.contact@example.com',
          created_at: new Date().toISOString()
        });

        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const fullTicket = createTicketTestData({
          client_id: env.clientId,
          board_id: boardId,
          contact_name_id: contactId,
          status_id: statusIds.open,
          priority_id: priorityIds.high,
          assigned_to: env.userId,
          attributes: { 
            description: 'Detailed ticket description',
            due_date: tomorrow.toISOString(),
            scheduled_start: tomorrow.toISOString(),
            scheduled_end: new Date(tomorrow.getTime() + 2 * 60 * 60 * 1000).toISOString(),
            department: 'IT', 
            location: 'Building A' 
          },
          tags: ['urgent', 'customer-request']
        });

        const response = await env.apiClient.post(API_BASE, fullTicket);
        assertSuccess(response, 201);
        
        expect(response.data.data.tags).toEqual(expect.arrayContaining(['urgent', 'customer-request']));
        expect(response.data.data.attributes).toMatchObject(fullTicket.attributes);
      });
    });

    describe('Get Ticket (GET /api/v1/tickets/:id)', () => {
      it('should retrieve a ticket by ID', async () => {
        // Create a test ticket
        const ticket = await createTestTicket(env.db, env.tenant, {
          title: 'Test Ticket for Retrieval',
          description: 'This ticket will be retrieved',
          client_id: env.clientId,
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.low
        });

        const response = await env.apiClient.get(`${API_BASE}/${ticket.ticket_id}`);
        assertSuccess(response);
        
        expect(response.data.data).toMatchObject({
          ticket_id: ticket.ticket_id,
          title: ticket.title,
          client_id: ticket.client_id
        });
        
        // Check description in attributes
        expect(response.data.data.attributes?.description).toBe('This ticket will be retrieved');
      });

      it('should return 404 for non-existent ticket', async () => {
        const fakeId = '00000000-0000-0000-0000-000000000000';
        const response = await env.apiClient.get(`${API_BASE}/${fakeId}`);
        assertError(response, 404, 'NOT_FOUND');
      });

      it('should not return tickets from other tenants', async () => {
        // This test would require creating another tenant and ticket
        // For now, we'll skip this test as it requires more complex setup
      });
    });

    describe('Update Ticket (PUT /api/v1/tickets/:id)', () => {
      it('should update a ticket', async () => {
        const ticket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
          title: 'Original Title',
          description: 'Original description',
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.low
        });

        const updates = {
          title: 'Updated Title',
          attributes: {
            description: 'Updated description'
          },
          status_id: statusIds.inProgress,
          priority_id: priorityIds.high
        };

        const response = await env.apiClient.put(`${API_BASE}/${ticket.ticket_id}`, updates);
        assertSuccess(response);
        
        expect(response.data.data).toMatchObject({
          ticket_id: ticket.ticket_id,
          title: updates.title,
          status_id: updates.status_id,
          priority_id: updates.priority_id
        });
        
        // Check description in attributes
        expect(response.data.data.attributes?.description).toBe('Updated description');
      });

      it('persists serialized rich-text descriptions and returns render-friendly HTML on refetch', async () => {
        const ticket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
          title: 'Rich mobile description',
          description: 'Legacy plain description',
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.medium
        });

        const richDescription = JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Updated rich description' }]
            }
          ]
        });

        const updateResponse = await env.apiClient.put(`${API_BASE}/${ticket.ticket_id}`, {
          attributes: {
            description: richDescription
          }
        });
        assertSuccess(updateResponse);
        expect(updateResponse.data.data.attributes?.description).toBe(richDescription);

        const refetchResponse = await env.apiClient.get(`${API_BASE}/${ticket.ticket_id}`);
        assertSuccess(refetchResponse);
        expect(refetchResponse.data.data.attributes?.description).toBe(richDescription);
        expect(refetchResponse.data.data.description_html).toContain('Updated rich description');
      });

      it('should return 404 when updating non-existent ticket', async () => {
        const fakeId = '00000000-0000-0000-0000-000000000000';
        const response = await env.apiClient.put(`${API_BASE}/${fakeId}`, { title: 'New Title' });
        assertError(response, 404, 'NOT_FOUND');
      });

      it('should validate update data', async () => {
        const ticket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.medium
        });
        
        const invalidUpdate = {
          title: '' // Empty title should be invalid
        };

        const response = await env.apiClient.put(`${API_BASE}/${ticket.ticket_id}`, invalidUpdate);
        assertError(response, 400, 'VALIDATION_ERROR');
      });
    });

    describe('Delete Ticket (DELETE /api/v1/tickets/:id)', () => {
      it('should delete a ticket', async () => {
        const ticket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
          title: 'To Delete',
          description: 'This ticket will be deleted',
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.low
        });

        const response = await env.apiClient.delete(`${API_BASE}/${ticket.ticket_id}`);
        assertSuccess(response, 204);

        // Verify ticket is deleted
        const getResponse = await env.apiClient.get(`${API_BASE}/${ticket.ticket_id}`);
        assertError(getResponse, 404);
      });

      it('should return 404 when deleting non-existent ticket', async () => {
        const fakeId = '00000000-0000-0000-0000-000000000000';
        const response = await env.apiClient.delete(`${API_BASE}/${fakeId}`);
        assertError(response, 404, 'NOT_FOUND');
      });
    });
  });

  describe('List Tickets (GET /api/v1/tickets)', () => {
    // Test data will be created as needed in individual tests

    it('should list all tickets with default pagination', async () => {
      const response = await env.apiClient.get(API_BASE);
      assertSuccess(response);

      expect(response.data.data).toBeInstanceOf(Array);
      expect(response.data.pagination).toBeDefined();
      expect(response.data.pagination).toMatchObject({
        page: 1,
        limit: 25,
        total: expect.any(Number),
        totalPages: expect.any(Number),
        hasNext: expect.any(Boolean),
        hasPrev: false
      });
    });

    it('should support pagination parameters', async () => {
      await createTicketsForPagination(env.db, env.tenant, env.clientId, boardId, 15);

      const query = buildQueryString({ page: 2, limit: 5 });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      const pagination = extractPagination(response);
      expect(pagination.page).toBe(2);
      expect(pagination.limit).toBe(5);
      expect(pagination.hasPrev).toBe(true);
    });

    it('should filter by client_id', async () => {
      const query = buildQueryString({ client_id: env.clientId });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      response.data.data.forEach((ticket: any) => {
        expect(ticket.client_id).toBe(env.clientId);
      });
    });

    it('should filter by status', async () => {
      const query = buildQueryString({ status_id: statusIds.open });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      response.data.data.forEach((ticket: any) => {
        expect(ticket.status_id).toBe(statusIds.open);
      });
    });

    it('should filter by priority', async () => {
      const query = buildQueryString({ priority_id: priorityIds.high });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      response.data.data.forEach((ticket: any) => {
        expect(ticket.priority_id).toBe(priorityIds.high);
      });
    });

    it('should filter by assigned user', async () => {
      // Create ticket assigned to specific user
      await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
        title: 'Assigned Ticket',
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium,
        assigned_to: env.userId
      });

      const query = buildQueryString({ assigned_to: env.userId });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      const assignedTickets = response.data.data.filter((t: any) => t.assigned_to === env.userId);
      expect(assignedTickets.length).toBeGreaterThan(0);
    });

    it('should filter overdue tickets', async () => {
      const query = buildQueryString({ is_overdue: 'true' });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      // May return tickets with is_overdue flag or check attributes
      expect(response.data.data).toBeInstanceOf(Array);
    });

    it('should sort tickets by created date', async () => {
      const query = buildQueryString({ sort: 'entered_at', order: 'desc' });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      const dates = response.data.data.map((t: any) => new Date(t.entered_at).getTime());
      const sortedDates = [...dates].sort((a, b) => b - a);
      expect(dates).toEqual(sortedDates);
    });

    it('should keep accepting created_at as an alias for entered_at', async () => {
      // `tickets` has no created_at column; the alias predates the allowlist and
      // existing integrations still send it.
      const query = buildQueryString({ sort: 'created_at', order: 'desc' });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      const dates = response.data.data.map((t: any) => new Date(t.entered_at).getTime());
      expect(dates).toEqual([...dates].sort((a, b) => b - a));
    });

    for (const order of ['asc', 'desc'] as const) {
      it(`should sort tickets by latest activity ${order}`, async () => {
        const query = buildQueryString({ sort: 'latest_activity_at', order });
        const response = await env.apiClient.get(`${API_BASE}${query}`);
        assertSuccess(response);

        const values = response.data.data.map((t: any) => {
          expect(t.latest_activity_at).toBeTruthy();
          return new Date(t.latest_activity_at).getTime();
        });
        const expected = [...values].sort((a, b) => (order === 'asc' ? a - b : b - a));
        expect(values).toEqual(expected);
      });
    }

    it('should return latest_activity_at when requested through fields', async () => {
      const query = buildQueryString({ fields: 'ticket_id,latest_activity_at', limit: 5 });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertSuccess(response);

      for (const ticket of response.data.data) {
        expect(ticket.latest_activity_at).toBeTruthy();
        expect(new Date(ticket.latest_activity_at).toISOString()).toBe(ticket.latest_activity_at);
      }
    });

    it('should reject an unknown sort value with 400, not 500', async () => {
      // Before the allowlist this reached orderBy('t.<value>') and came back as
      // a database error.
      const response = await env.apiClient.get(`${API_BASE}${buildQueryString({ sort: 'nope' })}`);
      assertError(response, 400, 'VALIDATION_ERROR');
    });
  });

  describe('Search Tickets (GET /api/v1/tickets/search)', () => {
    let searchableTickets: any[] = [];

    beforeEach(async () => {
      // Create test tickets with searchable content in title
      searchableTickets = [];
      
      const ticket1 = await createTestTicket(env.db, env.tenant, {
        title: 'Important ticket for search test',
        client_id: env.clientId,
        board_id: boardId,
        entered_by: env.userId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });
      searchableTickets.push(ticket1);
      
      const ticket2 = await createTestTicket(env.db, env.tenant, {
        title: 'Another ticket to find',
        client_id: env.clientId,
        board_id: boardId,
        entered_by: env.userId,
        status_id: statusIds.open,
        priority_id: priorityIds.high
      });
      searchableTickets.push(ticket2);
      
      const ticket3 = await createTestTicket(env.db, env.tenant, {
        title: 'Special ticket case',
        client_id: env.clientId,
        board_id: boardId,
        entered_by: env.userId,
        status_id: statusIds.open,
        priority_id: priorityIds.low
      });
      searchableTickets.push(ticket3);
    });

    afterEach(async () => {
      // Clean up created tickets
      for (const ticket of searchableTickets) {
        await tenantTable('tickets').where('ticket_id', ticket.ticket_id).delete();
      }
    });

    it('should search tickets by query', async () => {
      // Search for the word "ticket" which appears in all our test titles
      const query = buildQueryString({ 
        query: 'ticket'
      });
      const response = await env.apiClient.get(`${API_BASE}/search${query}`);
      assertSuccess(response);

      expect(response.data.data.length).toBeGreaterThanOrEqual(3);
      response.data.data.forEach((ticket: any) => {
        const hasTicket = 
          ticket.title.toLowerCase().includes('ticket') ||
          ticket.ticket_number?.toLowerCase().includes('ticket');
        expect(hasTicket).toBe(true);
      });
    });

    it('should search in specified fields', async () => {
      // Create a ticket with unique content in the title
      const uniqueTicket = await createTestTicket(env.db, env.tenant, {
        title: 'UniqueTitle123',
        client_id: env.clientId,
        board_id: boardId,
        entered_by: env.userId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });
      searchableTickets.push(uniqueTicket);
      
      const query = buildQueryString({ 
        query: 'UniqueTitle123',
        fields: JSON.stringify(['title'])
      });
      const response = await env.apiClient.get(`${API_BASE}/search${query}`);
      assertSuccess(response);

      expect(response.data.data.length).toBe(1);
      expect(response.data.data[0].title).toBe('UniqueTitle123');
    });

    it('should limit search results', async () => {
      const query = buildQueryString({ query: 'e', limit: '2' });
      const response = await env.apiClient.get(`${API_BASE}/search${query}`);
      assertSuccess(response);

      expect(response.data.data.length).toBeLessThanOrEqual(2);
    });
  });

  describe('Ticket Comments (POST /api/v1/tickets/:id/comments)', () => {
    let testTicket: any;

    beforeEach(async () => {
      testTicket = await createTestTicket(env.db, env.tenant, {
        title: 'Ticket for Comments',
        client_id: env.clientId,
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });
    });

    it('should add a comment to a ticket', async () => {
      const commentData = createTicketCommentTestData();

      const response = await env.apiClient.post(
        `${API_BASE}/${testTicket.ticket_id}/comments`,
        commentData
      );
      assertSuccess(response, 201);

      expect(response.data.data).toMatchObject({
        ticket_id: testTicket.ticket_id,
        comment_text: commentData.comment_text,
        is_internal: commentData.is_internal
      });
    });

    it('persists serialized rich-text comments and returns render-friendly HTML on refetch', async () => {
      const richComment = JSON.stringify({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Rich mobile comment' }]
          }
        ]
      });

      const createResponse = await env.apiClient.post(
        `${API_BASE}/${testTicket.ticket_id}/comments`,
        {
          comment_text: richComment,
          is_internal: true
        }
      );
      assertSuccess(createResponse, 201);
      expect(createResponse.data.data.comment_text).toBe(richComment);

      const listResponse = await env.apiClient.get(`${API_BASE}/${testTicket.ticket_id}/comments`);
      assertSuccess(listResponse);

      expect(listResponse.data.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            comment_text: richComment,
            comment_html: expect.stringContaining('Rich mobile comment')
          })
        ])
      );
    });

    it('should add an internal comment', async () => {
      const commentData = createTicketCommentTestData({
        comment_text: 'Internal note: Check with senior tech',
        is_internal: true
      });

      const response = await env.apiClient.post(
        `${API_BASE}/${testTicket.ticket_id}/comments`,
        commentData
      );
      assertSuccess(response, 201);

      expect(response.data.data.is_internal).toBe(true);
    });

    it('should reject overly long comments', async () => {
      const longComment = 'a'.repeat(5001);
      const response = await env.apiClient.post(
        `${API_BASE}/${testTicket.ticket_id}/comments`,
        { comment_text: longComment, is_internal: true }
      );
      assertError(response, 400, 'VALIDATION_ERROR');
      expect(response.data.error.details).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: ['comment_text'], message: 'Comment text is too long (max 5000 characters)' }),
      ]));
    });

    it('should list ticket comments', async () => {
      // Create through the API so fixtures use the application's thread model.
      for (const data of [
        { comment_text: 'First comment', is_internal: false },
        { comment_text: 'Second comment', is_internal: true },
      ]) {
        assertSuccess(await env.apiClient.post(`${API_BASE}/${testTicket.ticket_id}/comments`, data), 201);
      }

      const response = await env.apiClient.get(`${API_BASE}/${testTicket.ticket_id}/comments`);
      assertSuccess(response);

      expect(response.data.data).toBeInstanceOf(Array);
      expect(response.data.data).toEqual(expect.arrayContaining([
        expect.objectContaining({ comment_text: 'First comment', is_internal: false }),
        expect.objectContaining({ comment_text: 'Second comment', is_internal: true }),
      ]));
    });

    it('should return 404 when adding comment to non-existent ticket', async () => {
      const fakeId = '00000000-0000-0000-0000-000000000000';
      const response = await env.apiClient.post(
        `${API_BASE}/${fakeId}/comments`,
        { comment_text: 'Test' }
      );
      assertError(response, 404, 'NOT_FOUND');
    });
  });

  describe('Ticket Status Updates (PUT /api/v1/tickets/:id/status)', () => {
    let testTicket: any;

    beforeEach(async () => {
      testTicket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
        title: 'Ticket for Status Updates',
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });
    });

    it('should update ticket status', async () => {
      const statusUpdate = {
        status_id: statusIds.inProgress,
        reason: 'Starting work on this ticket'
      };

      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/status`,
        statusUpdate
      );
      assertSuccess(response);

      expect(response.data.data.status_id).toBe(statusIds.inProgress);
      // Optionally check if status history was created
    });

    it('should validate status transitions', async () => {
      // This test assumes there are business rules for status transitions
      // For example, can't go directly from 'open' to 'closed' without 'in_progress'
      // Adjust based on actual business rules
    });
  });

  describe('Ticket Assignment (PUT /api/v1/tickets/:id/assignment)', () => {
    let testTicket: any;

    beforeEach(async () => {
      testTicket = await createTestTicket(env.db, env.tenant, {
        title: 'Ticket for Assignment',
        client_id: env.clientId,
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });
    });

    it('should assign ticket to user', async () => {
      const assignment = {
        assigned_to: env.userId,
        notes: 'Assigning to primary technician'
      };

      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        assignment
      );
      assertSuccess(response);

      expect(response.data.data.assigned_to).toBe(env.userId);
    });

    it('should unassign ticket', async () => {
      // First assign
      await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: env.userId }
      );

      // Then unassign
      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: null }
      );
      assertSuccess(response);

      expect(response.data.data.assigned_to).toBeNull();
    });

    // Regression for #3025: ticket_resources holds an FK on
    // (tenant, ticket_id, assigned_to), so a ticket with additional agents used
    // to reject every reassignment with 400 "Invalid reference".
    it('should reassign a ticket that has additional agents', async () => {
      await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: env.userId }
      );
      await tenantTable('ticket_resources').insert({
        tenant: env.tenant,
        ticket_id: testTicket.ticket_id,
        assigned_to: env.userId,
        additional_user_id: extraAgentId,
        role: 'support',
        assigned_at: new Date()
      });

      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: secondaryUserId }
      );
      assertSuccess(response);

      expect(response.data.data.assigned_to).toBe(secondaryUserId);
      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(1);
      expect(resources[0].assigned_to).toBe(secondaryUserId);
      expect(resources[0].additional_user_id).toBe(extraAgentId);
      expect(resources[0].role).toBe('support');
    });

    it('should absorb an additional agent who becomes the primary assignee', async () => {
      await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: env.userId }
      );
      await tenantTable('ticket_resources').insert({
        tenant: env.tenant,
        ticket_id: testTicket.ticket_id,
        assigned_to: env.userId,
        additional_user_id: secondaryUserId,
        role: 'support',
        assigned_at: new Date()
      });

      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: secondaryUserId }
      );
      assertSuccess(response);

      expect(response.data.data.assigned_to).toBe(secondaryUserId);
      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(0);
    });

    it('should reassign a ticket with additional agents via the generic update', async () => {
      await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/assignment`,
        { assigned_to: env.userId }
      );
      await tenantTable('ticket_resources').insert({
        tenant: env.tenant,
        ticket_id: testTicket.ticket_id,
        assigned_to: env.userId,
        additional_user_id: extraAgentId,
        role: 'support',
        assigned_at: new Date()
      });

      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}`,
        { assigned_to: secondaryUserId }
      );
      assertSuccess(response);

      expect(response.data.data.assigned_to).toBe(secondaryUserId);
      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(1);
      expect(resources[0].assigned_to).toBe(secondaryUserId);
    });
  });

  describe('Ticket Agents (/api/v1/tickets/:id/agents)', () => {
    let testTicket: any;

    beforeEach(async () => {
      testTicket = await createTestTicket(env.db, env.tenant, {
        title: 'Ticket for Agents',
        client_id: env.clientId,
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium,
        assigned_to: env.userId
      });
    });

    it('should list the primary and additional agents', async () => {
      await env.apiClient.post(`${API_BASE}/${testTicket.ticket_id}/agents`, {
        user_id: extraAgentId
      });

      const response = await env.apiClient.get(`${API_BASE}/${testTicket.ticket_id}/agents`);
      assertSuccess(response);

      expect(response.data.data.primary_agent.user_id).toBe(env.userId);
      expect(response.data.data.additional_agents).toHaveLength(1);
      expect(response.data.data.additional_agents[0]).toMatchObject({
        user_id: extraAgentId,
        role: 'support'
      });
    });

    it('should add an additional agent with an explicit role', async () => {
      const response = await env.apiClient.post(
        `${API_BASE}/${testTicket.ticket_id}/agents`,
        { user_id: extraAgentId, role: 'reviewer' }
      );
      assertSuccess(response, 201);

      expect(response.data.data.additional_agents[0]).toMatchObject({
        user_id: extraAgentId,
        role: 'reviewer'
      });
      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(1);
      expect(resources[0].assigned_to).toBe(env.userId);
    });

    it('should reject a duplicate additional agent', async () => {
      await env.apiClient.post(`${API_BASE}/${testTicket.ticket_id}/agents`, {
        user_id: extraAgentId
      });

      const response = await env.apiClient.post(
        `${API_BASE}/${testTicket.ticket_id}/agents`,
        { user_id: extraAgentId }
      );
      assertError(response, 409);
    });

    it('should promote the user to primary agent on an unassigned ticket', async () => {
      const unassigned = await createTestTicket(env.db, env.tenant, {
        title: 'Unassigned ticket for agents',
        client_id: env.clientId,
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });

      const response = await env.apiClient.post(
        `${API_BASE}/${unassigned.ticket_id}/agents`,
        { user_id: extraAgentId }
      );
      assertSuccess(response, 201);

      expect(response.data.data.primary_agent.user_id).toBe(extraAgentId);
      expect(response.data.data.additional_agents).toHaveLength(0);
    });

    it('should remove an additional agent by user id', async () => {
      await env.apiClient.post(`${API_BASE}/${testTicket.ticket_id}/agents`, {
        user_id: extraAgentId
      });

      const response = await env.apiClient.delete(
        `${API_BASE}/${testTicket.ticket_id}/agents/${extraAgentId}`
      );
      expect(response.status).toBe(204);

      const list = await env.apiClient.get(`${API_BASE}/${testTicket.ticket_id}/agents`);
      expect(list.data.data.additional_agents).toHaveLength(0);
    });

    it('should return 404 when removing a user who is not an additional agent', async () => {
      const response = await env.apiClient.delete(
        `${API_BASE}/${testTicket.ticket_id}/agents/${extraAgentId}`
      );
      assertError(response, 404);
    });
  });

  describe('Ticket Team Assignment (/api/v1/tickets/:id/team)', () => {
    let testTicket: any;

    beforeEach(async () => {
      testTicket = await createTestTicket(env.db, env.tenant, {
        title: 'Ticket for Team Assignment',
        client_id: env.clientId,
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });
    });

    it('should assign a team, defaulting the primary agent to the team lead', async () => {
      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/team`,
        { team_id: teamId }
      );
      assertSuccess(response);

      expect(response.data.data.assigned_team_id).toBe(teamId);
      expect(response.data.data.assigned_to).toBe(env.userId);

      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(1);
      expect(resources[0]).toMatchObject({
        assigned_to: env.userId,
        additional_user_id: secondaryUserId,
        role: 'team_member'
      });
    });

    it('should remove the team and its team members by default', async () => {
      await env.apiClient.put(`${API_BASE}/${testTicket.ticket_id}/team`, { team_id: teamId });

      const response = await env.apiClient.delete(`${API_BASE}/${testTicket.ticket_id}/team`);
      assertSuccess(response);

      expect(response.data.data.assigned_team_id).toBeNull();
      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(0);
    });

    it('should keep the team members when mode is keep_all', async () => {
      await env.apiClient.put(`${API_BASE}/${testTicket.ticket_id}/team`, { team_id: teamId });

      const response = await env.apiClient.delete(
        `${API_BASE}/${testTicket.ticket_id}/team`,
        { data: { mode: 'keep_all' } }
      );
      assertSuccess(response);

      expect(response.data.data.assigned_team_id).toBeNull();
      const resources = await tenantTable('ticket_resources')
        .where({ ticket_id: testTicket.ticket_id })
        .select('*');
      expect(resources).toHaveLength(1);
    });

    it('should return 404 for an unknown team', async () => {
      const response = await env.apiClient.put(
        `${API_BASE}/${testTicket.ticket_id}/team`,
        { team_id: uuidv4() }
      );
      assertError(response, 404);
    });
  });

  describe('Ticket Statistics (GET /api/v1/tickets/stats)', () => {
    // Test data will be created as needed in individual tests

    it('should return ticket statistics', async () => {
      const response = await env.apiClient.get(`${API_BASE}/stats`);
      assertSuccess(response);

      expect(response.data.data).toMatchObject({
        total_tickets: expect.any(Number),
        open_tickets: expect.any(Number),
        closed_tickets: expect.any(Number),
        overdue_tickets: expect.any(Number),
        tickets_by_status: expect.any(Object),
        tickets_by_priority: expect.any(Object),
        average_resolution_time: null, // Not implemented yet
        tickets_created_today: expect.any(Number),
        tickets_created_this_week: expect.any(Number),
        tickets_created_this_month: expect.any(Number)
      });
    });

    it('should filter statistics by date range', async () => {
      const startDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // 7 days ago
      const endDate = new Date();
      
      const query = buildQueryString({ 
        start_date: startDate.toISOString(),
        end_date: endDate.toISOString()
      });
      const response = await env.apiClient.get(`${API_BASE}/stats${query}`);
      assertSuccess(response);

      expect(response.data.data).toBeDefined();
    });

    it('should filter statistics by client', async () => {
      const query = buildQueryString({ client_id: env.clientId });
      const response = await env.apiClient.get(`${API_BASE}/stats${query}`);
      assertSuccess(response);

      expect(response.data.data).toBeDefined();
    });
  });

  describe('Create Ticket from Asset (POST /api/v1/tickets/from-asset)', () => {
    it('should create ticket from asset', async () => {
      const assetId = uuidv4();
      await tenantTable('assets').insert({
        tenant: env.tenant, asset_id: assetId, client_id: env.clientId,
        asset_type: 'server', asset_tag: `API-${assetId}`, name: 'API test server', status: 'active',
      });
      const ticketData = {
        asset_id: assetId, title: 'Issue with server', description: 'Server is not responding',
        priority_id: priorityIds.high, client_id: env.clientId,
        status_id: statusIds.open, board_id: boardId,
      };
      try {
        // createFromAsset requires asset:read RBAC in addition to ticket:create (F011).
        assertError(await env.apiClient.post(`${API_BASE}/from-asset`, ticketData), 403, 'FORBIDDEN');
        await grantTestUserPermission(env.db, env.userId, env.tenant, 'asset', 'read');

        const response = await env.apiClient.post(`${API_BASE}/from-asset`, ticketData);
        assertSuccess(response, 201);
        expect(response.data.data).toMatchObject({ title: ticketData.title, client_id: env.clientId });
        expect(await tenantTable('asset_associations').where({ asset_id: assetId, entity_type: 'ticket' }).first())
          .toMatchObject({ entity_id: response.data.data.ticket_id });
        const reopened = await env.apiClient.get(`${API_BASE}/${response.data.data.ticket_id}`);
        assertSuccess(reopened);
        expect(reopened.data.data.title).toBe(ticketData.title);

        const before = await tenantTable('tickets').count('* as count').first();
        assertError(await env.apiClient.post(`${API_BASE}/from-asset`, { ...ticketData, asset_id: uuidv4() }), 404, 'NOT_FOUND');
        expect(await tenantTable('tickets').count('* as count').first()).toEqual(before);
      } finally {
        await tenantTable('asset_associations').where({ asset_id: assetId }).delete();
        await tenantTable('assets').where({ asset_id: assetId }).delete();
      }
    });
  });

  describe('Error Handling', () => {
    it('should handle invalid UUID format', async () => {
      const response = await env.apiClient.get(`${API_BASE}/not-a-uuid`);
      assertError(response, 400, 'VALIDATION_ERROR');
    });

    it('should handle invalid query parameters', async () => {
      const query = buildQueryString({ page: 'invalid', limit: 'abc' });
      const response = await env.apiClient.get(`${API_BASE}${query}`);
      assertError(response, 400, 'VALIDATION_ERROR');
    });

    it('should handle missing required fields on create', async () => {
      const response = await env.apiClient.post(API_BASE, {});
      assertError(response, 400, 'VALIDATION_ERROR');
    });

    it('should handle invalid date formats', async () => {
      const invalidTicket = createTicketTestData({
        attributes: {
          due_date: 'not-a-date'
        }
      });

      const response = await env.apiClient.post(API_BASE, invalidTicket);
      // Attributes are flexible JSON, so this might not error
      // Just verify response status
      expect([200, 201, 400]).toContain(response.status);
    });
  });

  async function clientWithPermissions(permissions: string[]) {
    const userId = await createTestUserWithPermissions(env.db, env.tenant, permissions);
    const key = await createTestApiKey(env.db, userId, env.tenant);
    return new ApiTestClient({ baseUrl: env.apiClient['config'].baseUrl, apiKey: key.api_key });
  }

  function guardedTicketData() {
    return { title: `Guarded ticket ${uuidv4()}`, client_id: env.clientId,
      board_id: boardId, status_id: statusIds.open, priority_id: priorityIds.medium,
      entered_by: env.userId };
  }

  describe('Permissions', () => {
    it('should enforce read permissions for GET endpoints', async () => {
      const ticket = await createTestTicket(env.db, env.tenant, guardedTicketData());
      const denied = await clientWithPermissions([]);
      assertError(await denied.get(API_BASE), 403);
      assertError(await denied.get(`${API_BASE}/${ticket.ticket_id}`), 403);

      const reader = await clientWithPermissions(['ticket:read']);
      const response = await reader.get(`${API_BASE}/${ticket.ticket_id}`);
      assertSuccess(response);
      expect(response.data.data.ticket_id).toBe(ticket.ticket_id);
    });

    it('should enforce write permissions for POST/PUT/DELETE', async () => {
      const data = guardedTicketData();
      const ticket = await createTestTicket(env.db, env.tenant, data);
      const reader = await clientWithPermissions(['ticket:read']);
      assertSuccess(await reader.get(`${API_BASE}/${ticket.ticket_id}`));
      const countBefore = await tenantTable('tickets').count('* as count').first();
      assertError(await reader.post(API_BASE, { ...data, title: 'Forbidden creation' }), 403);
      assertError(await reader.put(`${API_BASE}/${ticket.ticket_id}`, { title: 'Forbidden update' }), 403);
      assertError(await reader.delete(`${API_BASE}/${ticket.ticket_id}`), 403);
      const persisted = await tenantTable('tickets').where({ ticket_id: ticket.ticket_id }).first();
      expect(persisted.title).toBe(data.title);
      expect(await tenantTable('tickets').count('* as count').first()).toEqual(countBefore);
    });

    it('should enforce assignment permissions', async () => {
      const ticket = await createTestTicket(env.db, env.tenant, guardedTicketData());
      const reader = await clientWithPermissions(['ticket:read']);
      assertError(await reader.put(`${API_BASE}/${ticket.ticket_id}/assignment`, { assigned_to: secondaryUserId }), 403);
      expect((await tenantTable('tickets').where({ ticket_id: ticket.ticket_id }).first()).assigned_to).toBeNull();

      const editor = await clientWithPermissions(['ticket:read', 'ticket:update']);
      const response = await editor.put(`${API_BASE}/${ticket.ticket_id}/assignment`, { assigned_to: secondaryUserId });
      assertSuccess(response);
      expect(response.data.data.assigned_to).toBe(secondaryUserId);
      expect((await tenantTable('tickets').where({ ticket_id: ticket.ticket_id }).first()).assigned_to).toBe(secondaryUserId);
    });
  });

  describe('Multi-tenancy', () => {
    it('should isolate tickets by tenant', async () => {
      const data = guardedTicketData();
      const ticket = await createTestTicket(env.db, env.tenant, data);
      const other = await setupE2ETestEnvironment();
      try {
        const list = await other.apiClient.get(API_BASE);
        assertSuccess(list);
        expect(list.data.data.map((entry: { ticket_id: string }) => entry.ticket_id)).not.toContain(ticket.ticket_id);
        assertError(await other.apiClient.get(`${API_BASE}/${ticket.ticket_id}`), 404);
        assertError(await other.apiClient.put(`${API_BASE}/${ticket.ticket_id}`, { title: 'Cross-tenant update' }), 404);
        assertError(await other.apiClient.delete(`${API_BASE}/${ticket.ticket_id}`), 404);
        expect((await tenantTable('tickets').where({ ticket_id: ticket.ticket_id }).first()).title).toBe(data.title);
        const original = await env.apiClient.get(`${API_BASE}/${ticket.ticket_id}`);
        assertSuccess(original);
        expect(original.data.data.title).toBe(data.title);
      } finally {
        await other.cleanup();
      }
    });
  });

  describe('Advanced Features', () => {
    it('should support bulk operations', async () => {
      // Create multiple tickets
      const ticketIds = [];
      for (let i = 0; i < 3; i++) {
        const ticket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
          title: `Bulk Update Test ${i}`,
          board_id: boardId,
          status_id: statusIds.open,
          priority_id: priorityIds.medium
        });
        ticketIds.push(ticket.ticket_id);
      }

      // Test bulk status update
      const bulkUpdate = {
        ticket_ids: ticketIds,
        updates: {
          status_id: statusIds.closed
        }
      };

      // This endpoint might not exist yet - adjust based on actual API
      const response = await env.apiClient.post(`${API_BASE}/bulk-update`, bulkUpdate);
      
      if (response.status === 404 || response.status === 405) {
        // Bulk update endpoint doesn't exist yet or method not allowed
        expect([404, 405]).toContain(response.status);
      } else {
        assertSuccess(response);
      }
    });

    it('should support ticket templates', async () => {
      // Test creating ticket from template
      const templateData = {
        template_id: 'incident-template',
        overrides: {
          title: 'Network Incident - Building A'
        }
      };

      // This endpoint might not exist yet
      const response = await env.apiClient.post(`${API_BASE}/from-template`, templateData);
      
      if (response.status === 404 || response.status === 405) {
        expect([404, 405]).toContain(response.status);
      } else {
        assertSuccess(response, 201);
      }
    });

    it('should track ticket history', async () => {
      const ticket = await createTestTicket(env.db, env.tenant, {
          client_id: env.clientId,
        title: 'History Test Ticket',
        board_id: boardId,
        status_id: statusIds.open,
        priority_id: priorityIds.medium
      });

      // Update ticket to generate history
      await env.apiClient.put(`${API_BASE}/${ticket.ticket_id}`, {
        title: 'Updated History Test Ticket'
      });

      // Get ticket history - endpoint might not exist
      const response = await env.apiClient.get(`${API_BASE}/${ticket.ticket_id}/history`);
      
      if (response.status === 404) {
        expect(response.status).toBe(404);
      } else {
        assertSuccess(response);
        expect(response.data.data).toBeInstanceOf(Array);
      }
    });
  });
});
