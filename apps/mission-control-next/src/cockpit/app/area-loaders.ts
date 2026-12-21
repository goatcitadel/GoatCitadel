import { canPreload, preloadable } from "./preloadable";
import type { CockpitArea } from "./routes";

const destinations = () => import("./area-imports");

export const SettingsArea = preloadable(async () => (await destinations()).loadSettingsArea());
export const InboxArea = preloadable(async () => (await destinations()).loadInboxArea());
export const WorkArea = preloadable(async () => (await destinations()).loadWorkArea());
export const CapabilitiesArea = preloadable(async () => (await destinations()).loadCapabilitiesArea());
export const LibraryArea = preloadable(async () => (await destinations()).loadLibraryArea());
export const SystemArea = preloadable(async () => (await destinations()).loadSystemArea());
export const Gallery = preloadable(async () => (await destinations()).loadGallery());
export const ScriptsArea = preloadable(async () => (await destinations()).loadScriptsArea());
export const ChatProjects = preloadable(async () => (await destinations()).loadChatProjects());

const LOADERS = {
  inbox: InboxArea,
  work: WorkArea,
  capabilities: CapabilitiesArea,
  library: LibraryArea,
  scripts: ScriptsArea,
  system: SystemArea,
  settings: SettingsArea,
  gallery: Gallery,
};

export function preloadCockpitArea(area: CockpitArea): void {
  if (!canPreload()) return;
  if (area !== "chat") void LOADERS[area].preload();
  if (area === "settings") {
    void import("../areas/settings/settings-controls").then(
      (controls) => controls.preloadSettingsSection("general"),
      () => undefined,
    );
  }
}
