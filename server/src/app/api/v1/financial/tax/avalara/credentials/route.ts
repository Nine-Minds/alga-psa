import { ApiTaxProviderController } from '@/lib/api/controllers/ApiTaxProviderController';

const controller = new ApiTaxProviderController();

export const PUT = controller.saveAvalaraCredentials();
export const DELETE = controller.clearAvalaraCredentials();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
