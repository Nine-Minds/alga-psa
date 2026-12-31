import { describe, expect, it } from 'vitest';
import { interpretTicketRedactions, projectTicketRow } from './ticketFieldProjection';

describe('ticket redaction interpretation', () => {
  it.each(['description', 'ticket.description', 'tickets.description'])(
    'resolves %s to the built-in description projection', (redaction) => {
      const interpretation = interpretTicketRedactions([redaction]);
      const projected = projectTicketRow({
        description: 'RESTRICTED-SCORER-DESCRIPTION',
        attributes: {
          description: 'RESTRICTED-LOWER',
          DESCRIPTION: 'RESTRICTED-UPPER',
          DeScRiPtIoN: 'RESTRICTED-MIXED',
          visible_alias: 'PRESERVED',
        },
      }, interpretation);

      expect(interpretation.hiddenFields.has('description')).toBe(true);
      expect(projected).toEqual({ description: null, attributes: { visible_alias: 'PRESERVED' } });
    }
  );

  it('masks the derived description projection while keeping attributes.description key-scoped', () => {
    const interpretation = interpretTicketRedactions(['attributes.description']);
    const projected = projectTicketRow({
      description: 'PERMITTED-BUILT-IN-DESCRIPTION',
      attributes: {
        description: 'RESTRICTED-LOWER',
        DESCRIPTION: 'RESTRICTED-UPPER',
        DeScRiPtIoN: 'RESTRICTED-MIXED',
        visible_alias: 'PRESERVED',
      },
    }, interpretation);

    expect(interpretation.hiddenFields.has('description')).toBe(true);
    expect(projected).toEqual({ description: null, attributes: { visible_alias: 'PRESERVED' } });
  });

  it.each([
    ['attributes.ticket_tags', 'ticket_tags'],
    ['attributes.latest_activity_actor', 'latest_activity_actor'],
  ])('keeps %s as a JSON restriction without hiding derived metadata', (redaction, field) => {
    const interpretation = interpretTicketRedactions([redaction]);
    expect(interpretation.hiddenAttributes.has(field)).toBe(true);
    expect(interpretation.hiddenFields.has(field)).toBe(false);
  });

  it.each(['ticket_tags', 'latest_activity_actor'])('resolves built-in %s metadata restriction', (field) => {
    const interpretation = interpretTicketRedactions([field]);
    expect(interpretation.hiddenFields.has(field)).toBe(true);
  });
});
