import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useInspector } from "../../app/inspector";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isInstallWideApproval } from "@goatcitadel/contracts";
import { fetchApproval } from "@goatcitadel/mission-control-shared/api/approvals";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { ScopeSwitcher } from "../../app/ScopeSwitcher";
import { useWorkspaceNameLookup } from "../../data/use-workspace-name";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { InboxApprovalDetail } from "./InboxApprovalDetail";
import { nullWhenMissing } from "./inbox-record-read";

/**
 * An exact `?approvalId=` link opens its record in the inspector, as selecting an Inbox row does (IN-N07), so the
 * page never shows a second decision bar for one record. The inspector keeps the record-scope checks below. Once the
 * inspector is closed (Escape, Close, or a dismissed phone sheet) the page offers one way back to it.
 */
export function LinkedApproval({ approvalId }: { approvalId: string }) {
  const { open, content } = useInspector();
  const source = `inbox:approval:${approvalId}`;
  useEffect(() => {
    open({ source, title: "Linked approval", body: <LinkedApprovalDetail approvalId={approvalId} /> });
  }, [open, approvalId, source]);
  const showing = content?.source === source;
  const wasShowing = useRef(false);
  const reopen = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The inspector opened from the URL, so it has no opener to hand focus back to. When it closes and focus is
    // left on the page body, keyboard users land on the way back instead.
    const active = document.activeElement;
    if (wasShowing.current && !showing && (!active || active === document.body)) reopen.current?.focus();
    wasShowing.current = showing;
  }, [showing]);
  if (showing) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
      <span>This link points to one approval.</span>
      <Button
        ref={reopen}
        size="sm"
        onClick={() =>
          open({ source, title: "Linked approval", body: <LinkedApprovalDetail approvalId={approvalId} /> })
        }
      >
        Open linked approval
      </Button>
    </div>
  );
}

/** Resolve a canonical record, including records outside the bounded pending projection. */
export function LinkedApprovalDetail({ approvalId }: { approvalId: string }) {
  const { search, hash } = useCockpitRoute();
  const { activeWorkspaceId, activeCitadelId } = useUiPreferences();
  const workspaceName = useWorkspaceNameLookup(activeCitadelId);
  const workspaceId = activeWorkspaceId ?? "default";
  const installation = getGatewayApiBaseUrl();
  const access = useProjectAccess(workspaceId);
  const [scopeOpen, setScopeOpen] = useState(false);
  const query = useQuery({
    queryKey: ["approvals", "linked-record", installation, workspaceId, approvalId, access.identity],
    // This endpoint enforces actor authorization even without a workspace filter.
    queryFn: ({ signal }) => nullWhenMissing(fetchApproval(approvalId, { signal })),
    staleTime: 0,
  });
  if (query.isPending || (query.isFetching && !query.data)) return <p role="status">Loading the linked approval…</p>;
  if (query.isError) return <p role="alert">{describeApiError(query.error).summary}</p>;
  const approval = query.data;
  const recordWorkspace = approval?.linkage?.workspaceId;
  const installWide = approval ? isInstallWideApproval(approval) : false;
  // Read by its id alone, so it is known to be waiting; a read scoped to a workspace would only say it is missing.
  const waitingNowhere = approval?.status === "pending" && !installWide && !recordWorkspace;
  if (!approval || waitingNowhere)
    return (
      <p role="status">
        {waitingNowhere
          ? "This approval is still waiting, but its record names no workspace, so it cannot be reviewed or decided here."
          : "Approval not found."}
      </p>
    );
  const parameters = new URLSearchParams(search);
  parameters.set("approvalId", approvalId);
  if (recordWorkspace) parameters.set("workspaceId", recordWorkspace);
  const href = `/inbox?${parameters}${hash}`;
  if (recordWorkspace && recordWorkspace !== workspaceId)
    return (
      <section className="space-y-3" aria-label="Approval workspace review">
        <p>
          This approval belongs to {workspaceName(recordWorkspace) ?? "another workspace"}. Review and select that
          workspace before opening its details.
        </p>
        <Button onClick={() => setScopeOpen(true)}>Review workspace</Button>
        <ScopeSwitcher hideTrigger open={scopeOpen} onOpenChange={setScopeOpen} destination={href} />
      </section>
    );
  const runId = parameters.get("runId")?.trim();
  const sessionId = runId ? parameters.get("sessionId")?.trim() : undefined;
  const linkage = approval.linkage;
  const runMismatch = Boolean(runId && linkage?.runId !== runId && linkage?.durableRunId !== runId);
  const sessionMismatch = Boolean(sessionId && linkage?.sessionId && linkage.sessionId !== sessionId);
  if (runMismatch || sessionMismatch) {
    const recordParameters = new URLSearchParams(parameters);
    recordParameters.delete("runId");
    recordParameters.delete("sessionId");
    return (
      <section aria-label="Approval outside this run" className="space-y-3">
        <p role="status">
          This approval does not match the selected run or session filter. Use Inspect approval record to open it
          without the filter.
        </p>
        <NativeOwnerLink
          scope={[access.identity, approvalId, runId, sessionId]}
          href={`/inbox?${recordParameters}${hash}`}
          className="inline-block text-sm text-accent hover:underline"
        >
          Inspect approval record
        </NativeOwnerLink>
      </section>
    );
  }
  return (
    <InboxApprovalDetail
      workspaceId={workspaceId}
      ownerChecking={query.isFetching}
      item={{
        id: `approval:${approvalId}`,
        kind: "approval",
        group: "needs_decision",
        title: "Linked approval",
        summary: "Review the current approval",
        createdAt: approval.createdAt,
        // An approval of no workspace (a skill change, a device access request) is shown as the Inbox lists it: read
        // and decided without one.
        source: { workspaceId, approvalId, ...(installWide ? { installWide: true as const } : {}) },
        href,
      }}
    />
  );
}
