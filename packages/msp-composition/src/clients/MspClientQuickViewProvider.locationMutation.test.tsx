// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const secureActions = vi.hoisted(() => ({
  getProjectClientQuickView: vi.fn(),
  getProjectClientLocationsQuickView: vi.fn(),
  updateProjectClientQuickView: vi.fn(),
  updateProjectClientLocationQuickView: vi.fn(),
  mutateProjectClientLocationQuickView: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/projects/actions', () => secureActions);
vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: vi.fn(async () => []) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { useClientCrossFeature } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { MspClientQuickViewProvider } from './MspClientQuickViewProvider';

function MutationConsumer({ mutation }: { mutation: import('@alga-psa/clients/context/ClientCrossFeatureContext').ClientLocationMutation }) {
  const { mutateClientQuickViewLocation } = useClientCrossFeature();
  return <button onClick={() => void mutateClientQuickViewLocation?.('client-1', mutation, 'project-1')}>Mutate</button>;
}

afterEach(() => cleanup());

describe('tickets quick-view provider location mutation', () => {
  it.each([
    ['create', { kind: 'create', data: { location_name: 'Remote Office' } }],
    ['delete', { kind: 'delete', locationId: 'location-2' }],
    ['default selection', { kind: 'setDefault', locationId: 'location-2' }],
  ] as const)('forwards authorized %s mutations with client and source-project context', async (_label, mutation) => {
    render(<MspClientQuickViewProvider><MutationConsumer mutation={mutation} /></MspClientQuickViewProvider>);
    screen.getByRole('button', { name: 'Mutate' }).click();
    await vi.waitFor(() => expect(secureActions.mutateProjectClientLocationQuickView)
      .toHaveBeenCalledWith('client-1', mutation, 'project-1'));
  });
});
