import { Button } from "../../ui/Button";

/** Narrows the recorded grants to the ones remembered from a Chat approval. */
export function ToolGrantSourceFilter({
  fromChat,
  onChange,
}: {
  fromChat: boolean;
  onChange: (fromChat: boolean) => void;
}) {
  return (
    <div role="group" aria-label="Where grants came from" className="flex flex-wrap gap-1.5">
      {[false, true].map((chatOnly) => (
        <Button
          key={String(chatOnly)}
          size="sm"
          aria-pressed={fromChat === chatOnly}
          className="rounded-full whitespace-nowrap aria-pressed:border-accent aria-pressed:bg-sunken aria-pressed:inset-ring-1 aria-pressed:inset-ring-accent"
          onClick={() => onChange(chatOnly)}
        >
          {chatOnly ? "From Chat approvals" : "All"}
        </Button>
      ))}
    </div>
  );
}
