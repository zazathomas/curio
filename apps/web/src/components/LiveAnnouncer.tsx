import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

type Announce = (message: string) => void;

const AnnouncerContext = createContext<Announce>(() => undefined);

/** Screen-reader announcements for async feedback (UI-UX U1): SSE arrivals, saves, copies. */
export function useAnnounce(): Announce {
  return useContext(AnnouncerContext);
}

/**
 * Invisible `aria-live="polite"` region (UI-UX U1, WCAG 2.1 AA).
 *
 * State lives inside the sibling `LiveRegion` so announcements never re-render the app tree.
 * The message is cleared before being set again so repeated or identical
 * announcements (e.g. "Updated to version 3" twice) are always re-announced.
 */
export function LiveAnnouncer({ children }: { children: ReactNode }) {
  const listenerRef = useRef<Announce | null>(null);

  const announce = useCallback<Announce>((text) => {
    if (!text) return;
    listenerRef.current?.(text);
  }, []);

  return (
    <AnnouncerContext.Provider value={announce}>
      {children}
      <LiveRegion listenerRef={listenerRef} />
    </AnnouncerContext.Provider>
  );
}

function LiveRegion({ listenerRef }: { listenerRef: RefObject<Announce | null> }) {
  const [message, setMessage] = useState('');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    listenerRef.current = (text: string) => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      setMessage('');
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setMessage(text);
      }, 30);
    };
    return () => {
      listenerRef.current = null;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [listenerRef]);

  return (
    <div className="sr-only" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}
