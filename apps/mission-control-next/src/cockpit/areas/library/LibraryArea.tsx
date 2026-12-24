import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { CapabilityCatalog } from "./CapabilityCatalog";
import { MeshCapabilityPublications } from "./MeshCapabilityPublications";
import { LibraryPromptPacks } from "./LibraryPromptPacks";
import { LibraryResources } from "./LibraryResources";
import { RESOURCE_KINDS, type ResourceKind } from "./library-resources";
import { isLibraryGovernanceSection, LibraryGovernanceRoute } from "./LibraryGovernanceRoute";
import { AREA_COLUMN, AREA_PAGE } from "../../ui/area-layout";
import { AreaHeader, AreaTabsProvider } from "../../ui/AreaHeader";
import { getRouteReleaseScope, describeReleaseSurfaceStatus, type AppRoute } from "../../../app/route-model";
import { isCatalogListAddress, readCatalogLocation } from "./capability-catalog-route";
import { ScriptsArea } from "../scripts/ScriptsArea";
import { EmptyState } from "../../ui/EmptyState";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { LibraryAgentsWorkspace } from "./LibraryAgentsWorkspace";
import { LibraryKnowledgeWorkspace } from "./LibraryKnowledgeWorkspace";
import { LibraryCommunications } from "./LibraryCommunications";
import { LibraryCurator } from "./LibraryCurator";
import { LibraryJourney } from "./LibraryJourney";
import { LIBRARY_SECTION_LABELS } from "./library-sections";

const NATIVE_SECTIONS = ["agents", "knowledge", "communications", "curator", "journey", "prompt-packs"] as const;
type NativeSection = (typeof NATIVE_SECTIONS)[number];

/** Library's five tabs. Files also holds artifacts, notes and scripts; Agents also holds the suggested items. */
const TABS = (["files", "memory", "knowledge", "agents", "communications"] as const).map((section) => ({
  id: section,
  label: LIBRARY_SECTION_LABELS[section],
  href: `/library/${section}?shell=cockpit`,
}));
const AGENTS_TAB = TABS.find((tab) => tab.id === "agents");

export function LibraryArea({ accessRevision }: { accessRevision?: number }) {
  const route = useCockpitRoute();
  const { activeWorkspaceId, activeCitadelId } = useUiPreferences();
  const catalogList = isCatalogListAddress(route.rest, route.search);
  const scripts = route.rest.length === 1 && route.rest[0] === "scripts";
  const kind =
    route.rest.length === 0 && !catalogList
      ? "files"
      : route.rest.length === 1 && RESOURCE_KINDS.includes(route.rest[0] as ResourceKind)
        ? (route.rest[0] as ResourceKind)
        : undefined;
  const workspaceId = activeWorkspaceId ?? "default";
  const citadelId = activeCitadelId ?? "personal";
  const nativeSection =
    route.rest.length === 1 && NATIVE_SECTIONS.includes(route.rest[0] as NativeSection)
      ? (route.rest[0] as NativeSection)
      : undefined;
  const governance = route.rest.length === 1 && isLibraryGovernanceSection(route.rest[0]!) ? route.rest[0]! : undefined;
  const release = getRouteReleaseScope({
    area: "library",
    section: (governance ?? nativeSection ?? kind ?? "capabilities") as AppRoute["section"],
  });
  const invalid =
    !governance &&
    !kind &&
    !nativeSection &&
    !scripts &&
    (readCatalogLocation(route.rest, "").invalidSelection ||
      (route.rest.length > 1 && RESOURCE_KINDS.includes(route.rest[0] as ResourceKind)));
  const catalog = !governance && !nativeSection && !kind && !scripts && !invalid;
  const promptPacks = nativeSection === "prompt-packs";
  const current =
    catalog || promptPacks
      ? "agents"
      : scripts || kind === "artifacts" || kind === "notes"
        ? "files"
        : (nativeSection ?? kind ?? "");
  return (
    <AreaTabsProvider
      label="Library sections"
      tabs={TABS}
      current={current}
      parent={catalog || promptPacks ? AGENTS_TAB : undefined}
      navigate={(href) => route.navigate(href)}
    >
      <div className="flex h-full min-h-0 flex-col">
        {release.status !== "ship" ? (
          <p role="status" className={`${AREA_COLUMN} px-4 pt-3 text-sm text-fg-secondary sm:px-6`}>
            {describeReleaseSurfaceStatus(release.status)}. {release.note}
          </p>
        ) : null}
        {invalid ? (
          <div className={AREA_PAGE}>
            {/* LB-N10: an unknown Library link says plainly that the page wasn't found and offers the way back. */}
            <AreaHeader title="Page not found" />
            <EmptyState
              title="No Library page at this link"
              description="This link does not open a Library page. Check the link, or open Library to choose a section."
              action={
                <NativeOwnerLink href="/library" scope="library-not-found" className="font-medium">
                  Open Library
                </NativeOwnerLink>
              }
            />
          </div>
        ) : scripts ? (
          <ScriptsArea key={accessRevision} />
        ) : nativeSection === "agents" ? (
          <LibraryAgentsWorkspace key={workspaceId} workspaceId={workspaceId} />
        ) : nativeSection === "knowledge" ? (
          <LibraryKnowledgeWorkspace key={workspaceId} workspaceId={workspaceId} />
        ) : nativeSection === "communications" ? (
          <LibraryCommunications key={workspaceId} workspaceId={workspaceId} />
        ) : nativeSection === "curator" ? (
          <LibraryCurator key={workspaceId} workspaceId={workspaceId} />
        ) : nativeSection === "journey" ? (
          <LibraryJourney key={workspaceId} workspaceId={workspaceId} />
        ) : nativeSection === "prompt-packs" ? (
          <LibraryPromptPacks key={workspaceId} workspaceId={workspaceId} />
        ) : governance && isLibraryGovernanceSection(governance) ? (
          // Citadel pages belong to Settings › Citadel (navigationAreaForRoute); their old Library paths stay
          // routable here, under the Library tabs with none selected.
          <LibraryGovernanceRoute section={governance} citadelId={activeCitadelId ?? ""} />
        ) : kind ? (
          <LibraryResources
            key={JSON.stringify([workspaceId, citadelId, kind])}
            kind={kind}
            workspaceId={workspaceId}
            citadelId={citadelId}
          />
        ) : (
          <CapabilityCatalog
            footer={() =>
              catalogList ? <MeshCapabilityPublications key={workspaceId} workspaceId={workspaceId} /> : null
            }
          />
        )}
      </div>
    </AreaTabsProvider>
  );
}
