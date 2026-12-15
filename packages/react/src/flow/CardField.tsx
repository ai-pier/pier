import { rows, string, type CardItem } from './view-data.ts';

export function fieldValue(item: CardItem): string {
  if (typeof item.value === 'string') return item.value;
  if (item.kind === 'toggle') return 'false';
  if (item.kind === 'multichoice') return '[]';
  if (item.type === 'segmented' || item.kind === 'choice')
    return string(rows(item.choices)[0]?.value);
  return '';
}
export function CardField({
  item,
  value,
  disabled,
  onChange,
}: {
  item: CardItem;
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  const label = string(item.label) || string(item.title) || string(item.name);
  const common = { disabled, required: item.required === true, 'aria-label': label };
  const choices = rows(item.choices);
  if (item.type === 'segmented' || item.kind === 'choice' || item.kind === 'multichoice') {
    const multi = item.kind === 'multichoice';
    let selected: string[] = [];
    if (multi) {
      try {
        const v: unknown = JSON.parse(value);
        if (Array.isArray(v)) selected = v.filter((x) => typeof x === 'string');
      } catch {
        /* No valid recorded choices. */
      }
    }
    return (
      <label className="flow-card-field">
        <span>{label}</span>
        <select
          {...common}
          multiple={multi}
          value={multi ? selected : value}
          onChange={(e) =>
            onChange(
              multi
                ? JSON.stringify([...e.target.selectedOptions].map((o) => o.value))
                : e.target.value,
            )
          }
        >
          {choices.map((c, i) => (
            <option key={i} value={string(c.value)}>
              {string(c.title) || string(c.label) || string(c.value)}
            </option>
          ))}
        </select>
      </label>
    );
  }
  if (item.kind === 'toggle')
    return (
      <label className="flow-card-field flow-toggle">
        <input
          disabled={disabled}
          type="checkbox"
          checked={value === 'true'}
          onChange={(e) => onChange(String(e.target.checked))}
        />
        <span>{label}</span>
      </label>
    );
  if (item.kind === 'multiline' || item.kind === 'textarea')
    return (
      <label className="flow-card-field">
        <span>{label}</span>
        <textarea
          {...common}
          placeholder={string(item.placeholder)}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
    );
  return (
    <label className="flow-card-field">
      <span>{label}</span>
      <input
        {...common}
        type={item.kind === 'number' ? 'number' : 'text'}
        step={item.kind === 'number' ? 'any' : undefined}
        min={typeof item.min === 'number' ? item.min : undefined}
        max={typeof item.max === 'number' ? item.max : undefined}
        placeholder={string(item.placeholder)}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
