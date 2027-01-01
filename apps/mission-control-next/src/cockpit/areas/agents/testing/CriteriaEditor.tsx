import { Plus, X } from "lucide-react";
import type { AgentTestCriterion } from "@goatcitadel/contracts";
import { Button } from "../../../ui/Button";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { IconButton } from "../../../ui/IconButton";
import { cockpitInputClass } from "../../../ui/input-class";

/** What the answers are scored on. Folded, because the usual three suit most tests. */
export function CriteriaEditor({
  criteria,
  onChange,
}: {
  criteria: readonly AgentTestCriterion[];
  onChange: (criteria: AgentTestCriterion[]) => void;
}) {
  return (
    <details className="text-sm">
      <DisclosureSummary className="w-fit cursor-pointer py-3 text-fg-secondary sm:py-1">
        Scored on: {criteria.map(({ label }) => label.trim() || "…").join(", ")}
      </DisclosureSummary>
      <ul aria-label="What to score" className="mt-2 grid max-w-md gap-2">
        {criteria.map((entry, index) => (
          <li key={entry.id} className="flex items-center gap-2">
            <input
              aria-label={`Criterion ${index + 1}`}
              className={cockpitInputClass}
              maxLength={120}
              value={entry.label}
              onChange={({ target: { value } }) =>
                onChange(criteria.map((item) => (item.id === entry.id ? { ...item, label: value } : item)))
              }
            />
            <IconButton
              icon={<X aria-hidden="true" className="size-4" />}
              label={`Remove ${entry.label.trim() || `criterion ${index + 1}`}`}
              disabled={criteria.length === 1}
              onClick={() => onChange(criteria.filter((item) => item.id !== entry.id))}
            />
          </li>
        ))}
      </ul>
      <Button
        size="sm"
        variant="ghost"
        className="mt-2"
        onClick={() => onChange([...criteria, { id: crypto.randomUUID(), label: "" }])}
      >
        <Plus aria-hidden="true" className="size-4" />
        Add another
      </Button>
    </details>
  );
}
