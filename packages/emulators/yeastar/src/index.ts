import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { YeastarEmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const yeastarEmulator: EmulatorPackage<YeastarEmulatorCore> = {
  id: 'yeastar',
  displayName: 'Yeastar P-Series',
  defaultPort: 4120,
  createCore: (env) => new YeastarEmulatorCore(env),
  wire,
  register,
};

export default yeastarEmulator;
export { yeastarEmulator as emulator };
export {
  YeastarEmulatorCore,
  ACCESS_TOKEN_TTL_SECONDS,
  MAX_VALID_TOKENS,
  REFRESH_TOKEN_TTL_SECONDS,
} from './core';
export type {
  DialRecord,
  PbxApp,
  PbxExtension,
  PbxRecording,
  PbxToken,
  SendCallEndInput,
  SendCallStateInput,
  YeastarExchange,
  YeastarTarget,
} from './core';
