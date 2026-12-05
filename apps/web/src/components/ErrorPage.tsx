import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

export type ErrorCategory = 404 | 403 | 401 | 429 | 500;

export type ErrorVariantId =
  | 'not-all-who-wander'
  | 'no-place-like-this'
  | 'early-bird'
  | 'home-is-where'
  | 'every-road'
  | 'great-power'
  | 'curiosity'
  | 'miss-every-shot'
  | 'rome-wasnt-built'
  | 'knock-knock'
  | 'slow-and-steady'
  | 'good-things-wait'
  | 'murphys-law'
  | 'best-laid-plans'
  | 'try-try-again';

export interface ErrorVariant {
  id: ErrorVariantId;
  code: 'ERR_404' | 'ERR_403' | 'ERR_401' | 'ERR_429' | 'ERR_500';
  headline: string;
  subtext: string;
  primaryLabel: string;
}

export interface ErrorPageProps {
  status: ErrorCategory;
  authenticated?: boolean;
  detail?: string;
  onRetry?: () => void;
  /**
   * Whether a 403 explains the missing-vs-forbidden ambiguity (AC-8). On by default for
   * artifact routes; turn it off where the 403 concerns a page or role, not an artifact.
   */
  showArtifactHint?: boolean;
}

const VARIANTS_BY_CATEGORY: Record<ErrorCategory, readonly ErrorVariant[]> = {
  404: [
    {
      id: 'not-all-who-wander',
      code: 'ERR_404',
      headline: 'Not all who wander are lost...',
      subtext: "( You definitely are though. This page doesn't exist. )",
      primaryLabel: '← Back to library',
    },
    {
      id: 'no-place-like-this',
      code: 'ERR_404',
      headline: "There's no place like home.",
      subtext: "( There's also no place like this URL — it doesn't exist. )",
      primaryLabel: '← Go home',
    },
    {
      id: 'early-bird',
      code: 'ERR_404',
      headline: 'The early bird gets the worm.',
      subtext: "( You're not even on the right branch — or the right URL. )",
      primaryLabel: '← Back to library',
    },
    {
      id: 'home-is-where',
      code: 'ERR_404',
      headline: 'Home is where the heart is.',
      subtext: "( This page doesn't have one. 404, not found. )",
      primaryLabel: '← Back to library',
    },
    {
      id: 'every-road',
      code: 'ERR_404',
      headline: 'Every road leads somewhere.',
      subtext: '( Except this one — it just stops. Dead end, dead link. )',
      primaryLabel: '← Back to library',
    },
  ],
  403: [
    {
      id: 'great-power',
      code: 'ERR_403',
      headline: 'With great power comes great responsibility.',
      subtext: '( You have neither. Access denied. )',
      primaryLabel: '← Back to library',
    },
    {
      id: 'curiosity',
      code: 'ERR_403',
      headline: 'Curiosity never killed the cat.',
      subtext: '( But it did get you a 403. )',
      primaryLabel: '← Back to library',
    },
    {
      id: 'miss-every-shot',
      code: 'ERR_403',
      headline: "You miss 100% of the shots you don't take.",
      subtext: '( This is one you were never allowed to take. )',
      primaryLabel: '← Back to library',
    },
    {
      id: 'rome-wasnt-built',
      code: 'ERR_403',
      headline: "Rome wasn't built in a day.",
      subtext: "( And you still aren't allowed in. )",
      primaryLabel: '← Back to library',
    },
  ],
  401: [
    {
      id: 'knock-knock',
      code: 'ERR_401',
      headline: 'Knock, and the door shall be opened.',
      subtext: '( Yeah... no. Not for you. Log in, maybe. )',
      primaryLabel: 'Sign in',
    },
  ],
  429: [
    {
      id: 'slow-and-steady',
      code: 'ERR_429',
      headline: 'Slow and steady wins the race.',
      subtext: '( Too many requests. Take a breather and try again. )',
      primaryLabel: 'Try again',
    },
    {
      id: 'good-things-wait',
      code: 'ERR_429',
      headline: 'Good things come to those who wait.',
      subtext: '( Rate limit hit. Give it a moment before retrying. )',
      primaryLabel: 'Try again',
    },
  ],
  500: [
    {
      id: 'murphys-law',
      code: 'ERR_500',
      headline: 'Anything that can go wrong, will.',
      subtext: '( It just did. Something broke on our end. )',
      primaryLabel: 'Try again',
    },
    {
      id: 'best-laid-plans',
      code: 'ERR_500',
      headline: 'The best-laid plans of mice and men...',
      subtext: '( ...rarely survive a 500. Try reloading. )',
      primaryLabel: 'Try again',
    },
    {
      id: 'try-try-again',
      code: 'ERR_500',
      headline: "If at first you don't succeed...",
      subtext: '( Try, try again. Our server tripped over itself. )',
      primaryLabel: 'Try again',
    },
  ],
};

const STORAGE_KEYS: Partial<Record<ErrorCategory, string>> = {
  404: 'curio:error-variant:404',
  403: 'curio:error-variant:403',
  429: 'curio:error-variant:429',
  500: 'curio:error-variant:500',
};

const memoryIndices: Partial<Record<ErrorCategory, number>> = {};

function getStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    const candidate =
      typeof globalThis !== 'undefined' && 'localStorage' in globalThis
        ? (globalThis as { localStorage?: Storage }).localStorage
        : undefined;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Ignore SecurityError when storage is unavailable.
  }
  return null;
}

function readVariantIndex(category: ErrorCategory): number {
  const key = STORAGE_KEYS[category];
  if (!key) return 0;
  const storage = getStorage();
  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw === null) return 0;
      const parsed = Number.parseInt(raw, 10);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
    } catch {
      // Fall back to in-memory counter when storage access throws.
    }
  }
  return memoryIndices[category] ?? 0;
}

function writeVariantIndex(category: ErrorCategory, nextIndex: number): void {
  const key = STORAGE_KEYS[category];
  if (!key) return;
  memoryIndices[category] = nextIndex;
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(key, String(nextIndex));
    } catch {
      // Ignore storage write errors (e.g. quota exceeded or restricted mode).
    }
  }
}

export function pickNextErrorVariant(category: ErrorCategory): ErrorVariant {
  const pool = VARIANTS_BY_CATEGORY[category];
  if (pool.length <= 1) return pool[0]!;
  const currentIndex = readVariantIndex(category) % pool.length;
  const variant = pool[currentIndex]!;
  writeVariantIndex(category, (currentIndex + 1) % pool.length);
  return variant;
}

export function resetErrorVariantRotation(): void {
  delete memoryIndices[404];
  delete memoryIndices[403];
  delete memoryIndices[401];
  const storage = getStorage();
  if (!storage) return;
  for (const key of Object.values(STORAGE_KEYS)) {
    if (!key) continue;
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage errors during reset.
    }
  }
}

function ErrorIllustration({ id }: { id: ErrorVariantId }) {
  switch (id) {
    case 'not-all-who-wander':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="24" y1="124" x2="256" y2="124" stroke="var(--color-line)" strokeWidth="1" />
          <line x1="140" y1="16" x2="140" y2="136" stroke="var(--color-line)" strokeWidth="1" strokeDasharray="3 4" />
          <polygon
            points="140,36 188,61 140,86 92,61"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
            strokeDasharray="5 4"
            fill="var(--color-surface)"
            fillOpacity="0.5"
          />
          <polyline points="96,76 140,99 184,76" stroke="var(--color-line)" strokeWidth="1.5" />
          <polyline points="96,90 140,113 184,90" stroke="var(--color-line)" strokeWidth="1.5" strokeOpacity="0.55" />
          <path
            d="M46 116 C 68 82, 92 108, 114 78 C 132 54, 168 96, 206 54"
            stroke="var(--color-ink-soft)"
            strokeWidth="1.5"
            strokeDasharray="4 4"
            strokeLinecap="round"
          />
          <circle cx="46" cy="116" r="3" fill="var(--color-faint)" />
          <circle cx="206" cy="54" r="10" fill="var(--color-accent)" fillOpacity="0.16" />
          <circle cx="206" cy="54" r="4" fill="var(--color-accent)" />
          <text x="218" y="57" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="9">
            ?,?
          </text>
        </svg>
      );

    case 'no-place-like-this':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="48" y1="128" x2="232" y2="128" stroke="var(--color-line)" strokeWidth="1" />
          <line x1="140" y1="24" x2="140" y2="128" stroke="var(--color-line-strong)" strokeWidth="2" />
          <rect x="135" y="122" width="10" height="6" fill="var(--color-line-strong)" />
          <polygon
            points="72,38 144,38 144,62 72,62 60,50"
            fill="var(--color-surface)"
            stroke="var(--color-ink)"
            strokeWidth="1.5"
          />
          <text
            x="104"
            y="54"
            textAnchor="middle"
            fill="var(--color-ink)"
            fontFamily="var(--font-mono)"
            fontSize="11"
            fontWeight="600"
          >
            /a/???
          </text>
          <polygon
            points="136,72 206,72 218,84 206,96 136,96"
            fill="var(--color-surface-weak)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
            strokeDasharray="4 3"
          />
          <text x="174" y="88" textAnchor="middle" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="10">
            null
          </text>
          <circle cx="140" cy="24" r="3.5" fill="var(--color-accent)" />
        </svg>
      );

    case 'early-bird':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="74" y1="126" x2="74" y2="26" stroke="var(--color-line-strong)" strokeWidth="1.75" />
          <circle cx="74" cy="112" r="4" fill="var(--color-surface)" stroke="var(--color-ink)" strokeWidth="1.5" />
          <circle cx="74" cy="76" r="4" fill="var(--color-surface)" stroke="var(--color-ink)" strokeWidth="1.5" />
          <circle cx="74" cy="38" r="4" fill="var(--color-ink)" />
          <path d="M74 76 C 102 76, 102 48, 134 48 L 166 48" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <circle cx="166" cy="48" r="4" fill="var(--color-surface)" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <path
            d="M74 112 C 110 112, 114 96, 152 96 L 198 96"
            stroke="var(--color-accent)"
            strokeWidth="1.75"
            strokeDasharray="4 4"
          />
          <circle cx="198" cy="96" r="9" fill="var(--color-accent)" fillOpacity="0.14" />
          <circle cx="198" cy="96" r="4" fill="var(--color-accent)" />
          <text x="198" y="122" textAnchor="middle" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="9">
            detached
          </text>
          <text x="74" y="18" textAnchor="middle" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="9">
            main
          </text>
        </svg>
      );

    case 'home-is-where':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="48" y1="128" x2="232" y2="128" stroke="var(--color-line)" strokeWidth="1" />
          <polygon
            points="140,26 196,68 84,68"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <rect
            x="96"
            y="68"
            width="88"
            height="60"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <polygon
            points="140,80 158,96 140,112 122,96"
            stroke="var(--color-accent)"
            strokeWidth="1.5"
            strokeDasharray="3 3"
            fill="none"
          />
          <line x1="88" y1="30" x2="192" y2="126" stroke="var(--color-ink-soft)" strokeWidth="1.5" />
        </svg>
      );

    case 'every-road':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <polygon
            points="54,104 78,92 102,104 78,116"
            fill="var(--color-surface)"
            stroke="var(--color-ink)"
            strokeWidth="1.5"
          />
          <polygon
            points="94,86 118,74 142,86 118,98"
            fill="var(--color-surface)"
            stroke="var(--color-ink-soft)"
            strokeWidth="1.5"
          />
          <polygon
            points="134,68 158,56 182,68 158,80"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
            strokeDasharray="4 3"
          />
          <line x1="202" y1="32" x2="202" y2="112" stroke="var(--color-line-strong)" strokeWidth="1.75" />
          <line x1="196" y1="32" x2="208" y2="32" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <line x1="196" y1="112" x2="208" y2="112" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <circle cx="202" cy="54" r="4" fill="var(--color-accent)" />
          <text x="216" y="57" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="9">
            EOF
          </text>
        </svg>
      );

    case 'great-power':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <rect
            x="86"
            y="22"
            width="108"
            height="106"
            rx="6"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <polygon
            points="140,42 172,58 140,74 108,58"
            fill="var(--color-surface-weak)"
            stroke="var(--color-ink)"
            strokeWidth="1.5"
          />
          <polyline points="110,70 140,85 170,70" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <polyline points="110,82 140,97 170,82" stroke="var(--color-line)" strokeWidth="1.5" />
          <line x1="86" y1="108" x2="194" y2="108" stroke="var(--color-line)" strokeWidth="1" />
          <circle cx="100" cy="118" r="3" fill="var(--color-danger)" />
          {/* textLength pins the label to the base line's width so a wider monospace fallback
              (Consolas, Courier New) can never push it past the illustration box. */}
          <text
            x="86"
            y="121"
            fill="var(--color-faint)"
            fontFamily="var(--font-mono)"
            fontSize="8.5"
            textLength="108"
            lengthAdjust="spacingAndGlyphs"
          >
            LOCKED · SCOPE_DENIED
          </text>
        </svg>
      );

    case 'curiosity':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <circle cx="140" cy="74" r="54" stroke="var(--color-line)" strokeWidth="1" strokeDasharray="3 4" />
          <circle cx="140" cy="74" r="38" fill="var(--color-surface)" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <circle cx="140" cy="66" r="9" fill="var(--color-ink)" />
          <polygon points="135,72 145,72 148,96 132,96" fill="var(--color-ink)" />
          <circle cx="178" cy="36" r="4" fill="var(--color-danger)" />
          <line x1="186" y1="36" x2="216" y2="36" stroke="var(--color-line)" strokeWidth="1" />
          <text x="220" y="39" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="8.5">
            403
          </text>
        </svg>
      );

    case 'knock-knock':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="56" y1="128" x2="224" y2="128" stroke="var(--color-line)" strokeWidth="1" />
          <rect
            x="104"
            y="22"
            width="72"
            height="106"
            rx="4"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <rect x="112" y="30" width="56" height="98" rx="2" stroke="var(--color-line)" strokeWidth="1" />
          <line x1="122" y1="78" x2="176" y2="78" stroke="var(--color-ink)" strokeWidth="2" />
          <rect
            x="152"
            y="72"
            width="12"
            height="12"
            rx="2"
            fill="var(--color-surface)"
            stroke="var(--color-ink)"
            strokeWidth="1.5"
          />
          <circle cx="158" cy="78" r="2.5" fill="var(--color-danger)" />
          <path d="M88 68 C 83 73, 83 83, 88 88" stroke="var(--color-faint)" strokeWidth="1.25" strokeLinecap="round" />
          <path
            d="M80 62 C 72 71, 72 85, 80 94"
            stroke="var(--color-line-strong)"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'miss-every-shot':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="72" y1="74" x2="208" y2="74" stroke="var(--color-line)" strokeWidth="1" strokeDasharray="3 4" />
          <line x1="140" y1="16" x2="140" y2="132" stroke="var(--color-line)" strokeWidth="1" strokeDasharray="3 4" />
          <path
            d="M140 24 L184 42 L184 80 C184 106 164 120 140 130 C116 120 96 106 96 80 L96 42 Z"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <line x1="126" y1="60" x2="154" y2="88" stroke="var(--color-danger)" strokeWidth="2" strokeLinecap="square" />
          <line x1="154" y1="60" x2="126" y2="88" stroke="var(--color-danger)" strokeWidth="2" strokeLinecap="square" />
        </svg>
      );

    case 'rome-wasnt-built':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <g fill="var(--color-surface)" stroke="var(--color-line-strong)" strokeWidth="1.25">
            <rect x="68" y="34" width="44" height="20" rx="2" />
            <rect x="118" y="34" width="44" height="20" rx="2" />
            <rect x="168" y="34" width="44" height="20" rx="2" />

            <rect x="92" y="60" width="44" height="20" rx="2" />
            <rect x="142" y="60" width="44" height="20" rx="2" />

            <rect x="68" y="86" width="44" height="20" rx="2" />
            <rect x="118" y="86" width="44" height="20" rx="2" />
            <rect x="168" y="86" width="44" height="20" rx="2" />
          </g>
          <line x1="56" y1="118" x2="224" y2="118" stroke="var(--color-danger)" strokeWidth="1.5" strokeDasharray="6 4" />
          <circle cx="56" cy="118" r="2.5" fill="var(--color-danger)" />
          <circle cx="224" cy="118" r="2.5" fill="var(--color-danger)" />
        </svg>
      );

    case 'slow-and-steady':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="92" y1="24" x2="188" y2="24" stroke="var(--color-ink)" strokeWidth="1.75" />
          <line x1="92" y1="126" x2="188" y2="126" stroke="var(--color-ink)" strokeWidth="1.75" />
          <polygon
            points="102,24 178,24 146,75 178,126 102,126 134,75"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <polygon points="116,38 164,38 140,66" fill="var(--color-surface-weak)" stroke="var(--color-line)" strokeWidth="1" />
          <line x1="140" y1="75" x2="140" y2="112" stroke="var(--color-warning)" strokeWidth="1.5" strokeDasharray="3 3" />
          <circle cx="140" cy="75" r="3.5" fill="var(--color-warning)" />
          <text
            x="198"
            y="78"
            fill="var(--color-faint)"
            fontFamily="var(--font-mono)"
            fontSize="8.5"
            textLength="60"
            lengthAdjust="spacingAndGlyphs"
          >
            429 · WAIT
          </text>
        </svg>
      );

    case 'good-things-wait':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="42" y1="118" x2="238" y2="118" stroke="var(--color-line)" strokeWidth="1" />
          <line x1="42" y1="48" x2="238" y2="48" stroke="var(--color-warning)" strokeWidth="1.5" strokeDasharray="5 4" />
          <path
            d="M52 118 L76 118 L86 82 L98 118 L116 118 L128 48 L152 48 L164 118 L184 118 L194 48 L212 48 L224 118"
            stroke="var(--color-ink-soft)"
            strokeWidth="1.5"
          />
          <circle cx="140" cy="48" r="8" fill="var(--color-warning)" fillOpacity="0.16" />
          <circle cx="140" cy="48" r="3.5" fill="var(--color-warning)" />
          <text x="238" y="42" textAnchor="end" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="8.5">
            LIMIT
          </text>
        </svg>
      );

    case 'murphys-law':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <polygon
            points="140,26 196,54 140,82 84,54"
            fill="var(--color-surface)"
            stroke="var(--color-line-strong)"
            strokeWidth="1.5"
          />
          <polyline points="88,72 140,98 192,72" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <polyline points="88,88 140,114 192,88" stroke="var(--color-line)" strokeWidth="1.5" />
          <polyline
            points="154,22 134,54 150,62 126,118"
            stroke="var(--color-danger)"
            strokeWidth="2"
            strokeLinejoin="miter"
          />
          <circle cx="150" cy="62" r="8" fill="var(--color-danger)" fillOpacity="0.14" />
          <circle cx="150" cy="62" r="3.5" fill="var(--color-danger)" />
          <text x="140" y="136" textAnchor="middle" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="8.5">
            FAULT · 500
          </text>
        </svg>
      );

    case 'best-laid-plans':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="56" y1="74" x2="116" y2="74" stroke="var(--color-ink)" strokeWidth="1.75" />
          <line x1="164" y1="74" x2="224" y2="74" stroke="var(--color-line-strong)" strokeWidth="1.75" strokeDasharray="4 4" />
          <rect x="46" y="64" width="20" height="20" fill="var(--color-surface)" stroke="var(--color-ink)" strokeWidth="1.5" />
          <rect x="214" y="64" width="20" height="20" fill="var(--color-surface-weak)" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <line x1="116" y1="74" x2="128" y2="54" stroke="var(--color-danger)" strokeWidth="1.75" />
          <line x1="164" y1="74" x2="152" y2="94" stroke="var(--color-danger)" strokeWidth="1.75" />
          <circle cx="140" cy="74" r="10" fill="var(--color-danger)" fillOpacity="0.14" />
          <circle cx="140" cy="74" r="3.5" fill="var(--color-danger)" />
          <text x="140" y="116" textAnchor="middle" fill="var(--color-faint)" fontFamily="var(--font-mono)" fontSize="8.5">
            BROKEN_PIPE
          </text>
        </svg>
      );

    case 'try-try-again':
      return (
        <svg viewBox="0 0 280 150" preserveAspectRatio="xMidYMid meet" fill="none" aria-hidden="true" className="block h-full w-full overflow-visible">
          <line x1="56" y1="126" x2="224" y2="126" stroke="var(--color-line)" strokeWidth="1" />
          <rect x="96" y="96" width="88" height="22" fill="var(--color-surface)" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <rect x="96" y="68" width="88" height="22" fill="var(--color-surface)" stroke="var(--color-line-strong)" strokeWidth="1.5" />
          <g transform="rotate(-7 140 50)">
            <rect x="96" y="38" width="88" height="22" fill="var(--color-surface)" stroke="var(--color-ink)" strokeWidth="1.5" />
            <circle cx="108" cy="49" r="3" fill="var(--color-danger)" />
            <line x1="120" y1="49" x2="170" y2="49" stroke="var(--color-line)" strokeWidth="1.25" />
          </g>
          <circle cx="108" cy="79" r="2.5" fill="var(--color-line-strong)" />
          <circle cx="108" cy="107" r="2.5" fill="var(--color-line-strong)" />
        </svg>
      );
  }
}

export function ErrorPage({
  status,
  authenticated = false,
  detail,
  onRetry,
  showArtifactHint = true,
}: ErrorPageProps) {
  const [selection, setSelection] = useState<{ status: ErrorCategory; variant: ErrorVariant }>(() => ({
    status,
    variant: pickNextErrorVariant(status),
  }));

  useEffect(() => {
    if (selection.status !== status) {
      setSelection({ status, variant: pickNextErrorVariant(status) });
    }
  }, [selection.status, status]);

  const variant = selection.variant;
  const showSignIn = status === 401 || (status === 403 && !authenticated);
  const showRetry = (status === 429 || status === 500) && Boolean(onRetry);
  const regionLabel =
    status === 404
      ? 'Page not found'
      : status === 401
        ? 'Sign in required'
        : status === 429
          ? 'Rate limit exceeded'
          : status === 500
            ? 'Server error'
            : 'Access denied';
  const dotColor =
    status === 404 ? 'var(--color-accent)' : status === 429 ? 'var(--color-warning)' : 'var(--color-danger)';

  return (
    <section
      role="region"
      aria-label={regionLabel}
      data-testid="curio-error-page"
      data-error-status={status}
      data-error-variant={variant.id}
      className="curio-error-stage relative flex w-full flex-1 flex-col items-center justify-center min-h-[clamp(420px,60vh,680px)] border border-[var(--color-line)] px-6 py-16 sm:px-10 lg:px-16"
    >
      {/* Corner HUD: error code + Curio mark, pinned to the outer top corners of the stage. */}
      <div className="pointer-events-none absolute inset-x-5 top-4 flex items-center justify-between sm:inset-x-6 sm:top-5">
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold tracking-[0.1em] text-[var(--color-faint)]">
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5"
            style={{ backgroundColor: dotColor }}
          />
          {variant.code}
        </span>
        <svg className="h-3.5 w-3.5 opacity-45" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <polygon points="16,4.5 28.5,11 16,17.5 3.5,11" fill="var(--color-ink)" />
          <polyline points="4.5,16.75 16,22.75 27.5,16.75" stroke="var(--color-ink)" strokeWidth="2.4" />
        </svg>
      </div>

      {/* Content stack: aspect-locked illustration, copy, actions. The SVG keeps its
          280:150 ratio at any width (preserveAspectRatio), while clamp() scales the
          illustration and type with the viewport and max-w-[34rem] caps the measure. */}
      <div className="flex w-full flex-col items-center gap-6 sm:gap-8">
        <div className="aspect-[280/150] w-[clamp(240px,36vw,440px)] max-w-full shrink-0">
          <ErrorIllustration id={variant.id} />
        </div>

        <div className="max-w-[34rem] text-center">
          <h1 className="font-mono text-[clamp(18px,1.25vw_+_8px,26px)] leading-snug tracking-[-0.02em] text-[var(--color-ink)]">
            {variant.headline}
          </h1>
          <p className="mt-2 text-[clamp(14px,0.9vw,16px)] leading-relaxed text-[var(--color-muted)]">
            {variant.subtext}
          </p>
          {detail ? <p className="mt-3 font-mono text-xs text-[var(--color-faint)]">{detail}</p> : null}
          {/* AC-8: a missing artifact answers 403 exactly like a forbidden one, so the copy must
              cover both without implying the caller can tell them apart. */}
          {status === 403 && showArtifactHint ? (
            <p className="mt-3 text-xs leading-relaxed text-[var(--color-faint)]" data-testid="error-403-hint">
              The link may be wrong, or the artifact may have been removed or not shared with you.
              Curio gives the same answer for both so private artifacts stay private.
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2">
          {showSignIn ? (
            <>
              <Link
                to="/auth/signin"
                className="inline-flex items-center gap-1.5 border border-[var(--color-ink)] bg-[var(--color-ink)] px-3.5 py-2 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                Sign in
              </Link>
              <Link
                to="/"
                className="inline-flex items-center gap-1.5 border border-[var(--color-line)] bg-transparent px-3.5 py-2 text-xs font-medium text-[var(--color-muted)] hover:border-[var(--color-line-strong)] hover:text-[var(--color-ink)]"
              >
                ← Library
              </Link>
            </>
          ) : showRetry ? (
            <>
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex items-center gap-1.5 border border-[var(--color-ink)] bg-[var(--color-ink)] px-3.5 py-2 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
              >
                {variant.primaryLabel}
              </button>
              <Link
                to="/"
                className="inline-flex items-center gap-1.5 border border-[var(--color-line)] bg-transparent px-3.5 py-2 text-xs font-medium text-[var(--color-muted)] hover:border-[var(--color-line-strong)] hover:text-[var(--color-ink)]"
              >
                ← Library
              </Link>
            </>
          ) : (
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 border border-[var(--color-ink)] bg-[var(--color-ink)] px-3.5 py-2 text-xs font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)]"
            >
              {status === 404 ? variant.primaryLabel : '← Back to library'}
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}
