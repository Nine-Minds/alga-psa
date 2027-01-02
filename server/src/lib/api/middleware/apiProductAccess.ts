import { getTenantProduct, ProductAccessError } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';

export async function assertApiKeyProductAccess(tenant: string, url: string): Promise<void> {
  const productCode = await getTenantProduct(tenant);
  const pathname = new URL(url).pathname;
  if (resolveProductApiBehavior(productCode, pathname) === 'denied') {
    throw new ProductAccessError(`api:${pathname}`, productCode);
  }
}
