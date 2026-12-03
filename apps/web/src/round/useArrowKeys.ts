import { useEffect, useRef } from 'react';

/** Runs `onArrow` on ← and →, unless the key is for a field or an open popup, or held down. */
export const useArrowKeys = (onArrow: (direction: 'left' | 'right') => void) => {
  const latest = useRef(onArrow);
  useEffect(() => {
    latest.current = onArrow;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (event.repeat || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const isInField =
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [data-popup-open], input, textarea');
      if (isInField) return;
      event.preventDefault();
      latest.current(event.key === 'ArrowLeft' ? 'left' : 'right');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
};
