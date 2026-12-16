/**
 * Getting started guide steps as URL names. Kept apart from the lazily loaded guide so the
 * gallery can read and write `?step=` without pulling the guide's chunk in eagerly.
 */
/** URL names for the guide's steps, in order (`/?guide=1&step=review`). */
export const GUIDE_STEP_IDS = ['connect', 'publish', 'review', 'invite'] as const;

export function guideStepFromParam(raw: string | null): number | null {
  const index = (GUIDE_STEP_IDS as readonly string[]).indexOf(raw ?? '');
  return index === -1 ? null : index;
}
