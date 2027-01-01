import {
  Activity,
  Blocks,
  Bot,
  Folder,
  Inbox,
  LayoutGrid,
  Library,
  MessageSquare,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { COCKPIT_AREA_SHORTCUTS, type CockpitArea } from "./routes";

type Area = Exclude<CockpitArea, "gallery">;

function destination(area: Area, Icon: LucideIcon) {
  const entry = COCKPIT_AREA_SHORTCUTS.find((item) => item.area === area)!;
  return {
    ...entry,
    area,
    path: area === "settings" ? "/settings/general" : entry.path,
    preloadArea: area,
    Icon,
  };
}

// Projects is independently selectable in the navigation, while Chat still owns its routes and data.
export const PRIMARY_DESTINATIONS = [
  destination("chat", MessageSquare),
  destination("inbox", Inbox),
  destination("work", LayoutGrid),
  { area: "projects", label: "Projects", path: "/chat/projects", shortcut: null, preloadArea: "chat", Icon: Folder },
] as const;

export const MORE_DESTINATIONS = [
  destination("agents", Bot),
  destination("library", Library),
  destination("capabilities", Blocks),
  destination("system", Activity),
  destination("settings", Settings),
] as const;

export const NAV_DESTINATIONS = [...PRIMARY_DESTINATIONS, ...MORE_DESTINATIONS] as const;

export function currentDestination(area: CockpitArea, pathname: string): CockpitArea | "projects" {
  return area === "chat" && (pathname === "/chat/projects" || pathname.startsWith("/chat/projects/"))
    ? "projects"
    : area;
}
