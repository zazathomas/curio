import { Check, GitPullRequest, X, type LucideIcon } from 'lucide-react';

export type StatusPillState = 'review' | 'merged' | 'declined';

const STATUS: Record<StatusPillState, { label: string; icon: LucideIcon; className: string }> = {
  review: { label: 'Review', icon: GitPullRequest, className: 'status' },
  merged: { label: 'Merged', icon: Check, className: 'status status-merged' },
  declined: { label: 'Declined', icon: X, className: 'status status-declined' },
};

export interface StatusPillProps {
  state: StatusPillState;
}

/** Small tinted status label for review items and proposal rows. */
export function StatusPill({ state }: StatusPillProps) {
  const { label, icon: Icon, className } = STATUS[state];
  return (
    <span className={className}>
      <Icon aria-hidden="true" />
      {label}
    </span>
  );
}
