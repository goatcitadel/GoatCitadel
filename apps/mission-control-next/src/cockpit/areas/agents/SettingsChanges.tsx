import type { AgentFact, AgentFactChange } from "./agent-settings-diff";

/** What differs between two sets of settings, each change marked with a word as well as a color. */
export function SettingsChanges({ changes }: { changes: readonly AgentFactChange[] }) {
  return (
    <ul className="grid gap-4">
      {changes.map((change) => (
        <li key={change.id} className="min-w-0">
          <h3 className="text-sm font-semibold text-fg">{change.label}</h3>
          <dl className="mt-1 divide-y divide-line-subtle border-y border-line-subtle text-sm">
            {change.removed || change.added ? (
              <>
                <Side word="Removed" old value={change.removed?.join(", ")} />
                <Side word="Added" value={change.added?.join(", ")} />
              </>
            ) : (
              <>
                <Side word="Before" old value={change.before ?? "Not set"} />
                <Side word="After" value={change.after ?? "Not set"} />
              </>
            )}
          </dl>
        </li>
      ))}
    </ul>
  );
}

function Side({ word, value, old = false }: { word: string; value: string | undefined; old?: boolean }) {
  if (!value) return null;
  return (
    <div className="gap-x-3 py-2 sm:flex">
      <dt
        className={old ? "w-20 shrink-0 font-medium text-status-failed" : "w-20 shrink-0 font-medium text-status-done"}
      >
        {word}
      </dt>
      <dd className="whitespace-pre-wrap text-fg-secondary wrap-anywhere">{value}</dd>
    </div>
  );
}

export function SettingsFacts({ facts }: { facts: readonly AgentFact[] }) {
  return (
    <dl className="divide-y divide-line-subtle border-y border-line-subtle text-sm">
      {facts.map((fact) => (
        <div key={fact.id} className="gap-x-3 py-2 sm:flex">
          <dt className="w-40 shrink-0 font-medium text-fg">{fact.label}</dt>
          <dd className="whitespace-pre-wrap text-fg-secondary wrap-anywhere">
            {typeof fact.value === "string" ? fact.value : fact.value.join(", ")}
          </dd>
        </div>
      ))}
    </dl>
  );
}
