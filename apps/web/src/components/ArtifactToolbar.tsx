import type { ReactNode } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Check, Ellipsis } from 'lucide-react';

/**
 * Refined artifact workspace toolbar controls (viewer task).
 *
 * The artifact workspace keeps its content first: one hairline row with a library
 * return, a truncating title/version cluster, and the controls people actually need
 * while reviewing or editing. Every control here shares the same 4px geometry,
 * white paper surface and hairline rule from the design tokens; phones grow the
 * controls to the 44px touch floor and secondary actions collapse into
 * `ToolbarOverflowMenu` instead of wrapping or overflowing the header.
 *
 * These are presentational only: `ArtifactPage` owns every permission check,
 * shortcut and request, so the toolbar can never invent an action.
 */

export interface ToolbarButtonProps {
  /** Accessible name (and default tooltip). Counts belong here too. */
  label: string;
  icon: ReactNode;
  testId: string;
  onClick: () => void;
  /** Visible text label. Priority actions also show labels on phones. */
  text?: string;
  /** Appended after the visible label when it changes what the action covers. */
  count?: number;
  /** Extra trailing marker (e.g. the browser-checks status dot). */
  badge?: ReactNode;
  /** `aria-pressed` for controls that toggle a panel. */
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
  /** Keep the text label for wide screens only (metadata-style controls). */
  wideLabel?: boolean;
}

/** A single hairline icon/label control in the artifact toolbar. */
export function ToolbarButton({
  label,
  icon,
  testId,
  onClick,
  text,
  count,
  badge,
  pressed,
  disabled,
  title,
  wideLabel,
}: ToolbarButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      title={title ?? label}
      data-testid={testId}
      data-touch-target
      className={`workspace-toolbar__control${pressed ? ' workspace-toolbar__control--pressed' : ''}`}
    >
      <span className="workspace-toolbar__icon" aria-hidden="true">
        {icon}
      </span>
      {text ? (
        <span className={`workspace-toolbar__label${wideLabel ? ' workspace-toolbar__label--wide' : ''}`}>
          {text}
          {count !== undefined && count > 0 ? <span className="workspace-toolbar__count"> ({count > 99 ? '99+' : count})</span> : null}
        </span>
      ) : null}
      {badge}
    </button>
  );
}

/**
 * The single filled primary control in the toolbar (Share, and Done while editing).
 * Uses the shared primary tokens so every route paints the same blue action family.
 */
export function ToolbarPrimaryButton({
  label,
  icon,
  testId,
  onClick,
  text,
  disabled,
}: Omit<ToolbarButtonProps, 'pressed' | 'wideLabel' | 'count' | 'badge'>) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      disabled={disabled}
      title={label}
      data-testid={testId}
      data-touch-target
      className="workspace-toolbar__control workspace-toolbar__primary"
    >
      <span className="workspace-toolbar__icon" aria-hidden="true">
        {icon}
      </span>
      {text ? <span className="workspace-toolbar__label">{text}</span> : null}
    </button>
  );
}

export interface ToolbarMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  testId?: string;
  disabled?: boolean;
  /** Renders a check mark for a control that is currently open/active. */
  pressed?: boolean;
  count?: number;
}

/**
 * Secondary controls grouped behind one labelled menu. Phones use it so long
 * titles keep their room and the primary Share button never leaves the row;
 * nothing is dropped — every workflow stays one tap away.
 */
export function ToolbarOverflowMenu({
  label,
  testId,
  items,
}: {
  label: string;
  testId: string;
  items: ToolbarMenuItem[];
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          data-testid={testId}
          data-touch-target
          className="workspace-toolbar__control"
        >
          <Ellipsis className="workspace-toolbar__icon" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          className="curio-overlay-shadow z-50 w-60 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1.5 text-sm"
          data-testid={`${testId}-content`}
        >
          {items.map((item) => (
            <DropdownMenu.Item
              key={item.key}
              disabled={item.disabled}
              onSelect={item.onSelect}
              {...(item.testId ? { 'data-testid': item.testId } : {})}
              className="workspace-toolbar__menu-item flex cursor-pointer items-center gap-2.5 px-2.5 py-2 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)] data-[disabled]:opacity-50"
            >
              <span className="text-[var(--color-muted)]" aria-hidden="true">
                {item.icon}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {item.label}
                {item.count !== undefined && item.count > 0 ? ` (${item.count})` : ''}
              </span>
              {item.pressed ? <Check className="h-4 w-4 shrink-0 text-[var(--color-ink)]" aria-hidden="true" /> : null}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
