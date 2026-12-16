import { Search, X } from 'lucide-react';
import type { RefObject } from 'react';

export interface SearchBoxProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Called on Enter (never submits an enclosing form). */
  onEnter?: () => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}

/** Longest query the finder accepts; matches the server's `query` bound for library search. */
const SEARCH_QUERY_MAX_LENGTH = 200;

/**
 * Refined finder field: search icon, quiet placeholder, a `/` hint while empty and a
 * labelled clear button once there is a query. Escape always clears.
 */
export function SearchBox({
  id,
  value,
  onChange,
  placeholder = 'Search',
  onEnter,
  inputRef,
}: SearchBoxProps) {
  return (
    <div className="finder">
      <Search aria-hidden="true" size={15} />
      <input
        id={id}
        ref={inputRef}
        type="text"
        value={value}
        placeholder={placeholder}
        maxLength={SEARCH_QUERY_MAX_LENGTH}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            if (onEnter) {
              event.preventDefault();
              onEnter();
            }
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onChange('');
          }
        }}
      />
      {value ? (
        <button type="button" className="btn btn-ghost btn-icon" aria-label="Clear search" onClick={() => onChange('')}>
          <X aria-hidden="true" />
        </button>
      ) : (
        <kbd aria-hidden="true">/</kbd>
      )}
    </div>
  );
}
