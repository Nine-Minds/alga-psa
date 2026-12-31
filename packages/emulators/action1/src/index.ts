import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { Action1EmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const action1Emulator: EmulatorPackage<Action1EmulatorCore> = {
  id: 'action1',
  displayName: 'Action1',
  defaultPort: 4110,
  createCore: (env) => new Action1EmulatorCore(env),
  wire,
  register,
};

export default action1Emulator;
export { action1Emulator as emulator };
export {
  ACTION1_API_PATH,
  ACTION1_DEFAULT_CLIENT_ID,
  ACTION1_DEFAULT_CLIENT_SECRET,
  ACTION1_DEFAULT_LIMIT,
  ACTION1_DEFAULT_REQUESTS_PER_MINUTE,
  ACTION1_DEFAULT_RETRY_AFTER_SECONDS,
  ACTION1_ENDPOINT_STATUSES,
  ACTION1_MAX_LIMIT,
  ACTION1_ONLINE_STATUSES,
  ACTION1_PLATFORMS,
  ACTION1_TOKEN_TTL_SECONDS,
  Action1EmulatorCore,
  Action1WireError,
  action1Timestamp,
} from './core';
export type {
  Action1AutomationRecord,
  Action1Config,
  Action1EndpointRecord,
  Action1EndpointStatus,
  Action1OrganizationRecord,
  Action1Platform,
  Action1RemoteSessionRecord,
  Action1SoftwareRecord,
  Action1Snapshot,
  Action1TokenRecord,
  Action1UpdateCounts,
  ListingFaults,
  OperationFault,
  SeedEndpointInput,
  SeedOrganizationInput,
} from './core';
