import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const contactDetailsEditSource = readFileSync(
  new URL('./ContactDetailsEdit.tsx', import.meta.url),
  'utf8'
);

const contactActionsSource = readFileSync(
  new URL('../../actions/contact-actions/contactActions.tsx', import.meta.url),
  'utf8'
);

const contactCommandsSource = readFileSync(
  new URL('../../../../../shared/models/contactMutationCommands.ts', import.meta.url),
  'utf8'
);

describe('Contact inbound destination wiring', () => {
  it('T026: contact UI can set/clear override and persists through updateContact', () => {
    expect(contactDetailsEditSource).toContain("id={`${id}-inbound-ticket-destination-select`}");
    expect(contactDetailsEditSource).toContain("value={(contact as any).inbound_ticket_defaults_id || ''}");
    expect(contactDetailsEditSource).toContain("onValueChange={(value) => handleInputChange('inbound_ticket_defaults_id', value)}");
    expect(contactDetailsEditSource).toContain('allowClear={true}');
    expect(contactDetailsEditSource).toContain('onSave(updatedContact);');

    expect(contactActionsSource).toContain("tenantScopedTable(trx, 'inbound_ticket_defaults', tenant)");
    expect(contactActionsSource).toContain(
      "throw await contactError('errors.contact.destinationMissing', 'FOREIGN_KEY_ERROR: ');"
    );

    // The action clears an empty override and delegates the prepared patch to the shared writer.
    expect(contactActionsSource).toMatch(
      /updateContactAs\(trx, \{[\s\S]*prepare: async[\s\S]*inbound_ticket_defaults_id: inboundId === '' \? null : inboundId \?\? undefined/
    );
    expect(contactCommandsSource).toContain('ContactModel.updateContact(contactId, data, tenant, trx, {');
    expect(contactActionsSource).toContain("source: 'ui'");
  });
});
