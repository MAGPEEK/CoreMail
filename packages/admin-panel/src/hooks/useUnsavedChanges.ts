import { useEffect, useId } from 'react';
import { setUnsaved } from '../lib/unsaved.js';

/**
 * 10.12: while `active`, the browser warns before the tab is closed or reloaded
 * (beforeunload) and the sidebar asks before it leaves the page (lib/unsaved.ts).
 * shortcut: BrowserRouter has no navigation blocker (useBlocker needs a data
 * router), so the browser's Back button inside the app is not guarded.
 */
export function useUnsavedChanges(active: boolean): void {
  const id = useId();
  useEffect(() => {
    setUnsaved(id, active);
    if (!active) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      setUnsaved(id, false);
    };
  }, [id, active]);
}
