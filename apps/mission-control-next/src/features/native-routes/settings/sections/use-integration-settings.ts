import { useIntegrationSettingsState } from "./use-integration-settings-state";
import { useIntegrationEditorActions } from "./use-integration-editor-actions";
import { useIntegrationOperatorActions } from "./use-integration-operator-actions";
import { useIntegrationExternalActions } from "./use-integration-external-actions";
import { useIntegrationMeetActions } from "./use-integration-meet-actions";
import { useIntegrationReplayActions } from "./use-integration-replay-actions";
/** `startEnabled`: whether a new connection starts switched on. A form without a box for that leaves it on. */
export function useIntegrationSettings(workspaceId: string, { startEnabled = true }: { startEnabled?: boolean } = {}) {
  const state = useIntegrationSettingsState(workspaceId, startEnabled);
  const editor = useIntegrationEditorActions(state);
  const operator = useIntegrationOperatorActions(state);
  const external = useIntegrationExternalActions(state);
  const meet = useIntegrationMeetActions(state);
  const replay = useIntegrationReplayActions(state);
  return { ...state, ...editor, ...operator, ...external, ...meet, ...replay };
}
export type IntegrationSettingsOwner = ReturnType<typeof useIntegrationSettings>;
