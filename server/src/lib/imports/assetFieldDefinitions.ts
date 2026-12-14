import type { FieldDefinition } from '../../types/imports.types';
import {
  createMacAddressParser,
  createMacAddressValidator,
  createIpAddressValidator,
  createMaxLengthValidator,
  createDateParser,
  createToUpperCaseParser,
} from './validators';

export const ASSET_TYPE_VALUES = [
  'workstation',
  'network_device',
  'server',
  'mobile_device',
  'printer',
  'unknown',
] as const;

export const assetFieldDefinitions: FieldDefinition[] = [
  {
    field: 'name',
    label: 'Asset Name',
    required: true,
    example: 'NYC-WS-001',
    validators: [createMaxLengthValidator('name', 'Asset Name', 255)],
  },
  {
    // Any asset_type_registry slug (built-in or custom) is allowed; the registry
    // is the authority, enforced downstream in createAsset. The importer only
    // bounds length (the handler lowercases the value before insert).
    field: 'asset_type',
    label: 'Asset Type',
    required: true,
    example: 'workstation',
    validators: [createMaxLengthValidator('asset_type', 'Asset Type', 255)],
    parser: createToUpperCaseParser(),
  },
  {
    field: 'serial_number',
    label: 'Serial Number',
    example: 'ABC123456',
    validators: [createMaxLengthValidator('serial_number', 'Serial Number', 255)],
  },
  {
    field: 'asset_tag',
    label: 'Asset Tag',
    example: 'TAG-001',
    validators: [createMaxLengthValidator('asset_tag', 'Asset Tag', 255)],
  },
  {
    field: 'mac_address',
    label: 'MAC Address',
    example: '00:11:22:33:44:55',
    parser: createMacAddressParser('MAC Address'),
    validators: [createMacAddressValidator('mac_address', 'MAC Address')],
  },
  {
    field: 'ip_address',
    label: 'IP Address',
    example: '192.168.1.100',
    validators: [createIpAddressValidator('ip_address', 'IP Address')],
  },
  {
    field: 'purchase_date',
    label: 'Purchase Date',
    example: '2025-01-15',
    parser: createDateParser('Purchase Date'),
  },
  {
    field: 'warranty_end_date',
    label: 'Warranty End Date',
    example: '2027-01-15',
    parser: createDateParser('Warranty End Date'),
  },
  // Optional checkout columns (asset checkout parity, FR-I I5). At most one
  // holder column may be filled per row; resolution to a holder and the
  // engine's holder rules run in `assetHolderResolver.ts`, not here.
  {
    field: 'holder_email',
    label: 'Holder Email',
    description:
      'Check the asset out to the contact with this email (within the asset\'s client); falls back to an internal user with this email.',
    example: 'jane.doe@example.com',
    validators: [createMaxLengthValidator('holder_email', 'Holder Email', 255)],
  },
  {
    field: 'holder_username',
    label: 'Holder Username',
    description: 'Check the asset out to the internal user with this username.',
    example: 'jdoe',
    validators: [createMaxLengthValidator('holder_username', 'Holder Username', 255)],
  },
  {
    field: 'holder_location',
    label: 'Holder Location',
    description: 'Check the asset out to the client location with this name.',
    example: 'NYC Head Office',
    validators: [createMaxLengthValidator('holder_location', 'Holder Location', 255)],
  },
  {
    field: 'expected_checkin_date',
    label: 'Expected Check-in Date',
    description: 'Due date for the checkout. Requires a holder column.',
    example: '2026-03-31',
    parser: createDateParser('Expected Check-in Date'),
  },
];

export const getAssetFieldDefinitions = (): FieldDefinition[] => [...assetFieldDefinitions];
