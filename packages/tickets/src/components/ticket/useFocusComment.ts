'use client';

import { useEffect, useRef, type RefObject } from 'react';

/** A request to bring one comment into view; a new object each time, so repeating it scrolls again. */
export interface FocusCommentRequest {
  commentId: string;
}

/**
 * Scrolls to the comment when asked. CommentItem's DOM id is the bare comment id, so the lookup stays inside
 * `hostRef`: the page and a drawer can show the same ticket at once. When the host is hiding the comment (a
 * tab, a lane filter), `reveal` clears that first and the scroll waits for the render.
 */
export function useFocusComment(
  request: FocusCommentRequest | null | undefined,
  hostRef: RefObject<HTMLElement | null>,
  reveal: () => void,
): void {
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  useEffect(() => {
    if (!request) return undefined;
    const find = () => hostRef.current?.querySelector(`[id="${request.commentId}"]`);
    let observer: MutationObserver | undefined;
    const focus = () => {
      const comment = find() as HTMLElement | null | undefined;
      if (!comment) return false;
      observer?.disconnect();
      if (comment.getAttribute('aria-current') === 'true') comment.focus({ preventScroll: true });
      comment.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      return true;
    };
    if (focus()) return;
    // Grid can mount the stream itself after the lane changes or data arrives.
    observer = new MutationObserver(focus);
    observer.observe(document.body, { childList: true, subtree: true });
    revealRef.current();
    return () => observer?.disconnect();
  }, [request, hostRef]);
}
