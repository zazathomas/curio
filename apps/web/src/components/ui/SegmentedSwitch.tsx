import { useLayoutEffect, useRef, useState } from 'react';
import type { LucideIcon } from 'lucide-react';

export interface SegmentedSwitchOption<T extends string> {
  value: T;
  label: string;
  icon?: LucideIcon;
}

export interface SegmentedSwitchProps<T extends string> {
  /** Accessible name for the group (the visible label usually sits outside). */
  label: string;
  options: readonly SegmentedSwitchOption<T>[];
  value: T;
  onChange: (value: T) => void;
}

/** Single-choice switch rendered as pressed buttons inside an ARIA group with a spring-sliding thumb. */
export function SegmentedSwitch<T extends string>({ label, options, value, onChange }: SegmentedSwitchProps<T>) {
  const groupRef = useRef<HTMLDivElement | null>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const measure = () => {
      const active = group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      if (!active) return;
      // Subtract the 3px container left padding so `translate` aligns flush with the active button.
      const left = Math.max(0, active.offsetLeft - 3);
      const width = active.offsetWidth;
      setThumb((current) => (current && current.left === left && current.width === width ? current : { left, width }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    return () => observer.disconnect();
  }, [value, options.length]);

  return (
    <div
      ref={groupRef}
      className={`segmented${thumb ? ' has-thumb' : ''}`}
      role="group"
      aria-label={label}
    >
      {thumb ? (
        <span
          className="segmented-thumb"
          aria-hidden="true"
          style={{ width: `${thumb.width}px`, translate: `${thumb.left}px 0` }}
        />
      ) : null}
      {options.map(({ value: optionValue, label: optionLabel, icon: Icon }) => (
        <button key={optionValue} type="button" aria-pressed={value === optionValue} onClick={() => onChange(optionValue)}>
          {Icon ? <Icon aria-hidden="true" /> : null}
          {optionLabel}
        </button>
      ))}
    </div>
  );
}
