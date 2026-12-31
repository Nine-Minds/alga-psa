import { ApiTaxProviderController } from '@/lib/api/controllers/ApiTaxProviderController';

const controller = new ApiTaxProviderController();

export const GET = controller.getServiceProviderTaxCode();
export const PUT = controller.setServiceProviderTaxCode();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
