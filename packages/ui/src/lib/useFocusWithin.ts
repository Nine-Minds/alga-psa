'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Whether focus is on a box or on anything it opened. React sends focus events through portals, so a
 * list or a calendar that a control shows elsewhere on the page still counts as inside.
 *
 * Leaving with the mouse counts only once the button is up. What appears or goes when focus leaves
 * (a message, a toolbar) would otherwise move the button that is being pressed from under the pointer.
 */
export function useFocusWithin(onLeave?: () => void) {
  const [focused, setFocused] = useState(false);
  const inside = useRef(false);
  const pressed = useRef(false);
  const left = useRef(false);
  const onLeaveRef = useRef(onLeave);
  onLeaveRef.current = onLeave;

  const settle = useCallback(() => {
    if (inside.current || !left.current || pressed.current) return;
    left.current = false;
    setFocused(false);
    onLeaveRef.current?.();
  }, []);

  useEffect(() => {
    if (!focused) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const down = () => { pressed.current = true; };
    // A tick later the click of this press has been handled.
    const up = () => {
      pressed.current = false;
      timer = setTimeout(settle, 0);
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    return () => {
      clearTimeout(timer);
      pressed.current = false;
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
    };
  }, [focused, settle]);

  const onFocus = useCallback(() => {
    inside.current = true;
    left.current = false;
    setFocused(true);
  }, []);

  const onBlur = useCallback((event: React.FocusEvent<HTMLElement>) => {
    const box = event.currentTarget;
    inside.current = false;
    left.current = true;
    setTimeout(() => {
      // Another window took the focus: the element here is still the active one.
      if (box.contains(document.activeElement)) {
        inside.current = true;
        return;
      }
      settle();
    }, 0);
  }, [settle]);

  return { focused, focusProps: { onFocus, onBlur } };
}
