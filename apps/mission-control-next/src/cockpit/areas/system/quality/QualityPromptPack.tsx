import { useQuery } from "@tanstack/react-query";
import type { PromptPackRecord } from "@goatcitadel/contracts";
import { fetchPromptPackReport } from "@goatcitadel/mission-control-shared/api/prompt-packs";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { QualityFacts, qualityNumber, usePromptPackQualityHref } from "./QualityEvidence";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";

export function QualityPromptPack({ pack, observedAt }: { pack: PromptPackRecord | undefined; observedAt: string }) {
  const promptPackHref = usePromptPackQualityHref();
  const report = useQuery({
    queryKey: ["quality", "prompt-pack-report", pack?.packId, pack?.updatedAt, pack?.contentSha256, observedAt],
    enabled: Boolean(pack),
    queryFn: async () => {
      if (!pack) throw new Error("Choose a prompt pack first.");
      const response = await fetchPromptPackReport(pack.packId);
      if (response.pack.packId !== pack.packId) throw new Error("The report belongs to a different prompt pack.");
      if (response.pack.updatedAt !== pack.updatedAt || response.pack.contentSha256 !== pack.contentSha256) {
        throw new Error(
          "The prompt pack changed. Its report opens once this page has the new version, within a minute.",
        );
      }
      return response;
    },
  });
  return (
    <section aria-label="Selected prompt pack" className="space-y-3 border-t border-line-subtle pt-3">
      {!pack ? (
        <p role="status" className="text-sm text-fg-secondary">
          The selected prompt pack is no longer in the current results.
        </p>
      ) : (
        <>
          <h3 className="font-medium text-fg">{pack.name}</h3>
          {report.isLoading ? (
            <p role="status" className="text-sm text-fg-muted">
              Loading stored prompt-pack report…
            </p>
          ) : null}
          {report.isError ? (
            <p role="alert" className="text-sm text-fg-secondary">
              Stored report unavailable. {describeApiError(report.error).summary}
            </p>
          ) : null}
          {report.data && !report.isError ? (
            <QualityFacts
              items={[
                { label: "Total tests", value: report.data.summary.totalTests },
                { label: "Completed runs", value: report.data.summary.completedRuns },
                { label: "Failed runs", value: report.data.summary.failedRuns },
                { label: "Awaiting scores", value: report.data.summary.needsScoreCount },
                {
                  label: "Pass / fail / review",
                  value: `${report.data.summary.passCount} / ${report.data.summary.failCount} / ${report.data.summary.reviewCount}`,
                },
                {
                  label: "Effective pass rate",
                  value: qualityNumber(report.data.summary.effectivePassRate * 100, "%"),
                },
              ]}
            />
          ) : null}
          <NativeOwnerLink
            href={promptPackHref(pack.packId)}
            scope={pack.packId}
            className="inline-block text-sm text-accent hover:underline"
          >
            Open prompt-pack run and scoring controls
          </NativeOwnerLink>
        </>
      )}
    </section>
  );
}
