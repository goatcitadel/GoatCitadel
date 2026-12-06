import { useEffect, useState } from "react";
import type { ChatSubagentPolicy } from "@goatcitadel/contracts";
import type { MissionThreadedContextDockProps } from "@goatcitadel/threaded-surface-core";
import { ConfirmModal } from "@goatcitadel/mission-control-shared/components/ConfirmModal";
import { ChatBackupModelsSettings } from "./ChatBackupModelsSettings";
import { ContextDisclosure } from "../../../features/threaded-surface/ThreadedContextDisclosure";
import { FeatureOffLink } from "../settings/FeatureOffLink";
import { useFeatureSwitchOn } from "../settings/feature-switches";
import "./chat-feature-settings.css";
import { ChatAssistantReadinessControl } from "./ChatAssistantReadinessControl";
import { ChatFollowThroughControl } from "./ChatFollowThroughControl";

/** Presentation only: existing session controllers and Gateway checks own every action. */
export function ChatFeatureSettings({ dock }: { dock: MissionThreadedContextDockProps }) {
  const fallbackSwitchOn = useFeatureSwitchOn("chatProviderFallbackV1Enabled");
  const subagentsSwitchOn = useFeatureSwitchOn("chatDelegationControlsV1Enabled");
  const [confirmationSessionId, setConfirmationSessionId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ sessionId: string | null; message: string }>();
  const error = failure?.sessionId === dock.selectedSessionId ? failure.message : undefined;
  const automaticAvailable = Boolean(dock.automaticFanout?.enabled);
  const confirmAutomatic =
    automaticAvailable && confirmationSessionId !== undefined && confirmationSessionId === dock.selectedSessionId;
  const busy = pending || dock.sending || Boolean(dock.sessionControlPending);
  const effectivePolicy =
    dock.prefs?.subagentPolicy === "auto_when_useful" && !automaticAvailable
      ? "ask_when_useful"
      : (dock.prefs?.subagentPolicy ?? "ask_when_useful");
  useEffect(() => {
    if (!confirmAutomatic) setConfirmationSessionId(undefined);
  }, [confirmAutomatic]);
  const perform = async (
    action: () => Promise<void>,
    message = "Could not apply this change. Check the conversation and its current permissions, then try again.",
  ) => {
    if (busy) return;
    setPending(true);
    setFailure(undefined);
    try {
      await action();
    } catch {
      setFailure({ sessionId: dock.selectedSessionId, message });
    } finally {
      setPending(false);
    }
  };
  const changePolicy = (policy: ChatSubagentPolicy) => {
    if (busy) return;
    if (policy === "auto_when_useful") {
      if (automaticAvailable && dock.selectedSessionId) setConfirmationSessionId(dock.selectedSessionId);
      return;
    }
    void perform(() => dock.onPrefPatch({ subagentPolicy: policy }));
  };
  const changeToolAutonomy = (toolAutonomy: "safe_auto" | "manual") => {
    if (busy || toolAutonomy === dock.prefs?.toolAutonomy) return;
    void perform(() => dock.onPrefPatch({ toolAutonomy }));
  };
  return (
    <div role="group" className="cockpit-chat-feature-settings space-y-3" aria-label="Conversation execution settings">
      {/* The control Manual-autonomy replies point to (#501); it only saves this conversation's preference. */}
      <label className="mc-next-context-field">
        <span>Tool autonomy</span>
        <select
          aria-label="Tool autonomy"
          value={dock.prefs?.toolAutonomy ?? "safe_auto"}
          disabled={busy || !dock.prefs}
          onChange={(event) => changeToolAutonomy(event.target.value as "safe_auto" | "manual")}
        >
          <option value="safe_auto">Safe Auto: tools run, approvals still apply</option>
          <option value="manual">Manual: no tools in this conversation</option>
        </select>
      </label>
      <p>
        {dock.prefs?.planningMode === "advisory"
          ? "Advisory planning keeps tools off while it is on, whatever this is set to."
          : "Applies to this conversation only. Tool policy and approvals still decide each call."}
      </p>
      <fieldset disabled={busy} className="min-w-0 border-0 p-0">
        <ChatBackupModelsSettings
          dock={dock}
          disabled={busy}
          switchOn={fallbackSwitchOn}
          featureOffLink={<FeatureOffLink flag="chatProviderFallbackV1Enabled" />}
          onSave={(providerFallbacks) =>
            perform(
              () => dock.onPrefPatch({ providerFallbacks }),
              "Could not save the backups. Check the conversation and try again.",
            )
          }
        />
      </fieldset>
      <ContextDisclosure summary="Subagents and coding delegates">
        <label className="mc-next-context-field">
          <span>Subagents</span>
          <select
            aria-label="Subagents"
            value={effectivePolicy}
            disabled={busy || (!dock.supervisedDelegationAvailable && !automaticAvailable)}
            onChange={(event) => changePolicy(event.target.value as ChatSubagentPolicy)}
          >
            <option value="off">No subagents</option>
            <option value="ask_when_useful">Ask before delegating</option>
            <option value="auto_when_useful" disabled={!automaticAvailable}>
              Auto when useful
            </option>
          </select>
        </label>
        <p>
          {dock.supervisedDelegationAvailable ? (
            "Review each proposed plan before starting its subagents. Automatic delegation requires an active grant for this project."
          ) : subagentsSwitchOn === true ? (
            "Subagents in Chat needs resumable runs, which are turned off on this installation. Your saved preference is kept."
          ) : subagentsSwitchOn === false ? (
            <>
              Subagents in Chat is turned off on this installation. Your saved preference is kept.{" "}
              <FeatureOffLink flag="chatDelegationControlsV1Enabled" />
            </>
          ) : (
            "Supervised delegation is not enabled for this runtime. Your saved preference remains available."
          )}
        </p>
        {dock.automaticFanout?.unavailableReason ? <p>{dock.automaticFanout.unavailableReason}</p> : null}
        {dock.supervisedDelegationAvailable ? (
          <>
            <p>
              Coding delegates use Chat tools and approvals. Governed Code Mode runs require their own code review and
              artifact hash checks.
            </p>
            <div className="mc-next-context-actions">
              <button
                type="button"
                className="mc-next-panel-button"
                disabled={busy}
                onClick={() => void perform(dock.onSuggestDelegation)}
              >
                Suggest delegation
              </button>
              {(["implement", "review", "test", "ship"] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="mc-next-panel-button"
                  disabled={busy || !dock.codingDelegationAvailable}
                  onClick={() => void perform(() => dock.onRunCodeDelegation(preset))}
                >
                  {preset === "implement"
                    ? "Delegate implementation"
                    : preset === "review"
                      ? "Delegate review"
                      : preset === "test"
                        ? "Delegate tests"
                        : "Delegate release preparation"}
                </button>
              ))}
            </div>
            {!dock.codingDelegationAvailable ? (
              <p>Bind this Chat to an active project before delegating coding work.</p>
            ) : null}
          </>
        ) : null}
        {dock.delegationSuggestion ? (
          <section aria-label="Proposed delegation" className="mc-next-context-card">
            <strong>{dock.delegationSuggestion.mode}</strong>
            <p>{dock.delegationSuggestion.objective}</p>
            <p>{dock.delegationSuggestion.roles.join(" · ")}</p>
            <button
              type="button"
              className="mc-next-panel-button primary"
              disabled={busy || !dock.supervisedDelegationAvailable}
              onClick={() => void perform(dock.onAcceptDelegation)}
            >
              Approve delegation
            </button>
          </section>
        ) : null}
      </ContextDisclosure>
      {dock.selectedSessionId && dock.selectedSession?.workspaceId ? (
        <ContextDisclosure summary="Memory, learning and follow-through">
          <ChatAssistantReadinessControl
            key={`${dock.selectedSession.workspaceId}:${dock.selectedSessionId}`}
            sessionId={dock.selectedSessionId}
            workspaceId={dock.selectedSession.workspaceId}
            onMemoryPreference={() => dock.onPrefPatch({ memoryMode: "auto" })}
          />
          <ContextDisclosure summary="Upcoming work and follow-ups">
            <ChatFollowThroughControl
              sessionId={dock.selectedSessionId}
              workspaceId={dock.selectedSession.workspaceId}
            />
          </ContextDisclosure>
        </ContextDisclosure>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      <ConfirmModal
        open={confirmAutomatic}
        title="Allow Chat to auto-delegate to subagents?"
        message="Chat may start up to three subagents within this project's active grant and shared budget. You can inspect or stop the run. This preference persists for this conversation."
        confirmLabel="Allow auto-delegation"
        cancelLabel="Keep asking"
        danger
        confirmDisabled={busy || !confirmAutomatic}
        onCancel={() => setConfirmationSessionId(undefined)}
        onConfirm={() => {
          if (busy || !confirmAutomatic) return;
          setConfirmationSessionId(undefined);
          void perform(() => dock.onPrefPatch({ subagentPolicy: "auto_when_useful" }));
        }}
      />
    </div>
  );
}
