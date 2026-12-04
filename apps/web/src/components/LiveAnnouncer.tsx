import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

type Announce = (message: string) => void;

const AnnouncerContext = createContext<Announce>(() => undefined);

/** Screen-reader announcements for async feedback (UI-UX U1): SSE arrivals, saves, copies. */
export function useAnnounce(): Announce {
  return useContext(AnnouncerContext);
}

/**
 * Invisible `aria-live="polite"` region (UI-UX U1, WCAG 2.1 AA).
 *
 * The message is cleared before being set again so repeated or identical
 * announcements (e.g. "Updated to version 3" twice) are always re-announced.
 */
export function LiveAnnouncer({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState('');

  const announce = useCallback<Announce>((text) => {
    if (!text) return;
    setMessage('');
    window.setTimeout(() => setMessage(text), 30);
  }, []);

  return (
    <AnnouncerContext.Provider value={announce}>
      {children}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {message}
      </div>
    </AnnouncerContext.Provider>
  );
}
