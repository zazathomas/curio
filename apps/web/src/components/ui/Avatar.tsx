/** Deterministic pastel tone pairs for Avatar (background / ink). */
const AVATAR_TONES = [
  { background: '#c8e8ee', color: '#234a58' },
  { background: '#f8cebd', color: '#692e16' },
  { background: '#d6d6f3', color: '#453a74' },
  { background: '#d4ecbd', color: '#335527' },
  { background: '#f2dca1', color: '#503506' },
] as const;

export interface AvatarTone {
  background: string;
  color: string;
}

/**
 * Stable tone for a person: the same email (or name) always gets the same pastel pair,
 * independent of list order, so avatars never flicker between renders.
 */
export function avatarTone(seed: string): AvatarTone {
  let hash = 0;
  const value = seed.trim().toLowerCase();
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}

/** First letters of the first two words, or the first two characters of a single handle. */
export function avatarInitials(name: string, email?: string | null): string {
  const source = name.trim() || (email ?? '').split('@')[0]?.trim() || '';
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}`.toUpperCase();
  }
  return (words[0]?.slice(0, 2) || '?').toUpperCase();
}

export interface AvatarProps {
  name: string;
  email?: string | null | undefined;
  /** Diameter in pixels (31 by default). */
  size?: number;
  /** Optional hover tooltip override; defaults to `name`. */
  title?: string;
}

/**
 * Decorative initials avatar. The visible label comes from the surrounding row, so the
 * circle itself is `aria-hidden` and only exposes its title on hover.
 */
export function Avatar({ name, email, size = 31, title }: AvatarProps) {
  const tone = avatarTone(email?.trim() || name);
  return (
    <span
      className="curio-avatar"
      aria-hidden="true"
      title={title ?? name}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.355)),
        background: tone.background,
        color: tone.color,
      }}
    >
      {avatarInitials(name, email)}
    </span>
  );
}
