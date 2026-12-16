import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ArrowLeft, ArrowRight, MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import { CurioSelect } from '../CurioSelect';
import { useDialogFocusRestore } from '../../lib/workspaceFocus';
import { MAX_COLUMNS, MAX_COLUMN_TITLE_LENGTH, defaultReassignTarget } from './boardColumns';

/**
 * Board-themed popups for the task board: Add card, the column menu (rename / move / delete),
 * Delete column (with card reassignment) and the Add column tray. They render in portals, so
 * they carry `board-themed`, which re-declares the board palette outside `.board-shell`.
 */

export type NewCardType = 'epic' | 'task' | 'subtask';
export type NewCardPriority = '' | 'urgent' | 'high' | 'medium' | 'low';

export interface NewCardDraft {
  title: string;
  column_id: string;
  type: NewCardType;
  priority: NewCardPriority;
  assignee: string;
  tags: string;
  description: string;
  parent_id: string;
}

export interface AddCardLimits {
  title: number;
  assignee: number;
  description: number;
}

interface ColumnOption {
  id: string;
  title: string;
}

interface ParentOption {
  id: string;
  title: string;
  type: NewCardType;
}

export function AddCardDialog({
  columns,
  initialColumnId,
  parents,
  limits,
  atCardLimit,
  onAdd,
  onClose,
}: {
  columns: readonly ColumnOption[];
  initialColumnId: string;
  /** Epics and tasks a new card can sit under. */
  parents: readonly ParentOption[];
  limits: AddCardLimits;
  atCardLimit: boolean;
  onAdd: (draft: NewCardDraft) => void;
  onClose: () => void;
}) {
  // Test ids keep the column the dialog was opened from, so automation stays addressable.
  const key = initialColumnId;
  const [draft, setDraft] = useState<NewCardDraft>({
    title: '',
    column_id: initialColumnId,
    type: 'task',
    priority: '',
    assignee: '',
    tags: '',
    description: '',
    parent_id: '',
  });
  const [touched, setTouched] = useState(false);
  const titleRef = useRef<HTMLInputElement | null>(null);
  const focusRestore = useDialogFocusRestore('[data-testid="board-search"]');
  const set = <K extends keyof NewCardDraft>(field: K, value: NewCardDraft[K]) =>
    setDraft((current) => ({ ...current, [field]: value }));
  const titleMissing = draft.title.trim().length === 0;
  const parentChoices = useMemo(
    () =>
      parents.filter((parent) =>
        // An epic has no parent; a task sits under an epic; a subtask under an epic or task.
        draft.type === 'epic' ? false : draft.type === 'task' ? parent.type === 'epic' : parent.type !== 'subtask',
      ),
    [parents, draft.type],
  );
  useEffect(() => {
    if (draft.parent_id && !parentChoices.some((parent) => parent.id === draft.parent_id)) set('parent_id', '');
  }, [parentChoices, draft.parent_id]);

  const submit = (event?: FormEvent): void => {
    event?.preventDefault();
    setTouched(true);
    if (titleMissing || atCardLimit) {
      titleRef.current?.focus();
      return;
    }
    onAdd(draft);
  };

  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="board-dialog-overlay" />
        <Dialog.Content
          className="board-themed board-dialog"
          data-testid="board-add-card-dialog"
          onOpenAutoFocus={(event) => {
            focusRestore.onOpenAutoFocus();
            event.preventDefault();
            titleRef.current?.focus();
          }}
          onCloseAutoFocus={focusRestore.onCloseAutoFocus}
        >
          <form onSubmit={submit} noValidate>
            <header className="board-dialog__head">
              <div>
                <Dialog.Title className="board-dialog__title">New card</Dialog.Title>
                <Dialog.Description className="board-dialog__sub">
                  Fill in the details; only the title is required.
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button type="button" className="board-dialog__close" aria-label="Close">
                  <X aria-hidden="true" />
                </button>
              </Dialog.Close>
            </header>

            <div className="board-dialog__body">
              <label className="board-field board-field--wide">
                <span className="board-field__label">
                  Title <span aria-hidden="true">*</span>
                </span>
                <input
                  ref={titleRef}
                  type="text"
                  aria-label="New card title"
                  aria-required="true"
                  aria-invalid={touched && titleMissing ? true : undefined}
                  maxLength={limits.title}
                  value={draft.title}
                  onChange={(event) => set('title', event.target.value)}
                  placeholder="What needs doing?"
                  data-testid={`board-new-card-title-${key}`}
                  className="board-input"
                />
                {touched && titleMissing ? (
                  <span className="board-field__error" role="alert">
                    Give the card a title.
                  </span>
                ) : null}
              </label>

              <div className="board-field">
                <span className="board-field__label">Column</span>
                <CurioSelect
                  aria-label="New card column"
                  value={draft.column_id}
                  onChange={(value) => set('column_id', value)}
                  options={columns.map((column) => ({ value: column.id, label: column.title }))}
                  data-testid={`board-new-card-column-${key}`}
                  className="w-full"
                />
              </div>

              <div className="board-field">
                <span className="board-field__label">Type</span>
                <CurioSelect
                  aria-label="Card type"
                  value={draft.type}
                  onChange={(value) => set('type', value as NewCardType)}
                  options={[
                    { value: 'task', label: 'Task' },
                    { value: 'epic', label: 'Epic' },
                    { value: 'subtask', label: 'Subtask' },
                  ]}
                  data-testid={`board-new-card-type-${key}`}
                  className="w-full"
                />
              </div>

              <div className="board-field">
                <span className="board-field__label">Priority</span>
                <CurioSelect
                  aria-label="New card priority"
                  value={draft.priority}
                  onChange={(value) => set('priority', value as NewCardPriority)}
                  options={[
                    { value: '', label: 'None' },
                    { value: 'urgent', label: 'Urgent' },
                    { value: 'high', label: 'High' },
                    { value: 'medium', label: 'Medium' },
                    { value: 'low', label: 'Low' },
                  ]}
                  data-testid={`board-new-card-priority-${key}`}
                  className="w-full"
                />
              </div>

              <label className="board-field">
                <span className="board-field__label">Assignee</span>
                <input
                  type="text"
                  aria-label="New card assignee"
                  maxLength={limits.assignee}
                  value={draft.assignee}
                  onChange={(event) => set('assignee', event.target.value)}
                  placeholder="@agent or email"
                  data-testid={`board-new-card-assignee-${key}`}
                  className="board-input board-input--mono"
                />
              </label>

              <label className="board-field">
                <span className="board-field__label">Tags</span>
                <input
                  type="text"
                  aria-label="New card tags"
                  value={draft.tags}
                  onChange={(event) => set('tags', event.target.value)}
                  placeholder="security, docs"
                  data-testid={`board-new-card-tags-${key}`}
                  className="board-input board-input--mono"
                />
              </label>

              {draft.type !== 'epic' && parentChoices.length > 0 ? (
                <div className="board-field board-field--wide">
                  <span className="board-field__label">Parent</span>
                  <CurioSelect
                    aria-label="New card parent"
                    value={draft.parent_id}
                    onChange={(value) => set('parent_id', value)}
                    options={[
                      { value: '', label: 'No parent' },
                      ...parentChoices.map((parent) => ({
                        value: parent.id,
                        label: `${parent.type === 'epic' ? 'Epic' : 'Task'} · ${parent.title}`,
                      })),
                    ]}
                    data-testid={`board-new-card-parent-${key}`}
                    className="w-full"
                  />
                </div>
              ) : null}

              <label className="board-field board-field--wide">
                <span className="board-field__label">Description</span>
                <textarea
                  aria-label="New card description"
                  maxLength={limits.description}
                  rows={4}
                  value={draft.description}
                  onChange={(event) => set('description', event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit();
                  }}
                  placeholder="Context, acceptance criteria, links…"
                  data-testid={`board-new-card-description-${key}`}
                  className="board-input board-textarea"
                />
              </label>
            </div>

            <footer className="board-dialog__foot">
              {atCardLimit ? <span className="board-field__error">This board has reached its card limit.</span> : <span />}
              <div className="board-dialog__actions">
                <Dialog.Close asChild>
                  <button type="button" className="board-btn">
                    Cancel
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  className="board-btn board-btn--primary"
                  disabled={atCardLimit}
                  data-testid="board-new-card-submit"
                >
                  Add card
                </button>
              </div>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Per-column actions: rename, move left/right, delete. */
export function ColumnMenu({
  title,
  columnId,
  canMoveLeft,
  canMoveRight,
  canDelete,
  onRename,
  onMoveLeft,
  onMoveRight,
  onDelete,
}: {
  title: string;
  columnId: string;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  canDelete: boolean;
  onRename: () => void;
  onMoveLeft: () => void;
  onMoveRight: () => void;
  onDelete: () => void;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="board-col__move"
          aria-label={`Column actions for ${title}`}
          data-testid={`board-column-menu-${columnId}`}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={12} className="board-themed board-menu">
          <DropdownMenu.Item className="board-menu__item" onSelect={onRename} data-testid={`board-column-rename-${columnId}`}>
            <Pencil aria-hidden="true" />
            Rename
          </DropdownMenu.Item>
          <DropdownMenu.Item className="board-menu__item" disabled={!canMoveLeft} onSelect={onMoveLeft}>
            <ArrowLeft aria-hidden="true" />
            Move left
          </DropdownMenu.Item>
          <DropdownMenu.Item className="board-menu__item" disabled={!canMoveRight} onSelect={onMoveRight}>
            <ArrowRight aria-hidden="true" />
            Move right
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="board-menu__sep" />
          <DropdownMenu.Item
            className="board-menu__item board-menu__item--danger"
            disabled={!canDelete}
            onSelect={onDelete}
            data-testid={`board-column-delete-${columnId}`}
          >
            <Trash2 aria-hidden="true" />
            {canDelete ? 'Delete column' : 'Delete column (last one)'}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Inline rename field that replaces the column title while editing. */
export function ColumnTitleInput({
  initial,
  onSubmit,
  onCancel,
  columnId,
}: {
  initial: string;
  onSubmit: (title: string) => void;
  onCancel: () => void;
  columnId: string;
}) {
  const [value, setValue] = useState(initial);
  const doneRef = useRef(false);
  const finish = (save: boolean): void => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (save && value.trim() && value.trim() !== initial) onSubmit(value);
    else onCancel();
  };
  return (
    <input
      type="text"
      autoFocus
      aria-label="Column name"
      maxLength={MAX_COLUMN_TITLE_LENGTH}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
        }
      }}
      onClick={(event) => event.stopPropagation()}
      draggable={false}
      data-testid={`board-column-title-input-${columnId}`}
      className="board-input board-col__title-input"
    />
  );
}

export function DeleteColumnDialog({
  column,
  columns,
  cardCount,
  onConfirm,
  onClose,
}: {
  column: ColumnOption;
  columns: readonly ColumnOption[];
  cardCount: number;
  onConfirm: (moveToId: string | null) => void;
  onClose: () => void;
}) {
  const others = columns.filter((col) => col.id !== column.id);
  const [target, setTarget] = useState<string>(() => defaultReassignTarget(columns, column.id) ?? others[0]?.id ?? '');
  const focusRestore = useDialogFocusRestore('[data-testid="board-search"]');
  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="board-dialog-overlay" />
        <Dialog.Content
          className="board-themed board-dialog board-dialog--narrow"
          data-testid="board-delete-column-dialog"
          onOpenAutoFocus={focusRestore.onOpenAutoFocus}
          onCloseAutoFocus={focusRestore.onCloseAutoFocus}
        >
          <header className="board-dialog__head">
            <div>
              <Dialog.Title className="board-dialog__title">Delete “{column.title}”?</Dialog.Title>
              <Dialog.Description className="board-dialog__sub">
                {cardCount === 0
                  ? 'This column is empty. Deleting it removes it from the board.'
                  : `${cardCount} ${cardCount === 1 ? 'card is' : 'cards are'} in this column. Choose where to move ${cardCount === 1 ? 'it' : 'them'}; no cards are deleted.`}
              </Dialog.Description>
            </div>
          </header>
          {cardCount > 0 ? (
            <div className="board-dialog__body board-dialog__body--single">
              <div className="board-field board-field--wide">
                <span className="board-field__label">Move cards to</span>
                <CurioSelect
                  aria-label="Move cards to"
                  value={target}
                  onChange={setTarget}
                  options={others.map((col) => ({ value: col.id, label: col.title }))}
                  data-testid="board-delete-column-target"
                  className="w-full"
                />
              </div>
            </div>
          ) : null}
          <footer className="board-dialog__foot">
            <span />
            <div className="board-dialog__actions">
              <Dialog.Close asChild>
                <button type="button" className="board-btn">
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="button"
                className="board-btn board-btn--danger"
                disabled={cardCount > 0 && !target}
                onClick={() => onConfirm(cardCount > 0 ? target : null)}
                data-testid="board-delete-column-confirm"
              >
                {cardCount > 0 ? 'Move cards & delete' : 'Delete column'}
              </button>
            </div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Dashed tray after the last column: click to name and add a column. */
export function AddColumnTray({ count, onAdd }: { count: number; onAdd: (title: string) => string | null }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const atLimit = count >= MAX_COLUMNS;
  const submit = (): void => {
    const problem = onAdd(value);
    if (problem) {
      setError(problem);
      return;
    }
    setValue('');
    setError(null);
    setEditing(false);
  };
  if (!editing) {
    return (
      <button
        type="button"
        className="board-add-column"
        disabled={atLimit}
        title={atLimit ? `A board can have at most ${MAX_COLUMNS} columns` : undefined}
        onClick={() => setEditing(true)}
        data-testid="board-add-column"
      >
        <Plus aria-hidden="true" />
        {atLimit ? `Column limit (${MAX_COLUMNS})` : 'Add column'}
      </button>
    );
  }
  return (
    <form
      className="board-add-column is-editing"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <input
        type="text"
        autoFocus
        aria-label="New column name"
        maxLength={MAX_COLUMN_TITLE_LENGTH}
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setEditing(false);
            setValue('');
            setError(null);
          }
        }}
        placeholder="Column name"
        data-testid="board-new-column-title"
        className="board-input"
      />
      {error ? (
        <span className="board-field__error" role="alert">
          {error}
        </span>
      ) : null}
      <div className="board-dialog__actions">
        <button
          type="button"
          className="board-btn"
          onClick={() => {
            setEditing(false);
            setValue('');
            setError(null);
          }}
        >
          Cancel
        </button>
        <button type="submit" className="board-btn board-btn--primary" data-testid="board-new-column-submit">
          Add column
        </button>
      </div>
    </form>
  );
}
