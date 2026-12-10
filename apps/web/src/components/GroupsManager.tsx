import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react';
import { groupNameSchema } from '@curio/shared/schemas';
import { api, ApiError, type AdminUserSummary, type GroupSummary } from '../lib/api';
import { copyToClipboard } from '../lib/handoff';
import { ConfirmActionDialog } from './ConfirmActionDialog';
import { SkeletonRow } from './Skeleton';
import { useToast, type ToastOptions } from './ToastProvider';
import { UserEmailPicker, isPlausibleEmail } from './UserEmailPicker';

/**
 * Groups & SCIM 2.0 console for the operator panel (flat design: hairline borders, monospace
 * labels, inverted ink for the active filter and the primary action).
 *
 * The parent owns the group list; this component owns everything beneath it — live search and
 * source filters, creation, inline rename, deletion, and lazily loaded member rosters whose
 * rows can be removed. Member adding is an email typeahead over the user directory, but the
 * typed text is submitted as-is so an address that is malformed, unknown, or already in the
 * group gets an immediate inline message (and a toast) beside that group's form.
 */

export interface GroupsManagerProps {
  groups: GroupSummary[];
  /** A list fetch is in flight (the skeleton shows only while there is nothing to display). */
  loading: boolean;
  /** Why the last list fetch failed; the list stays visible underneath with a Retry. */
  loadError: string | null;
  onRetryLoad: () => void;
  /** Reloads the caller's group list after a mutation so `member_count` stays in step. */
  onGroupsChanged: () => Promise<void> | void;
}

export type GroupSourceFilter = 'all' | GroupSummary['source'];

export interface GroupMemberRow {
  user_id: string;
  email: string;
  added_at: number;
}

/** Inline outcome of an add-member attempt: a failure (`alert`) or a no-op/success note. */
export interface MemberFeedback {
  tone: 'error' | 'status';
  message: string;
}

/** Mirrors the server rule so a bad name is reported before the request. */
export const GROUP_NAME_RULE =
  'Group names are 1–64 characters: letters, digits, spaces, dots, dashes, or underscores.';

export const GROUP_SOURCE_LABELS: Record<GroupSummary['source'], string> = {
  local: 'Local',
  scim: 'SCIM',
  plugin: 'Plugin',
};

export const GROUP_SOURCE_FILTERS: readonly { id: GroupSourceFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'local', label: 'Local' },
  { id: 'scim', label: 'SCIM' },
  { id: 'plugin', label: 'Plugin' },
];

/** Returns the problem with a group name, or null when the server will accept it. */
export function validateGroupName(value: string): string | null {
  const name = value.trim();
  if (name.length === 0) return 'Enter a group name.';
  if (name.length > 64) return 'Group names are at most 64 characters.';
  if (!groupNameSchema.safeParse(name).success) return GROUP_NAME_RULE;
  return null;
}

/** Case-insensitive match on the name, the source (raw or labelled), or the id. */
export function filterGroups(
  groups: readonly GroupSummary[],
  query: string,
  source: GroupSourceFilter,
): GroupSummary[] {
  const needle = query.trim().toLowerCase();
  return groups.filter((group) => {
    if (source !== 'all' && group.source !== source) return false;
    if (needle === '') return true;
    const haystack = `${group.name}\n${group.id}\n${group.source}\n${GROUP_SOURCE_LABELS[group.source]}`.toLowerCase();
    return haystack.includes(needle);
  });
}

export function formatMemberCount(count: number): string {
  return `${count} ${count === 1 ? 'member' : 'members'}`;
}

/** The roster's "added" column: `Added <local date and time>`. */
export function formatMemberAddedAt(addedAt: number): string {
  return `Added ${new Date(addedAt).toLocaleString()}`;
}

function serverMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError && err.message ? err.message : fallback;
}

/**
 * Inline copy for a refused add-member request. The server answers `404 User not found.` when
 * no account owns the address; that case names the address so the operator knows what to fix.
 */
export function memberAddErrorMessage(err: unknown, email: string): string {
  if (err instanceof ApiError && err.status === 404 && /user not found/i.test(err.message)) {
    return `${err.message} No account matches "${email}"; the person must sign in once before they can be added.`;
  }
  return serverMessage(err, 'Could not add the member.');
}

const BUTTON = 'border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 py-1 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50';
const BUTTON_PRIMARY =
  'border border-[var(--color-ink)] bg-[var(--color-ink)] px-3 py-1.5 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-50';
const BUTTON_DANGER =
  'border border-[var(--color-danger)] bg-[var(--color-surface)] px-2.5 py-1 text-xs text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)] disabled:opacity-50';
const INPUT =
  'w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1.5 text-sm text-[var(--color-ink)] placeholder:text-[var(--color-muted)] disabled:opacity-60';
const INPUT_INVALID = 'w-full border border-[var(--color-danger)] bg-[var(--color-surface)] px-2.5 py-1.5 text-sm text-[var(--color-ink)] placeholder:text-[var(--color-muted)]';
const FIELD_HINT = 'text-xs text-[var(--color-muted)]';

const SOURCE_BADGE_CLASS: Record<GroupSummary['source'], string> = {
  local: 'border border-[var(--color-line)] bg-[var(--color-surface-weak)] text-[var(--color-ink-soft)]',
  scim: 'border border-[var(--color-info)] bg-[var(--color-info-soft)] text-[var(--color-info)]',
  plugin: 'border border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]',
};

interface Roster {
  status: 'loading' | 'error' | 'ready';
  members: GroupMemberRow[];
  error: string | null;
}

const EMPTY_ROSTER: Roster = { status: 'loading', members: [], error: null };

/** Tie an invalid field to its error, and a valid one to the hint (when there is one). */
function fieldAria(error: string | null, errorId: string, hintId: string = '') {
  return {
    'aria-invalid': error ? (true as const) : undefined,
    'aria-describedby': error ? errorId : hintId || undefined,
  };
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-3">
      <dt className="w-32 shrink-0 font-mono text-[11px] uppercase tracking-wide text-[var(--color-muted)]">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-[var(--color-ink)]">{value}</dd>
    </div>
  );
}

export function GroupsManager({ groups, loading, loadError, onRetryLoad, onGroupsChanged }: GroupsManagerProps) {
  const toast = useToast();
  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<GroupSourceFilter>('all');
  const [newGroupName, setNewGroupName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; draft: string; error: string | null } | null>(null);
  const [savingRenameId, setSavingRenameId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [rosters, setRosters] = useState<Record<string, Roster>>({});
  const [memberEmail, setMemberEmail] = useState<Record<string, string>>({});
  const [pickedUsers, setPickedUsers] = useState<Record<string, AdminUserSummary>>({});
  const [memberFeedback, setMemberFeedback] = useState<Record<string, MemberFeedback>>({});
  const [addingMemberId, setAddingMemberId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<GroupSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<{ group: GroupSummary; member: GroupMemberRow } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Monotonic request token per group, so a late roster response never overwrites a newer one.
  const rosterRequestRef = useRef<Record<string, number>>({});
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  /**
   * Drop local state for groups that are no longer in the list (they were deleted elsewhere),
   * and reconcile cached rosters with it: when `member_count` no longer matches a loaded roster
   * (membership changed elsewhere, e.g. by offboarding), reload it while it is on screen, or forget
   * it while collapsed so the next expansion loads fresh rows instead of stale ones.
   */
  useEffect(() => {
    const liveIds = new Set(groups.map((group) => group.id));
    setExpandedIds((current) => keepKeys(current, liveIds));
    setRosters((current) => keepKeys(current, liveIds));
    setMemberEmail((current) => keepKeys(current, liveIds));
    setPickedUsers((current) => keepKeys(current, liveIds));
    setMemberFeedback((current) => keepKeys(current, liveIds));
    const stale = new Set<string>();
    for (const group of groups) {
      const roster = rosters[group.id];
      if (roster?.status !== 'ready' || roster.members.length === group.member_count) continue;
      if (expandedIds[group.id] === true) void loadMembers(group);
      else stale.add(group.id);
    }
    if (stale.size > 0) {
      setRosters((current) => {
        const next = { ...current };
        for (const id of stale) delete next[id];
        return next;
      });
    }
  }, [groups]);

  const filtered = filterGroups(groups, query, sourceFilter);

  /** The mutation already succeeded; a failed list reload is reported by the list's own banner. */
  const syncGroups = async (): Promise<void> => {
    await Promise.resolve(onGroupsChanged()).catch(() => undefined);
  };

  const createGroup = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setCreateNotice(null);
    const problem = validateGroupName(newGroupName);
    if (problem) {
      setCreateError(problem);
      toast({ title: 'Group not created', description: problem, tone: 'warning' });
      return;
    }
    setCreateError(null);
    setCreating(true);
    const name = newGroupName.trim();
    try {
      await api.createGroup(name);
      setNewGroupName('');
      setCreateNotice(`Group "${name}" created.`);
      toast({ title: 'Group created', description: `"${name}" is ready for members.`, tone: 'success' });
      await syncGroups();
    } catch (err) {
      const message = serverMessage(err, 'Could not create the group.');
      setCreateError(message);
      toast({ title: 'Group not created', description: message, tone: 'danger' });
    } finally {
      setCreating(false);
    }
  };

  const copyGroupId = async (groupId: string): Promise<void> => {
    const copied = await copyToClipboard(groupId);
    if (!copied) {
      toast({ title: 'Copy failed', description: 'Select the ID and copy it manually.', tone: 'danger' });
      return;
    }
    setCopiedId(groupId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2000);
  };

  const loadMembers = async (group: GroupSummary): Promise<void> => {
    const token = (rosterRequestRef.current[group.id] ?? 0) + 1;
    rosterRequestRef.current[group.id] = token;
    setRosters((current) => ({
      ...current,
      [group.id]: { status: 'loading', members: current[group.id]?.members ?? [], error: null },
    }));
    try {
      const result = await api.groupMembers(group.id);
      if (rosterRequestRef.current[group.id] !== token) return;
      setRosters((current) => ({
        ...current,
        [group.id]: { status: 'ready', members: result.members, error: null },
      }));
    } catch (err) {
      if (rosterRequestRef.current[group.id] !== token) return;
      const message = serverMessage(err, 'unknown error');
      setRosters((current) => ({
        ...current,
        [group.id]: { status: 'error', members: current[group.id]?.members ?? [], error: message },
      }));
    }
  };

  const toggleMembers = (group: GroupSummary): void => {
    const expanded = expandedIds[group.id] === true;
    setExpandedIds((current) => ({ ...current, [group.id]: !expanded }));
    if (expanded) return;
    // The roster loads on first expansion, and again whenever the list says membership changed
    // since it was loaded (rows removed elsewhere must never linger on screen).
    const roster = rosters[group.id];
    if (roster?.status !== 'ready' || roster.members.length !== group.member_count) void loadMembers(group);
  };

  const startRename = (group: GroupSummary): void => {
    setRenaming({ id: group.id, draft: group.name, error: null });
  };

  const saveRename = async (group: GroupSummary): Promise<void> => {
    if (!renaming || renaming.id !== group.id) return;
    // Saving the unchanged name is a cancel, not a request.
    const name = renaming.draft.trim();
    if (name === group.name) {
      setRenaming(null);
      return;
    }
    const problem = validateGroupName(name);
    if (problem) {
      setRenaming({ ...renaming, error: problem });
      toast({ title: 'Group not renamed', description: problem, tone: 'warning' });
      return;
    }
    setSavingRenameId(group.id);
    try {
      await api.renameGroup(group.id, name);
      setRenaming(null);
      toast({
        title: 'Group renamed',
        description: `"${group.name}" is now called "${name}".`,
        tone: 'success',
      });
      await syncGroups();
    } catch (err) {
      const message = serverMessage(err, 'Could not rename the group.');
      setRenaming({ id: group.id, draft: name, error: message });
      toast({ title: 'Group not renamed', description: message, tone: 'danger' });
    } finally {
      setSavingRenameId(null);
    }
  };

  const onRenameKeyDown = (group: GroupSummary, event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void saveRename(group);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setRenaming(null);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    const group = pendingDelete;
    if (!group || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteGroup(group.id);
      setPendingDelete(null);
      toast({
        title: 'Group deleted',
        description: `Members of "${group.name}" lost the access it granted.`,
        tone: 'success',
      });
      await syncGroups();
    } catch (err) {
      // The dialog stays open so the operator can retry or cancel.
      const message = serverMessage(err, 'Could not delete the group.');
      setDeleteError(message);
      toast({ title: 'Group not deleted', description: message, tone: 'danger' });
    } finally {
      setDeleting(false);
    }
  };

  const setMemberText = (groupId: string, value: string): void => {
    // Editing the text leaves the picked suggestion behind and clears the last outcome.
    setMemberEmail((current) => ({ ...current, [groupId]: value }));
    setPickedUsers((current) => {
      if (current[groupId] && current[groupId]!.email !== value) {
        const { [groupId]: _dropped, ...rest } = current;
        return rest;
      }
      return current;
    });
    setMemberFeedback((current) => {
      if (!current[groupId]) return current;
      const { [groupId]: _dropped, ...rest } = current;
      return rest;
    });
  };

  const reportMember = (group: GroupSummary, feedback: MemberFeedback, toastOptions?: ToastOptions): void => {
    setMemberFeedback((current) => ({ ...current, [group.id]: feedback }));
    if (toastOptions) toast(toastOptions);
  };

  const addMember = async (group: GroupSummary, event: FormEvent): Promise<void> => {
    event.preventDefault();
    const typed = (memberEmail[group.id] ?? '').trim();
    if (!typed || addingMemberId !== null) return;
    if (!isPlausibleEmail(typed)) {
      reportMember(
        group,
        { tone: 'error', message: `"${typed}" is not a valid email address.` },
        { title: 'Member not added', description: 'Enter a valid email address.', tone: 'warning' },
      );
      return;
    }
    setAddingMemberId(group.id);
    try {
      const result = await api.addGroupMember(group.id, typed);
      const email = result.member.email;
      setMemberText(group.id, '');
      if (result.already_member) {
        reportMember(
          group,
          { tone: 'status', message: `${email} is already a member of "${group.name}".` },
          { title: 'Already a member', description: `${email} is already in "${group.name}".`, tone: 'info' },
        );
      } else {
        reportMember(
          group,
          { tone: 'status', message: `Added ${email} to "${group.name}".` },
          { title: 'Member added', description: `${email} joined "${group.name}".`, tone: 'success' },
        );
      }
      // Keep a loaded roster in step before the list refresh brings the new member_count.
      setRosters((current) => {
        const roster = current[group.id];
        if (!roster) return current;
        const others = roster.members.filter((member) => member.user_id !== result.member.user_id);
        return {
          ...current,
          [group.id]: {
            ...roster,
            members: [...others, { user_id: result.member.user_id, email, added_at: result.member.added_at ?? Date.now() }],
          },
        };
      });
      await syncGroups();
    } catch (err) {
      const message = memberAddErrorMessage(err, typed);
      reportMember(
        group,
        { tone: 'error', message },
        { title: 'Member not added', description: message, tone: 'danger' },
      );
    } finally {
      setAddingMemberId(null);
    }
  };

  const confirmRemoveMember = async (): Promise<void> => {
    const pending = pendingRemove;
    if (!pending || removing) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const result = await api.removeGroupMember(pending.group.id, pending.member.email);
      setPendingRemove(null);
      if (result.removed) {
        toast({
          title: 'Member removed',
          description: `${pending.member.email} left "${pending.group.name}".`,
          tone: 'success',
        });
        reportMember(pending.group, {
          tone: 'status',
          message: `Removed ${pending.member.email} from "${pending.group.name}". Inherited access is revoked immediately.`,
        });
      } else {
        // Already gone by the time we asked: say so and resync the roster.
        toast({
          title: 'Nothing to remove',
          description: `${pending.member.email} was no longer in "${pending.group.name}".`,
          tone: 'info',
        });
        await loadMembers(pending.group);
      }
      setRosters((current) => {
        const roster = current[pending.group.id];
        if (!roster || !result.removed) return current;
        return {
          ...current,
          [pending.group.id]: { ...roster, members: roster.members.filter((member) => member.user_id !== pending.member.user_id) },
        };
      });
      await syncGroups();
    } catch (err) {
      // The dialog stays open so the operator can retry or cancel.
      const message = serverMessage(err, 'Could not remove the member.');
      setRemoveError(message);
      toast({ title: 'Member not removed', description: message, tone: 'danger' });
    } finally {
      setRemoving(false);
    }
  };

  const renderToolbar = () => (
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="text"
        inputMode="search"
        aria-label="Search groups"
        placeholder="Search by name, source, or ID"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        data-testid="group-search-input"
        className="min-w-56 flex-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2.5 py-1.5 text-sm text-[var(--color-ink)] placeholder:text-[var(--color-muted)]"
      />
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter groups by source">
        {GROUP_SOURCE_FILTERS.map((option) => {
          const active = sourceFilter === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={active}
              onClick={() => setSourceFilter(option.id)}
              data-testid={`group-filter-${option.id}`}
              className={`border px-2.5 py-1 font-mono text-xs ${
                active
                  ? 'border-[var(--color-ink)] bg-[var(--color-ink)] font-medium text-[var(--color-ink-inverted)]'
                  : 'border-[var(--color-line)] text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)]'
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      <span className="text-xs text-[var(--color-muted)]" data-testid="group-shown-count">
        {filtered.length} of {groups.length} shown
      </span>
    </div>
  );

  const renderMembers = (group: GroupSummary): ReactElement | null => {
    if (expandedIds[group.id] !== true) return null;
    const roster = rosters[group.id] ?? EMPTY_ROSTER;
    const panelId = `group-members-${group.id}`;
    return (
      <div id={panelId} className="mt-3 border-t border-[var(--color-line)] pt-3" data-testid="group-members-panel">
        {roster.status === 'loading' && roster.members.length === 0 ? (
          <div className="py-1" role="status" aria-busy="true" data-testid="group-members-loading">
            <span className="sr-only">Loading members…</span>
            <div aria-hidden="true" className="space-y-2">
              <div className="skeleton h-6 w-full" />
              <div className="skeleton h-6 w-5/6" />
            </div>
          </div>
        ) : null}
        {roster.status === 'error' ? (
          <div
            className="flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2 py-1 text-xs text-[var(--color-danger)]"
            role="alert"
            data-testid="group-members-error"
          >
            <span>Could not load the members of &quot;{group.name}&quot;: {roster.error}</span>
            <button
              type="button"
              onClick={() => void loadMembers(group)}
              className="border border-[var(--color-danger)] bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)]"
            >
              Retry
            </button>
          </div>
        ) : null}
        {roster.status === 'ready' && roster.members.length === 0 ? (
          <p className="text-xs text-[var(--color-muted)]" data-testid="group-members-empty">
            No members yet. Add the first one below.
          </p>
        ) : null}
        {roster.members.length > 0 ? (
          <ul
            className="divide-y divide-[var(--color-line)] border border-[var(--color-line)] text-xs"
            aria-label={`Members of ${group.name}`}
            data-testid="group-members-list"
          >
            {roster.members.map((member) => (
              <li key={member.user_id} className="flex flex-wrap items-center gap-2 p-2" data-testid="group-member-row">
                <span className="min-w-0 flex-1 truncate font-mono text-[var(--color-ink)]">{member.email}</span>
                <span className="text-[var(--color-muted)]">{formatMemberAddedAt(member.added_at)}</span>
                {isPlausibleEmail(member.email) ? (
                  <button
                    type="button"
                    aria-label={`Remove ${member.email} from ${group.name}`}
                    data-testid="group-member-remove"
                    onClick={() => {
                      setRemoveError(null);
                      setPendingRemove({ group, member });
                    }}
                    className={BUTTON_DANGER}
                  >
                    Remove
                  </button>
                ) : (
                  <span className="border border-[var(--color-line)] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-[var(--color-muted)]">
                    deleted account
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  };

  const renderGroup = (group: GroupSummary): ReactElement => {
    const expanded = expandedIds[group.id] === true;
    const rename = renaming?.id === group.id ? renaming : null;
    const feedback = memberFeedback[group.id];
    const feedbackId = `group-member-feedback-${group.id}`;
    const roster = rosters[group.id];
    const memberEmails = roster?.members.map((member) => member.email) ?? [];
    const text = memberEmail[group.id] ?? '';
    const picked = pickedUsers[group.id];

    return (
      <li key={group.id} className="border border-[var(--color-line)] bg-[var(--color-surface)] p-3" data-testid="group-card">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-mono text-sm font-medium text-[var(--color-ink)]" data-testid="group-name">
            {group.name}
          </strong>
          <span
            className={`px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide ${SOURCE_BADGE_CLASS[group.source]}`}
            data-testid="group-source"
          >
            {GROUP_SOURCE_LABELS[group.source]}
          </span>
          <span
            className="border border-[var(--color-line)] px-2 py-0.5 text-xs text-[var(--color-ink-soft)]"
            data-testid="group-member-count"
          >
            {formatMemberCount(group.member_count)}
          </span>
          <code className="break-all font-mono text-[11px] text-[var(--color-muted)]" data-testid="group-id">
            {group.id}
          </code>
          <button
            type="button"
            onClick={() => void copyGroupId(group.id)}
            aria-label={`Copy group ID ${group.id}`}
            data-testid="group-copy-id"
            className={BUTTON}
          >
            {copiedId === group.id ? 'Copied' : 'Copy ID'}
          </button>
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={BUTTON}
              onClick={() => startRename(group)}
              disabled={rename !== null}
              data-testid="group-rename-start"
            >
              Rename
            </button>
            <button
              type="button"
              className={BUTTON}
              aria-expanded={expanded}
              aria-controls={`group-members-${group.id}`}
              onClick={() => toggleMembers(group)}
              data-testid="group-toggle-members"
            >
              {expanded ? 'Collapse members' : 'Expand members'}
            </button>
            <button type="button" className={BUTTON_DANGER} onClick={() => setPendingDelete(group)} data-testid="group-delete">
              Delete
            </button>
          </span>
        </div>

        {rename ? (
          <form
            className="mt-2 flex flex-wrap items-start gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void saveRename(group);
            }}
            data-testid="group-rename-form"
          >
            <div className="min-w-56 flex-1">
              <label className="sr-only" htmlFor={`group-rename-input-${group.id}`}>
                New name for {group.name}
              </label>
              <input
                id={`group-rename-input-${group.id}`}
                value={rename.draft}
                onChange={(event) => setRenaming({ ...rename, draft: event.target.value })}
                onKeyDown={(event) => onRenameKeyDown(group, event)}
                placeholder={group.name}
                spellCheck={false}
                data-testid="group-rename-input"
                className={rename.error ? INPUT_INVALID : INPUT}
                {...fieldAria(rename.error, `group-rename-error-${group.id}`, `group-rename-hint-${group.id}`)}
              />
              {rename.error ? (
                <p
                  id={`group-rename-error-${group.id}`}
                  role="alert"
                  className={`mt-1 text-xs text-[var(--color-danger)]`}
                  data-testid="group-rename-error"
                >
                  {rename.error}
                </p>
              ) : (
                <p id={`group-rename-hint-${group.id}`} className={`mt-1 ${FIELD_HINT}`}>
                  {GROUP_NAME_RULE}
                </p>
              )}
            </div>
            <button
              type="submit"
              className={BUTTON_PRIMARY}
              disabled={savingRenameId !== null}
              data-testid="group-rename-save"
            >
              {savingRenameId === group.id ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              className={BUTTON}
              onClick={() => setRenaming(null)}
              disabled={savingRenameId !== null}
              data-testid="group-rename-cancel"
            >
              Cancel
            </button>
          </form>
        ) : null}

        {renderMembers(group)}

        <form
          className="mt-3 flex flex-wrap items-start gap-2"
          onSubmit={(event) => void addMember(group, event)}
          aria-label={`Add a member to ${group.name}`}
          data-testid="group-add-member-form"
        >
          <div className="min-w-56 flex-1">
            <UserEmailPicker
              ariaLabel={`Add a member to ${group.name}`}
              placeholder="member@example.com"
              value={text}
              onChange={(value) => setMemberText(group.id, value)}
              onSelectUser={(user) => setPickedUsers((current) => ({ ...current, [group.id]: user }))}
              excludeEmails={memberEmails}
              disabled={addingMemberId !== null}
              testIdPrefix="group-member-email"
              {...fieldAria(feedback?.tone === 'error' ? feedback.message : null, feedbackId, '')}
            />
            {picked && text === picked.email ? (
              <p className="mt-1 text-xs text-[var(--color-muted)]" data-testid="group-member-picked">
                Matched: {picked.display_name?.trim() || picked.email}
              </p>
            ) : null}
            {feedback ? (
              <p
                id={feedbackId}
                role={feedback.tone === 'error' ? 'alert' : 'status'}
                data-tone={feedback.tone}
                data-testid="group-member-feedback"
                className={`mt-1 text-xs ${
                  feedback.tone === 'error' ? 'text-[var(--color-danger)]' : 'text-[var(--color-muted)]'
                }`}
              >
                {feedback.message}
              </p>
            ) : null}
          </div>
          <button
            type="submit"
            className={BUTTON_PRIMARY}
            disabled={text.trim().length === 0 || addingMemberId !== null}
            aria-busy={addingMemberId === group.id || undefined}
            data-testid="group-member-add"
          >
            {addingMemberId === group.id ? 'Adding…' : 'Add member'}
          </button>
        </form>
      </li>
    );
  };

  const emptyState = (): ReactElement => {
    if (loading && groups.length === 0) {
      return (
        <li role="status" aria-busy="true" data-testid="group-list-loading">
          <span className="sr-only">Loading groups…</span>
          <div aria-hidden="true" className="space-y-2">
            <SkeletonRow />
            <SkeletonRow />
          </div>
        </li>
      );
    }
    if (loadError && groups.length === 0) {
      return (
        <li
          className="flex flex-wrap items-center gap-2 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]"
          role="alert"
          data-testid="group-load-error"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={onRetryLoad}
            className="border border-[var(--color-danger)] bg-[var(--color-surface)] px-2 py-1 text-xs font-medium text-[var(--color-danger)] hover:bg-[var(--color-surface-hover)]"
          >
            Retry
          </button>
        </li>
      );
    }
    if (groups.length === 0) {
      return (
        <li className="text-[var(--color-muted)]" data-testid="group-list-empty">
          No groups yet. Create the first one below.
        </li>
      );
    }
    return (
      <li className="text-[var(--color-muted)]" data-testid="group-list-no-match">
        No groups match these filters.{' '}
        <button
          type="button"
          className="underline hover:text-[var(--color-ink)]"
          onClick={() => {
            setQuery('');
            setSourceFilter('all');
          }}
        >
          Clear filters
        </button>
      </li>
    );
  };

  return (
    <div data-testid="groups-manager">
      {renderToolbar()}
      {loadError && groups.length > 0 ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-sm text-[var(--color-warning)]"
          role="alert"
          data-testid="group-load-error"
        >
          <span>{loadError} The list below may be stale.</span>
          <button
            type="button"
            onClick={onRetryLoad}
            className="border border-[var(--color-warning)] bg-[var(--color-surface)] px-2 py-1 text-xs font-medium text-[var(--color-warning)] hover:bg-[var(--color-surface-hover)]"
          >
            Retry
          </button>
        </div>
      ) : null}

      <ul className="mt-3 space-y-2 text-sm" data-testid="group-list" aria-busy={loading || undefined}>
        {filtered.length === 0 ? emptyState() : filtered.map(renderGroup)}
      </ul>

      <form className="mt-4 flex flex-wrap items-start gap-2" onSubmit={(event) => void createGroup(event)} data-testid="group-create-form">
        <div className="min-w-56 flex-1">
          <label className="block font-medium" htmlFor="group-name">
            New group
          </label>
          <input
            id="group-name"
            value={newGroupName}
            onChange={(event) => {
              setNewGroupName(event.target.value);
              if (createError) setCreateError(null);
            }}
            placeholder="engineering"
            spellCheck={false}
            data-testid="group-name-input"
            className={`mt-1 ${createError ? INPUT_INVALID : INPUT}`}
            {...fieldAria(createError, 'group-create-error', 'group-name-hint')}
          />
          {createError ? (
            <p id="group-create-error" role="alert" className="mt-1 text-xs text-[var(--color-danger)]" data-testid="group-create-error">
              {createError}
            </p>
          ) : (
            <p id="group-name-hint" className={`mt-1 ${FIELD_HINT}`}>
              {GROUP_NAME_RULE}
            </p>
          )}
          {createNotice ? (
            <p role="status" className="mt-1 text-xs text-[var(--color-success)]" data-testid="group-create-notice">
              {createNotice}
            </p>
          ) : null}
        </div>
        <button
          type="submit"
          className={`mt-6 ${BUTTON_PRIMARY}`}
          disabled={creating}
          aria-busy={creating || undefined}
          data-testid="group-create-submit"
        >
          {creating ? 'Creating…' : 'Create group'}
        </button>
      </form>

      <ConfirmActionDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
            setDeleteError(null);
          }
        }}
        title="Delete group"
        description="The group is removed and every member immediately loses the access they inherited through it. Direct and folder grants still apply."
        details={
          pendingDelete ? (
            <>
              <dl className="space-y-1.5">
                <DetailRow label="Group" value={pendingDelete.name} />
                <DetailRow label="Source" value={GROUP_SOURCE_LABELS[pendingDelete.source]} />
                <DetailRow label="Members" value={formatMemberCount(pendingDelete.member_count)} />
              </dl>
              {deleteError ? (
                <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]" data-testid="group-delete-error">
                  {deleteError}
                </p>
              ) : null}
            </>
          ) : null
        }
        confirmLabel="Delete group"
        busyLabel="Deleting…"
        tone="danger"
        busy={deleting}
        onConfirm={confirmDelete}
        testIdPrefix="group-delete-confirm"
      />

      <ConfirmActionDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingRemove(null);
            setRemoveError(null);
          }
        }}
        title="Remove member"
        description="They lose the access inherited through this group immediately. A direct or folder grant keeps applying."
        details={
          pendingRemove ? (
            <>
              <dl className="space-y-1.5">
                <DetailRow label="Member" value={pendingRemove.member.email} />
                <DetailRow label="Group" value={pendingRemove.group.name} />
                <DetailRow label="Added" value={new Date(pendingRemove.member.added_at).toLocaleString()} />
              </dl>
              {removeError ? (
                <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]" data-testid="group-remove-member-error">
                  {removeError}
                </p>
              ) : null}
            </>
          ) : null
        }
        confirmLabel="Remove member"
        busyLabel="Removing…"
        tone="danger"
        busy={removing}
        onConfirm={confirmRemoveMember}
        testIdPrefix="group-member-remove-confirm"
      />
    </div>
  );
}

/** Keep only the entries whose key is in `liveIds` (state for groups that still exist). */
function keepKeys<T>(record: Record<string, T>, liveIds: Set<string>): Record<string, T> {
  let changed = false;
  const kept: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (liveIds.has(key)) kept[key] = value;
    else changed = true;
  }
  return changed ? kept : record;
}
