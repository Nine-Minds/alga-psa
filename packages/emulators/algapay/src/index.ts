import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { ALGAPAY_DEFAULT_PORT, AlgaPayEmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const algapayEmulator: EmulatorPackage<AlgaPayEmulatorCore> = {
  id: 'algapay',
  displayName: 'AlgaPay',
  defaultPort: ALGAPAY_DEFAULT_PORT,
  createCore: (env) => new AlgaPayEmulatorCore(env),
  wire,
  register,
};

export default algapayEmulator;
export { algapayEmulator as emulator };
export {
  ALGAPAY_API_PREFIX,
  ALGAPAY_DEFAULT_PORT,
  ALL_ALGAPAY_GRANTS,
  AlgaPayEmulatorCore,
  AlgaPayWireError,
  DEFAULT_CAPABILITIES,
  DEFAULT_MERCHANT,
} from './core';
export type {
  ActiveCheckoutAttempt,
  AlgaPayEmulatorSnapshot,
  AlgaPayWireErrorInit,
  AuthContext,
  ConnectionScopeData,
  EventAnomalyFault,
  FrozenSnapshot,
  IdempotencyRecord,
  LostResponseFault,
  OnboardingRecord,
  OperationFault,
  PendingConfirmationAttempt,
  SeedConnectionInput,
  TokenRecord,
} from './core';
