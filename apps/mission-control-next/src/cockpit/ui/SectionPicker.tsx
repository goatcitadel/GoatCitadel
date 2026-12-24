/** The native picker that stands in for a row of tabs on a phone. */
export function SectionPicker({
  label,
  options,
  value,
  onChange,
  className,
}: {
  /** What the sections belong to, such as "Work views" or "General sections". */
  label: string;
  options: readonly { value: string; label: string }[];
  /** The open section. Anything not in `options` reads as "Choose a section". */
  value: string;
  onChange: (value: string) => void;
  className: string;
}) {
  const listed = options.some((option) => option.value === value);
  return (
    <select
      aria-label={`${label}: choose a section`}
      value={listed ? value : ""}
      onChange={(event) => onChange(event.target.value)}
      className={`h-11 rounded-md border border-line-control bg-canvas px-2 text-md text-fg ${className}`}
    >
      {listed ? null : <option value="">Choose a section</option>}
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
