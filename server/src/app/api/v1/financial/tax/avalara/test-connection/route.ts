import { ApiTaxProviderController } from '@/lib/api/controllers/ApiTaxProviderController';

const controller = new ApiTaxProviderController();

export const POST = controller.testAvalaraConnection();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
