import { AGENT_FILE_LEFT_OUT, type AgentProfileRecord } from "@goatcitadel/contracts";
import { exportAgent } from "@goatcitadel/mission-control-shared/api/agent-sharing";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Dialog } from "../../../ui/Dialog";
import { saveLibraryDownload } from "../../library/library-download";
import { ActionError } from "../testing/ActionError";
import { useTestAction } from "../testing/use-test-action";

/** Saves one agent's settings as a file. It says first what the file leaves out. */
export function ExportAgentDialog({
  agent,
  unsaved = false,
  onClose,
  getReturnFocus,
}: {
  agent: AgentProfileRecord;
  /** The editor holds changes that aren't in the saved version. */
  unsaved?: boolean;
  onClose: () => void;
  getReturnFocus?: () => HTMLElement | null;
}) {
  const action = useTestAction(`export:${agent.agentId}`);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      getReturnFocus={getReturnFocus}
      title={`Export ${agent.name}`}
      description="Saves its settings as one file, to keep or to import into another GoatCitadel."
    >
      <div className="grid gap-4 text-sm text-fg-secondary">
        {unsaved ? (
          <Callout announce={false} tone="warning">
            The file holds the last saved version. Your unsaved changes aren&apos;t in it.
          </Callout>
        ) : null}
        <div>
          <p>The file leaves out:</p>
          <ul className="mt-1 list-disc pl-5">
            {AGENT_FILE_LEFT_OUT.map((part) => (
              <li key={part}>{part}</li>
            ))}
          </ul>
        </div>
        <p>
          It holds everything you wrote in the agent&apos;s settings. GoatCitadel looks for credentials and stops if it
          finds one, but read the instructions yourself before you share them.
        </p>
        <ActionError error={action.error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={Boolean(action.busy)}
            loadingLabel="Exporting…"
            onClick={() =>
              void action.run(
                "export",
                () => exportAgent(agent.agentId),
                (file) => {
                  const text = `${JSON.stringify(file, null, 2)}\n`;
                  saveLibraryDownload(`${file.roleId}.agent.json`, new Blob([text], { type: "application/json" }));
                  onClose();
                },
              )
            }
          >
            Export file
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
