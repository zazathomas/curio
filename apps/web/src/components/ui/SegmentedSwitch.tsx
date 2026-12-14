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

/** Single-choice switch rendered as pressed buttons inside an ARIA group. */
export function SegmentedSwitch<T extends string>({ label, options, value, onChange }: SegmentedSwitchProps<T>) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(({ value: optionValue, label: optionLabel, icon: Icon }) => (
        <button key={optionValue} type="button" aria-pressed={value === optionValue} onClick={() => onChange(optionValue)}>
          {Icon ? <Icon aria-hidden="true" /> : null}
          {optionLabel}
        </button>
      ))}
    </div>
  );
}
