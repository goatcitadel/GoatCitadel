import { useShellHandoff } from "@next/app/use-shell-handoff";
import { NativeCard } from "../../NativeRoutePageLayout";
import { NativeButton } from "../../primitives";
import { SettingsGrid, type SettingsSectionProps } from "../SettingsShared";

/**
 * Classic rollback pointer. Memory search is a cockpit-only owner: the embeddings choice, the local model
 * download and re-index progress are shown there, never through a second Classic editor.
 */
export function MemorySection(props: SettingsSectionProps) {
  const shellSwitch = useShellHandoff([props.activeCitadelId, props.activeWorkspaceId]);
  return (
    <SettingsGrid>
      {shellSwitch.dialog}
      {shellSwitch.error ? <p role="alert">{shellSwitch.error}</p> : null}
      {shellSwitch.opening ? <p role="status">Opening view…</p> : null}
      <NativeCard
        density="compact"
        className="mc-next-settings-panel"
        title="Memory"
        subtitle="Memory search, by meaning or word match only, is managed in the cockpit layout."
      >
        <NativeButton variant="outline" disabled={shellSwitch.opening} onClick={() => shellSwitch.request("cockpit")}>
          Open Memory search in the cockpit
        </NativeButton>
      </NativeCard>
    </SettingsGrid>
  );
}
