import { useState } from 'react';
import { toStoredUnits } from './settings.ts';

interface UnitFieldProps {
  name: string;
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  scale?: number;
  disabled: boolean;
  onChange(value: number): void;
}

export function UnitField({
  name,
  label,
  unit,
  value,
  min,
  max,
  scale = 1,
  disabled,
  onChange,
}: UnitFieldProps) {
  const [editing, setEditing] = useState<string>();
  return (
    <label className="psuc-metric">
      {label}
      <span className="psuc-unit">
        <input
          type="number"
          data-testid={`succession-${name}`}
          aria-label={`${label} (${unit})`}
          value={editing ?? value / scale}
          min={min}
          max={max}
          step={scale === 1 ? 1 : 'any'}
          disabled={disabled}
          onChange={(e) => {
            const n = e.target.valueAsNumber;
            setEditing(e.target.value);
            if (Number.isFinite(n)) onChange(toStoredUnits(Math.max(min, Math.min(n, max)), scale));
          }}
          onBlur={() => setEditing(undefined)}
        />
        {unit}
      </span>
    </label>
  );
}
