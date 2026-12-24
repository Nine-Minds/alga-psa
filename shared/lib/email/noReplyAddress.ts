import { z } from 'zod';

const mailbox = z.string().max(254).email();
// Match a complete marker in the mailbox name, including aliases such as
// billing.no-reply+123. A domain, display name or human's surname is not a signal.
const noReplyMarker = /(?:^|[._+-])(?:no[._-]?(?:reply|replies|response)|(?:do[._-]?not|dont)[._-]?(?:reply|respond))(?:$|[._+-])/i;

export function isNoReplyAddress(address: string): boolean {
  return mailbox.safeParse(address).success && noReplyMarker.test(address.split('@')[0]);
}
