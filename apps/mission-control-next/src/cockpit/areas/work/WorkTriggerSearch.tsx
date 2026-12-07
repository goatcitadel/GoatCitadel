import { useState } from "react";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { cockpitInputClass } from "../../ui/input-class";

export function WorkTriggerSearch({
  target,
  applied,
  busy,
  search,
}: {
  target: "triggers" | "jobs";
  applied: string;
  busy: boolean;
  search: (value: string) => void;
}) {
  const [draft, setDraft] = useState(applied);
  const label = `Search ${target}`;
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        search(draft.trim());
      }}
    >
      <Field label={label}>
        {(props) => (
          <input
            {...props}
            type="search"
            maxLength={120}
            className={cockpitInputClass}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        )}
      </Field>
      <Button type="submit" disabled={busy}>
        Search
      </Button>
      {applied ? (
        <Button
          type="button"
          onClick={() => {
            setDraft("");
            search("");
          }}
        >
          Clear search
        </Button>
      ) : null}
    </form>
  );
}
