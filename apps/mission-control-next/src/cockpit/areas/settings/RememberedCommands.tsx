import type { ToolGrantRecord } from "@goatcitadel/contracts";
import { describeToolGrantAvailability } from "../../../features/native-routes/settings/helpers/permission-helpers";
import { Button } from "../../ui/Button";
import { ToolGrantSummary } from "./ToolGrantSummary";

/** A shell command remembered from Chat that can still run without asking. */
export function isActiveRememberedCommand(grant: ToolGrantRecord): boolean {
  return Boolean(grant.rememberedCommand) && describeToolGrantAvailability(grant) === "available";
}

/** The exact commands Chat may run without asking again: each with its folder, where it applies and how to end it. */
export function RememberedCommands({
  grants,
  isPending,
  onEnd,
}: {
  grants: readonly ToolGrantRecord[];
  isPending: (grant: ToolGrantRecord) => boolean;
  onEnd: (grant: ToolGrantRecord) => void;
}) {
  const commands = grants.filter(isActiveRememberedCommand);
  if (!commands.length) return null;
  return (
    <section aria-labelledby="remembered-commands" className="space-y-1 border-t border-line-subtle pt-3">
      <h4 id="remembered-commands" className="text-sm font-semibold text-fg">
        Remembered commands
      </h4>
      <p className="text-xs text-fg-muted">
        Chat runs these without asking, only while Shell commands in Chat is on. Each covers the exact command in its
        folder.
      </p>
      <ul aria-labelledby="remembered-commands" className="divide-y divide-line-subtle">
        {commands.map((grant) => {
          const { command, cwd } = grant.rememberedCommand!;
          return (
            <li key={grant.grantId} className="flex min-w-0 flex-wrap items-start justify-between gap-3 py-3">
              <div className="min-w-0 flex-1 basis-60 space-y-1">
                <code className="block font-mono text-sm wrap-anywhere text-fg">{command}</code>
                {cwd ? <p className="text-xs wrap-anywhere text-fg-secondary">In {cwd}</p> : null}
                <ToolGrantSummary grant={grant} />
              </div>
              <Button
                size="sm"
                variant="danger"
                aria-label={`End remembered command: ${command}${cwd ? ` in ${cwd}` : ""}`}
                disabled={isPending(grant)}
                onClick={() => onEnd(grant)}
              >
                End
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
