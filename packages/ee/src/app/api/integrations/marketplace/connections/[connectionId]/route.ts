import { dynamic, marketplaceEeUnavailable, runtime } from '../../_stub';

export { dynamic, runtime };

export async function PATCH(): Promise<Response> {
  return marketplaceEeUnavailable();
}
