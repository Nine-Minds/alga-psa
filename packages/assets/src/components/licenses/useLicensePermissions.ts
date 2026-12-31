'use client';

import useSWR from 'swr';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions';

export interface LicensePermissions {
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  isLoading: boolean;
}

const CHECKS = [
  { resource: 'license', action: 'create' },
  { resource: 'license', action: 'update' },
  { resource: 'license', action: 'delete' },
];

/** Client-side `license:create|update|delete` flags. Server actions still enforce them. */
export function useLicensePermissions(): LicensePermissions {
  const { data, isLoading } = useSWR('license-permissions', async () => {
    const results = await checkCurrentUserPermissions(CHECKS);
    const granted = (action: string) =>
      Array.isArray(results) && results.some((r) => r.resource === 'license' && r.action === action && r.granted);
    return { canCreate: granted('create'), canUpdate: granted('update'), canDelete: granted('delete') };
  });
  return {
    canCreate: data?.canCreate ?? false,
    canUpdate: data?.canUpdate ?? false,
    canDelete: data?.canDelete ?? false,
    isLoading,
  };
}
