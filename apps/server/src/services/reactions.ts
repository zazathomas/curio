/**
 * Comment reaction aggregation (M25).
 *
 * Shared by the artifact read path (`include_comments`) and the comment service so a browser
 * never has to merge two shapes for the same chip row.
 */

export interface ReactionView {
  emoji: string;
  count: number;
  /** True when the calling user reacted with this emoji. */
  mine: boolean;
}

/** Aggregate raw reaction rows into one chip per emoji, most-reacted first. */
export function aggregateReactions(
  reactions: { commentId: string; userId: string; emoji: string }[],
  viewerId: string | null,
): ReactionView[] {
  const counts = new Map<string, { count: number; mine: boolean }>();
  for (const reaction of reactions) {
    const current = counts.get(reaction.emoji) ?? { count: 0, mine: false };
    current.count += 1;
    if (viewerId && reaction.userId === viewerId) current.mine = true;
    counts.set(reaction.emoji, current);
  }
  return [...counts.entries()]
    .map(([emoji, value]) => ({ emoji, count: value.count, mine: value.mine }))
    .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
}
