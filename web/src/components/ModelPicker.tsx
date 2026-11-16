/** Model choice: the server's offered models, or any other id typed by hand. */
import { useState } from 'react';
import type { ServerInfo } from '../types';

const CUSTOM = '__custom__';

export function ModelPicker({
  value,
  onChange,
  models,
  label,
  small,
  invalid,
  emptyLabel,
}: {
  value: string;
  onChange: (model: string) => void;
  models: ServerInfo['models'];
  /** Accessible name; the visible label is the caller's. */
  label: string;
  small?: boolean;
  invalid?: boolean;
  /** When set, "no model" is a valid choice with this label (e.g. "Keep the agent's model"). */
  emptyLabel?: string;
}) {
  const known = models.some((m) => m.id === value);
  // "Other" stays selected while the box is empty, so typing can start.
  const [customPicked, setCustomPicked] = useState(false);
  const custom = customPicked || (value !== '' && !known);
  const inputClass = `input input--mono${small ? ' input--sm' : ''}`;

  if (models.length === 0) {
    return (
      <input
        className={inputClass}
        aria-label={label}
        aria-invalid={invalid || undefined}
        placeholder={emptyLabel ? `${emptyLabel} (or type a model id)` : 'model id'}
        value={value}
        onChange={(e) => onChange(e.target.value.trim())}
      />
    );
  }

  return (
    <span className="model-picker">
      <select
        className={small ? 'input input--sm' : 'input'}
        aria-label={label}
        aria-invalid={(invalid && !custom) || undefined}
        value={custom ? CUSTOM : value}
        onChange={(e) => {
          if (e.target.value === CUSTOM) {
            setCustomPicked(true);
            if (known) onChange('');
          } else {
            setCustomPicked(false);
            onChange(e.target.value);
          }
        }}
      >
        {emptyLabel !== undefined ? <option value="">{emptyLabel}</option> : value === '' && !custom && <option value="">Choose a model</option>}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
          </option>
        ))}
        <option value={CUSTOM}>Other…</option>
      </select>
      {custom && (
        <input
          className={inputClass}
          aria-label={`${label}: model id`}
          aria-invalid={invalid || undefined}
          placeholder="model id"
          autoFocus={customPicked}
          value={value}
          onChange={(e) => onChange(e.target.value.trim())}
        />
      )}
    </span>
  );
}
