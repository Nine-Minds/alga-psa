export async function tenantsWithExpiredExtensionStaging(_db: unknown): Promise<{ tenant: string }[]> {
  return [];
}

export async function cleanupExtensionStaging(_tenant: string): Promise<void> {}
