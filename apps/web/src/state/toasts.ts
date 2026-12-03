import { Toast } from '@base-ui/react/toast';

/** The app's one toast manager: an atom or a handler raises a toast through it, with no hook. */
export const toastManager = Toast.createToastManager();
