import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { ZoomPhoneCore } from './core';
import { register } from './register';
import { wire } from './serve';

export const emulator: EmulatorPackage<ZoomPhoneCore> = {
  id: 'zoom-phone',
  displayName: 'Zoom Phone',
  defaultPort: 4110,
  createCore: env => new ZoomPhoneCore(env),
  register,
  wire,
};

export default emulator;
export { ZoomPhoneCore, credentials } from './core';
