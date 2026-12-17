"use client";

export function ScenarioSelect({ value, options, className }: { value: string; options: Array<[string, string]>; className?: string }) {
  return (
    <select
      name="scenario_id"
      defaultValue={value}
      className={className}
      aria-label="Escenario activo"
      onChange={(e) => e.currentTarget.form?.requestSubmit()}
    >
      {options.map(([id, text]) => (
        <option key={id} value={id}>{text}</option>
      ))}
    </select>
  );
}
