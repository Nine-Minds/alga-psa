// @vitest-environment node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { getClientEditHref } from '../../lib/clientRoutes';

const clientsSource = readFileSync(resolve(__dirname, 'Clients.tsx'), 'utf8');
const gridCardSource = readFileSync(resolve(__dirname, 'ClientGridCard.tsx'), 'utf8');
const listSource = readFileSync(resolve(__dirname, 'ClientsList.tsx'), 'utf8');

describe('getClientEditHref', () => {
  it('deep-links to the editable Details focus view for a client UUID', () => {
    expect(getClientEditHref('21866420-a073-44c4-940d-14af03a68880')).toBe(
      '/msp/clients/21866420-a073-44c4-940d-14af03a68880?tab=details',
    );
  });

  it('appends ?tab=details to /msp/clients/<id>', () => {
    expect(getClientEditHref('client-123')).toBe('/msp/clients/client-123?tab=details');
  });
});

describe('Clients edit navigation wiring', () => {
  it('re-exports getClientEditHref from Clients.tsx and uses it in handleEditClient', () => {
    expect(clientsSource).toContain('export { getClientEditHref }');

    const start = clientsSource.indexOf('const handleEditClient =');
    const end = clientsSource.indexOf('};', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const handlerBody = clientsSource.slice(start, end + 2);
    expect(handlerBody).toContain('router.push(getClientEditHref(clientId))');
    expect(handlerBody).not.toContain('router.push(`/msp/clients/${clientId}`)');
  });

  it('routes card-menu Edit through handleEditClient while keeping plain card clicks on the dashboard', () => {
    expect(gridCardSource).toContain("id: 'edit'");
    expect(gridCardSource).toContain('onSelect: () => handleEditClient(client.client_id)');
    expect(gridCardSource).toContain('router.push(`/msp/clients/${client.client_id}`);');
  });

  it('routes table-row Edit through handleEditClient while keeping plain row and name clicks on the dashboard', () => {
    expect(listSource).toContain('onSelect={() => handleEditClient(record.client_id)}');
    expect(listSource).toContain('href={`/msp/clients/${client.client_id}`}');
    expect(listSource).toContain('router.push(`/msp/clients/${client.client_id}`);');
  });
});
