import { useEffect } from 'react';

interface LiveForm {
  trigger: () => Promise<boolean>;
  watch: (callback: () => void) => { unsubscribe: () => void };
}

/**
 * react-hook-form only finds errors when asked. FormField needs the error for as long as it is
 * true, so this checks the values when the form opens and after every change.
 */
export function useLiveFormErrors(form: LiveForm, open = true) {
  const { trigger, watch } = form;
  useEffect(() => {
    if (!open) return;
    void trigger();
    const subscription = watch(() => void trigger());
    return () => subscription.unsubscribe();
  }, [open, trigger, watch]);
}
