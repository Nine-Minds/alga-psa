import { useCallback, useState } from 'react';

/** Inspect the rendered message, including records supplied by a child component. */
export function useRecordList() {
  const [listsRecords, setListsRecords] = useState(false);
  const messageRef = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const measure = () => setListsRecords(Boolean(
      element.querySelector('ul, ol, table, [role="list"], [data-record-list]'),
    ));
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(element, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  return { listsRecords, messageRef };
}
