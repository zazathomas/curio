import { useEffect, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { copyToClipboard } from '../../lib/handoff';
import { AnimatedCheckIcon } from './MotionPrimitives';

/**
 * Copies a deep link to the current view. By default it copies the address bar as it is right
 * now: every shareable surface keeps the URL in sync with its state (lib/deepLinks), so the
 * live URL *is* the link. `href` overrides it (e.g. a CSV cell reference).
 */
export function CopyLinkButton({
  href,
  label = 'Copy link',
  className = '',
  testId,
  compact = false,
}: {
  href?: string | (() => string);
  label?: string;
  className?: string;
  testId?: string;
  /** Icon-only button (the label becomes its accessible name and tooltip). */
  compact?: boolean;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const copy = async (): Promise<void> => {
    const url = typeof href === 'function' ? href() : href ?? window.location.href;
    const ok = await copyToClipboard(url);
    setState(ok ? 'copied' : 'failed');
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1600);
  };
  const text = state === 'copied' ? 'Link copied' : state === 'failed' ? 'Copy failed' : label;
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={`copy-link-btn ${compact ? 'is-compact' : ''} ${className}`}
      aria-label={compact ? text : undefined}
      title={compact ? text : undefined}
      data-state={state}
      data-testid={testId}
    >
      {state === 'copied' ? <AnimatedCheckIcon /> : <Link2 aria-hidden="true" />}
      {compact ? null : <span>{text}</span>}
      <span className="sr-only" role="status" aria-live="polite">
        {state === 'copied' ? 'Link copied to clipboard' : ''}
      </span>
    </button>
  );
}
