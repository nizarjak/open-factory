/**
 * Model choice: the server's offered models (its own, and `custom:<name>` ones served by its
 * custom inference endpoints), the factory's model routers where a router may stand for a
 * model, or any other id typed by hand.
 */
import { useState } from 'react';
import type { ModelInfo, RouterView } from '../types';

const CUSTOM = '__custom__';
/** `GET /agent/models` lists a custom endpoint's model as `custom:<model-name>`. */
const CUSTOM_ENDPOINT_PREFIX = 'custom:';
const NO_ROUTERS: readonly RouterView[] = [];

export function ModelPicker({
  value,
  onChange,
  models,
  routers = NO_ROUTERS,
  label,
  small,
  invalid,
  emptyLabel,
}: {
  value: string;
  onChange: (model: string) => void;
  /** From `GET /agent/models` (see `useModels`). */
  models: readonly ModelInfo[];
  /**
   * The factory's model routers (`FactoryDefinitionView.routers`). A router's name stands for a
   * model wherever an agent's run takes one; leave this out where it does not (judge models).
   */
  routers?: readonly RouterView[];
  /** Accessible name; the visible label is the caller's. */
  label: string;
  small?: boolean;
  invalid?: boolean;
  /** When set, "no model" is a valid choice with this label (e.g. "Keep the agent's model"). */
  emptyLabel?: string;
}) {
  const known = models.some((m) => m.id === value) || routers.some((r) => r.name === value);
  // Models on a custom inference endpoint are listed apart: they are this server's own, not a provider's.
  const builtIn = models.filter((m) => !m.id.startsWith(CUSTOM_ENDPOINT_PREFIX));
  const onEndpoints = models.filter((m) => m.id.startsWith(CUSTOM_ENDPOINT_PREFIX));
  const grouped = onEndpoints.length > 0 || routers.length > 0;
  const option = (m: ModelInfo) => (
    <option key={m.id} value={m.id} title={m.description}>
      {m.display_name && m.display_name !== m.id ? `${m.display_name} (${m.id})` : m.id}
    </option>
  );
  // "Other" stays selected while the box is empty, so typing can start.
  const [customPicked, setCustomPicked] = useState(false);
  const custom = customPicked || (value !== '' && !known);
  const inputClass = `input input--mono${small ? ' input--sm' : ''}`;

  if (models.length === 0 && routers.length === 0) {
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
        {grouped ? <optgroup label="Models">{builtIn.map(option)}</optgroup> : builtIn.map(option)}
        {onEndpoints.length > 0 && <optgroup label="Custom endpoints">{onEndpoints.map(option)}</optgroup>}
        {routers.length > 0 && (
          <optgroup label="Model routers">
            {routers.map((r) => (
              <option key={`router:${r.name}`} value={r.name} title={`Chooses a model on the run's first turn; starts on ${r.default}`}>
                {r.display_name && r.display_name !== r.name ? `${r.display_name} (${r.name})` : r.name} — router
              </option>
            ))}
          </optgroup>
        )}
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
