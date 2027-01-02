import { getSlaPolicies } from '@alga-psa/sla/actions/slaActions';

export async function loadClientSlaPolicies() {
  const result = await getSlaPolicies();
  return Array.isArray(result) ? result : [];
}
