import { ApiTaxProviderController } from '@/lib/api/controllers/ApiTaxProviderController';

const controller = new ApiTaxProviderController();

export const GET = controller.getSettings();
export const PUT = controller.updateSettings();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
