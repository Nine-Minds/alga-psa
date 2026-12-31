/**
 * In-memory tenant secret store for `vi.mock('@alga-psa/core/secrets', ...)`. Imports nothing: a mock
 * factory that loads a module depending on the mocked one never resolves.
 */
export const secrets = new Map<string, string>();

/** Database credentials still come from the environment. */
export function secretsModuleMock() {
  const getSecret = async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || '';
  return {
    getSecret,
    secretProvider: { getSecret },
    getSecretProviderInstance: async () => ({
      getAppSecret: async (name: string) => process.env[name.toUpperCase()] ?? '',
      getTenantSecret: async (tenant: string, name: string) => secrets.get(`${tenant}/${name}`) ?? null,
      setTenantSecret: async (tenant: string, name: string, value: string) => { secrets.set(`${tenant}/${name}`, value); },
      deleteTenantSecret: async (tenant: string, name: string) => { secrets.delete(`${tenant}/${name}`); },
    }),
  };
}
