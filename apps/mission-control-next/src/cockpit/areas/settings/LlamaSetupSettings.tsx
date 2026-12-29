import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { findProviderTemplate } from "@goatcitadel/contracts";
import { fetchOnboardingState } from "@goatcitadel/mission-control-shared/api/client";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { CockpitGuidedModelSetup } from "./CockpitGuidedModelSetup";
import { LlamaSetupControls } from "../../../features/native-routes/settings/LlamaSetupControls";
import { SettingsApprovalOwnerAction } from "./SettingsApprovalOwnerAction";
import { Button } from "../../ui/Button";
import { LlamaRuntimeLifecycle } from "./LlamaRuntimeLifecycle";

function OllamaSetup() {
  const { navigate } = useCockpitRoute();
  const onboarding = useQuery({ queryKey: ["system", "onboarding"], queryFn: fetchOnboardingState });
  if (onboarding.isError || !onboarding.data)
    return (
      <div role={onboarding.isError ? "alert" : "status"}>
        {onboarding.isError ? (
          <>
            Couldn’t load model settings. <Button onClick={() => void onboarding.refetch()}>Try again</Button>
          </>
        ) : (
          "Loading Ollama settings…"
        )}
      </div>
    );
  return (
    <CockpitGuidedModelSetup
      ollamaPreset
      showReadinessNote
      onboarding={onboarding.data}
      reloadOnboarding={async () => {
        await onboarding.refetch();
      }}
      onEnterChat={() => navigate("/chat")}
    />
  );
}

function LocalServerPresets({
  selectServer,
  disabled,
}: {
  selectServer: (baseUrl: string) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const llama = findProviderTemplate("llamacpp");
  return (
    <div className="space-y-3 border-b border-line-subtle pb-4">
      <div role="group" aria-label="Local server presets" className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">Local server presets</span>
        {llama ? (
          <Button
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              selectServer(llama.baseUrl);
            }}
          >
            Use llama.cpp on port 8080
          </Button>
        ) : null}
        <Button aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Close Ollama setup" : "Set up Ollama"}
        </Button>
      </div>
      {open ? (
        <section aria-label="Ollama setup">
          <p>
            Ollama normally uses port 11434. This uses your saved Ollama address. Confirming a model changes the default
            for new Chats.
          </p>
          <OllamaSetup />
        </section>
      ) : null}
    </div>
  );
}

export function LlamaSetupSettings({ workspaceId }: { workspaceId?: string }) {
  return (
    <section
      id="llamacpp-setup"
      aria-labelledby="llamacpp-setup-title"
      className="mt-4 space-y-3 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0"
    >
      <h3 id="llamacpp-setup-title" className="text-base font-semibold text-fg">
        Set up a local model
      </h3>
      {workspaceId ? (
        <LlamaSetupControls
          cockpit
          buttonComponent={Button}
          renderRuntime={(status, busy, refresh) => (
            <LlamaRuntimeLifecycle
              key={workspaceId}
              managementMode="managed"
              status={status}
              busy={busy}
              onChanged={refresh}
            />
          )}
          renderServerPresets={(selectServer, disabled) => (
            <LocalServerPresets key={workspaceId} selectServer={selectServer} disabled={disabled} />
          )}
          workspaceId={workspaceId}
          renderApprovalAction={(plan, pending) => (
            <SettingsApprovalOwnerAction
              plan={plan}
              owner="llama-setup"
              workspaceId={workspaceId}
              disabled={pending}
              label="Open approval details"
            />
          )}
        />
      ) : (
        <p>Select a workspace to record a setup plan and review its approval.</p>
      )}
    </section>
  );
}
