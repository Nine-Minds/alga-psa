import { emailConversationExtension as editionExtension } from '@enterprise/components/tickets/emailConversations';
import type { EmailConversationExtension } from './emailConversationTypes';

/** Typed here: the Community stub importing a tickets type would make the two packages a cycle. */
export const emailConversationExtension = editionExtension as EmailConversationExtension | null;
