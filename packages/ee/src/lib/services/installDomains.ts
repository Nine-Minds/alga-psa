export async function validate(_params: { tenant: string; extension: string; hash: string }): Promise<never> {
  throw new Error('Extension domain validation is an Enterprise Edition feature');
}

export async function lookupByHost(_host: string): Promise<never> {
  throw new Error('Extension domain lookup is an Enterprise Edition feature');
}
