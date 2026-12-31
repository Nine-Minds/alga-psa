import { describe, expect, it } from 'vitest';

import {
  applyPayloadAllowlist,
  ALWAYS_INCLUDED_KEYS_BY_ENTITY,
  defaultSelectablePayloadFieldsForEntity,
  OPT_IN_ONLY_PAYLOAD_FIELDS_BY_ENTITY,
  payloadFieldsByEntitySchema,
  WEBHOOK_ASSET_PAYLOAD_FIELDS,
  WEBHOOK_CHECKOUT_PAYLOAD_FIELDS,
  WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
  WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY,
} from '../payloadFields';

describe('webhook payload fields', () => {
  it('validates field selections against the shared entity registry', () => {
    expect(
      payloadFieldsByEntitySchema.safeParse({
        ticket: ['title', 'comments'],
      }).success,
    ).toBe(true);

    const unknownEntity = payloadFieldsByEntitySchema.safeParse({
      invoice: ['invoice_number'],
    });
    expect(unknownEntity.success).toBe(false);
    expect(unknownEntity.error?.issues[0]).toEqual(expect.objectContaining({
      params: {
        messageKey: 'msp/profile:errors.webhooks.validation.unknownEntity',
        messageParams: { entity: 'invoice' },
      },
    }));

    expect(
      payloadFieldsByEntitySchema.safeParse({
        ticket: ['not_a_ticket_field'],
      }).success,
    ).toBe(false);

    expect(
      payloadFieldsByEntitySchema.safeParse({
        project: ['project_name', 'phases', 'task_name', 'tags'],
      }).success,
    ).toBe(true);

    expect(
      payloadFieldsByEntitySchema.safeParse({
        project: ['not_a_project_field'],
      }).success,
    ).toBe(false);
  });

  it('projects payloads while retaining always-included entity keys', () => {
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.ticket).toContain('title');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.project).toContain('project_name');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.project).toContain('task_name');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.project).toContain('phases');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.project).toContain('task_counts');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.project).toContain('tags');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.project).not.toContain('project_id');
    expect(ALWAYS_INCLUDED_KEYS_BY_ENTITY.project).toEqual(['project_id']);

    const projected = applyPayloadAllowlist(
      'ticket',
      {
        ticket_id: 'ticket-1',
        title: 'Printer issue',
        client_name: 'Acme',
      },
      ['title'],
    );

    expect(projected).toEqual({
      ticket_id: 'ticket-1',
      title: 'Printer issue',
    });
  });

  it('returns the original payload when no allowlist is configured', () => {
    const payload = {
      ticket_id: 'ticket-1',
      title: 'Printer issue',
      client_name: 'Acme',
    };

    expect(applyPayloadAllowlist('ticket', payload, null)).toBe(payload);
  });

  it('retains extra always-included keys when projecting a subset', () => {
    const payload = {
      project_id: 'project-1',
      task_id: 'task-1',
      task_name: 'Plan rollout',
      internal_note: 'not selectable',
    };

    expect(applyPayloadAllowlist('project', payload, ['task_name'])).toEqual({
      project_id: 'project-1',
      task_name: 'Plan rollout',
    });

    expect(
      applyPayloadAllowlist('project', payload, ['task_name'], ['task_id']),
    ).toEqual({
      project_id: 'project-1',
      task_id: 'task-1',
      task_name: 'Plan rollout',
    });
  });

  it('keeps the origin of a ticket or task change whatever is selected, without making it selectable', () => {
    const origin = { kind: 'api_key', id: 'key-1' };
    expect(applyPayloadAllowlist('ticket', { ticket_id: 'ticket-1', title: 'Alert', origin }, [])).toEqual({ ticket_id: 'ticket-1', origin });
    expect(applyPayloadAllowlist('project', { project_id: 'project-1', task_name: 'Plan', origin: null }, [])).toEqual({ project_id: 'project-1', origin: null });
    expect(applyPayloadAllowlist('contact', { contact_id: 'contact-1', origin }, [])).toEqual({ contact_id: 'contact-1' });
    expect(payloadFieldsByEntitySchema.safeParse({ ticket: ['origin'] }).success).toBe(false);
  });

  it('allows selecting and projecting ticket_origin and source on ticket payloads', () => {
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.ticket).toContain('ticket_origin');
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.ticket).toContain('source');
    expect(
      payloadFieldsByEntitySchema.safeParse({
        ticket: ['ticket_origin', 'source'],
      }).success,
    ).toBe(true);

    const payload = {
      ticket_id: 'ticket-1',
      title: 'Alert',
      ticket_origin: 'api',
      source: 'ninjaone',
    };

    expect(applyPayloadAllowlist('ticket', payload, ['ticket_origin', 'source'])).toEqual({
      ticket_id: 'ticket-1',
      ticket_origin: 'api',
      source: 'ninjaone',
    });

    expect(applyPayloadAllowlist('ticket', payload, ['title'])).toEqual({
      ticket_id: 'ticket-1',
      title: 'Alert',
    });
  });
});

describe('client / contact / client_location payload fields', () => {
  it('registers allowlist entities and accepts their selectable fields', () => {
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.client).toBeDefined();
    expect(payloadFieldsByEntitySchema.safeParse({ contact: ['client_id', 'changed_fields'] }).success).toBe(true);
    expect(payloadFieldsByEntitySchema.safeParse({ client_location: ['client_id'] }).success).toBe(true);
    expect(payloadFieldsByEntitySchema.safeParse({ contact: ['email'] }).success).toBe(false);
  });

  it('always keeps the entity id, even with an empty selection', () => {
    expect(ALWAYS_INCLUDED_KEYS_BY_ENTITY.client).toEqual(['client_id']);
    expect(ALWAYS_INCLUDED_KEYS_BY_ENTITY.contact).toEqual(['contact_id']);
    expect(ALWAYS_INCLUDED_KEYS_BY_ENTITY.client_location).toEqual(['location_id']);
    expect(
      applyPayloadAllowlist('contact', { contact_id: 'c', client_id: 'k', changed_fields: ['x'] }, []),
    ).toEqual({ contact_id: 'c' });
  });
});

describe('asset and checkout payload fields (F109)', () => {
  it('registers asset and checkout allowlists and always-included keys', () => {
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.asset).toEqual(WEBHOOK_ASSET_PAYLOAD_FIELDS);
    expect(WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY.checkout).toEqual(WEBHOOK_CHECKOUT_PAYLOAD_FIELDS);
    expect(ALWAYS_INCLUDED_KEYS_BY_ENTITY.asset).toEqual(['asset_id']);
    expect(ALWAYS_INCLUDED_KEYS_BY_ENTITY.checkout).toEqual(['checkout_id']);
    expect(WEBHOOK_ASSET_PAYLOAD_FIELDS).not.toContain('asset_id');
    expect(WEBHOOK_ASSET_PAYLOAD_FIELDS).toContain('checkout_id');
    expect(WEBHOOK_CHECKOUT_PAYLOAD_FIELDS).not.toContain('checkout_id');
    expect(WEBHOOK_CHECKOUT_PAYLOAD_FIELDS).toContain('asset_id');
    expect(OPT_IN_ONLY_PAYLOAD_FIELDS_BY_ENTITY.asset).toEqual(WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS);
    expect(OPT_IN_ONLY_PAYLOAD_FIELDS_BY_ENTITY.checkout).toEqual(WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS);
  });

  it('excludes commercial fields by default (allowedFields === null) and delivers them only when explicitly selected', () => {
    const fullPayload = {
      asset_id: 'asset-1',
      client_id: 'client-1',
      name: 'MacBook Pro',
      asset_tag: 'AST-001',
      holder_kind: 'contact',
      holder_id: 'contact-1',
      holder_name: 'Jane Doe',
      purchase_cost: 249900,
      purchase_cost_currency: 'USD',
      purchase_date: '2026-01-15T00:00:00.000Z',
      order_number: 'PO-9001',
      vendor_id: 'vendor-1',
    };

    const defaultDelivered = applyPayloadAllowlist('asset', fullPayload, null);
    expect(defaultDelivered).toEqual({
      asset_id: 'asset-1',
      client_id: 'client-1',
      name: 'MacBook Pro',
      asset_tag: 'AST-001',
      holder_kind: 'contact',
      holder_id: 'contact-1',
      holder_name: 'Jane Doe',
    });
    for (const commercialField of WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS) {
      expect(defaultDelivered).not.toHaveProperty(commercialField);
      expect(defaultSelectablePayloadFieldsForEntity('asset')).not.toContain(commercialField);
      expect(defaultSelectablePayloadFieldsForEntity('checkout')).not.toContain(commercialField);
    }

    const optedIn = applyPayloadAllowlist('asset', fullPayload, ['name', 'purchase_cost', 'purchase_cost_currency']);
    expect(optedIn).toEqual({
      asset_id: 'asset-1',
      name: 'MacBook Pro',
      purchase_cost: 249900,
      purchase_cost_currency: 'USD',
    });

    const checkoutDefault = applyPayloadAllowlist(
      'checkout',
      { checkout_id: 'co-1', asset_id: 'asset-1', purchase_cost: 9900, vendor_id: 'v-1' },
      null,
    );
    expect(checkoutDefault).toEqual({ checkout_id: 'co-1', asset_id: 'asset-1' });
  });

  it('rejects license key fields in schema and never retains them', () => {
    for (const secretField of ['product_key', 'license_key', 'serial_key']) {
      expect(WEBHOOK_ASSET_PAYLOAD_FIELDS).not.toContain(secretField);
      expect(WEBHOOK_CHECKOUT_PAYLOAD_FIELDS).not.toContain(secretField);
      expect(
        payloadFieldsByEntitySchema.safeParse({ asset: [secretField] }).success,
        `asset:${secretField}`,
      ).toBe(false);
      expect(
        payloadFieldsByEntitySchema.safeParse({ checkout: [secretField] }).success,
        `checkout:${secretField}`,
      ).toBe(false);
    }

    expect(
      payloadFieldsByEntitySchema.safeParse({
        asset: ['name', 'holder_name', 'purchase_cost', 'vendor_id'],
        checkout: ['asset_id', 'holder_kind', 'order_number'],
      }).success,
    ).toBe(true);

    expect(
      applyPayloadAllowlist(
        'asset',
        { asset_id: 'asset-1', name: 'Server', product_key: 'SECRET-KEY', license_key: 'SECRET-2' },
        ['name'],
      ),
    ).toEqual({ asset_id: 'asset-1', name: 'Server' });
  });
});
