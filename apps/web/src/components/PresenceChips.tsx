import type { Peer } from '../lib/collab';
import { followBannerLabel, monogram } from '../lib/follow';

/**
 * Collaborator presence chips and the follow-mode banner (M26).
 *
 * Chips are sharp `0px` monograms with an accessible label naming the peer; clicking one
 * follows that peer. The banner is an inverted monochrome strip that says exactly how to
 * stop. Both live in the editor header, so they never appear for anonymous public viewers
 * (those sessions have no collab room at all — ED-2).
 */
export function CollaboratorChips({
  peers,
  followingId,
  onFollow,
}: {
  peers: Peer[];
  followingId: number | null;
  onFollow: (clientId: number) => void;
}) {
  if (peers.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-center gap-1" data-testid="collaborator-chips" aria-label="Collaborators">
      {peers.map((peer) => {
        const active = peer.clientId === followingId;
        return (
          <li key={peer.clientId}>
            <button
              type="button"
              onClick={() => onFollow(peer.clientId)}
              aria-pressed={active}
              aria-label={`${active ? 'Stop following' : 'Follow'} ${peer.name}`}
              title={`${peer.name}${active ? ' — following' : ''}`}
              data-testid={`collaborator-chip-${peer.name}`}
              data-touch-target
              className={`grid h-7 w-7 place-items-center border font-mono text-[10px] font-medium tracking-[0.04em] ${
                active
                  ? 'border-[var(--color-ink)] bg-[var(--color-ink)] text-[var(--color-ink-inverted)]'
                  : 'border-[var(--color-line-strong)] bg-[var(--color-surface-weak)] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]'
              }`}
              style={active ? undefined : { color: peer.color }}
            >
              {monogram(peer.name)}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Inverted follow banner: `FOLLOWING <NAME> · STOP (ESC)`. */
export function FollowBanner({
  peerName,
  onStop,
  view = null,
}: {
  peerName: string;
  onStop: () => void;
  /** Last view published by the followed peer (exposed for diagnostics/tests). */
  view?: Record<string, unknown> | null;
}) {
  return (
    <div
      className="flex flex-wrap items-center gap-2 border border-[var(--color-ink)] bg-[var(--color-ink)] px-2 py-1 text-[var(--color-ink-inverted)]"
      role="status"
      aria-live="polite"
      data-testid="follow-banner"
      data-follow-view={view ? JSON.stringify(view) : ''}
    >
      <span className="font-mono text-[11px] tracking-[0.08em]">{followBannerLabel(peerName)}</span>
      <button
        type="button"
        onClick={onStop}
        className="border border-[var(--color-ink-inverted)] px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em]"
        data-testid="follow-stop"
        data-touch-target
      >
        Stop
      </button>
    </div>
  );
}
