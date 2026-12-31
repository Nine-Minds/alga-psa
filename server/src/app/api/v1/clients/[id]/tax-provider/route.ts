import { ApiTaxProviderController } from '@/lib/api/controllers/ApiTaxProviderController';

const controller = new ApiTaxProviderController();

export const GET = controller.getClientTaxProvider();
export const PUT = controller.setClientTaxProvider();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
