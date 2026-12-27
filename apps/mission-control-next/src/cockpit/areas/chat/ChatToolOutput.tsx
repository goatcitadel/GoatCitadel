import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { fetchChatToolArtifact } from "@goatcitadel/mission-control-shared/api/chat";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { chatToolDisplayName } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-display-name";
import { getChatToolRunDiagnostics } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-diagnostics";
import { formatBytes } from "@goatcitadel/mission-control-shared/content/format";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { Button } from "../../ui/Button";
import { saveLibraryDownload } from "../library/library-download";
import { hasHiddenValues, readToolOutput, type ToolOutputPart } from "./chat-tool-output";

/** As much as the page can show without becoming slow. The saved file always has the whole text. */
export const SHOWN_CHARACTERS = 200_000;

/** Of a command that writes very much, only the beginning and the end are stored. */
const isWithoutMiddle = ({ result }: ChatToolRunRecord) =>
  result?.stdoutTruncated === true || result?.stderrTruncated === true;

/** What a tool returned, when it was too long to keep in the conversation. It is read when it is opened. */
export function ChatToolOutput({ tool }: { tool: ChatToolRunRecord }) {
  const { artifactId, storedAsArtifact, originalByteLength } = getChatToolRunDiagnostics(tool);
  if (!storedAsArtifact || !artifactId) return null;
  return <StoredOutput key={artifactId} tool={tool} artifactId={artifactId} byteLength={originalByteLength} />;
}

function StoredOutput({
  tool,
  artifactId,
  byteLength,
}: {
  tool: ChatToolRunRecord;
  artifactId: string;
  byteLength?: number;
}) {
  const [opened, setOpened] = useState(false);
  const workspaceId = useUiPreferences().activeWorkspaceId ?? "default";
  const { data, error, errorUpdateCount, isFetching, refetch } = useQuery({
    queryKey: ["chat", "tool-output", workspaceId, artifactId],
    queryFn: () => fetchChatToolArtifact(artifactId, workspaceId),
    enabled: opened,
    // What a tool returned never changes.
    staleTime: Infinity,
    retry: false,
  });
  const withoutMiddle = isWithoutMiddle(tool);
  // Trying again clears the error while it reads, so a read that has failed before keeps this view (and the button,
  // with its focus) until it answers.
  const failed = Boolean(error) || (isFetching && errorUpdateCount > 0);
  return (
    <div className="w-full">
      {withoutMiddle ? <p>The middle of this output was too long to keep.</p> : null}
      <details onToggle={(event) => event.currentTarget.open && setOpened(true)}>
        <summary className="cursor-pointer text-accent max-sm:min-h-11 max-sm:content-center">
          {withoutMiddle ? "See the output" : "See the full output"}
          {byteLength === undefined ? null : <span className="text-fg-muted"> {formatBytes(byteLength)}</span>}
        </summary>
        {data ? (
          <OutputText tool={tool} content={data.content} />
        ) : failed ? (
          <div className="space-y-2">
            <p role="alert">This output can't be read right now.{error ? ` ${describeApiError(error).summary}` : ""}</p>
            <Button size="sm" loading={isFetching} loadingLabel="Trying…" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        ) : opened ? (
          <p aria-busy="true">Reading the output…</p>
        ) : null}
      </details>
    </div>
  );
}

function OutputText({ tool, content }: { tool: ChatToolRunRecord; content: string }) {
  const [problem, setProblem] = useState<string>();
  const parts = useMemo(() => readToolOutput(tool.toolName, content), [tool.toolName, content]);
  const shown = useMemo(() => beginning(parts, SHOWN_CHARACTERS), [parts]);
  const hidden = useMemo(() => hasHiddenValues(parts), [parts]);
  if (!parts.some(({ text }) => text)) return <p>There was no output.</p>;
  const save = () => {
    const whole = parts.map(({ label, text }) => (label ? `${label}\n${text}` : text)).join("\n\n");
    try {
      saveLibraryDownload(`${tool.toolName}-output.txt`, new Blob([whole], { type: "text/plain" }));
      setProblem(undefined);
    } catch (error) {
      setProblem(describeApiError(error).summary);
    }
  };
  return (
    <div className="space-y-2">
      <div
        role="region"
        aria-label={`${chatToolDisplayName(tool)}, ${isWithoutMiddle(tool) ? "output" : "full output"}`}
        tabIndex={0}
        className="max-h-96 min-w-0 max-w-full overflow-auto rounded-md bg-sunken p-2 text-fg"
      >
        {shown.map(({ label, text }) => (
          <div key={label ?? ""}>
            {label ? <p className="mt-2 font-medium">{label}</p> : null}
            <pre className="whitespace-pre-wrap font-mono text-xs wrap-anywhere">{text}</pre>
          </div>
        ))}
      </div>
      {shown === parts ? null : <p>Only the beginning is shown here. The saved file has all of it.</p>}
      {hidden ? <p>Values that look like secrets are hidden.</p> : null}
      {problem ? <p role="alert">{problem}</p> : null}
      <Button size="sm" onClick={save}>
        Save as a file
      </Button>
    </div>
  );
}

/** The parts themselves when they fit, else as much of their beginning as fits. */
function beginning(parts: ToolOutputPart[], length: number): ToolOutputPart[] {
  if (parts.reduce((total, { text }) => total + text.length, 0) <= length) return parts;
  let left = length;
  return parts.flatMap(({ label, text }) => {
    const start = text.slice(0, left);
    left -= start.length;
    return start ? [{ label, text: start }] : [];
  });
}
