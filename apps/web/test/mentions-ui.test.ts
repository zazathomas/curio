/**
 * M25 composer helpers (pure logic) — the `@` autocomplete token detector.
 *
 * Only the mention token immediately before the caret counts, so typing mid-sentence or a
 * plain email address in the body does not pop the popover.
 */

import { describe, expect, it } from 'vitest';
import { activeMentionToken } from '../src/components/CommentRail';

describe('comment composer mention token', () => {
  it('detects an @ token at the caret', () => {
    expect(activeMentionToken('ping @dan', 9)).toEqual({ start: 5, query: 'dan' });
    expect(activeMentionToken('@dan', 4)).toEqual({ start: 0, query: 'dan' });
    expect(activeMentionToken('hi (@sre', 8)).toEqual({ start: 4, query: 'sre' });
  });

  it('ignores addresses, finished words, and carets that moved away', () => {
    expect(activeMentionToken('mail me at dana@example.com', 27)).toBeNull();
    expect(activeMentionToken('ping @dana ', 11)).toBeNull();
    expect(activeMentionToken('ping @dana and more', 10)).toEqual({ start: 5, query: 'dana' });
    expect(activeMentionToken('ping @dana and more', 18)).toBeNull();
  });

  it('treats an empty token as a fresh picker', () => {
    expect(activeMentionToken('thanks @', 8)).toEqual({ start: 7, query: '' });
  });
});
