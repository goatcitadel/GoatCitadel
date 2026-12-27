import {
  AppearanceSettings,
  ApprovalModeControl,
  BrowserErrandsControl,
  BudgetModeControl,
  CapabilityScopesSettings,
  ChatThinkingStreamControl,
  CitadelBlueprintSettings,
  CitadelCouncilSettings,
  CitadelMasonSettings,
  CitadelOverviewSettings,
  CitadelVaultSettings,
  ProtectedKeyIssues,
  CitadelWardsSettings,
  ClaudeCliToolBridgeControl,
  ClaudeCliWarmContinuationControl,
  DaemonDiagnostics,
  DesktopErrandsControl,
  ShellCommandsControl,
  DeviceAccessSettings,
  FilesystemWriteRootsControl,
  FirstRunStatus,
  HooksSettings,
  LlamaSetupSettings,
  LocalAiSettings,
  ManagedRuntimeSettings,
  MemorySearchSettings,
  ModelsSettings,
  PermissionProfileSettings,
  PersonalitySettings,
  SafetyCatalogSummary,
  SettingsApprovalSkipControl,
  SpokenReplyVoiceSettings,
  ToolGrantSettings,
  TrustPolicySettings,
  VoiceRuntimeSettings,
  WorkspaceSettings,
  YourWorkSettings,
} from "./settings-controls";
import { ClaudeCliBackgroundJobsNotice } from "./ClaudeCliBackgroundJobsNotice";
import { FeatureSwitchesSettings } from "./FeatureSwitchesSettings";
import { RulesPrecedenceLink } from "./RulesPrecedence";
import { LLAMA_SETUP_HREF, MANAGED_RUNTIME_HREF, SettingsOwnerPointer } from "./SettingsOwnerPointer";

/**
 * The controls of one Settings tab, by its `settingsEntryKey`. MCP servers, Integrations and Web & Search are on
 * Capabilities › Connectors › Advanced setup, and Channels on Chat › Messaging › Advanced channel setup. Plugins are on
 * Capabilities › Plugins.
 */
export function SettingsSectionControls({
  tab,
  citadelId,
  workspaceId,
}: {
  tab: string;
  citadelId: string;
  workspaceId: string;
}) {
  switch (tab) {
    case "onboarding":
      return <FirstRunStatus />;
    case "general":
      return <AppearanceSettings />;
    case "your-work":
      return <YourWorkSettings key={workspaceId} workspaceId={workspaceId} />;
    case "personalities":
      return <PersonalitySettings />;
    case "access":
      return <DeviceAccessSettings />;
    case "workspaces":
      return <WorkspaceSettings citadelId={citadelId} activeWorkspaceId={workspaceId} />;
    case "citadel-blueprint":
      return <CitadelBlueprintSettings key={citadelId} citadelId={citadelId} />;
    case "citadel-overview":
      return <CitadelOverviewSettings key={citadelId} citadelId={citadelId} />;
    case "citadel":
      return <CitadelMasonSettings key={citadelId} citadelId={citadelId} />;
    case "citadel-wards":
      return <CitadelWardsSettings key={citadelId} citadelId={citadelId} />;
    case "citadel-council":
      return <CitadelCouncilSettings key={citadelId} citadelId={citadelId} />;
    case "citadel-vault":
      return (
        <>
          <CitadelVaultSettings key={citadelId} citadelId={citadelId} />
          <ProtectedKeyIssues />
        </>
      );
    case "citadel-capabilities":
      return <CapabilityScopesSettings key={`citadel:${citadelId}`} scopeKind="citadel" scopeId={citadelId} />;
    case "workspace-capabilities":
      return <CapabilityScopesSettings key={`workspace:${workspaceId}`} scopeKind="workspace" scopeId={workspaceId} />;
    // Advanced: the runtime section, as three short tabs.
    case "features":
      return <FeatureSwitchesSettings />;
    case "voice":
      return (
        <>
          <VoiceRuntimeSettings />
          <SpokenReplyVoiceSettings />
        </>
      );
    // One owner page per editor: llama.cpp setup lives on Models › Local AI, the managed runtime here.
    case "server":
      return (
        <>
          <ManagedRuntimeSettings />
          <DaemonDiagnostics />
          <SettingsOwnerPointer text="llama.cpp setup is on" label="Models › Local AI" href={LLAMA_SETUP_HREF} />
        </>
      );
    case "providers":
      return (
        <>
          <ModelsSettings />
          <ChatThinkingStreamControl />
          <ClaudeCliToolBridgeControl />
          <ClaudeCliWarmContinuationControl />
          <ClaudeCliBackgroundJobsNotice />
        </>
      );
    case "local-ai":
      return (
        <>
          <LlamaSetupSettings workspaceId={workspaceId} />
          <LocalAiSettings key={citadelId} />
          <SettingsOwnerPointer
            text="The managed local runtime is on"
            label="Advanced › Server"
            href={MANAGED_RUNTIME_HREF}
          />
        </>
      );
    case "memory":
      return <MemorySearchSettings />;
    case "permissions":
      return <PermissionProfileSettings key={workspaceId} workspaceId={workspaceId} />;
    case "hooks":
      return <HooksSettings key={workspaceId} workspaceId={workspaceId} />;
    // Safety: the tools section, as three short tabs.
    case "approvals":
      return (
        <>
          <ApprovalModeControl />
          <SettingsApprovalSkipControl />
        </>
      );
    case "errands":
      return (
        <>
          <BrowserErrandsControl workspaceId={workspaceId || "default"} />
          <DesktopErrandsControl />
          <ShellCommandsControl />
          <FilesystemWriteRootsControl />
        </>
      );
    case "tool-rules":
      return (
        <>
          <ToolGrantSettings key={workspaceId} workspaceId={workspaceId} />
          <SafetyCatalogSummary />
        </>
      );
    case "budget":
      return <BudgetModeControl />;
    case "trust-policy":
      return (
        <>
          <RulesPrecedenceLink />
          <TrustPolicySettings />
        </>
      );
    default:
      return null;
  }
}
