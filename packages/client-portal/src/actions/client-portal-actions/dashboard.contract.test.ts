import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(
  path.resolve(__dirname, './dashboard.ts'),
  'utf8',
);

describe('dashboard action contract', () => {
  it('hides draft invoices from recent activity', () => {
    // Drafts (finalized_at IS NULL) must not appear in the activity feed —
    // they aren't visible in /billing/invoices either.
    expect(source).toContain(".whereNotNull('inv.finalized_at')");
  });

  it('returns a total service-requests count for the dashboard (not status-filtered)', () => {
    // Pending is a transient state on the default provider, so a pending-only
    // count would always read 0. Counting all submissions is the meaningful number.
    expect(source).toContain('serviceRequests:');
    expect(source).toContain("scopedDb.table('service_request_submissions')");
    expect(source).not.toMatch(/'execution_status':\s*['"]pending['"]/);
  });

  it('keeps service request fields in their canonical form through projection', () => {
    expect(source).toContain('projectReadableServiceRequestRows(trx, readScope, serviceRequests)');
    expect(source).not.toMatch(/request_name as name|execution_status as status/i);
  });

  it('extracts plain text from BlockNote JSON for ticket activity descriptions', () => {
    expect(source).toContain('extractPlainTextFromBlockNote');
    expect(source).toContain('summarizeForActivity');
  });

  it('emits all seven activity types', () => {
    // Original three plus quote/project/service_request/appointment.
    expect(source).toMatch(/type:\s*['"]ticket['"]/);
    expect(source).toMatch(/type:\s*['"]invoice['"]/);
    expect(source).toMatch(/type:\s*['"]asset['"]/);
    expect(source).toMatch(/type:\s*['"]quote['"]/);
    expect(source).toMatch(/type:\s*['"]project['"]/);
    expect(source).toMatch(/type:\s*['"]service_request['"]/);
    expect(source).toMatch(/type:\s*['"]appointment['"]/);
  });

  it('only surfaces client-meaningful quote states', () => {
    expect(source).toMatch(/whereIn\('status',\s*\[\s*'sent',\s*'accepted',\s*'rejected',\s*'expired'\s*\]\)/);
  });

  it('FR-B5: counts active devices by the deployable status kind', () => {
    // "Anything but the literal inactive" counted a device in a custom
    // "In repair" status as active devices on the portal dashboard.
    expect(source).toContain("import { listDeployableStatusSlugs } from '@alga-psa/assets/lib/assetStatusRegistry'");
    expect(source).toContain('await listDeployableStatusSlugs(trx, tenant)');
    expect(source).toContain(".whereIn('status', deployableSlugs)");
    expect(source).not.toContain(".andWhere('status', '!=', 'inactive')");
  });
});
