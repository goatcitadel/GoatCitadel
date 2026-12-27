import { DetailInspector } from "../../../components/DetailInspector";
import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { SkillListItem } from "@goatcitadel/contracts";
import {
  fetchSkillActivationPolicies,
  fetchSkillImportHistory,
  fetchSkillSources,
  fetchSkills,
  isApiRequestError,
  reloadSkills,
  updateSkillState,
} from "@goatcitadel/mission-control-shared/api/client";
import { presentSkillRow } from "@goatcitadel/mission-control-shared/content/library-rows";
import { CockpitOwnerLink, cockpitShellHref } from "../../../app/CockpitOwnerLink";
import { skillItemHref } from "../../../cockpit/areas/capabilities/skills/skill-links";
import { NativeCard, NativeDisclosureCard, QuickJumpCard } from "../NativeRoutePageLayout";
import type { NativeRoutePagesProps } from "../types";
import {
  formatDateTime,
  getErrorMessage,
  nativeLoad,
  nativeLoadIssues,
  useAsyncLoad,
  type Notice,
} from "../shared/native-helpers";
import {
  LibraryActionList,
  LibraryActionCardGrid,
  LibraryButtonRow,
  LibraryCodeBlock,
  LibraryEmptyState,
  LibraryField,
  LibraryFieldGrid,
  LibraryLoadWarnings,
  LibraryMetricGrid,
  LibraryNotice,
  LibrarySectionShell,
  LibrarySelectableList,
} from "../shared/library-primitives";
import { describeSkillSourceDisposition, formatSkillImportPosture } from "./library-skill-trust-format";
import { SkillHubOperatorPanel } from "./SkillHubOperatorPanel";

export function LibrarySkillsSection({ route, navigate, activeWorkspaceId }: NativeRoutePagesProps) {
  const [detailOpen, setDetailOpen] = useState(false);
  const [selectedSkillId, setSelectedSkillId] = useState("");
  const [skillQuery, setSkillQuery] = useState("");
  const [skillPostureFilter, setSkillPostureFilter] = useState<SkillPostureFilter>("all");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pendingSkillState, setPendingSkillState] = useState<{
    skillId: string;
    state: SkillListItem["state"];
  } | null>(null);
  const {
    loading,
    error,
    data: skillsData,
    reload: reloadSkillsList,
  } = useAsyncLoad(async () => {
    const skills = await nativeLoad("Skills", fetchSkills(), { items: [] });
    return {
      issues: nativeLoadIssues([skills]),
      skills: skills.data.items,
    };
  }, []);
  const { data: supportingData, reload: reloadSupportingData } = useAsyncLoad(async () => {
    const [sources, history, policy] = await Promise.all([
      nativeLoad("Skill sources", fetchSkillSources({ limit: 10 }), {
        generatedAt: "1970-01-01T00:00:00.000Z",
        items: [],
        providers: [],
      }),
      nativeLoad("Skill import history", fetchSkillImportHistory(10), { items: [] }),
      nativeLoad("Skill activation policy", fetchSkillActivationPolicies(), null),
    ]);
    return {
      issues: nativeLoadIssues([sources, history, policy]),
      sources: sources.data.items,
      history: history.data.items,
      policy: policy.data,
    };
  }, []);
  const reload = useCallback(async () => {
    await Promise.all([reloadSkillsList(), reloadSupportingData()]);
  }, [reloadSkillsList, reloadSupportingData]);
  const data = useMemo(() => {
    if (!skillsData && !supportingData) {
      return null;
    }
    return {
      issues: [...(skillsData?.issues ?? []), ...(supportingData?.issues ?? [])],
      skills: skillsData?.skills ?? [],
      sources: supportingData?.sources ?? [],
      history: supportingData?.history ?? [],
      policy: supportingData?.policy ?? null,
    };
  }, [skillsData, supportingData]);

  const filteredSkills = useMemo(
    () => filterSkillList(data?.skills ?? [], { query: skillQuery, posture: skillPostureFilter }),
    [data?.skills, skillPostureFilter, skillQuery],
  );
  const reviewNeededCount = data?.skills.filter((item) => item.reviewWarning || !item.callable).length ?? 0;
  const lifecycleManagedCount = data?.skills.filter((item) => item.lifecycleState).length ?? 0;

  useEffect(() => {
    if (!filteredSkills.length) {
      setSelectedSkillId("");
      return;
    }
    setSelectedSkillId((current) =>
      filteredSkills.some((item) => item.skillId === current) ? current : (filteredSkills[0]?.skillId ?? ""),
    );
  }, [filteredSkills]);

  const selectedSkill = data?.skills.find((item) => item.skillId === selectedSkillId) ?? null;

  const handleSkillState = async (state: SkillListItem["state"]) => {
    if (!selectedSkill) {
      return;
    }
    if (!isPositiveRevision(selectedSkill.revision)) {
      setNotice({
        tone: "error",
        message: "This skill is missing a canonical revision. Refresh the skill list before changing its state.",
      });
      return;
    }
    setPendingSkillState(null);
    try {
      const outcome = await updateSkillState(selectedSkill.skillId, {
        expectedRevision: selectedSkill.revision,
        state,
      });
      setNotice({ tone: "success", message: describeSkillStateOutcome(outcome, selectedSkill.name, state) });
      await reload();
    } catch (stateError) {
      if (isWriteConflict(stateError)) {
        setPendingSkillState({ skillId: selectedSkill.skillId, state });
        await reload();
        setNotice({
          tone: "error",
          message: `${selectedSkill.name} changed elsewhere. The canonical skill list was refreshed; review it, then retry ${state} explicitly.`,
        });
        return;
      }
      setNotice({ tone: "error", message: getErrorMessage(stateError) });
    }
  };

  const handleReloadSkills = async () => {
    try {
      await reloadSkills();
      setNotice({ tone: "success", message: "Skills reloaded from disk." });
      await reload();
    } catch (reloadError) {
      setNotice({ tone: "error", message: getErrorMessage(reloadError) });
    }
  };

  return (
    <LibrarySectionShell loading={loading && !data} error={error} onRetry={reload}>
      {notice ? <LibraryNotice notice={notice} /> : null}
      <LibraryLoadWarnings issues={data?.issues ?? []} onRetry={reload} />
      <div className="mc-next-calm-directory">
        <NativeCard
          id="skills-installed"
          title="Installed skills"
          subtitle="Reusable behavior you can inspect and change from the native library."
          stats={[
            { label: "Installed", value: String(data?.skills.length ?? 0) },
            { label: "Callable", value: String(data?.skills.filter((item) => item.callable).length ?? 0) },
            { label: "Filtered", value: String(filteredSkills.length) },
          ]}
        >
          <LibraryFieldGrid>
            <LibraryField label="Search skills">
              <input
                className="mc-next-settings-input"
                value={skillQuery}
                onChange={(event) => setSkillQuery(event.target.value)}
                placeholder="Name, tool, tag, or source"
              />
            </LibraryField>
            <LibraryField label="Posture">
              <select
                className="mc-next-settings-input"
                value={skillPostureFilter}
                onChange={(event) => setSkillPostureFilter(event.target.value as SkillPostureFilter)}
              >
                <option value="all">All</option>
                <option value="callable">Callable</option>
                <option value="review">Needs review</option>
                <option value="enabled">Enabled</option>
                <option value="sleep">Sleep</option>
                <option value="disabled">Disabled</option>
              </select>
            </LibraryField>
          </LibraryFieldGrid>
          <LibrarySelectableList
            items={filteredSkills.map((item) => {
              const row = presentSkillRow(item);
              return {
                id: item.skillId,
                title: item.name,
                meta: row.trust,
                body: item.reviewWarning ?? row.description,
                status: row.status,
              };
            })}
            selectedId={selectedSkillId}
            onSelect={(id) => {
              setSelectedSkillId(id);
              setDetailOpen(true);
            }}
            emptyLabel="No skills available yet."
          />
          <LibraryButtonRow>
            <button type="button" className="mc-next-settings-filter" onClick={() => void handleReloadSkills()}>
              <RefreshCw size={16} />
              Reload skills
            </button>
          </LibraryButtonRow>
        </NativeCard>
        <div className="mc-next-settings-stack">
          <DetailInspector
            open={detailOpen}
            title={selectedSkill?.name ?? "Skill unavailable"}
            subtitle={selectedSkill?.source}
            onClose={() => setDetailOpen(false)}
          >
            {selectedSkill ? (
              <>
                <LibraryMetricGrid
                  items={[
                    { label: "State", value: selectedSkill.state, meta: selectedSkill.trustLabel ?? "Runtime posture" },
                    {
                      label: "Source",
                      value: selectedSkill.source,
                      meta: selectedSkill.lifecycleState ?? "Skill source",
                    },
                    {
                      label: "Callable",
                      value: selectedSkill.callable ? "Yes" : "No",
                      meta: selectedSkill.capabilityCategory ?? "Capability category",
                    },
                    { label: "Requires", value: String(selectedSkill.requires.length), meta: selectedSkill.dir },
                  ]}
                />
                <LibraryActionCardGrid
                  items={[
                    {
                      id: "draft-import",
                      label: "Draft / import",
                      value: selectedSkill.source,
                      description: selectedSkill.lifecycleState
                        ? `Lifecycle state: ${selectedSkill.lifecycleState}.`
                        : "Loaded from disk without a lifecycle record attached.",
                      meta: selectedSkill.dir,
                      tone: selectedSkill.lifecycleState ? "info" : "neutral",
                    },
                    {
                      id: "validation-lane",
                      label: "Validation lane",
                      value: selectedSkill.callable ? "Callable" : "Not callable",
                      description: selectedSkill.callable
                        ? "This skill can be selected by runtime skill resolution under policy."
                        : "Chat can't use this skill yet.",
                      meta: selectedSkill.trustLabel ?? selectedSkill.note ?? "No trust label",
                      tone: selectedSkill.callable ? "success" : "warning",
                    },
                    {
                      id: "review",
                      label: "Review",
                      value: selectedSkill.reviewWarning ? "Review needed" : "No warning",
                      description: selectedSkill.reviewWarning ?? "No review warning is recorded for this skill.",
                      tone: selectedSkill.reviewWarning ? "warning" : "neutral",
                    },
                    {
                      id: "usage",
                      label: "Recent usage",
                      value: String(selectedSkill.usageCount ?? 0),
                      description: selectedSkill.lastUsedAt
                        ? `Last used ${formatDateTime(selectedSkill.lastUsedAt)}.`
                        : "No recent usage has been recorded on this skill state.",
                      meta: selectedSkill.pinned ? "Pinned" : "Not pinned",
                      tone: selectedSkill.lastUsedAt ? "info" : "neutral",
                    },
                    ...buildSkillDoctorSignals(selectedSkill),
                  ]}
                />
                <LibraryCodeBlock label="Instruction body">{selectedSkill.instructionBody}</LibraryCodeBlock>
                <LibraryCodeBlock label="Declared tools">
                  {selectedSkill.declaredTools.length ? selectedSkill.declaredTools.join(", ") : "No declared tools"}
                </LibraryCodeBlock>
                <LibraryButtonRow>
                  <button
                    type="button"
                    className="mc-next-settings-filter"
                    onClick={() => void handleSkillState("enabled")}
                  >
                    Enable
                  </button>
                  <button
                    type="button"
                    className="mc-next-settings-filter"
                    onClick={() => void handleSkillState("sleep")}
                  >
                    Sleep
                  </button>
                  <button
                    type="button"
                    className="mc-next-settings-filter"
                    onClick={() => void handleSkillState("disabled")}
                  >
                    Disable
                  </button>
                  {pendingSkillState?.skillId === selectedSkill.skillId ? (
                    <button
                      type="button"
                      className="mc-next-settings-filter"
                      onClick={() => void handleSkillState(pendingSkillState.state)}
                    >
                      {`Retry ${pendingSkillState.state}`}
                    </button>
                  ) : null}
                </LibraryButtonRow>
                <div className="mc-next-settings-copy">
                  To see how a model does with this skill,{" "}
                  <CockpitOwnerLink
                    href={cockpitShellHref(skillItemHref(selectedSkill.skillId))}
                    scope="skill-tests"
                    label="test it in Capabilities › Skills"
                  />
                  .
                </div>
              </>
            ) : (
              <LibraryEmptyState label="Select a skill to inspect it." />
            )}
          </DetailInspector>
          <NativeDisclosureCard
            id="skills-discovery"
            title="Find skills"
            subtitle="Sources and recent import history stay visible in Library."
          >
            <LibraryMetricGrid
              items={[
                {
                  label: "Source matches",
                  value: String(data?.sources.length ?? 0),
                  meta: "Search providers currently responding",
                },
                { label: "Import history", value: String(data?.history.length ?? 0), meta: "Recent install attempts" },
                {
                  label: "Needs review",
                  value: String(reviewNeededCount),
                  meta: "Not callable or warning attached",
                },
                {
                  label: "Lifecycle",
                  value: String(lifecycleManagedCount),
                  meta: "Governed lifecycle records",
                },
                {
                  label: "Auto threshold",
                  value: String(data?.policy?.guardedAutoThreshold ?? "n/a"),
                  meta: data?.policy?.requireFirstUseConfirmation
                    ? "First use confirmation on"
                    : "First use confirmation off",
                },
              ]}
            />
            <LibraryActionList
              ariaLabel="Skill source matches"
              items={(data?.sources ?? []).slice(0, 5).map((item) => ({
                id: item.sourceUrl,
                label: item.name,
                description: item.description,
                meta: `${item.sourceProvider} · ${describeSkillSourceDisposition(item)}`,
              }))}
              emptyLabel="No skill source matches are available right now."
            />
            <LibraryActionList
              ariaLabel="Skill import history"
              items={(data?.history ?? []).slice(0, 5).map((item) => ({
                id: item.importId,
                label: item.sourceRef,
                description: `${item.action} · ${item.outcome} · ${formatSkillImportPosture(item.details)}`,
                meta: `${item.sourceProvider} · ${formatDateTime(item.createdAt)}`,
              }))}
              emptyLabel="No import history yet."
            />
          </NativeDisclosureCard>
          <NativeDisclosureCard
            id="skills-related"
            title="Related routes"
            subtitle="Keep adjacent Library surfaces within reach."
          >
            <QuickJumpCard
              title="Library routes"
              subtitle="Open another governed Library surface."
              actions={[
                { label: "Agents", route: { area: "library", section: "agents", theme: route.theme } },
                { label: "Capabilities", route: { area: "library", section: "capabilities", theme: route.theme } },
                { label: "Memory", route: { area: "library", section: "memory", theme: route.theme } },
                { label: "Prompt packs", route: { area: "library", section: "prompt-packs", theme: route.theme } },
              ]}
              navigate={navigate}
            />
          </NativeDisclosureCard>
        </div>
      </div>
      <NativeDisclosureCard
        id="skill-hub"
        title="Skill Hub"
        subtitle="Review retained snapshots, lifecycle requests, and approvals."
        lazy
      >
        {" "}
        <SkillHubOperatorPanel
          workspaceId={activeWorkspaceId}
          onOpenApproval={(approvalId) =>
            navigate({ area: "ops", section: "approvals", approvalId, theme: route.theme })
          }
        />
      </NativeDisclosureCard>
    </LibrarySectionShell>
  );
}

export type SkillPostureFilter = "all" | "callable" | "review" | SkillListItem["state"];

/** HX-402 P2: honest approval-first copy — pending names the approval and states nothing changed; otherwise it is a pure no-op. */
export function describeSkillStateOutcome(outcome: unknown, skillName: string, state: string): string {
  const pending = (outcome as { pendingApproval?: { approvalId?: unknown } | null } | undefined)?.pendingApproval;
  const approvalId = typeof pending?.approvalId === "string" ? pending.approvalId : undefined;
  return approvalId
    ? `Approval requested to set ${skillName} to ${state}. Resolve approval ${approvalId} in Ops → Approvals; no change is applied until then.`
    : `${skillName} is already ${state}; nothing to approve.`;
}

function isPositiveRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isWriteConflict(error: unknown): boolean {
  if (!isApiRequestError(error) || error.status !== 409) {
    return false;
  }
  const body = error.body;
  return Boolean(body && typeof body === "object" && "code" in body && body.code === "WRITE_CONFLICT");
}

export interface SkillDoctorSignal {
  id: string;
  label: string;
  value: string;
  description: string;
  meta?: string;
  tone: "neutral" | "info" | "success" | "warning" | "danger";
}

export function buildSkillDoctorSignals(skill: SkillListItem): SkillDoctorSignal[] {
  const reviewNeeded = Boolean(skill.reviewWarning || !skill.callable || skill.state === "disabled");
  const provenance = describeSkillProvenance(skill);
  return [
    {
      id: "trust-doctor",
      label: "Trust doctor",
      value: reviewNeeded ? "Review needed" : "Ready",
      description:
        skill.reviewWarning ??
        (skill.callable
          ? "Callable posture is visible with trust label and lifecycle context attached."
          : "Skill remains inspectable until lifecycle and trust evidence make it callable."),
      meta: skill.trustLabel ?? "No trust label",
      tone: reviewNeeded ? "warning" : "success",
    },
    {
      id: "provenance-doctor",
      label: "Provenance",
      value: provenance.value,
      description: provenance.description,
      meta: provenance.meta,
      tone: provenance.tone,
    },
    {
      id: "tool-doctor",
      label: "Tool scope",
      value: `${skill.declaredTools.length} declared`,
      description: skill.declaredTools.length
        ? "Declared tools are visible before runtime policy gates actual calls."
        : "No declared tools are advertised by this skill.",
      meta: skill.requires.length ? `${skill.requires.length} requirements` : "No requirements",
      tone: skill.declaredTools.length ? "info" : "neutral",
    },
  ];
}

export function filterSkillList(
  skills: SkillListItem[],
  input: { query?: string; posture?: SkillPostureFilter },
): SkillListItem[] {
  const query = input.query?.trim().toLowerCase() ?? "";
  const posture = input.posture ?? "all";
  return skills.filter((skill) => {
    if (posture === "callable" && !skill.callable) {
      return false;
    }
    if (posture === "review" && skill.callable && !skill.reviewWarning) {
      return false;
    }
    if ((posture === "enabled" || posture === "sleep" || posture === "disabled") && skill.state !== posture) {
      return false;
    }
    if (!query) {
      return true;
    }
    const haystack = [
      skill.name,
      skill.source,
      skill.dir,
      skill.state,
      skill.lifecycleState,
      skill.trustLabel,
      skill.reviewWarning,
      skill.capabilityCategory,
      ...(skill.tags ?? []),
      ...skill.declaredTools,
      ...skill.requires,
      ...skill.keywords,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

function describeSkillProvenance(
  skill: SkillListItem,
): Pick<SkillDoctorSignal, "value" | "description" | "meta" | "tone"> {
  const sourceRef = skill.lifecycle?.provenance?.sourceRef;
  const sourceProvider = skill.lifecycle?.provenance?.sourceProvider;
  if (sourceRef || sourceProvider) {
    return {
      value: sourceProvider ?? "Recorded",
      description: sourceRef ? `Lifecycle provenance references ${sourceRef}.` : "Lifecycle provenance is recorded.",
      meta: skill.lifecycle?.provenance?.source,
      tone: "success",
    };
  }
  if (skill.lifecycleState) {
    return {
      value: "Lifecycle only",
      description: "Lifecycle state is recorded, but no source reference is attached.",
      meta: skill.lifecycleState,
      tone: "info",
    };
  }
  return {
    value: "Unmanaged",
    description: "Loaded from disk without lifecycle provenance attached.",
    meta: skill.source,
    tone: "warning",
  };
}
