import { randomUUID } from 'node:crypto';
import { ticketUpdateSchema, ticketUserEditableFieldsSchema } from '@alga-psa/tickets/schemas/ticket.schema';
import { updateTicketSchema } from '../../../lib/api/schemas/ticket';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const controller = read('../../../lib/api/controllers/ApiTicketController.ts');
const service = read('../../../lib/api/services/TicketService.ts');
const method = (source: string, name: string) => source.split(new RegExp(`^ +(?:private )?(?:async )?${name}\\(`, 'm'))[1]
  ?.split(/^  }/m)[0];

describe('REST ticket mutation authorization parity', () => {
  it.each([
    ['update', 'update', 'updateWithAuthorization'],
    ['updateStatus', 'updateStatus', 'updateWithAuthorization'],
    ['updateAssignment', 'update', 'updateWithAuthorization'],
    ['assignTeam', 'assignTeam', 'assignTeam'],
    ['removeTeam', 'removeTeam', 'removeTeam'],
    ['delete', 'delete', 'delete'],
  ])('%s reaches the shared locked ticket decision', (route, serviceEntry, write) => {
    expect(method(controller, route)).toContain(`this.${route === 'delete' ? 'service' : 'ticketService'}.${serviceEntry}(`);
    expect(method(service, write)).toContain('this.authorizeLockedTicket(trx,');
    expect(method(service, 'authorizeLockedTicket')).toContain('authorizeTicketRecordMutation({');
  });

  it('checks the proposed create inside the transaction before inserting', () => {
    const create = method(service, 'createTicket')!;
    const authorize = method(service, 'authorizeCreateCandidate');
    expect(create.indexOf('this.authorizeCreateCandidate(trx,')).toBeGreaterThan(create.indexOf('withTransaction(knex'));
    expect(create.indexOf('TicketModel.createTicketWithRetry')).toBeGreaterThan(create.indexOf('this.authorizeCreateCandidate(trx,'));
    expect(authorize).toContain('authorizeTicketRecordCandidate({');
    expect(authorize).toContain('viaPrincipalUserId: context.viaPrincipalUserId');
    expect(method(controller, 'createFromAsset')).toContain('this.ticketService.createFromAsset(');
    expect(method(service, 'createFromAsset')).toMatch(/authorizeCandidate: \(candidate\) => this\.authorizeCreateCandidate\(\s*trx, context, candidate,/);
  });

  it('documents the shared context, lock order and trusted admissions', () => {
    const root = '../../../../../';
    for (const file of [
      'packages/tickets/src/actions/optimizedTicketActions.ts',
      'packages/tickets/src/actions/ticketActions.ts',
    ]) {
      expect(read(root + file)).toContain('createTicketAuthorizationContext(trx,');
      expect(read(root + file)).not.toContain('function createTicketAuthorizationContext');
    }
    const portal = read(root + 'packages/authorization/src/portal/ticketAccess.server.ts');
    expect(portal).toContain('authorizeTicketRecordAccess(');
    expect(portal).toContain('authorizeTicketRecordMutation(');
    for (const file of [
      'packages/tickets/src/actions/ticketActions.ts',
      'packages/tickets/src/actions/ticketImportActions.ts',
      'packages/integrations/src/actions/integrations/telephonyActions.ts',
      'packages/jobs/src/lib/migrations/recordsImport/apply.ts',
      'server/src/lib/recordsImport/recordsImportActions.ts',
    ]) {
      expect(read(root + file)).toContain('isActiveInternalMspPrincipal(user)');
      expect(read(root + file)).not.toContain('function isActiveInternalMspPrincipal');
    }
    const contract = read(root + 'packages/authorization/src/README.ticket-authorization.md');
    for (const phrase of ['FOR UPDATE', 'FOR SHARE', 'Auto-close', 'collaboration']) expect(contract).toContain(phrase);
  });
});

describe('T006 editable ticket fields', () => {
  const allowed = {
    title: 'Updated', attributes: { description: 'Changed' },
    client_id: randomUUID(), board_id: randomUUID(), contact_name_id: null, location_id: null,
    status_id: randomUUID(), priority_id: randomUUID(), assigned_to: randomUUID(), due_date: null,
  };

  it('accepts the ticket details, description and bulk patch shapes', () => {
    expect(ticketUpdateSchema).toBe(ticketUserEditableFieldsSchema);
    expect(ticketUpdateSchema.parse(allowed)).toEqual(allowed);
    expect(updateTicketSchema.parse(allowed)).toEqual(allowed);
  });

  it.each([
    'master_ticket_id', 'closed_by', 'closed_at', 'entered_at', 'updated_by', 'source', 'ticket_origin',
    'email_metadata', 'assigned_team_id', 'escalated', 'escalation_level', 'escalated_at', 'escalated_by',
  ])('rejects generic %s writes', field => {
    expect(ticketUpdateSchema.safeParse({ [field]: null }).success).toBe(false);
    expect(updateTicketSchema.safeParse({ [field]: null }).success).toBe(false);
  });
});
