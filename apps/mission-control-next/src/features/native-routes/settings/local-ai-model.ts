import type { LocalAiFitRecommendation, LocalAiReadinessResponse } from "@goatcitadel/contracts";

export const localAiModelKey = (item: Pick<LocalAiFitRecommendation, "modelId" | "backend">) =>
  JSON.stringify([item.modelId, item.backend]);
export const formatLocalAiFit = (fit: string) => fit.replaceAll("_", " ");
export function formatLocalAiBytes(value?: number): string {
  if (!value || value <= 0) return "Unknown";
  const gib = value / (1024 * 1024 * 1024);
  return `${gib >= 10 ? gib.toFixed(0) : gib.toFixed(1)} GiB`;
}
export function assertLocalAiReadiness(value: LocalAiReadinessResponse): LocalAiReadinessResponse {
  if (
    !value?.hardware?.os ||
    !value.hardware.cpu ||
    !value.hardware.memory ||
    !value.hardware.disk ||
    !Array.isArray(value.hardware.runtimes) ||
    !Array.isArray(value.hardware.gpu) ||
    !Array.isArray(value.catalog) ||
    !Array.isArray(value.recommendations) ||
    !Array.isArray(value.downloads) ||
    !Array.isArray(value.serveJobs) ||
    !Array.isArray(value.endpoints)
  ) {
    throw new Error("Local AI readiness is incomplete. Hardware, model fit and retained jobs are unavailable.");
  }
  return value;
}
export function groupLocalAiRecommendations(recommendations: LocalAiFitRecommendation[]) {
  const grouped = new Map<string, LocalAiFitRecommendation[]>();
  for (const recommendation of recommendations) {
    const entries = grouped.get(recommendation.modelId) ?? [];
    entries.push(recommendation);
    grouped.set(recommendation.modelId, entries);
  }
  return [...grouped.entries()].map(([modelId, entries]) => ({
    id: modelId,
    label: modelId,
    description: [
      ...new Set(entries.flatMap((entry) => [...entry.reasons, ...entry.limitations]).filter(Boolean)),
    ].join(" "),
    meta: entries.map((entry) => `${entry.backend}: ${formatLocalAiFit(entry.fit)} (${entry.confidence})`).join(" · "),
    actionLabel: entries.every((entry) => entry.fit === "not_recommended") ? "Advisory" : "Candidate",
  }));
}
