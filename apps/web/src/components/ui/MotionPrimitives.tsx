/**
 * Tactile Precision micro-interaction primitives:
 * - AnimatedCheckIcon: crisp SVG stroke-dashoffset draw confirmation for copy buttons.
 * - StarBurst: one-shot 6-dot radial spark around star toggles.
 * - DraftingReticles: subtle L-bracket corner reticles that lock onto hovered/focused surfaces.
 */

export function AnimatedCheckIcon({ className = '' }: { className?: string }) {
  return (
    <svg
      className={`curio-check-draw ${className}`.trim()}
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.2 8.4L6.6 11.8L13 4.6"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function StarBurst({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <span className="curio-star-burst" aria-hidden="true">
      <span />
      <span />
      <span />
      <span />
      <span />
      <span />
    </span>
  );
}

export function DraftingReticles() {
  return (
    <>
      <span className="curio-reticle curio-reticle--tl" aria-hidden="true" />
      <span className="curio-reticle curio-reticle--tr" aria-hidden="true" />
      <span className="curio-reticle curio-reticle--bl" aria-hidden="true" />
      <span className="curio-reticle curio-reticle--br" aria-hidden="true" />
    </>
  );
}
