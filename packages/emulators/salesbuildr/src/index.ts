import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { SalesbuildrEmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const salesbuildrEmulator: EmulatorPackage<SalesbuildrEmulatorCore> = {
  id: 'salesbuildr',
  displayName: 'Salesbuildr',
  defaultPort: 4140,
  createCore: (env) => new SalesbuildrEmulatorCore(env),
  wire,
  register,
};

export default salesbuildrEmulator;
export { salesbuildrEmulator as emulator };
export {
  PUBLIC_API_KEY,
  SALESBUILDR_API_PATH,
  SALESBUILDR_BATCH_LIMIT,
  SALESBUILDR_DEFAULT_API_KEY,
  SALESBUILDR_REQUESTS_PER_WINDOW,
  SALESBUILDR_WINDOW_SECONDS,
  SalesbuildrEmulatorCore,
  SalesbuildrWireError,
} from './core';
export type {
  SalesbuildrCategoryRecord,
  SalesbuildrConfig,
  SalesbuildrFault,
  SalesbuildrInventoryRecord,
  SalesbuildrRecord,
  SalesbuildrRequestLog,
  SalesbuildrResource,
} from './core';
