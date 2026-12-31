import { ApiTaxProviderController } from '@/lib/api/controllers/ApiTaxProviderController';

const controller = new ApiTaxProviderController();

export const POST = controller.checkClientLocationTaxAddress();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
