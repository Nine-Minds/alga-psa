import { describe, expect, it } from 'vitest';
import { ticketProjectionRedactions, ticketReadFieldHidden, ticketReadMask, redactTicketReadPayload } from './ticketReadRedaction';

describe('ticket read redaction paths', () => {
  it.each(['users.first_name', 'users.last_name'])('hides both ticket display names for %s', (field) => {
    expect(ticketReadFieldHidden([field], 'assigned_to_name')).toBe(true);
    expect(ticketReadFieldHidden([field], 'entered_by_name')).toBe(true);
    expect(redactTicketReadPayload({
      assigned_to: 'assigned-id',
      assigned_to_name: 'Assigned Person',
      entered_by: 'enterer-id',
      entered_by_name: 'Entering Person',
      title: 'Readable title',
    }, [field])).toMatchObject({
      assigned_to: 'assigned-id',
      assigned_to_name: null,
      entered_by: 'enterer-id',
      entered_by_name: null,
      title: 'Readable title',
    });
  });

  it('keeps category and location display dependencies masked', () => {
    expect(ticketReadFieldHidden(['category_id'], 'category_name')).toBe(true);
    expect(ticketReadFieldHidden(['location_id'], 'location_name')).toBe(true);
  });

  it.each(['ticket_number', 'tickets.ticket_number', 'fields.ticket_number', 'values.ticket_number'])(
    'suppresses the ticket when identity path %s is restricted',
    (field) => expect(ticketReadMask([field]).dropResource).toBe(true),
  );

  it.each(['title', 'fields.title', 'values.title'])('normalizes supported field path %s', (field) => {
    expect(ticketReadMask([field]).dropResource).toBe(false);
    expect(ticketReadFieldHidden([field], 'title')).toBe(true);
    expect(ticketReadFieldHidden([field], 'description')).toBe(false);
    expect(redactTicketReadPayload({ title: 'Secret', description: 'Permitted' }, [field])).toMatchObject({
      title: 'Restricted ticket',
      description: 'Permitted',
    });
  });

  it('normalizes ticket.description as the built-in description field', () => {
    expect(ticketReadMask(['ticket.description']).dropResource).toBe(false);
    expect(ticketReadFieldHidden(['ticket.description'], 'ticket_id')).toBe(false);
    expect(ticketReadFieldHidden(['ticket.description'], 'title')).toBe(false);
    expect(ticketReadFieldHidden(['ticket.description'], 'description')).toBe(true);
    expect(redactTicketReadPayload({ description: 'Private description' }, ['ticket.description']).description).toBeNull();
    expect(ticketProjectionRedactions(['ticket.description'])).toEqual(['description']);
    expect(ticketProjectionRedactions(['fields.ticket.description'])).toEqual(['description']);
  });

  it('uses exact aliases from the shared projector for non-list spellings', () => {
    expect(ticketReadMask(['fields.clientName']).dropResource).toBe(false);
    expect(ticketReadFieldHidden(['fields.clientName'], 'client_name')).toBe(true);
    expect(ticketReadMask(['fields.clientName.future']).dropResource).toBe(true);
  });

  it('projects restricted attribute keys case-insensitively while preserving built-in fields and permitted keys', () => {
    const row = {
      title: 'Visible ticket title',
      status_name: 'Open',
      description: 'Restricted description',
      attributes: {
        title: 'PRIVATE ATTRIBUTE TITLE',
        STATUS_ID: 'private-status-id',
        DeScRiPtIoN: 'PRIVATE ATTRIBUTE DESCRIPTION',
        visible_alias: 'preserved',
      },
    };

    const projected = redactTicketReadPayload(row, [
      'attributes.title', 'ticket.attributes.status_id', 'tickets.attributes.description',
    ]);

    expect(projected.title).toBe('Visible ticket title');
    expect(projected.status_name).toBe('Open');
    expect(projected.description).toBeNull();
    expect(projected.attributes).toEqual({ visible_alias: 'preserved' });
    expect(JSON.stringify(projected)).not.toContain('PRIVATE ATTRIBUTE');
  });

  it.each(['attributes.*', 'ticket.attributes.*', 'tickets.attributes.*'])(
    'masks the full attributes object without hiding unrelated ticket fields for %s',
    (field) => {
      const projected = redactTicketReadPayload({
        title: 'Visible ticket title',
        status_name: 'Open',
        description: 'Private description',
        attributes: { description: 'Private description', private_value: 'Private value' },
      }, [field]);

      expect(projected).toMatchObject({
        title: 'Visible ticket title',
        status_name: 'Open',
        description: null,
        attributes: null,
      });
      expect(JSON.stringify(projected)).not.toContain('Private value');
    },
  );

  it.each(['mystery.title', 'title.unknown', 'fields.mystery.title', 'values.mystery.title', 'FIELDS.title', '*'])(
    'fails closed for unsupported or whole-resource path %s',
    (field) => expect(ticketReadMask([field]).dropResource).toBe(true),
  );
});
