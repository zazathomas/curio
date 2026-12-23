import { useId, type ReactNode } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Check, EllipsisVertical } from 'lucide-react';

/**
 * Refined artifact workspace toolbar controls (viewer task).
 *
 * The workspace header is content first: a library return, a truncating monospace title with its
 * version marker and star, then the three actions people reach for while reading (Focus, Review,
 * Share). Everything else lives in one `ToolbarMenuEntry` list behind the More trigger. Every
 * control is a foundation `.btn` so the header, gallery and dialogs share one action family;
 * phones grow the controls to the 44px touch floor and wrap the action row instead of
 * overflowing.
 *
 * These are presentational only: `ArtifactPage` owns every permission check, shortcut and
 * request, so the toolbar can never invent an action.
 */

export type ToolbarButtonVariant = 'primary' | 'soft' | 'ghost';

export interface ToolbarButtonProps {
  /** Accessible name (and default tooltip). Counts belong here too. */
  label: string;
  icon: ReactNode;
  testId: string;
  onClick: () => void;
  /** Visible text label. Icon-only buttons omit it. */
  text?: string;
  /** Appended after the visible label when it changes what the action covers. */
  count?: number;
  /** Extra trailing marker (e.g. the browser-checks status dot). */
  badge?: ReactNode;
  /** `aria-pressed` for controls that toggle a panel. */
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
  /** Single-key shortcut, exposed to assistive tech while the title carries the hint. */
  keyshortcut?: string;
  /** Shared action family; defaults to the quiet `btn-soft` secondary. */
  variant?: ToolbarButtonVariant;
}

/** One foundation-styled action in the artifact header. */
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
  keyshortcut,
  variant = 'soft',
}: ToolbarButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={pressed}
      aria-keyshortcuts={keyshortcut}
      disabled={disabled}
      title={title ?? label}
      data-testid={testId}
      data-touch-target
      className={`btn btn-${variant}${text ? '' : ' btn-icon'}${pressed ? ' is-pressed' : ''}`}
    >
      <span className="workspace-toolbar__icon" aria-hidden="true">
        {icon}
      </span>
      {text ? (
        <span className="workspace-toolbar__label">
          {text}
          {count !== undefined && count > 0 ? <span className="workspace-toolbar__count"> ({count > 99 ? '99+' : count})</span> : null}
        </span>
      ) : null}
      {badge}
    </button>
  );
}

/** The one overflow trigger for the workspace action menu. */
export function ToolbarMenuTrigger({ label, testId }: { label: string; testId: string }) {
  return (
    <DropdownMenu.Trigger asChild>
      <button
        type="button"
        aria-label={label}
        title={label}
        data-testid={testId}
        data-touch-target
        className="btn btn-ghost btn-icon workspace-toolbar__more"
      >
        <EllipsisVertical aria-hidden="true" />
      </button>
    </DropdownMenu.Trigger>
  );
}

/** A named section inside the workspace menu; headings are visible and label the group. */
export function ToolbarMenuGroup({ label, children }: { label: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <div role="group" aria-labelledby={headingId} className="workspace-menu__group">
      <div id={headingId} className="workspace-menu__heading">
        {label}
      </div>
      <div className="workspace-menu__section">{children}</div>
    </div>
  );
}

export interface ToolbarMenuEntryProps {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  testId?: string;
  disabled?: boolean;
  /** Renders a check mark for a control that is currently open/active. */
  pressed?: boolean;
  count?: number;
  /** Right-aligned shortcut hint (e.g. `f`, `i`). */
  shortcut?: string;
  /** Destructive rows keep the danger ink of the rest of the app. */
  danger?: boolean;
}

/**
 * One row of the shared More menu. Secondary workspace controls live here so the header can keep
 * its three primary actions without dropping a workflow: nothing is removed, only grouped.
 */
export function ToolbarMenuEntry({
  label,
  onSelect,
  testId,
  disabled,
  pressed,
  count,
  shortcut,
  danger,
}: ToolbarMenuEntryProps) {
  return (
    <DropdownMenu.Item
      disabled={disabled}
      onSelect={onSelect}
      aria-label={label}
      {...(testId ? { 'data-testid': testId } : {})}
      className={`workspace-menu__item${danger ? ' workspace-menu__item--danger' : ''}`}
    >
      <span className="workspace-menu__label">
        {label}
        {count !== undefined && count > 0 ? ` (${count})` : ''}
      </span>
      {shortcut ? <kbd className="workspace-menu__shortcut">{shortcut}</kbd> : null}
      {pressed ? <Check className="workspace-menu__check" aria-hidden="true" /> : null}
    </DropdownMenu.Item>
  );
}
