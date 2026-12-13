import { useState, type Dispatch, type SetStateAction } from 'react';

/**
 * Local editor state: the draft, the open source surfaces, the save status, and the dialogs
 * that guard unsaved work.
 *
 * It is deliberately state-only. The controller that fetches source, saves versions, and
 * autosaves boards lives in `useArtifactEditorActions`; keeping the state separate lets the
 * descriptor loader read a draft without depending on the save paths (and vice versa).
 */
export interface EditorSession {
  editing: boolean;
  setEditingState: Dispatch<SetStateAction<boolean>>;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  saveState: 'idle' | 'saving' | 'saved';
  setSaveState: Dispatch<SetStateAction<'idle' | 'saving' | 'saved'>>;
  conflict: string | null;
  setConflict: Dispatch<SetStateAction<string | null>>;
  rawOpen: boolean;
  setRawOpen: Dispatch<SetStateAction<boolean>>;
  unsavedDialogOpen: boolean;
  setUnsavedDialogOpen: Dispatch<SetStateAction<boolean>>;
  snapshotState: 'idle' | 'saving';
  setSnapshotState: Dispatch<SetStateAction<'idle' | 'saving'>>;
  tagDraft: string;
  setTagDraft: Dispatch<SetStateAction<string>>;
}

export function useEditorSession(): EditorSession {
  const [editing, setEditingState] = useState(false);
  const [draft, setDraft] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [conflict, setConflict] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const [unsavedDialogOpen, setUnsavedDialogOpen] = useState(false);
  const [snapshotState, setSnapshotState] = useState<'idle' | 'saving'>('idle');
  const [tagDraft, setTagDraft] = useState('');
  return {
    editing,
    setEditingState,
    draft,
    setDraft,
    saveState,
    setSaveState,
    conflict,
    setConflict,
    rawOpen,
    setRawOpen,
    unsavedDialogOpen,
    setUnsavedDialogOpen,
    snapshotState,
    setSnapshotState,
    tagDraft,
    setTagDraft,
  };
}
