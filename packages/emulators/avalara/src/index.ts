import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { AvataxEmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const avalaraEmulator: EmulatorPackage<AvataxEmulatorCore> = {
  id: 'avalara',
  displayName: 'Avalara AvaTax',
  defaultPort: 4160,
  createCore: (env) => new AvataxEmulatorCore(env),
  wire,
  register,
};

export default avalaraEmulator;
export { avalaraEmulator as emulator };
export {
  AVATAX_API_PATH,
  AVATAX_DEFAULT_ACCOUNT_ID,
  AVATAX_DEFAULT_COMPANY_CODE,
  AVATAX_DEFAULT_LICENSE_KEY,
  AvataxEmulatorCore,
  AvataxWireError,
} from './core';
export type { AvataxCompany, AvataxFault, AvataxRate, AvataxRequestLog, AvataxStatus, AvataxTaxCode, AvataxTransaction } from './core';
export type { CalculatedLine, Jurisdiction, TaxDetail } from './calculate';
