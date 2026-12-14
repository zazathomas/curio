import { useEffect, useMemo, useRef, useState } from 'react';
import { CurioSelect } from './CurioSelect';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  ChevronDown,
  ChevronRight,
  CornerLeftUp,
  Folder,
  FolderOpen,
  FolderPlus,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Trash2,
} from 'lucide-react';
import type { FolderView } from '../lib/api';

export const ARTIFACT_DRAG_MIME = 'application/x-curio-artifact';
export const FOLDER_DRAG_MIME = 'application/x-curio-folder';

/** Minimal, pragmatic shape check: something@something.tld. The API remains the authority. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type ActiveDrag =
  | { kind: 'artifact'; slug: string; title: string }
  | { kind: 'folder'; id: string; name: string }
  | null;

interface FolderTreeNode {
  folder: FolderView;
  children: FolderTreeNode[];
}

/** Build a sorted hierarchical tree from the flat `parent_id` folder list. */
function buildFolderTree(folders: FolderView[]): FolderTreeNode[] {
  const byId = new Map<string, FolderTreeNode>();
  for (const folder of folders) {
    byId.set(folder.id, { folder, children: [] });
  }
  const roots: FolderTreeNode[] = [];
  for (const folder of folders) {
    const node = byId.get(folder.id)!;
    const parent = folder.parent_id ? byId.get(folder.parent_id) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (nodes: FolderTreeNode[]): void => {
    nodes.sort((a, b) => a.folder.name.localeCompare(b.folder.name, undefined, { sensitivity: 'base' }));
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(roots);
  return roots;
}

/** True when `candidateId` is `ancestorId` itself or nested inside it. */
function isSameOrDescendant(folders: FolderView[], ancestorId: string, candidateId: string): boolean {
  if (ancestorId === candidateId) return true;
  const parentById = new Map<string, string | null>(folders.map((folder) => [folder.id, folder.parent_id]));
  let cursor: string | null = parentById.get(candidateId) ?? null;
  let guard = 0;
  while (cursor && guard < 64) {
    if (cursor === ancestorId) return true;
    cursor = parentById.get(cursor) ?? null;
    guard += 1;
  }
  return false;
}

/** Render only in the open submenu. Walking the tree once also disambiguates
 * duplicate names and excludes the moved folder's whole subtree. */
function FolderMoveOptions({ tree, source, move }: {
  tree: FolderTreeNode[];
  source: FolderView;
  move: (targetId: string) => void;
}) {
  const options: React.ReactElement[] = [];
  const visit = (nodes: FolderTreeNode[], prefix: string) => {
    for (const { folder, children } of nodes) {
      if (folder.id === source.id) continue;
      const path = prefix + folder.name;
      if (folder.role === 'owner' && folder.id !== source.parent_id) {
        options.push(
          <DropdownMenu.Item key={folder.id} onSelect={() => move(folder.id)}
            className="flex cursor-pointer items-center px-2 py-1.5 data-[highlighted]:bg-[var(--color-surface-hover)]">
            <span className="break-words [overflow-wrap:anywhere]">{path}</span>
          </DropdownMenu.Item>,
        );
      }
      visit(children, path + ' / ');
    }
  };
  visit(tree, '');
  return options.length ? <>{options}</> : <DropdownMenu.Item disabled>No other folders</DropdownMenu.Item>;
}

/** Read drag payload from DataTransfer, falling back to `activeDrag` when needed. */
function readDropPayload(
  dataTransfer: DataTransfer,
  activeDrag: ActiveDrag,
): { kind: 'artifact'; slug: string } | { kind: 'folder'; id: string } | null {
  const artifactSlug = dataTransfer.getData(ARTIFACT_DRAG_MIME);
  if (artifactSlug) return { kind: 'artifact', slug: artifactSlug };
  const folderId = dataTransfer.getData(FOLDER_DRAG_MIME);
  if (folderId) return { kind: 'folder', id: folderId };
  const plain = dataTransfer.getData('text/plain');
  if (plain.startsWith('artifact:')) return { kind: 'artifact', slug: plain.slice('artifact:'.length) };
  if (plain.startsWith('folder:')) return { kind: 'folder', id: plain.slice('folder:'.length) };
  if (activeDrag?.kind === 'artifact') return { kind: 'artifact', slug: activeDrag.slug };
  if (activeDrag?.kind === 'folder') return { kind: 'folder', id: activeDrag.id };
  return null;
}

export interface FolderTreeProps {
  folders: FolderView[];
  selectedFolder: string | null;
  onOpenFolder: (id: string | null) => void;
  newFolderName: string;
  onNewFolderName: (name: string) => void;
  onCreateFolder: (parentId?: string | null, explicitName?: string) => Promise<void> | void;
  selected: FolderView | null;
  grantEmail: string;
  onGrantEmail: (email: string) => void;
  grantRole: string;
  onGrantRole: (role: string) => void;
  onGrantFolder: () => void;
  onRevokeFolderGrant?: (folderId: string, principal: string) => Promise<void> | void;
  onRenameFolder: (folderId: string, name: string) => Promise<void> | void;
  onDeleteFolder: (folderId: string) => Promise<void> | void;
  activeDrag: ActiveDrag;
  onDragChange: (drag: ActiveDrag) => void;
  onDropArtifact: (slug: string, folderId: string | null) => Promise<void> | void;
  onDropFolder: (folderId: string, parentId: string | null) => Promise<void> | void;
}

/**
 * Vertical directory-style folder tree with HTML5 drag & drop (WEB-1, AC-7).
 *
 * Supports:
 * - Dragging any owned artifact card/row onto a folder to file it, or onto
 *   "All my artifacts" to unfile it back to root.
 * - Dragging any owned folder onto another folder to nest it, or onto
 *   "All my artifacts" to promote it to root.
 * - Expanding/collapsing nested directories and creating subfolders inline.
 */
export function FolderTree({
  folders,
  selectedFolder,
  onOpenFolder,
  newFolderName,
  onNewFolderName,
  onCreateFolder,
  selected,
  grantEmail,
  onGrantEmail,
  grantRole,
  onGrantRole,
  onGrantFolder,
  onRevokeFolderGrant,
  onRenameFolder,
  onDeleteFolder,
  activeDrag,
  onDragChange,
  onDropArtifact,
  onDropFolder,
}: FolderTreeProps) {
  const tree = useMemo(() => buildFolderTree(folders), [folders]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [subfolderParentId, setSubfolderParentId] = useState<string | null>(null);
  const [subfolderDraft, setSubfolderDraft] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [pendingDelete, setPendingDelete] = useState<FolderView | null>(null);
  const [deleting, setDeleting] = useState(false);
  /* Inline validation. Each message is tied to one input value or to the selected folder, so
     it clears the moment that input changes or the selection moves elsewhere. */
  const [createError, setCreateError] = useState<string | null>(null);
  const [subfolderError, setSubfolderError] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);
  const createInputRef = useRef<HTMLInputElement | null>(null);
  const subfolderInputRef = useRef<HTMLInputElement | null>(null);
  const grantInputRef = useRef<HTMLInputElement | null>(null);
  const suppressMenuCloseFocusRef = useRef(false);

  useEffect(() => {
    setCreateError(null);
    setSubfolderError(null);
    setGrantError(null);
  }, [selectedFolder]);

  const submitCreate = (): void => {
    if (!newFolderName.trim()) {
      setCreateError('Enter a folder name.');
      createInputRef.current?.focus();
      return;
    }
    setCreateError(null);
    void onCreateFolder(null);
  };

  const submitGrant = (): void => {
    const email = grantEmail.trim();
    if (!email) {
      setGrantError('Enter an email address.');
      grantInputRef.current?.focus();
      return;
    }
    if (!EMAIL_PATTERN.test(email)) {
      setGrantError('Enter a valid email address.');
      grantInputRef.current?.focus();
      return;
    }
    setGrantError(null);
    onGrantFolder();
  };

  const toggleExpanded = (folderId: string): void => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const canDropOn = (targetFolderId: string | null): boolean => {
    if (!activeDrag) return true;
    if (activeDrag.kind === 'artifact') return true;
    if (targetFolderId === null) {
      const dragged = folders.find((folder) => folder.id === activeDrag.id);
      return Boolean(dragged && dragged.parent_id !== null);
    }
    return !isSameOrDescendant(folders, activeDrag.id, targetFolderId);
  };

  const handleDragOver = (event: React.DragEvent, targetKey: string, targetFolderId: string | null): void => {
    if (!canDropOn(targetFolderId)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTargetId !== targetKey) setDropTargetId(targetKey);
  };

  const handleDragLeave = (event: React.DragEvent, targetKey: string): void => {
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    if (dropTargetId === targetKey) setDropTargetId(null);
  };

  const handleDrop = (event: React.DragEvent, targetFolderId: string | null): void => {
    event.preventDefault();
    setDropTargetId(null);
    const payload = readDropPayload(event.dataTransfer, activeDrag);
    onDragChange(null);
    if (!payload) return;
    if (payload.kind === 'artifact') {
      void onDropArtifact(payload.slug, targetFolderId);
      return;
    }
    if (targetFolderId !== null && isSameOrDescendant(folders, payload.id, targetFolderId)) {
      return;
    }
    if (targetFolderId !== null) {
      setCollapsed((current) => {
        if (!current.has(targetFolderId)) return current;
        const next = new Set(current);
        next.delete(targetFolderId);
        return next;
      });
    }
    void onDropFolder(payload.id, targetFolderId);
  };

  const submitSubfolder = async (parentId: string): Promise<void> => {
    const name = subfolderDraft.trim();
    if (!name) {
      setSubfolderError('Enter a folder name.');
      subfolderInputRef.current?.focus();
      return;
    }
    setSubfolderError(null);
    await onCreateFolder(parentId, name);
    setSubfolderDraft('');
    setSubfolderParentId(null);
    setCollapsed((current) => {
      if (!current.has(parentId)) return current;
      const next = new Set(current);
      next.delete(parentId);
      return next;
    });
  };

  const submitRename = async (folderId: string): Promise<void> => {
    const name = renameDraft.trim();
    setRenamingId(null);
    setRenameDraft('');
    if (!name) return;
    await onRenameFolder(folderId, name);
  };

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      await onDeleteFolder(pendingDelete.id);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const renderNode = (node: FolderTreeNode, depth: number): React.ReactElement => {
    const { folder, children } = node;
    const hasChildren = children.length > 0;
    const isExpanded = !collapsed.has(folder.id);
    const isSelected = selectedFolder === folder.id;
    const isDraggingThis = activeDrag?.kind === 'folder' && activeDrag.id === folder.id;
    const isDropActive = dropTargetId === folder.id;

    return (
      <li
        key={folder.id}
        role="treeitem"
        aria-selected={isSelected}
        {...(hasChildren ? { 'aria-expanded': isExpanded } : {})}
        className="select-none"
      >
        <div
          draggable={folder.role === 'owner'}
          onDragStart={(event) => {
            if (folder.role !== 'owner') {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
            event.dataTransfer.setData(FOLDER_DRAG_MIME, folder.id);
            event.dataTransfer.setData('text/plain', `folder:${folder.id}`);
            event.dataTransfer.effectAllowed = 'move';
            onDragChange({ kind: 'folder', id: folder.id, name: folder.name });
          }}
          onDragEnd={() => {
            setDropTargetId(null);
            onDragChange(null);
          }}
          onDragOver={(event) => handleDragOver(event, folder.id, folder.id)}
          onDragLeave={(event) => handleDragLeave(event, folder.id)}
          onDrop={(event) => handleDrop(event, folder.id)}
          data-testid={`folder-node-${folder.id}`}
          data-folder-id={folder.id}
          data-folder-name={folder.name}
          data-depth={depth}
          data-drop-active={isDropActive ? 'true' : 'false'}
          className={`group flex items-center gap-1 border border-l-2 px-1.5 py-1 text-sm transition-colors ${
            isDropActive
              ? 'border-[var(--color-accent)] border-l-[var(--color-accent)] bg-[var(--color-accent-soft)] text-[var(--color-ink)]'
              : isSelected
                ? 'border-transparent border-l-[var(--color-ink)] bg-[var(--color-surface-hover)] font-medium text-[var(--color-ink)]'
                : 'border-transparent border-l-transparent text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
          } ${isDraggingThis ? 'opacity-40' : ''} ${folder.role === 'owner' ? 'cursor-grab active:cursor-grabbing' : ''}`}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                toggleExpanded(folder.id);
              }}
              aria-label={isExpanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
              className="grid h-5 w-5 shrink-0 place-items-center text-[var(--color-muted)] hover:text-[var(--color-ink)]"
            >
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          ) : (
            <span className="h-5 w-5 shrink-0" aria-hidden="true" />
          )}

          {renamingId === folder.id ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitRename(folder.id);
              }}
              className="flex min-w-0 flex-1 items-center gap-1"
            >
              <input
                autoFocus
                value={renameDraft}
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={() => void submitRename(folder.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setRenamingId(null);
                    setRenameDraft('');
                  }
                }}
                aria-label={`Rename folder ${folder.name}`}
                data-testid={`rename-folder-input-${folder.id}`}
                className="min-w-0 flex-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-1.5 py-0.5 text-xs text-[var(--color-ink)]"
              />
            </form>
          ) : (
            <button
              type="button"
              onClick={() => onOpenFolder(folder.id)}
              onDoubleClick={() => {
                if (folder.role !== 'owner') return;
                setRenamingId(folder.id);
                setRenameDraft(folder.name);
              }}
              aria-pressed={isSelected}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {isSelected || (hasChildren && isExpanded) ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--color-muted)]" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">{folder.name}</span>
            </button>
          )}

          <span
            className="shrink-0 font-mono text-[11px] text-[var(--color-muted)]"
            title={`${folder.artifact_count} artifact(s) · ${folder.role}`}
          >
            {folder.artifact_count}
          </span>

          {folder.role === 'owner' ? (
            <>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setSubfolderParentId((current) => (current === folder.id ? null : folder.id));
                  setSubfolderDraft('');
                  setSubfolderError(null);
                }}
                aria-label={`New subfolder in ${folder.name}`}
                title={`New subfolder in ${folder.name}`}
                data-touch-target
                className="folder-add-child grid min-h-[44px] min-w-[44px] shrink-0 place-items-center text-[var(--color-muted)] opacity-100 transition-opacity hover:text-[var(--color-ink)] focus:opacity-100 group-hover:opacity-100 sm:h-5 sm:w-5 sm:min-h-0 sm:min-w-0 sm:opacity-0"
              >
                <FolderPlus className="h-3 w-3" aria-hidden="true" />
              </button>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger
                  onClick={(event) => event.stopPropagation()}
                  aria-label={`Actions for folder ${folder.name}`}
                  data-testid={`folder-actions-${folder.id}`}
                  data-touch-target
                  className="grid min-h-[44px] min-w-[44px] shrink-0 place-items-center text-[var(--color-muted)] opacity-100 transition-opacity hover:text-[var(--color-ink)] focus:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 sm:h-5 sm:w-5 sm:min-h-0 sm:min-w-0 sm:opacity-0"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    sideOffset={4}
                    onCloseAutoFocus={(event) => {
                      if (suppressMenuCloseFocusRef.current || renamingId !== null || subfolderParentId !== null) {
                        event.preventDefault();
                        suppressMenuCloseFocusRef.current = false;
                      }
                    }}
                    className="curio-overlay-shadow z-50 min-w-44 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-xs"
                  >
                    <DropdownMenu.Item
                      onSelect={() => {
                        suppressMenuCloseFocusRef.current = true;
                        setSubfolderParentId(folder.id);
                        setSubfolderDraft('');
                        setSubfolderError(null);
                      }}
                      className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                    >
                      <FolderPlus className="h-3.5 w-3.5 text-[var(--color-muted)]" aria-hidden="true" />
                      <span>New subfolder</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      onSelect={() => {
                        suppressMenuCloseFocusRef.current = true;
                        setRenamingId(folder.id);
                        setRenameDraft(folder.name);
                      }}
                      className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                    >
                      <Pencil className="h-3.5 w-3.5 text-[var(--color-muted)]" aria-hidden="true" />
                      <span>Rename</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Sub>
                      <DropdownMenu.SubTrigger className="flex cursor-pointer items-center justify-between px-2 py-1.5 data-[state=open]:bg-[var(--color-surface-hover)]">
                        Move folder to… <ChevronRight className="h-4 w-4" aria-hidden="true" />
                      </DropdownMenu.SubTrigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.SubContent className="curio-overlay-shadow z-[60] max-h-72 min-w-40 max-w-64 overflow-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-1 text-sm">
                          <FolderMoveOptions tree={tree} source={folder} move={(target) => void onDropFolder(folder.id, target)} />
                        </DropdownMenu.SubContent>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Sub>
                    {folder.parent_id !== null ? (
                      <DropdownMenu.Item
                        onSelect={() => void onDropFolder(folder.id, null)}
                        className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[var(--color-ink)] outline-none data-[highlighted]:bg-[var(--color-surface-hover)]"
                      >
                        <CornerLeftUp className="h-3.5 w-3.5 text-[var(--color-muted)]" aria-hidden="true" />
                        <span>Move to root</span>
                      </DropdownMenu.Item>
                    ) : null}
                    <DropdownMenu.Separator className="my-1 h-px bg-[var(--color-line)]" />
                    <DropdownMenu.Item
                      onSelect={() => setPendingDelete(folder)}
                      data-testid={`delete-folder-action-${folder.id}`}
                      className="flex cursor-pointer items-center gap-2 px-2 py-1.5 text-[var(--color-danger)] outline-none data-[highlighted]:bg-[var(--color-danger-soft)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Delete folder</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
              <GripVertical
                className="h-3 w-3 shrink-0 text-[var(--color-faint)] opacity-0 transition-opacity group-hover:opacity-100"
                aria-hidden="true"
              />
            </>
          ) : null}
        </div>

        {subfolderParentId === folder.id ? (
          <div className="ml-5 mt-1 border-l border-[var(--color-line)] pl-2">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitSubfolder(folder.id);
              }}
              className="flex items-center gap-1"
            >
              <input
                ref={subfolderInputRef}
                autoFocus
                value={subfolderDraft}
                onChange={(event) => {
                  setSubfolderDraft(event.target.value);
                  setSubfolderError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setSubfolderParentId(null);
                    setSubfolderDraft('');
                    setSubfolderError(null);
                  }
                }}
                aria-label={`Subfolder name inside ${folder.name}`}
                aria-invalid={Boolean(subfolderError)}
                aria-describedby={subfolderError ? 'subfolder-name-error' : undefined}
                placeholder="Subfolder name"
                className={`min-w-0 flex-1 border bg-[var(--color-surface)] px-2 py-1 text-xs ${
                  subfolderError ? 'border-[var(--color-danger)]' : 'border-[var(--color-line)]'
                }`}
              />
              <button
                type="submit"
                className="border border-[var(--color-line)] px-2 py-1 text-xs hover:bg-[var(--color-surface-hover)]"
              >
                Add
              </button>
            </form>
            {subfolderError ? (
              <p id="subfolder-name-error" role="alert" className="mt-1 text-xs text-[var(--color-danger)]">
                {subfolderError}
              </p>
            ) : null}
          </div>
        ) : null}

        {hasChildren && isExpanded ? (
          <ul
            role="group"
            className="ml-3 mt-0.5 space-y-0.5 border-l border-[var(--color-line)] pl-2"
          >
            {children.map((child) => renderNode(child, depth + 1))}
          </ul>
        ) : null}
      </li>
    );
  };

  const rootDropActive = dropTargetId === '__root__';

  return (
    <aside className="min-w-0 space-y-3" aria-label="Folders" data-testid="folder-tree-panel">
      <div className="flex items-center justify-between">
        <h2 className="text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Folders</h2>
        <span className="font-mono text-[10px] text-[var(--color-faint)]">{folders.length}</span>
      </div>

      <ul role="tree" aria-label="Folder directory" className="space-y-0.5 text-sm" data-testid="folder-tree">
        <li role="treeitem" aria-selected={selectedFolder === null}>
          <div
            onDragOver={(event) => handleDragOver(event, '__root__', null)}
            onDragLeave={(event) => handleDragLeave(event, '__root__')}
            onDrop={(event) => handleDrop(event, null)}
            data-testid="folder-root-drop"
            data-folder-id="root"
            data-drop-active={rootDropActive ? 'true' : 'false'}
            className={`border border-l-2 transition-colors ${
              rootDropActive
                ? 'border-[var(--color-accent)] border-l-[var(--color-accent)] bg-[var(--color-accent-soft)]'
                : selectedFolder === null
                  ? 'border-transparent border-l-[var(--color-ink)] bg-[var(--color-surface-hover)] font-medium text-[var(--color-ink)]'
                  : 'border-transparent border-l-transparent hover:bg-[var(--color-surface-hover)]'
            }`}
          >
            <button
              type="button"
              onClick={() => onOpenFolder(null)}
              aria-pressed={selectedFolder === null}
              className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-sm"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink)]" aria-hidden="true" />
              <span className="truncate">All my artifacts</span>
            </button>
          </div>
        </li>

        {tree.map((node) => renderNode(node, 0))}
      </ul>

      <p className="font-mono text-[10px] text-[var(--color-faint)]">
        Drag to organize or use the actions menu to move items.
      </p>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          submitCreate();
        }}
        className="space-y-1 border-t border-[var(--color-line)] pt-2"
      >
        <label className="sr-only" htmlFor="new-folder-name">
          New folder name
        </label>
        <input
          ref={createInputRef}
          id="new-folder-name"
          value={newFolderName}
          onChange={(event) => {
            onNewFolderName(event.target.value);
            setCreateError(null);
          }}
          aria-invalid={Boolean(createError)}
          aria-describedby={createError ? 'new-folder-error' : undefined}
          placeholder="New folder name"
          className={`w-full border px-2 py-1.5 text-sm ${
            createError ? 'border-[var(--color-danger)]' : 'border-[var(--color-line)]'
          }`}
        />
        {createError ? (
          <p id="new-folder-error" role="alert" className="text-xs text-[var(--color-danger)]">
            {createError}
          </p>
        ) : null}
        <button
          type="submit"
          className="w-full border border-[var(--color-line)] px-2 py-1.5 text-sm hover:bg-[var(--color-surface-hover)]"
        >
          Create folder
        </button>
      </form>

      {selected && selected.role === 'owner' ? (
        <div className="space-y-1 border-t border-[var(--color-line)] pt-2 text-sm">
          <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--color-muted)]">Share this folder</p>
          {/* Custom inline validation replaces the browser's bubble so the message sits in the
              layout and is announced via role="alert". */}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submitGrant();
            }}
            className="space-y-1"
            noValidate
          >
            <label className="sr-only" htmlFor="folder-grant-email">
              Email address
            </label>
            <input
              ref={grantInputRef}
              id="folder-grant-email"
              type="email"
              value={grantEmail}
              onChange={(event) => {
                onGrantEmail(event.target.value);
                setGrantError(null);
              }}
              aria-invalid={Boolean(grantError)}
              aria-describedby={grantError ? 'folder-grant-error' : undefined}
              placeholder="teammate@example.com"
              className={`w-full border px-2 py-1.5 ${
                grantError ? 'border-[var(--color-danger)]' : 'border-[var(--color-line)]'
              }`}
            />
            {grantError ? (
              <p id="folder-grant-error" role="alert" className="text-xs text-[var(--color-danger)]">
                {grantError}
              </p>
            ) : null}
            <label className="sr-only" htmlFor="folder-grant-role">
              Role
            </label>
            <CurioSelect
              id="folder-grant-role"
              aria-label="Role"
              value={grantRole}
              onChange={(val) => onGrantRole(val)}
              options={[
                { value: 'viewer', label: 'viewer' },
                { value: 'contributor', label: 'contributor' },
                { value: 'editor', label: 'editor' },
                { value: 'co_owner', label: 'co-owner' },
              ]}
              className="w-full"
            />
            <button
              type="submit"
              className="w-full border border-[var(--color-line)] px-2 py-1.5 hover:bg-[var(--color-surface-hover)]"
            >
              Grant access
            </button>
          </form>
          {selected.grants && selected.grants.length > 0 ? (
            <ul className="space-y-1 pt-1 text-xs text-[var(--color-muted)]">
              {selected.grants.map((grant) => (
                <li key={grant.id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">
                    {grant.principal} · {grant.role}
                  </span>
                  {onRevokeFolderGrant ? (
                    <button
                      type="button"
                      onClick={() => void onRevokeFolderGrant(selected.id, grant.principal)}
                      className="shrink-0 text-[11px] text-[var(--color-danger)] underline"
                    >
                      Revoke
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          <button
            type="button"
            onClick={() => setPendingDelete(selected)}
            className="w-full border border-[var(--color-danger)] px-2 py-1.5 text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]"
          >
            Delete folder
          </button>
        </div>
      ) : null}

      <Dialog.Root
        open={pendingDelete !== null}
        onOpenChange={(next) => {
          if (!next && !deleting) setPendingDelete(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
          <Dialog.Content
            data-testid="delete-folder-dialog"
            className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-ink)] outline-none"
          >
            <Dialog.Title className="font-mono text-base font-medium text-[var(--color-ink)]">
              Delete folder
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-[var(--color-muted)]">
              Delete folder <span className="font-medium text-[var(--color-ink)]">&ldquo;{pendingDelete?.name}&rdquo;</span>? Any artifacts inside will be moved back to your library — nothing will be deleted.
            </Dialog.Description>
            <div className="mt-5 flex items-center justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={deleting}
                  data-testid="delete-folder-cancel"
                  className="border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-1.5 text-sm text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void confirmDelete()}
                data-testid="delete-folder-confirm"
                className="border border-[var(--color-danger)] bg-[var(--color-danger)] px-3 py-1.5 text-sm font-medium text-[var(--color-danger-ink)] hover:opacity-90 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Delete folder'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </aside>
  );
}
