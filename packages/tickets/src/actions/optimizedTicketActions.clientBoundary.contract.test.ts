// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, file), 'utf8');

describe('ticket client option and drawer authorization boundary', () => {
  it('serializes only authorized picker fields and gates related metadata hydration', () => {
    const source = read('./optimizedTicketActions.ts');
    const start = source.indexOf('export const getTicketFormOptions');
    const end = source.indexOf('/**\n * Update ticket with proper caching', start);
    const action = source.slice(start, end);
    const projection = action.slice(action.indexOf('// Client picker rows'), action.indexOf('// Contact and client tag definitions'));
    const hydration = action.slice(action.indexOf('// --- Add Logo URL Processing ---'), action.indexOf('// --- End Logo URL Processing ---'));

    expect(projection).toContain("hasPermission(user, 'client', 'read', trx)");
    expect(projection).toContain('createClientAccessDecider');
    expect(projection).toContain('decision?.allowed');
    expect(projection).toContain("isClientQuickViewFieldHidden(decision.redactedFields, 'client_name')");
    expect(projection).toContain(".select('c.client_id', 'c.client_name', 'c.client_type', 'c.is_inactive')");
    expect(projection).not.toContain(".select('c.*')");
    expect(hydration).toContain('logoEligibleIds');
    expect(hydration).toContain('tagEligibleIds');
    expect(hydration).toContain("isClientQuickViewFieldHidden(client.redactedFields, 'logoUrl')");
    expect(action).toContain('clients: clientsWithLogos');
    expect(action).not.toContain('...clientData');
  });

  it('does not pass a picker row or legacy client detail through the tickets drawer host', () => {
    const dashboard = read('../components/TicketingDashboard.tsx');
    const host = read('../../../msp-composition/src/tickets/MspTicketsPageClient.tsx');
    const quickView = read('../../../clients/src/components/clients/ClientQuickView.tsx');
    const drawerStart = dashboard.indexOf('const onQuickViewClient');
    const drawerEnd = dashboard.indexOf('const onQuickViewContact', drawerStart);
    const drawer = dashboard.slice(drawerStart, drawerEnd);

    expect(drawer).not.toContain('getClientById(');
    expect(drawer).toContain('renderClientDetails({ id: `${id}-client-details` })');
    expect(host).toContain('<ClientQuickView id={id}');
    expect(quickView).toContain('Always hydrate by ID');
    expect(quickView).toContain('loadClientQuickView(resolvedClientId, sourceProjectId)');
    expect(quickView).toContain('quickViewAccess?.canUpdate !== true');
    expect(quickView).toContain('access?.canManageLocations === true');
  });
});
