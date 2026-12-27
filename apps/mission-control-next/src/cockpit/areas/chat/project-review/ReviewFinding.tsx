import { useId, type ReactNode } from "react";
import type { ReviewFindingRecord } from "@goatcitadel/contracts";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { ReviewModelName } from "./ReviewModelName";
import { ReviewProblem } from "./ReviewProblem";
import { findingGroup } from "./review-groups";
import type { OpenProject } from "./review-queries";
import { reviewHref } from "./review-routes";
import { describePlace } from "./review-text";
import { conversationHref, useFindingActions, type FindingStep } from "./use-finding-actions";

const LINK = "inline-flex items-center underline max-sm:min-h-11";

export const findingAnchor = (findingId: string) => `finding-${findingId}`;

interface ReviewFindingProps {
  project: OpenProject;
  finding: ReviewFindingRecord;
  /** The review that the person can take as evidence when they close a finding. */
  laterReviewId?: string;
  /** It was handled before this visit, and is shown among the others that were. */
  folded?: boolean;
  /** Starts another review. Left out while one runs. */
  reviewAgain?: { start: () => void; pending: boolean };
  onChanged: (finding: ReviewFindingRecord) => void;
}

export function ReviewFinding(props: ReviewFindingProps) {
  const id = useId();
  const { finding } = props;
  const { title, summary, suggestedFix, evidence } = finding;
  const place = describePlace(finding);
  const quote = evidence?.[0]?.quote;
  return (
    <article id={findingAnchor(finding.findingId)} aria-labelledby={id} className="grid min-w-0 gap-2 py-4">
      <h3
        id={id}
        className={cn("text-base font-semibold wrap-anywhere", isHandled(finding) ? "text-fg-secondary" : "text-fg")}
      >
        {title}
      </h3>
      {summary && summary !== title ? <Words>{summary}</Words> : null}
      {place ? <p className="text-xs text-fg-muted wrap-anywhere">{place}</p> : null}
      {quote ? <Snippet quote={quote} /> : null}
      {suggestedFix ? (
        <Words>
          <span className="font-semibold text-fg">Suggested fix.</span> {suggestedFix}
        </Words>
      ) : null}
      <FindingActions {...props} />
    </article>
  );
}

const isHandled = (finding: ReviewFindingRecord) => findingGroup(finding) === "handled";

function Words({ children }: { children: ReactNode }) {
  return <p className="max-w-3xl text-base whitespace-pre-line text-fg-secondary wrap-anywhere">{children}</p>;
}

/** Changed lines as Git writes them: the sign at the start says the same as the color. */
function Snippet({ quote }: { quote: string }) {
  return (
    <pre className="rounded-md bg-sunken p-3 font-mono text-xs whitespace-pre-wrap text-fg-secondary wrap-anywhere">
      {quote.split("\n").map((line, at) => (
        <code
          key={at}
          className={cn(
            "block",
            line.startsWith("+") && "text-status-done",
            line.startsWith("-") && "text-status-failed",
          )}
        >
          {line || " "}
        </code>
      ))}
    </pre>
  );
}

function FindingActions({
  project,
  finding,
  laterReviewId,
  folded = false,
  reviewAgain,
  onChanged,
}: ReviewFindingProps) {
  const { act, busy, error } = useFindingActions(project, finding, onChanged);
  const button = (label: string, step: FindingStep, variant: "primary" | "secondary" | "ghost" = "secondary") => (
    <Button
      size="sm"
      variant={variant}
      loading={busy === step.kind}
      disabled={busy !== undefined && busy !== step.kind}
      onClick={() => act(step)}
    >
      {label}
      <span className="sr-only">: {finding.title}</span>
    </Button>
  );
  const { status, savedSinceFixRequest, fixSessionId } = finding;
  const asked = status === "fix_requested";
  const untouched = asked && !savedSinceFixRequest;
  return (
    <>
      <FindingState project={project} finding={finding} laterReviewId={laterReviewId} />
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {status === "open"
          ? button("Fix it", { kind: "fix" }, findingGroup(finding) === "before_ship" ? "primary" : "secondary")
          : null}
        {asked && savedSinceFixRequest && !laterReviewId && reviewAgain ? (
          <Button size="sm" loading={reviewAgain.pending} onClick={reviewAgain.start}>
            Review again
          </Button>
        ) : null}
        {asked ? button("Close finding", { kind: "close", followUpReviewRunId: laterReviewId }) : null}
        {untouched && !laterReviewId && fixSessionId ? button("Prepare the request again", { kind: "fix" }) : null}
        {status === "open" || untouched ? button("Make a task", { kind: "accept" }) : null}
        {isHandled(finding) ? null : button("Not a problem", { kind: "dismiss" }, "ghost")}
        {status === "dismissed" || status === "closed"
          ? button(folded ? "Bring back" : "Undo", { kind: "reopen" })
          : null}
      </div>
      {error && !busy ? <ReviewProblem error={error} /> : null}
    </>
  );
}

/** What has been done about a finding, with a link to where it goes on. */
function FindingState({
  project,
  finding,
  laterReviewId,
}: Pick<ReviewFindingProps, "project" | "finding" | "laterReviewId">) {
  const { status, fixSessionId, linkedTaskId, rejectedBy, savedSinceFixRequest, followUpReviewRunId } = finding;
  const link = (href: string, label: string) => (
    <NativeOwnerLink
      href={href}
      scope={["project-review", finding.findingId]}
      onNavigate={() => restoreFocusAfterClose(null, null)}
      className={LINK}
    >
      {label}
    </NativeOwnerLink>
  );
  const laterReview = (id: string) => link(reviewHref(project.projectId, id), "Open the later review");
  const conversation = fixSessionId ? link(conversationHref(project, fixSessionId), "Open the conversation") : null;
  const line = (words: ReactNode, ...links: ReactNode[]) => (
    <p className="flex max-w-3xl flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-secondary">
      <span className="wrap-anywhere">{words}</span>
      {links.map((item, at) => (item ? <span key={at}>{item}</span> : null))}
    </p>
  );
  switch (status) {
    case "open":
      return null;
    case "fix_requested":
      if (laterReviewId)
        return line(
          "The project was reviewed again since you asked for the fix. If this problem is gone, close the finding.",
          laterReview(laterReviewId),
          conversation,
        );
      return line(
        savedSinceFixRequest
          ? "Files were saved after you asked for the fix, but nothing has confirmed the fix. Review again while the changes aren't committed yet, or close the finding yourself."
          : "Fix request prepared. Once the problem is fixed, close the finding.",
        conversation,
      );
    case "accepted":
      return line(
        "Task made.",
        linkedTaskId && link(`/work/tasks/${encodeURIComponent(linkedTaskId)}`, "Open the task"),
      );
    case "dismissed":
      if (!rejectedBy) return line("Not a problem.");
      return line(
        <>
          <ReviewModelName model={rejectedBy} among={[]} /> checked this and ruled it out
          {rejectedBy.reason ? `: ${rejectedBy.reason}` : "."}
        </>,
      );
    case "closed":
      if (!followUpReviewRunId) return line("Closed by you. No review confirmed the fix.");
      return line("Closed.", laterReview(followUpReviewRunId));
    case "verified":
      return line("Closed.");
  }
}
