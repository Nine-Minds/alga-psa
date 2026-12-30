'use client';

import { createContext } from 'react';
import type { FocusCommentRequest } from './useFocusComment';

export const TicketConversationViewContext = createContext<{
  hidden: boolean;
  managesAnchors: boolean;
  focus: FocusCommentRequest | null;
}>({ hidden: false, managesAnchors: false, focus: null });
