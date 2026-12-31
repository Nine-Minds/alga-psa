import { createYeastarPbxClient, type CreateYeastarPbxClientOptions } from './pbx/client';

export interface DialYeastarCallInput {
  /** The caller's own extension; the PBX rings it first, then the callee. */
  caller: string;
  callee: string;
}

/**
 * Click-to-call through `POST call/dial`. The call always originates from the
 * user's own mapped extension — the PBX has no notion of dialing on someone
 * else's behalf, and the card only offers the action to a mapped user.
 */
export async function dialYeastarCall(
  tenantId: string,
  input: DialYeastarCallInput,
  options: CreateYeastarPbxClientOptions = {},
): Promise<void> {
  const caller = (input.caller ?? '').trim();
  const callee = (input.callee ?? '').trim();
  if (!caller || !callee) {
    throw new Error('A calling extension and a destination number are required to dial.');
  }
  const client = await createYeastarPbxClient(tenantId, options);
  await client.post('/call/dial', { caller, callee });
}
