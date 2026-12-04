import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useMediaQuery } from './Layout';

/**
 * Accessible resizable split pane (UI-UX U5).
 *
 * Pointer-drag plus full keyboard control: the divider is a `role="separator"`
 * with `aria-valuenow` that ArrowLeft/ArrowRight adjust by 5% (Home/End for the
 * extremes), and double-click resets to 50/50. Collapses to a stacked layout
 * below the `md` breakpoint where dragging makes no sense.
 */

export interface SplitPaneProps {
  left: ReactNode;
  right: ReactNode;
  /** Accessible name for the divider (e.g. "Source and preview"). */
  label: string;
  /** Initial left-pane width in percent. Default 50. */
  initialLeft?: number;
  minLeft?: number;
  maxLeft?: number;
}

export function SplitPane({ left, right, label, initialLeft = 50, minLeft = 20, maxLeft = 80 }: SplitPaneProps) {
  const [leftPercent, setLeftPercent] = useState(initialLeft);
  const draggingRef = useRef(false);
  const isDesktop = useMediaQuery('(min-width: 768px)');

  const clamp = useCallback(
    (value: number) => Math.min(maxLeft, Math.max(minLeft, value)),
    [minLeft, maxLeft],
  );

  if (!isDesktop) {
    // Below md the panes stack; no divider, no resizing.
    return (
      <div className="flex flex-col gap-4" data-testid="split-pane">
        <div className="min-w-0" data-testid="split-pane-left">
          {left}
        </div>
        <div className="min-w-0" data-testid="split-pane-right">
          {right}
        </div>
      </div>
    );
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    const container = event.currentTarget.parentElement;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width === 0) return;
    setLeftPercent(clamp(((event.clientX - rect.left) / rect.width) * 100));
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        setLeftPercent((current) => clamp(current - 5));
        break;
      case 'ArrowRight':
        event.preventDefault();
        setLeftPercent((current) => clamp(current + 5));
        break;
      case 'Home':
        event.preventDefault();
        setLeftPercent(minLeft);
        break;
      case 'End':
        event.preventDefault();
        setLeftPercent(maxLeft);
        break;
      default:
        break;
    }
  };

  return (
    <div className="flex gap-1" data-testid="split-pane">
      {/* Dynamic percentage width: the only reliable way to express a runtime value. */}
      <div className="min-w-0 shrink-0" style={{ width: `${leftPercent}%` }} data-testid="split-pane-left">
        {left}
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${label}`}
        aria-valuenow={Math.round(leftPercent)}
        aria-valuemin={minLeft}
        aria-valuemax={maxLeft}
        aria-valuetext={`${Math.round(leftPercent)} percent`}
        tabIndex={0}
        data-testid="split-divider"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onDoubleClick={() => setLeftPercent(50)}
        title="Drag to resize. Arrow keys adjust by 5%; double-click resets."
        className="w-1 shrink-0 cursor-col-resize bg-[var(--color-line-strong)] outline-none hover:bg-[var(--color-ink)] focus-visible:bg-[var(--color-ink)]"
      />
      <div className="min-w-0 flex-1" data-testid="split-pane-right">
        {right}
      </div>
    </div>
  );
}
