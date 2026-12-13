/**
 * Pure rules behind the viewer's live-reload and save acknowledgement paths.
 *
 * They are separated from the hooks so the race-prone decisions — "may this live update paint
 * over the current view?", "did the server really commit my parent version?", "did the server
 * merge more than my one write?" — are contract-tested without a browser or a clock.
 */

/** Why a live reload must wait rather than replace what is on screen. */
export interface LiveReloadState {
  editing: boolean;
  hasUnsavedChanges: boolean;
  saveState: 'idle' | 'saving' | 'saved';
  isHistoricalVersion: boolean;
  isBoard: boolean;
  boardDirty: boolean;
  boardInFlight: boolean;
}

/**
 * True when a live update must not be applied: a local draft or save is in flight, the viewer is
 * pinned to a historical version, or a board still has to persist its own cards. The update stays
 * on the live badge until the blocking condition clears.
 */
export function shouldDeferLiveReload(state: LiveReloadState): boolean {
  if (state.editing || state.hasUnsavedChanges || state.saveState === 'saving') return true;
  if (state.isHistoricalVersion) return true;
  return state.isBoard && (state.boardDirty || state.boardInFlight);
}

/**
 * Whether a save response acknowledged the exact parent it was submitted against. A no-op write
 * that re-reports the same version is a valid acknowledgement; anything else must be exactly the
 * next version. A skipped or foreign version leaves the draft untouched for the user to resolve.
 */
export function isSaveAcknowledged(
  result: { no_op?: boolean; version: number },
  parentVersion: number,
): boolean {
  if (!Number.isInteger(result.version)) return false;
  const unchanged = result.no_op === true && result.version === parentVersion;
  return unchanged || result.version === parentVersion + 1;
}

/** A board save that advanced by more than one version was three-way merged by the server. */
export function boardSaveWasMerged(committedVersion: number, parentVersion: number): boolean {
  return committedVersion > parentVersion + 1;
}

/**
 * Live badge after a save acknowledgement: the newest version at or below the saved one is no
 * longer new, but a writer that landed while the acknowledgement was in flight stays visible.
 */
export function liveVersionAfterSave(
  currentVersion: number,
  pendingVersion: number | null,
  savedVersion: number,
): number | null {
  const newest = Math.max(currentVersion, pendingVersion ?? 0);
  return newest > savedVersion ? newest : null;
}
