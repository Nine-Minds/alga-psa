/**
 * @alga-psa/clients - Models
 */

export { default as Client } from './client';
export { default as ClientContract } from './clientContract';
export { default as OnlineMeetingModel } from './onlineMeeting';
export { replaceContactLocations } from './contactLocation';
export {
  createLocation,
  updateLocation,
  deleteLocation,
} from './clientLocation';
export type {
  CreateClientLocationInput,
  UpdateClientLocationInput,
} from './clientLocation';
