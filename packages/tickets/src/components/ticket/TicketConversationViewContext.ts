'use client';

import { createContext } from 'react';
import type { FocusCommentRequest } from './useFocusComment';

import type { useTicketConversationSharing } from './conversation/useTicketConversationSharing';
import type { PreparedDraftPrefill } from './conversation/usePreparedDraftPrefill';

export const TicketConversationViewContext = createContext<{
  sharing?: ReturnType<typeof useTicketConversationSharing>['view'];
  prefill?: PreparedDraftPrefill;
  shareDialogOpen?: boolean;
  hidden: boolean;
  managesAnchors: boolean;
  focus: FocusCommentRequest | null;
}>({ hidden: false, managesAnchors: false, focus: null });
