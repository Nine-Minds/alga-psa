import { expect, it, vi } from 'vitest';
import { getSlaPolicies } from '@alga-psa/sla/actions/slaActions';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { loadClientSlaPolicies } from './loadClientSlaPolicies';

vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: vi.fn() }));

it('supplies an empty policy list when the optional SLA read is denied', async () => {
  vi.mocked(getSlaPolicies).mockResolvedValueOnce(permissionError('Cannot view SLA policies'));
  await expect(loadClientSlaPolicies()).resolves.toEqual([]);
});
