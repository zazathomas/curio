import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiError, type AdminUserSummary } from '../lib/api';

/**
 * Email typeahead over the operator user directory, shared by the offboarding and group-member
 * forms (flat design: hairline borders, monospace addresses, inverted ink on the highlighted
 * option). It follows the ARIA 1.2 combobox pattern: a text input with `role="combobox"` drives
 * a `role="listbox"` popup through `aria-controls`, `aria-expanded`, and
 * `aria-activedescendant`; options are clicked (keeping focus in the input) or chosen with the
 * arrow keys and Enter.
 *
 * Two modes:
 *  - **Selection** (`selectedUser` / `onSelectUser`): picking a user swaps the input for a chip
 *    (email, display name, aliases, Clear).
 *  - **Free text** (`value` / `onChange`, optional `onSelectUser`): the typed string stays in
 *    sync so a form can either accept a suggested match or submit the text as typed — valid or
 *    not — and show its own inline validation.
 */

/** Debounce for directory queries; stale responses are ignored via the effect cleanup. */
export const USER_SEARCH_DEBOUNCE_MS = 180;
/** Maximum suggestions requested per query. */
export const USER_SEARCH_LIMIT = 10;

/** Users to hide from the suggestions (e.g. the signed-in operator, an already-picked target). */
export interface UserExclusions {
  ids?: readonly string[];
  /** Matched against primary emails and verified aliases, case-insensitively. */
  emails?: readonly string[];
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Remove excluded users (by id, or by primary/alias email) from a directory result. */
export function filterExcludedUsers<T extends Pick<AdminUserSummary, 'id' | 'email' | 'aliases'>>(
  users: readonly T[],
  exclusions: UserExclusions = {},
): T[] {
  const ids = new Set(exclusions.ids ?? []);
  const emails = new Set((exclusions.emails ?? []).map(normalizeEmail));
  if (ids.size === 0 && emails.size === 0) return [...users];
  return users.filter((user) => {
    if (ids.has(user.id)) return false;
    const addresses = [user.email, ...(user.aliases ?? [])].map(normalizeEmail);
    return !addresses.some((address) => emails.has(address));
  });
}

/**
 * Secondary line for a user row or chip: display name, then up to `maxAliases` alias addresses,
 * then `+N more` when aliases were cut. Empty when there is nothing to show.
 */
export function formatUserSecondaryLabel(
  user: Pick<AdminUserSummary, 'display_name' | 'aliases'>,
  maxAliases = 2,
): string {
  const parts: string[] = [];
  if (user.display_name && user.display_name.trim()) parts.push(user.display_name.trim());
  const aliases = user.aliases ?? [];
  parts.push(...aliases.slice(0, maxAliases));
  const hidden = aliases.length - Math.min(aliases.length, maxAliases);
  if (hidden > 0) parts.push(`+${hidden} more`);
  return parts.join(' · ');
}

/** Loose sanity check for a single address (shape only; the server is the authority). */
export function isPlausibleEmail(value: string): boolean {
  const email = value.trim();
  if (email.length === 0 || email.length > 254 || /\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at >= email.length - 1 || email.indexOf('@', at + 1) !== -1) return false;
  return /^[^\s@]+\.[^\s@]+$/.test(email.slice(at + 1));
}

interface CommonProps {
  /** Accessible name of the combobox input. */
  ariaLabel: string;
  id?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Users hidden from the suggestions. */
  excludeUserIds?: readonly string[];
  /** Emails hidden from the suggestions (e.g. addresses already in the group). */
  excludeEmails?: readonly string[];
  /** Inline validation or lookup error shown under the input. */
  error?: string | null;
  autoFocus?: boolean;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
  className?: string;
  /** Prefix for `data-testid`s (`-input`, `-chip`, `-listbox`, `-option`, `-status`, `-error`). */
  testIdPrefix?: string;
}

interface SelectionMode {
  selectedUser: AdminUserSummary | null;
  onSelectUser: (user: AdminUserSummary | null) => void;
  value?: undefined;
  onChange?: undefined;
}

interface FreeTextMode {
  value: string;
  onChange: (value: string) => void;
  onSelectUser?: (user: AdminUserSummary) => void;
  selectedUser?: undefined;
}

export type UserEmailPickerProps = CommonProps & (SelectionMode | FreeTextMode);

type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

export function UserEmailPicker({
  ariaLabel,
  id,
  placeholder = 'Search by name or email…',
  disabled = false,
  excludeUserIds = [],
  excludeEmails = [],
  error = null,
  autoFocus = false,
  'aria-invalid': ariaInvalid,
  'aria-describedby': ariaDescribedby,
  className = '',
  testIdPrefix = 'user-email-picker',
  ...mode
}: UserEmailPickerProps) {
  const reactId = useId();
  const listboxId = `${testIdPrefix}-listbox-${reactId}`;
  const errorId = `${testIdPrefix}-error-${reactId}`;
  const statusId = `${testIdPrefix}-status-${reactId}`;

  const freeText = (mode as Partial<FreeTextMode>).onChange !== undefined;
  const free = freeText ? (mode as FreeTextMode) : null;
  const selection = freeText ? null : (mode as SelectionMode);

  const [internalText, setInternalText] = useState('');
  const text = free ? free.value : internalText;
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [results, setResults] = useState<AdminUserSummary[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [retryTick, setRetryTick] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  // The address of the last picked suggestion: the text now equals it, so no search is needed.
  const pickedEmailRef = useRef<string | null>(null);

  const exclusionsKey = JSON.stringify([excludeUserIds, excludeEmails]);
  const exclusions = useMemo<UserExclusions>(
    () => ({ ids: excludeUserIds, emails: excludeEmails }),
    // Keyed by content so inline array literals from the parent do not re-trigger searches.
    [exclusionsKey],
  );

  /* Debounced directory search; a newer keystroke cancels the pending timer and ignores any
     response that still arrives, so stale results never overwrite the current query. */
  useEffect(() => {
    const query = text.trim();
    if (query.length === 0 || query === pickedEmailRef.current) {
      setStatus('idle');
      setResults([]);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    setStatus('loading');
    const timer = window.setTimeout(() => {
      api
        .adminUsers(query, USER_SEARCH_LIMIT)
        .then((result) => {
          if (cancelled) return;
          setResults(filterExcludedUsers(result.users, exclusions));
          setSearchError(null);
          setStatus('done');
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setResults([]);
          setSearchError(err instanceof ApiError ? err.message : 'Could not search users.');
          setStatus('error');
        });
    }, USER_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [text, exclusions, retryTick]);

  /* Keep the highlighted option inside the list as results change. */
  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, results.length - 1)));
  }, [results.length]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || results.length === 0) return;
    list.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, results.length]);

  const open = focused && !dismissed && status !== 'idle';
  const describedBy = [error ? errorId : null, ariaDescribedby ?? null].filter(Boolean).join(' ') || undefined;

  const setText = (next: string): void => {
    pickedEmailRef.current = null;
    setActiveIndex(0);
    setDismissed(false);
    if (free) free.onChange(next);
    else setInternalText(next);
  };

  const close = (): void => setDismissed(true);

  const choose = (user: AdminUserSummary): void => {
    pickedEmailRef.current = user.email;
    setResults([]);
    setStatus('idle');
    close();
    if (free) {
      free.onChange(user.email);
      free.onSelectUser?.(user);
    } else {
      setInternalText('');
      selection?.onSelectUser(user);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!open || results.length === 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((current) => (current + delta + results.length) % results.length);
    } else if (event.key === 'Home' || event.key === 'End') {
      if (!open || results.length === 0) return;
      event.preventDefault();
      setActiveIndex(event.key === 'Home' ? 0 : results.length - 1);
    } else if (event.key === 'Enter') {
      // Enter picks the highlighted suggestion; with nothing to pick it submits the form as typed.
      if (!open || results.length === 0) return;
      const candidate = results[activeIndex];
      if (!candidate) return;
      event.preventDefault();
      choose(candidate);
    } else if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    } else if (event.key === 'Tab') {
      if (open) close();
    }
  };

  const inputClass = `box-border h-[var(--control-height)] min-h-[var(--control-height)] w-full border bg-[var(--color-surface)] px-2.5 py-1.5 font-mono text-[13px] leading-[1.35] text-[var(--color-ink)] placeholder:text-[var(--color-muted)] disabled:opacity-60 ${
    error ? 'border-[var(--color-danger)]' : 'border-[var(--color-line-strong)]'
  }`;

  const input = (
    <>
      <input
        ref={inputRef}
        id={id}
        type="text"
        inputMode="email"
        autoComplete="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-haspopup="listbox"
        aria-autocomplete="list"
        aria-activedescendant={open && results[activeIndex] ? `${listboxId}-option-${activeIndex}` : undefined}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid ? true : undefined}
        aria-describedby={describedBy}
        value={text}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        data-testid={`${testIdPrefix}-input`}
        className={`${inputClass} ${className}`}
        onChange={(event) => setText(event.target.value)}
        onFocus={() => {
          setFocused(true);
          setDismissed(false);
        }}
        onBlur={() => {
          setFocused(false);
          close();
        }}
        onKeyDown={onKeyDown}
      />
      <div
        hidden={!open}
        data-testid={`${testIdPrefix}-popup`}
        className="curio-overlay-shadow absolute left-0 right-0 top-full z-30 mt-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] text-xs text-[var(--color-ink)]"
      >
        <ul
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={`${ariaLabel} suggestions`}
          className="max-h-60 overflow-y-auto py-1"
        >
          {results.map((user, index) => {
            const secondary = formatUserSecondaryLabel(user);
            const active = index === activeIndex;
            return (
              <li
                key={user.id}
                id={`${listboxId}-option-${index}`}
                role="option"
                aria-selected={active}
                data-testid={`${testIdPrefix}-option`}
                data-user-id={user.id}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(user)}
                className={`flex cursor-pointer items-start gap-2 border-l-2 px-3 py-2 ${
                  active
                    ? 'border-[var(--color-ink)] bg-[var(--color-surface-hover)]'
                    : 'border-transparent'
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-xs text-[var(--color-ink)]">{user.email}</span>
                  {secondary ? (
                    <span className="block truncate text-[11px] text-[var(--color-muted)]">{secondary}</span>
                  ) : null}
                </span>
                {user.is_operator ? (
                  <span className="shrink-0 border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-muted)]">
                    operator
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
        {/* The status rows stay mounted while the popup is open so changes are announced. */}
        {status !== 'done' || results.length === 0 ? (
          <p
            id={statusId}
            role="status"
            aria-live="polite"
            data-testid={`${testIdPrefix}-status`}
            data-state={status === 'error' ? 'error' : status === 'loading' ? 'loading' : 'empty'}
            className={`px-3 pb-2 pt-1 ${status === 'error' ? 'text-[var(--color-danger)]' : 'text-[var(--color-muted)]'}`}
          >
            {status === 'loading'
              ? 'Searching…'
              : status === 'error'
                ? `Could not search users: ${searchError ?? 'unknown error'}`
                : 'No matching users'}
            {status === 'error' ? (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setRetryTick((tick) => tick + 1)}
                className="ml-2 border border-[var(--color-danger)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]"
              >
                Retry
              </button>
            ) : null}
          </p>
        ) : null}
      </div>
    </>
  );

  const chip = selection?.selectedUser ?? null;

  /* Clearing the chip returns focus to the search input so the next keystroke lands there. */
  const hadChipRef = useRef(false);
  useEffect(() => {
    if (hadChipRef.current && !chip) inputRef.current?.focus();
    hadChipRef.current = chip !== null;
  }, [chip]);

  return (
    <div data-testid={testIdPrefix} data-mode={free ? 'free' : 'selection'}>
      {chip && !free ? (
        <div
          data-testid={`${testIdPrefix}-chip`}
          className="flex items-start gap-2 border border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] px-2.5 py-2"
        >
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-xs text-[var(--color-ink)]">{chip.email}</p>
            {chip.display_name ? (
              <p className="truncate text-[11px] text-[var(--color-muted)]">{chip.display_name}</p>
            ) : null}
            {chip.aliases.length > 0 ? (
              <p className="truncate text-[11px] text-[var(--color-muted)]">also {chip.aliases.join(', ')}</p>
            ) : null}
          </div>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Clear ${chip.email}`}
            data-testid={`${testIdPrefix}-clear`}
            onClick={() => selection?.onSelectUser(null)}
            className="shrink-0 border border-[var(--color-line)] px-2 py-1 text-[11px] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
          >
            Clear
          </button>
        </div>
      ) : (
        <div className="relative">{input}</div>
      )}
      {error ? (
        <p id={errorId} role="alert" data-testid={`${testIdPrefix}-error`} className="mt-1 text-xs text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
