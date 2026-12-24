import { useRef, useState } from "react";
import { CalendarClock } from "lucide-react";
import type {
  AutomationRecipeDraftResponse,
  WorkflowRecipeActivepiecesTemplateExportResponse,
  WorkflowRecipeN8nTemplateExportResponse,
} from "@goatcitadel/contracts";
import {
  draftAutomationRecipe,
  exportActivepiecesWorkflowTemplate,
  exportN8nWorkflowTemplate,
} from "@goatcitadel/mission-control-shared/api/client";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import {
  optionalDraftText,
  splitDraftList,
  formatWorkflowTemplateExportProofItems,
} from "../../../features/native-routes/ops/runtime-schedule-model";
import { useIsMounted } from "../../../hooks/use-is-mounted";
import { useSessionViewState } from "../../../hooks/use-session-view-state";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { HeaderActionLabel } from "../../ui/HeaderAction";
import { cockpitInputClass } from "../../ui/input-class";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { readCockpitLocation } from "../../app/cockpit-back-guard";
import { presentExportValidation, presentImportCompatibility } from "./work-vocabulary";
import {
  automationStartText,
  hasOwnAutomationText,
  type AutomationStart,
  type AutomationText,
} from "./automation-examples";
import { WorkAutomationStart } from "./WorkAutomationStart";
import { WorkTriggers } from "./WorkTriggers";

type ExportPlatform = "Activepieces" | "n8n";
const FIELDS: readonly { id: keyof AutomationText; label: string; rows: number }[] = [
  { id: "taskDescription", label: "What should it do?", rows: 3 },
  { id: "trigger", label: "What starts it?", rows: 2 },
  { id: "frequency", label: "How often, and in which time zone?", rows: 2 },
  { id: "successCriteria", label: "Done when (one per line)", rows: 3 },
  { id: "constraints", label: "Limits (one per line)", rows: 3 },
];
const EXPORT_PLATFORMS: readonly ExportPlatform[] = ["Activepieces", "n8n"];
type ExportResult = {
  identity: string;
  platform: ExportPlatform;
  value: WorkflowRecipeActivepiecesTemplateExportResponse | WorkflowRecipeN8nTemplateExportResponse;
};

export function WorkAutomation() {
  const { activeWorkspaceId } = useUiPreferences();
  return <AutomationWorkspace key={activeWorkspaceId ?? "default"} workspaceId={activeWorkspaceId ?? "default"} />;
}
function AutomationWorkspace({ workspaceId }: { workspaceId: string }) {
  const location = typeof window === "undefined" ? { search: "", hash: "" } : readCockpitLocation();
  const scheduleParams = new URLSearchParams(location.search);
  scheduleParams.set("workspaceId", workspaceId);
  scheduleParams.delete("shell");
  scheduleParams.delete("shellScope");
  const scheduleHref = "/work/schedules?" + scheduleParams + location.hash;
  const base = getGatewayApiBaseUrl();
  const editor = useSessionDraft(
    `ops:${workspaceId}:automation:designer`,
    { start: "" as AutomationStart | "", ...automationStartText("") },
    undefined,
    { label: "Automation designer" },
  );
  // Classic keeps the same draft without a starting point; text without one opens as a blank recipe.
  const start: AutomationStart | "" = editor.value.start || (hasOwnAutomationText("", editor.value) ? "blank" : "");
  const draft = { ...editor.value, start };
  const identity = JSON.stringify([base, workspaceId, draft]);
  const live = useRef(identity);
  live.current = identity;
  const mounted = useIsMounted();
  const busyLock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [taskMissing, setTaskMissing] = useState(false);
  const taskControl = useRef<HTMLTextAreaElement>(null);
  // The advisory preview and export results survive navigation for this app session, keyed by Gateway and
  // workspace; they are shown only while the draft still matches the request that produced them.
  const viewKey = `work:automation:${base}:${workspaceId}`;
  const [result, setResult] = useSessionViewState<
    { identity: string; preview: AutomationRecipeDraftResponse } | undefined
  >(`${viewKey}:preview`, undefined);
  const preview = result?.identity === identity ? result.preview : undefined;
  const [exports, setExports] = useSessionViewState<Partial<Record<ExportPlatform, ExportResult>>>(
    `${viewKey}:exports`,
    {},
  );
  async function perform(platform?: "Activepieces" | "n8n") {
    if (busyLock.current) return;
    if (!draft.taskDescription.trim()) {
      setTaskMissing(true);
      taskControl.current?.focus();
      return;
    }
    const current = () => mounted() && live.current === identity && getGatewayApiBaseUrl() === base;
    busyLock.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (!platform) {
        const value = await draftAutomationRecipe({
          taskDescription: draft.taskDescription.trim(),
          trigger: optionalDraftText(draft.trigger),
          frequency: optionalDraftText(draft.frequency),
          successCriteria: splitDraftList(draft.successCriteria),
          constraints: splitDraftList(draft.constraints),
          workspaceId,
        });
        if (!current()) return;
        setResult({ identity, preview: value });
        setExports({});
        setMessage("Recipe drafted. No schedule was created and nothing ran.");
      } else if (preview) {
        const value =
          platform === "Activepieces"
            ? await exportActivepiecesWorkflowTemplate({ recipe: preview.recipe })
            : await exportN8nWorkflowTemplate({ recipe: preview.recipe });
        if (!current()) return;
        setExports((current) => ({ ...current, [platform]: { identity, platform, value } }));
        if (value.validation.status === "blocked") {
          setMessage(`${platform} export is blocked. Review the validation checks before importing.`);
          return;
        }
        if (!navigator.clipboard?.writeText) {
          setMessage("Template generated; clipboard is unavailable. Export content remains in Technical details.");
          return;
        }
        await navigator.clipboard.writeText(value.content);
        if (current())
          setMessage(
            `Copied ${platform} template ${value.filename}. Operator import is required; external execution has not been verified.`,
          );
      }
    } catch (error) {
      if (current()) setMessage(describeApiError(error).summary);
    } finally {
      busyLock.current = false;
      if (mounted()) setBusy(false);
    }
  }
  return (
    <section className={AREA_PAGE}>
      <AreaHeader
        title="Automation designer"
        description="Draft a repeating job, then schedule it or use it in another tool."
        actions={
          <NativeOwnerLink href={scheduleHref} scope={workspaceId}>
            <HeaderActionLabel icon={CalendarClock} label="Browse schedules" />
          </NativeOwnerLink>
        }
      />
      <h2 className="font-display text-lg font-semibold">Start a recipe</h2>
      <WorkAutomationStart
        start={draft.start}
        text={draft}
        disabled={busy}
        onStart={(start, text) => {
          editor.setValue({ start, ...text });
          setMessage("");
          setTaskMissing(false);
        }}
      />
      {draft.start ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            {FIELDS.map(({ id, label, rows }) => (
              <div key={id} className="min-w-0 first:sm:col-span-2">
                <Field
                  label={label}
                  error={id === "taskDescription" && taskMissing ? "Say what it should do first." : undefined}
                >
                  {(props) => (
                    <textarea
                      {...props}
                      ref={id === "taskDescription" ? taskControl : undefined}
                      rows={rows}
                      value={draft[id]}
                      disabled={busy}
                      className={cockpitInputClass}
                      onChange={(event) => {
                        const value = event.target.value;
                        editor.setValue((current) => ({ ...current, start, [id]: value }));
                        setMessage("");
                        setTaskMissing(false);
                      }}
                    />
                  )}
                </Field>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={busy} variant="primary" onClick={() => void perform()}>
              {busy ? "Waiting for GoatCitadel…" : "Preview recipe"}
            </Button>
            <p className="min-w-0 flex-1 basis-64 text-sm text-fg-secondary">
              This drafts a recipe. It creates no schedule and runs nothing.
            </p>
          </div>
        </>
      ) : null}
      {message ? (
        <p role="status" className="text-sm text-fg-secondary">
          {message}
        </p>
      ) : null}
      {preview ? (
        <section className="grid gap-3 border-t border-line-subtle pt-4">
          <h2 className="text-base font-semibold text-fg">{preview.recipe.name}</h2>
          <p>{preview.recipe.goal}</p>
          <p>
            {"Timing intent: "}
            {preview.recipe.scheduleIntent ?? "Not specified"}
            {". Limits:"} {preview.estimatedLimits.maxRuntimeMinutes}
            {" minutes,"} {preview.estimatedLimits.maxIterations}
            {" iterations."}
          </p>
          <p>
            {preview.missingCapabilities.length
              ? "Some features this automation needs are not set up here."
              : "Nothing missing."}
          </p>
          {preview.missingCapabilities.length ? (
            <TechnicalDetails>
              <p className="font-mono text-xs">Missing: {preview.missingCapabilities.join(", ")}</p>
            </TechnicalDetails>
          ) : null}
          <ul>
            {preview.proofChecklist.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void perform("Activepieces")}>
              Copy Activepieces template
            </Button>
            <Button disabled={busy} onClick={() => void perform("n8n")}>
              Copy n8n template
            </Button>
          </div>
          <NativeOwnerLink scope={[workspaceId, preview.plan.planId]} href={scheduleHref}>
            Open schedule controls
          </NativeOwnerLink>
          <TechnicalDetails>
            <pre className="overflow-auto">{JSON.stringify(preview.plan, null, 2)}</pre>
          </TechnicalDetails>
        </section>
      ) : null}
      {EXPORT_PLATFORMS.map((platform) => exports[platform]).map((exported) =>
        exported?.identity === identity ? (
          <section key={exported.platform} className="grid gap-2 border-t border-line-subtle pt-4">
            <h2 className="font-semibold text-fg">
              {exported.platform} export validation: {presentExportValidation(exported.value.validation.status)}
            </h2>
            <p>
              Native import compatibility:{" "}
              {presentImportCompatibility(exported.value.validation.nativeImportCompatibility)}. Operator import
              required; no webhook trigger.
            </p>
            <ul>
              {formatWorkflowTemplateExportProofItems(exported.platform, exported.value).map((item, index) => (
                <li key={index}>
                  <>
                    <span className="font-medium">{item.title.replace("copied artifact", "generated artifact")}</span>
                    <p>{item.meta}</p>
                    <p>{item.body}</p>
                  </>
                </li>
              ))}
            </ul>
            <TechnicalDetails label="Export content">
              <pre className="overflow-auto">{exported.value.content}</pre>
            </TechnicalDetails>
          </section>
        ) : null,
      )}
      <WorkTriggers workspaceId={workspaceId} />
    </section>
  );
}
