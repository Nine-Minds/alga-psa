import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { TENANT_TABLE_MANIFEST, tenantExportOrder } from './tenantTableManifest';

describe('tenant export order', () => {
  it('exports every declared table exactly once', () => {
    const declaredExports = TENANT_TABLE_MANIFEST.filter(entry => entry.export).map(entry => entry.table);
    const order = tenantExportOrder();
    expect(order).toHaveLength(declaredExports.length);
    expect(new Set(order).size).toBe(order.length);
    expect(order).toEqual(expect.arrayContaining(declaredExports));
    expect(order).toContain('tenant_payment_terms');
  });

  it('exports email send operations after their channels', () => {
    const order = tenantExportOrder();
    expect(order.indexOf('email_conversation_follow_ups')).toBeGreaterThan(order.indexOf('email_conversation_channels'));
    expect(order).toContain('email_conversation_channels');
    expect(order).toContain('email_conversation_send_operations');
    const receipts = order.indexOf('email_conversation_inbound_receipts');
    expect(receipts).toBeGreaterThan(order.indexOf('conversation_message_publications'));
    expect(order).toContain('email_conversation_outbound_routes');
    expect(order.indexOf('email_conversation_send_operations')).toBeLessThan(order.indexOf('email_conversation_outbound_routes'));
    expect(order.indexOf('email_conversation_channels')).toBeLessThan(order.indexOf('email_conversation_send_operations'));
  });

  it('exports drafts after their conversations and message receipts after their comments', () => {
    const order = tenantExportOrder();
    expect(order).toContain('conversations');
    expect(order).toContain('comments');
    expect(order).toContain('conversation_lineage');
    expect(order.indexOf('conversation_lineage')).toBeGreaterThan(order.indexOf('comments'));
    expect(order).toContain('conversation_drafts');
    expect(order.indexOf('conversations')).toBeLessThan(order.indexOf('conversation_drafts'));
    expect(order).toContain('conversation_message_publications');
    expect(order.indexOf('conversations')).toBeLessThan(order.indexOf('conversation_message_publications'));
    expect(order.indexOf('comments')).toBeLessThan(order.indexOf('conversation_message_publications'));
    expect(order).toContain('conversation_notification_deliveries');
    expect(order.indexOf('conversation_message_events')).toBeLessThan(order.indexOf('conversation_notification_deliveries'));
    for (const table of ['conversation_message_events', 'conversation_participants']) {
      expect(order).toContain(table);
      expect(order.indexOf('conversations')).toBeLessThan(order.indexOf(table));
    }
  });

  it('exports conversation file receipts before their files, both after conversations', () => {
    const order = tenantExportOrder();
    expect(order.indexOf('conversations')).toBeGreaterThan(-1);
    expect(order.indexOf('conversation_file_publications')).toBeGreaterThan(order.indexOf('conversations'));
    expect(order.indexOf('conversation_files')).toBeGreaterThan(order.indexOf('conversation_file_publications'));
  });

  it('exports fixed-fee service entries alongside ticket materials', () => {
    const order = tenantExportOrder();
    expect(order.indexOf('ticket_materials')).toBeGreaterThan(-1);
    expect(order[order.indexOf('ticket_materials') + 1]).toBe('ticket_fixed_fee_services');
  });

  it('exports the catalog before the installations that refer to it', () => {
    const order = tenantExportOrder();
    expect(order[order.indexOf('asset_software') - 1]).toBe('software_catalog');
  });

  it('is what tenant-export.ts reads, and the literal list is gone', () => {
    const src = readFileSync(path.resolve(__dirname, '../../../../ee/server/src/lib/tenant-management/tenant-export.ts'), 'utf-8');
    expect(src).toContain('tenantExportOrder()');
    expect(src).not.toMatch(/TENANT_TABLES_EXPORT_ORDER\s*[:=]/);
  });
});
