import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AgentSpecialistSchema,
  BUILTIN_AGENT_PROFILES,
  canonicalJsonString,
  renderSpecialistInstructions,
  type AgentProfileRecord,
  type AgentSpecialist,
} from "@goatcitadel/contracts";
import {
  fetchAgent,
  createAgentProfile,
  updateAgentProfile,
  archiveAgentProfile,
  restoreAgentProfile,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { useDraftLeave } from "../../../features/native-routes/library/DraftLeaveDialog";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { LibraryAgentSpecialist } from "./LibraryAgentSpecialist";

const empty = {
  roleId: "",
  name: "",
  title: "",
  summary: "",
  specialties: "",
  aliases: "",
  defaultTools: "",
  specialist: undefined as AgentSpecialist | undefined,
};
const fields = {
  roleId: "Role ID",
  name: "Agent name",
  title: "Agent title",
  summary: "Agent summary",
  specialties: "Specialties",
  aliases: "Aliases",
  defaultTools: "Default tools",
};
function from(item?: AgentProfileRecord) {
  return item
    ? {
        roleId: item.roleId,
        name: item.name,
        title: item.title,
        summary: item.summary,
        specialties: item.specialties.join(", "),
        aliases: item.aliases.join(", "),
        defaultTools: item.defaultTools.join(", "),
        specialist: item.specialist,
      }
    : empty;
}
const split = (value: string) => [
  ...new Set(
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  ),
];
export function LibraryAgentEditor({
  agentId,
  workspaceId,
  onClose,
  onLoadFailed,
}: {
  agentId?: string;
  /** Said once when the profile could not be read, so an "open" that waits to focus it gives up. */
  onLoadFailed?: () => void;
  workspaceId: string;
  onClose?: () => void;
}) {
  const access = useProjectAccess(JSON.stringify([workspaceId, agentId]));
  const query = useQuery({
    queryKey: ["library", "agent", agentId, access.identity],
    queryFn: () => fetchAgent(agentId!),
    enabled: Boolean(agentId),
    staleTime: 0,
  });
  const loadFailed = query.isError;
  useEffect(() => {
    if (loadFailed) onLoadFailed?.();
  }, [loadFailed, onLoadFailed]);
  if (agentId && !query.data)
    return (
      <Callout tone={query.isError ? "error" : "info"}>
        {query.isError ? describeApiError(query.error).summary : "Reading agent profile…"}
      </Callout>
    );
  return (
    <AgentEditor
      key={access.identity}
      item={query.data}
      workspaceId={workspaceId}
      available={!agentId || (!query.isFetching && !query.isError)}
      onClose={onClose}
    />
  );
}
function AgentEditor({
  item,
  workspaceId,
  available,
  onClose,
}: {
  item?: AgentProfileRecord;
  workspaceId: string;
  available: boolean;
  onClose?: () => void;
}) {
  const access = useProjectAccess(JSON.stringify([workspaceId, item?.agentId]));
  const client = useQueryClient(),
    leave = useDraftLeave();
  const draft = useSessionDraft(
    JSON.stringify(["cockpit-agent", getGatewayApiBaseUrl(), workspaceId, item?.agentId ?? "new"]),
    from(item),
    item?.updatedAt,
    { label: item?.name ?? "New agent profile" },
  );
  const [review, setReview] = useState<{
      action: "save" | "archive" | "restore";
      item?: AgentProfileRecord;
      draft: typeof empty;
    }>(),
    [busy, setBusy] = useState(false),
    [outcome, setOutcome] = useState<{ error: boolean; text: string }>();
  const pending = useRef(false);
  const editable = !item || item.editable;
  const defaults = item?.isBuiltin
    ? BUILTIN_AGENT_PROFILES.find((seed) => seed.agentId === item.agentId && seed.roleId === item.roleId)?.specialist
    : undefined;
  const validSpecialist = !draft.value.specialist || AgentSpecialistSchema.safeParse(draft.value.specialist).success;
  const stale = Boolean(item && item.updatedAt !== draft.baseRevision);
  const changedReview = Boolean(review?.item && item && canonicalJsonString(review.item) !== canonicalJsonString(item));
  async function confirm() {
    if (
      !review ||
      !access.current() ||
      pending.current ||
      outcome ||
      !available ||
      (review.action === "save" && !editable) ||
      changedReview
    )
      return;
    pending.current = true;
    setBusy(true);
    try {
      if (review.item) {
        const fresh = await fetchAgent(review.item.agentId);
        if (canonicalJsonString(fresh) !== canonicalJsonString(review.item))
          throw new Error("The profile changed during review.");
      }
      if (!access.current()) return;
      const value = review.draft;
      const specialist =
        review.action === "save" && value.specialist ? AgentSpecialistSchema.parse(value.specialist) : undefined;
      const useDefaults = defaults && specialist && canonicalJsonString(specialist) === canonicalJsonString(defaults);
      const input = {
        name: value.name.trim(),
        title: value.title.trim(),
        summary: value.summary.trim(),
        specialties: split(value.specialties),
        aliases: split(value.aliases),
        defaultTools: split(value.defaultTools),
      };
      const saved =
        review.action === "archive"
          ? await archiveAgentProfile(review.item!.agentId)
          : review.action === "restore"
            ? await restoreAgentProfile(review.item!.agentId)
            : review.item
              ? await updateAgentProfile(review.item.agentId, {
                  ...input,
                  expectedUpdatedAt: review.item.updatedAt,
                  specialist: useDefaults ? null : (specialist ?? null),
                })
              : await createAgentProfile({ ...input, roleId: value.roleId.trim(), specialist });
      if (!access.current()) return;
      if (
        (review.item && saved.agentId !== review.item.agentId) ||
        (review.action === "save" &&
          canonicalJsonString(saved.specialist ?? null) !== canonicalJsonString(specialist ?? null)) ||
        (review.action === "archive" && saved.lifecycleStatus !== "archived") ||
        (review.action === "restore" && saved.lifecycleStatus !== "active")
      )
        throw new Error("The returned profile does not confirm this request.");
      if (review.action === "save")
        draft.acceptSaved(review.item ? from(saved) : empty, review.item ? saved.updatedAt : undefined, review.draft);
      setOutcome({
        error: false,
        text: `${saved.name}: ${review.action === "save" ? "profile saved" : saved.lifecycleStatus}.`,
      });
      await client.invalidateQueries({ queryKey: ["library", "agents"] });
      await client.invalidateQueries({ queryKey: ["library", "agent"] });
    } catch (cause) {
      if (access.current())
        setOutcome({
          error: true,
          text: `${describeApiError(cause).summary} Your draft is still here. Refresh the profile to check what was saved.`,
        });
    } finally {
      pending.current = false;
      if (access.current()) setBusy(false);
    }
  }
  function start(action: "save" | "archive" | "restore") {
    setOutcome(undefined);
    setReview({ action, item, draft: { ...draft.value } });
  }
  return (
    <section className="grid gap-3 border-t border-line-subtle pt-4" aria-label="Agent profile editor">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 wrap-anywhere">
          <h2 tabIndex={-1} className="scroll-mt-48 font-display text-lg font-semibold sm:scroll-mt-6">
            {item?.name ?? "New agent profile"}
          </h2>
          <p className="text-sm text-fg-secondary">
            {item
              ? `${item.title} · ${item.isBuiltin ? (item.specialistSource === "custom" ? "Customized role" : "Built-in role") : "Custom role"} · `
              : ""}
            Applies across workspaces{item?.lifecycleStatus === "archived" ? " · Archived" : ""}
          </p>
        </div>
        {onClose ? (
          <Button disabled={busy} size="sm" onClick={() => leave.request(onClose)}>
            {item ? "Close profile" : "Close new profile"}
          </Button>
        ) : null}
      </div>
      {!editable ? (
        <Callout announce={false}>
          Profile fields are read-only. Archive and restore remain governed by GoatCitadel.
        </Callout>
      ) : null}
      {stale ? (
        <Callout tone="warning">The profile changed. Discard your draft to load the latest version.</Callout>
      ) : null}
      <details open={!item?.specialist} className="min-w-0 border-y border-line-subtle text-sm">
        <summary className="cursor-pointer py-3 font-medium">Profile details</summary>
        <div className="grid min-w-0 gap-3 pb-4 sm:grid-cols-2">
          {(Object.keys(fields) as (keyof typeof fields)[]).map((key) => (
            <div
              key={key}
              className={key === "summary" || key === "defaultTools" ? "min-w-0 sm:col-span-2" : "min-w-0"}
            >
              <Field
                label={fields[key]}
                required={["roleId", "name", "title", "summary"].includes(key)}
                help={
                  key === "roleId" && !item
                    ? "Permanent identifier for delegation, such as upgrade-qa."
                    : key === "defaultTools"
                      ? "Comma-separated suggestions only. These do not grant tool access."
                      : ["specialties", "aliases"].includes(key)
                        ? "Comma-separated values."
                        : undefined
                }
              >
                {(props) =>
                  key === "summary" ? (
                    <textarea
                      {...props}
                      className="w-full rounded-md border border-line bg-raised p-2"
                      rows={4}
                      disabled={!editable}
                      value={draft.value[key]}
                      onChange={(event) => draft.setValue({ ...draft.value, [key]: event.target.value })}
                    />
                  ) : (
                    <input
                      {...props}
                      className="w-full rounded-md border border-line bg-raised p-2"
                      disabled={!editable || (key === "roleId" && Boolean(item))}
                      value={draft.value[key]}
                      onChange={(event) => draft.setValue({ ...draft.value, [key]: event.target.value })}
                    />
                  )
                }
              </Field>
            </div>
          ))}
        </div>
      </details>
      <LibraryAgentSpecialist
        value={draft.value.specialist}
        defaults={defaults}
        disabled={!editable || busy}
        archived={item?.lifecycleStatus === "archived"}
        workspaceId={workspaceId}
        onChange={(specialist) => draft.setValue((current) => ({ ...current, specialist }))}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={
            !editable ||
            !validSpecialist ||
            !available ||
            stale ||
            busy ||
            !draft.value.roleId.trim() ||
            !draft.value.name.trim() ||
            !draft.value.title.trim() ||
            !draft.value.summary.trim()
          }
          onClick={() => start("save")}
        >
          Review agent save
        </Button>
        <Button disabled={busy} variant="ghost" onClick={draft.discard}>
          Discard agent changes
        </Button>
        {item ? (
          <Button
            disabled={!available || busy || stale}
            onClick={() => start(item.lifecycleStatus === "archived" ? "restore" : "archive")}
          >
            {item.lifecycleStatus === "archived" ? "Review agent restore" : "Review agent archive"}
          </Button>
        ) : null}
      </div>
      {item ? (
        <TechnicalDetails staticHeading label="Profile provenance and diagnostics">
          <p>
            Profile: {item.agentId} · Updated {item.updatedAt}
          </p>
          <p>
            Definition: {item.richDefinitionId ?? "No imported definition"} ·{" "}
            {item.richDefinitionParseStatus ?? "No parser result"}
          </p>
          <p>
            {plural(item.activeSessions, "active conversation")} · Runtime {item.status}
          </p>
        </TechnicalDetails>
      ) : null}
      <Dialog
        open={Boolean(review)}
        onOpenChange={(open) => {
          if (!open && !busy) setReview(undefined);
        }}
        title="Review agent profile"
        description="This changes the profile across all workspaces. Tasks already assigned keep their original instructions."
      >
        <div className="grid gap-3">
          <p className="wrap-anywhere font-medium">{review?.draft.name}</p>
          {review?.action === "save" ? (
            review.draft.specialist ? (
              <details className="min-w-0 text-sm">
                <summary className="cursor-pointer py-2 font-medium">Review specialist instructions</summary>
                <p className="wrap-anywhere whitespace-pre-wrap text-fg-secondary">
                  {renderSpecialistInstructions(AgentSpecialistSchema.parse(review.draft.specialist))}
                </p>
              </details>
            ) : review.item?.specialist ? (
              <p>Remove this role’s specialist instructions for future tasks.</p>
            ) : null
          ) : null}
          <Callout announce={false} tone="warning">
            {review?.action === "archive"
              ? "Archive removes this profile from active selection while retaining its records."
              : review?.action === "restore"
                ? "Restoring makes this profile available for new tasks."
                : "The selected model can read these instructions when you delegate work. Keep private details out. Tool access and approval rules stay the same."}
          </Callout>
          {outcome ? (
            <Callout tone={outcome.error ? "error" : "info"}>{outcome.text}</Callout>
          ) : changedReview ? (
            <Callout tone="warning">The profile changed during review. Refresh before proceeding.</Callout>
          ) : null}
          <Button
            variant="primary"
            loading={busy}
            disabled={busy || Boolean(outcome) || changedReview || !available}
            onClick={() => void confirm()}
          >
            Confirm agent change
          </Button>
        </div>
      </Dialog>
      {leave.dialog}
    </section>
  );
}
