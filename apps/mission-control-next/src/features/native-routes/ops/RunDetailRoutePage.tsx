import { DetailInspector } from "../../../components/DetailInspector";
/* eslint-disable max-lines -- RunDetailRoutePage centralizes run evidence, replay checkpoints, exports, and trace panels until the Ops evidence surface is split. */
import { useEffect, useRef, useState } from "react";
import { ClipboardCopy, FileText, GitBranch, RefreshCw, ShieldCheck } from "lucide-react";
import {
  exportObserveRunTrace,
  fetchEvidenceReceipt,
  fetchObserveRunTrace,
  fetchOrchestrationRunTrace,
  verifyEvidenceReceipt,
  type EvidenceReceipt,
  type EvidenceReceiptVerification,
} from "@goatcitadel/mission-control-shared/api/client";
import { NativeCard, NativeGrid, NativeList, NativePageFrame } from "../NativeRoutePageLayout";
import { EmptyState, ErrorState, NativeButton, NoticeBanner, StatusChip } from "../primitives";
import { routeKicker } from "@next/app/route-model";
import type { NativeRoutePagesProps } from "../types";
import { formatDateTime, nativeLoad, nativeLoadIssues, truncateText, useAsyncLoad } from "../shared/native-helpers";
import { LibraryCodeBlock, LibraryLoadWarnings, LibraryMetricGrid } from "../shared/library-primitives";
import type { ReviewRunRecord } from "@goatcitadel/contracts";
import { fetchStructuredReviewRun } from "@goatcitadel/mission-control-shared/api/review-readiness";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import {
  describeApiError,
  describeEvidenceReceiptError,
} from "@goatcitadel/mission-control-shared/api/describe-api-error";

type NativeListItem = { title: string; meta?: string; body?: string };
type RunTracePayload = Record<string, unknown>;

interface RunDetailModel {
  runId: string;
  status: string;
  mode: string;
  provider: string;
  model: string;
  requestSummary?: string;
  requestedAt?: string;
  finishedAt?: string;
  sessionId?: string;
  turnId?: string;
  sourceSurface?: string;
  toolAutonomy: string;
  memoryWarning?: string;
  artifacts: NativeListItem[];
  timeline: NativeListItem[];
  memoryContext: NativeListItem[];
  tools: NativeListItem[];
  approvals: NativeListItem[];
  sideEffects: NativeListItem[];
  errors: NativeListItem[];
  evidenceStates: NativeListItem[];
  exportLinks: NativeListItem[];
  orchestrationDecisions: NativeListItem[];
  orchestrationPrompts: NativeListItem[];
  orchestrationModels: NativeListItem[];
  orchestrationPolicies: NativeListItem[];
  orchestrationLineage: NativeListItem[];
  orchestrationWaits: NativeListItem[];
  orchestrationFailures: NativeListItem[];
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  costSource?: string;
  latencyMs?: number;
  replayAvailable: boolean;
  resumeAvailable: boolean;
  replayReason: string;
  replayAuditItems: NativeListItem[];
  recoveryState?: string;
  raw: unknown;
}

export function RunDetailRoutePage(props: NativeRoutePagesProps) {
  return <SelectedRunDetailPage key={props.activeWorkspaceId + ":" + (props.route.runId ?? "none")} {...props} />;
}
function SelectedRunDetailPage({ route, activeWorkspaceId, activeWorkspaceName, navigate }: NativeRoutePagesProps) {
  const [runView, setRunView] = useState<"overview" | "timeline" | "evidence" | "recovery">("overview");
  const [supportPanel, setSupportPanel] = useState<"receipt" | "exports" | null>(null);
  const receiptSequence = useRef(0);
  useEffect(() => {
    const sequence = receiptSequence;
    return () => {
      sequence.current++;
    };
  }, []);
  const runId = route.runId?.trim();
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [downloadingReceipt, setDownloadingReceipt] = useState(false);
  const [receiptNotice, setReceiptNotice] = useState<string | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [receiptInspection, setReceiptInspection] = useState<{
    loading: boolean;
    receipt: EvidenceReceipt | null;
    verification: EvidenceReceiptVerification | null;
  }>({ loading: false, receipt: null, verification: null });
  const { loading, error, data, reload } = useAsyncLoad(async () => {
    if (!runId) {
      return {
        issues: [],
        trace: buildEmptyRunTrace("unknown"),
      };
    }
    const trace = await nativeLoad(
      "Run trace",
      fetchObserveRunTrace(runId).then((value) => value as unknown as RunTracePayload),
      buildEmptyRunTrace(runId),
    );
    const structuredReview = runId.startsWith("review-")
      ? await fetchStructuredReviewRun(runId).catch(() => null)
      : null;
    return {
      issues: nativeLoadIssues([trace]),
      trace: trace.data,
      structuredReview,
    };
  }, [activeWorkspaceId, runId]);
  const orchestrationRunId = data?.trace ? getLinkedOrchestrationRunId(data.trace) : null;
  const wantsOrchestration = runView === "evidence" || runView === "recovery";
  const orchestration = useAsyncLoad(async () => {
    if (!wantsOrchestration || !orchestrationRunId) return { id: orchestrationRunId, issues: [], trace: null };
    const result = await nativeLoad(
      "Orchestration evidence",
      fetchOrchestrationRunTrace(orchestrationRunId, { workspaceId: activeWorkspaceId }),
      null,
    );
    return { id: orchestrationRunId, issues: nativeLoadIssues([result]), trace: result.data };
  }, [activeWorkspaceId, orchestrationRunId, wantsOrchestration]);
  const detail = buildRunDetailModel(
    data?.trace ?? buildEmptyRunTrace(runId ?? "unknown"),
    runId ?? "unknown",
    orchestration.data?.id === orchestrationRunId ? (orchestration.data?.trace ?? null) : null,
  );

  const copyTraceExport = async () => {
    if (!runId) {
      return;
    }
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      setExportError("Clipboard export is not available in this environment.");
      setExportNotice(null);
      return;
    }
    setExporting(true);
    setExportError(null);
    setExportNotice(null);
    try {
      const exported = await exportObserveRunTrace(runId);
      await navigator.clipboard.writeText(exported.content);
      setExportNotice(`Copied trace export ${exported.filename}.`);
    } catch (err) {
      setExportError(describeApiError(err).summary);
    } finally {
      setExporting(false);
    }
  };

  const downloadEvidenceReceipt = async () => {
    if (!runId) {
      return;
    }
    if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setReceiptError("Receipt download is not available in this environment.");
      setReceiptNotice(null);
      return;
    }
    setDownloadingReceipt(true);
    setReceiptError(null);
    setReceiptNotice(null);
    let objectUrl: string | null = null;
    try {
      const receipt = await fetchEvidenceReceipt(runId);
      const filename = `evidence-receipt-${runId}.json`;
      const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" });
      objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setReceiptNotice(`Downloaded signed evidence receipt ${filename}.`);
    } catch (err) {
      setReceiptError(describeEvidenceReceiptError(err));
    } finally {
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
      setDownloadingReceipt(false);
    }
  };

  const inspectEvidenceReceipt = async () => {
    if (!runId || receiptInspection.loading) return;
    setSupportPanel("receipt");
    const sequence = ++receiptSequence.current;
    setReceiptInspection({ loading: true, receipt: null, verification: null });
    setReceiptError(null);
    setReceiptNotice(null);
    try {
      const receipt = await fetchEvidenceReceipt(runId);
      const verification = await verifyEvidenceReceipt(receipt);
      if (sequence !== receiptSequence.current) return;
      setReceiptInspection({ loading: false, receipt, verification });
    } catch (err) {
      if (sequence !== receiptSequence.current) return;
      setReceiptInspection({ loading: false, receipt: null, verification: null });
      setReceiptError(describeEvidenceReceiptError(err));
    }
  };

  if (!runId) {
    return (
      <NativePageFrame
        area="ops"
        kicker={routeKicker(route)}
        title="Run detail"
        description={`Inspect canonical execution and evidence for ${activeWorkspaceName} after selecting a run.`}
        loading={false}
        error={null}
      >
        <EmptyState
          icon={<FileText size={24} />}
          title="No run selected"
          description="Choose a run from Sessions, Activity, or another linked evidence surface to inspect its trace."
          primaryAction={
            <NativeButton
              variant="default"
              onClick={() => navigate({ area: "ops", section: "sessions", theme: route.theme })}
            >
              Browse runs
            </NativeButton>
          }
        />
      </NativePageFrame>
    );
  }

  return (
    <NativePageFrame
      area="ops"
      kicker={routeKicker(route)}
      title={runId ? `Run ${runId}` : "Run detail"}
      description={`Operator-visible request, execution, evidence, and recovery posture for ${activeWorkspaceName}.`}
      loading={loading && !data}
      error={error}
      metrics={[
        { label: "Status", value: detail.status },
        { label: "Mode", value: detail.mode },
        { label: "Provider", value: detail.provider },
        { label: "Artifacts", value: String(detail.artifacts.length) },
      ]}
      actions={
        <>
          {detail.sessionId ? (
            <NativeButton
              onClick={() =>
                navigate({ area: "chat", sessionId: detail.sessionId, turnId: detail.turnId, theme: route.theme })
              }
            >
              Open in Chat
            </NativeButton>
          ) : null}
          <NativeButton
            variant="outline"
            onClick={() => void inspectEvidenceReceipt()}
            disabled={!runId || receiptInspection.loading}
          >
            <ShieldCheck size={16} />
            {receiptInspection.loading ? "Verifying receipt..." : "Inspect signed receipt"}
          </NativeButton>
          <NativeButton variant="outline" onClick={() => setSupportPanel("exports")}>
            Exports
          </NativeButton>
          <NativeButton variant="ghost" onClick={() => void reload()}>
            <RefreshCw size={16} />
            Refresh
          </NativeButton>
        </>
      }
    >
      <LibraryLoadWarnings
        issues={[...(data?.issues ?? []), ...(wantsOrchestration ? (orchestration.data?.issues ?? []) : [])]}
        onRetry={async () => {
          await reload();
          await orchestration.reload();
        }}
      />
      {receiptNotice ? <NoticeBanner tone="success" message={receiptNotice} /> : null}
      {receiptError ? <ErrorState size="inline" description={receiptError} /> : null}
      {exportNotice ? <NoticeBanner tone="success" message={exportNotice} /> : null}
      {exportError ? <ErrorState size="inline" description={exportError} /> : null}
      <div className="mc-next-runtime-actions">
        <StatusChip tone={/failed|blocked|cancelled/.test(detail.status) ? "warning" : "neutral"}>
          {detail.status}
        </StatusChip>
        {detail.evidenceStates.length ? (
          <NativeButton variant="outline" onClick={() => setRunView("evidence")}>
            {detail.evidenceStates.length} evidence groups need review
          </NativeButton>
        ) : null}
        {detail.memoryWarning ? <span>{detail.memoryWarning}</span> : null}
      </div>
      <div className="mc-next-settings-filter-bar" role="group" aria-label="Run detail views">
        {(["overview", "timeline", "evidence", "recovery"] as const).map((view) => (
          <NativeButton key={view} variant="ghost" aria-pressed={runView === view} onClick={() => setRunView(view)}>
            {view === "overview"
              ? "Overview"
              : view === "timeline"
                ? "Timeline"
                : view === "evidence"
                  ? "Evidence"
                  : "Recovery"}
          </NativeButton>
        ))}
      </div>
      <NativeGrid className="mc-next-run-detail-grid">
        {runView === "overview" ? (
          <>
            {data?.structuredReview ? (
              <NativeCard
                title="Structured review findings"
                subtitle={
                  data.structuredReview.project
                    ? `From the code review of ${data.structuredReview.project.name}. Open that project in Chat to handle them.`
                    : "Read-only reviewer output tied to the frozen SHA and diff hash. Fixes still require an approved Code Mode run and follow-up review evidence."
                }
                stats={[
                  { label: "Status", value: data.structuredReview.status },
                  { label: "Findings", value: String(data.structuredReview.findings.length) },
                  { label: "Reviewed SHA", value: data.structuredReview.reviewedSha.slice(0, 12), technical: true },
                  {
                    label: "Preflight",
                    value: data.structuredReview.preflight
                      ? describePreflight(data.structuredReview.preflight)
                      : "External import",
                  },
                ]}
              >
                <NativeList
                  density="compact"
                  items={data.structuredReview.findings.map((finding) => ({
                    title: `${finding.severity.toUpperCase()} · ${finding.title}`,
                    meta: `${finding.status} · confidence ${finding.confidence}% · ${finding.fixClass} · owner ${finding.ownerRole ?? "unassigned"}`,
                    body: [
                      finding.whyItMatters,
                      finding.suggestedFix ? `Suggested fix: ${finding.suggestedFix}` : undefined,
                      finding.verificationEvidence?.length
                        ? `Verification: ${finding.verificationEvidence.join(", ")}`
                        : finding.requiresVerification && !data.structuredReview?.project
                          ? "Verification evidence required before closure."
                          : undefined,
                      finding.followUpReviewRunId ? `Follow-up review: ${finding.followUpReviewRunId}` : undefined,
                    ]
                      .filter(Boolean)
                      .join(" "),
                  }))}
                  emptyLabel="The review completed without persisted findings."
                  maxHeight="min(52vh, 32rem)"
                />
              </NativeCard>
            ) : null}
            <NativeCard
              title="Request"
              subtitle="The requested work and runtime linkage when the trace projection includes it."
              stats={[
                { label: "Run", value: detail.runId, technical: true },
                { label: "Session", value: detail.sessionId ?? "Unknown", technical: true },
              ]}
            >
              <RunSummary detail={detail} />
            </NativeCard>
            {detail.errors.length ? (
              <NativeCard
                title="Errors"
                subtitle="Failures and warnings are displayed without assuming a retry path."
                className={detail.errors.length > 0 ? "mc-next-run-detail-attention" : undefined}
              >
                <NativeList
                  density="compact"
                  items={detail.errors}
                  emptyLabel="No errors are attached to this run."
                  maxHeight="min(38vh, 24rem)"
                />
              </NativeCard>
            ) : null}
            <NativeCard title="Cost and latency" subtitle="Provider usage and timing only when the trace reports it.">
              <LibraryMetricGrid
                items={[
                  { label: "Input", value: formatCount(detail.inputTokens), meta: "tokens" },
                  { label: "Output", value: formatCount(detail.outputTokens), meta: "tokens" },
                  { label: "Cost", value: formatCost(detail.costUsd), meta: detail.costSource ?? "source unknown" },
                  { label: "Latency", value: formatDuration(detail.latencyMs), meta: "overall" },
                ]}
              />
            </NativeCard>
          </>
        ) : runView === "timeline" ? (
          <NativeCard
            title="Timeline"
            subtitle="Recorded trace and durable events, shown as evidence rather than inference."
          >
            <NativeList
              density="compact"
              items={detail.timeline}
              emptyLabel="No timeline events are attached to this trace yet."
              maxHeight="min(46vh, 28rem)"
            />
          </NativeCard>
        ) : runView === "recovery" ? (
          <>
            <NativeCard
              title="Replay and resume posture"
              subtitle="This panel reports available evidence; it does not start replay."
            >
              <div className="mc-next-approvals-chip-row">
                <StatusChip tone={detail.replayAvailable ? "success" : "muted"}>
                  {detail.replayAvailable ? "Replay evidence recorded" : "Replay not exposed"}
                </StatusChip>
                <StatusChip tone={detail.resumeAvailable ? "warning" : "muted"}>
                  {detail.resumeAvailable ? "Resume available" : "No resume action exposed"}
                </StatusChip>
                {detail.recoveryState ? <StatusChip tone="warning">{detail.recoveryState}</StatusChip> : null}
              </div>
              <p className="mc-next-approvals-summary">{detail.replayReason}</p>
              <p className="mc-next-approvals-summary">Replay audit checkpoints</p>
              <NativeList
                density="compact"
                items={detail.replayAuditItems}
                emptyLabel="No replay audit checkpoint evidence is attached to this run."
                maxHeight="min(32vh, 18rem)"
              />
              {detail.sessionId && detail.turnId && isStableSurface(detail.sourceSurface) ? (
                <NativeButton
                  variant="secondary"
                  onClick={() =>
                    navigate({
                      area: detail.sourceSurface as "chat" | "cowork" | "code",
                      sessionId: detail.sessionId,
                      turnId: detail.turnId,
                      runId: detail.runId,
                      theme: route.theme,
                    })
                  }
                >
                  <GitBranch size={16} />
                  Open source thread
                </NativeButton>
              ) : null}
            </NativeCard>
            <NativeCard
              title="Orchestration decisions"
              subtitle="Decision trace events from the durable orchestration layer when this run has them."
              stats={[
                { label: "Decisions", value: String(detail.orchestrationDecisions.length) },
                { label: "Policies", value: String(detail.orchestrationPolicies.length) },
              ]}
            >
              <NativeList
                density="compact"
                items={detail.orchestrationDecisions}
                emptyLabel="No orchestration decision trace is attached to this run."
                maxHeight="min(46vh, 28rem)"
              />
            </NativeCard>
          </>
        ) : (
          <>
            <NativeCard
              title="Evidence availability"
              subtitle="Missing or unavailable trace groups stay visible without relying on raw JSON."
            >
              <NativeList
                density="compact"
                items={detail.evidenceStates}
                emptyLabel="No missing, unknown, or error-qualified evidence groups need attention."
                maxHeight="min(34vh, 20rem)"
              />
            </NativeCard>
            <details>
              <summary>Tools and approvals</summary>
              <NativeCard
                title="Tools and approvals"
                subtitle="Tool calls and approval checkpoints recorded for this run."
              >
                <NativeList
                  density="compact"
                  items={detail.tools}
                  emptyLabel="No tool calls are attached to this run."
                  maxHeight="min(42vh, 26rem)"
                />
                <NativeList
                  density="compact"
                  items={detail.approvals}
                  emptyLabel="No approval checkpoints are attached to this run."
                />
              </NativeCard>
            </details>
            <details>
              <summary>Artifacts</summary>
              <NativeCard title="Artifacts" subtitle="Generated outputs linked to this run.">
                <NativeList
                  density="compact"
                  items={detail.artifacts}
                  emptyLabel="No artifacts are attached to this run."
                  maxHeight="min(42vh, 26rem)"
                />
              </NativeCard>
            </details>
            <details>
              <summary>Side effects</summary>
              <NativeCard title="Side effects" subtitle="External effects stay explicit, including audit-only effects.">
                <NativeList
                  density="compact"
                  items={detail.sideEffects}
                  emptyLabel="No side effects are attached to this run."
                  maxHeight="min(42vh, 26rem)"
                />
              </NativeCard>
            </details>
            <details>
              <summary>Memory and context</summary>
              <NativeCard title="Memory and context" subtitle="Memory use is shown only when the trace records it.">
                {detail.memoryContext.length === 0 ? (
                  <EmptyState size="compact" title="No memory/context evidence is attached to this trace." />
                ) : (
                  <NativeList
                    density="compact"
                    items={detail.memoryContext}
                    emptyLabel="No memory/context evidence is attached to this trace."
                    maxHeight="min(42vh, 26rem)"
                  />
                )}
                {detail.memoryWarning ? (
                  <ErrorState size="inline" tone="caution" description={detail.memoryWarning} />
                ) : null}
              </NativeCard>
            </details>
            <details>
              <summary>Orchestration evidence</summary>
              <NativeCard
                title="Orchestration evidence"
                subtitle="Prompt hashes, model choices, policy gates, lineage, waits, resumes, and failures."
                className={detail.orchestrationFailures.length > 0 ? "mc-next-run-detail-attention" : undefined}
              >
                <NativeList
                  density="compact"
                  items={[
                    ...detail.orchestrationPrompts,
                    ...detail.orchestrationModels,
                    ...detail.orchestrationPolicies,
                    ...detail.orchestrationLineage,
                    ...detail.orchestrationWaits,
                    ...detail.orchestrationFailures,
                  ]}
                  emptyLabel="No orchestration evidence fields are attached to this run."
                  maxHeight="min(46vh, 28rem)"
                />
              </NativeCard>
            </details>{" "}
            <details className="mc-next-approvals-details">
              <summary>
                <FileText size={16} />
                Expert raw trace (diagnostic)
              </summary>
              <p className="mc-next-approvals-summary">
                This raw JSON is diagnostic and non-canonical. Raw IDs and refs are not trusted effect evidence; the
                semantic panels and signed canonical owner receipts are authoritative.
              </p>
              <LibraryCodeBlock label="Trace JSON">{JSON.stringify(detail.raw, null, 2)}</LibraryCodeBlock>
            </details>
          </>
        )}
      </NativeGrid>
      <DetailInspector
        open={supportPanel !== null}
        title={supportPanel === "receipt" ? "Signed evidence receipt" : "Exports"}
        onClose={() => setSupportPanel(null)}
      >
        {supportPanel === "receipt" ? (
          <NativeCard
            title="Signed evidence receipt"
            subtitle="Built and verified on demand through the Gateway's existing receipt endpoints."
            className={
              receiptInspection.verification && !receiptInspection.verification.valid
                ? "mc-next-run-detail-attention"
                : "mc-next-run-receipt-card"
            }
          >
            {receiptInspection.receipt && receiptInspection.verification ? (
              <div className="mc-next-run-receipt-inspector">
                <div className="mc-next-run-receipt-verdict">
                  <div>
                    <span>Verification</span>
                    <strong>{receiptInspection.verification.valid ? "Signature valid" : "Verification failed"}</strong>
                  </div>
                  <StatusChip tone={receiptInspection.verification.valid ? "success" : "critical"}>
                    {receiptInspection.verification.valid ? "Verified" : "Untrusted"}
                  </StatusChip>
                </div>
                <dl>
                  <div>
                    <dt>Outcome</dt>
                    <dd>{receiptInspection.receipt.manifest.lineage.outcome}</dd>
                  </div>
                  <div>
                    <dt>Generated</dt>
                    <dd>{formatDateTime(receiptInspection.receipt.manifest.generatedAt)}</dd>
                  </div>
                  <div>
                    <dt>Approvals</dt>
                    <dd>{receiptInspection.receipt.manifest.approvalEffects.length}</dd>
                  </div>
                  <div>
                    <dt>Side effects</dt>
                    <dd>{receiptInspection.receipt.manifest.sideEffects.length}</dd>
                  </div>
                  <div>
                    <dt>Artifacts</dt>
                    <dd>{receiptInspection.receipt.manifest.artifacts.length}</dd>
                  </div>
                  <div>
                    <dt>Signature</dt>
                    <dd>{receiptInspection.receipt.signatureAlgorithm}</dd>
                  </div>
                </dl>
                {receiptInspection.verification.reasons.length > 0 ? (
                  <ul className="mc-next-run-receipt-reasons">
                    {receiptInspection.verification.reasons.map((reason, index) => (
                      <li key={`${reason}-${index}`}>{reason}</li>
                    ))}
                  </ul>
                ) : (
                  <p>The Gateway verified the posted receipt without reporting integrity failures.</p>
                )}
                <details className="mc-next-run-receipt-raw">
                  <summary>Expert receipt payload</summary>
                  <LibraryCodeBlock label="Signed receipt JSON">
                    {JSON.stringify(receiptInspection.receipt, null, 2)}
                  </LibraryCodeBlock>
                </details>
              </div>
            ) : (
              <EmptyState
                size="compact"
                title="Receipt not loaded"
                description="Inspect the signed receipt when you need integrity, lineage, approval, side-effect, and artifact proof."
              />
            )}
          </NativeCard>
        ) : (
          <>
            <div className="mc-next-runtime-actions">
              {" "}
              <NativeButton
                variant="secondary"
                onClick={() => void downloadEvidenceReceipt()}
                disabled={!runId || downloadingReceipt}
              >
                <ShieldCheck size={16} />
                {downloadingReceipt ? "Preparing receipt..." : "Download evidence receipt"}
              </NativeButton>
              <NativeButton variant="secondary" onClick={() => void copyTraceExport()} disabled={!runId || exporting}>
                <ClipboardCopy size={16} />
                {exporting ? "Exporting..." : "Copy trace export"}
              </NativeButton>
            </div>
            <NativeCard
              title="Trace and SIEM exports"
              subtitle="Stable Gateway routes for raw trace, export bundle, trust report, and SIEM NDJSON handoff."
            >
              <NativeList
                density="compact"
                items={detail.exportLinks}
                emptyLabel="No export links can be derived without a run id."
                maxHeight="min(34vh, 20rem)"
              />
            </NativeCard>
          </>
        )}
      </DetailInspector>
    </NativePageFrame>
  );
}

function describePreflight(preflight: NonNullable<ReviewRunRecord["preflight"]>): string {
  const { estimatedReviewCalls, costBudgetUsd } = preflight;
  const limit = costBudgetUsd === undefined ? "no limit" : `$${costBudgetUsd.toFixed(2)} cap`;
  return `${plural(estimatedReviewCalls, "call")} / ${limit}`;
}

function RunSummary({ detail }: { detail: RunDetailModel }) {
  return (
    <div className="mc-next-approvals-inspector">
      <div className="mc-next-approvals-chip-row">
        <StatusChip
          tone={detail.status === "failed" ? "critical" : detail.status === "completed" ? "success" : "warning"}
        >
          {detail.status}
        </StatusChip>
        <StatusChip tone="default">{detail.mode}</StatusChip>
        <StatusChip tone="muted">{detail.provider}</StatusChip>
        <StatusChip tone="muted">{detail.model}</StatusChip>
      </div>
      <p className="mc-next-approvals-summary">
        {detail.requestSummary ? truncateText(detail.requestSummary, 420) : "The trace did not include request text."}
      </p>
      <ul className="mc-next-approvals-compact-list">
        <li>Requested: {formatDateTime(detail.requestedAt)}</li>
        <li>Finished: {formatDateTime(detail.finishedAt)}</li>
        <li>Tool autonomy: {detail.toolAutonomy}</li>
      </ul>
    </div>
  );
}

function buildEmptyRunTrace(runId: string): RunTracePayload {
  return {
    runId,
    status: "unknown",
    request: {
      summary: "Trace projection is not available yet.",
    },
  };
}

function getLinkedOrchestrationRunId(trace: RunTracePayload): string | undefined {
  const run = readRecord(trace, "run") ?? readRecord(trace, "durableRun");
  if (readString(run?.workflowKey) !== "orchestration.plan.execute") {
    return undefined;
  }
  const payload = readRecord(run, "payload");
  const orchestrationMetadata = readRecord(readRecord(run, "metadata"), "orchestration");
  return readString(payload?.orchestrationRunId) ?? readString(orchestrationMetadata?.runId);
}

function buildRunDetailModel(raw: unknown, fallbackRunId: string, orchestrationRaw: unknown = null): RunDetailModel {
  const record = asRecord(raw) ?? {};
  const orchestrationTrace = asRecord(orchestrationRaw);
  const run = readRecord(record, "run") ?? readRecord(record, "durableRun");
  const trace = readRecord(record, "trace");
  const request = readRecord(record, "request");
  const thread = readRecord(record, "thread");
  const lifecycle = readRecord(record, "lifecycle");
  const lifecycleResponse = lifecycle ? readRecord(lifecycle, "response") : undefined;
  const turns = [...readArray(thread?.turns), ...readArray(lifecycleResponse?.turns)];
  const firstTurn = asRecord(turns[0]);
  const providerUsage = readRecord(record, "providerUsage");
  const firstProviderUsage = asRecord(readArray(providerUsage?.items)[0]);
  const posture = readRecord(record, "posture");
  const replay = readRecord(record, "replay");
  const postureReplay = posture ? readRecord(posture, "replay") : undefined;
  const postureResume = posture ? readRecord(posture, "resume") : undefined;
  const cost = readRecord(record, "cost");
  const latency = readRecord(record, "latency");
  const provider = readRecord(record, "provider");
  const providerTotals = providerUsage ? readRecord(providerUsage, "totals") : undefined;

  const runId = readString(record.runId) ?? readString(run?.runId) ?? fallbackRunId;
  const requestedAt =
    readString(request?.requestedAt) ??
    readString(trace?.startedAt) ??
    readString(firstTurn?.startedAt) ??
    readString(run?.createdAt);
  const finishedAt = readString(trace?.finishedAt) ?? readString(firstTurn?.finishedAt) ?? readString(run?.finishedAt);
  const requestSurface = readString(request?.surface) ?? readString(firstTurn?.mode);

  return {
    runId,
    status:
      readString(record.status) ??
      readString(trace?.status) ??
      readString(firstTurn?.status) ??
      readString(run?.status) ??
      "unknown",
    mode:
      readString(record.mode) ??
      readString(request?.mode) ??
      readString(trace?.mode) ??
      readString(firstTurn?.mode) ??
      readString(run?.workflowKey) ??
      "unknown",
    provider:
      readString(provider?.effectiveProviderId) ??
      readString(provider?.providerId) ??
      readString(firstProviderUsage?.providerId) ??
      readString(readRecord(firstTurn, "routing")?.effectiveProviderId) ??
      "Unknown",
    model:
      readString(provider?.effectiveModel) ??
      readString(provider?.model) ??
      readString(firstProviderUsage?.model) ??
      readString(readRecord(firstTurn, "routing")?.effectiveModel) ??
      readString(firstTurn?.model) ??
      "Unknown",
    requestSummary: readString(request?.summary) ?? readString(request?.input) ?? readString(request?.prompt),
    requestedAt,
    finishedAt,
    sessionId: readString(request?.sessionId) ?? readString(trace?.sessionId) ?? readString(firstTurn?.sessionId),
    turnId: readString(request?.turnId) ?? readString(trace?.turnId) ?? readString(firstTurn?.turnId),
    sourceSurface: requestSurface,
    toolAutonomy: readString(trace?.effectiveToolAutonomy) ?? "not recorded",
    memoryWarning:
      readString(readRecord(record, "memory")?.skippedReason) ?? readString(readRecord(record, "memoryContext")?.error),
    artifacts: getArtifactItems(record),
    timeline: getTimelineItems(record, trace, firstTurn),
    memoryContext: getMemoryContextItems(record),
    tools: getToolItems(record, trace),
    approvals: getApprovalItems(record, trace),
    sideEffects: getSideEffectItems(record),
    errors: getErrorItems(record, trace, firstTurn, run),
    evidenceStates: getEvidenceStateItems(record),
    exportLinks: getExportLinkItems(runId),
    orchestrationDecisions: getOrchestrationDecisionItems(orchestrationTrace),
    orchestrationPrompts: getOrchestrationPromptItems(orchestrationTrace),
    orchestrationModels: getOrchestrationModelItems(orchestrationTrace),
    orchestrationPolicies: getOrchestrationPolicyItems(orchestrationTrace),
    orchestrationLineage: getOrchestrationLineageItems(orchestrationTrace),
    orchestrationWaits: getOrchestrationWaitItems(orchestrationTrace),
    orchestrationFailures: getOrchestrationFailureItems(orchestrationTrace),
    inputTokens: readNumber(cost?.inputTokens) ?? readNumber(providerTotals?.inputTokens),
    outputTokens: readNumber(cost?.outputTokens) ?? readNumber(providerTotals?.outputTokens),
    costUsd:
      readNumber(cost?.costUsd) ?? readNumber(providerTotals?.costUsd) ?? readNumber(firstProviderUsage?.costUsd),
    costSource: readString(cost?.costSource) ?? readString(firstProviderUsage?.costSource),
    latencyMs:
      readNumber(latency?.durationMs) ??
      readNumber(firstProviderUsage?.latencyMs) ??
      readNumber(readRecord(firstTurn, "completion")?.latencyMs),
    replayAvailable: readBoolean(replay?.replayAvailable) ?? readString(postureReplay?.state) === "available",
    resumeAvailable: readBoolean(replay?.resumeAvailable) ?? readBoolean(postureResume?.eligible) ?? false,
    replayReason:
      readString(replay?.reason) ??
      readString(postureResume?.note) ??
      readString(postureReplay?.note) ??
      readString(run?.recoverySummary) ??
      "No replay or resume claim is made without trace evidence.",
    replayAuditItems: getReplayAuditItems(record),
    recoveryState: readString(run?.recoveryState),
    raw: orchestrationTrace ? { observeTrace: raw, orchestrationTrace } : raw,
  };
}

function getArtifactItems(record: RunTracePayload): NativeListItem[] {
  const artifacts = Array.isArray(record.artifacts)
    ? record.artifacts
    : readArray(readRecord(record, "artifacts")?.items);
  return artifacts.map((item, index) => {
    const artifact = asRecord(item) ?? {};
    const artifactId = readString(artifact.artifactId);
    return {
      title: readString(artifact.title) ?? artifactId ?? `Artifact ${index + 1}`,
      meta: [readString(artifact.kind), readString(artifact.status)].filter(Boolean).join(" · "),
      body: artifactId ? `artifact ${artifactId}` : "Artifact id not recorded.",
    };
  });
}

function getTimelineItems(
  record: RunTracePayload,
  trace?: RunTracePayload,
  firstTurn?: RunTracePayload,
): NativeListItem[] {
  const timeline = Array.isArray(record.timeline)
    ? record.timeline
    : readArray(readRecord(readRecord(record, "durable"), "timeline")?.items);
  const durableEvents = timeline.map((item) => {
    const event = asRecord(item) ?? {};
    return {
      title: readString(event.eventType) ?? "timeline event",
      meta: formatDateTime(readString(event.createdAt)),
      body: [readString(event.stepKey), event.payload ? JSON.stringify(event.payload) : undefined]
        .filter(Boolean)
        .join(" · "),
    };
  });
  if (durableEvents.length > 0) {
    return durableEvents;
  }
  const synthetic: NativeListItem[] = [];
  const startedAt = readString(trace?.startedAt) ?? readString(firstTurn?.startedAt);
  const finishedAt = readString(trace?.finishedAt) ?? readString(firstTurn?.finishedAt);
  const turnId = readString(trace?.turnId) ?? readString(firstTurn?.turnId);
  if (startedAt) {
    synthetic.push({
      title: "turn_started",
      meta: formatDateTime(startedAt),
      body: turnId,
    });
  }
  if (finishedAt) {
    synthetic.push({
      title: "turn_finished",
      meta: formatDateTime(finishedAt),
      body: turnId,
    });
  }
  return synthetic;
}

function getOrchestrationDecisionItems(trace?: RunTracePayload): NativeListItem[] {
  return getOrchestrationDecisions(trace).map((decision) => {
    const details = readRecord(decision, "details");
    const phaseId = readString(decision.phaseId) ?? readString(details?.phaseId);
    return {
      title: readString(decision.kind) ?? readString(decision.eventType) ?? "orchestration decision",
      meta: [
        readString(decision.source),
        readString(decision.eventType) ?? readString(decision.checkpointKind),
        phaseId ? `phase ${phaseId}` : undefined,
        formatDateTime(readString(decision.createdAt)),
      ]
        .filter(Boolean)
        .join(" · "),
      body:
        readString(decision.summary) ??
        [readString(details?.status), readString(details?.model), readString(details?.error)]
          .filter(Boolean)
          .join(" · "),
    };
  });
}

function getOrchestrationPromptItems(trace?: RunTracePayload): NativeListItem[] {
  const prompts = new Map<string, NativeListItem>();
  for (const decision of getOrchestrationDecisions(trace)) {
    const details = readRecord(decision, "details");
    const prompt = readRecord(details, "prompt");
    const promptId = readString(prompt?.promptId);
    const promptVersion = readString(prompt?.promptVersion);
    const promptHash = readString(prompt?.promptHash);
    if (!promptId || !promptHash) {
      continue;
    }
    const key = `${promptId}:${promptVersion ?? "unknown"}:${promptHash}`;
    prompts.set(key, {
      title: `Prompt ${promptId}`,
      meta: [promptVersion ? `version ${promptVersion}` : undefined, promptHash].filter(Boolean).join(" · "),
      body: [
        readString(decision.kind),
        readString(details?.phaseId) ? `phase ${readString(details?.phaseId)}` : undefined,
        readString(details?.model) ? `model ${readString(details?.model)}` : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  return [...prompts.values()];
}

function getOrchestrationModelItems(trace?: RunTracePayload): NativeListItem[] {
  const models = new Map<string, NativeListItem>();
  for (const decision of getOrchestrationDecisions(trace)) {
    const details = readRecord(decision, "details");
    const model = readString(details?.model) ?? readString(details?.selectedModel);
    const provider = readString(details?.providerId) ?? readString(details?.selectedProviderId);
    if (!model && !provider) {
      continue;
    }
    const phaseId = readString(decision.phaseId) ?? readString(details?.phaseId);
    const key = [provider, model, phaseId, readString(decision.kind)].filter(Boolean).join(":");
    models.set(key, {
      title: model ? `Model ${model}` : "Model choice",
      meta: [provider, phaseId ? `phase ${phaseId}` : undefined, readString(decision.kind)].filter(Boolean).join(" · "),
      body: [
        readNumber(details?.costUsd) !== undefined ? `cost ${formatCost(readNumber(details?.costUsd))}` : undefined,
        readNumber(details?.inputTokens) !== undefined
          ? `input ${formatCount(readNumber(details?.inputTokens))}`
          : undefined,
        readNumber(details?.outputTokens) !== undefined
          ? `output ${formatCount(readNumber(details?.outputTokens))}`
          : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  return [...models.values()];
}

function getOrchestrationPolicyItems(trace?: RunTracePayload): NativeListItem[] {
  return getOrchestrationDecisions(trace)
    .filter((decision) => readString(decision.kind) === "policy_checked")
    .map((decision) => {
      const details = readRecord(decision, "details");
      const patchKeys = readArray(details?.patchKeys)
        .map((value) => readString(value))
        .filter((value): value is string => Boolean(value));
      return {
        title: readString(details?.gate) ?? "policy gate",
        meta: [readString(details?.outcome), readString(details?.trigger), readString(details?.entityType)]
          .filter(Boolean)
          .join(" · "),
        body: [
          readString(details?.blockedReason),
          patchKeys.length > 0 ? `patch keys ${patchKeys.join(", ")}` : undefined,
          readBoolean(details?.approvalRequired) ? "approval required" : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    });
}

function getOrchestrationLineageItems(trace?: RunTracePayload): NativeListItem[] {
  return getOrchestrationDecisions(trace).flatMap((decision) => {
    const details = readRecord(decision, "details");
    const childSessionId = readString(details?.childSessionId);
    const childTurnId = readString(details?.childTurnId);
    const childRunId = readString(details?.childRunId);
    if (!childSessionId && !childTurnId && !childRunId) {
      return [];
    }
    return [
      {
        title: readString(details?.phaseId) ? `Child lineage for ${readString(details?.phaseId)}` : "Child lineage",
        meta: readString(decision.kind),
        body: [
          childSessionId ? `session ${childSessionId}` : undefined,
          childTurnId ? `turn ${childTurnId}` : undefined,
          childRunId ? `run ${childRunId}` : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      },
    ];
  });
}

function getOrchestrationWaitItems(trace?: RunTracePayload): NativeListItem[] {
  return getOrchestrationDecisions(trace).flatMap((decision) => {
    const details = readRecord(decision, "details");
    const kind = readString(decision.kind);
    const approvalId = readString(details?.approvalId);
    const resumeRequested = readBoolean(details?.resumeRequested);
    if (kind !== "phase_wait_registered" && kind !== "run_resumed" && !approvalId && !resumeRequested) {
      return [];
    }
    return [
      {
        title: kind === "run_resumed" || resumeRequested ? "Resume evidence" : "Wait evidence",
        meta: [
          kind,
          readString(details?.phaseId) ? `phase ${readString(details?.phaseId)}` : undefined,
          approvalId ? `approval ${approvalId}` : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        body: readString(decision.summary) ?? readString(details?.status),
      },
    ];
  });
}

function getOrchestrationFailureItems(trace?: RunTracePayload): NativeListItem[] {
  return getOrchestrationDecisions(trace).flatMap((decision) => {
    const details = readRecord(decision, "details");
    const kind = readString(decision.kind);
    const error = readString(details?.error) ?? readString(details?.blockedReason);
    if (!error && kind !== "phase_failed" && kind !== "run_failed" && kind !== "run_cancelled") {
      return [];
    }
    return [
      {
        title: kind ?? "orchestration failure",
        meta: [readString(details?.phaseId), readString(details?.status)].filter(Boolean).join(" · "),
        body: error ?? readString(decision.summary) ?? "Failure reason was not recorded.",
      },
    ];
  });
}

function getOrchestrationDecisions(trace?: RunTracePayload): RunTracePayload[] {
  return readArray(trace?.decisions)
    .map((item) => asRecord(item))
    .filter((item): item is RunTracePayload => Boolean(item));
}

function getMemoryContextItems(record: RunTracePayload): NativeListItem[] {
  const memoryItems = readArray(readRecord(record, "memory")?.items);
  const contextItems = readArray(readRecord(record, "context")?.items);
  const memoryContextItems = readArray(readRecord(record, "memoryContext")?.items);
  return [...memoryItems, ...contextItems, ...memoryContextItems].flatMap((item, index) => {
    const entry = asRecord(item) ?? {};
    const label =
      readString(entry.title) ??
      readString(entry.label) ??
      readString(entry.contextId) ??
      readString(entry.id) ??
      `Context item ${index + 1}`;
    const source = readString(entry.source) ?? readString(entry.sourceRef) ?? readString(entry.kind);
    const baseItem = {
      title: label,
      meta: ["context", source, readString(entry.status) ?? readString(readRecord(entry, "quality")?.status)]
        .filter(Boolean)
        .join(" · "),
      body:
        readString(entry.summary) ??
        readString(entry.content) ??
        readString(entry.contextText) ??
        (entry.metadata ? JSON.stringify(entry.metadata) : undefined),
    };
    const citationItems = readArray(entry.citations).map((citation, citationIndex) =>
      buildMemoryCitationItem(citation, label, citationIndex),
    );
    return [baseItem, ...citationItems];
  });
}

function buildMemoryCitationItem(citation: unknown, contextLabel: string, index: number): NativeListItem {
  const entry = asRecord(citation) ?? {};
  const provenance = readRecord(entry, "provenance");
  const sourceRef = readString(entry.sourceRef) ?? readString(entry.candidateId) ?? `citation ${index + 1}`;
  const whyUsed = readString(provenance?.selectionReason) ?? "No selection reason was recorded.";
  const snippet = readString(entry.snippet);
  const matchSignals = readRecord(provenance, "matchSignals");
  const matchSignalText = formatMemoryMatchSignals(matchSignals);
  return {
    title: `Why used: ${sourceRef}`,
    meta: [
      contextLabel,
      readString(entry.sourceType),
      formatScore(readNumber(entry.score)),
      formatMemoryRetrievalStrategy(readString(provenance?.retrievalStrategy)),
      readString(provenance?.freshness),
      readString(provenance?.relationScope),
    ]
      .filter(Boolean)
      .join(" · "),
    body: [whyUsed, matchSignalText, snippet ? truncateText(snippet, 220) : undefined].filter(Boolean).join(" · "),
  };
}

function getToolItems(record: RunTracePayload, trace?: RunTracePayload): NativeListItem[] {
  const tools = Array.isArray(record.tools)
    ? record.tools
    : [...readArray(readRecord(record, "toolCalls")?.items), ...readArray(trace?.toolRuns)];
  return tools.map((item, index) => {
    const tool = asRecord(item) ?? {};
    const approvalId = readString(tool.approvalId);
    const effectTruth = getToolEffectTruthProjection(tool);
    const operationalBody =
      readString(tool.error) ??
      readString(tool.failureGuidance) ??
      (readBoolean(tool.reused) ? `Reused from ${readString(tool.reusedFromToolRunId) ?? "previous run"}` : undefined);
    return {
      title: readString(tool.toolName) ?? readString(tool.toolRunId) ?? `Tool ${index + 1}`,
      meta: [readString(tool.status), approvalId ? `approval ${approvalId}` : undefined, effectTruth?.facts]
        .filter(Boolean)
        .join(" · "),
      body:
        [effectTruth?.guidance, operationalBody, effectTruth?.concreteNote].filter(Boolean).join(" · ") || undefined,
    };
  });
}

function getToolEffectTruthProjection(
  tool: RunTracePayload,
): { facts: string; guidance?: string; concreteNote?: string } | undefined {
  const potentialValue = readString(tool.effectPotential);
  const dispositionValue = readString(tool.effectDisposition);
  const outcomeValue = readString(tool.effectOutcomeKind);
  const evidence = readRecord(tool, "effectEvidence");
  const reason = readString(evidence?.reason);
  if (!potentialValue && !dispositionValue && !outcomeValue && !reason) {
    return undefined;
  }
  const potential = potentialValue === "none" || potentialValue === "unknown" ? potentialValue : "not recorded";
  const disposition = dispositionValue === "none" || dispositionValue === "unknown" ? dispositionValue : "not recorded";
  const outcome =
    outcomeValue === "none" || outcomeValue === "uncertain" || outcomeValue === "concrete" ? outcomeValue : "uncertain";
  const evidenceReason = reason ?? "not recorded";
  const facts = `effect potential ${potential} · disposition ${disposition} · outcome ${outcome} · evidence ${evidenceReason}`;
  const guidance =
    outcome === "uncertain"
      ? "Inspect external or runtime state before retry. Automatic replay is suppressed."
      : undefined;
  return {
    facts,
    guidance,
    concreteNote:
      outcome === "concrete"
        ? "A concrete receipt is reported; verify it against the signed canonical owner receipt before relying on any raw ID."
        : undefined,
  };
}

function getApprovalItems(record: RunTracePayload, trace?: RunTracePayload): NativeListItem[] {
  const approvals = Array.isArray(record.approvals)
    ? record.approvals
    : readArray(readRecord(record, "approvals")?.items);
  const pending = readRecord(trace, "pendingApprovalSummary");
  const allApprovals = pending ? [...approvals, pending] : approvals;
  return allApprovals.map((item, index) => {
    const approval = asRecord(item) ?? {};
    const approvalId = readString(approval.approvalId);
    return {
      title: readString(approval.kind) ?? approvalId ?? `Approval ${index + 1}`,
      meta: [readString(approval.status), readString(approval.riskLevel)].filter(Boolean).join(" · "),
      body: approvalId ? `approval ${approvalId}` : "Approval id not recorded.",
    };
  });
}

function getSideEffectItems(record: RunTracePayload): NativeListItem[] {
  const rawSideEffects = readArray(record.sideEffects);
  const posture = readRecord(record, "posture");
  const postureAudit = posture ? readRecord(posture, "audit") : undefined;
  const sideEffects =
    rawSideEffects.length > 0
      ? rawSideEffects
      : readString(posture?.sideEffectPosture) === "audit_only"
        ? [
            {
              description: "Run trace inspection posture",
              mode: "audit_only",
              status: readString(postureAudit?.state) ?? "available",
              note: readString(postureAudit?.note),
            },
          ]
        : [];
  return sideEffects.map((item, index) => {
    const effect = asRecord(item) ?? {};
    const mode =
      readBoolean(effect.auditOnly) || readString(effect.mode) === "audit_only"
        ? "Audit-only"
        : (readString(effect.mode) ?? "Recorded");
    return {
      title:
        readString(effect.description) ??
        readString(effect.effectKind) ??
        readString(effect.kind) ??
        `Side effect ${index + 1}`,
      meta: [mode, readString(effect.status), readString(effect.targetKind)].filter(Boolean).join(" · "),
      body: [
        readString(effect.targetId) ? `target ${readString(effect.targetId)}` : undefined,
        readString(effect.error) ?? readString(effect.note),
      ]
        .filter(Boolean)
        .join(" · "),
    };
  });
}

function getReplayAuditItems(record: RunTracePayload): NativeListItem[] {
  const checkpoints = readArray(readRecord(readRecord(record, "durable"), "checkpoints")?.items);
  const items: NativeListItem[] = [];
  for (const checkpoint of checkpoints) {
    const checkpointRecord = asRecord(checkpoint) ?? {};
    const state =
      readRecord(checkpointRecord, "state") ?? readRecord(checkpointRecord, "checkpointState") ?? checkpointRecord;
    if (readString(state.workflow) !== "external_side_effect.replay") {
      continue;
    }
    const auditRows = readArray(state.replayAuditResults).length
      ? readArray(state.replayAuditResults)
      : readArray(state.results);
    for (const [index, row] of auditRows.entries()) {
      const audit = asRecord(row) ?? {};
      const runId = readString(audit.runId) ?? `row ${index + 1}`;
      const status = readString(audit.status) ?? "unknown";
      items.push({
        title: `${formatReplayAuditStatus(status)} ${runId}`,
        meta: [
          status,
          readString(audit.reason),
          readString(audit.replayOutcome),
          readString(audit.replayAttempt),
          readString(audit.resumeState),
        ]
          .filter(Boolean)
          .join(" · "),
        body: readString(audit.message) ?? "Replay audit checkpoint did not record a message.",
      });
    }
  }
  return items;
}

function formatReplayAuditStatus(status: string): string {
  switch (status) {
    case "not_found":
      return "Missing run";
    case "blocked":
      return "Blocked replay";
    case "failed":
      return "Failed replay";
    case "skipped":
      return "Skipped replay";
    case "executed":
      return "Replayed";
    default:
      return "Replay audit";
  }
}

function getExportLinkItems(runId: string): NativeListItem[] {
  const normalizedRunId = runId.trim();
  if (!normalizedRunId || normalizedRunId === "unknown") {
    return [];
  }
  const encodedRunId = encodeURIComponent(normalizedRunId);
  return [
    {
      title: "Observe trace",
      meta: "GET · read-only",
      body: `/api/v1/observe/runs/${encodedRunId}/trace`,
    },
    {
      title: "Observe trace export",
      meta: "GET · evidence bundle",
      body: `/api/v1/observe/runs/${encodedRunId}/trace/export`,
    },
    {
      title: "Runtime lifecycle bundle",
      meta: "GET · transcript and timeline optional",
      body: `/api/v1/runtime/lifecycle/export?runId=${encodedRunId}&includeTranscript=true&includeTimeline=true&format=bundle`,
    },
    {
      title: "Runtime SIEM stream",
      meta: "GET · application/x-ndjson",
      body: `/api/v1/runtime/lifecycle/export?runId=${encodedRunId}&includeTimeline=true&format=siem_ndjson`,
    },
  ];
}

function getEvidenceStateItems(record: RunTracePayload): NativeListItem[] {
  const items: NativeListItem[] = [];
  addAvailabilityItem(items, "Durable checkpoints", readRecord(readRecord(record, "durable"), "checkpoints"));
  addAvailabilityItem(items, "Durable timeline", readRecord(readRecord(record, "durable"), "timeline"));
  addAvailabilityItem(items, "Lifecycle", readRecord(record, "lifecycle"));
  addAvailabilityItem(items, "Session", readRecord(record, "session"));
  addAvailabilityItem(items, "Thread", readRecord(record, "thread"));
  addAvailabilityItem(items, "Approvals", readRecord(record, "approvals"));
  addAvailabilityItem(items, "Tool calls", readRecord(record, "toolCalls"));
  addAvailabilityItem(items, "Memory context", readRecord(record, "memoryContext"));
  addAvailabilityItem(items, "Provider usage", readRecord(record, "providerUsage"));
  addAvailabilityItem(items, "Artifacts", readRecord(record, "artifacts"));
  addAvailabilityItem(items, "Errors", readRecord(record, "errors"));

  const approvals = readRecord(record, "approvals");
  const missingApprovalIds = readArray(approvals?.missingIds)
    .map((value) => readString(value))
    .filter((value): value is string => Boolean(value));
  if (missingApprovalIds.length > 0) {
    items.push({
      title: "Missing approval evidence",
      meta: "approvals · missing ids",
      body: missingApprovalIds.join(", "),
    });
  }

  return items;
}

function addAvailabilityItem(items: NativeListItem[], label: string, section?: RunTracePayload): void {
  const state = readString(section?.state);
  const detail = readString(section?.error) ?? readString(section?.note);
  if (!state || state === "available") {
    return;
  }
  if (state === "not_available" && !detail) {
    return;
  }
  items.push({
    title: `${label} ${formatAvailabilityState(state)}`,
    meta: state,
    body: detail ?? "The trace explicitly marked this evidence group as unavailable or unknown.",
  });
}

function formatAvailabilityState(state: string): string {
  if (state === "not_available") {
    return "not available";
  }
  return state;
}

function getErrorItems(
  record: RunTracePayload,
  trace?: RunTracePayload,
  firstTurn?: RunTracePayload,
  run?: RunTracePayload,
): NativeListItem[] {
  const errors = Array.isArray(record.errors) ? record.errors : readArray(readRecord(record, "errors")?.items);
  const traceFailure = readRecord(trace, "failure") ?? readRecord(firstTurn, "failure");
  const allErrors = [
    ...errors,
    traceFailure
      ? {
          kind: readString(traceFailure.failureClass),
          message: readString(traceFailure.message),
          retryable: readBoolean(traceFailure.retryable),
          recommendedAction: readString(traceFailure.recommendedAction),
        }
      : null,
    readString(run?.lastError)
      ? { kind: "durable", message: readString(run?.lastError), status: readString(run?.status) }
      : null,
  ].filter((item): item is RunTracePayload => Boolean(item));
  return allErrors.map((item) => {
    const source = readString(item.source) ?? readString(item.kind) ?? readString(item.code) ?? "Run error";
    const message = readString(item.message) ?? "Error detail was not recorded.";
    const action = readString(item.recommendedAction);
    return {
      title: source,
      meta: [readString(item.status), readBoolean(item.retryable) ? "retryable" : undefined]
        .filter(Boolean)
        .join(" · "),
      body: action ? `${message} · ${action}` : message,
    };
  });
}

function asRecord(value: unknown): RunTracePayload | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RunTracePayload) : undefined;
}

function readRecord(record: RunTracePayload | undefined, key: string): RunTracePayload | undefined {
  return record ? asRecord(record[key]) : undefined;
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function formatCount(value?: number): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "Unknown";
}

function formatCost(value?: number): string {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4)}` : "Unknown";
}

function formatDuration(value?: number): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value)} ms` : "Unknown";
}

function formatScore(value?: number): string | undefined {
  return typeof value === "number" && Number.isFinite(value) ? `score ${value.toFixed(3)}` : undefined;
}

function formatMemoryRetrievalStrategy(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  if (value === "semantic_hints") {
    return "semantic hints";
  }
  if (value === "semantic_vector") {
    return "semantic vector";
  }
  if (value === "lexical_recency") {
    return "lexical/recency";
  }
  return value;
}

function formatMemoryMatchSignals(signals?: RunTracePayload): string | undefined {
  if (!signals) {
    return undefined;
  }
  const parts = [
    formatSignalValue("lexical", readNumber(signals.lexicalScore)),
    formatSignalValue("vector", readNumber(signals.semanticVectorScore)),
    formatSignalValue("hint", readNumber(signals.semanticHintScore)),
    formatSignalValue("recency", readNumber(signals.recencyScore)),
    formatSignalValue("diversity", readNumber(signals.diversityScore)),
  ].filter(Boolean);
  return parts.length > 0 ? `signals ${parts.join(", ")}` : undefined;
}

function formatSignalValue(label: string, value?: number): string | undefined {
  return typeof value === "number" && Number.isFinite(value) ? `${label} ${value.toFixed(3)}` : undefined;
}

function isStableSurface(value: unknown): value is "chat" | "cowork" | "code" {
  return value === "chat" || value === "cowork" || value === "code";
}
