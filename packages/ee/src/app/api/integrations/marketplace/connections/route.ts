import { dynamic, marketplaceEeUnavailable, runtime } from '../_stub';

export { dynamic, runtime };

export async function GET(): Promise<Response> {
  return marketplaceEeUnavailable();
}

export async function POST(): Promise<Response> {
  return marketplaceEeUnavailable();
}
