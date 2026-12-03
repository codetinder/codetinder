import { useState } from 'react';

/** A modal's open state: closing hides it first, and it unmounts once its exit animation ends. */
export const useModal = () => {
  const [state, setState] = useState<'open' | 'closing' | 'closed'>('closed');
  return {
    isMounted: state !== 'closed',
    show: () => setState('open'),
    modal: {
      open: state === 'open',
      onOpenChange: (isOpen: boolean) => setState(isOpen ? 'open' : 'closing'),
      onClosed: () => setState('closed'),
    },
  };
};

/** What a dialog takes from its opener and hands to its `Modal`. */
export type ModalControl = ReturnType<typeof useModal>['modal'];
