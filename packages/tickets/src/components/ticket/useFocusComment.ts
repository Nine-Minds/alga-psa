'use client';

import { useEffect, useRef } from 'react';

/** A request to bring one comment into view; a new object each time, so repeating it scrolls again. */
export interface FocusCommentRequest {
  commentId: string;
}

/**
 * Scrolls to the element `${domIdPrefix}<comment id>` when asked. When the host is hiding it (a tab, a
 * lane filter), `reveal` clears that first and the scroll waits for the render.
 */
export function useFocusComment(request: FocusCommentRequest | null | undefined, domIdPrefix: string, reveal: () => void): void {
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  useEffect(() => {
    if (!request) return undefined;
    const domId = `${domIdPrefix}${request.commentId}`;
    if (!document.getElementById(domId)) revealRef.current();
    const timer = window.setTimeout(() => {
      document.getElementById(domId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [request, domIdPrefix]);
}
