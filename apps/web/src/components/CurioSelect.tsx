import { useCallback, useEffect, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronDown } from 'lucide-react';

export interface CurioSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface CurioSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: readonly CurioSelectOption[];
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  'data-testid'?: string;
  className?: string;
  align?: 'start' | 'center' | 'end';
  size?: 'default' | 'sm';
}

/** Sub-pixel leftovers are not worth a cue; only real overflow is. */
const OVERFLOW_EPSILON = 1;

/**
 * Custom sharp-cornered Curio dropdown replacing native browser <select> elements.
 * Built on Radix DropdownMenu for full keyboard navigation, ARIA semantics, and consistent theming.
 *
 * Long option lists (e.g. the 13 artifact types) scroll inside the menu with a visible
 * scrollbar and a "Scroll for more" cue whenever options sit below the fold.
 */
export function CurioSelect({
  value,
  onChange,
  options,
  placeholder = 'Select…',
  disabled = false,
  id,
  'aria-label': ariaLabel,
  'data-testid': testId,
  className = '',
  align = 'start',
  size = 'default',
}: CurioSelectProps) {
  const selected = options.find((opt) => opt.value === value);
  const displayLabel = selected?.label ?? placeholder;

  // The list is portaled and only exists while the menu is open, so a stateful callback ref
  // doubles as the open/close signal: the effects below re-run on every open and close.
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const measure = useCallback(() => {
    const element = listElement;
    if (!element) return;
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    setCanScrollDown(remaining > OVERFLOW_EPSILON);
  }, [listElement]);

  // Measure once on open (and when the option count changes), then follow size changes such
  // as the viewport resizing under the `60vh` max height.
  useEffect(() => {
    if (!listElement) {
      setCanScrollDown(false);
      return;
    }
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(listElement);
    return () => observer.disconnect();
  }, [listElement, measure, options.length]);

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild disabled={disabled}>
        <button
          id={id}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          data-testid={testId}
          data-value={value}
          data-curio-select=""
          data-touch-target
          className={`inline-flex items-center justify-between gap-2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] text-left text-[var(--color-ink)] transition-colors hover:border-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] disabled:cursor-not-allowed disabled:opacity-60 ${
            size === 'sm'
              ? 'box-border min-h-[var(--control-height-sm)] px-2 py-1 text-xs leading-[1.25]'
              : 'box-border min-h-[var(--control-height)] px-2.5 py-1.5 text-[13px] leading-[1.35]'
          } ${className}`}
        >
          <span className="min-w-0 truncate">{displayLabel}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align={align}
          sideOffset={4}
          className="curio-overlay-shadow relative z-[60] flex max-h-[min(28rem,60vh)] min-w-[var(--radix-dropdown-menu-trigger-width)] max-w-[20rem] flex-col border border-[var(--color-line-strong)] bg-[var(--color-surface)] text-xs text-[var(--color-ink)]"
        >
          {/*
            `scroll-pb-6` matches the cue height below so keyboard-focused options are scrolled
            into view above the cue instead of underneath it. The cue itself is positioned out
            of flow so it never counts towards the overflow being measured.
          */}
          <div
            ref={setListElement}
            onScroll={measure}
            data-can-scroll-down={canScrollDown ? 'true' : 'false'}
            className="curio-scrollbar min-h-0 flex-1 scroll-pb-6 overflow-y-auto p-1"
          >
            {options.map((opt) => {
              const isSelected = opt.value === value;
              return (
                <DropdownMenu.Item
                  key={opt.value}
                  disabled={opt.disabled}
                  data-value={opt.value}
                  onSelect={() => {
                    if (!opt.disabled && opt.value !== value) {
                      onChange(opt.value);
                    }
                  }}
                  className={`flex cursor-pointer select-none items-center justify-between gap-2 px-2 py-1.5 text-left outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--color-surface-hover)] ${
                    isSelected ? 'font-medium text-[var(--color-ink)]' : 'text-[var(--color-ink-soft)]'
                  }`}
                >
                  <span className="min-w-0 truncate">{opt.label}</span>
                  {isSelected ? <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" /> : null}
                </DropdownMenu.Item>
              );
            })}
          </div>
          {canScrollDown ? (
            <div
              aria-hidden="true"
              data-testid="curio-select-scroll-cue"
              className="pointer-events-none absolute inset-x-0 bottom-0 flex h-6 items-center justify-center gap-1 border-t border-[var(--color-line)] bg-[var(--color-surface)] font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--color-muted)]"
            >
              <ChevronDown className="h-3 w-3" />
              Scroll for more
            </div>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
